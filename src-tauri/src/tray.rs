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

pub struct TrayState {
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

impl TrayState {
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
        MENU_SETTINGS => {
            win_platform::show_main_window(app);
            let _ = app.emit("evt_open_settings", ());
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
