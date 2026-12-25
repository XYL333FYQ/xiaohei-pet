use serde::{Deserialize, Serialize};
use std::sync::Mutex;
use tauri::{AppHandle, Emitter, Manager, WebviewUrl, WebviewWindow, WebviewWindowBuilder};
#[derive(Default)]
pub struct ChatInput(Mutex<Vec<Input>>);

#[derive(Debug, Serialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum Input {
    Settings,
    Onboarding,
    Watch,
    Reminder,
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

/// 正在新建窗口时别人先等着：连点两下气泡会几乎同时来两次，
/// 两边都以为窗口还没有，就会开出两个聊天窗口。
/// 主线程不能来等这把锁（新建窗口要靠主线程干活），所以各个入口都放在异步里。
static OPENING: Mutex<()> = Mutex::new(());

/// 会新建窗口的命令必须是 async：同步命令跑在主线程上，在 Windows 里新建窗口会整个卡死。
///
/// `text` 是要放进聊天输入栏的话（拖文件给小黑时用）。走排队，新窗口准备好了自己来取；
/// 打开窗口后再发事件的话，新窗口那时还没开始听，内容就丢了。
#[tauri::command]
pub async fn cmd_open_chat(
    window: WebviewWindow,
    app: AppHandle,
    text: Option<String>,
) -> Result<(), String> {
    if !matches!(window.label(), "main" | "chat" | "office") {
        return Err("当前窗口无权打开聊天窗口".into());
    }
    match text.filter(|text| !text.trim().is_empty()) {
        Some(text) => push_chat_input(&app, Input::Clipboard { text }),
        None => open_chat(&app),
    }
}

/// 新窗口在网页画出来之前的底色，跟网页里的窗口底色（apple-ui.css 的 --bg-canvas）一致。
/// 不设的话 WebView2 默认铺白，深色模式下每次新开窗口都会闪一下白。
pub fn window_backdrop(app: &AppHandle) -> tauri::webview::Color {
    let dark = app
        .get_webview_window("main")
        .and_then(|main| main.theme().ok())
        .is_some_and(|theme| matches!(theme, tauri::Theme::Dark));
    if dark {
        tauri::webview::Color(0x1e, 0x1e, 0x20, 0xff)
    } else {
        tauri::webview::Color(0xf5, 0xf5, 0xf7, 0xff)
    }
}

pub fn open_chat(app: &AppHandle) -> Result<(), String> {
    crate::sensors::remember_active_window();
    let _opening = OPENING.lock().unwrap_or_else(|e| e.into_inner());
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
        .background_color(window_backdrop(app))
        .visible(false)
        .build()
        .map_err(|e| e.to_string())?;
        fit_beside_pet(app, &window, (550.0, 740.0));
        window
    };
    window.show().map_err(|e| e.to_string())?;
    window.set_focus().map_err(|e| e.to_string())
}

/// 新开的窗口放进屏幕里需要的大小（逻辑像素）和左上角（物理像素）。
///
/// 1080p 笔记本常用 150% 缩放，屏幕只剩 720 高，按 740 高打开时底部的输入框会被任务栏挡住。
/// `area` 是工作区（物理像素），已经不含任务栏。
fn fit_in_work_area(
    want: (f64, f64),
    area: tauri::PhysicalRect<i32, u32>,
    scale: f64,
) -> ((f64, f64), (i32, i32)) {
    /// 标题栏和边框占的地方（逻辑像素，内容大小不含它们）
    const FRAME: (f64, f64) = (16.0, 40.0);
    let scale = if scale.is_finite() && scale > 0.0 {
        scale
    } else {
        1.0
    };
    let room = (
        f64::from(area.size.width) / scale - FRAME.0,
        f64::from(area.size.height) / scale - FRAME.1,
    );
    let size = (want.0.min(room.0).max(1.0), want.1.min(room.1).max(1.0));
    let start = |at: i32, room: f64, size: f64| at + ((room - size) * 0.5 * scale).max(0.0) as i32;
    (
        size,
        (
            start(area.position.x, room.0, size.0),
            start(area.position.y, room.1, size.1),
        ),
    )
}

/// 聊天、整理文件窗口第一次打开时，放在小黑所在那块屏的中间，放不下就缩小到放得下。
pub fn fit_beside_pet(app: &AppHandle, window: &WebviewWindow, want: (f64, f64)) {
    let monitor = app
        .get_webview_window("main")
        .and_then(|pet| pet.current_monitor().ok().flatten())
        .or_else(|| window.primary_monitor().ok().flatten());
    let Some(monitor) = monitor else {
        return;
    };
    let (size, at) = fit_in_work_area(want, *monitor.work_area(), monitor.scale_factor());
    // 先挪到那块屏再定大小；大小用逻辑像素，换屏时缩放跟着变也不会错
    let _ = window.set_position(tauri::PhysicalPosition::new(at.0, at.1));
    let _ = window.set_size(tauri::LogicalSize::new(size.0, size.1));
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
    // 读不到（密码管理器复制的内容、剪贴板正忙）时照样打开聊天窗口，文字留空：
    // 聊天窗口看到空的会自己再读一次，把原因告诉用户。只写日志的话，按了快捷键像没反应
    let text = crate::sensors::clipboard_text_internal().unwrap_or_else(|e| {
        eprintln!("[clipboard] {e}");
        String::new()
    });
    push_chat_input(app, Input::Clipboard { text })
}

#[tauri::command]
pub async fn cmd_open_capture(window: WebviewWindow, app: AppHandle) -> Result<(), String> {
    if !matches!(window.label(), "main" | "chat") {
        return Err("当前窗口无权发起框选截图".into());
    }
    open_capture(&app)
}

pub fn open_capture(app: &AppHandle) -> Result<(), String> {
    let _opening = OPENING.lock().unwrap_or_else(|e| e.into_inner());
    if let Some(current) = app.get_webview_window("capture") {
        return current.set_focus().map_err(|e| e.to_string());
    }
    let cursor = app.cursor_position().map_err(|e| e.to_string())?;
    let monitor = app
        .monitor_from_point(cursor.x, cursor.y)
        .map_err(|e| e.to_string())?
        .ok_or("找不到要截图的显示器，请重试")?;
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
        .and_then(|_| {
            // 主屏和这块屏缩放不同时，窗口显示出来那一下系统会按新缩放再改一次大小：
            // 对不上就改回整块屏，免得有一条边框选不到
            if window.inner_size()? != *monitor.size() {
                window.set_position(*monitor.position())?;
                window.set_size(*monitor.size())?;
            }
            window.set_focus()
        });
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
        if !data.image.starts_with("data:image/jpeg;base64,")
            || data.image.len() > crate::cloud::MAX_IMAGE_BYTES
        {
            return Err("截图格式不对或太大了，请重新框选".into());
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

#[tauri::command]
pub async fn cmd_open_preferences(window: WebviewWindow, app: AppHandle) -> Result<(), String> {
    if !matches!(window.label(), "main" | "chat" | "office") {
        return Err("当前窗口无权打开设置".into());
    }
    open_preferences(&app)
}
pub fn open_preferences(app: &AppHandle) -> Result<(), String> {
    push_chat_input(app, Input::Settings)
}
pub fn open_watch(app: &AppHandle) -> Result<(), String> {
    push_chat_input(app, Input::Watch)
}
pub fn open_reminders(app: &AppHandle) -> Result<(), String> {
    push_chat_input(app, Input::Reminder)
}
pub fn open_onboarding(app: &AppHandle) -> Result<(), String> {
    push_chat_input(app, Input::Onboarding)
}
/// 第一次启动时的欢迎气泡由前端在小黑真正显示出来以后再说，说过了才记下“介绍过了”。
/// 这样启动时正在全屏或按了老板键，也不会把这次欢迎白白记成已经说过。
fn welcome_marker(app: &AppHandle) -> std::path::PathBuf {
    app.state::<crate::DataDirectory>().0.join("introduced-v2")
}
fn welcome_pending_at(path: &std::path::Path) -> bool {
    !path.is_file()
}
fn mark_welcome_shown_at(path: &std::path::Path) -> Result<(), String> {
    std::fs::write(path, b"2").map_err(|e| format!("记录欢迎状态失败：{e}"))
}
#[tauri::command]
pub fn cmd_welcome_pending(window: WebviewWindow, app: AppHandle) -> Result<bool, String> {
    if window.label() != "main" {
        return Err("当前窗口无权读取欢迎状态".into());
    }
    Ok(welcome_pending_at(&welcome_marker(&app)))
}
#[tauri::command]
pub fn cmd_welcome_shown(window: WebviewWindow, app: AppHandle) -> Result<(), String> {
    if window.label() != "main" {
        return Err("当前窗口无权记录欢迎状态".into());
    }
    // v2 规格：首次启动不自动弹大窗，只用小黑头顶的轻气泡打招呼；
    // 气泡里告诉用户「右键 → 更多 → 入门引导」可以看玩法。
    mark_welcome_shown_at(&welcome_marker(&app))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn welcome_stays_pending_until_it_was_actually_shown() {
        let unique = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or_default();
        let path = std::env::temp_dir().join(format!("xiaohei-welcome-{unique}"));
        let _ = std::fs::remove_file(&path);
        assert!(welcome_pending_at(&path));
        // 只读状态不会写标记，没说出口就一直算“还没介绍”
        assert!(welcome_pending_at(&path));
        mark_welcome_shown_at(&path).unwrap();
        assert!(!welcome_pending_at(&path));
        let _ = std::fs::remove_file(&path);
    }

    #[test]
    fn new_windows_fit_inside_the_work_area_of_any_screen() {
        let area = |x, y, width, height| tauri::PhysicalRect {
            position: tauri::PhysicalPosition::new(x, y),
            size: tauri::PhysicalSize::new(width, height),
        };
        for (work, scale) in [
            (area(0, 0, 1920, 1032), 1.0),
            // 1080p 笔记本开 150%：工作区只有 672 高（逻辑像素）
            (area(0, 0, 1920, 1008), 1.5),
            (area(0, 0, 1366, 728), 1.0),
            // 左边的竖屏、上面的高分屏，坐标是负的
            (area(-1080, -400, 1080, 1872), 1.25),
            (area(0, -2160, 3840, 2088), 2.0),
        ] {
            for want in [(550.0, 740.0), (1020.0, 710.0)] {
                let ((width, height), (x, y)) = fit_in_work_area(want, work, scale);
                assert!(width <= want.0 && height <= want.1);
                let right = f64::from(x) + (width + 16.0) * scale;
                let bottom = f64::from(y) + (height + 40.0) * scale;
                assert!(x >= work.position.x && y >= work.position.y);
                assert!(right <= f64::from(work.position.x + work.size.width as i32) + 0.5);
                assert!(bottom <= f64::from(work.position.y + work.size.height as i32) + 0.5);
            }
        }
        // 放得下时大小不变、居中
        assert_eq!(
            fit_in_work_area((550.0, 740.0), area(0, 0, 1920, 1040), 1.0),
            ((550.0, 740.0), (677, 130))
        );
    }

    #[test]
    fn watch_input_serializes_with_watch_kind() {
        let value = serde_json::to_value(Input::Watch).unwrap();
        assert_eq!(value, serde_json::json!({ "kind": "watch" }));
        let value = serde_json::to_value(Input::Reminder).unwrap();
        assert_eq!(value, serde_json::json!({ "kind": "reminder" }));
    }
}
