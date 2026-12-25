//! 整理文件的 agent 模式，从头到尾跑一遍：真的 Crush + 本机假模型接口。
//! 假接口按 DeepSeek 的 OpenAI 兼容格式回：流式、思考内容、一次多个工具、各种报错和断流。
//! 界面状态用的是正式代码里的 `record_event`，所以这里断言的就是用户在窗口里看到的东西。
//! 需要先跑 `pnpm run prepare:crush`；不访问外网，不需要 Key。
use super::*;
use std::{
    io::{BufRead, BufReader, Read, Write},
    net::{TcpListener, TcpStream},
    thread,
};

struct Scratch(PathBuf);

impl Drop for Scratch {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

/// 假模型接口：记下收到的每个请求，按最后一句用户消息里的暗号决定怎么回。
struct FakeModel {
    endpoint: String,
    requests: Arc<Mutex<Vec<Value>>>,
    running: Arc<AtomicBool>,
}

impl FakeModel {
    fn start(folder: PathBuf) -> Self {
        let host = TcpListener::bind(("127.0.0.1", 0)).unwrap();
        let endpoint = format!("http://{}/v1", host.local_addr().unwrap());
        host.set_nonblocking(true).unwrap();
        let requests = Arc::new(Mutex::new(Vec::new()));
        let running = Arc::new(AtomicBool::new(true));
        let (log, active) = (requests.clone(), running.clone());
        thread::spawn(move || {
            while active.load(Ordering::Acquire) {
                match host.accept() {
                    Ok((socket, _)) => {
                        let (log, folder, active) = (log.clone(), folder.clone(), active.clone());
                        thread::spawn(move || answer(socket, &folder, &log, &active));
                    }
                    Err(_) => thread::sleep(Duration::from_millis(10)),
                }
            }
        });
        Self {
            endpoint,
            requests,
            running,
        }
    }

    /// 带工具的请求才是干活的那一路；不带的是 Crush 给对话起标题。
    fn agent_requests(&self, marker: &str) -> Vec<Value> {
        lock(&self.requests)
            .iter()
            .filter(|r| has_tools(r) && last_user_text(r).contains(marker))
            .cloned()
            .collect()
    }
}

impl Drop for FakeModel {
    fn drop(&mut self) {
        self.running.store(false, Ordering::Release);
    }
}

fn has_tools(request: &Value) -> bool {
    request["tools"].as_array().is_some_and(|t| !t.is_empty())
}

fn last_user_text(request: &Value) -> String {
    request["messages"]
        .as_array()
        .into_iter()
        .flatten()
        .rev()
        .find(|m| m["role"] == "user")
        .map(|m| m["content"].to_string())
        .unwrap_or_default()
}

/// 这句话之后，工具已经回来了几轮（一次多个工具算一轮）。
fn rounds(request: &Value) -> usize {
    let messages = request["messages"].as_array().unwrap();
    let last = messages.iter().rposition(|m| m["role"] == "user").unwrap();
    messages[last..]
        .iter()
        .filter(|m| m["tool_calls"].as_array().is_some_and(|c| !c.is_empty()))
        .count()
}

fn tool_results(request: &Value) -> Vec<String> {
    let messages = request["messages"].as_array().unwrap();
    let last = messages.iter().rposition(|m| m["role"] == "user").unwrap();
    messages[last..]
        .iter()
        .filter(|m| m["role"] == "tool")
        .map(|m| m["content"].to_string())
        .collect()
}

fn tool_names(request: &Value) -> Vec<String> {
    request["tools"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|t| t["function"]["name"].as_str().map(str::to_owned))
        .collect()
}

fn read_request(socket: &TcpStream) -> Option<Value> {
    let _ = socket.set_nonblocking(false);
    let _ = socket.set_read_timeout(Some(Duration::from_secs(10)));
    let mut reader = BufReader::new(socket);
    let mut length = 0;
    loop {
        let mut line = String::new();
        if reader.read_line(&mut line).ok()? == 0 {
            return None;
        }
        if line.trim().is_empty() {
            break;
        }
        if let Some((name, value)) = line.split_once(':') {
            if name.eq_ignore_ascii_case("content-length") {
                length = value.trim().parse().ok()?;
            }
        }
    }
    let mut body = vec![0; length];
    reader.read_exact(&mut body).ok()?;
    serde_json::from_slice(&body).ok()
}

fn chunk(delta: Value, finish: Value) -> String {
    format!(
        "data: {}\n\n",
        json!({"id":"qa","object":"chat.completion.chunk","created":1,"model":"qa-model",
            "choices":[{"index":0,"delta":delta,"finish_reason":finish}]})
    )
}

fn http(socket: &mut TcpStream, status: &str, mime: &str, body: &str) {
    let _ = write!(
        socket,
        "HTTP/1.1 {status}\r\nContent-Type: {mime}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
        body.len()
    );
}

fn stream_start(socket: &mut TcpStream) {
    let _ = write!(
        socket,
        "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nConnection: close\r\n\r\n: keep-alive\n\n"
    );
    let _ = socket.flush();
}

fn say(socket: &mut TcpStream, text: &str) {
    stream_start(socket);
    let _ = write!(
        socket,
        "{}{}data: {}\n\ndata: [DONE]\n\n",
        chunk(json!({"role":"assistant","content":text}), Value::Null),
        chunk(json!({}), json!("stop")),
        json!({"id":"qa","object":"chat.completion.chunk","created":1,"model":"qa-model","choices":[],
            "usage":{"prompt_tokens":15,"completion_tokens":5,"total_tokens":20}})
    );
}

/// 像 DeepSeek 那样：先思考，再把工具参数拆成好几段发。
fn call_tools(socket: &mut TcpStream, round: usize, calls: &[(&str, String)]) {
    stream_start(socket);
    let _ = write!(
        socket,
        "{}{}",
        chunk(
            json!({"role":"assistant","content":null,"reasoning_content":"想一想"}),
            Value::Null
        ),
        chunk(json!({"content":null,"reasoning_content":"该动手了"}), Value::Null)
    );
    for (index, (name, arguments)) in calls.iter().enumerate() {
        let id = format!("call_{round}_{index}");
        let _ = write!(
            socket,
            "{}",
            chunk(
                json!({"tool_calls":[{"index":index,"id":id,"type":"function",
                    "function":{"name":name,"arguments":""}}]}),
                Value::Null
            )
        );
        let letters: Vec<char> = arguments.chars().collect();
        for piece in letters.chunks(24) {
            let piece: String = piece.iter().collect();
            let _ = write!(
                socket,
                "{}",
                chunk(
                    json!({"tool_calls":[{"index":index,"function":{"arguments":piece}}]}),
                    Value::Null
                )
            );
        }
    }
    let _ = write!(
        socket,
        "{}data: [DONE]\n\n",
        chunk(json!({}), json!("tool_calls"))
    );
}

fn write_args(path: &Path, content: &str) -> String {
    json!({"file_path":path,"content":content}).to_string()
}

fn deepseek_error(message: &str, kind: &str) -> String {
    json!({"error":{"message":message,"type":kind,"param":null,"code":"invalid_request_error"}})
        .to_string()
}

fn answer(
    mut socket: TcpStream,
    folder: &Path,
    log: &Mutex<Vec<Value>>,
    active: &AtomicBool,
) {
    let Some(request) = read_request(&socket) else {
        return;
    };
    lock(log).push(request.clone());
    if !has_tools(&request) {
        return say(&mut socket, "测试标题");
    }
    let text = last_user_text(&request);
    let round = rounds(&request);
    let json_mime = "application/json";
    // 上网查资料的小帮手：它手里只有查网页的工具。故意查一分多钟，让 Crush 把它转到后台
    if tool_names(&request).iter().any(|t| t == "web_search") {
        stream_start(&mut socket);
        for _ in 0..66 {
            if !active.load(Ordering::Acquire) || write!(socket, ": keep-alive\n\n").and_then(|()| socket.flush()).is_err() {
                return;
            }
            thread::sleep(Duration::from_secs(1));
        }
        let _ = write!(socket, "{}{}data: [DONE]\n\n",
            chunk(json!({"role":"assistant","content":"QA-FOUND-END 查到了"}), Value::Null),
            chunk(json!({}), json!("stop")));
        return;
    }
    let attempts = lock(log)
        .iter()
        .filter(|r| has_tools(r) && last_user_text(r) == text)
        .count();
    let marker = |name: &str| text.contains(&format!("QA-{name}-END"));
    if marker("401") {
        return http(&mut socket, "401 Unauthorized", json_mime,
            &deepseek_error("Authentication Fails, Your api key: ****-key is invalid", "authentication_error"));
    }
    if marker("402") {
        return http(&mut socket, "402 Payment Required", json_mime,
            &deepseek_error("Insufficient Balance", "unknown_error"));
    }
    if marker("400") {
        return http(&mut socket, "400 Bad Request", json_mime,
            &deepseek_error("Model Not Exist", "invalid_request_error"));
    }
    if marker("429") {
        return http(&mut socket, "429 Too Many Requests", json_mime,
            &deepseek_error("Rate limit reached", "rate_limit_error"));
    }
    if marker("500") {
        return http(&mut socket, "500 Internal Server Error", json_mime,
            &deepseek_error("Server error", "server_error"));
    }
    if marker("ONE503") && attempts == 1 {
        return http(&mut socket, "503 Service Unavailable", json_mime,
            &deepseek_error("Server overloaded", "server_error"));
    }
    if marker("DROP") {
        // 说到一半连接断掉，没有 finish_reason 也没有 [DONE]
        stream_start(&mut socket);
        let _ = write!(socket, "{}", chunk(json!({"role":"assistant","content":"说到一半"}), Value::Null));
        let _ = socket.flush();
        thread::sleep(Duration::from_millis(300));
        return;
    }
    if marker("GARBAGE") {
        stream_start(&mut socket);
        let _ = write!(socket, "data: {{不是 JSON\n\ndata: [DONE]\n\n");
        return;
    }
    if marker("HANG") {
        // 先说半句，然后一直不结束，等用户点停止
        stream_start(&mut socket);
        let _ = write!(socket, "{}", chunk(json!({"role":"assistant","content":"我先看看"}), Value::Null));
        while active.load(Ordering::Acquire) {
            if write!(socket, ": keep-alive\n\n").and_then(|()| socket.flush()).is_err() {
                return;
            }
            thread::sleep(Duration::from_millis(200));
        }
        return;
    }
    if marker("LENGTH") && round == 0 {
        // 字数用完：工具参数写到一半就被掐断
        stream_start(&mut socket);
        let _ = write!(socket, "{}{}{}data: [DONE]\n\n",
            chunk(json!({"role":"assistant","content":null,"reasoning_content":"想一想该动手了"}), Value::Null),
            chunk(json!({"tool_calls":[{"index":0,"id":"call_cut","type":"function",
                "function":{"name":"write","arguments":"{\"file_path\":\"长文.txt\",\"content\":\"写到一"}}]}), Value::Null),
            chunk(json!({}), json!("length")));
        return;
    }
    if marker("LOOP") {
        // 不管结果是什么，一直要求看同一个文件夹；真停不下来时 60 轮后放过
        if round < 60 {
            return call_tools(&mut socket, round, &[("ls", json!({"path":folder}).to_string())]);
        }
        return say(&mut socket, "循环没被拦住");
    }
    // DeepSeek 的规定：思考模式下带着工具继续问时，之前的 reasoning_content 必须原样带回，否则 400
    let forgot = request["messages"].as_array().unwrap().iter().any(|m| {
        m["tool_calls"].as_array().is_some_and(|c| !c.is_empty())
            && m["reasoning_content"].as_str() != Some("想一想该动手了")
    });
    if forgot {
        return http(&mut socket, "400 Bad Request", json_mime,
            &deepseek_error("The `reasoning_content` in the thinking mode must be passed back to the API.", "invalid_request_error"));
    }
    if round == 0 {
        let calls: Vec<(&str, String)> = if marker("MANY") {
            vec![
                ("write", write_args(&folder.join("one.txt"), "一")),
                ("write", write_args(&folder.join("two.txt"), "二")),
            ]
        } else if marker("WRITE") {
            vec![("write", write_args(&folder.join("made.txt"), "写好了"))]
        } else if marker("AGAIN") {
            vec![("write", write_args(&folder.join("again.txt"), "第二份"))]
        } else if marker("OUTSIDE") {
            vec![("write", write_args(&folder.parent().unwrap().join("outside.txt"), "越界"))]
        } else if marker("OVERWRITE") {
            vec![("write", write_args(&folder.join("existing.txt"), "被盖掉了"))]
        } else if marker("BIG") {
            vec![("view", json!({"file_path":folder.join("big.txt")}).to_string())]
        } else if marker("QUESTION") {
            vec![("question", json!({"questions":[{"type":"single_choice","question":"放到哪？","description":"选一个地方",
                "choices":[{"id":"desk","label":"桌面"},{"id":"docs","label":"文档"}]}]}).to_string())]
        } else if marker("BADJSON") {
            vec![("write", "{\"file_path\": \"半".to_owned())]
        } else if marker("MISSING") {
            vec![("view", json!({"file_path":folder.join("没有这个文件.txt")}).to_string())]
        } else if marker("UNKNOWN") {
            vec![("no_such_tool", "{}".to_owned())]
        } else if marker("BIGEDIT") {
            vec![("view", json!({"file_path":folder.join("novel.txt"),"limit":5}).to_string())]
        } else if marker("RESEARCH") {
            vec![("agentic_fetch", json!({"prompt":"查一查"}).to_string())]
        } else if marker("FOUND") {
            vec![("write", write_args(&folder.join("资料.txt"), "查到了"))]
        } else if marker("SHELL") {
            vec![("bash", json!({"command":"del made.txt","description":"删除文件"}).to_string())]
        } else {
            vec![]
        };
        if !calls.is_empty() {
            return call_tools(&mut socket, round, &calls);
        }
    }
    if marker("STEPS") && round < 5 {
        // 一步一步来：新建、改、再改子文件夹里的、跑命令
        let (a, b) = (folder.join("步骤.txt"), folder.join("子文件夹").join("里面.txt"));
        let edit = |file: &Path, from: &str, to: &str| {
            json!({"file_path":file,"old_string":from,"new_string":to}).to_string()
        };
        let step = match round {
            0 => ("write", write_args(&a, "第一版")),
            1 => ("edit", edit(&a, "第一版", "第二版")),
            2 => ("write", write_args(&b, "里面一")),
            3 => ("edit", edit(&b, "里面一", "里面二")),
            _ => ("bash", json!({"command":"echo done > shell.txt","description":"写个标记"}).to_string()),
        };
        thread::sleep(Duration::from_millis(150));
        return call_tools(&mut socket, round, &[step]);
    }
    if marker("BIGEDIT") && round == 1 {
        let (from, to) = text.split_once("把").and_then(|(_, rest)| rest.split_once("改成")).unwrap();
        let to = to.split("。").next().unwrap();
        return call_tools(&mut socket, round, &[("edit",
            json!({"file_path":folder.join("novel.txt"),"old_string":from,"new_string":to}).to_string())]);
    }
    say(&mut socket, "都弄好了");
}

/// 一个真的 Crush 进程加一份和窗口里一样的界面状态。
struct Flow {
    runtime: OfficeRuntime,
    events: Incoming,
    frames: SseFrames,
    log: PathBuf,
    /// 一共弹出来过几张审批卡
    cards: usize,
}

impl Flow {
    async fn open(scratch: &Path, workspace: &Path, endpoint: &str) -> Result<Self, String> {
        let data = scratch.join("data");
        fs::create_dir_all(&data).unwrap();
        let profile = ProviderProfile {
            shared: false,
            base_url: endpoint.to_owned(),
            model: "qa-model".into(),
        };
        let config = scratch.join("config");
        write_json(
            &config.join("crush.json"),
            &provider_configuration(&profile, &profile.model),
        )?;
        let binary =
            Path::new(env!("CARGO_MANIFEST_DIR")).join("binaries/crush-x86_64-pc-windows-msvc.exe");
        let log = scratch.join(format!("crush-{}.log", Uuid::new_v4()));
        let pipe = format!("xiaohei-crush-test-{}", Uuid::new_v4());
        let child = launch_crush(&binary, &data, &config, &log, &pipe, "qa-local-key")?;
        let job = ProcessJob::attach(&child);
        let runtime = OfficeRuntime {
            transport: Transport {
                pipe: format!(r"\\.\pipe\{pipe}"),
            },
            child: Mutex::new(child),
            job: Mutex::new(job),
            closed: AtomicBool::new(false),
            path: canonical_folder(workspace.to_str().unwrap())?,
            data_dir: data,
            client: Uuid::new_v4().to_string(),
            workspace: Mutex::new(String::new()),
            run: Mutex::new(None),
            view: Mutex::new(OfficeView::default()),
            last_message_broadcast: Mutex::new(None),
            message_pending: AtomicBool::new(false),
            log_path: log.clone(),
        };
        let mut ready = false;
        for _ in 0..200 {
            if runtime
                .transport
                .json(Method::GET, "/v1/health", None)
                .await
                .is_ok()
            {
                ready = true;
                break;
            }
            sleep(Duration::from_millis(100)).await;
        }
        if !ready {
            return Err("Crush did not start".into());
        }
        // 和 connect_workspace 同样的顺序
        runtime.attach_workspace().await?;
        let events = runtime.subscribe().await?;
        runtime.restore().await?;
        let saved = read_json(&runtime.trust_file()).unwrap_or_default();
        apply_trust(&runtime, saved).await?;
        Ok(Self {
            runtime,
            events,
            frames: SseFrames::default(),
            log,
            cards: 0,
        })
    }

    async fn send(&self, marker: &str) -> Result<(), String> {
        let session = lock(&self.runtime.view).session.clone().unwrap();
        let run = begin_run(&self.runtime);
        submit_run(&self.runtime, &session, &run, &task(marker)).await
    }

    async fn until(
        &mut self,
        what: &str,
        seconds: u64,
        done: impl Fn(&OfficeView) -> bool,
    ) -> Result<OfficeView, String> {
        let waited = tokio::time::timeout(Duration::from_secs(seconds), async {
            loop {
                {
                    let view = lock(&self.runtime.view);
                    if done(&view) {
                        return Ok::<_, String>(view.clone());
                    }
                }
                let frame = self
                    .events
                    .frame()
                    .await
                    .ok_or("event stream closed")?
                    .map_err(|e| e.to_string())?;
                if let Some(bytes) = frame.data_ref() {
                    for event in self.frames.push(bytes)? {
                        // 和 apply_event 一样：「不用问我」时先替用户放行
                        let allowed = step_to_allow(&lock(&self.runtime.view), &event);
                        if let Some(permission) = allowed {
                            allow_step(&self.runtime, &permission).await?;
                            continue;
                        }
                        self.cards += usize::from(event["type"] == "permission_request");
                        record_event(
                            &mut lock(&self.runtime.view),
                            &mut lock(&self.runtime.run),
                            &event,
                        );
                    }
                }
            }
        })
        .await;
        waited.map_err(|_| {
            let view = serde_json::to_string(&*lock(&self.runtime.view)).unwrap_or_default();
            format!(
                "等不到：{what}；界面状态 {view}；日志 {}",
                read_log_tail(&self.log, 12)
            )
        })?
    }

    async fn finished(&mut self, what: &str, seconds: u64) -> Result<OfficeView, String> {
        let view = self.until(what, seconds, |view| !view.busy).await?;
        if !view.completed {
            return Ok(view);
        }
        // 正式代码也会等一小会儿最后那句话，再判断是真做完了还是半路停了
        let _ = tokio::time::timeout(LAST_WORDS, self.until("", 60, |_| false)).await;
        let mut view = lock(&self.runtime.view);
        settle_run(&mut view);
        Ok(view.clone())
    }

    async fn asked(&mut self, what: &str) -> Result<Value, String> {
        let view = self
            .until(what, 15, |view| !view.permissions.is_empty() || !view.busy)
            .await?;
        view.permissions
            .first()
            .cloned()
            .ok_or_else(|| format!("{what}：没弹审批卡就结束了，{:?}", view.problem))
    }

    async fn decide(&self, permission: &Value, action: &str) -> Result<(), String> {
        self.runtime
            .transport
            .json(
                Method::POST,
                &self.runtime.route("/permissions/grant"),
                Some(json!({"permission":permission,"action":action})),
            )
            .await?;
        lock(&self.runtime.view)
            .permissions
            .retain(|p| p["id"] != permission["id"]);
        Ok(())
    }

    async fn stop(&self) -> Result<(), String> {
        let id = lock(&self.runtime.view).session.clone().unwrap();
        self.runtime
            .transport
            .json(
                Method::POST,
                &self.runtime.route(&format!("/agent/sessions/{id}/cancel")),
                None,
            )
            .await
            .map(|_| ())
    }
}

async fn raw_messages(flow: &Flow) -> Value {
    let id = lock(&flow.runtime.view).session.clone().unwrap();
    flow.runtime
        .transport
        .json(
            Method::GET,
            &flow.runtime.route(&format!("/sessions/{id}/messages")),
            None,
        )
        .await
        .unwrap()
}

/// 「暗号 其他话」→ 发给模型的那句话
fn task(marker: &str) -> String {
    let (code, rest) = marker.split_once(' ').unwrap_or((marker, ""));
    format!("请帮忙 QA-{code}-END {rest}")
}

fn texts(view: &OfficeView) -> String {
    view.messages
        .iter()
        .map(|m| serde_json::to_string(m).unwrap())
        .collect::<Vec<_>>()
        .join("\n")
}

fn with_crush<F>(test: F)
where
    F: AsyncFnOnce(&mut Flow, &FakeModel, &Path, &Path) -> Result<(), String>,
{
    tauri::async_runtime::block_on(async {
        let scratch =
            Scratch(std::env::temp_dir().join(format!("xiaohei-agent-test-{}", Uuid::new_v4())));
        let workspace = scratch.0.join("documents");
        fs::create_dir_all(&workspace).unwrap();
        let workspace = PathBuf::from(canonical_folder(workspace.to_str().unwrap()).unwrap());
        let model = FakeModel::start(workspace.clone());
        let mut flow = Flow::open(&scratch.0, &workspace, &model.endpoint)
            .await
            .unwrap();
        let result = test(&mut flow, &model, &scratch.0, &workspace).await;
        if let Err(error) = result {
            panic!("{error}\n日志：{}", read_log_tail(&flow.log, 20));
        }
    });
}

#[test]
#[ignore = "needs pnpm run prepare:crush; uses only a loopback mock model"]
fn agent_plans_calls_tools_asks_and_finishes() {
    with_crush(async |flow, model, scratch, workspace| {
        // 一次要写两个文件：两张审批卡都要弹，允许一个、拒绝一个
        flow.send("MANY").await?;
        let first = flow.asked("第一张审批卡").await?;
        eprintln!("OBS permission {first}");
        assert!(!workspace.join("one.txt").exists());
        flow.decide(&first, "allow").await?;
        let second = flow.asked("第二张审批卡").await?;
        assert_ne!(first["id"], second["id"]);
        flow.decide(&second, "deny").await?;
        let view = flow.finished("两个工具都有结果", 20).await?;
        eprintln!("OBS after deny problem={:?} completed={} texts={}", view.problem, view.completed, texts(&view));
        eprintln!("OBS deny raw {}", raw_messages(flow).await);
        let written = ["one.txt", "two.txt"]
            .iter()
            .filter(|f| workspace.join(f).exists())
            .count();
        assert_eq!(written, 1, "只有点了允许的那个会写进去");
        let requests = model.agent_requests("QA-MANY-END");
        eprintln!("OBS tools {:?}", tool_names(&requests[0]));
        let question = requests[0]["tools"].as_array().unwrap().iter().find(|t| t["function"]["name"] == "question");
        eprintln!("OBS question tool {question:?}");
        eprintln!("OBS second request {}", requests.last().unwrap()["messages"]);

        // 这次对话里都允许：同类操作不再问
        flow.send("WRITE").await?;
        let ask = flow.asked("写一个文件").await?;
        flow.decide(&ask, "allow_session").await?;
        let view = flow.finished("写完", 20).await?;
        assert!(view.completed, "{:?}", view.problem);
        flow.send("AGAIN").await?;
        let view = flow
            .until("不再问或者又问了", 20, |v| !v.busy || !v.permissions.is_empty())
            .await?;
        eprintln!("OBS allow_session asks again: {}", view.permissions.len());
        if let Some(p) = view.permissions.first() {
            flow.decide(p, "allow").await?;
            flow.finished("第二份", 20).await?;
        }

        fs::write(workspace.join("existing.txt"), "原来的内容").unwrap();
        for marker in ["OVERWRITE", "OUTSIDE", "SHELL"] {
            flow.send(marker).await?;
            let view = flow
                .until(marker, 20, |v| !v.busy || !v.permissions.is_empty())
                .await?;
            eprintln!("OBS {marker} asks={:?}", view.permissions);
            if let Some(p) = view.permissions.first() {
                eprintln!("OBS {marker} dangerous={}", transport::dangerous_permission(p));
                flow.decide(p, "deny").await?;
            }
            let view = flow.finished(marker, 20).await?;
            eprintln!("OBS {marker} problem={:?} completed={}", view.problem, view.completed);
            eprintln!("OBS {marker} results={:?}", model.agent_requests(marker).last().map(tool_results));
        }
        assert_eq!(fs::read_to_string(workspace.join("existing.txt")).unwrap(), "原来的内容");
        assert!(!scratch.join("outside.txt").exists());

        // 「不用问我」：文件夹里外都会直接动手
        flow.runtime.transport.json(Method::POST, &flow.runtime.route("/permissions/mode"), Some(json!({"mode":"sysadmin"}))).await?;
        flow.send("OUTSIDE full").await?;
        let view = flow.until("不用问我档写到外面", 20, |v| !v.busy || !v.permissions.is_empty()).await?;
        eprintln!("OBS FULL outside asks={} wrote={}", view.permissions.len(), scratch.join("outside.txt").exists());
        assert!(view.permissions.is_empty());
        Ok(())
    });
}

#[test]
#[ignore = "needs pnpm run prepare:crush; uses only a loopback mock model"]
fn agent_survives_bad_tool_calls_big_files_and_loops() {
    with_crush(async |flow, model, _scratch, workspace| {
        fs::write(workspace.join("big.txt"), "大".repeat(3_000_000)).unwrap();
        for marker in ["LENGTH", "BADJSON", "MISSING", "UNKNOWN", "BIG"] {
            flow.send(marker).await?;
            let view = flow.finished(marker, 30).await?;
            eprintln!("OBS {marker} problem={:?} completed={} last={:?}", view.problem, view.completed, view.messages.last());
            if marker == "LENGTH" {
                assert!(view.problem.as_deref().is_some_and(|p| p.contains("内容太长")), "{:?}", view.problem);
                assert!(!workspace.join("长文.txt").exists());
            } else {
                assert!(view.completed, "{marker}: {:?}", view.problem);
            }
            let results = model.agent_requests(marker).last().map(tool_results);
            eprintln!("OBS {marker} results={}", format!("{results:?}").chars().take(600).collect::<String>());
        }
        // 小黑问你：选好答案送回去，模型要能看到选的是哪个；不想答也能跳过
        for picked in [Some("docs"), None] {
            flow.send(if picked.is_some() { "QUESTION" } else { "QUESTION 再问一次" }).await?;
            let view = flow.until("弹出问题", 15, |v| !v.questions.is_empty() || !v.busy).await?;
            let batch = view.questions.first().cloned().ok_or("没弹出问题")?;
            eprintln!("OBS question {batch}");
            let id = batch["id"].as_str().unwrap();
            let (route, body) = match picked {
                Some(choice) => ("/questions/answer", json!({"batch_request_id":id,
                    "responses":[{"request_id":batch["questions"][0]["id"],"selected_ids":[choice]}]})),
                None => ("/questions/cancel", json!({"batch_request_id":id})),
            };
            flow.runtime.transport.json(Method::POST, &flow.runtime.route(route), Some(body)).await?;
            let view = flow.finished("答完问题", 20).await?;
            eprintln!("OBS question end problem={:?} completed={}", view.problem, view.completed);
            eprintln!("OBS question results {:?}", model.agent_requests("QA-QUESTION-END").last().map(tool_results));
            eprintln!("OBS question last {:?}", view.messages.last());
            assert!(view.questions.is_empty() && view.problem.is_none(), "{:?}", view.problem);
        }

        flow.send("LOOP").await?;
        let started = Instant::now();
        let view = flow.finished("死循环", 120).await?;
        let raw = raw_messages(flow).await;
        let tail = raw.as_array().unwrap();
        eprintln!("OBS LOOP raw tail {:?}", &tail[tail.len() - 2..]);
        eprintln!("OBS LOOP rounds={} secs={:?} problem={:?} last={:?}", model.agent_requests("LOOP").len(), started.elapsed(), view.problem, view.messages.last());
        assert!(model.agent_requests("LOOP").len() < 30, "死循环没有被拦下来");
        assert!(view.problem.as_deref().is_some_and(|p| p.contains("重复同一步")), "{:?}", view.problem);
        Ok(())
    });
}

#[test]
#[ignore = "needs pnpm run prepare:crush; uses only a loopback mock model"]
fn agent_reports_model_errors_and_recovers() {
    with_crush(async |flow, model, _scratch, _workspace| {
        for marker in ["401", "402", "400", "ONE503", "GARBAGE", "DROP", "429", "500"] {
            flow.send(marker).await?;
            let started = Instant::now();
            let view = flow.finished(marker, 90).await?;
            eprintln!("OBS {marker} secs={:?} tries={} problem={:?} completed={} last={:?}",
                started.elapsed(), model.agent_requests(marker).len(), view.problem, view.completed, view.messages.last());
            if marker == "ONE503" {
                assert!(view.completed, "接口偶尔忙一下，应该自己重试成功");
            } else {
                assert!(!view.completed && view.problem.is_some(), "{marker} 没告诉用户出错了");
            }
            // 出错之后马上再说一句，必须能接着用
            flow.send("PLAIN").await?;
            let view = flow.finished("出错后重新发", 20).await?;
            assert!(view.completed, "{marker} 之后恢复不了：{:?}", view.problem);
        }
        Ok(())
    });
}

#[test]
#[ignore = "needs pnpm run prepare:crush; uses only a loopback mock model"]
fn agent_stops_switches_sessions_and_keeps_trust_after_restart() {
    with_crush(async |flow, model, scratch, workspace| {
        // 说到一半点停止
        flow.send("HANG").await?;
        flow.until("半句话", 15, |v| texts(v).contains("我先看看")).await?;
        let started = Instant::now();
        flow.stop().await?;
        let view = flow.finished("停下来", 15).await?;
        eprintln!("OBS STOP secs={:?} problem={:?} completed={} texts={}", started.elapsed(), view.problem, view.completed, texts(&view));
        assert!(!view.completed && view.problem.is_none(), "{:?}", view.problem);

        // 等审批时点停止
        flow.send("WRITE").await?;
        flow.asked("审批卡").await?;
        flow.stop().await?;
        let view = flow.finished("审批时停下来", 15).await?;
        assert!(view.permissions.is_empty() && view.problem.is_none());
        assert!(!workspace.join("made.txt").exists());

        // 换一段对话再换回来
        let first = view.session.clone().unwrap();
        let created = flow.runtime.transport.json(Method::POST, &flow.runtime.route("/sessions"), Some(json!({"title":"新任务"}))).await?;
        let second = created["id"].as_str().unwrap().to_owned();
        flow.runtime.show_session(Some(second.clone())).await?;
        flow.send("PLAIN").await?;
        flow.finished("第二段对话", 20).await?;
        assert!(!texts(&lock(&flow.runtime.view)).contains("我先看看"));
        flow.runtime.show_session(Some(first.clone())).await?;
        assert!(texts(&lock(&flow.runtime.view)).contains("我先看看"));

        // 只出主意档：模型手里不该有写文件的工具
        for (mode, agent) in [("normal", "plan")] {
            flow.runtime.transport.json(Method::POST, &flow.runtime.route("/permissions/mode"), Some(json!({"mode":mode}))).await?;
            flow.runtime.transport.json(Method::POST, &flow.runtime.route("/agent/main"), Some(json!({"agent_id":agent}))).await?;
        }
        flow.send("PLAIN 计划").await?;
        flow.finished("只出主意", 20).await?;
        let planned = lock(&model.requests).iter().rev().find(|r| has_tools(r)).cloned().unwrap();
        eprintln!("OBS plan tools {:?}", tool_names(&planned));
        assert!(!tool_names(&planned).iter().any(|t| matches!(t.as_str(), "write" | "edit" | "multiedit" | "bash" | "download")));

        // 关掉再打开：没在这里选过档位（上面是直接改 Crush 的），界面是“动手前问我”，模型那边也必须真的是这一档
        flow.runtime.remember_session()?;
        flow.runtime.stop();
        sleep(Duration::from_millis(500)).await;
        let mut reopened = Flow::open(scratch, workspace, &model.endpoint).await?;
        assert_eq!(lock(&reopened.runtime.view).session.as_deref(), Some(first.as_str()));
        assert!(texts(&lock(&reopened.runtime.view)).contains("我先看看"));
        reopened.send("PLAIN 重开").await?;
        reopened.finished("重开之后", 20).await?;
        let after = lock(&model.requests).iter().rev().find(|r| has_tools(r)).cloned().unwrap();
        eprintln!("OBS reopened tools {:?}", tool_names(&after));
        assert!(tool_names(&after).iter().any(|t| t == "write"), "重开后还停在只出主意");
        reopened.send("WRITE").await?;
        let ask = reopened.asked("重开后仍然先问").await?;
        reopened.decide(&ask, "allow").await?;
        reopened.finished("重开后写文件", 20).await?;
        assert!(workspace.join("made.txt").exists());
        Ok(())
    });
}

#[test]
#[ignore = "needs pnpm run prepare:crush; uses only a loopback mock model"]
fn agent_never_asks_again_once_told_not_to() {
    with_crush(async |flow, model, scratch, workspace| {
        let steps_done = |folder: &Path| {
            assert_eq!(fs::read_to_string(folder.join("步骤.txt")).unwrap(), "第二版");
            assert_eq!(fs::read_to_string(folder.join("子文件夹/里面.txt")).unwrap(), "里面二");
            assert!(folder.join("shell.txt").exists());
            for name in ["步骤.txt", "子文件夹/里面.txt", "shell.txt"] {
                fs::remove_file(folder.join(name)).unwrap();
            }
        };
        assert_eq!(lock(&flow.runtime.view).trust, Trust::Ask, "没选过就该先问");

        // 先问我：五步问五次，一次都不能少
        flow.send("STEPS 先问").await?;
        for step in 1..=5 {
            let card = flow.asked(&format!("第 {step} 步")).await?;
            assert!(step < 5 || !workspace.join("shell.txt").exists());
            flow.decide(&card, "allow").await?;
        }
        let view = flow.finished("五步做完", 30).await?;
        assert!(view.completed, "{:?}", view.problem);
        assert_eq!(flow.cards, 5);
        steps_done(workspace);

        // 做到一半嫌烦：当场换成「不用问我」，眼前这张和后面的都不用再点
        flow.send("STEPS 半路换档").await?;
        flow.asked("第一步").await?;
        assert!(change_trust(&flow.runtime, Trust::Plan).await.is_err(), "做到一半不能换成只出主意");
        change_trust(&flow.runtime, Trust::Full).await?;
        assert!(lock(&flow.runtime.view).permissions.is_empty());
        let view = flow.finished("换档后自己做完", 30).await?;
        assert!(view.completed, "{:?}", view.problem);
        assert_eq!(flow.cards, 6);
        steps_done(workspace);

        // 换档时已经并排等着的几步，也不能再冒出来
        change_trust(&flow.runtime, Trust::Ask).await?;
        flow.send("MANY 半路换档").await?;
        flow.asked("两张里的第一张").await?;
        change_trust(&flow.runtime, Trust::Full).await?;
        let view = flow.finished("两个文件都写完", 30).await?;
        assert!(view.completed && workspace.join("one.txt").exists() && workspace.join("two.txt").exists());
        assert_eq!(flow.cards, 7);

        // 从头到尾都开着：连着几件事、换对话，一张卡都不弹
        for marker in ["STEPS 全程", "WRITE", "AGAIN"] {
            flow.send(marker).await?;
            let view = flow.finished(marker, 30).await?;
            assert!(view.completed, "{marker}: {:?}", view.problem);
        }
        steps_done(workspace);
        let created = flow.runtime.transport.json(Method::POST, &flow.runtime.route("/sessions"), Some(json!({"title":"新任务"}))).await?;
        flow.runtime.show_session(created["id"].as_str().map(str::to_owned)).await?;
        flow.send("STEPS 新对话").await?;
        flow.finished("新对话", 30).await?;
        steps_done(workspace);
        assert_eq!(flow.cards, 7);
        let offered = lock(&model.requests).iter().rev().find(|r| has_tools(r)).map(tool_names).unwrap();
        assert!(!offered.iter().any(|t| HELPER_TOOLS.contains(&t.as_str())), "{offered:?}");

        // 关掉小黑再打开（换模型、点重新连接也是这条路）：还是「不用问我」
        flow.runtime.remember_session()?;
        flow.runtime.stop();
        sleep(Duration::from_millis(500)).await;
        let mut reopened = Flow::open(scratch, workspace, &model.endpoint).await?;
        assert_eq!(lock(&reopened.runtime.view).trust, Trust::Full);
        reopened.send("STEPS 重开").await?;
        let view = reopened.finished("重开之后", 30).await?;
        assert!(view.completed, "{:?}", view.problem);
        assert_eq!(reopened.cards, 0, "重开以后又开始问了");
        steps_done(workspace);

        // 做到一半想收紧，马上就开始问
        reopened.send("STEPS 收紧").await?;
        reopened.until("开始动手", 15, |v| texts(v).contains("write")).await?;
        change_trust(&reopened.runtime, Trust::Ask).await?;
        let card = reopened.asked("收紧以后要问").await?;
        reopened.decide(&card, "deny").await?;
        reopened.finished("拒绝以后停下", 20).await?;

        // 收紧和「只出主意」同样记住：重开后不能自己放开
        change_trust(&reopened.runtime, Trust::Plan).await?;
        reopened.runtime.stop();
        sleep(Duration::from_millis(500)).await;
        let mut planning = Flow::open(scratch, workspace, &model.endpoint).await?;
        assert_eq!(lock(&planning.runtime.view).trust, Trust::Plan);
        planning.send("PLAIN 只看看").await?;
        planning.finished("只出主意", 20).await?;
        let offered = lock(&model.requests).iter().rev().find(|r| has_tools(r)).map(tool_names).unwrap();
        assert!(!offered.iter().any(|t| matches!(t.as_str(), "write" | "edit" | "bash")), "{offered:?}");
        change_trust(&planning.runtime, Trust::Ask).await?;
        fs::remove_file(workspace.join("made.txt")).unwrap();
        planning.send("WRITE 又能动手").await?;
        planning.asked("换回先问我").await?;
        planning.runtime.stop();
        Ok(())
    });
}

#[test]
#[ignore = "needs pnpm run prepare:crush; uses only a loopback mock model"]
fn agent_edits_a_big_text_file_without_losing_the_connection() {
    with_crush(async |flow, model, scratch, workspace| {
        let novel: String = (0..60_000).map(|i| format!("第{i}行，写了一些字\n")).collect();
        assert!(novel.len() > 1_500_000);
        let file = workspace.join("novel.txt");
        fs::write(&file, &novel).unwrap();
        for (turn, trust) in [Trust::Ask, Trust::Ask, Trust::Full, Trust::Full].into_iter().enumerate() {
            change_trust(&flow.runtime, trust).await?;
            let line = 30_000 + turn;
            flow.send(&format!("BIGEDIT 把第{line}行改成第{line}号。")).await?;
            if trust == Trust::Ask {
                let card = flow.asked("大文件的审批卡").await?;
                let size = card.to_string().len();
                assert!(size < 10_000, "卡片太大：{size}");
                assert!(card["params"]["new_content"].as_str().unwrap().contains(&format!("第{line}号")));
                assert_eq!(card["params"]["shortened"], true);
                flow.decide(&card, "allow").await?;
            }
            let view = flow.finished("改完大文件", 40).await?;
            assert!(view.completed && view.problem.is_none(), "{:?} {:?}", view.problem, model.agent_requests("BIGEDIT").last().map(tool_results));
            let now = fs::read_to_string(&file).unwrap();
            assert!(now.contains(&format!("第{line}号")), "第 {turn} 次没改上");
            assert_eq!(now.lines().count(), 60_000);
        }
        // 旧新全文都存在对话里，几次就十几 MB 了：重开还得读得回来
        let raw = raw_messages(flow).await.to_string().len();
        eprintln!("OBS BIGEDIT history bytes={raw}");
        flow.runtime.remember_session()?;
        flow.runtime.stop();
        sleep(Duration::from_millis(500)).await;
        let reopened = Flow::open(scratch, workspace, &model.endpoint).await?;
        assert!(texts(&lock(&reopened.runtime.view)).contains("BIGEDIT"));
        reopened.runtime.stop();
        Ok(())
    });
}

#[test]
#[ignore = "needs pnpm run prepare:crush; uses only a loopback mock model"]
fn agent_is_not_done_while_research_runs_in_the_background() {
    with_crush(async |flow, model, _scratch, workspace| {
        change_trust(&flow.runtime, Trust::Full).await?;
        let started = Instant::now();
        flow.send("RESEARCH").await?;
        let view = flow.until("说做完了，或者资料写好了", 120, |v| !v.busy).await?;
        eprintln!("OBS RESEARCH secs={:?} problem={:?} completed={} texts={}", started.elapsed(), view.problem, view.completed, texts(&view));
        eprintln!("OBS RESEARCH results={:?}", model.agent_requests("RESEARCH").last().map(tool_results));
        assert!(started.elapsed() > Duration::from_secs(60), "没等到转后台那一步");
        assert!(workspace.join("资料.txt").exists(), "资料还没写好就说做完了");
        assert!(view.completed && flow.cards == 0, "{:?}", view.problem);
        // 之后还能接着用
        flow.send("PLAIN").await?;
        assert!(flow.finished("接着用", 20).await?.completed);
        Ok(())
    });
}
