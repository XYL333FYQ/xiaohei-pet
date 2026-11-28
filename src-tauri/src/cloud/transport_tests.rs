use super::*;
use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};

#[test]
fn cancelling_a_live_stream_drops_the_http_request_and_ignores_its_action() {
    tauri::async_runtime::block_on(async {
        let listener = tokio::net::TcpListener::bind(("127.0.0.1", 0))
            .await
            .unwrap();
        let endpoint = format!("http://{}/stream", listener.local_addr().unwrap());
        let server = tokio::spawn(async move {
            let (socket, _) = listener.accept().await.unwrap();
            let mut socket = BufReader::new(socket);
            let mut length = 0;
            loop {
                let mut line = String::new();
                assert!(socket.read_line(&mut line).await.unwrap() > 0);
                if line == "\r\n" {
                    break;
                }
                if let Some((field, value)) = line.split_once(':') {
                    if field.eq_ignore_ascii_case("content-length") {
                        length = value.trim().parse::<usize>().unwrap();
                    }
                }
            }
            let mut body = vec![0; length];
            socket.read_exact(&mut body).await.unwrap();
            assert_eq!(
                serde_json::from_slice::<Value>(&body).unwrap()["stream"],
                true
            );
            let frame = json!({"choices":[{"delta":{"content":"{\"speech\":\"收到"}}]});
            socket.get_mut().write_all(format!("HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nConnection: close\r\n\r\ndata: {frame}\n\n").as_bytes()).await.unwrap();
            let mut b = [0u8; 1];
            let closed = tokio::time::timeout(Duration::from_secs(5), socket.read(&mut b))
                .await
                .unwrap();
            assert!(matches!(closed, Ok(0) | Err(_)), "client still connected");
        });
        let (handle, registration) = AbortHandle::new_pair();
        let (seen, wait) = tokio::sync::oneshot::channel();
        let client = Client::builder().no_proxy().build().unwrap();
        let call = tokio::spawn(Abortable::new(
            async move {
                let mut seen = Some(seen);
                let response = request_completion(
                    &client,
                    &endpoint,
                    "test",
                    &streaming_payload(DEFAULT_MODEL, Vec::new(), false),
                )
                .await
                .unwrap();
                stream::receive(response, ReplyContext::default(), |kind, part| {
                    if matches!(kind, stream::DeltaKind::Speech) && part == "收到" {
                        if let Some(tx) = seen.take() {
                            let _ = tx.send(());
                        }
                    }
                })
                .await
            },
            registration,
        ));
        tokio::time::timeout(Duration::from_secs(5), wait)
            .await
            .unwrap()
            .unwrap();
        handle.abort();
        assert!(call.await.unwrap().is_err());
        server.await.unwrap();
    })
}

#[test]
fn complete_terminal_json_is_required_before_publishing_any_motion() {
    tauri::async_runtime::block_on(async {
        let token = json!({"choices":[{"delta":{"content":"{\"speech\":\"到了\",\"action\":"},"finish_reason":"stop"}]});
        for data in [
            format!("data: {token}\n\n"),
            format!("data: {token}\n\ndata: [DONE]\n\n"),
        ] {
            let response = reqwest::Response::from(hyper::Response::new(data));
            let mut text = String::new();
            assert!(
                stream::receive(response, ReplyContext::default(), |kind, part| {
                    if matches!(kind, stream::DeltaKind::Speech) {
                        text.push_str(part);
                    }
                })
                .await
                .is_err()
            );
            assert_eq!(text, "到了");
        }
    })
}

#[test]
fn pre_upgrade_memory_ids_survive_and_relevant_old_preference_beats_recent_noise() {
    let mut db = Connection::open_in_memory().unwrap();
    db.execute_batch(
        "CREATE TABLE memories(id INTEGER PRIMARY KEY AUTOINCREMENT,text TEXT NOT NULL UNIQUE);
        INSERT INTO memories(id,text) VALUES(42,'喜欢白色头发');",
    )
    .unwrap();
    init_db(&db).unwrap();
    init_db(&db).unwrap();
    for n in 0..40 {
        store_memory(&db, &format!("常用笔记 {n}")).unwrap();
    }
    let recalled = relevant_memories(&db, "今天换成白色头发").unwrap();
    assert_eq!(recalled[0].id, 42);
    let (_, _, _, new) = save_turn(
        &mut db,
        None,
        "我喜欢桂花",
        "记好了",
        &["喜欢白色头发".into(), "喜欢桂花".into()],
        false,
    )
    .unwrap();
    assert_eq!(new.len(), 1);
    db.execute("DELETE FROM memories WHERE id=?1", [new[0].id])
        .unwrap();
    assert!(!list_memories(&db)
        .unwrap()
        .iter()
        .any(|m| m.text == "喜欢桂花"));
}

#[test]
fn cancelling_other_turn_does_not_revoke_current_turn_permission() {
    let mut turns = Turns {
        grant: Some((
            "current".into(),
            Instant::now(),
            intent::Intent::Notice("ok".into()),
        )),
        ..Default::default()
    };
    turns.cancel("previous");
    assert!(turns.grant.is_some());
    turns.cancel("current");
    assert!(turns.grant.is_none());
    assert!(turns.recent.contains(&"current".into()));
    assert_ne!(status_error(401), status_error(429));
}
