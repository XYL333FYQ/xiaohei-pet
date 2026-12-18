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
    music_position_seconds: Option<u32>,
    battery_percent: Option<u8>,
    charging: Option<bool>,
    idle_seconds: u32,
}

static SAMPLING: AtomicBool = AtomicBool::new(false);
static RUNNING: AtomicBool = AtomicBool::new(true);
static CONTEXT: RwLock<DesktopContext> = RwLock::new(DesktopContext {
    app_name: None,
    window_title: None,
    track: None,
    music_playing: false,
    music_position_seconds: None,
    battery_percent: None,
    charging: None,
    idle_seconds: 0,
});

#[tauri::command]
pub fn cmd_desktop_context(window: tauri::WebviewWindow) -> Result<DesktopContext, String> {
    if !matches!(window.label(), "main" | "chat") {
        return Err("当前窗口无权读取桌面上下文".into());
    }
    Ok(CONTEXT
        .read()
        .map(|value| value.clone())
        .unwrap_or_default())
}

/// 键鼠闲置秒数，只给小黑本地用（久坐提醒判断人是不是离开了电脑），不发给云端。
#[tauri::command]
pub fn cmd_input_idle(window: tauri::WebviewWindow) -> Result<u32, String> {
    if window.label() != "main" {
        return Err("当前窗口无权读取闲置时间".into());
    }
    Ok(input_idle())
}

pub fn set_sampling(enabled: bool) {
    SAMPLING.store(enabled, Ordering::Relaxed);
}

pub fn stop() {
    RUNNING.store(false, Ordering::Release);
}

pub fn is_sensitive_window(app_or_exe: &str, title: &str) -> bool {
    let app_lower = app_or_exe.to_ascii_lowercase();
    let title_lower = title.to_ascii_lowercase();
    const SENSITIVE_APPS: &[&str] = &[
        "1password",
        "bitwarden",
        "keepass",
        "keepassxc",
        "enpass",
        "lastpass",
        "dashlane",
        "authy",
        "roboform",
        "nordpass",
        "protonpass",
    ];
    if SENSITIVE_APPS.iter().any(|name| app_lower.contains(name)) {
        return true;
    }
    const SENSITIVE_TITLES: &[&str] = &[
        "inprivate",
        "incognito",
        "无痕",
        "隐私浏览",
        "私人浏览",
        "密码管理器",
        "凭据管理器",
        "credential manager",
        "1password",
        "bitwarden",
        "keepass",
        "网上银行",
        "网银",
        "internet banking",
        "online banking",
        // 英文版 Firefox 的私密窗口、中文版 Firefox 的私密浏览
        "private browsing",
        "私密浏览",
        "支付宝",
        "alipay",
        "微信支付",
        "paypal",
    ];
    SENSITIVE_TITLES
        .iter()
        .any(|kw| title_lower.contains(kw))
}

fn context_changed_significantly(prev: &DesktopContext, next: &DesktopContext) -> bool {
    prev.app_name != next.app_name
        || prev.window_title != next.window_title
        || prev.track != next.track
        || prev.music_playing != next.music_playing
        || prev.battery_percent != next.battery_percent
        || prev.charging != next.charging
        || (prev.idle_seconds >= 900) != (next.idle_seconds >= 900)
}

pub fn remember_active_window() {
    #[cfg(windows)]
    platform::remember_active_window();
}

pub fn start(app: tauri::AppHandle) {
    RUNNING.store(true, Ordering::Release);
    platform::start_media();
    let _ = std::thread::Builder::new()
        .name("xiaohei-desktop-context".into())
        .spawn(move || {
            let mut prev = DesktopContext::default();
            while RUNNING.load(Ordering::Acquire) && app.get_webview_window("main").is_some() {
                crate::presence::tick(&app);
                if !SAMPLING.load(Ordering::Relaxed) && !crate::presence::watching(&app) {
                    std::thread::sleep(Duration::from_secs(1));
                    continue;
                }
                let context = platform::sample();
                let significant = context_changed_significantly(&prev, &context);
                if let Ok(mut slot) = CONTEXT.write() {
                    *slot = context.clone();
                }
                if significant {
                    let _ = app.emit("evt_desktop_context", &context);
                    prev = context;
                }
                std::thread::sleep(Duration::from_secs(1));
            }
            RUNNING.store(false, Ordering::Release);
        });
}

#[tauri::command]
pub fn cmd_read_clipboard(window: tauri::WebviewWindow) -> Result<String, String> {
    if window.label() != "chat" {
        return Err("只能在聊天窗口读取剪贴板".into());
    }
    platform::clipboard_text()
}

#[cfg(windows)]
pub(crate) use platform::{
    capture_window, current_external, executable_path, external_window, window_title,
};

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

    static MEDIA: RwLock<(bool, Option<String>, Option<u32>)> = RwLock::new((false, None, None));
    static LAST_EXTERNAL: RwLock<Option<(isize, u32)>> = RwLock::new(None);

    pub(crate) fn external_window(hwnd: HWND) -> Option<u32> {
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

    pub(crate) fn current_external() -> Option<(HWND, u32)> {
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

    pub(crate) fn window_title(hwnd: HWND) -> Option<String> {
        let mut chars = [0u16; 257];
        let count = unsafe { GetWindowTextW(hwnd, &mut chars) };
        (count > 0).then(|| String::from_utf16_lossy(&chars[..count as usize]))
    }

    pub(crate) fn executable_path(pid: u32) -> Option<String> {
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
        Some(String::from_utf16_lossy(&chars[..length as usize]))
    }

    pub(crate) fn app_name(pid: u32) -> Option<String> {
        let path = executable_path(pid)?;
        Some(Path::new(&path).file_stem()?.to_string_lossy().into_owned())
    }

    pub(crate) fn idle_seconds() -> u32 {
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
        let (music_playing, track, music_position_seconds) =
            MEDIA.read().map(|state| state.clone()).unwrap_or_default();
        let app_name = foreground.and_then(|(_, pid)| app_name(pid));
        let raw_title = foreground.and_then(|(hwnd, _)| window_title(hwnd));
        let window_title = match (app_name.as_deref(), raw_title) {
            (app, Some(title)) if super::is_sensitive_window(app.unwrap_or_default(), &title) => {
                None
            }
            (_, title) => title,
        };
        DesktopContext {
            app_name,
            window_title,
            track,
            music_playing,
            music_position_seconds,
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
                    Ok(manager) => {
                        while super::RUNNING.load(Ordering::Acquire) {
                            if !SAMPLING.load(Ordering::Relaxed) {
                                std::thread::sleep(Duration::from_secs(1));
                                continue;
                            }
                            let (playing, title, position) = manager
                                .GetCurrentSession()
                                .ok()
                                .map_or((false, None, None), |session| {
                                    let playing = session
                                        .GetPlaybackInfo()
                                        .and_then(|info| info.PlaybackStatus())
                                        .is_ok_and(|status| status == PlaybackStatus::Playing);
                                    let title = if playing {
                                        session
                                            .TryGetMediaPropertiesAsync()
                                            .and_then(|request| request.get())
                                            .ok()
                                            .and_then(|props| {
                                                let title = props
                                                    .Title()
                                                    .ok()
                                                    .map(|t| t.to_string_lossy())
                                                    .unwrap_or_default();
                                                let title = title.trim();
                                                if title.is_empty() {
                                                    return None;
                                                }
                                                let artist = props
                                                    .Artist()
                                                    .ok()
                                                    .map(|a| a.to_string_lossy())
                                                    .unwrap_or_default();
                                                let artist = artist.trim();
                                                let combined = if artist.is_empty() {
                                                    title.to_owned()
                                                } else {
                                                    format!("{title} - {artist}")
                                                };
                                                Some(combined.chars().take(240).collect::<String>())
                                            })
                                    } else {
                                        None
                                    };
                                    let position = session
                                        .GetTimelineProperties()
                                        .and_then(|line| line.Position())
                                        .ok()
                                        .and_then(|time| {
                                            u32::try_from(time.Duration / 10_000_000).ok()
                                        });
                                    (playing, title, position)
                                });
                            if let Ok(mut item) = MEDIA.write() {
                                *item = (playing, title, position);
                            }
                            std::thread::sleep(Duration::from_secs(2));
                        }
                        unsafe { RoUninitialize() };
                    }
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

pub(crate) fn clipboard_text_internal() -> Result<String, String> {
    #[cfg(windows)]
    {
        platform::clipboard_text()
    }
    #[cfg(not(windows))]
    {
        Err("此功能仅支持 Windows".into())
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

pub(crate) use platform::idle_seconds as input_idle;

#[cfg(test)]
mod tests {
    use super::is_sensitive_window;

    #[test]
    fn redacts_password_managers_private_browsers_and_banking_windows() {
        assert!(is_sensitive_window("1Password.exe", "Vault"));
        assert!(is_sensitive_window("Bitwarden", "Unlocked"));
        assert!(is_sensitive_window("KeePassXC.exe", "Passwords.kdbx"));
        assert!(is_sensitive_window("msedge.exe", "新建 InPrivate 标签页 - Microsoft Edge"));
        assert!(is_sensitive_window("chrome.exe", "无痕浏览窗口"));
        assert!(is_sensitive_window("explorer.exe", "Windows 凭据管理器"));
        assert!(is_sensitive_window("chrome.exe", "某银行个人网上银行登录"));
        assert!(is_sensitive_window("firefox.exe", "Mozilla Firefox Private Browsing"));
        assert!(is_sensitive_window("firefox.exe", "新标签页 — Mozilla Firefox 私密浏览"));
        assert!(is_sensitive_window("chrome.exe", "支付宝 - 网上支付 安全快速！"));
        assert!(is_sensitive_window("msedge.exe", "Log in to your PayPal account"));
    }

    #[test]
    fn allows_ordinary_workspace_and_coding_windows() {
        assert!(!is_sensitive_window("Code.exe", "petDirector.ts - xiaohei-pet - Visual Studio Code"));
        assert!(!is_sensitive_window("explorer.exe", "工作区文件管理器"));
    }
}
