use std::{collections::BTreeMap, path::PathBuf, sync::Mutex};
use tauri::{AppHandle, Manager, WebviewWindow};
use tauri_plugin_global_shortcut::{GlobalShortcutExt, ShortcutState};

type Bindings = BTreeMap<String, Option<String>>;
struct Shortcuts {
    file: PathBuf,
    live: Mutex<Bindings>,
}
const DEFAULTS: [(&str, &[&str]); 7] = [
    ("boss", &["Alt+H", "Ctrl+Alt+H"]),
    ("clipboard", &["Alt+X", "Ctrl+Alt+X"]),
    ("capture", &["Alt+A", "Ctrl+Alt+A"]),
    ("watch", &["Ctrl+Alt+P", "Ctrl+Alt+Shift+P"]),
    ("chat", &["Alt+C", "Ctrl+Alt+C"]),
    ("office", &[]),
    ("focus", &[]),
];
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
        let custom = saved.get(name).and_then(|x| x.as_deref());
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
        assert_eq!(chat, &["Alt+C", "Ctrl+Alt+C"]);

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
}
