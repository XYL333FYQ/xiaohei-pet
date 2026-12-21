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

const CONTENT: &str = "Xiaohei approved this test write.\n";

fn requested_write(request: &Value, workspace: &Path) -> Option<Value> {
    let messages = request["messages"].as_array()?;
    let last_user = messages
        .iter()
        .rposition(|message| message["role"] == "user")?;
    if messages[last_user + 1..]
        .iter()
        .any(|message| message["role"] == "tool")
    {
        return None;
    }
    let prompt = messages[last_user]["content"].to_string();
    let filename = if prompt.contains("XIAOHEI-QA-DENY") {
        "denied.txt"
    } else if prompt.contains("XIAOHEI-QA-ALLOW") {
        "approved.txt"
    } else if prompt.contains("XIAOHEI-QA-CANCEL") {
        "cancelled.txt"
    } else if prompt.contains("XIAOHEI-QA-FULL") {
        "trusted.txt"
    } else {
        return None;
    };
    let tool = request["tools"]
        .as_array()?
        .iter()
        .find_map(|tool| {
            let function = &tool["function"];
            let properties = &function["parameters"]["properties"];
            (properties["file_path"].is_object() && properties["content"].is_object())
                .then(|| function["name"].as_str())
                .flatten()
        })
        .expect("Crush should advertise a text-write tool");
    Some(json!({
        "id":format!("qa-write-{filename}"), "type":"function", "function":{
            "name":tool, "arguments":json!({"file_path":workspace.join(filename), "content":CONTENT}).to_string()
        }
    }))
}

fn model_response(socket: TcpStream, workspace: &Path) {
    let _ = socket.set_read_timeout(Some(Duration::from_secs(10)));
    let mut connection = BufReader::new(socket);
    let content_length = loop {
        let mut line = String::new();
        if connection.read_line(&mut line).unwrap_or(0) == 0 {
            return;
        }
        if let Some((name, value)) = line.split_once(':') {
            if name.eq_ignore_ascii_case("content-length") {
                let count = value.trim().parse::<usize>().unwrap();
                loop {
                    line.clear();
                    if connection.read_line(&mut line).unwrap_or(0) == 0 || line.trim().is_empty() {
                        break;
                    }
                }
                break count;
            }
        }
        if line.trim().is_empty() {
            return;
        }
    };
    assert!(content_length < 2_000_000);
    let mut request = vec![0; content_length];
    connection.read_exact(&mut request).unwrap();
    let request: Value = serde_json::from_slice(&request).unwrap();
    let tool_call = requested_write(&request, workspace);
    let finish = if tool_call.is_some() {
        "tool_calls"
    } else {
        "stop"
    };
    let message = match tool_call {
        Some(mut call) => {
            if request["stream"] == true {
                call["index"] = json!(0);
            }
            json!({"role":"assistant", "tool_calls":[call]})
        }
        None => json!({"role":"assistant", "content":"XIAOHEI-QA-OK"}),
    };
    let body = if request["stream"] == true {
        [
            json!({"id":"qa-message","object":"chat.completion.chunk","created":1,"model":"qa-model","choices":[{"index":0,"delta":message,"finish_reason":null}]}),
            json!({"id":"qa-message","object":"chat.completion.chunk","created":1,"model":"qa-model","choices":[{"index":0,"delta":{},"finish_reason":finish}],"usage":{"prompt_tokens":15,"completion_tokens":5,"total_tokens":20}}),
        ].map(|value| format!("data: {value}\n\n")).join("") + "data: [DONE]\n\n"
    } else {
        json!({"id":"qa-message","object":"chat.completion","created":1,"model":"qa-model","choices":[{"index":0,"message":message,"finish_reason":finish}],"usage":{"prompt_tokens":15,"completion_tokens":5,"total_tokens":20}}).to_string()
    };
    let mime = if request["stream"] == true {
        "text/event-stream"
    } else {
        "application/json"
    };
    let _ = write!(connection.get_mut(), "HTTP/1.1 200 OK\r\nContent-Type: {mime}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}", body.len());
}

#[test]
#[ignore = "needs pnpm run prepare:crush; uses only a loopback mock model"]
fn native_crush_connects_and_completes_a_verbatim_prompt() {
    verify_native_crush(Scenario::VerbatimPrompt);
}

#[test]
#[ignore = "needs pnpm run prepare:crush; uses only a loopback mock model"]
fn native_crush_switches_agents_and_exercises_file_trust_levels() {
    verify_native_crush(Scenario::WriteApproval);
}

#[test]
#[ignore = "needs pnpm run prepare:crush; uses only a loopback mock model"]
fn native_crush_cancels_a_pending_run_and_restores_the_session() {
    verify_native_crush(Scenario::CancelAndRestore);
}

enum Scenario {
    VerbatimPrompt,
    WriteApproval,
    CancelAndRestore,
}

async fn wait_for_event(
    events: &mut Incoming,
    frames: &mut SseFrames,
    event_type: &str,
    session_id: &str,
) -> Result<Value, String> {
    tokio::time::timeout(Duration::from_secs(12), async {
        while let Some(frame) = events.frame().await {
            let frame = frame.map_err(|error| error.to_string())?;
            if let Some(bytes) = frame.data_ref() {
                for event in frames.push(bytes)? {
                    let payload = &event["payload"]["payload"];
                    if event["type"] == event_type && payload["session_id"] == session_id {
                        return Ok(payload.clone());
                    }
                }
            }
        }
        Err(format!("Crush event stream closed before {event_type}"))
    })
    .await
    .map_err(|_| format!("Crush did not emit {event_type}"))?
}

async fn check_write_permission(
    runtime: &OfficeRuntime,
    workspace: &Path,
    id: &str,
    mut events: Incoming,
) -> Result<(), String> {
    let mut frames = SseFrames::default();
    set_trust(runtime, "normal", "plan").await?;
    let run = Uuid::new_v4().to_string();
    runtime
        .transport
        .json(
            Method::POST,
            &runtime.route("/agent"),
            Some(prompt_body(id, &run, "请给一条简短计划。")),
        )
        .await?;
    let planned = wait_for_event(&mut events, &mut frames, "run_complete", id).await?;
    assert_eq!(planned["run_id"], run);
    assert_ne!(planned["cancelled"], true);
    assert!(planned["error"].as_str().unwrap_or_default().is_empty());
    set_trust(runtime, "normal", "coder").await?;

    for (action, prompt, filename) in [
        ("deny", "XIAOHEI-QA-DENY", "denied.txt"),
        ("allow", "XIAOHEI-QA-ALLOW", "approved.txt"),
    ] {
        let file = workspace.join(filename);
        runtime
            .transport
            .json(
                Method::POST,
                &runtime.route("/agent"),
                Some(prompt_body(id, &Uuid::new_v4().to_string(), prompt)),
            )
            .await?;
        let permission = wait_for_event(&mut events, &mut frames, "permission_request", id).await?;
        assert!(permission["id"].is_string());
        assert!(!file.exists(), "Crush wrote before the approval decision");
        runtime
            .transport
            .json(
                Method::POST,
                &runtime.route("/permissions/grant"),
                Some(json!({"permission":permission,"action":action})),
            )
            .await?;
        wait_for_event(&mut events, &mut frames, "run_complete", id).await?;
        if action == "allow" {
            assert_eq!(fs::read_to_string(file).unwrap(), CONTENT);
        } else {
            assert!(!file.exists(), "Crush wrote despite a denial");
        }
    }

    set_trust(runtime, "sysadmin", "coder").await?;
    let file = workspace.join("trusted.txt");
    let run = Uuid::new_v4().to_string();
    runtime
        .transport
        .json(
            Method::POST,
            &runtime.route("/agent"),
            Some(prompt_body(id, &run, "XIAOHEI-QA-FULL")),
        )
        .await?;
    let completed = wait_for_event(&mut events, &mut frames, "run_complete", id).await?;
    assert_eq!(completed["run_id"], run);
    assert!(completed["error"].as_str().unwrap_or_default().is_empty());
    assert_eq!(fs::read_to_string(file).unwrap(), CONTENT);
    Ok(())
}

async fn set_trust(runtime: &OfficeRuntime, mode: &str, agent: &str) -> Result<(), String> {
    runtime
        .transport
        .json(
            Method::POST,
            &runtime.route("/permissions/mode"),
            Some(json!({"mode":mode})),
        )
        .await?;
    runtime
        .transport
        .json(
            Method::POST,
            &runtime.route("/agent/main"),
            Some(json!({"agent_id":agent})),
        )
        .await?;
    Ok(())
}

async fn check_cancel_and_restore(
    runtime: &OfficeRuntime,
    workspace: &Path,
    id: &str,
    mut events: Incoming,
) -> Result<(), String> {
    const ORIGINAL: &str = "  保留这段本地会话。  ";
    let run = Uuid::new_v4().to_string();
    let mut frames = SseFrames::default();
    let route = runtime.route("/agent");
    runtime
        .transport
        .json(Method::POST, &route, Some(prompt_body(id, &run, ORIGINAL)))
        .await?;
    wait_for_event(&mut events, &mut frames, "run_complete", id).await?;
    runtime.remember_session()?;
    assert_eq!(
        read_json::<String>(&runtime.data_dir.join("xiaohei-session.json")).as_deref(),
        Some(id)
    );

    let run = Uuid::new_v4().to_string();
    runtime
        .transport
        .json(
            Method::POST,
            &route,
            Some(prompt_body(id, &run, "XIAOHEI-QA-CANCEL")),
        )
        .await?;
    let permission = wait_for_event(&mut events, &mut frames, "permission_request", id).await?;
    let file = workspace.join("cancelled.txt");
    assert!(!file.exists());
    drop(events);
    *lock(&runtime.view) = OfficeView::default();
    let mut events = runtime.subscribe().await?;
    let mut frames = SseFrames::default();
    runtime.restore().await?;
    {
        let view = lock(&runtime.view);
        assert!(view.connected && view.busy);
        assert_eq!(view.session.as_deref(), Some(id));
        let messages = serde_json::to_value(&view.messages).unwrap();
        let messages = messages.as_array().unwrap();
        assert!(messages.iter().any(|message| message["text"] == ORIGINAL));
        assert!(messages
            .iter()
            .any(|message| message["text"] == "XIAOHEI-QA-OK"));
    }

    let replay = wait_for_event(&mut events, &mut frames, "permission_request", id).await?;
    assert_eq!(replay["id"], permission["id"]);
    runtime
        .transport
        .json(
            Method::POST,
            &runtime.route(&format!("/agent/sessions/{id}/cancel")),
            None,
        )
        .await?;
    let cancelled = wait_for_event(&mut events, &mut frames, "run_complete", id).await?;
    assert_eq!(cancelled["run_id"], run);
    assert_eq!(cancelled["cancelled"], true);
    assert!(!file.exists());
    runtime.restore().await?;
    let view = lock(&runtime.view);
    assert!(view.connected && !view.busy);
    assert_eq!(view.session.as_deref(), Some(id));
    Ok(())
}

fn verify_native_crush(scenario: Scenario) {
    tauri::async_runtime::block_on(async {
        let scratch =
            Scratch(std::env::temp_dir().join(format!("xiaohei-office-test-{}", Uuid::new_v4())));
        let workspace = scratch.0.join("documents");
        let data = scratch.0.join("data");
        fs::create_dir_all(&workspace).unwrap();
        fs::create_dir_all(&data).unwrap();
        let host = TcpListener::bind(("127.0.0.1", 0)).unwrap();
        let endpoint = format!("http://{}/v1", host.local_addr().unwrap());
        host.set_nonblocking(true).unwrap();
        let running = Arc::new(AtomicBool::new(true));
        let active = running.clone();
        let model_workspace = workspace.clone();
        let server = thread::spawn(move || {
            while active.load(Ordering::Acquire) {
                match host.accept() {
                    Ok((socket, _)) => model_response(socket, &model_workspace),
                    Err(e) if e.kind() == std::io::ErrorKind::WouldBlock => {
                        thread::sleep(Duration::from_millis(20))
                    }
                    Err(_) => break,
                }
            }
        });
        let verify = async {
            let profile = ProviderProfile {
                shared: false,
                base_url: endpoint,
                model: "qa-model".into(),
            };
            let config = scratch.0.join("config");
            write_json(
                &config.join("crush.json"),
                &provider_configuration(&profile, &profile.model),
            )?;
            let binary = Path::new(env!("CARGO_MANIFEST_DIR"))
                .join("binaries/crush-x86_64-pc-windows-msvc.exe");
            let log = scratch.0.join("crush.log");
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
            let mut health = Err("Crush service did not start".to_string());
            for _ in 0..200 {
                health = runtime
                    .transport
                    .json(Method::GET, "/v1/health", None)
                    .await;
                if health.is_ok() {
                    break;
                }
                if lock(&runtime.child)
                    .try_wait()
                    .map_err(|e| e.to_string())?
                    .is_some()
                {
                    break;
                }
                sleep(Duration::from_millis(100)).await;
            }
            health.map_err(|e| format!("{e}; {}", fs::read_to_string(&log).unwrap_or_default()))?;
            let version = runtime
                .transport
                .json(Method::GET, "/v1/version", None)
                .await?;
            assert_eq!(
                version["version"].as_str().unwrap().trim_start_matches('v'),
                CRUSH_VERSION
            );
            runtime.attach_workspace().await?;
            let mut events = runtime.subscribe().await?;
            let created = runtime
                .transport
                .json(
                    Method::POST,
                    &runtime.route("/sessions"),
                    Some(json!({"title":"QA"})),
                )
                .await?;
            let id = created["id"].as_str().ok_or("no session id")?.to_owned();
            runtime.show_session(Some(id.clone())).await?;
            assert!(runtime.read_sessions().await?.iter().any(|s| s.id == id));
            for mode in ["sysadmin", "normal"] {
                runtime
                    .transport
                    .json(
                        Method::POST,
                        &runtime.route("/permissions/mode"),
                        Some(json!({"mode":mode})),
                    )
                    .await?;
            }

            match scenario {
                Scenario::WriteApproval => {
                    return check_write_permission(&runtime, &workspace, &id, events)
                        .await
                        .map_err(|e| {
                            format!("{e}; {}", fs::read_to_string(&log).unwrap_or_default())
                        });
                }
                Scenario::CancelAndRestore => {
                    return check_cancel_and_restore(&runtime, &workspace, &id, events)
                        .await
                        .map_err(|e| {
                            format!("{e}; {}", fs::read_to_string(&log).unwrap_or_default())
                        });
                }
                Scenario::VerbatimPrompt => {}
            }

            let original = "  请只回答一个 QA 确认。  ";
            let route = runtime.route(&format!("/sessions/{id}/messages"));
            runtime
                .transport
                .json(
                    Method::POST,
                    &runtime.route("/agent"),
                    Some(prompt_body(&id, &Uuid::new_v4().to_string(), original)),
                )
                .await?;
            for _ in 0..60 {
                let history = runtime.transport.json(Method::GET, &route, None).await?;
                let messages = history
                    .as_array()
                    .into_iter()
                    .flatten()
                    .filter_map(display_message)
                    .map(|message| serde_json::to_value(message).unwrap())
                    .collect::<Vec<_>>();
                if messages.iter().any(|msg| msg["text"] == "XIAOHEI-QA-OK") {
                    assert!(messages.iter().any(|msg| msg["text"] == original));
                    let observed = tokio::time::timeout(Duration::from_secs(3), async {
                        let mut frames = SseFrames::default();
                        let mut final_message = false;
                        let mut run_complete = false;
                        while let Some(frame) = events.frame().await {
                            let frame = frame.map_err(|e| e.to_string())?;
                            let Some(bytes) = frame.data_ref() else {
                                continue;
                            };
                            for event in frames.push(bytes)? {
                                let payload = &event["payload"]["payload"];
                                if payload["session_id"] != id {
                                    continue;
                                }
                                if event["type"] == "message" {
                                    if let Some(message) = display_message(payload) {
                                        final_message |= serde_json::to_value(message).unwrap()
                                            ["text"]
                                            == "XIAOHEI-QA-OK";
                                    }
                                } else if event["type"] == "run_complete" {
                                    run_complete = true;
                                }
                            }
                            if final_message && run_complete {
                                return Ok::<(), String>(());
                            }
                        }
                        Err("Crush event stream closed before completion".into())
                    })
                    .await
                    .map_err(|_| {
                        "Crush event stream did not emit result and completion".to_string()
                    })?;
                    observed?;
                    return Ok::<(), String>(());
                }
                sleep(Duration::from_millis(100)).await;
            }
            Err(format!(
                "Crush did not complete the mock turn: {}",
                fs::read_to_string(&log).unwrap_or_default()
            ))
        }
        .await;
        running.store(false, Ordering::Release);
        let _ = server.join();
        verify.unwrap();
    });
}
