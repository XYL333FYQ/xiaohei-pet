use crate::storage::{HumanoidVariant, SettingsPatch, SettingsStore};
use crate::win_platform;
use std::sync::{
    atomic::{AtomicBool, Ordering},
    Mutex,
};
use tauri::menu::{CheckMenuItem, Menu, MenuItem, PredefinedMenuItem};
use tauri::tray::{MouseButton, MouseButtonState, TrayIcon, TrayIconBuilder, TrayIconEvent};
use tauri::{Emitter, Manager};

const MENU_BLACK: &str = "tray_black";
const MENU_WHITE: &str = "tray_white";
const MENU_CHAT: &str = "tray_chat";
const MENU_OFFICE: &str = "tray_office";
const MENU_SETTINGS: &str = "tray_open_settings";
const MENU_BOSS: &str = "tray_boss_toggle";
const MENU_QUIT: &str = "tray_quit";
const MENU_WATCH: &str = "tray_watch";
const MENU_FOCUS: &str = "tray_focus";
const MENU_REST: &str = "tray_rest";
const MENU_POMODORO: &str = "tray_pomodoro";
const MENU_REMINDER: &str = "tray_reminder";

pub fn is_allowed_pet_menu_action(action: &str) -> bool {
    matches!(
        action,
        MENU_BLACK
            | MENU_WHITE
            | MENU_CHAT
            | MENU_OFFICE
            | MENU_SETTINGS
            | MENU_BOSS
            | MENU_WATCH
            | MENU_FOCUS
            | MENU_REST
            | MENU_POMODORO
            | MENU_REMINDER
            | MENU_QUIT
    )
}

pub struct TrayState {
    _menu: Menu<tauri::Wry>,
    watch_item: MenuItem<tauri::Wry>,
    focus_item: MenuItem<tauri::Wry>,
    pomodoro_item: MenuItem<tauri::Wry>,
    black_item: CheckMenuItem<tauri::Wry>,
    white_item: CheckMenuItem<tauri::Wry>,
    boss_item: MenuItem<tauri::Wry>,
    office_item: MenuItem<tauri::Wry>,
    office_status: Mutex<OfficeTrayStatus>,
    saved_white: AtomicBool,
    tray_icon: TrayIcon<tauri::Wry>,
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum OfficeTrayStatus {
    #[default]
    Idle,
    Working,
    Waiting,
    Completed,
    Review,
}

impl OfficeTrayStatus {
    pub fn code(self) -> &'static str {
        match self {
            Self::Idle => "idle",
            Self::Working => "working",
            Self::Waiting => "waiting",
            Self::Completed => "completed",
            Self::Review => "failed",
        }
    }
    fn label(self) -> &'static str {
        match self {
            Self::Idle => "打开办公",
            Self::Working => "打开办公 · 正在处理",
            Self::Waiting => "打开办公 · 需要回复或审批",
            Self::Completed => "打开办公 · 已完成",
            Self::Review => "打开办公 · 需要查看",
        }
    }
}

/// 托盘里番茄钟那一项的文字：没在计时写“番茄专注 25 分钟”，计时中写还剩几分钟、点了就停。
fn pomodoro_label(phase: &str, minutes_left: u32) -> String {
    match phase {
        "focus" => format!("停止番茄钟（专注还剩 {} 分钟）", minutes_left.max(1)),
        "break" => format!("停止番茄钟（休息还剩 {} 分钟）", minutes_left.max(1)),
        _ => "番茄专注 25 分钟".into(),
    }
}

impl TrayState {
    pub fn set_pomodoro(&self, phase: &str, minutes_left: u32) {
        let _ = self.pomodoro_item.set_text(pomodoro_label(phase, minutes_left));
    }

    pub fn presence(
        &self,
        quiet: bool,
        watch: crate::presence::Watch,
        _mode: crate::presence::Focus,
    ) {
        use crate::presence::Watch;
        let _ = self.watch_item.set_text(match watch {
            Watch::Off => "陪看设置",
            Watch::Active => "暂停陪看",
            Watch::Paused => "恢复陪看",
        });
        let _ = self.focus_item.set_text(if quiet {
            "退出专注"
        } else {
            "进入专注"
        });
    }
    pub fn sync_variant(&self, variant: HumanoidVariant) {
        self.saved_white
            .store(variant == HumanoidVariant::White, Ordering::Relaxed);
        self.restore_checks();
    }

    fn restore_checks(&self) {
        let white = self.saved_white.load(Ordering::Relaxed);
        for (item, checked) in [(&self.black_item, !white), (&self.white_item, white)] {
            if let Err(error) = item.set_checked(checked) {
                eprintln!("[tray] failed to update checkmark: {error}");
            }
        }
    }

    pub fn set_boss_hidden(&self, hidden: bool) {
        if let Err(error) = self.boss_item.set_text(boss_label(hidden)) {
            eprintln!("[tray] failed to set visibility label: {error}");
        }
    }

    pub fn office_status(&self) -> OfficeTrayStatus {
        *self.office_status.lock().unwrap_or_else(|e| e.into_inner())
    }

    pub fn update_office(&self, status: OfficeTrayStatus) {
        if self.office_status() == status {
            return;
        }
        if let Err(error) = self.office_item.set_text(status.label()) {
            eprintln!("[tray] failed to set office label: {error}");
            return;
        }
        *self.office_status.lock().unwrap_or_else(|e| e.into_inner()) = status;
        let tooltip = if status == OfficeTrayStatus::Idle {
            "Project Xiaohei"
        } else {
            status.label()
        };
        if let Err(error) = self.tray_icon.set_tooltip(Some(tooltip)) {
            eprintln!("[tray] failed to set office tooltip: {error}");
        }
    }
}

fn boss_label(hidden: bool) -> &'static str {
    if hidden {
        "老板键显示"
    } else {
        "老板键隐身"
    }
}

pub fn setup_tray(app: &tauri::AppHandle, variant: HumanoidVariant) -> tauri::Result<TrayState> {
    let white = variant == HumanoidVariant::White;
    let black_item =
        CheckMenuItem::with_id(app, MENU_BLACK, "黑发小黑", true, !white, None::<&str>)?;
    let white_item =
        CheckMenuItem::with_id(app, MENU_WHITE, "白发小黑", true, white, None::<&str>)?;
    let sep1 = PredefinedMenuItem::separator(app)?;
    let chat_item = MenuItem::with_id(app, MENU_CHAT, "和小黑聊天", true, None::<&str>)?;
    let office_item = MenuItem::with_id(
        app,
        MENU_OFFICE,
        OfficeTrayStatus::Idle.label(),
        true,
        None::<&str>,
    )?;
    let settings_item = MenuItem::with_id(app, MENU_SETTINGS, "打开设置", true, None::<&str>)?;
    let boss_item = MenuItem::with_id(app, MENU_BOSS, boss_label(false), true, None::<&str>)?;
    let watch_item = MenuItem::with_id(app, MENU_WATCH, "陪看设置", true, None::<&str>)?;
    let focus_item = MenuItem::with_id(app, MENU_FOCUS, "进入专注", true, None::<&str>)?;
    let rest_item = MenuItem::with_id(app, MENU_REST, "坐下休息 / 起身", true, None::<&str>)?;
    let pomodoro_item =
        MenuItem::with_id(app, MENU_POMODORO, pomodoro_label("idle", 0), true, None::<&str>)?;
    let reminder_item = MenuItem::with_id(app, MENU_REMINDER, "定个提醒…", true, None::<&str>)?;
    let sep2 = PredefinedMenuItem::separator(app)?;
    let quit_item = MenuItem::with_id(app, MENU_QUIT, "退出", true, None::<&str>)?;
    let menu = Menu::with_items(
        app,
        &[
            &black_item,
            &white_item,
            &sep1,
            &chat_item,
            &office_item,
            &rest_item,
            &focus_item,
            &pomodoro_item,
            &reminder_item,
            &watch_item,
            &settings_item,
            &boss_item,
            &sep2,
            &quit_item,
        ],
    )?;
    let mut builder = TrayIconBuilder::with_id("xiaohei-tray")
        .menu(&menu)
        .tooltip("Project Xiaohei")
        .show_menu_on_left_click(false)
        .on_menu_event(|app, event| handle_menu(app, event.id().as_ref()))
        .on_tray_icon_event(|tray, event| {
            if let TrayIconEvent::Click {
                button: MouseButton::Left,
                button_state: MouseButtonState::Up,
                ..
            } = event
            {
                win_platform::show_main_window(tray.app_handle());
            }
        });
    if let Some(icon) = app.default_window_icon().cloned() {
        builder = builder.icon(icon);
    }
    Ok(TrayState {
        _menu: menu,
        watch_item,
        focus_item,
        pomodoro_item,
        black_item,
        white_item,
        boss_item,
        office_item,
        office_status: Mutex::new(OfficeTrayStatus::Idle),
        saved_white: AtomicBool::new(white),
        tray_icon: builder.build(app)?,
    })
}

fn handle_menu(app: &tauri::AppHandle, menu_id: &str) {
    let variant = match menu_id {
        MENU_BLACK => HumanoidVariant::Black,
        MENU_WHITE => HumanoidVariant::White,
        MENU_BOSS => {
            win_platform::toggle_boss_key(app);
            return;
        }
        MENU_CHAT | MENU_OFFICE => {
            let app = app.clone();
            let is_chat = menu_id == MENU_CHAT;
            tauri::async_runtime::spawn(async move {
                let result = if is_chat {
                    crate::ui_windows::open_chat(&app)
                } else {
                    crate::office::open_office(&app)
                };
                if let Err(error) = result {
                    eprintln!("[tray] {error}");
                }
            });
            return;
        }
        MENU_REST => {
            let _ = app.emit_to("main", "evt_pet_toggle_seat", ());
            return;
        }
        MENU_FOCUS => {
            let _ = crate::presence::toggle_focus(app);
            return;
        }
        MENU_POMODORO => {
            // 番茄钟的计时在桌宠窗口里，托盘只负责通知它开始或停止
            let _ = app.emit_to("main", "evt_pomodoro_toggle", ());
            return;
        }
        MENU_REMINDER => {
            let app = app.clone();
            tauri::async_runtime::spawn(async move {
                let _ = crate::ui_windows::open_reminders(&app);
            });
            return;
        }
        MENU_WATCH if crate::presence::watch_started(app) => {
            let _ = crate::presence::toggle_watch(app);
            return;
        }
        MENU_SETTINGS => {
            let app = app.clone();
            tauri::async_runtime::spawn(async move {
                let _ = crate::ui_windows::open_preferences(&app);
            });
            return;
        }
        MENU_WATCH => {
            let app = app.clone();
            tauri::async_runtime::spawn(async move {
                let _ = crate::ui_windows::open_watch(&app);
            });
            return;
        }
        MENU_QUIT => {
            app.exit(0);
            return;
        }
        _ => return,
    };
    let patch = SettingsPatch {
        humanoid_variant: Some(variant),
        ..Default::default()
    };
    if let Err(error) = crate::apply_settings(app, &app.state::<SettingsStore>(), &patch) {
        // CheckMenuItem toggles automatically. Restore from the last committed selection,
        // including when the failing database cannot be queried again.
        if let Some(tray) = app.try_state::<TrayState>() {
            tray.restore_checks();
        }
        eprintln!("[tray] failed to change appearance: {error}");
    } else if let Err(error) = app.emit(
        "evt_variant_changed",
        crate::VariantChanged {
            humanoid_variant: variant,
        },
    ) {
        eprintln!("[tray] failed to notify frontend of appearance change: {error}");
    }
}

#[tauri::command]
pub fn cmd_pet_menu_action(
    window: tauri::WebviewWindow,
    app: tauri::AppHandle,
    action: String,
) -> Result<(), String> {
    if window.label() != "main" {
        return Err("无效的快捷菜单窗口".into());
    }
    if !is_allowed_pet_menu_action(&action) {
        return Err("未知的快捷菜单操作".into());
    }
    handle_menu(&app, &action);
    Ok(())
}

#[tauri::command]
pub fn cmd_tray_pomodoro(
    window: tauri::WebviewWindow,
    state: tauri::State<'_, TrayState>,
    phase: String,
    minutes_left: u32,
) -> Result<(), String> {
    if window.label() != "main" {
        return Err("当前窗口无权更新托盘番茄钟".into());
    }
    state.set_pomodoro(&phase, minutes_left);
    Ok(())
}

#[tauri::command]
pub fn cmd_office_badge(
    window: tauri::WebviewWindow,
    state: tauri::State<'_, TrayState>,
) -> Result<&'static str, String> {
    if window.label() != "main" {
        return Err("当前窗口无权读取办公状态角标".into());
    }
    Ok(state.office_status().code())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn pet_menu_action_whitelist_blocks_arbitrary_ids() {
        for allowed in [
            "tray_chat",
            "tray_office",
            "tray_black",
            "tray_white",
            "tray_rest",
            "tray_focus",
            "tray_watch",
            "tray_pomodoro",
            "tray_reminder",
            "tray_open_settings",
            "tray_boss_toggle",
            "tray_quit",
        ] {
            assert!(is_allowed_pet_menu_action(allowed), "应放行 {allowed}");
        }
        for rejected in ["", "shell", "../quit", "unknown", "tray_shell"] {
            assert!(!is_allowed_pet_menu_action(rejected), "应拒绝 {rejected}");
        }
    }

    #[test]
    fn pomodoro_tray_label_shows_minutes_left() {
        assert_eq!(pomodoro_label("idle", 0), "番茄专注 25 分钟");
        assert_eq!(pomodoro_label("focus", 12), "停止番茄钟（专注还剩 12 分钟）");
        assert_eq!(pomodoro_label("break", 0), "停止番茄钟（休息还剩 1 分钟）");
        assert_eq!(pomodoro_label("bogus", 9), "番茄专注 25 分钟");
    }
}
