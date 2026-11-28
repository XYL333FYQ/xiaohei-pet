use super::*;

#[test]
fn admits_motion_only_for_live_scene_target_and_keeps_speech() {
    let scene = json!({"targets":[{"id":"window:3","kind":"window"}]});
    let result = parse_reply(
        r#"{"speech":"我过去看看","action":{"steps":[{"kind":"walk","target_id":"window:3"},{"kind":"climb","target_id":"window:2"},{"kind":"pose","pose":{"body_yaw":30}},{"kind":"shell"}]}}"#,
        ReplyContext { scene: Some(&scene), ..Default::default() },
    ).unwrap();
    assert_eq!(result.speech.as_deref(), Some("我过去看看"));
    let action = result.action.unwrap();
    assert_eq!(action["steps"].as_array().unwrap().len(), 2);
    assert_eq!(action["steps"][0]["target_id"], "window:3");
    assert_eq!(action["steps"][1]["kind"], "pose");
}

#[test]
fn rejects_remote_attachment_and_unknown_image_format() {
    assert!(validate_image("https://example.com/private.jpg").is_err());
    assert!(validate_image("data:image/svg+xml;base64,AAAA").is_err());
    assert!(validate_image("data:image/jpeg;base64,!").is_err());
    assert!(validate_image("data:image/jpeg;base64,/9j/AA==").is_ok());
}

#[test]
fn creates_and_resumes_history_and_deduplicates_memories() {
    let mut db = Connection::open_in_memory().unwrap();
    init_db(&db).unwrap();
    let (id, user, assistant, new_memories) = save_turn(
        &mut db,
        None,
        "叫我小雪",
        "好，小雪！",
        &["喜欢被叫小雪".to_string()],
        true,
    )
    .unwrap();
    assert_eq!(new_memories.len(), 1);
    assert_eq!(user.role, "user");
    assert!(user.had_image);
    assert_eq!(assistant.text, "好，小雪！");
    save_turn(
        &mut db,
        Some(id),
        "你好",
        "你好，小雪！",
        &["喜欢被叫小雪".to_string()],
        false,
    )
    .unwrap();
    assert_eq!(load_messages(&db, id, 20).unwrap().len(), 4);
    assert_eq!(list_memories(&db).unwrap().len(), 1);
    assert!(save_turn(&mut db, Some(id + 1), "x", "y", &[], false).is_err());
}

#[test]
fn chat_request_sends_image_as_a_content_part_and_requires_json() {
    let payload = completion_payload(
        "deepseek-flash",
        vec![user_message(
            "这是什么",
            Some("data:image/jpeg;base64,/9j/AA==".into()),
        )],
    );
    assert_eq!(payload["model"], "deepseek-flash");
    assert_eq!(payload["response_format"]["type"], "json_object");
    assert_eq!(payload["messages"][0]["content"][1]["type"], "image_url");
    assert_eq!(payload["messages"][0]["content"][0]["text"], "这是什么");
}

#[test]
fn empty_output_or_overlarge_scene_is_handled() {
    assert!(parse_reply(" ", ReplyContext::default()).is_err());
    let scene = json!({"context":"z".repeat(50_000)});
    assert!(check_scene(Some(&scene)).is_err());
}

#[test]
fn rejects_effects_in_all_model_plans_and_drops_dependents_of_invalid_cues() {
    let reply = r#"{"action":{"steps":[{"kind":"effect","effect":{"kind":"open","target_id":"window:3"}}],"motion_plan":{"version":2,"cues":[
        {"id":"unsafe","kind":"effect","start_ms":0,"duration_ms":1000},
        {"id":"dependent","kind":"say","text":"did it","after":"unsafe","start_ms":1,"duration_ms":500},
        {"id":"valid","kind":"play","anim":"sit","start_ms":0,"duration_ms":500},
        {"id":"valid","kind":"play","anim":"sit","start_ms":0,"duration_ms":500},
        {"id":"late","kind":"play","anim":"sit","start_ms":35000,"duration_ms":500}
    ]}}}"#;
    let scene = json!({"allowed_effects":"files", "targets":[{"id":"window:3","kind":"window"}]});
    let reply = parse_reply(
        reply,
        ReplyContext {
            scene: Some(&scene),
            ..Default::default()
        },
    )
    .unwrap();
    let action = reply.action.unwrap();
    assert!(action["steps"].as_array().unwrap().is_empty());
    assert_eq!(action["motion_plan"]["cues"].as_array().unwrap().len(), 1);
    assert_eq!(action["motion_plan"]["cues"][0]["id"], "valid");
}

#[test]
fn maps_image_motion_and_discards_unmapped_or_malformed_coordinates() {
    let image = "data:image/jpeg;base64,/9j/AA==";
    let rect = ImageRect {
        x: -1920,
        y: 100,
        width: 101,
        height: 301,
    };
    let reply = r#"{"speech":"看这里","action":{"steps":[
        {"kind":"look_at_image","x":0.35,"y":0.75,"seconds":1.2,"screen_x":42,"target_id":"window:3"},
        {"kind":"point_at_image","x":1,"y":1,"seconds":900},
        {"kind":"point_at_image","x":1.01,"y":0.2},
        {"kind":"point_at_image","x":0.5,"y":-0.1},
        {"kind":"look_at_image","x":"0.5","y":0.1},
        {"kind":"look_at_image","screen_x":51,"screen_y":52},
        {"kind":"look_at_image","x":0.5},
        {"kind":"play","anim":"sit"}
    ]}}"#;
    let result = parse_reply(
        reply,
        ReplyContext {
            image_rect: capture_rect(Some(image), Some(rect)),
            ..Default::default()
        },
    )
    .unwrap();
    assert_eq!(result.speech.as_deref(), Some("看这里"));
    assert_eq!(
        result.action.unwrap()["steps"],
        json!([
            {"kind":"look_at_image","screen_x":-1885,"screen_y":325,"seconds":1.2},
            {"kind":"point_at_image","screen_x":-1820,"screen_y":400,"seconds":6.0},
            {"kind":"play","anim":"sit"}
        ])
    );

    for image_rect in [
        capture_rect(None, Some(rect)),
        capture_rect(Some(image), None),
        capture_rect(Some(image), Some(ImageRect { width: 0, ..rect })),
        capture_rect(
            Some(image),
            Some(ImageRect {
                height: 65_536,
                ..rect
            }),
        ),
        capture_rect(
            Some(image),
            Some(ImageRect {
                x: i32::MAX,
                ..rect
            }),
        ),
    ] {
        assert!(image_rect.is_none());
        let result = parse_reply(
            reply,
            ReplyContext {
                image_rect,
                ..Default::default()
            },
        )
        .unwrap();
        assert_eq!(
            result.action.unwrap()["steps"],
            json!([{"kind":"play","anim":"sit"}])
        );
    }
}

#[test]
fn completes_a_multimodal_turn_through_the_http_wire() {
    use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};

    tauri::async_runtime::block_on(async {
        let listener = tokio::net::TcpListener::bind(("127.0.0.1", 0))
            .await
            .unwrap();
        let endpoint = format!("http://{}/chat/completions", listener.local_addr().unwrap());
        let server = tokio::spawn(async move {
            let (socket, _) = listener.accept().await.unwrap();
            let mut socket = BufReader::new(socket);
            let mut first = String::new();
            socket.read_line(&mut first).await.unwrap();
            assert_eq!(first, "POST /chat/completions HTTP/1.1\r\n");
            let mut len = 0;
            loop {
                let mut line = String::new();
                assert!(socket.read_line(&mut line).await.unwrap() > 0);
                if line == "\r\n" {
                    break;
                }
                if let Some((name, value)) = line.split_once(':') {
                    if name.eq_ignore_ascii_case("content-length") {
                        len = value.trim().parse::<usize>().unwrap();
                    }
                }
            }
            let mut payload = vec![0; len];
            socket.read_exact(&mut payload).await.unwrap();
            let payload: Value = serde_json::from_slice(&payload).unwrap();
            assert_eq!(payload["response_format"]["type"], "json_object");
            assert_eq!(payload["messages"][0]["content"][1]["type"], "image_url");
            let body = json!({
                "choices":[{"message":{"content":json!({"speech":"我看到了", "action":{"steps":[
                    {"kind":"play","anim":"sit"},
                    {"kind":"point_at_image","x":0,"y":1,"seconds":1}
                ]}}).to_string()}}]
            })
            .to_string();
            socket.get_mut().write_all(format!(
                "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                body.len(),
            ).as_bytes()).await.unwrap();
        });
        let result = complete(
            &Client::builder()
                .no_proxy()
                .timeout(Duration::from_secs(3))
                .build()
                .unwrap(),
            &endpoint,
            "local-dummy",
            DEFAULT_MODEL,
            vec![user_message(
                "看",
                Some("data:image/jpeg;base64,/9j/AA==".into()),
            )],
            ReplyContext {
                image_rect: Some(ImageRect {
                    x: 20,
                    y: 40,
                    width: 100,
                    height: 100,
                }),
                ..Default::default()
            },
        )
        .await
        .unwrap();
        server.await.unwrap();
        assert_eq!(result.speech.as_deref(), Some("我看到了"));
        let action = result.action.unwrap();
        assert_eq!(action["steps"][0]["anim"], "sit");
        assert_eq!(action["steps"][1]["screen_x"], 20);
        assert_eq!(action["steps"][1]["screen_y"], 139);
    });
}
