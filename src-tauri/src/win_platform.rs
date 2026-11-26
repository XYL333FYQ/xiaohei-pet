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
    pub battery_pct: u32,
    pub is_charging: bool,
    pub typing_cpm: u32,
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
            && lx <= b.x + b.w
            && ly >= b.y
            && ly <= b.y + b.h
    })
}

/// Debounces cursor click-through state transitions so `set_ignore_cursor_events`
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
    boxes: Vec<HitboxRect>,
    state: tauri::State<'_, HitboxState>,
) -> Result<(), String> {
    let mut guard = state.0.lock().unwrap_or_else(|e| e.into_inner());
    *guard = boxes;
    Ok(())
}

#[tauri::command(rename_all = "snake_case")]
pub fn cmd_adjust_system_volume(delta_steps: i32) -> Result<(), String> {
    if delta_steps == 0 {
        return Ok(());
    }
    adjust_system_volume_impl(delta_steps.clamp(-50, 50))
}

pub fn toggle_boss_key(app: &tauri::AppHandle) {
    let Some(window) = app.get_webview_window("main") else {
        return;
    };

    let currently_visible = window.is_visible().unwrap_or(true);
    let next_hidden = currently_visible;

    if next_hidden {
        let _ = window.hide();
    } else {
        let _ = window.show();
        let _ = window.set_focus();
    }

    if let Some(tray_state) = app.try_state::<crate::tray::TrayState>() {
        tray_state.set_boss_hidden(next_hidden);
    }

    let _ = app.emit("evt_boss_toggle", BossTogglePayload { hidden: next_hidden });
}

pub fn show_main_window(app: &tauri::AppHandle) {
    let Some(window) = app.get_webview_window("main") else {
        return;
    };

    let was_hidden = !window.is_visible().unwrap_or(true);
    if was_hidden {
        let _ = window.show();
    }
    let _ = window.set_focus();

    if was_hidden {
        if let Some(tray_state) = app.try_state::<crate::tray::TrayState>() {
            tray_state.set_boss_hidden(false);
        }
        let _ = app.emit("evt_boss_toggle", BossTogglePayload { hidden: false });
    }
}

pub fn start_platform_loop(app: tauri::AppHandle, hitbox_state: HitboxState) {
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.set_ignore_cursor_events(true);
    }

    let spawn_res = std::thread::Builder::new()
        .name("xiaohei-win-platform".to_string())
        .spawn(move || {
            let tick_interval = Duration::from_millis(33);
            let mut debouncer = IgnoreCursorDebouncer::default();
            let mut last_fullscreen: Option<bool> = None;
            let mut ticks_since_state_emit: u32 = 0;

            loop {
                let tick_start = Instant::now();
                let Some(window) = app.get_webview_window("main") else {
                    break;
                };

                let visible = window.is_visible().unwrap_or(true);
                let (lx, ly, is_over_pet) = sample_cursor_over_pet(&window, &hitbox_state);
                let effective_inside = visible && is_over_pet;

                if let Some(ignore) = debouncer.next_action(effective_inside) {
                    let _ = window.set_ignore_cursor_events(ignore);
                }

                if visible {
                    let _ = app.emit(
                        "evt_cursor_global",
                        CursorGlobalPayload {
                            x: lx,
                            y: ly,
                            is_over_pet,
                        },
                    );
                }

                let self_hwnd_raw = window_hwnd_raw(&window);
                let is_fullscreen = detect_foreground_fullscreen(self_hwnd_raw);
                ticks_since_state_emit = ticks_since_state_emit.saturating_add(1);

                let changed = last_fullscreen != Some(is_fullscreen);
                if changed || (visible && ticks_since_state_emit >= 30) {
                    last_fullscreen = Some(is_fullscreen);
                    ticks_since_state_emit = 0;
                    let _ = app.emit(
                        "evt_system_state",
                        SystemStatePayload {
                            is_fullscreen,
                            battery_pct: 100,
                            is_charging: true,
                            typing_cpm: 0,
                        },
                    );
                }

                let elapsed = tick_start.elapsed();
                if elapsed < tick_interval {
                    std::thread::sleep(tick_interval - elapsed);
                }
            }
        });

    if let Err(err) = spawn_res {
        eprintln!("[win_platform] failed to spawn platform loop thread: {err}");
    }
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
fn adjust_system_volume_impl(delta_steps: i32) -> Result<(), String> {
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
    }

    Ok(())
}

#[cfg(not(windows))]
fn adjust_system_volume_impl(_delta_steps: i32) -> Result<(), String> {
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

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
        assert!(hit_test_logical(180.0, 320.0, &boxes));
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
}
