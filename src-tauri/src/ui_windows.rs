use serde::{Deserialize, Serialize};
use std::sync::Mutex;
use tauri::{AppHandle, Emitter, Manager, WebviewUrl, WebviewWindow, WebviewWindowBuilder};
use tauri_plugin_global_shortcut::{GlobalShortcutExt, ShortcutState};

#[derive(Clone, Debug, Serialize)]
pub struct ShortcutStatus {
    boss: Option<&'static str>,
    clipboard: Option<&'static str>,
    capture: Option<&'static str>,
}

fn first_available(
    keys: [&'static str; 2],
    mut register: impl FnMut(&'static str) -> bool,
) -> Option<&'static str> {
    keys.into_iter().find(|key| register(key))
}

pub fn register_shortcuts(app: &AppHandle) {
    fn attach(
        app: &AppHandle,
        keys: [&'static str; 2],
        action: fn(&AppHandle) -> Result<(), String>,
    ) -> Option<&'static str> {
        first_available(keys, |key| {
            let result = app
                .global_shortcut()
                .on_shortcut(key, move |app, _, event| {
                    if event.state != ShortcutState::Pressed {
                        return;
                    }
                    let app = app.clone();
                    tauri::async_runtime::spawn(async move {
                        if let Err(error) = action(&app) {
                            eprintln!("[shortcut] {key}: {error}");
                        }
                    });
                });
            if let Err(error) = &result {
                eprintln!("[shortcut] can't register {key}: {error}");
            }
            result.is_ok()
        })
    }
    fn toggle(app: &AppHandle) -> Result<(), String> {
        crate::win_platform::toggle_boss_key(app);
        Ok(())
    }
    app.manage(ShortcutStatus {
        boss: attach(app, ["Alt+H", "Ctrl+Alt+H"], toggle),
        clipboard: attach(app, ["Alt+X", "Ctrl+Alt+X"], attach_clipboard),
        capture: attach(app, ["Alt+A", "Ctrl+Alt+A"], open_capture),
    });
}

#[tauri::command]
pub fn cmd_shortcut_status(state: tauri::State<'_, ShortcutStatus>) -> ShortcutStatus {
    state.inner().clone()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn uses_spare_shortcut_when_primary_is_in_use() {
        assert_eq!(
            first_available(["Alt+A", "Ctrl+Alt+A"], |key| key.starts_with("Ctrl")),
            Some("Ctrl+Alt+A")
        );
        assert_eq!(first_available(["Alt+A", "Ctrl+Alt+A"], |_| false), None);
    }
}

#[derive(Default)]
pub struct ChatInput(Mutex<Vec<Input>>);

#[derive(Debug, Serialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum Input {
    Clipboard {
        text: String,
    },
    Attachment {
        image: String,
        x: i32,
        y: i32,
        width: u32,
        height: u32,
    },
}

#[tauri::command]
pub async fn cmd_open_chat(app: AppHandle) -> Result<(), String> {
    open_chat(&app)
}

pub fn open_chat(app: &AppHandle) -> Result<(), String> {
    crate::sensors::remember_active_window();
    let window = if let Some(window) = app.get_webview_window("chat") {
        window
    } else {
        let window = WebviewWindowBuilder::new(
            app,
            "chat",
            WebviewUrl::App("index.html?window=chat".into()),
        )
        .title("和小黑聊聊")
        .inner_size(550.0, 740.0)
        .min_inner_size(400.0, 500.0)
        .visible(false)
        .build()
        .map_err(|e| e.to_string())?;
        let app = app.clone();
        window.on_window_event(move |event| {
            if matches!(event, tauri::WindowEvent::CloseRequested { .. }) {
                let _ = app.emit_to("main", "evt_companion_watch_stopped", ());
            }
        });
        window
    };
    window.show().map_err(|e| e.to_string())?;
    window.set_focus().map_err(|e| e.to_string())
}

fn push_chat_input(app: &AppHandle, input: Input) -> Result<(), String> {
    let state = app.state::<ChatInput>();
    {
        let mut pending = state.0.lock().unwrap_or_else(|e| e.into_inner());
        pending.retain(|queued| std::mem::discriminant(queued) != std::mem::discriminant(&input));
        pending.push(input);
    }
    open_chat(app)?;
    let _ = app.emit_to("chat", "evt_chat_input_pending", ());
    Ok(())
}

pub fn attach_clipboard(app: &AppHandle) -> Result<(), String> {
    let text = crate::sensors::cmd_read_clipboard()?;
    push_chat_input(app, Input::Clipboard { text })
}

#[tauri::command]
pub async fn cmd_open_capture(app: AppHandle) -> Result<(), String> {
    open_capture(&app)
}

pub fn open_capture(app: &AppHandle) -> Result<(), String> {
    if let Some(current) = app.get_webview_window("capture") {
        return current.set_focus().map_err(|e| e.to_string());
    }
    let cursor = app.cursor_position().map_err(|e| e.to_string())?;
    let monitor = app
        .monitor_from_point(cursor.x, cursor.y)
        .map_err(|e| e.to_string())?
        .ok_or("当前找不到截图显示器")?;
    let window = WebviewWindowBuilder::new(
        app,
        "capture",
        WebviewUrl::App("index.html?window=capture".into()),
    )
    .title("框选截图")
    .transparent(true)
    .decorations(false)
    .always_on_top(true)
    .skip_taskbar(true)
    .resizable(false)
    .visible(false)
    .build()
    .map_err(|e| e.to_string())?;
    let result = window
        .set_position(*monitor.position())
        .and_then(|_| window.set_size(*monitor.size()))
        .and_then(|_| window.show())
        .and_then(|_| window.set_focus());
    if result.is_err() {
        let _ = window.destroy();
    }
    result.map_err(|e| e.to_string())
}

#[derive(Serialize)]
pub struct CaptureGeometry {
    x: i32,
    y: i32,
    width: u32,
    height: u32,
}

#[tauri::command]
pub fn cmd_capture_geometry(window: WebviewWindow) -> Result<CaptureGeometry, String> {
    if window.label() != "capture" {
        return Err("无效的截图窗口".into());
    }
    let position = window.inner_position().map_err(|e| e.to_string())?;
    let size = window.inner_size().map_err(|e| e.to_string())?;
    Ok(CaptureGeometry {
        x: position.x,
        y: position.y,
        width: size.width,
        height: size.height,
    })
}

#[tauri::command]
pub fn cmd_set_capture_visible(window: WebviewWindow, visible: bool) -> Result<(), String> {
    if window.label() != "capture" {
        return Err("无效的截图窗口".into());
    }
    let status = if visible {
        window.show().and_then(|_| window.set_focus())
    } else {
        window.hide()
    };
    status.map_err(|e| e.to_string())
}

#[derive(Deserialize)]
pub struct CaptureAttachment {
    image: String,
    x: i32,
    y: i32,
    width: u32,
    height: u32,
}

#[tauri::command]
pub async fn cmd_finish_capture(
    window: WebviewWindow,
    app: AppHandle,
    attachment: Option<CaptureAttachment>,
) -> Result<(), String> {
    if window.label() != "capture" {
        return Err("无效的截图窗口".into());
    }
    window.destroy().map_err(|e| e.to_string())?;
    if let Some(data) = attachment {
        if !data.image.starts_with("data:image/jpeg;base64,") || data.image.len() > 8 * 1024 * 1024
        {
            return Err("截图格式或大小无效".into());
        }
        push_chat_input(
            &app,
            Input::Attachment {
                image: data.image,
                x: data.x,
                y: data.y,
                width: data.width,
                height: data.height,
            },
        )?;
    }
    Ok(())
}

#[tauri::command]
pub fn cmd_take_chat_input(
    window: WebviewWindow,
    state: tauri::State<'_, ChatInput>,
) -> Result<Vec<Input>, String> {
    if window.label() != "chat" {
        return Err("只能在聊天中取用附件".into());
    }
    let mut pending = state.0.lock().unwrap_or_else(|e| e.into_inner());
    Ok(std::mem::take(&mut *pending))
}
