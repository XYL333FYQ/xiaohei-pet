use std::{collections::BTreeMap, path::PathBuf, sync::Mutex};
use tauri::{AppHandle, Manager, WebviewWindow};
use tauri_plugin_global_shortcut::{GlobalShortcutExt, ShortcutState};

type Bindings = BTreeMap<String, Option<String>>;
struct Shortcuts {
    file: PathBuf,
    live: Mutex<Bindings>,
}
/// 默认快捷键统一用 Ctrl+Alt+Shift+字母。Alt+字母 是 Office、浏览器、资源管理器的菜单键
/// （Word 里 Alt+H 是“开始”选项卡）；Alt+A 是微信截图，Ctrl+Alt+A 是 QQ 截图，
/// Ctrl+Alt+Z / Ctrl+Alt+W 也被 QQ、微信用掉了。三个修饰键一起按的组合，常用软件基本不占。
const DEFAULTS: [(&str, &[&str]); 7] = [
    ("boss", &["Ctrl+Alt+Shift+H"]),
    ("clipboard", &["Ctrl+Alt+Shift+X"]),
    ("capture", &["Ctrl+Alt+Shift+A"]),
    ("watch", &["Ctrl+Alt+Shift+P"]),
    ("chat", &["Ctrl+Alt+Shift+C"]),
    ("office", &[]),
    ("focus", &[]),
];
/// 旧版本的默认键。以前一改任何快捷键就会把当时所有默认键一起存进文件，
/// 读到这些值时当作“没自定义过”，换成新的默认键。
const LEGACY_DEFAULTS: [(&str, &[&str]); 5] = [
    ("boss", &["Alt+H", "Ctrl+Alt+H"]),
    ("clipboard", &["Alt+X", "Ctrl+Alt+X"]),
    ("capture", &["Alt+A", "Ctrl+Alt+A"]),
    ("watch", &["Ctrl+Alt+P"]),
    ("chat", &["Alt+C", "Ctrl+Alt+C"]),
];
fn is_legacy_default(action: &str, key: &str) -> bool {
    LEGACY_DEFAULTS
        .iter()
        .any(|(name, keys)| *name == action && keys.iter().any(|k| k.eq_ignore_ascii_case(key)))
}
fn bind(app: &AppHandle, action: &str, key: &str) -> Result<(), String> {
    let action = action.to_string();
    app.global_shortcut()
        .on_shortcut(key, move |app, _, event| {
            if event.state != ShortcutState::Pressed {
                return;
            }
            let app = app.clone();
            let action = action.clone();
            tauri::async_runtime::spawn(async move {
                use crate::{presence, ui_windows as ui};
                let result = match action.as_str() {
                    "boss" => {
                        crate::win_platform::toggle_boss_key(&app);
                        Ok(())
                    }
                    "clipboard" => ui::attach_clipboard(&app),
                    "capture" => ui::open_capture(&app),
                    "watch" => presence::toggle_watch(&app),
                    "focus" => presence::toggle_focus(&app),
                    "chat" => ui::open_chat(&app),
                    "office" => crate::office::open_office(&app),
                    _ => Ok(()),
                };
                if let Err(e) = result {
                    eprintln!("[shortcut] {e}");
                }
            });
        })
        .map_err(|e| format!("快捷键无法注册：{e}"))
}
pub fn register(app: &AppHandle) -> tauri::Result<()> {
    let file = app
        .state::<crate::DataDirectory>()
        .0
        .join("shortcuts-v2.json");
    let saved: Bindings = std::fs::read(&file)
        .ok()
        .and_then(|v| serde_json::from_slice(&v).ok())
        .unwrap_or_default();
    let mut live = Bindings::new();
    for (name, defaults) in DEFAULTS {
        let custom = saved
            .get(name)
            .and_then(|x| x.as_deref())
            .filter(|k| !is_legacy_default(name, k));
        let key = custom
            .into_iter()
            .chain(defaults.iter().copied())
            .find(|k| bind(app, name, k).is_ok());
        live.insert(name.into(), key.map(str::to_owned));
    }
    app.manage(Shortcuts {
        file,
        live: Mutex::new(live),
    });
    Ok(())
}
#[tauri::command]
pub fn cmd_shortcut_status(
    window: WebviewWindow,
    app: AppHandle,
) -> Result<Bindings, String> {
    if !matches!(window.label(), "main" | "chat") {
        return Err("当前窗口无权读取快捷键状态".into());
    }
    Ok(app
        .state::<Shortcuts>()
        .live
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .clone())
}
#[tauri::command]
pub async fn cmd_set_shortcut(
    window: WebviewWindow,
    app: AppHandle,
    action: String,
    key: String,
) -> Result<Bindings, String> {
    if window.label() != "chat" {
        return Err("请在设置中修改快捷键".into());
    }
    let (_, defaults) = DEFAULTS
        .iter()
        .find(|(id, _)| *id == action)
        .ok_or("未知快捷键")?;
    let key = key.trim();
    if key.is_empty() && !defaults.is_empty() {
        return Err("此操作需要保留快捷键".into());
    }
    let state = app.state::<Shortcuts>();
    let mut live = state.live.lock().unwrap_or_else(|e| e.into_inner());
    let old = live.get(&action).cloned().flatten();
    if old.as_deref().unwrap_or("").eq_ignore_ascii_case(key) {
        return Ok(live.clone());
    }
    if !key.is_empty() {
        if live.values().flatten().any(|k| k.eq_ignore_ascii_case(key)) {
            return Err("快捷键已分配给另一项操作".into());
        }
        bind(&app, &action, key)?;
    }
    let mut next = live.clone();
    next.insert(action.clone(), (!key.is_empty()).then(|| key.to_owned()));
    let file = &state.file;
    let temp = file.with_extension("tmp");
    let result = (|| -> Result<(), String> {
        std::fs::write(&temp, serde_json::to_vec(&next).map_err(|e| e.to_string())?)
            .map_err(|e| e.to_string())?;
        if let Some(k) = old.as_deref() {
            app.global_shortcut()
                .unregister(k)
                .map_err(|e| e.to_string())?;
        }
        if let Err(e) = std::fs::rename(&temp, file) {
            if let Some(k) = old.as_deref() {
                let _ = bind(&app, &action, k);
            }
            return Err(e.to_string());
        }
        Ok(())
    })();
    if let Err(e) = result {
        if !key.is_empty() {
            let _ = app.global_shortcut().unregister(key);
        }
        return Err(e);
    }
    *live = next;
    Ok(live.clone())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn chat_shortcut_defaults_and_global_defaults_do_not_collide() {
        let chat = DEFAULTS
            .iter()
            .find(|(name, _)| *name == "chat")
            .map(|(_, keys)| *keys)
            .unwrap();
        assert_eq!(chat, &["Ctrl+Alt+Shift+C"]);

        let mut seen = std::collections::HashSet::new();
        for (_, keys) in DEFAULTS {
            for key in keys {
                assert!(
                    seen.insert(key.to_ascii_lowercase()),
                    "默认快捷键存在重复冲突: {key}"
                );
            }
        }
    }

    #[test]
    fn defaults_avoid_keys_taken_by_wechat_qq_and_office() {
        // 微信 Alt+A 截图、Ctrl+Alt+W；QQ Ctrl+Alt+A 截图、Ctrl+Alt+Z；Office 的 Alt+字母 菜单键
        let taken = ["Alt+A", "Ctrl+Alt+A", "Ctrl+Alt+W", "Ctrl+Alt+Z", "Ctrl+Alt+X"];
        for (_, keys) in DEFAULTS {
            for key in keys {
                assert!(
                    !taken.iter().any(|t| t.eq_ignore_ascii_case(key)),
                    "{key} 会和常用软件撞车"
                );
                let parts: Vec<&str> = key.split('+').collect();
                assert!(
                    parts.contains(&"Ctrl") && parts.contains(&"Alt") && parts.contains(&"Shift"),
                    "{key} 不是 Ctrl+Alt+Shift 组合"
                );
            }
        }
    }

    #[test]
    fn old_saved_defaults_are_replaced_but_real_customs_survive() {
        assert!(is_legacy_default("chat", "alt+c"));
        assert!(is_legacy_default("capture", "Ctrl+Alt+A"));
        assert!(!is_legacy_default("chat", "Ctrl+Alt+Shift+K"));
        assert!(!is_legacy_default("boss", "Alt+C"));
    }
}
