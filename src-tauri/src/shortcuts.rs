use std::{collections::BTreeMap, path::PathBuf, sync::Mutex};
use tauri::{AppHandle, Manager, WebviewWindow};
use tauri_plugin_global_shortcut::{GlobalShortcutExt, Shortcut, ShortcutState};

use crate::shortcut_keys as keys;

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
/// 报“撞键”时给用户看的中文名，和设置页 SHORTCUT_NAMES（src/ui/panels/shared.ts）一致。
fn action_label(action: &str) -> &str {
    match action {
        "boss" => "隐藏 / 显示",
        "clipboard" => "剪贴板",
        "capture" => "框选截图",
        "watch" => "暂停陪看",
        "chat" => "聊天",
        "office" => "整理文件",
        "focus" => "专注",
        other => other,
    }
}
fn is_legacy_default(action: &str, key: &str) -> bool {
    LEGACY_DEFAULTS
        .iter()
        .any(|(name, keys)| *name == action && keys.iter().any(|k| keys::same(k, key)))
}
/// 注册一个全局快捷键，成功时返回统一写法（存盘和界面展示都用它）。
/// 调用方决定用严格解析（新填的键）还是宽松解析（旧存档里的键）。
fn bind(app: &AppHandle, action: &str, shortcut: Shortcut) -> Result<String, String> {
    let key = keys::display(&shortcut);
    let action = action.to_string();
    app.global_shortcut()
        .on_shortcut(shortcut, move |app, _, event| {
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
        .map_err(|e| {
            eprintln!("[shortcut] register {key}: {e}");
            "这个组合键注册不上，可能已被别的软件占用，换一个试试".to_string()
        })?;
    Ok(key)
}
fn unbind(app: &AppHandle, key: &str) -> Result<(), String> {
    // 旧存档里可能是不带 Ctrl/Alt/Win 的键，这里也得能取消，不然用户永远改不掉它
    let shortcut = keys::parse_saved(key)?;
    app.global_shortcut().unregister(shortcut).map_err(|e| {
        eprintln!("[shortcut] unregister {key}: {e}");
        "旧的快捷键没能取消，请重启小黑后再试".to_string()
    })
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
            .find_map(|k| bind(app, name, keys::parse_saved(k).ok()?).ok());
        live.insert(name.into(), key);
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
        .ok_or("未知的快捷键项目")?;
    let key = key.trim();
    if key.is_empty() && !defaults.is_empty() {
        return Err("此操作需要保留快捷键".into());
    }
    let state = app.state::<Shortcuts>();
    let mut live = state.live.lock().unwrap_or_else(|e| e.into_inner());
    let old = live.get(&action).cloned().flatten();
    // 和现在用着的是同一个键就算没改（旧版存下的 F9 这类键原样再存一次，不报格式错）。
    // live 里的键都注册成功过、一定能解析，所以这里按键比较不会把看不懂的文字当成“没改”。
    let unchanged = match old.as_deref() {
        Some(old) => !key.is_empty() && keys::same(old, key),
        None => key.is_empty(),
    };
    if unchanged {
        return Ok(live.clone());
    }
    if !key.is_empty() {
        // 新填的键要按严格规则校验，看不懂的文字不存进文件
        keys::parse(key)?;
    }
    let mut bound = None;
    if !key.is_empty() {
        if let Some((other, _)) = live
            .iter()
            .find(|(name, k)| **name != action && k.as_deref().is_some_and(|k| keys::same(k, key)))
        {
            return Err(format!("这个组合键已经给「{}」用了", action_label(other)));
        }
        bound = Some(bind(&app, &action, keys::parse(key)?)?);
    }
    let mut next = live.clone();
    next.insert(action.clone(), bound.clone());
    let file = &state.file;
    let temp = file.with_extension("tmp");
    let result = (|| -> Result<(), String> {
        let bytes = serde_json::to_vec(&next).map_err(|e| e.to_string())?;
        std::fs::write(&temp, bytes).map_err(|e| format!("快捷键没保存上：{e}"))?;
        if let Some(k) = old.as_deref() {
            unbind(&app, k)?;
        }
        if let Err(e) = std::fs::rename(&temp, file) {
            if let Some(Ok(k)) = old.as_deref().map(keys::parse_saved) {
                let _ = bind(&app, &action, k);
            }
            return Err(format!("快捷键没保存上：{e}"));
        }
        Ok(())
    })();
    if let Err(e) = result {
        if let Some(k) = bound.as_deref() {
            let _ = unbind(&app, k);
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
    fn every_default_is_a_valid_shortcut_in_its_normalized_form() {
        for (_, keys) in DEFAULTS {
            for key in keys {
                assert_eq!(keys::normalize(key).as_deref(), Ok(*key));
            }
        }
    }

    #[test]
    fn old_saved_defaults_are_replaced_but_real_customs_survive() {
        assert!(is_legacy_default("chat", "Ctrl + Alt + C"));
        assert!(is_legacy_default("chat", "alt+c"));
        assert!(is_legacy_default("capture", "Ctrl+Alt+A"));
        assert!(!is_legacy_default("chat", "Ctrl+Alt+Shift+K"));
        assert!(!is_legacy_default("boss", "Alt+C"));
    }
}
