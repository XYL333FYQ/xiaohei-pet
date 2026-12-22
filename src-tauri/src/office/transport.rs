use http_body_util::{BodyExt, Full, Limited};
use hyper::body::{Bytes, Incoming};
use hyper::client::conn::http1;
use hyper::{Method, Request};
use hyper_util::rt::TokioIo;
use serde::Serialize;
use serde_json::{json, Value};
use std::time::Duration;
#[cfg(windows)]
use tokio::net::windows::named_pipe::ClientOptions;
use tokio::time::timeout;

const MAX_FRAME: usize = 2 * 1024 * 1024;
const MAX_RESPONSE: usize = 16 * 1024 * 1024;
const IPC_TIMEOUT: Duration = Duration::from_secs(15);
const BROKEN: &str = "整理文件那边连接断了，请稍后再试";

/// 命名管道打不开时给用户看的话：不带系统错误码。
#[cfg(any(windows, test))]
pub(super) fn pipe_error(err: &std::io::Error) -> String {
    match err.raw_os_error() {
        // ERROR_FILE_NOT_FOUND：办公助手还没起来或者已经退出
        Some(2) => "整理文件那边还没准备好，或者已经停了，请点「重新连接」".into(),
        // ERROR_ACCESS_DENIED
        Some(5) => "连不上整理文件那边（没有权限），请重启小黑再试".into(),
        _ => "连不上整理文件那边，请稍后再试".into(),
    }
}

#[derive(Clone)]
pub(super) struct Transport {
    pub(super) pipe: String,
}

#[cfg(any(windows, test))]
pub(super) fn is_pipe_busy(err: &std::io::Error) -> bool {
    err.raw_os_error() == Some(231)
}

impl Transport {
    #[cfg(windows)]
    pub(super) async fn request(
        &self,
        method: Method,
        path: &str,
        json_body: Option<Value>,
        stream: bool,
    ) -> Result<Incoming, String> {
        timeout(IPC_TIMEOUT, async {
            let client = loop {
                match ClientOptions::new().open(&self.pipe) {
                    Ok(client) => break client,
                    Err(e) if is_pipe_busy(&e) => {
                        tokio::time::sleep(Duration::from_millis(25)).await;
                    }
                    Err(e) => return Err(pipe_error(&e)),
                }
            };
            let (mut send, connection) = http1::handshake(TokioIo::new(client))
                .await
                .map_err(|_| BROKEN.to_string())?;
            tokio::spawn(async move {
                let _ = connection.await;
            });
            let request = Request::builder()
                .method(method)
                .uri(path)
                .header("host", "api.crush.localhost")
                .header(
                    "accept",
                    if stream {
                        "text/event-stream"
                    } else {
                        "application/json"
                    },
                )
                .header("content-type", "application/json")
                .body(Full::new(
                    json_body
                        .map(|x| Bytes::from(x.to_string()))
                        .unwrap_or_default(),
                ))
                .map_err(|_| "整理文件那边没听懂这次的请求，请再试一次".to_string())?;
            let response = send
                .send_request(request)
                .await
                .map_err(|_| BROKEN.to_string())?;
            if response.status().is_success() {
                return Ok(response.into_body());
            }
            let status = response.status();
            let bytes = Limited::new(response.into_body(), 16 * 1024)
                .collect()
                .await
                .ok()
                .map(|data| data.to_bytes())
                .unwrap_or_default();
            let detail = serde_json::from_slice::<Value>(&bytes)
                .ok()
                .and_then(|v| v["message"].as_str().map(str::to_string));
            Err(detail.unwrap_or_else(|| format!("整理文件那边出错了（错误码 {status}）")))
        })
        .await
        .map_err(|_| "连接整理文件那边超时了，请稍后再试".to_string())?
    }

    #[cfg(not(windows))]
    pub(super) async fn request(
        &self,
        _method: Method,
        _path: &str,
        _json_body: Option<Value>,
        _stream: bool,
    ) -> Result<Incoming, String> {
        Err("整理文件目前只支持 Windows".into())
    }

    pub(super) async fn json(
        &self,
        method: Method,
        path: &str,
        data: Option<Value>,
    ) -> Result<Value, String> {
        let body = self.request(method, path, data, false).await?;
        let collected = timeout(IPC_TIMEOUT, Limited::new(body, MAX_RESPONSE).collect())
            .await
            .map_err(|_| "等整理文件那边回复超时了，请再试一次")?
            .map_err(|_| "整理文件那边的回复太长，或者中途断了，请再试一次".to_string())?
            .to_bytes();
        if collected.is_empty() {
            return Ok(Value::Null);
        }
        serde_json::from_slice(&collected).map_err(|e| format!("整理文件那边的回复读不出来：{e}"))
    }
}

#[derive(Default)]
pub(super) struct SseFrames {
    incomplete_line: Vec<u8>,
    data: Vec<u8>,
}

impl SseFrames {
    pub(super) fn push(&mut self, bytes: &[u8]) -> Result<Vec<Value>, String> {
        let mut events = Vec::new();
        for chunk in bytes.split_inclusive(|byte| *byte == b'\n') {
            self.incomplete_line.extend_from_slice(chunk);
            if self.incomplete_line.len() + self.data.len() > MAX_FRAME {
                return Err("整理文件那边发来的内容太长了".into());
            }
            if chunk.last() != Some(&b'\n') {
                continue;
            }
            let line = self.incomplete_line.strip_suffix(b"\n").unwrap_or_default();
            let line = line.strip_suffix(b"\r").unwrap_or(line);
            if line.is_empty() && !self.data.is_empty() {
                let event = serde_json::from_slice(&self.data)
                    .map_err(|e| format!("整理文件那边发来的内容读不出来：{e}"))?;
                events.push(event);
                self.data.clear();
            } else if let Some(value) = line.strip_prefix(b"data:") {
                self.data
                    .extend_from_slice(value.strip_prefix(b" ").unwrap_or(value));
                self.data.push(b'\n');
            }
            self.incomplete_line.clear();
        }
        Ok(events)
    }
}

pub(super) fn identifier(id: &str) -> Result<&str, String> {
    if !id.is_empty()
        && id.len() <= 80
        && id
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_'))
    {
        Ok(id)
    } else {
        Err("整理文件那边的对话对不上，请点「重新连接」".into())
    }
}

pub(super) fn prompt_body(session_id: &str, run_id: &str, prompt: &str) -> Value {
    json!({ "session_id": session_id, "run_id": run_id, "prompt": prompt })
}

#[derive(Clone, Debug, Serialize)]
pub(super) struct DisplayMessage {
    pub id: String,
    role: String,
    text: String,
    tools: Vec<String>,
}

/// 最后停在工具结果上、小黑没再说话时，说清楚为什么停在这里。
/// 用户自己拒绝或跳过的不算，窗口里另有说明。
pub(super) fn stopped_halfway(messages: &[DisplayMessage]) -> Option<&'static str> {
    let last = messages.last().filter(|last| last.role == "tool")?;
    if last.text.contains("ran out of output tokens") {
        return Some("这次要写的内容太长，写到一半停了，这一步没有做。让小黑分成几次写，再发一次。");
    }
    // 连着三次拿到一模一样的结果，就是在原地打转，被 Crush 拦下来的
    let same = messages
        .iter()
        .rev()
        .take_while(|m| m.role != "user")
        .filter(|m| m.role == "tool")
        .take_while(|m| m.text == last.text)
        .count();
    (same >= 3).then_some(
        "小黑一直在重复同一步，先停下来了，还没有做完。看看上面做到哪了，再告诉她换个做法。",
    )
}

pub(super) fn message(raw: &Value) -> Option<DisplayMessage> {
    let role = raw["role"].as_str()?;
    if !matches!(role, "assistant" | "user" | "tool")
        || raw["is_summary_message"].as_bool() == Some(true)
    {
        return None;
    }
    let id = raw["id"].as_str()?.to_owned();
    let mut text = String::new();
    let mut tools = Vec::new();
    for part in raw["parts"].as_array()? {
        let data = &part["data"];
        match part["type"].as_str() {
            Some("text") if data["hidden"].as_bool() != Some(true) => {
                text.push_str(data["text"].as_str().unwrap_or_default());
            }
            Some("tool_call") => {
                if let Some(name) = data["name"].as_str() {
                    tools.push(name.to_owned());
                }
            }
            Some("tool_result") => {
                if let Some(content) = data["content"].as_str() {
                    text.push_str(&truncate(content, 8_000));
                }
            }
            _ => {}
        }
    }
    if text.is_empty() && tools.is_empty() {
        return None;
    }
    Some(DisplayMessage {
        id,
        role: role.into(),
        text: truncate(&text, 32_000),
        tools,
    })
}

/// 跟办公窗口审批卡同一套判断：带 danger 说明，或工具名/动作里有 bash、rm、delete 之类的词，
/// 就是高危步骤，只能「这次允许」，不能「这次对话里都允许」。
pub(super) fn dangerous_permission(raw: &Value) -> bool {
    const WORDS: &[&str] = &[
        "bash", "shell", "exec", "cmd", "powershell", "delete", "remove", "rm", "unlink", "rmdir",
    ];
    if raw["danger"].as_str().is_some_and(|d| !d.trim().is_empty()) {
        return true;
    }
    [raw["tool_name"].as_str(), raw["action"].as_str()]
        .into_iter()
        .flatten()
        .flat_map(|text| text.split(|c: char| !(c.is_ascii_alphanumeric() || c == '_')))
        .any(|word| WORDS.iter().any(|w| word.eq_ignore_ascii_case(w)))
}

/// 要动的文件是不是在选好的文件夹外面，和审批卡上的红字提醒同一套判断：
/// 相对路径按在里面算，带 .. 的一律当成外面。
pub(super) fn outside_folder(raw: &Value, folder: &str) -> bool {
    fn plain(path: &str) -> String {
        let path = path.replace('\\', "/").to_lowercase();
        let path = match path.strip_prefix("//?/") {
            Some(rest) => rest
                .strip_prefix("unc/")
                .map_or_else(|| rest.to_owned(), |share| format!("//{share}")),
            None => path,
        };
        path.trim_end_matches('/').to_owned()
    }
    let root = plain(folder);
    [&raw["params"]["file_path"], &raw["path"]]
        .into_iter()
        .filter_map(Value::as_str)
        .map(plain)
        .any(|path| {
            let absolute = path.starts_with('/') || path.as_bytes().get(1) == Some(&b':');
            path.split('/').any(|part| part == "..")
                || (absolute
                    && path != root
                    && !path
                        .strip_prefix(&root)
                        .is_some_and(|rest| rest.starts_with('/')))
        })
}

fn truncate(text: &str, chars: usize) -> String {
    match text.char_indices().nth(chars) {
        Some((offset, _)) => format!("{}…", &text[..offset]),
        None => text.to_owned(),
    }
}

#[cfg(test)]
#[path = "transport_tests.rs"]
mod tests;
