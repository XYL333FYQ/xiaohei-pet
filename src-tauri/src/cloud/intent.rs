use super::*;

pub(super) enum Intent {
    Open {
        id: String,
        title: String,
        focus: bool,
    },
    Office {
        workspace: String,
        text: String,
    },
    Notice(String),
}

fn live_targets(app: &tauri::AppHandle) -> Vec<Value> {
    crate::desktop_runtime::desktop_scene(&app.state())
        .and_then(|s| serde_json::to_value(s).ok())
        .and_then(|mut s| s["targets"].as_array_mut().map(std::mem::take))
        .unwrap_or_default()
}

fn parse(
    text: &str,
    effects: Option<&str>,
    targets: &[Value],
    workspace: Option<String>,
) -> Option<Intent> {
    let trimmed = text.trim().trim_end_matches(['。', '！', '!', '.']).trim();
    let normalized = trimmed.to_lowercase();
    let mut request = normalized.as_str();
    for prefix in ["小黑，", "小黑,", "小黑", "请你", "请", "帮我", "please "] {
        request = request.strip_prefix(prefix).unwrap_or(request).trim_start();
    }
    // Match an imperative at the start of the *current user message* only. Quoted examples,
    // questions, screenshots and text supplied by the model do not enter this parser.
    for (prefix, focus) in [
        ("打开", false),
        ("切换到", true),
        ("切到", true),
        ("激活", true),
        ("open ", false),
        ("focus ", true),
    ] {
        let Some(name) = request.strip_prefix(prefix) else {
            continue;
        };
        if !matches!(effects, Some("open" | "files")) {
            return Some(Intent::Notice("要让小黑打开应用，请先在「设置 → 陪伴」的「你交代时小黑能做什么」里选「打开或切换应用」。".into()));
        }
        let query = name.trim().trim_matches(['「', '」', '“', '”', '"']).trim();
        if query.is_empty() || query.contains(['？', '?', '，', ',', '\n', '。', '；', ';']) {
            return Some(Intent::Notice(
                "你要打开或切换到哪个窗口或桌面图标？请告诉我它的名称。".into(),
            ));
        }
        let candidates: Vec<_> = targets
            .iter()
            .filter(|t| {
                (t["kind"] == "window" || (!focus && t["kind"] == "icon"))
                    && t["title"]
                        .as_str()
                        .is_some_and(|s| s.to_lowercase().contains(query))
            })
            .collect();
        let exact: Vec<_> = candidates
            .iter()
            .copied()
            .filter(|t| {
                t["title"]
                    .as_str()
                    .is_some_and(|s| s.to_lowercase() == query)
            })
            .collect();
        let options = if exact.is_empty() {
            &candidates
        } else {
            &exact
        };
        let [target] = options.as_slice() else {
            return Some(Intent::Notice(
                if options.is_empty() {
                    "当前桌面找不到这个目标，请告诉我窗口或图标的完整名称。"
                } else {
                    "找到了多个匹配的目标，请告诉我窗口或图标的完整名称。"
                }
                .into(),
            ));
        };
        return Some(Intent::Open {
            id: target["id"].as_str()?.into(),
            title: target["title"].as_str()?.into(),
            focus,
        });
    }
    let explicitly_delegated = [
        "让crush",
        "交给crush",
        "用crush",
        "让 crush",
        "交给 crush",
        "用 crush",
        "让办公助手",
        "交给办公助手",
        "让办公 agent",
        "crush ",
        "ask crush to ",
    ]
    .iter()
    .any(|p| {
        request
            .strip_prefix(p)
            .is_some_and(|rest| !rest.trim().is_empty())
    });
    let organize = [
        "整理当前工作区",
        "整理工作区",
        "整理当前目录",
        "整理这个目录",
        "整理项目文件",
        "整理文件",
        "organize the workspace",
    ]
    .iter()
    .any(|p| request.starts_with(p));
    let workspace_verb = ["在当前工作区", "在当前目录", "在工作区"]
        .iter()
        .filter_map(|p| request.strip_prefix(p))
        .map(|s| s.trim_start_matches(['内', '里', '中', ' ']))
        .any(|s| {
            [
                "整理",
                "列出",
                "查找",
                "创建",
                "转换",
                "汇总",
                "重命名",
                "分析",
                "检查",
                "总结",
            ]
            .iter()
            .any(|p| s.starts_with(p))
        });
    let question = [
        "？",
        "?",
        "什么意思",
        "是否可以",
        "是什么",
        "有风险吗",
        "会怎样",
        "安全吗",
        "可以吗",
        // 不带问号的问法和抱怨（“整理文件要多久”“整理文件好麻烦”）是在聊天，不是叫她动手
        "怎么",
        "如何",
        "为什么",
        "多久",
        "在哪",
        "是不是",
        "能不能",
        "吗",
        "好麻烦",
        "好累",
        "窗口",
    ]
    .iter()
    .any(|p| request.contains(p));
    let job = !question && (explicitly_delegated || organize || workspace_verb);
    if !job {
        return None;
    }
    if effects != Some("files") {
        return Some(Intent::Notice(
            "要让小黑整理文件，请先在「设置 → 陪伴」的「你交代时小黑能做什么」里选「打开应用，或帮你整理文件」。".into(),
        ));
    }
    Some(match workspace {
        Some(workspace) => Intent::Office {
            workspace,
            text: text.to_owned(),
        },
        None => Intent::Notice("请先打开整理文件窗口，选好文件夹，并打开「聊天里交代的事也交到这里」。".into()),
    })
}

pub(super) fn resolve(app: &tauri::AppHandle, text: &str, effects: Option<&str>) -> Option<Intent> {
    parse(
        text,
        effects,
        &live_targets(app),
        crate::office::direct_workspace(app),
    )
}

pub(super) async fn execute(app: &tauri::AppHandle, intent: Intent) -> Result<String, String> {
    match intent {
        Intent::Notice(s) => Ok(s),
        Intent::Office { workspace, text } => {
            crate::office::delegate_direct_file_task(app, &workspace, &text).await?;
            Ok("好，已经交给整理文件那边了。要你点头的时候，小黑头顶会冒出提示，点一下就能过去。".into())
        }
        Intent::Open { id, title, focus } => {
            if !live_targets(app)
                .iter()
                .any(|t| t["id"] == id && t["title"] == title)
            {
                return Err("原来的目标已经变化，请重新指定窗口或图标。".into());
            }
            let pet = app.get_webview_window("main").ok_or("桌宠窗口还没准备好")?;
            if focus {
                crate::desktop_runtime::focus_desktop_target(pet, app.state(), id)?;
            } else {
                crate::desktop_runtime::open_desktop_target(pet, app.state(), id).await?;
            }
            Ok(format!(
                "已{}「{title}」。",
                if focus { "切换到" } else { "打开" }
            ))
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn only_explicit_unique_current_request_can_authorize_a_target() {
        let t = [
            json!({"id":"w1","kind":"window","title":"草稿 - 记事本"}),
            json!({"id":"w2","kind":"window","title":"日志 - 记事本"}),
        ];
        assert!(matches!(
            parse("请打开记事本", Some("open"), &t, None),
            Some(Intent::Notice(_))
        ));
        assert!(
            matches!(parse("请切换到草稿",Some("open"),&t,None),Some(Intent::Open{ref id,focus:true,..}) if id=="w1")
        );
        assert!(parse("截图里写着请打开记事本", Some("files"), &t, None).is_none());
        assert!(parse("在当前工作区看到一只鸟", Some("files"), &t, None).is_none());
        assert!(parse("让Crush修改文件是什么意思？", Some("files"), &t, None).is_none());
        for chat in ["整理文件要多久", "整理文件好麻烦", "整理文件的窗口在哪", "整理文件是不是要联网", "整理文件怎么用"] {
            assert!(parse(chat, Some("files"), &t, Some("C:/sample".into())).is_none(), "{chat}");
        }
        // 没给权限、没连文件夹：只回一句话说明，不会交出去
        assert!(matches!(
            parse("帮我整理文件", Some("open"), &t, Some("C:/sample".into())),
            Some(Intent::Notice(ref s)) if s.contains("设置 → 陪伴")
        ));
        assert!(matches!(
            parse("帮我整理文件", Some("files"), &t, None),
            Some(Intent::Notice(ref s)) if s.contains("选好文件夹")
        ));
        assert!(
            matches!(parse("让 Crush 整理当前目录",Some("files"),&t,Some("C:/sample".into())),Some(Intent::Office{ref text,ref workspace}) if text=="让 Crush 整理当前目录" && workspace=="C:/sample")
        );
        assert!(matches!(
            parse("请切换到草稿", None, &t, None),
            Some(Intent::Notice(_))
        ));
    }
}
