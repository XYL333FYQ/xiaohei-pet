use serde::Serialize;
use std::{
    sync::{
        atomic::{AtomicBool, Ordering},
        RwLock,
    },
    time::Duration,
};
use tauri::{Emitter, Manager};

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize)]
pub struct DesktopContext {
    app_name: Option<String>,
    window_title: Option<String>,
    track: Option<String>,
    music_playing: bool,
    battery_percent: Option<u8>,
    charging: Option<bool>,
    idle_seconds: u32,
}

static SAMPLING: AtomicBool = AtomicBool::new(false);
static CONTEXT: RwLock<DesktopContext> = RwLock::new(DesktopContext {
    app_name: None,
    window_title: None,
    track: None,
    music_playing: false,
    battery_percent: None,
    charging: None,
    idle_seconds: 0,
});

#[tauri::command]
pub fn cmd_desktop_context() -> DesktopContext {
    CONTEXT
        .read()
        .map(|value| value.clone())
        .unwrap_or_default()
}

pub fn set_sampling(enabled: bool) {
    SAMPLING.store(enabled, Ordering::Relaxed);
}

pub fn remember_active_window() {
    #[cfg(windows)]
    platform::remember_active_window();
}

pub fn start(app: tauri::AppHandle) {
    platform::start_media();
    let _ = std::thread::Builder::new()
        .name("xiaohei-desktop-context".into())
        .spawn(move || {
            let mut prev = DesktopContext::default();
            while app.get_webview_window("main").is_some() {
                if !SAMPLING.load(Ordering::Relaxed) {
                    std::thread::sleep(Duration::from_secs(1));
                    continue;
                }
                let context = platform::sample();
                if context != prev {
                    if let Ok(mut slot) = CONTEXT.write() {
                        *slot = context.clone();
                    }
                    let _ = app.emit("evt_desktop_context", &context);
                    prev = context;
                }
                std::thread::sleep(Duration::from_secs(1));
            }
        });
}

#[tauri::command]
pub fn cmd_read_clipboard() -> Result<String, String> {
    platform::clipboard_text()
}

#[cfg(windows)]
pub(crate) use platform::capture_window;

#[cfg(windows)]
mod platform {
    use super::{DesktopContext, Duration, Ordering, SAMPLING};
    use std::{path::Path, sync::RwLock};
    use windows::{
        core::PWSTR,
        Media::Control::{
            GlobalSystemMediaTransportControlsSessionManager as MediaManager,
            GlobalSystemMediaTransportControlsSessionPlaybackStatus as PlaybackStatus,
        },
        Win32::{
            Foundation::{CloseHandle, HGLOBAL, HWND},
            System::{
                DataExchange::{CloseClipboard, GetClipboardData, OpenClipboard},
                Memory::{GlobalLock, GlobalSize, GlobalUnlock},
                Power::{GetSystemPowerStatus, SYSTEM_POWER_STATUS},
                SystemInformation::GetTickCount64,
                Threading::{
                    OpenProcess, QueryFullProcessImageNameW, PROCESS_NAME_WIN32,
                    PROCESS_QUERY_LIMITED_INFORMATION,
                },
                WinRT::{RoInitialize, RoUninitialize, RO_INIT_MULTITHREADED},
            },
            UI::{
                Input::KeyboardAndMouse::{GetLastInputInfo, LASTINPUTINFO},
                WindowsAndMessaging::{
                    GetClassNameW, GetForegroundWindow, GetWindowTextW, GetWindowThreadProcessId,
                    IsIconic, IsWindow, IsWindowVisible,
                },
            },
        },
    };

    static MEDIA: RwLock<(bool, Option<String>)> = RwLock::new((false, None));
    static LAST_EXTERNAL: RwLock<Option<(isize, u32)>> = RwLock::new(None);

    fn external_window(hwnd: HWND) -> Option<u32> {
        if hwnd.is_invalid()
            || !unsafe { IsWindow(hwnd) }.as_bool()
            || !unsafe { IsWindowVisible(hwnd) }.as_bool()
            || unsafe { IsIconic(hwnd) }.as_bool()
        {
            return None;
        }
        let mut pid = 0;
        unsafe { GetWindowThreadProcessId(hwnd, Some(&mut pid)) };
        if pid == 0 || pid == std::process::id() {
            return None;
        }
        let mut class = [0u16; 80];
        let count = unsafe { GetClassNameW(hwnd, &mut class) };
        let name = String::from_utf16_lossy(&class[..count.max(0) as usize]);
        if matches!(
            name.as_str(),
            "Progman" | "WorkerW" | "Shell_TrayWnd" | "Shell_SecondaryTrayWnd"
        ) {
            return None;
        }
        Some(pid)
    }

    fn current_external() -> Option<(HWND, u32)> {
        let hwnd = unsafe { GetForegroundWindow() };
        if let Some(pid) = external_window(hwnd) {
            if let Ok(mut last) = LAST_EXTERNAL.write() {
                *last = Some((hwnd.0 as isize, pid));
            }
            Some((hwnd, pid))
        } else {
            None
        }
    }

    pub fn remember_active_window() {
        let _ = current_external();
    }

    pub fn capture_window() -> Option<HWND> {
        if let Some((hwnd, _)) = current_external() {
            return Some(hwnd);
        }
        let (raw, pid) = LAST_EXTERNAL.read().ok()?.as_ref().copied()?;
        let hwnd = HWND(raw as *mut _);
        (external_window(hwnd) == Some(pid)).then_some(hwnd)
    }

    fn window_title(hwnd: HWND) -> Option<String> {
        let mut chars = [0u16; 257];
        let count = unsafe { GetWindowTextW(hwnd, &mut chars) };
        (count > 0).then(|| String::from_utf16_lossy(&chars[..count as usize]))
    }

    fn app_name(pid: u32) -> Option<String> {
        let handle = unsafe { OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid).ok()? };
        let mut chars = [0u16; 1024];
        let mut length = chars.len() as u32;
        let result = unsafe {
            let result = QueryFullProcessImageNameW(
                handle,
                PROCESS_NAME_WIN32,
                PWSTR(chars.as_mut_ptr()),
                &mut length,
            );
            let _ = CloseHandle(handle);
            result
        };
        result.ok()?;
        let path = String::from_utf16_lossy(&chars[..length as usize]);
        Some(Path::new(&path).file_stem()?.to_string_lossy().into_owned())
    }

    fn idle_seconds() -> u32 {
        let mut last = LASTINPUTINFO {
            cbSize: std::mem::size_of::<LASTINPUTINFO>() as u32,
            ..Default::default()
        };
        if !unsafe { GetLastInputInfo(&mut last) }.as_bool() {
            return 0;
        }
        // LASTINPUTINFO uses the low 32 bits of uptime, including after wraparound.
        (unsafe { GetTickCount64() } as u32).wrapping_sub(last.dwTime) / 1000
    }

    pub fn sample() -> DesktopContext {
        let foreground = current_external();
        let mut power = SYSTEM_POWER_STATUS::default();
        let has_battery = unsafe { GetSystemPowerStatus(&mut power) }.is_ok()
            && power.BatteryFlag != 255
            && power.BatteryFlag & 128 == 0;
        let (music_playing, track) = MEDIA.read().map(|state| state.clone()).unwrap_or_default();
        DesktopContext {
            app_name: foreground.and_then(|(_, pid)| app_name(pid)),
            window_title: foreground.and_then(|(hwnd, _)| window_title(hwnd)),
            track,
            music_playing,
            battery_percent: (has_battery && power.BatteryLifePercent <= 100)
                .then_some(power.BatteryLifePercent),
            charging: has_battery.then_some(power.BatteryFlag & 8 != 0),
            idle_seconds: idle_seconds(),
        }
    }

    pub fn start_media() {
        let _ = std::thread::Builder::new()
            .name("xiaohei-media-context".into())
            .spawn(|| {
                if unsafe { RoInitialize(RO_INIT_MULTITHREADED) }.is_err() {
                    return;
                }
                let manager = MediaManager::RequestAsync().and_then(|request| request.get());
                match manager {
                    Ok(manager) => loop {
                        if !SAMPLING.load(Ordering::Relaxed) {
                            std::thread::sleep(Duration::from_secs(1));
                            continue;
                        }
                        let (playing, title) =
                            manager
                                .GetCurrentSession()
                                .ok()
                                .map_or((false, None), |session| {
                                    let playing = session
                                        .GetPlaybackInfo()
                                        .and_then(|info| info.PlaybackStatus())
                                        .is_ok_and(|status| status == PlaybackStatus::Playing);
                                    let title = if playing {
                                        session
                                            .TryGetMediaPropertiesAsync()
                                            .and_then(|request| request.get())
                                            .and_then(|props| props.Title())
                                            .ok()
                                            .map(|title| {
                                                title
                                                    .to_string_lossy()
                                                    .chars()
                                                    .take(240)
                                                    .collect::<String>()
                                            })
                                            .filter(|text| !text.is_empty())
                                    } else {
                                        None
                                    };
                                    (playing, title)
                                });
                        if let Ok(mut item) = MEDIA.write() {
                            *item = (playing, title);
                        }
                        std::thread::sleep(Duration::from_secs(2));
                    },
                    Err(_) => unsafe { RoUninitialize() },
                }
            });
    }

    pub fn clipboard_text() -> Result<String, String> {
        struct Clipboard;
        impl Drop for Clipboard {
            fn drop(&mut self) {
                let _ = unsafe { CloseClipboard() };
            }
        }

        const CF_UNICODETEXT: u32 = 13;
        const MAX_CLIPBOARD_BYTES: usize = 16_000;
        unsafe { OpenClipboard(None) }.map_err(|_| "剪贴板忙，请重试".to_string())?;
        let _clipboard = Clipboard;
        let handle = match unsafe { GetClipboardData(CF_UNICODETEXT) } {
            Ok(handle) => HGLOBAL(handle.0),
            Err(_) => return Ok(String::new()),
        };
        let length = (unsafe { GlobalSize(handle) } / 2).min(MAX_CLIPBOARD_BYTES);
        let ptr = unsafe { GlobalLock(handle) }.cast::<u16>();
        if ptr.is_null() {
            return Err("无法读取剪贴板".into());
        }
        let text = unsafe {
            let data = std::slice::from_raw_parts(ptr, length);
            let end = data.iter().position(|&value| value == 0).unwrap_or(length);
            let text = String::from_utf16_lossy(&data[..end]);
            let _ = GlobalUnlock(handle);
            text
        };
        let mut end = text.len().min(MAX_CLIPBOARD_BYTES);
        while !text.is_char_boundary(end) {
            end -= 1;
        }
        Ok(text[..end].to_owned())
    }
}

#[cfg(not(windows))]
mod platform {
    use super::DesktopContext;

    pub fn start_media() {}
    pub fn sample() -> DesktopContext {
        DesktopContext::default()
    }
    pub fn clipboard_text() -> Result<String, String> {
        Err("此功能仅支持 Windows".into())
    }
}
