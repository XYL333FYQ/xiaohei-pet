use super::*;

#[test]
fn reads_fragmented_sse_and_ignores_keep_alives() {
    let mut frames = SseFrames::default();
    assert!(frames
        .push(b": pulse\r\n\r\ndata: {\"t")
        .unwrap()
        .is_empty());
    let events = frames
        .push(b"ype\":\"message\",\r\ndata: \"payload\":{\"type\":\"updated\"}}\r\n\r\n")
        .unwrap();
    assert_eq!(events[0]["payload"]["type"], "updated");
}

#[test]
fn skips_an_oversized_event_without_dropping_the_stream() {
    let mut frames = SseFrames::default();
    let types = |events: Vec<Value>| -> Vec<String> {
        events.iter().map(|e| e["type"].as_str().unwrap().to_owned()).collect()
    };
    assert!(frames.push(b"data: {\"type\":\"big\",\"x\":\"").unwrap().is_empty());
    for _ in 0..=MAX_FRAME / (1024 * 1024) {
        assert!(frames.push(&vec![b'x'; 1024 * 1024]).unwrap().is_empty());
    }
    assert!(frames.incomplete_line.len() + frames.data.len() < 1024 * 1024 * 2);
    // 那条的尾巴跳过，紧跟着的下一条照常收
    let events = frames
        .push(b"xx\"}\r\n\r\ndata: {\"type\":\"next\"}\n\n")
        .unwrap();
    assert_eq!(types(events), [OVERSIZED, "next"]);
    assert_eq!(types(frames.push(b"data: {\"type\":\"more\"}\n\n").unwrap()), ["more"]);
}

#[test]
fn approval_cards_for_big_text_files_get_through_and_stay_small() {
    let old: String = (0..60_000).map(|i| format!("第 {i} 行，一些字\n")).collect();
    let new = old.replace("第 30000 行，", "第三万行改过了，");
    assert!(old.len() > 1_200_000);
    let event = json!({"type":"permission_request","payload":{"type":"created","payload":{
        "id":"p1","tool_name":"edit","params":{"file_path":"D:/书/小说.txt","old_content":old,"new_content":new}}}});
    let events = SseFrames::default()
        .push(format!("data: {event}\n\n").as_bytes())
        .unwrap();
    let card = card_permission(&events[0]["payload"]["payload"]);
    assert!(card.to_string().len() < 2_000, "{}", card.to_string().len());
    assert_eq!(card["id"], "p1");
    assert_eq!(card["params"]["file_path"], "D:/书/小说.txt");
    assert_eq!(card["params"]["shortened"], true);
    let near = card["params"]["new_content"].as_str().unwrap();
    assert!(near.starts_with("第 29997 行") && near.contains("第三万行改过了") && near.ends_with("第 30003 行，一些字\n"), "{near}");
    assert!(card["params"]["old_content"].as_str().unwrap().contains("第 30000 行"));
}

#[test]
fn small_approval_cards_are_untouched_and_huge_rewrites_are_cut() {
    let small = json!({"id":"p","params":{"file_path":"a.txt","old_content":"一\n","new_content":"二\n"}});
    assert_eq!(card_permission(&small), small);
    for raw in [json!({"id":"p"}), json!({"id":"p","params":null}), json!({"id":"p","params":"x"})] {
        assert_eq!(card_permission(&raw), raw);
    }
    // 一行到底的大文件、整份重写的大文件：没有共同的行，也不能把几 MB 搬进窗口
    let huge = json!({"id":"p","params":{"file_path":"a.json","old_content":"甲".repeat(900_000),"new_content":"乙".repeat(900_000)}});
    let card = card_permission(&huge);
    assert!(card.to_string().len() < 400_000);
    assert!(card["params"]["new_content"].as_str().unwrap().starts_with('乙'));
    // 新建的文件没有旧内容，不要凭空多一个字段
    let fresh = card_permission(&json!({"id":"p","params":{"new_content":"字\n".repeat(90_000)}}));
    assert!(fresh["params"].get("old_content").is_none());
}

#[test]
fn sends_the_exact_prompt_instead_of_trimming_or_rewriting_it() {
    let prompt = "  原样发送。\n\n Please keep spaces.  ";
    let payload = prompt_body("abc", "xyz", prompt);
    assert_eq!(payload["session_id"], "abc");
    assert_eq!(payload["run_id"], "xyz");
    assert_eq!(payload["prompt"], prompt);
}

#[test]
fn removes_reasoning_hidden_text_and_binary_from_view_state() {
    let raw = json!({
        "id": "message-1", "session_id": "session-1", "role": "assistant",
        "parts": [
            {"type":"reasoning", "data":{"thinking":"internal"}},
            {"type":"text", "data":{"text":"secret", "hidden":true}},
            {"type":"text", "data":{"text":"Visible\nanswer"}},
            {"type":"tool_call", "data":{"name":"view", "input":"sensitive"}},
            {"type":"binary", "data":{"data":"blob"}}
        ]
    });
    let projected = message(&raw).unwrap();
    assert_eq!(projected.text, "Visible\nanswer");
    assert_eq!(projected.tools, vec!["view"]);
    let wire = serde_json::to_string(&projected).unwrap();
    for fragment in ["internal", "secret", "sensitive", "blob"] {
        assert!(!wire.contains(fragment));
    }
}

#[test]
fn rejects_untrusted_path_components() {
    assert!(identifier("7f6e99f8-01e3-4bbb-81b0-d15cbf0ac3f9").is_ok());
    for input in ["", "../abc", "abc?approval=1", "a/b", "中文"] {
        assert!(identifier(input).is_err());
    }
}

#[test]
fn detects_windows_pipe_busy_errors() {
    assert!(is_pipe_busy(&std::io::Error::from_raw_os_error(231)));
    assert!(!is_pipe_busy(&std::io::Error::from_raw_os_error(2)));
}

#[test]
fn pipe_errors_are_plain_chinese_without_os_codes() {
    for code in [2, 5, 231, 1450] {
        let message = pipe_error(&std::io::Error::from_raw_os_error(code));
        assert!(!message.contains("os error"), "{message}");
        assert!(message.contains("整理文件"), "{message}");
    }
}

#[test]
fn dangerous_permissions_match_the_approval_card() {
    assert!(dangerous_permission(&json!({"tool_name": "bash", "action": "execute"})));
    assert!(dangerous_permission(&json!({"tool_name": "Edit", "action": "Delete file"})));
    assert!(dangerous_permission(&json!({"tool_name": "write", "danger": "会覆盖文件"})));
    assert!(dangerous_permission(&json!({"tool_name": "PowerShell"})));
    assert!(!dangerous_permission(&json!({"tool_name": "view", "action": "read", "danger": "  "})));
    // 跟 \b 一样按词判断：rm_file、confirm 不算
    assert!(!dangerous_permission(&json!({"tool_name": "rm_file"})));
    assert!(!dangerous_permission(&json!({"tool_name": "confirm"})));
}

#[test]
fn files_outside_the_chosen_folder_are_recognised() {
    let folder = r"C:\Users\me\文档";
    let asks = |path: &str| json!({"tool_name":"write","params":{"file_path":path}});
    for inside in [
        r"C:\Users\me\文档\a.txt",
        r"c:/users/me/文档/子/a.txt",
        r"\\?\C:\Users\me\文档\a.txt",
        "a.txt",
    ] {
        assert!(!outside_folder(&asks(inside), folder), "{inside}");
    }
    for outside in [
        r"C:\Users\me\a.txt",
        r"C:\Users\me\文档2\a.txt",
        r"C:\Users\me\文档\..\a.txt",
        r"\\server\share\a.txt",
        "../a.txt",
    ] {
        assert!(outside_folder(&asks(outside), folder), "{outside}");
    }
}

#[test]
fn a_run_that_ends_on_a_tool_result_is_explained() {
    let says = |role: &str, content: &str| {
        message(&json!({"id":"m","role":role,"parts":[
            {"type":"tool_result","data":{"content":content}}
        ]}))
        .unwrap()
    };
    let user = || says("user", "看看有什么");
    let tool = |content: &str| says("tool", content);
    assert!(stopped_halfway(&[]).is_none());
    assert!(stopped_halfway(&[user(), tool("- a"), says("assistant", "弄好了")]).is_none());
    // 用户自己拒绝或跳过的
    assert!(stopped_halfway(&[user(), tool("User denied permission")]).is_none());
    let cut = "the model ran out of output tokens before it finished writing this tool call";
    assert!(stopped_halfway(&[user(), tool(cut)]).unwrap().contains("太长"));
    let stuck = [user(), tool("- a"), tool("- a"), tool("- a")];
    assert!(stopped_halfway(&stuck).unwrap().contains("重复同一步"));
    // 上一次任务里的结果不算进来
    let fresh = [user(), tool("- a"), tool("- a"), user(), tool("- a")];
    assert!(stopped_halfway(&fresh).is_none());
}
