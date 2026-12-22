//! 用本机假服务器核对 DeepSeek / OpenAI 兼容接口的真实行为（不连外网）。
use super::*;
use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};

struct Canned {
    status: u16,
    kind: &'static str,
    /// 正文分几次发，每次之间停一下，模拟数据块在任意位置断开
    parts: Vec<Vec<u8>>,
    /// 发完以后不关连接
    hang: bool,
}

impl Canned {
    fn json(status: u16, body: Value) -> Self {
        Self {
            status,
            kind: "application/json",
            parts: vec![body.to_string().into_bytes()],
            hang: false,
        }
    }
    fn sse(parts: Vec<Vec<u8>>) -> Self {
        Self {
            status: 200,
            kind: "text/event-stream; charset=utf-8",
            parts,
            hang: false,
        }
    }
}

/// 依次用准备好的回答应付每一次请求，最后交回收到的请求正文。
async fn serve(canned: Vec<Canned>) -> (String, tokio::task::JoinHandle<Vec<Value>>) {
    let listener = tokio::net::TcpListener::bind(("127.0.0.1", 0))
        .await
        .unwrap();
    let endpoint = format!("http://{}/chat/completions", listener.local_addr().unwrap());
    let task = tokio::spawn(async move {
        let mut seen = Vec::new();
        let mut open = Vec::new();
        for reply in canned {
            let (socket, _) = listener.accept().await.unwrap();
            let mut socket = BufReader::new(socket);
            let mut length = 0;
            loop {
                let mut line = String::new();
                assert!(socket.read_line(&mut line).await.unwrap() > 0);
                if line == "\r\n" {
                    break;
                }
                if let Some((name, value)) = line.split_once(':') {
                    if name.eq_ignore_ascii_case("content-length") {
                        length = value.trim().parse().unwrap();
                    }
                }
            }
            let mut body = vec![0; length];
            socket.read_exact(&mut body).await.unwrap();
            seen.push(serde_json::from_slice(&body).unwrap());
            let head = format!(
                "HTTP/1.1 {} X\r\nContent-Type: {}\r\nConnection: close\r\n\r\n",
                reply.status, reply.kind
            );
            socket.get_mut().write_all(head.as_bytes()).await.unwrap();
            for part in &reply.parts {
                let _ = socket.get_mut().write_all(part).await;
                let _ = socket.get_mut().flush().await;
                tokio::time::sleep(Duration::from_millis(5)).await;
            }
            if reply.hang {
                open.push(socket);
            }
        }
        if !open.is_empty() {
            tokio::time::sleep(Duration::from_millis(500)).await;
        }
        seen
    });
    (endpoint, task)
}

fn client() -> Client {
    Client::builder()
        .no_proxy()
        .timeout(Duration::from_secs(5))
        .build()
        .unwrap()
}

fn payload(image: bool) -> Value {
    let image = image.then(|| "data:image/jpeg;base64,/9j/AA==".to_string());
    streaming_payload(DEFAULT_MODEL, vec![user_message("你好", image)], false)
}

async fn ask(canned: Vec<Canned>, payload: &Value) -> (Result<String, String>, Vec<Value>) {
    let (endpoint, server) = serve(canned).await;
    let result = async {
        let response = request_completion(&client(), &endpoint, "test", payload).await?;
        let reply = stream::receive(response, ReplyContext::default(), |_, _| {}).await?;
        Ok(reply.speech.unwrap_or_default())
    }
    .await;
    (result, server.await.unwrap())
}

fn answer(text: &str, reason: Option<&str>) -> Vec<u8> {
    let content = json!({ "speech": text }).to_string();
    let frame = json!({"choices":[{"delta":{"content":content},"finish_reason":reason}]});
    format!("data: {frame}\r\n\r\n").into_bytes()
}

#[test]
fn chinese_character_split_between_network_chunks_survives() {
    tauri::async_runtime::block_on(async {
        let mut wire = b": keep-alive\r\n\r\n".to_vec();
        wire.extend(answer("猫猫在晒太阳", Some("stop")));
        // 每 1 个字节一块，必然把每个汉字都切开
        let parts = wire.iter().map(|b| vec![*b]).collect();
        let (reply, _) = ask(vec![Canned::sse(parts)], &payload(false)).await;
        assert_eq!(reply.unwrap(), "猫猫在晒太阳");
    });
}

#[test]
fn finished_answer_is_used_even_if_the_server_never_closes() {
    tauri::async_runtime::block_on(async {
        let mut wire = answer("说完了", Some("stop"));
        wire.extend(b"data: [DO"); // 结束标记只到了一半
        let mut reply = Canned::sse(vec![wire]);
        reply.hang = true;
        let (endpoint, server) = serve(vec![reply]).await;
        let response = request_completion(&client(), &endpoint, "test", &payload(false))
            .await
            .unwrap();
        let reply = tokio::time::timeout(
            Duration::from_millis(400),
            stream::receive(response, ReplyContext::default(), |_, _| {}),
        )
        .await
        .expect("不该等到超时")
        .unwrap();
        assert_eq!(reply.speech.as_deref(), Some("说完了"));
        server.await.unwrap();
    });
}

#[test]
fn rejected_optional_fields_are_dropped_and_the_question_is_sent_again() {
    tauri::async_runtime::block_on(async {
        let (reply, seen) = ask(
            vec![
                Canned::json(400, json!({"error":"'response_format.type' must be 'json_schema' or 'text'"})),
                Canned::json(400, json!({"error":{"message":"Unsupported parameter: 'max_tokens' is not supported with this model. Use 'max_completion_tokens' instead."}})),
                Canned::sse(vec![answer("换个问法就行", Some("stop"))]),
            ],
            &payload(false),
        )
        .await;
        assert_eq!(reply.unwrap(), "换个问法就行");
        assert_eq!(seen.len(), 3);
        assert!(seen[0].get("response_format").is_some());
        assert!(seen[1].get("response_format").is_none() && seen[1].get("max_tokens").is_some());
        assert!(seen[2].get("max_tokens").is_none());
        assert_eq!(seen[2]["max_completion_tokens"], FAST_MAX_TOKENS);
        assert_eq!(seen[2]["messages"], seen[0]["messages"]);
    });
}

#[test]
fn http_errors_tell_the_user_what_to_do() {
    tauri::async_runtime::block_on(async {
        let error = |message: &str| json!({"error":{"message":message,"type":"x","code":"x"}});
        for (status, body, image, expected) in [
            (401, error("Authentication Fails"), false, "API Key 无效"),
            (402, error("Insufficient Balance"), false, "余额不够"),
            (429, error("Rate limit reached"), false, "稍后再试"),
            (
                429,
                error("You exceeded your current quota"),
                false,
                "余额不够",
            ),
            (
                403,
                error("Country, region, or territory not supported"),
                false,
                "地区",
            ),
            (400, error("Model Not Exist"), false, "模型名称和接口地址"),
            (404, error("nope"), false, "模型名称和接口地址"),
            (413, error("too big"), true, "太大"),
            (
                422,
                error("temperature is wrong"),
                false,
                "temperature is wrong",
            ),
            (500, error("Internal"), false, "出了故障"),
            (503, error("Service is too busy"), false, "太忙"),
            (
                400,
                error("messages[0]: unknown variant `image_url`, expected `text`"),
                true,
                "看不了图",
            ),
            (
                404,
                error("No endpoints found that support image input"),
                true,
                "看不了图",
            ),
        ] {
            let (reply, seen) = ask(vec![Canned::json(status, body)], &payload(image)).await;
            let err = reply.unwrap_err();
            assert!(err.contains(expected), "{status}: {err}");
            assert_eq!(seen.len(), 1, "{status} 不该重发");
        }
    });
}

#[test]
fn web_page_instead_of_an_api_points_at_the_base_url() {
    tauri::async_runtime::block_on(async {
        let page = Canned {
            status: 200,
            kind: "text/html; charset=utf-8",
            parts: vec![b"<!doctype html>".to_vec()],
            hang: false,
        };
        let (reply, _) = ask(vec![page], &payload(false)).await;
        assert!(reply.unwrap_err().contains("接口地址不对"));
    });
}

#[test]
fn broken_and_unreachable_connections_are_told_apart() {
    tauri::async_runtime::block_on(async {
        // 说到一半断开
        let (reply, _) = ask(
            vec![Canned::sse(vec![answer("说到一", None)])],
            &payload(false),
        )
        .await;
        assert!(reply.unwrap_err().contains("断了"));
        // 端口上没有服务
        let listener = tokio::net::TcpListener::bind(("127.0.0.1", 0))
            .await
            .unwrap();
        let endpoint = format!("http://{}/chat/completions", listener.local_addr().unwrap());
        drop(listener);
        let err = request_completion(&client(), &endpoint, "test", &payload(false))
            .await
            .err()
            .unwrap();
        assert!(err.contains("连不上"), "{err}");
    });
}

#[test]
fn background_replies_do_not_spend_their_budget_on_thinking() {
    let messages = || vec![json!({"role":"user","content":"hi"})];
    let deepseek = ambient_payload(
        &completions_endpoint(DEFAULT_BASE_URL),
        DEFAULT_MODEL,
        messages(),
    );
    assert_eq!(deepseek["thinking"]["type"], "disabled");
    let other = ambient_payload(
        "https://api.openai.com/v1/chat/completions",
        "gpt-4o-mini",
        messages(),
    );
    assert!(other.get("thinking").is_none());
}

#[test]
fn pasted_base_url_and_key_with_invisible_characters() {
    assert_eq!(
        normalize_base_url(" https://api.deepseek.com /v1/\n").unwrap(),
        "https://api.deepseek.com/v1"
    );
    assert_eq!(
        normalize_base_url("\u{200b}https://api.deepseek.com\u{feff}").unwrap(),
        DEFAULT_BASE_URL
    );
    assert!(key_characters_ok("sk-abc_123.XYZ"));
    assert!(!key_characters_ok("sk-abc\u{200b}123"));
    assert!(!key_characters_ok("sk-abc 123"));
    assert!(!key_characters_ok("我的key"));
}
