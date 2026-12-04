use serde::{Deserialize, Serialize};
use std::sync::Mutex;
use std::time::{Duration, Instant};
use tauri::{AppHandle, Emitter, Manager, WebviewWindow};
use windows::Win32::Foundation::{BOOL, HANDLE, HWND, LPARAM};
use windows::Win32::System::StationsAndDesktops::{
    CloseDesktop, GetUserObjectInformationW, OpenInputDesktop, DESKTOP_CONTROL_FLAGS,
    DESKTOP_READOBJECTS, UOI_NAME,
};
use windows::Win32::UI::WindowsAndMessaging::EnumWindows;

#[derive(Default, Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Focus {
    #[default]
    Auto,
    Quiet,
    Normal,
}
#[derive(Default, Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Scope {
    #[default]
    Window,
    App,
    Foreground,
}
#[derive(Default, Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Watch {
    #[default]
    Off,
    Active,
    Paused,
}
#[derive(Default, Clone, PartialEq, Eq, Serialize)]
pub struct Status {
    focus: Focus,
    quiet: bool,
    watch: Watch,
    scope: Scope,
    comment: String,
    target: String,
    reason: String,
    epoch: u64,
}
#[derive(Clone, Serialize)]
pub struct Target {
    id: String,
    title: String,
    app: String,
    #[serde(skip)]
    executable: String,
    #[serde(skip)]
    raw: isize,
    #[serde(skip)]
    pid: u32,
}
impl Target {
    fn new(hwnd: HWND, pid: u32) -> Option<Self> {
        let executable = crate::sensors::executable_path(pid)?;
        let title = crate::sensors::window_title(hwnd)?;
        if crate::sensors::is_sensitive_window(&executable, &title) {
            return None;
        }
        Some(Self {
            id: format!("{:x}-{}", hwnd.0 as usize, pid),
            raw: hwnd.0 as isize,
            pid,
            title,
            app: std::path::Path::new(&executable)
                .file_stem()?
                .to_string_lossy()
                .into_owned(),
            executable,
        })
    }
    fn live(&self) -> bool {
        crate::sensors::external_window(HWND(self.raw as *mut _)) == Some(self.pid)
    }
}

#[derive(Default)]
pub struct Presence(Mutex<Session>);
#[derive(Default)]
struct Session {
    status: Status,
    target: Option<Target>,
    foreground: Option<(isize, Instant)>,
    locked: bool,
    boss: bool,
    last_frame: Option<Vec<u8>>,
    last_upload: Option<Instant>,
}

fn lock(app: &AppHandle) -> std::sync::MutexGuard<'_, Session> {
    app.state::<Presence>()
        .inner()
        .0
        .lock()
        .unwrap_or_else(|e| e.into_inner())
}
fn publish(app: &AppHandle, status: &Status) {
    if let Some(tray) = app.try_state::<crate::tray::TrayState>() {
        tray.presence(status.quiet, status.watch, status.focus);
    }
    let _ = app.emit("evt_presence_changed", status);
    let _ = app.emit_to("main", "evt_focus_changed", status.quiet);
}
impl Session {
    fn invalidate(&mut self) {
        self.status.epoch += 1;
        self.last_frame = None;
    }
    fn pause(&mut self, reason: &str) {
        if self.status.watch == Watch::Active {
            self.invalidate();
            self.status.watch = Watch::Paused;
            self.status.reason = reason.into();
        }
    }
    fn focus(&mut self, raw: Option<isize>, idle: u32, now: Instant) {
        let changed = self.foreground.map(|(id, _)| id) != raw;
        if changed {
            self.foreground = raw.map(|id| (id, now));
        }
        let auto = if self.status.watch == Watch::Active || changed || idle >= 40 || raw.is_none()
        {
            false
        } else if self.status.quiet {
            true
        } else {
            self.foreground
                .is_some_and(|(_, since)| now.duration_since(since) >= Duration::from_secs(45))
                && idle <= 12
        };
        self.status.quiet = match self.status.focus {
            Focus::Auto => auto,
            Focus::Quiet => true,
            Focus::Normal => false,
        };
        if self.status.quiet {
            self.pause("专注中");
        }
    }
    fn stop(&mut self) {
        self.invalidate();
        self.target = None;
        self.status.comment.clear();
        self.status.watch = Watch::Off;
        self.status.target.clear();
        self.status.reason.clear();
    }
    fn choose(&mut self, target: Target) {
        if self.target.as_ref().is_none_or(|t| t.id != target.id) {
            self.invalidate();
        }
        self.status.target = target.title.clone();
        self.target = Some(target);
    }
}

fn unlocked() -> bool {
    unsafe {
        let Ok(desk) = OpenInputDesktop(DESKTOP_CONTROL_FLAGS(0), false, DESKTOP_READOBJECTS)
        else {
            return false;
        };
        let mut name = [0u16; 64];
        let mut bytes = 0;
        let read = GetUserObjectInformationW(
            HANDLE(desk.0),
            UOI_NAME,
            Some(name.as_mut_ptr().cast()),
            128,
            Some(&mut bytes),
        )
        .is_ok();
        let _ = CloseDesktop(desk);
        read && String::from_utf16_lossy(&name[..name.iter().position(|x| *x == 0).unwrap_or(64)])
            .eq_ignore_ascii_case("default")
    }
}
pub fn collect_watch_targets() -> Vec<Target> {
    unsafe extern "system" fn collect(hwnd: HWND, param: LPARAM) -> BOOL {
        if let Some(t) =
            crate::sensors::external_window(hwnd).and_then(|pid| Target::new(hwnd, pid))
        {
            unsafe { &mut *(param.0 as *mut Vec<Target>) }.push(t);
        }
        BOOL(1)
    }
    let mut targets = Vec::new();
    let _ = unsafe {
        EnumWindows(
            Some(collect),
            LPARAM((&mut targets as *mut Vec<Target>) as isize),
        )
    };
    targets
}

#[tauri::command]
pub fn cmd_watch_targets(window: WebviewWindow) -> Result<Vec<Target>, String> {
    if window.label() != "chat" {
        return Err("只能在聊天设置中读取陪看窗口列表".into());
    }
    Ok(collect_watch_targets())
}
fn lock_or_boss(s: &Session) -> bool {
    s.locked || s.boss || s.status.quiet
}
pub fn set_boss(app: &AppHandle, hidden: bool) {
    let mut s = lock(app);
    s.boss = hidden;
    if hidden {
        s.pause("小黑已隐藏");
    }
    let status = s.status.clone();
    drop(s);
    publish(app, &status);
}
pub fn watch_started(app: &AppHandle) -> bool {
    lock(app).status.watch != Watch::Off
}
pub fn watching(app: &AppHandle) -> bool {
    lock(app).status.watch == Watch::Active
}
pub fn watch_current(app: &AppHandle, epoch: u64) -> bool {
    if !unlocked() {
        return false;
    }
    let s = lock(app);
    s.status.watch == Watch::Active
        && s.status.epoch == epoch
        && !lock_or_boss(&s)
        && s.target.as_ref().is_some_and(|t| {
            t.live()
                && (s.status.scope != Scope::Foreground
                    || crate::sensors::current_external()
                        .is_some_and(|(h, _)| h.0 as isize == t.raw))
        })
}
pub fn tick(app: &AppHandle) {
    let external = crate::sensors::current_external();
    let raw = external.map(|(hwnd, _)| hwnd.0 as isize);
    let locked = !unlocked();
    let idle = crate::sensors::input_idle();
    let mut s = lock(app);
    let before = s.status.clone();
    s.locked = locked;
    if locked {
        s.pause("屏幕已锁定");
    }
    s.focus(raw, idle, Instant::now());
    if s.status.watch == Watch::Active {
        let current = s.target.clone();
        match s.status.scope {
            Scope::Window if current.as_ref().is_some_and(|t| !t.live()) => s.stop(),
            Scope::Foreground | Scope::App => {
                let candidate = external.and_then(|(h, p)| Target::new(h, p));
                let by_app = s.status.scope == Scope::App;
                let chosen = candidate.filter(|t| {
                    !by_app
                        || current
                            .as_ref()
                            .is_some_and(|old| old.executable.eq_ignore_ascii_case(&t.executable))
                });
                if let Some(target) = chosen {
                    s.choose(target);
                } else if by_app && current.as_ref().is_some_and(|t| !t.live()) {
                    let next = collect_watch_targets().into_iter().find(|t| {
                        current
                            .as_ref()
                            .is_some_and(|old| old.executable.eq_ignore_ascii_case(&t.executable))
                    });
                    if let Some(t) = next {
                        s.choose(t)
                    } else {
                        s.pause("所选应用没有可用窗口");
                    }
                } else if !by_app && s.target.is_some() {
                    s.invalidate();
                    s.target = None;
                    s.status.target.clear();
                }
            }
            _ => {}
        }
    }
    let status = s.status.clone();
    drop(s);
    if status != before {
        publish(app, &status)
    }
}
#[tauri::command]
pub fn cmd_presence_status(window: WebviewWindow, app: AppHandle) -> Result<Status, String> {
    if !matches!(window.label(), "main" | "chat") {
        return Err("当前窗口无权读取陪伴状态".into());
    }
    Ok(lock(&app).status.clone())
}
pub fn toggle_focus(app: &AppHandle) -> Result<(), String> {
    let mode = if lock(app).status.quiet {
        Focus::Normal
    } else {
        Focus::Quiet
    };
    set_focus_mode(app, mode).map(|_| ())
}
fn set_focus_mode(app: &AppHandle, mode: Focus) -> Result<Status, String> {
    let mut s = lock(app);
    s.status.focus = mode;
    s.status.quiet = false;
    let raw = crate::sensors::current_external().map(|(h, _)| h.0 as isize);
    s.focus(raw, crate::sensors::input_idle(), Instant::now());
    let status = s.status.clone();
    drop(s);
    publish(app, &status);
    Ok(status)
}
#[tauri::command]
pub fn cmd_set_focus(
    window: WebviewWindow,
    app: AppHandle,
    mode: Focus,
) -> Result<Status, String> {
    if !matches!(window.label(), "main" | "chat") {
        return Err("当前窗口无权更改专注模式".into());
    }
    set_focus_mode(&app, mode)
}
pub fn toggle_watch(app: &AppHandle) -> Result<(), String> {
    let action = match lock(app).status.watch {
        Watch::Active => "pause",
        Watch::Paused => "resume",
        Watch::Off => return Ok(()),
    };
    control(app, action, None, None).map(|_| ())
}
fn control(
    app: &AppHandle,
    action: &str,
    scope: Option<Scope>,
    target_id: Option<String>,
) -> Result<Status, String> {
    let mut s = lock(app);
    match action {
        "start" | "resume" => {
            if s.boss || s.status.quiet || !unlocked() {
                return Err("请先恢复桌面并退出专注模式".into());
            }
            if action == "resume" && s.status.watch != Watch::Paused {
                return Err("陪看未暂停".into());
            }
            if action == "start" {
                let scope = scope.unwrap_or_default();
                let target = match target_id.filter(|id| !id.is_empty()) {
                    Some(id) => collect_watch_targets().into_iter().find(|t| t.id == id),
                    None => crate::sensors::capture_window().and_then(|h| {
                        crate::sensors::external_window(h).and_then(|p| Target::new(h, p))
                    }),
                }
                .ok_or("请选择可见的目标窗口")?;
                s.status.comment.clear();
                s.status.scope = scope;
                s.choose(target);
            } else if s.status.scope == Scope::Window
                && !s.target.as_ref().is_some_and(Target::live)
            {
                return Err("原窗口已经关闭".into());
            }
            s.invalidate();
            s.status.watch = Watch::Active;
            s.status.reason.clear();
        }
        "pause" => s.pause("手动暂停"),
        "stop" => s.stop(),
        _ => return Err("未知的陪看操作".into()),
    }
    let status = s.status.clone();
    drop(s);
    publish(app, &status);
    Ok(status)
}
#[tauri::command]
pub fn cmd_watch_control(
    window: WebviewWindow,
    app: AppHandle,
    action: String,
    scope: Option<Scope>,
    target_id: Option<String>,
) -> Result<Status, String> {
    if !matches!(window.label(), "main" | "chat") {
        return Err("当前窗口无权控制陪看状态".into());
    }
    control(&app, &action, scope, target_id)
}

#[tauri::command]
pub fn cmd_watch_comment(window: WebviewWindow, app: AppHandle, epoch: u64, comment: String) {
    if window.label() != "main" || !watch_current(&app, epoch) {
        return;
    }
    let mut s = lock(&app);
    if s.status.watch != Watch::Active || s.status.epoch != epoch {
        return;
    }
    s.status.comment = comment.chars().take(320).collect();
    let status = s.status.clone();
    drop(s);
    let _ = app.emit_to("chat", "evt_presence_changed", status);
}
fn changed(last: Option<&[u8]>, next: &[u8]) -> bool {
    if next.is_empty() || next.iter().all(|v| *v < 10) {
        return false;
    }
    last.is_none_or(|last| {
        last.len() != next.len()
            || next
                .iter()
                .zip(last)
                .filter(|(a, b)| a.abs_diff(**b) >= 16)
                .count()
                * 12
                >= next.len()
    })
}
#[tauri::command]
pub async fn cmd_watch_frame(
    window: WebviewWindow,
    app: AppHandle,
    epoch: u64,
) -> Result<Option<crate::capture::Screenshot>, String> {
    if window.label() != "main" || !watch_current(&app, epoch) {
        return Ok(None);
    }
    let (raw, pid) = {
        let s = lock(&app);
        if s.last_upload
            .is_some_and(|x| x.elapsed() < Duration::from_secs(120))
        {
            return Ok(None);
        }
        let t = s.target.as_ref().ok_or("陪看窗口已关闭")?;
        if crate::sensors::is_sensitive_window(&t.executable, &t.title) {
            return Ok(None);
        }
        (t.raw, t.pid)
    };
    let frame = crate::capture::capture_watch(raw, pid).await?;
    if !watch_current(&app, epoch) {
        return Ok(None);
    }
    let mut s = lock(&app);
    if s.status.epoch != epoch
        || s.last_upload
            .is_some_and(|x| x.elapsed() < Duration::from_secs(120))
        || !changed(s.last_frame.as_deref(), &frame.thumbnail)
    {
        return Ok(None);
    }
    s.last_frame = Some(frame.thumbnail.clone());
    s.last_upload = Some(Instant::now());
    Ok(Some(frame))
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn activity_enters_quiet_when_not_watching_and_never_kills_active_watch() {
        let mut s = Session::default();
        let now = Instant::now();
        // 未开启陪看时，45s 自动进入专注；闲置 >= 40s 自动退出
        s.focus(Some(3), 2, now);
        s.focus(Some(3), 3, now + Duration::from_secs(45));
        assert!(s.status.quiet);
        s.focus(Some(3), 40, now + Duration::from_secs(90));
        assert!(!s.status.quiet);

        // 陪看活跃时，Focus::Auto 不会误杀陪看
        s.status.watch = Watch::Active;
        s.focus(Some(3), 2, now + Duration::from_secs(100));
        s.focus(Some(3), 3, now + Duration::from_secs(160));
        assert!(!s.status.quiet);
        assert_eq!(s.status.watch, Watch::Active);

        // 显式手动 Focus::Quiet 才会暂停陪看
        s.status.focus = Focus::Quiet;
        s.focus(Some(3), 3, now + Duration::from_secs(165));
        assert!(s.status.quiet);
        assert_eq!(s.status.watch, Watch::Paused);
    }
    #[test]
    fn filters_black_and_static_frames() {
        assert!(!changed(None, &[1; 240]));
        assert!(changed(None, &[70; 240]));
        assert!(!changed(Some(&[70; 240]), &[72; 240]));
        assert!(changed(Some(&[70; 240]), &[120; 240]));
    }
}
