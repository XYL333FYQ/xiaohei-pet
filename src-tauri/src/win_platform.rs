use crate::storage::{AppSettings, FullscreenMode, SettingsStore};
use serde::{Deserialize, Serialize};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tauri::{Emitter, Manager};

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct HitboxRect {
    pub id: String,
    pub x: f64,
    pub y: f64,
    pub w: f64,
    pub h: f64,
}

#[derive(Clone, Default)]
pub struct HitboxState(pub Arc<Mutex<Vec<HitboxRect>>>);

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct RectBounds {
    pub left: i32,
    pub top: i32,
    pub right: i32,
    pub bottom: i32,
}

#[derive(Debug, Clone, Serialize)]
pub struct CursorGlobalPayload {
    pub x: f64,
    pub y: f64,
    pub is_over_pet: bool,
}

#[derive(Debug, Clone, Serialize)]
pub struct SystemStatePayload {
    pub is_fullscreen: bool,
}

#[derive(Debug, Clone, Serialize)]
pub struct BossTogglePayload {
    pub hidden: bool,
}

pub fn physical_to_logical(px: i32, py: i32, scale_factor: f64) -> (f64, f64) {
    let safe_scale = if scale_factor.is_finite() && scale_factor > 0.0 {
        scale_factor
    } else {
        1.0
    };
    (px as f64 / safe_scale, py as f64 / safe_scale)
}

pub fn has_drag_capture(boxes: &[HitboxRect]) -> bool {
    boxes.iter().any(|b| {
        b.id == "drag_capture" && b.w.is_finite() && b.h.is_finite() && b.w > 0.0 && b.h > 0.0
    })
}

pub fn hit_test_logical(lx: f64, ly: f64, boxes: &[HitboxRect]) -> bool {
    if !lx.is_finite() || !ly.is_finite() {
        return false;
    }

    boxes.iter().any(|b| {
        b.x.is_finite()
            && b.y.is_finite()
            && b.w.is_finite()
            && b.h.is_finite()
            && b.w > 0.0
            && b.h > 0.0
            && lx >= b.x
            && lx < b.x + b.w
            && ly >= b.y
            && ly < b.y + b.h
    })
}

/// Debounces cursor click-through state transitions so the window style
/// is invoked only when the boolean ignore state actually changes.
///
/// Defaults to `initial_ignore = true` matching the overlay window's initial
/// pass-through state before the cursor hovers over a pet hitbox.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct IgnoreCursorDebouncer {
    last_ignore: bool,
}

impl Default for IgnoreCursorDebouncer {
    fn default() -> Self {
        Self::new(true)
    }
}

impl IgnoreCursorDebouncer {
    pub fn new(initial_ignore: bool) -> Self {
        Self {
            last_ignore: initial_ignore,
        }
    }

    pub fn next_action(&mut self, inside: bool) -> Option<bool> {
        let desired_ignore = !inside;
        if desired_ignore == self.last_ignore {
            None
        } else {
            self.last_ignore = desired_ignore;
            Some(desired_ignore)
        }
    }
}

/// 缓存上一帧逻辑坐标与悬停状态，仅在实际变化时生成 `evt_cursor_global` 载荷。
#[derive(Debug, Clone, Copy, Default, PartialEq)]
pub struct CursorEventDebouncer {
    last: Option<(f64, f64, bool)>,
}

impl CursorEventDebouncer {
    pub fn reset(&mut self) {
        self.last = None;
    }

    pub fn next_payload(&mut self, sample: (f64, f64, bool)) -> Option<CursorGlobalPayload> {
        let (x, y, is_over_pet) = sample;
        if !x.is_finite() || !y.is_finite() {
            return None;
        }
        if let Some((lx, ly, lover)) = self.last {
            if (x - lx).abs() <= 1e-6 && (y - ly).abs() <= 1e-6 && is_over_pet == lover {
                return None;
            }
        }
        self.last = Some((x, y, is_over_pet));
        Some(CursorGlobalPayload { x, y, is_over_pet })
    }
}

pub fn is_rect_fullscreen(win: RectBounds, monitor: RectBounds) -> bool {
    const TOLERANCE_PX: i32 = 2;
    if monitor.right <= monitor.left || monitor.bottom <= monitor.top {
        return false;
    }
    (win.left - monitor.left).abs() <= TOLERANCE_PX
        && (win.top - monitor.top).abs() <= TOLERANCE_PX
        && (win.right - monitor.right).abs() <= TOLERANCE_PX
        && (win.bottom - monitor.bottom).abs() <= TOLERANCE_PX
}

pub fn is_ignored_shell_class(class_name: &str) -> bool {
    matches!(
        class_name,
        "Progman" | "WorkerW" | "Shell_TrayWnd" | "Shell_SecondaryTrayWnd"
    )
}

#[tauri::command]
pub fn cmd_update_hitboxes(
    window: tauri::WebviewWindow,
    boxes: Vec<HitboxRect>,
    state: tauri::State<'_, HitboxState>,
) -> Result<(), String> {
    if window.label() != "main" {
        return Err("当前窗口无权更新点击穿透区域".into());
    }
    let mut guard = state.0.lock().unwrap_or_else(|e| e.into_inner());
    *guard = boxes;
    Ok(())
}

#[tauri::command(rename_all = "snake_case")]
pub fn cmd_adjust_system_volume(
    window: tauri::WebviewWindow,
    delta_steps: i32,
) -> Result<Option<u32>, String> {
    if window.label() != "main" {
        return Err("当前窗口无权调节系统音量".into());
    }
    if delta_steps == 0 {
        return Ok(None);
    }
    adjust_system_volume_impl(delta_steps.clamp(-50, 50)).map(Some)
}

/// 用户在系统里设的双击速度（毫秒）。Windows 默认 500，限制在 200–900 之间防止异常值。
#[tauri::command]
pub fn cmd_double_click_ms() -> u32 {
    clamp_double_click_ms(system_double_click_ms())
}

fn clamp_double_click_ms(ms: u32) -> u32 {
    if ms == 0 {
        return 500;
    }
    ms.clamp(200, 900)
}

#[cfg(windows)]
fn system_double_click_ms() -> u32 {
    unsafe { windows::Win32::UI::Input::KeyboardAndMouse::GetDoubleClickTime() }
}

#[cfg(not(windows))]
fn system_double_click_ms() -> u32 {
    500
}

/// 调完后的音量换成 0–100 的整数百分比，给小黑头顶的小胶囊显示。
fn volume_percent(scalar: f32) -> u32 {
    (scalar.clamp(0.0, 1.0) * 100.0).round() as u32
}

#[derive(Clone)]
pub struct OverlayState(Arc<Mutex<OverlayPolicy>>);

#[derive(Clone, Copy)]
struct OverlayPolicy {
    ready: bool,
    boss_hidden: bool,
    fullscreen: bool,
    mode: FullscreenMode,
    drag_anchor: Option<(f64, f64)>,
}

impl OverlayPolicy {
    fn visible(self) -> bool {
        self.ready && !self.boss_hidden && !(self.fullscreen && self.mode == FullscreenMode::Hide)
    }

    fn corner(self) -> bool {
        self.fullscreen && self.mode == FullscreenMode::CornerMini
    }
}

impl OverlayState {
    pub fn new(mode: FullscreenMode) -> Self {
        Self(Arc::new(Mutex::new(OverlayPolicy {
            ready: false,
            boss_hidden: false,
            fullscreen: false,
            mode,
            drag_anchor: None,
        })))
    }

    fn policy(&self) -> std::sync::MutexGuard<'_, OverlayPolicy> {
        self.0.lock().unwrap_or_else(|e| e.into_inner())
    }

    pub fn set_mode(&self, mode: FullscreenMode) {
        self.policy().mode = mode;
    }
}

#[tauri::command]
pub fn cmd_begin_window_drag(
    window: tauri::WebviewWindow,
    x: f64,
    y: f64,
    state: tauri::State<'_, OverlayState>,
) {
    if window.label() != "main" {
        return;
    }
    let mut policy = state.policy();
    if policy.visible()
        && !policy.corner()
        && x.is_finite()
        && y.is_finite()
        && x >= 0.0
        && y >= 0.0
    {
        policy.drag_anchor = Some((x, y));
    }
}

#[cfg(windows)]
fn primary_button_pressed() -> bool {
    use windows::Win32::UI::Input::KeyboardAndMouse::{GetAsyncKeyState, VK_LBUTTON};
    (unsafe { GetAsyncKeyState(i32::from(VK_LBUTTON.0)) }) < 0
}

#[cfg(windows)]
fn secondary_button_pressed() -> bool {
    use windows::Win32::UI::Input::KeyboardAndMouse::{GetAsyncKeyState, VK_RBUTTON};
    (unsafe { GetAsyncKeyState(i32::from(VK_RBUTTON.0)) }) < 0
}

#[cfg(windows)]
fn escape_key_pressed() -> bool {
    use windows::Win32::UI::Input::KeyboardAndMouse::{GetAsyncKeyState, VK_ESCAPE};
    (unsafe { GetAsyncKeyState(i32::from(VK_ESCAPE.0)) }) < 0
}

#[cfg(not(windows))]
fn primary_button_pressed() -> bool {
    false
}

#[cfg(not(windows))]
fn secondary_button_pressed() -> bool {
    false
}

#[cfg(not(windows))]
fn escape_key_pressed() -> bool {
    false
}

#[derive(Serialize)]
pub struct OverlaySnapshot {
    hidden: bool,
    is_fullscreen: bool,
    settings: AppSettings,
}

#[tauri::command]
pub fn cmd_overlay_ready(
    window: tauri::WebviewWindow,
    state: tauri::State<'_, OverlayState>,
    store: tauri::State<'_, SettingsStore>,
) -> Result<OverlaySnapshot, String> {
    if window.label() != "main" {
        return Err("仅桌宠主窗口可初始化叠层状态".into());
    }
    let settings = store.load_settings()?;
    let fullscreen = detect_foreground_fullscreen(window_hwnd_raw(&window));
    let mut policy = state.policy();
    policy.fullscreen = fullscreen;
    if !policy.ready {
        let app = window.app_handle().clone();
        tauri::async_runtime::spawn(async move {
            crate::ui_windows::onboarding(&app);
        });
    }
    policy.ready = true;
    Ok(OverlaySnapshot {
        hidden: policy.boss_hidden,
        is_fullscreen: fullscreen,
        settings,
    })
}

fn set_boss_hidden(app: &tauri::AppHandle, toggle: bool) {
    let state = app.state::<OverlayState>();
    let hidden = {
        let mut policy = state.policy();
        policy.boss_hidden = toggle && !policy.boss_hidden;
        policy.boss_hidden
    };
    if let Some(tray) = app.try_state::<crate::tray::TrayState>() {
        tray.set_boss_hidden(hidden);
    }
    crate::presence::set_boss(app, hidden);
    let _ = app.emit("evt_boss_toggle", BossTogglePayload { hidden });
}

pub fn toggle_boss_key(app: &tauri::AppHandle) {
    set_boss_hidden(app, true);
}

pub fn show_main_window(app: &tauri::AppHandle) {
    set_boss_hidden(app, false);
}

fn corner_position(
    work: tauri::PhysicalRect<i32, u32>,
    size: tauri::PhysicalSize<u32>,
    scale: f64,
) -> tauri::PhysicalPosition<i32> {
    let margin = (12.0 * scale).round() as u32;
    let x = work
        .size
        .width
        .saturating_sub(size.width.saturating_add(margin));
    let y = work
        .size
        .height
        .saturating_sub(size.height.saturating_add(margin));
    tauri::PhysicalPosition::new(work.position.x + x as i32, work.position.y + y as i32)
}

pub fn place_in_corner(
    window: &tauri::WebviewWindow,
    monitor: &tauri::Monitor,
) -> tauri::Result<()> {
    window.set_position(corner_position(
        *monitor.work_area(),
        window.outer_size()?,
        monitor.scale_factor(),
    ))
}

#[cfg(windows)]
struct NativeOverlay {
    hwnd: windows::Win32::Foundation::HWND,
    click_through_bits: u32,
}

#[cfg(windows)]
impl NativeOverlay {
    fn new(window: &tauri::WebviewWindow) -> Option<Self> {
        use windows::Win32::UI::WindowsAndMessaging::{
            GetWindowLongW, GWL_EXSTYLE, WS_EX_LAYERED, WS_EX_TRANSPARENT,
        };
        let hwnd = windows::Win32::Foundation::HWND(window.hwnd().ok()?.0);
        let style = unsafe { GetWindowLongW(hwnd, GWL_EXSTYLE) } as u32;
        Some(Self {
            hwnd,
            click_through_bits: WS_EX_TRANSPARENT.0 | (WS_EX_LAYERED.0 & !style),
        })
    }

    fn set_visible(&self, visible: bool) -> bool {
        use windows::Win32::UI::WindowsAndMessaging::{SWP_HIDEWINDOW, SWP_SHOWWINDOW};
        self.update_frame(if visible {
            SWP_SHOWWINDOW
        } else {
            SWP_HIDEWINDOW
        })
    }

    fn set_click_through(&self, enabled: bool) -> bool {
        use windows::Win32::UI::WindowsAndMessaging::{
            GetWindowLongW, SetWindowLongW, GWL_EXSTYLE, SWP_FRAMECHANGED,
        };
        let style = unsafe { GetWindowLongW(self.hwnd, GWL_EXSTYLE) } as u32;
        let next = if enabled {
            style | self.click_through_bits
        } else {
            style & !self.click_through_bits
        };
        if next == style {
            return true;
        }
        unsafe { SetWindowLongW(self.hwnd, GWL_EXSTYLE, next as i32) };
        ((unsafe { GetWindowLongW(self.hwnd, GWL_EXSTYLE) } as u32) & self.click_through_bits)
            == (next & self.click_through_bits)
            && self.update_frame(SWP_FRAMECHANGED)
    }

    fn update_frame(
        &self,
        flags: windows::Win32::UI::WindowsAndMessaging::SET_WINDOW_POS_FLAGS,
    ) -> bool {
        use windows::Win32::UI::WindowsAndMessaging::{
            SetWindowPos, SWP_NOACTIVATE, SWP_NOMOVE, SWP_NOSIZE, SWP_NOZORDER,
        };
        // Tauri's show and style updates can activate a visible window on Windows.
        unsafe {
            SetWindowPos(
                self.hwnd,
                None,
                0,
                0,
                0,
                0,
                flags | SWP_NOACTIVATE | SWP_NOMOVE | SWP_NOSIZE | SWP_NOZORDER,
            )
            .is_ok()
        }
    }
}

#[cfg(not(windows))]
struct NativeOverlay(tauri::WebviewWindow);

#[cfg(not(windows))]
impl NativeOverlay {
    fn new(window: &tauri::WebviewWindow) -> Option<Self> {
        Some(Self(window.clone()))
    }

    fn set_visible(&self, visible: bool) -> bool {
        if visible {
            self.0.show()
        } else {
            self.0.hide()
        }
        .is_ok()
    }

    fn set_click_through(&self, enabled: bool) -> bool {
        self.0.set_ignore_cursor_events(enabled).is_ok()
    }
}

pub fn start_platform_loop(
    app: tauri::AppHandle,
    hitboxes: HitboxState,
    state: OverlayState,
) -> std::io::Result<()> {
    std::thread::Builder::new()
        .name("xiaohei-win-platform".into())
        .spawn(move || {
            let Some(window) = app.get_webview_window("main") else {
                return;
            };
            let hwnd = window_hwnd_raw(&window);
            let Some(native) = NativeOverlay::new(&window) else {
                return;
            };
            let mut ignore = IgnoreCursorDebouncer::default();
            let mut cursor_debouncer = CursorEventDebouncer::default();
            if !native.set_click_through(true) {
                eprintln!("[overlay] Could not enable mouse pass-through at startup");
                return;
            }
            let mut shown = false;
            let mut restore_position = None;
            let mut next_fullscreen_check = Instant::now();
            let mut next_survey = Instant::now();
            let mut previous_tick = Instant::now();
            let mut last_motion = None;
            let mut last_position = None;
            let mut cached_size = None;
            let mut cached_scale = 0.0;
            let mut prev_menu_dismiss_keys = false;
            let desktop = app.state::<crate::desktop_runtime::DesktopState>();

            while app.get_webview_window("main").is_some() {
                let tick = Instant::now();
                if tick >= next_fullscreen_check {
                    let fullscreen = detect_foreground_fullscreen(hwnd);
                    let changed = {
                        let mut policy = state.policy();
                        let changed = policy.fullscreen != fullscreen;
                        policy.fullscreen = fullscreen;
                        changed
                    };
                    if changed {
                        let _ = app.emit(
                            "evt_system_state",
                            SystemStatePayload {
                                is_fullscreen: fullscreen,
                            },
                        );
                    }
                    next_fullscreen_check = tick + Duration::from_millis(200);
                }
                let policy = *state.policy();
                let visible = policy.visible();
                let dt = tick.saturating_duration_since(previous_tick).as_secs_f64();
                previous_tick = tick;
                if visible && tick >= next_survey {
                    desktop.survey(&window);
                    next_survey = tick + Duration::from_millis(125);
                }
                if visible && policy.corner() && restore_position.is_none() {
                    if let (Ok(Some(monitor)), Ok(pos)) =
                        (window.current_monitor(), window.outer_position())
                    {
                        if place_in_corner(&window, &monitor).is_ok() {
                            last_position = None;
                            restore_position = Some(pos);
                        }
                    }
                } else if !policy.corner() {
                    if let Some(pos) = restore_position {
                        if window.set_position(pos).is_ok() {
                            restore_position = None;
                        }
                    }
                }
                if visible != shown && native.set_visible(visible) {
                    shown = visible;
                    crate::desktop_icons::set_sampling(visible);
                    crate::sensors::set_sampling(visible);
                }

                let mut dragging = false;
                let mut moving = false;
                if visible && !policy.corner() {
                    let scale = window.scale_factor().unwrap_or(1.0);
                    if cached_scale != scale || cached_size.is_none() {
                        cached_size = window.inner_size().ok();
                        cached_scale = scale;
                    }
                    if let Some(size) = cached_size {
                        let cursor = get_cursor_physical_pos();
                        let width = f64::from(size.width);
                        let height = f64::from(size.height);
                        let drag = policy.drag_anchor.and_then(|(x, y)| {
                            cursor.map(|(px, py)| {
                                dragging = primary_button_pressed();
                                (
                                    f64::from(px) - x * scale + width * 0.5,
                                    f64::from(py) - y * scale + height * 0.86,
                                    dragging,
                                )
                            })
                        });
                        if let Some((x, y, event)) = desktop.frame(dt, scale, drag, cursor) {
                            let position = tauri::PhysicalPosition::new(
                                (x - width * 0.5).round() as i32,
                                (y - height * 0.86).round() as i32,
                            );
                            if last_position != Some(position)
                                && window.set_position(position).is_ok()
                            {
                                last_position = Some(position);
                            }
                            moving = event.phase != crate::desktop_world::Phase::Idle;
                            if last_motion.as_ref() != Some(&event) {
                                crate::desktop_runtime::notify_motion(&app, event.clone());
                                last_motion = Some(event);
                            }
                        }
                    }
                } else if shown || policy.drag_anchor.is_some() {
                    desktop.suppress();
                }
                if policy.drag_anchor.is_some() && !dragging {
                    state.policy().drag_anchor = None;
                }
                let sample = if shown && visible {
                    Some(sample_cursor_over_pet(&window, &hitboxes))
                } else {
                    None
                };
                let inside = dragging || sample.is_some_and(|(_, _, over)| over);
                let mut next = ignore;
                if let Some(desired) = next.next_action(inside) {
                    if native.set_click_through(desired) {
                        ignore = next;
                    }
                }
                match sample {
                    Some((lx, ly, over)) => {
                        if let Some(payload) = cursor_debouncer.next_payload((lx, ly, over)) {
                            let _ = app.emit("evt_cursor_global", payload);
                        }
                        let menu_open = {
                            let guard = hitboxes.0.lock().unwrap_or_else(|e| e.into_inner());
                            guard
                                .iter()
                                .find(|b| b.id == "pet-context-menu")
                                .map(|b| (lx, ly, b.clone()))
                        };
                        let dismiss_down =
                            primary_button_pressed() || secondary_button_pressed() || escape_key_pressed();
                        if let Some((cx, cy, menu_box)) = menu_open {
                            if dismiss_down
                                && !prev_menu_dismiss_keys
                                && (escape_key_pressed()
                                    || !hit_test_logical(cx, cy, std::slice::from_ref(&menu_box)))
                            {
                                let _ = app.emit_to("main", "evt_close_pet_menu", ());
                            }
                        }
                        prev_menu_dismiss_keys = dismiss_down;
                    }
                    None => {
                        cursor_debouncer.reset();
                        prev_menu_dismiss_keys = false;
                    }
                }
                let period = Duration::from_millis(if dragging || moving {
                    16
                } else if visible {
                    33
                } else {
                    200
                });
                std::thread::sleep(period.saturating_sub(tick.elapsed()));
            }
        })?;
    Ok(())
}
fn sample_cursor_over_pet(
    window: &tauri::WebviewWindow,
    hitbox_state: &HitboxState,
) -> (f64, f64, bool) {
    let Some((px, py)) = get_cursor_physical_pos() else {
        return (0.0, 0.0, false);
    };
    let win_pos = window
        .inner_position()
        .or_else(|_| window.outer_position())
        .unwrap_or_default();
    let scale_factor = window.scale_factor().unwrap_or(1.0);
    let (lx, ly) = physical_to_logical(px - win_pos.x, py - win_pos.y, scale_factor);

    let guard = hitbox_state.0.lock().unwrap_or_else(|e| e.into_inner());
    let is_over_pet = hit_test_logical(lx, ly, &guard) || has_drag_capture(&guard);
    (lx, ly, is_over_pet)
}

#[cfg(windows)]
fn window_hwnd_raw(window: &tauri::WebviewWindow) -> Option<isize> {
    window.hwnd().ok().map(|h| h.0 as isize)
}

#[cfg(not(windows))]
fn window_hwnd_raw(_window: &tauri::WebviewWindow) -> Option<isize> {
    None
}

#[cfg(windows)]
fn get_cursor_physical_pos() -> Option<(i32, i32)> {
    use windows::Win32::Foundation::POINT;
    use windows::Win32::UI::WindowsAndMessaging::GetCursorPos;

    let mut pt = POINT::default();
    unsafe { GetCursorPos(&mut pt) }.ok()?;
    Some((pt.x, pt.y))
}

#[cfg(not(windows))]
fn get_cursor_physical_pos() -> Option<(i32, i32)> {
    None
}

#[cfg(windows)]
fn detect_foreground_fullscreen(self_hwnd_raw: Option<isize>) -> bool {
    use windows::Win32::Foundation::RECT;
    use windows::Win32::Graphics::Gdi::{
        GetMonitorInfoW, MonitorFromWindow, MONITORINFO, MONITOR_DEFAULTTONEAREST,
    };
    use windows::Win32::UI::WindowsAndMessaging::{
        GetClassNameW, GetForegroundWindow, GetWindowRect, IsIconic, IsWindowVisible,
    };

    unsafe {
        let fg = GetForegroundWindow();
        if fg.0.is_null() {
            return false;
        }
        if let Some(self_raw) = self_hwnd_raw {
            if fg.0 as isize == self_raw {
                return false;
            }
        }
        if !IsWindowVisible(fg).as_bool() || IsIconic(fg).as_bool() {
            return false;
        }

        let mut class_buf = [0u16; 256];
        let len = GetClassNameW(fg, &mut class_buf);
        if len > 0 {
            let class_name = String::from_utf16_lossy(&class_buf[..len as usize]);
            if is_ignored_shell_class(&class_name) {
                return false;
            }
        }

        let mut win_rect = RECT::default();
        if GetWindowRect(fg, &mut win_rect).is_err() {
            return false;
        }

        let monitor = MonitorFromWindow(fg, MONITOR_DEFAULTTONEAREST);
        if let Some(raw) = self_hwnd_raw {
            let own = windows::Win32::Foundation::HWND(raw as *mut _);
            if MonitorFromWindow(own, MONITOR_DEFAULTTONEAREST) != monitor {
                return false;
            }
        }
        if monitor.0.is_null() {
            return false;
        }

        let mut mon_info = MONITORINFO {
            cbSize: std::mem::size_of::<MONITORINFO>() as u32,
            ..Default::default()
        };
        if !GetMonitorInfoW(monitor, &mut mon_info).as_bool() {
            return false;
        }

        is_rect_fullscreen(
            RectBounds {
                left: win_rect.left,
                top: win_rect.top,
                right: win_rect.right,
                bottom: win_rect.bottom,
            },
            RectBounds {
                left: mon_info.rcMonitor.left,
                top: mon_info.rcMonitor.top,
                right: mon_info.rcMonitor.right,
                bottom: mon_info.rcMonitor.bottom,
            },
        )
    }
}

#[cfg(not(windows))]
fn detect_foreground_fullscreen(_self_hwnd_raw: Option<isize>) -> bool {
    false
}

#[cfg(windows)]
fn adjust_system_volume_impl(delta_steps: i32) -> Result<u32, String> {
    use windows::Win32::Foundation::RPC_E_CHANGED_MODE;
    use windows::Win32::Media::Audio::Endpoints::IAudioEndpointVolume;
    use windows::Win32::Media::Audio::{
        eConsole, eRender, IMMDeviceEnumerator, MMDeviceEnumerator,
    };
    use windows::Win32::System::Com::{
        CoCreateInstance, CoInitializeEx, CoUninitialize, CLSCTX_ALL, COINIT_APARTMENTTHREADED,
    };

    struct ComInitGuard {
        should_uninit: bool,
    }

    impl Drop for ComInitGuard {
        fn drop(&mut self) {
            if self.should_uninit {
                unsafe { CoUninitialize() };
            }
        }
    }

    let hr = unsafe { CoInitializeEx(None, COINIT_APARTMENTTHREADED) };
    let _com_guard = if hr.is_ok() {
        ComInitGuard {
            should_uninit: true,
        }
    } else if hr == RPC_E_CHANGED_MODE {
        ComInitGuard {
            should_uninit: false,
        }
    } else {
        return Err(format!("CoInitializeEx failed: 0x{:08x}", hr.0 as u32));
    };

    unsafe {
        let enumerator: IMMDeviceEnumerator =
            CoCreateInstance(&MMDeviceEnumerator, None, CLSCTX_ALL)
                .map_err(|e| format!("CoCreateInstance(MMDeviceEnumerator) failed: {e}"))?;
        let device = enumerator
            .GetDefaultAudioEndpoint(eRender, eConsole)
            .map_err(|e| format!("GetDefaultAudioEndpoint failed: {e}"))?;
        let endpoint: IAudioEndpointVolume = device
            .Activate(CLSCTX_ALL, None)
            .map_err(|e| format!("IMMDevice::Activate(IAudioEndpointVolume) failed: {e}"))?;
        let current = endpoint
            .GetMasterVolumeLevelScalar()
            .map_err(|e| format!("GetMasterVolumeLevelScalar failed: {e}"))?;
        let next = (current + (delta_steps as f32) * 0.02).clamp(0.0, 1.0);
        endpoint
            .SetMasterVolumeLevelScalar(next, std::ptr::null())
            .map_err(|e| format!("SetMasterVolumeLevelScalar failed: {e}"))?;
        Ok(volume_percent(next))
    }
}

#[cfg(not(windows))]
fn adjust_system_volume_impl(delta_steps: i32) -> Result<u32, String> {
    Ok(volume_percent(0.5 + delta_steps as f32 * 0.02))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn double_click_time_falls_back_and_clamps() {
        assert_eq!(clamp_double_click_ms(0), 500);
        assert_eq!(clamp_double_click_ms(500), 500);
        assert_eq!(clamp_double_click_ms(50), 200);
        assert_eq!(clamp_double_click_ms(5000), 900);
    }

    #[test]
    fn volume_percent_rounds_and_clamps() {
        assert_eq!(volume_percent(0.456), 46);
        assert_eq!(volume_percent(0.0), 0);
        assert_eq!(volume_percent(1.3), 100);
        assert_eq!(volume_percent(-0.2), 0);
    }

    #[test]
    fn physical_to_logical_scales_and_guards_invalid_factor() {
        let (x1, y1) = physical_to_logical(150, 300, 1.5);
        assert!((x1 - 100.0).abs() < 1e-9);
        assert!((y1 - 200.0).abs() < 1e-9);

        let (x2, y2) = physical_to_logical(125, 250, 1.25);
        assert!((x2 - 100.0).abs() < 1e-9);
        assert!((y2 - 200.0).abs() < 1e-9);

        let (nx, ny) = physical_to_logical(-150, 300, 1.5);
        assert!((nx - (-100.0)).abs() < 1e-9);
        assert!((ny - 200.0).abs() < 1e-9);

        assert_eq!(physical_to_logical(150, 300, 0.0), (150.0, 300.0));
        assert_eq!(physical_to_logical(150, 300, -1.5), (150.0, 300.0));
        assert_eq!(physical_to_logical(150, 300, f64::NAN), (150.0, 300.0));
    }

    #[test]
    fn hit_test_logical_handles_boundaries_multiple_boxes_and_invalid_inputs() {
        let boxes = vec![
            HitboxRect {
                id: "pet".to_string(),
                x: 100.0,
                y: 200.0,
                w: 80.0,
                h: 120.0,
            },
            HitboxRect {
                id: "empty".to_string(),
                x: 10.0,
                y: 10.0,
                w: 0.0,
                h: 40.0,
            },
            HitboxRect {
                id: "bubble".to_string(),
                x: 300.0,
                y: 50.0,
                w: 60.0,
                h: 30.0,
            },
        ];

        assert!(hit_test_logical(140.0, 260.0, &boxes));
        assert!(hit_test_logical(100.0, 200.0, &boxes));
        assert!(!hit_test_logical(180.0, 320.0, &boxes));
        assert!(hit_test_logical(330.0, 65.0, &boxes));

        assert!(!hit_test_logical(99.9, 260.0, &boxes));
        assert!(!hit_test_logical(180.1, 260.0, &boxes));
        assert!(!hit_test_logical(140.0, 199.9, &boxes));
        assert!(!hit_test_logical(140.0, 320.1, &boxes));
        assert!(!hit_test_logical(10.0, 20.0, &boxes));
        assert!(!hit_test_logical(f64::NAN, 260.0, &boxes));
        assert!(!hit_test_logical(140.0, 260.0, &[]));

        assert!(!has_drag_capture(&boxes));
        assert!(has_drag_capture(&[HitboxRect {
            id: "drag_capture".to_string(),
            x: 0.0,
            y: 0.0,
            w: 1280.0,
            h: 720.0,
        }]));
        assert!(!has_drag_capture(&[HitboxRect {
            id: "drag_capture".to_string(),
            x: 0.0,
            y: 0.0,
            w: 0.0,
            h: 720.0,
        }]));
    }

    #[test]
    fn debouncer_emits_only_on_flip_from_initial_state() {
        let mut debouncer = IgnoreCursorDebouncer::default();
        let inputs = [false, false, true, true, false];
        let actions: Vec<Option<bool>> = inputs
            .into_iter()
            .map(|inside| debouncer.next_action(inside))
            .collect();

        assert_eq!(actions, vec![None, None, Some(false), None, Some(true)]);

        let mut start_interactive = IgnoreCursorDebouncer::new(false);
        assert_eq!(start_interactive.next_action(true), None);
        assert_eq!(start_interactive.next_action(false), Some(true));
        assert_eq!(start_interactive.next_action(false), None);
        assert_eq!(start_interactive.next_action(true), Some(false));
    }

    #[test]
    fn fullscreen_rect_and_shell_class_filters_work() {
        let mon = RectBounds {
            left: 0,
            top: 0,
            right: 1920,
            bottom: 1080,
        };
        assert!(is_rect_fullscreen(mon, mon));
        assert!(is_rect_fullscreen(
            RectBounds {
                left: 1,
                top: -2,
                right: 1920,
                bottom: 1082,
            },
            mon
        ));
        assert!(!is_rect_fullscreen(
            RectBounds {
                left: 0,
                top: 0,
                right: 1920,
                bottom: 1032,
            },
            mon
        ));
        assert!(!is_rect_fullscreen(
            RectBounds {
                left: -8,
                top: -8,
                right: 1928,
                bottom: 1088,
            },
            mon
        ));

        assert!(is_ignored_shell_class("Progman"));
        assert!(is_ignored_shell_class("WorkerW"));
        assert!(is_ignored_shell_class("Shell_TrayWnd"));
        assert!(is_ignored_shell_class("Shell_SecondaryTrayWnd"));
        assert!(!is_ignored_shell_class("Chrome_WidgetWin_1"));
        assert!(!is_ignored_shell_class(""));
    }

    #[test]
    fn cursor_event_debouncer_emits_only_on_change_and_resets_cleanly() {
        let mut debouncer = CursorEventDebouncer::default();

        // 首次采样发射
        let first = debouncer.next_payload((120.0, 240.0, false)).unwrap();
        assert!((first.x - 120.0).abs() < 1e-9);
        assert!((first.y - 240.0).abs() < 1e-9);
        assert!(!first.is_over_pet);

        // 完全相同坐标与状态被抑制
        assert!(debouncer.next_payload((120.0, 240.0, false)).is_none());

        // 非有限坐标被忽略且不破坏缓存
        assert!(debouncer.next_payload((f64::NAN, 240.0, false)).is_none());
        assert!(debouncer.next_payload((120.0, f64::INFINITY, false)).is_none());
        assert!(debouncer.next_payload((120.0, 240.0, false)).is_none());

        // 仅 is_over_pet 变化时发射
        let over = debouncer.next_payload((120.0, 240.0, true)).unwrap();
        assert!(over.is_over_pet);

        // 仅坐标变化时发射
        let moved = debouncer.next_payload((121.0, 240.0, true)).unwrap();
        assert!((moved.x - 121.0).abs() < 1e-9);
        assert!(debouncer.next_payload((121.0, 240.0, true)).is_none());

        // 重置后相同坐标可再次发射
        debouncer.reset();
        assert!(debouncer.next_payload((121.0, 240.0, true)).is_some());
    }
}
