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
    /// 窗口没关（最小化、暂时隐藏都算没关）。
    fn alive(&self) -> bool {
        crate::sensors::window_alive(HWND(self.raw as *mut _), self.pid)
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
    /// 目标窗口此刻显示的是隐私页面（比如同一个浏览器切到了网银标签页）。
    private: bool,
}

/// 陪看截图前后都按窗口“此刻”的标题再查一次隐私。标题读不到也当作不能截，宁可少看一次。
fn frame_allowed(executable: &str, live_title: Option<&str>) -> bool {
    live_title.is_some_and(|title| !crate::sensors::is_sensitive_window(executable, title))
}
const PRIVATE_REASON: &str = "隐私页面，暂时不看";
const HIDDEN_REASON: &str = "窗口最小化了，恢复后接着看";
const LOCKED_REASON: &str = "屏幕已锁定";
const PET_HIDDEN_REASON: &str = "小黑已隐藏";
const FOCUS_REASON: &str = "专注中";
const FOCUS_OVER_REASON: &str = "专注结束了，点「继续」接着看";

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
            self.pause(FOCUS_REASON);
        } else if self.status.watch == Watch::Paused && self.status.reason == FOCUS_REASON {
            // 手动专注期间暂停的陪看：专注结束后不再显示「专注中」，等用户自己点继续。
            self.status.reason = FOCUS_OVER_REASON.into();
        }
    }
    /// 用户亲手开始/继续陪看前的检查。自动专注只是小黑自己安静下来，不能挡住用户开的陪看；
    /// 只有手动选了「一直专注」或小黑被藏起来时才拦。
    fn watch_blocker(&self) -> Option<&'static str> {
        if self.boss {
            Some("小黑现在藏起来了，请先让小黑回到桌面再陪看")
        } else if self.status.focus == Focus::Quiet {
            Some("现在是「一直专注」，请先把专注模式改成「自动」或「不专注」再陪看")
        } else {
            None
        }
    }
    fn activate(&mut self) {
        self.invalidate();
        self.status.watch = Watch::Active;
        self.status.reason.clear();
        // 自动专注遇到陪看要让路（focus() 里陪看时 auto 恒为 false），这里立刻退出，不用等下一秒。
        if self.status.focus == Focus::Auto {
            self.status.quiet = false;
        }
    }
    /// 「锁定窗口」：窗口真关了才结束陪看；只是最小化或暂时隐藏就先不截（watch_current 会拦），
    /// 恢复后接着看。以前一最小化就把整个陪看停掉了。
    fn track_window(&mut self, alive: bool, visible: bool) {
        if self.status.watch == Watch::Off || self.target.is_none() {
            return;
        }
        if !alive {
            self.stop();
            return;
        }
        if !visible {
            if self.status.watch == Watch::Active && self.status.reason.is_empty() {
                self.status.reason = HIDDEN_REASON.into();
            }
        } else if self.status.reason == HIDDEN_REASON {
            self.status.reason.clear();
        }
    }
    /// 锁屏、藏起小黑这种系统原因暂停的陪看，原因消失后自动接着看（用户没让它停）。
    /// 用户手动暂停的不会被这里动到。
    fn resume_after(&mut self, reason: &str) {
        if self.status.watch == Watch::Paused
            && self.status.reason == reason
            && !self.locked
            && self.watch_blocker().is_none()
        {
            self.activate();
        }
    }
    /// 「跟随前台」时前台不能看。前台是别的程序（隐私窗口、读不到标题）就放下旧目标；
    /// 只是切到了小黑自己的窗口或桌面（比如打开聊天点「在对话中继续聊」），旧目标留着，
    /// 反正前台不是它就不会截图（watch_current 会拦）。
    fn foreground_unwatchable(&mut self, other_app_in_front: bool) {
        if other_app_in_front && self.target.is_some() {
            self.invalidate();
            self.target = None;
            self.status.target.clear();
        }
    }
    fn stop(&mut self) {
        self.invalidate();
        self.private = false;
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
        self.set_private(false);
    }
    fn set_private(&mut self, private: bool) {
        if private {
            if !self.private {
                // 作废正在截的那一帧。
                self.invalidate();
            }
            self.private = true;
            // 界面和“在对话中继续聊”里都不出现隐私页面的标题，只写应用名。
            if let Some(t) = self.target.as_ref() {
                self.status.target = t.app.clone();
            }
            if self.status.watch == Watch::Active {
                self.status.reason = PRIVATE_REASON.into();
            }
        } else {
            self.private = false;
            if self.status.reason == PRIVATE_REASON {
                self.status.reason.clear();
            }
        }
    }
    /// 「锁定窗口」「跟随应用」不会换目标，但目标窗口里的页面会变：
    /// 每秒用窗口此刻的标题刷新一次，隐私页面期间一帧都不截。
    fn refresh_title(&mut self, live_title: Option<String>) {
        let Some(t) = self.target.as_ref() else {
            return;
        };
        let Some(title) = live_title else {
            return;
        };
        if !frame_allowed(&t.executable, Some(&title)) {
            self.set_private(true);
            return;
        }
        self.set_private(false);
        if let Some(t) = self.target.as_mut() {
            t.title = title.clone();
        }
        self.status.target = title;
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
        s.pause(PET_HIDDEN_REASON);
    } else {
        s.resume_after(PET_HIDDEN_REASON);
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
        s.pause(LOCKED_REASON);
    } else {
        s.resume_after(LOCKED_REASON);
    }
    s.focus(raw, idle, Instant::now());
    if s.status.scope == Scope::Window {
        let window = s.target.as_ref().map(|t| (t.alive(), t.live()));
        if let Some((alive, visible)) = window {
            s.track_window(alive, visible);
        }
    }
    if s.status.watch == Watch::Active {
        let current = s.target.clone();
        match s.status.scope {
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
                    } else if !current.as_ref().is_some_and(Target::alive) {
                        s.pause("所选应用没有可用窗口");
                    }
                } else if !by_app {
                    s.foreground_unwatchable(external.is_some());
                }
            }
            _ => {}
        }
        if s.status.scope != Scope::Foreground && s.status.watch == Watch::Active {
            let live = s
                .target
                .as_ref()
                .and_then(|t| crate::sensors::window_title(HWND(t.raw as *mut _)));
            s.refresh_title(live);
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
pub const WATCH_NEEDS_KEY: &str = "陪看要用云端模型看画面，请先在设置的「模型」里填好 DeepSeek API Key";
pub fn toggle_watch(app: &AppHandle) -> Result<(), String> {
    let action = match lock(app).status.watch {
        Watch::Active => "pause",
        Watch::Paused => "resume",
        Watch::Off => return Ok(()),
    };
    control(app, action, None, None).map(|_| ())
}
/// 托盘“停止陪看”
pub fn stop_watch(app: &AppHandle) -> Result<(), String> {
    if lock(app).status.watch == Watch::Off {
        return Ok(());
    }
    control(app, "stop", None, None).map(|_| ())
}
fn control(
    app: &AppHandle,
    action: &str,
    scope: Option<Scope>,
    target_id: Option<String>,
) -> Result<Status, String> {
    if action == "start" && !crate::cloud::chat_key_configured() {
        return Err(WATCH_NEEDS_KEY.into());
    }
    let mut s = lock(app);
    match action {
        "start" | "resume" => {
            if let Some(reason) = s.watch_blocker() {
                return Err(reason.into());
            }
            if !unlocked() {
                return Err("屏幕锁着，解锁后再陪看".into());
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
                && !s.target.as_ref().is_some_and(Target::alive)
            {
                return Err("原窗口已经关闭".into());
            }
            s.activate();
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
    let (raw, pid, executable) = {
        let s = lock(&app);
        if s.last_upload
            .is_some_and(|x| x.elapsed() < Duration::from_secs(120))
        {
            return Ok(None);
        }
        let t = s.target.as_ref().ok_or("陪看窗口已关闭")?;
        let live = crate::sensors::window_title(HWND(t.raw as *mut _));
        if s.private || !frame_allowed(&t.executable, live.as_deref()) {
            return Ok(None);
        }
        (t.raw, t.pid, t.executable.clone())
    };
    let frame = crate::capture::capture_watch(raw, pid).await?;
    // 截图要花一点时间，这期间页面可能切到了网银：截完再查一次，不对就整帧丢掉。
    let live = crate::sensors::window_title(HWND(raw as *mut _));
    if !watch_current(&app, epoch) || !frame_allowed(&executable, live.as_deref()) {
        return Ok(None);
    }
    let mut s = lock(&app);
    if s.status.epoch != epoch
        || s.last_upload
            .is_some_and(|x| x.elapsed() < Duration::from_secs(120))
        || s.private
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
    fn auto_focus_never_blocks_a_watch_the_user_starts_or_resumes() {
        let mut s = Session::default();
        let now = Instant::now();
        // 自动专注已经开启（一直在打字）
        s.focus(Some(3), 2, now);
        s.focus(Some(3), 3, now + Duration::from_secs(45));
        assert!(s.status.quiet);
        assert_eq!(s.watch_blocker(), None);
        s.activate();
        assert!(!s.status.quiet);
        assert_eq!(s.status.watch, Watch::Active);
        s.focus(Some(3), 3, now + Duration::from_secs(46));
        assert!(!s.status.quiet);
        assert_eq!(s.status.watch, Watch::Active);

        // 暂停中的陪看被自动专注盖住后，也能直接继续
        s.pause("手动暂停");
        s.focus(Some(3), 3, now + Duration::from_secs(47));
        assert!(s.status.quiet);
        assert_eq!(s.watch_blocker(), None);

        // 手动「一直专注」和藏起来才拦
        s.status.focus = Focus::Quiet;
        assert!(s.watch_blocker().is_some());
        s.status.focus = Focus::Auto;
        s.boss = true;
        assert!(s.watch_blocker().is_some());
    }
    #[test]
    fn minimizing_the_locked_window_waits_instead_of_ending_the_watch() {
        let mut s = Session::default();
        s.status.scope = Scope::Window;
        s.choose(target("B站 - 番剧"));
        s.activate();
        s.track_window(true, false);
        assert_eq!(s.status.watch, Watch::Active);
        assert_eq!(s.status.reason, HIDDEN_REASON);
        assert!(s.target.is_some());
        s.track_window(true, true);
        assert!(s.status.reason.is_empty());
        // 暂停时原因不被覆盖；窗口真关了才结束
        s.pause("手动暂停");
        s.track_window(true, false);
        assert_eq!(s.status.reason, "手动暂停");
        s.track_window(false, false);
        assert_eq!(s.status.watch, Watch::Off);
        assert!(s.target.is_none());
    }
    #[test]
    fn system_pauses_resume_by_themselves_but_manual_ones_do_not() {
        let mut s = Session::default();
        s.choose(target("B站"));
        s.activate();
        // 锁屏暂停，解锁后自动接着看
        s.locked = true;
        s.pause(LOCKED_REASON);
        s.resume_after(LOCKED_REASON);
        assert_eq!(s.status.watch, Watch::Paused);
        s.locked = false;
        s.resume_after(LOCKED_REASON);
        assert_eq!(s.status.watch, Watch::Active);
        assert!(s.status.reason.is_empty());
        // 藏起小黑同理；但如果期间改成了「一直专注」就不自动恢复
        s.boss = true;
        s.pause(PET_HIDDEN_REASON);
        s.boss = false;
        s.status.focus = Focus::Quiet;
        s.resume_after(PET_HIDDEN_REASON);
        assert_eq!(s.status.watch, Watch::Paused);
        s.status.focus = Focus::Auto;
        s.resume_after(PET_HIDDEN_REASON);
        assert_eq!(s.status.watch, Watch::Active);
        // 手动暂停不会被解锁带起来
        s.pause("手动暂停");
        s.resume_after(LOCKED_REASON);
        assert_eq!(s.status.watch, Watch::Paused);
        // 手动专注结束后，原因不再停在「专注中」
        let now = Instant::now();
        s.activate();
        s.status.focus = Focus::Quiet;
        s.focus(Some(1), 0, now);
        assert_eq!(s.status.reason, FOCUS_REASON);
        s.status.focus = Focus::Normal;
        s.focus(Some(1), 0, now);
        assert_eq!(s.status.watch, Watch::Paused);
        assert_eq!(s.status.reason, FOCUS_OVER_REASON);
    }
    #[test]
    fn following_foreground_keeps_target_while_xiaohei_itself_is_in_front() {
        let mut s = Session::default();
        s.status.scope = Scope::Foreground;
        s.choose(target("B站 - 番剧"));
        s.activate();
        let epoch = s.status.epoch;
        // 切到小黑的聊天窗口：目标和标题都留着
        s.foreground_unwatchable(false);
        assert!(s.target.is_some());
        assert_eq!(s.status.target, "B站 - 番剧");
        assert_eq!(s.status.epoch, epoch);
        // 切到不能看的别的程序：放下
        s.foreground_unwatchable(true);
        assert!(s.target.is_none());
        assert!(s.status.target.is_empty());
        assert!(s.status.epoch > epoch);
    }
    fn target(title: &str) -> Target {
        Target {
            id: "1-2".into(),
            title: title.into(),
            app: "chrome".into(),
            executable: r"C:\Program Files\Google\Chrome\chrome.exe".into(),
            raw: 1,
            pid: 2,
        }
    }
    #[test]
    fn locked_window_stops_capturing_when_its_page_turns_private() {
        let mut s = Session::default();
        s.status.scope = Scope::Window;
        s.choose(target("B站 - 番剧"));
        s.status.watch = Watch::Active;
        let epoch = s.status.epoch;

        // 同一个浏览器窗口切到网银标签页：立刻进入隐私状态，正在截的帧作废
        s.refresh_title(Some("某银行个人网上银行 - Google Chrome".into()));
        assert!(s.private);
        assert!(s.status.epoch > epoch);
        assert_eq!(s.status.target, "chrome");
        assert_eq!(s.status.reason, PRIVATE_REASON);
        assert!(!frame_allowed(
            &s.target.as_ref().unwrap().executable,
            Some("某银行个人网上银行 - Google Chrome")
        ));

        // 切回普通页面：恢复，界面显示新标题
        s.refresh_title(Some("GitHub - Google Chrome".into()));
        assert!(!s.private);
        assert!(s.status.reason.is_empty());
        assert_eq!(s.status.target, "GitHub - Google Chrome");
        assert_eq!(s.target.as_ref().unwrap().title, "GitHub - Google Chrome");
    }
    #[test]
    fn frames_need_a_readable_non_private_title() {
        let exe = r"C:\Program Files\Mozilla Firefox\firefox.exe";
        assert!(frame_allowed(exe, Some("Bilibili")));
        assert!(!frame_allowed(exe, None));
        assert!(!frame_allowed(exe, Some("Mozilla Firefox Private Browsing")));
        assert!(!frame_allowed(r"C:\x\1Password.exe", Some("Home")));
    }
    #[test]
    fn manual_pause_reason_is_not_overwritten_and_stop_clears_private() {
        let mut s = Session::default();
        s.choose(target("B站"));
        s.status.watch = Watch::Active;
        s.pause("手动暂停");
        s.refresh_title(Some("网上银行".into()));
        assert_eq!(s.status.reason, "手动暂停");
        s.stop();
        assert!(!s.private);
    }
    #[test]
    fn filters_black_and_static_frames() {
        assert!(!changed(None, &[1; 240]));
        assert!(changed(None, &[70; 240]));
        assert!(!changed(Some(&[70; 240]), &[72; 240]));
        assert!(changed(Some(&[70; 240]), &[120; 240]));
    }
}
