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

#[test]
fn migrates_legacy_profile_table_and_preserves_existing_data() {
    let db = Connection::open_in_memory().unwrap();
    db.execute_batch(
        "CREATE TABLE profile (id INTEGER PRIMARY KEY CHECK(id=1), model TEXT NOT NULL);
         INSERT INTO profile(id, model) VALUES (1, 'deepseek-v4-pro');
         CREATE TABLE conversations (id INTEGER PRIMARY KEY AUTOINCREMENT, title TEXT NOT NULL, updated INTEGER NOT NULL);
         INSERT INTO conversations(id, title, updated) VALUES (10, '老对话', 1700000000);
         CREATE TABLE messages (id INTEGER PRIMARY KEY AUTOINCREMENT, conversation INTEGER NOT NULL REFERENCES conversations(id) ON DELETE CASCADE, role TEXT NOT NULL, text TEXT NOT NULL, had_image INTEGER NOT NULL);
         INSERT INTO messages(conversation, role, text, had_image) VALUES (10, 'user', '早上好', 0);
         CREATE TABLE memories (id INTEGER PRIMARY KEY AUTOINCREMENT, text TEXT NOT NULL UNIQUE);
         INSERT INTO memories(id, text) VALUES (5, '喜欢喝乌龙茶');",
    )
    .unwrap();

    // 重复执行 init_db 必须保持幂等并平滑补全 base_url
    init_db(&db).unwrap();
    init_db(&db).unwrap();

    let current = profile(&db).unwrap();
    assert_eq!(current.model, "deepseek-v4-pro");
    assert_eq!(current.base_url, DEFAULT_BASE_URL);
    assert_eq!(load_messages(&db, 10, 20).unwrap().len(), 1);
    assert_eq!(list_memories(&db).unwrap()[0].text, "喜欢喝乌龙茶");
}

#[test]
fn normalizes_custom_base_url_and_validates_arbitrary_model_ids() {
    assert_eq!(normalize_base_url("").unwrap(), DEFAULT_BASE_URL);
    assert_eq!(normalize_base_url("   ").unwrap(), DEFAULT_BASE_URL);
    assert_eq!(
        normalize_base_url("https://api.deepseek.com/").unwrap(),
        "https://api.deepseek.com"
    );
    assert_eq!(
        normalize_base_url("https://api.deepseek.com/chat/completions").unwrap(),
        "https://api.deepseek.com"
    );
    assert_eq!(
        normalize_base_url("https://openrouter.ai/api/v1/chat/completions/").unwrap(),
        "https://openrouter.ai/api/v1"
    );
    assert_eq!(
        normalize_base_url("http://127.0.0.1:11434/v1/").unwrap(),
        "http://127.0.0.1:11434/v1"
    );
    assert_eq!(
        normalize_base_url("http://localhost:8000/v1").unwrap(),
        "http://localhost:8000/v1"
    );
    assert_eq!(
        completions_endpoint("https://openrouter.ai/api/v1"),
        "https://openrouter.ai/api/v1/chat/completions"
    );
    assert_eq!(
        models_endpoint("https://openrouter.ai/api/v1"),
        "https://openrouter.ai/api/v1/models"
    );

    // 非本机 HTTP、带凭据、带 query/fragment、无效协议均拒绝
    assert!(normalize_base_url("http://example.com/v1").is_err());
    assert!(normalize_base_url("https://user:pass@example.com/v1").is_err());
    assert!(normalize_base_url("https://example.com/v1?a=1").is_err());
    assert!(normalize_base_url("https://example.com/v1#frag").is_err());
    assert!(normalize_base_url("/chat/completions").is_err());
    assert!(normalize_base_url("ftp://example.com/v1").is_err());

    // 自定义模型 ID 支持任意非空无控制字符，拒绝空串/超长/控制字符
    assert_eq!(check_model("  gpt-4o-mini  ").unwrap(), "gpt-4o-mini");
    assert_eq!(
        check_model("anthropic/claude-3.7-sonnet").unwrap(),
        "anthropic/claude-3.7-sonnet"
    );
    assert!(check_model("   ").is_err());
    assert!(check_model("bad\nmodel").is_err());
    assert!(check_model(&"a".repeat(161)).is_err());
}

#[test]
fn validates_registered_vrma_clips_and_rejects_unknown_clip_ids() {
    let reply = r#"{
        "speech":"跳一段舞给你看~",
        "action":{
            "clip":"dance_step",
            "motion_plan":{
                "version":2,
                "cues":[
                    {"id":"d1","kind":"clip","clip":"dance_step","start_ms":0,"duration_ms":3600},
                    {"id":"d2","after":"d1","kind":"clip","clip":"dance_cheer","start_ms":3600,"duration_ms":4200},
                    {"id":"bad_clip","kind":"clip","clip":"../evil_clip","start_ms":0,"duration_ms":1000},
                    {"id":"bad_dep","after":"bad_clip","kind":"say","text":"should drop","start_ms":1000,"duration_ms":1000},
                    {"id":"think_base","kind":"play","anim":"thinking","start_ms":0,"duration_ms":1200}
                ]
            }
        }
    }"#;

    let parsed = parse_reply(reply, ReplyContext::default()).unwrap();
    let action = parsed.action.unwrap();
    assert_eq!(action["clip"], "dance_step");
    let cues = action["motion_plan"]["cues"].as_array().unwrap();
    let ids: Vec<&str> = cues.iter().filter_map(|c| c["id"].as_str()).collect();
    assert_eq!(ids, vec!["d1", "d2", "think_base"]);

    let invalid_top = r#"{"speech":"hi","action":{"clip":"not_registered"}}"#;
    let parsed_invalid = parse_reply(invalid_top, ReplyContext::default()).unwrap();
    assert!(parsed_invalid.action.unwrap().get("clip").is_none());
}

#[test]
fn director_system_prompt_documents_vrma_clips() {
    assert!(SYSTEM.contains("kind:\"clip\""));
    for clip in [
        "dance_step",
        "dance_groove",
        "dance_cheer",
        "clap",
        "happy_jump",
        "greet",
        "thinking",
    ] {
        assert!(SYSTEM.contains(clip), "SYSTEM 提示词缺少注册动作 {clip}");
    }
}

#[test]
fn dynamic_director_prompt_and_reply_validator_allow_installed_custom_clips() {
    let custom = vec![CustomAnimationInfo {
        id: "cool_moonwalk".into(),
        label: "太空步".into(),
        description: "舞台\n反重力`滑步".into(),
        loop_clip: false,
        file_name: "moonwalk.vrma".into(),
        file_size: 4096,
    }];

    let prompt = build_director_system_prompt(&custom, "", "Follow up safely.");
    assert!(prompt.contains("- `cool_moonwalk`: 太空步 — 舞台 反重力 滑步 (loop: false)"));
    assert!(prompt.contains("Follow up safely."));

    let reply = r#"{
        "speech":"来一段太空步！",
        "action":{
            "clip":"cool_moonwalk",
            "steps":[{"kind":"clip","clip":"cool_moonwalk"},{"kind":"clip","clip":"unregistered_clip"}],
            "motion_plan":{
                "version":2,
                "cues":[
                    {"id":"c1","kind":"clip","clip":"cool_moonwalk","start_ms":0,"duration_ms":3000},
                    {"id":"c2","kind":"clip","clip":"still_unknown","start_ms":0,"duration_ms":1000}
                ]
            }
        }
    }"#;

    let custom_ids = vec!["cool_moonwalk".to_string()];
    let allowed = parse_reply(
        reply,
        ReplyContext {
            custom_clips: &custom_ids,
            ..Default::default()
        },
    )
    .unwrap();
    let action = allowed.action.unwrap();
    assert_eq!(action["clip"], "cool_moonwalk");
    assert_eq!(action["steps"].as_array().unwrap().len(), 1);
    assert_eq!(action["steps"][0]["clip"], "cool_moonwalk");
    let cue_ids: Vec<&str> = action["motion_plan"]["cues"]
        .as_array()
        .unwrap()
        .iter()
        .filter_map(|c| c["id"].as_str())
        .collect();
    assert_eq!(cue_ids, vec!["c1"]);

    // 若当前列表未包含该自定义动作，则顶层 clip 与步骤均应被拦截
    let disallowed = parse_reply(reply, ReplyContext::default()).unwrap();
    let blocked_action = disallowed.action.unwrap();
    assert!(blocked_action.get("clip").is_none());
    assert!(blocked_action["steps"].as_array().unwrap().is_empty());
    assert!(blocked_action["motion_plan"]["cues"].as_array().unwrap().is_empty());
}

#[test]
fn enforces_300_memory_cap_and_evicts_low_priority_lru() {
    let db = Connection::open_in_memory().unwrap();
    init_db(&db).unwrap();

    // 先写入 1 条低优先级与 1 条高优先级记忆，再批量补到超过 300 条上限
    let low = store_memory_with_meta(&db, "最早的低重要度日常记录", Some("habit"), Some(1)).unwrap();
    let vip = store_memory_with_meta(&db, "用户对猫毛轻微过敏但喜欢黑猫", Some("health"), Some(5))
        .unwrap();

    for i in 0..(MAX_STORED_MEMORIES + 4) {
        store_memory_with_meta(
            &db,
            &format!("测试记忆条目 #{i:03}：今天整理了第 {i} 份桌宠脚本"),
            Some("note"),
            Some(2),
        )
        .unwrap();
    }

    let all = list_memories(&db).unwrap();
    assert_eq!(all.len(), MAX_STORED_MEMORIES);
    assert!(
        !all.iter().any(|m| m.id == low.id),
        "超出 300 条上限后，最早且重要度最低的记忆应被 LRU 淘汰"
    );
    assert!(
        all.iter().any(|m| m.id == vip.id),
        "高重要度记忆在容量淘汰时应被优先保留"
    );
}

#[test]
fn eviction_keeps_manual_memories_before_chat_memories() {
    let db = Connection::open_in_memory().unwrap();
    init_db(&db).unwrap();

    // 用户手动加的一条普通记忆（默认重要度 3），以及一条重要度最低的手动记忆
    let manual = store_memory_with_meta(&db, "我的生日是三月十二号", None, None).unwrap();
    let manual_low = store_memory_with_meta(&db, "手动记下的小事", None, Some(1)).unwrap();

    // 小黑自己从聊天里记下的记忆，把库塞到上限
    for i in 0..(MAX_STORED_MEMORIES - 2) {
        db.execute(
            "INSERT INTO memories(text,origin,category,importance,updated_at,last_used_at,hit_count)
             VALUES (?1,'chat','companion',3,unixepoch(),unixepoch(),0)",
            [format!("聊天里顺手记下的第 {i:03} 条")],
        )
        .unwrap();
    }

    for i in 0..5 {
        store_memory_with_meta(&db, &format!("新加的手动记忆 {i}"), None, None).unwrap();
    }

    let all = list_memories(&db).unwrap();
    assert_eq!(all.len(), MAX_STORED_MEMORIES);
    assert!(all.iter().any(|m| m.id == manual.id), "手动记忆不该先于聊天记忆被删");
    assert!(
        all.iter().any(|m| m.id == manual_low.id),
        "就算重要度最低，手动记忆也排在聊天记忆后面淘汰"
    );
    let chat_left = all.iter().filter(|m| m.text.starts_with("聊天里顺手")).count();
    assert_eq!(chat_left, MAX_STORED_MEMORIES - 2 - 5);
}

#[test]
fn relevant_memories_filters_chinese_stopwords_and_increments_hit_count() {
    let db = Connection::open_in_memory().unwrap();
    init_db(&db).unwrap();

    let target = store_memory_with_meta(
        &db,
        "深夜写 Rust 代码时喜欢循环播放爵士钢琴曲",
        Some("preference"),
        Some(4),
    )
    .unwrap();
    store_memory_with_meta(&db, "周末通常会去公园散步晒太阳", Some("habit"), Some(3)).unwrap();

    // 查询包含大量高频停用词“我的这个那个时候觉得什么比较适合”，核心词在后半句
    let hits = relevant_memories(&db, "我的这个那个时候觉得什么爵士钢琴比较适合 Rust 编码").unwrap();
    assert!(!hits.is_empty());
    assert_eq!(hits[0].id, target.id);

    let refreshed = list_memories(&db).unwrap();
    let updated = refreshed.into_iter().find(|m| m.id == target.id).unwrap();
    assert!(updated.hit_count >= 1);
}

#[test]
fn parse_reply_strips_code_fences_and_preserves_advisory_office_suggestion() {
    let fenced = r#"```json
{
  "speech": "我可以把零散笔记先按项目归类，你要交给我处理吗？",
  "office_suggestion": {
    "title": "  整理项目笔记  ",
    "prompt": "请扫描 workspace/notes 并生成按主题归类的索引清单",
    "reason": "检测到多个未归类文档"
  },
  "action": {
    "base_anim": "idle",
    "steps": [{"kind": "pose", "pose": {"eye": "star"}}]
  }
}
```"#;

    let parsed = parse_reply(fenced, ReplyContext::default()).unwrap();
    assert_eq!(
        parsed.speech.as_deref(),
        Some("我可以把零散笔记先按项目归类，你要交给我处理吗？")
    );
    let suggestion = parsed.office_suggestion.expect("应保留建议型办公卡片");
    assert_eq!(suggestion.title, "整理项目笔记");
    assert!(suggestion.prompt.contains("workspace/notes"));
    assert_eq!(suggestion.reason, "检测到多个未归类文档");
    let action = parsed.action.unwrap();
    assert_eq!(action["steps"][0]["pose"]["eye"], "star");
}

#[test]
fn streaming_payload_for_endpoint_only_sends_thinking_for_deepseek() {
    let ds = streaming_payload_for_endpoint(
        "deepseek-reasoner",
        "https://api.deepseek.com",
        vec![json!({"role": "user", "content": "hi"})],
        true,
    );
    assert_eq!(ds["thinking"]["type"], "enabled");

    let third_party = streaming_payload_for_endpoint(
        "gpt-4o-mini",
        "https://api.openai.com/v1",
        vec![json!({"role": "user", "content": "hi"})],
        true,
    );
    assert!(
        third_party.get("thinking").is_none(),
        "第三方兼容 OpenAI 端点与非 DeepSeek 模型不应强行注入 thinking 字段"
    );
}

#[test]
fn conversation_search_rename_and_delete_roundtrip() {
    let mut db = Connection::open_in_memory().unwrap();
    init_db(&db).unwrap();

    let (id1, ..) = save_turn(&mut db, None, "帮我复盘今天的代码审计", "好呀，我们一条条过", &[], false).unwrap();
    let (id2, ..) = save_turn(&mut db, None, "今晚吃火锅还是拉面", "天气冷吃拉面很暖和", &[], false).unwrap();

    let matched = list_conversations(&db, Some("代码审计")).unwrap();
    assert_eq!(matched.len(), 1);
    assert_eq!(matched[0].id, id1);

    assert!(rename_conversation(&db, id1, "   ").is_err());
    rename_conversation(&db, id1, "小黑代码审计复盘").unwrap();
    let by_title = list_conversations(&db, Some("小黑代码")).unwrap();
    assert_eq!(by_title.len(), 1);
    assert_eq!(by_title[0].title, "小黑代码审计复盘");

    delete_conversation(&db, id1).unwrap();
    assert!(find_conversation(&db, id1).unwrap().is_none());
    assert!(load_messages(&db, id1, 20).unwrap().is_empty());
    assert!(find_conversation(&db, id2).unwrap().is_some());
}

#[test]
fn parse_reply_gracefully_recovers_preambled_json_truncated_speech_and_plain_text() {
    // 1. JSON 前后带说明文字
    let wrapped = r#"好呀，给你答复：
    {"speech":"我可以陪你聊天、看屏写代码和整理文件夹！","action":{"steps":[]}}
    以上是结果。"#;
    let r1 = parse_reply(wrapped, ReplyContext::default()).unwrap();
    assert_eq!(r1.speech.as_deref(), Some("我可以陪你聊天、看屏写代码和整理文件夹！"));

    // 2. 不含未完结 action 的残缺 JSON 中挽救已完成 speech
    let broken = r#"{"speech":"小黑先给你念这一半啦","memories":["喜欢"#;
    let r2 = parse_reply(broken, ReplyContext::default()).unwrap();
    assert_eq!(r2.speech.as_deref(), Some("小黑先给你念这一半啦"));

    // 3. 含未闭合 action 的半截 JSON 仍严格拦截以保护动作完整
    assert!(parse_reply(r#"{"speech":"半截动作","action":"#, ReplyContext::default()).is_err());

    // 4. 模型直接返回自然语言/Markdown 介绍，绝不报错打断普通对话
    let plain = "我能陪你聊天解闷，还能帮你：\n1. 截屏识图与桌面陪看\n2. 在工作区整理文件与写文档~";
    let r3 = parse_reply(plain, ReplyContext::default()).unwrap();
    assert!(r3.speech.as_deref().unwrap().contains("1. 截屏识图"));
    assert!(r3.action.is_none());

    // 5. 毫无可读文本的结构残片仍清晰提示重发
    assert!(parse_reply(r#"{"action":{"steps":[{"#, ReplyContext::default()).is_err());
}

#[test]
fn repeated_memories_at_full_capacity_do_not_evict_anything() {
    let mut db = Connection::open_in_memory().unwrap();
    init_db(&db).unwrap();
    for i in 0..MAX_STORED_MEMORIES {
        store_memory_with_meta(&db, &format!("已满的记忆 {i:03}"), None, Some(2)).unwrap();
    }
    // 模型在一轮里把已经记过的话又报了一遍（还重复两次），不该挤掉任何旧记忆
    let repeat = vec!["已满的记忆 007".to_string(), "已满的记忆 007".to_string()];
    let (_, _, _, added) = save_turn(&mut db, None, "你好", "嗨", &repeat, false).unwrap();
    assert!(added.is_empty());
    assert_eq!(list_memories(&db).unwrap().len(), MAX_STORED_MEMORIES);
    assert!(list_memories(&db).unwrap().iter().any(|m| m.text == "已满的记忆 000"));

    // 一新一旧：只给新的那条腾一个位置
    let mixed = vec!["已满的记忆 008".to_string(), "全新的一条记忆".to_string()];
    let (_, _, _, added) = save_turn(&mut db, None, "再聊", "好", &mixed, false).unwrap();
    assert_eq!(added.len(), 1);
    let all = list_memories(&db).unwrap();
    assert_eq!(all.len(), MAX_STORED_MEMORIES);
    assert!(all.iter().any(|m| m.text == "已满的记忆 008"));
}

#[test]
fn editing_a_memory_into_an_existing_one_says_so() {
    let db = Connection::open_in_memory().unwrap();
    init_db(&db).unwrap();
    let a = store_memory_with_meta(&db, "喜欢喝乌龙茶", None, None).unwrap();
    let b = store_memory_with_meta(&db, "周末常去爬山", None, None).unwrap();
    let err = update_memory_text(&db, b.id, "喜欢喝乌龙茶").err().unwrap();
    assert_eq!(err, "已经有一条一模一样的记忆了");
    assert_eq!(update_memory_text(&db, a.id, "喜欢喝乌龙茶").unwrap().id, a.id);
    assert_eq!(update_memory_text(&db, b.id, "周末常去海边").unwrap().text, "周末常去海边");
    assert_eq!(update_memory_text(&db, 9999, "不存在").err().unwrap(), "这条记忆已经不存在");
}
