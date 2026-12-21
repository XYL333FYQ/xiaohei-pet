use crate::storage::{HumanoidVariant, SettingsPatch, SettingsStore};
use crate::win_platform;
use std::sync::{
    atomic::{AtomicBool, Ordering},
    Mutex,
};
use serde::Deserialize;
use std::sync::OnceLock;
use tauri::menu::{Menu, MenuItem, PredefinedMenuItem, Submenu};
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
const MENU_WATCH_STOP: &str = "tray_watch_stop";
const MENU_VARIANT: &str = "tray_variant";
const MENU_GUIDE: &str = "tray_guide";

/// 托盘和右键菜单共用一张“功能名表”（src/menuLabels.json），两边永远叫一样的名字。
#[derive(Deserialize)]
pub struct MenuLabels {
    pub tooltip: String,
    pub chat: String,
    pub rest_sit: String,
    pub rest_stand: String,
    pub focus_on: String,
    pub focus_off: String,
    pub pomodoro_start: String,
    pub pomodoro_stop_focus: String,
    pub pomodoro_stop_break: String,
    pub watch_start: String,
    pub watch_pause: String,
    pub watch_resume: String,
    pub watch_stop: String,
    pub boss_hide: String,
    pub boss_show: String,
    pub more: String,
    pub reminder: String,
    pub office: String,
    pub office_working: String,
    pub office_waiting: String,
    pub office_completed: String,
    pub office_review: String,
    pub variant_to_white: String,
    pub variant_to_black: String,
    pub guide: String,
    pub settings: String,
    pub quit: String,
}

pub fn labels() -> &'static MenuLabels {
    static LABELS: OnceLock<MenuLabels> = OnceLock::new();
    LABELS.get_or_init(|| {
        serde_json::from_str(include_str!("../../src/menuLabels.json"))
            .expect("src/menuLabels.json 格式不对")
    })
}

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
            | MENU_WATCH_STOP
            | MENU_VARIANT
            | MENU_GUIDE
            | MENU_QUIT
    )
}

pub struct TrayState {
    _menu: Menu<tauri::Wry>,
    watch_item: MenuItem<tauri::Wry>,
    focus_item: MenuItem<tauri::Wry>,
    pomodoro_item: MenuItem<tauri::Wry>,
    watch_stop_item: MenuItem<tauri::Wry>,
    rest_item: MenuItem<tauri::Wry>,
    variant_item: MenuItem<tauri::Wry>,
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
        let l = labels();
        match self {
            Self::Idle => &l.office,
            Self::Working => &l.office_working,
            Self::Waiting => &l.office_waiting,
            Self::Completed => &l.office_completed,
            Self::Review => &l.office_review,
        }
    }
}

/// 番茄钟那一项：没在计时写“开始番茄钟”，计时中写还剩几分钟、点了就停。
pub fn pomodoro_label(phase: &str, minutes_left: u32) -> String {
    let l = labels();
    let n = minutes_left.max(1).to_string();
    match phase {
        "focus" => l.pomodoro_stop_focus.replace("{n}", &n),
        "break" => l.pomodoro_stop_break.replace("{n}", &n),
        _ => l.pomodoro_start.clone(),
    }
}

fn watch_label(watch: crate::presence::Watch) -> &'static str {
    use crate::presence::Watch;
    let l = labels();
    match watch {
        Watch::Off => &l.watch_start,
        Watch::Active => &l.watch_pause,
        Watch::Paused => &l.watch_resume,
    }
}

fn variant_label(white: bool) -> &'static str {
    let l = labels();
    if white {
        &l.variant_to_black
    } else {
        &l.variant_to_white
    }
}

impl TrayState {
    pub fn set_pomodoro(&self, phase: &str, minutes_left: u32) {
        let _ = self.pomodoro_item.set_text(pomodoro_label(phase, minutes_left));
    }

    pub fn set_resting(&self, resting: bool) {
        let l = labels();
        let _ = self
            .rest_item
            .set_text(if resting { &l.rest_stand } else { &l.rest_sit });
    }

    pub fn presence(
        &self,
        quiet: bool,
        watch: crate::presence::Watch,
        _mode: crate::presence::Focus,
    ) {
        let l = labels();
        let _ = self.watch_item.set_text(watch_label(watch));
        let _ = self
            .watch_stop_item
            .set_enabled(watch != crate::presence::Watch::Off);
        let _ = self
            .focus_item
            .set_text(if quiet { &l.focus_off } else { &l.focus_on });
    }

    pub fn sync_variant(&self, variant: HumanoidVariant) {
        let white = variant == HumanoidVariant::White;
        self.saved_white.store(white, Ordering::Relaxed);
        let _ = self.variant_item.set_text(variant_label(white));
    }

    pub fn set_boss_hidden(&self, hidden: bool) {
        if let Err(error) = self.boss_item.set_text(boss_label(hidden)) {
            eprintln!("[tray] failed to set boss label: {error}");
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
            labels().tooltip.clone()
        } else {
            format!("{} · {}", labels().tooltip, status.label())
        };
        if let Err(error) = self.tray_icon.set_tooltip(Some(tooltip)) {
            eprintln!("[tray] failed to set office tooltip: {error}");
        }
    }
}

fn boss_label(hidden: bool) -> &'static str {
    let l = labels();
    if hidden {
        &l.boss_show
    } else {
        &l.boss_hide
    }
}

pub fn setup_tray(app: &tauri::AppHandle, variant: HumanoidVariant) -> tauri::Result<TrayState> {
    let l = labels();
    let white = variant == HumanoidVariant::White;
    let item = |id: &str, text: &str| MenuItem::with_id(app, id, text, true, None::<&str>);
    // 主菜单只放最常用的几项，不常用的收进“更多”
    let chat_item = item(MENU_CHAT, &l.chat)?;
    let rest_item = item(MENU_REST, &l.rest_sit)?;
    let focus_item = item(MENU_FOCUS, &l.focus_on)?;
    let pomodoro_item = item(MENU_POMODORO, &pomodoro_label("idle", 0))?;
    let watch_item = item(MENU_WATCH, &l.watch_start)?;
    let watch_stop_item = MenuItem::with_id(app, MENU_WATCH_STOP, &l.watch_stop, false, None::<&str>)?;
    let boss_item = item(MENU_BOSS, boss_label(false))?;
    let reminder_item = item(MENU_REMINDER, &l.reminder)?;
    let office_item = item(MENU_OFFICE, OfficeTrayStatus::Idle.label())?;
    let variant_item = item(MENU_VARIANT, variant_label(white))?;
    let guide_item = item(MENU_GUIDE, &l.guide)?;
    let settings_item = item(MENU_SETTINGS, &l.settings)?;
    let more_menu = Submenu::with_items(
        app,
        &l.more,
        true,
        &[
            &reminder_item,
            &office_item,
            &variant_item,
            &guide_item,
            &settings_item,
        ],
    )?;
    let sep1 = PredefinedMenuItem::separator(app)?;
    let sep2 = PredefinedMenuItem::separator(app)?;
    let sep3 = PredefinedMenuItem::separator(app)?;
    let quit_item = item(MENU_QUIT, &l.quit)?;
    let menu = Menu::with_items(
        app,
        &[
            &chat_item,
            &rest_item,
            &focus_item,
            &pomodoro_item,
            &sep1,
            &watch_item,
            &watch_stop_item,
            &boss_item,
            &sep2,
            &more_menu,
            &sep3,
            &quit_item,
        ],
    )?;
    let mut builder = TrayIconBuilder::with_id("xiaohei-tray")
        .menu(&menu)
        .tooltip(&l.tooltip)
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
        watch_stop_item,
        rest_item,
        variant_item,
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
        MENU_VARIANT => match app.try_state::<TrayState>() {
            Some(tray) if tray.saved_white.load(Ordering::Relaxed) => HumanoidVariant::Black,
            _ => HumanoidVariant::White,
        },
        MENU_WATCH_STOP => {
            if let Err(error) = crate::presence::stop_watch(app) {
                eprintln!("[tray] {error}");
            }
            return;
        }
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
        MENU_GUIDE => {
            let app = app.clone();
            tauri::async_runtime::spawn(async move {
                let _ = crate::ui_windows::open_onboarding(&app);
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

/// 桌宠窗口坐下/起身后告诉托盘，托盘那一项跟着写“坐下休息”或“起来走走”
#[tauri::command]
pub fn cmd_tray_rest(
    window: tauri::WebviewWindow,
    state: tauri::State<'_, TrayState>,
    resting: bool,
) -> Result<(), String> {
    if window.label() != "main" {
        return Err("当前窗口无权更新托盘".into());
    }
    state.set_resting(resting);
    Ok(())
}

#[tauri::command]
pub fn cmd_office_badge(
    window: tauri::WebviewWindow,
    state: tauri::State<'_, TrayState>,
) -> Result<&'static str, String> {
    if window.label() != "main" {
        return Err("当前窗口无权读取整理文件状态角标".into());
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
            "tray_watch_stop",
            "tray_variant",
            "tray_guide",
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
        assert_eq!(pomodoro_label("idle", 0), "开始番茄钟");
        assert_eq!(pomodoro_label("focus", 12), "停止番茄钟（专注还剩 12 分钟）");
        assert_eq!(pomodoro_label("break", 0), "停止番茄钟（休息还剩 1 分钟）");
        assert_eq!(pomodoro_label("bogus", 9), "开始番茄钟");
    }

    #[test]
    fn shared_label_table_parses_and_reads_plainly() {
        let l = labels();
        assert_eq!(l.tooltip, "小黑");
        assert_eq!(l.boss_hide, "隐藏小黑");
        // 不再有省略号、半角括号、半角波浪号
        for text in [&l.reminder, &l.settings, &l.watch_start, &l.pomodoro_stop_focus, &l.office] {
            assert!(!text.contains('…') && !text.contains('(') && !text.contains('~'), "{text}");
        }
    }
}
