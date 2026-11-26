use crate::storage::AppSettings;
use crate::win_platform;
use tauri::menu::{CheckMenuItem, Menu, MenuItem, PredefinedMenuItem};
use tauri::tray::{MouseButton, MouseButtonState, TrayIcon, TrayIconBuilder, TrayIconEvent};
use tauri::{Emitter, Manager};

pub const MENU_ID_FORM_AUTO: &str = "tray_form_auto";
pub const MENU_ID_FORM_CAT: &str = "tray_form_cat";
pub const MENU_ID_FORM_BLACK: &str = "tray_form_humanoid_black";
pub const MENU_ID_FORM_WHITE: &str = "tray_form_humanoid_white";
pub const MENU_ID_OPEN_SETTINGS: &str = "tray_open_settings";
pub const MENU_ID_BOSS_TOGGLE: &str = "tray_boss_toggle";
pub const MENU_ID_QUIT: &str = "tray_quit";

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct TrayCheckStates {
    pub auto: bool,
    pub cat: bool,
    pub black: bool,
    pub white: bool,
}

pub struct TrayState {
    auto_item: CheckMenuItem<tauri::Wry>,
    cat_item: CheckMenuItem<tauri::Wry>,
    black_item: CheckMenuItem<tauri::Wry>,
    white_item: CheckMenuItem<tauri::Wry>,
    boss_item: MenuItem<tauri::Wry>,
    _tray_icon: TrayIcon<tauri::Wry>,
}

impl TrayState {
    pub fn sync_from_settings(&self, settings: &AppSettings) {
        let states = compute_check_states(settings);
        let _ = self.auto_item.set_checked(states.auto);
        let _ = self.cat_item.set_checked(states.cat);
        let _ = self.black_item.set_checked(states.black);
        let _ = self.white_item.set_checked(states.white);
    }

    pub fn set_boss_hidden(&self, hidden: bool) {
        let label = boss_menu_label(hidden);
        let _ = self.boss_item.set_text(label);
    }
}

pub fn compute_check_states(settings: &AppSettings) -> TrayCheckStates {
    match settings.form_mode.as_str() {
        "auto" => TrayCheckStates {
            auto: true,
            cat: false,
            black: false,
            white: false,
        },
        "cat_only" => TrayCheckStates {
            auto: false,
            cat: true,
            black: false,
            white: false,
        },
        "humanoid_only" => TrayCheckStates {
            auto: false,
            cat: false,
            black: settings.humanoid_variant != "white",
            white: settings.humanoid_variant == "white",
        },
        _ => TrayCheckStates {
            auto: true,
            cat: false,
            black: false,
            white: false,
        },
    }
}

pub fn resolve_form_for_menu_id(
    menu_id: &str,
    current_variant: &str,
) -> Option<(&'static str, String)> {
    match menu_id {
        MENU_ID_FORM_AUTO => Some(("auto", current_variant.to_string())),
        MENU_ID_FORM_CAT => Some(("cat_only", current_variant.to_string())),
        MENU_ID_FORM_BLACK => Some(("humanoid_only", "black".to_string())),
        MENU_ID_FORM_WHITE => Some(("humanoid_only", "white".to_string())),
        _ => None,
    }
}

pub fn boss_menu_label(hidden: bool) -> &'static str {
    if hidden {
        "老板键显示"
    } else {
        "老板键隐身"
    }
}

pub fn setup_tray(
    app: &tauri::AppHandle,
    initial_settings: &AppSettings,
) -> tauri::Result<TrayState> {
    let checks = compute_check_states(initial_settings);
    let auto_item = CheckMenuItem::with_id(
        app,
        MENU_ID_FORM_AUTO,
        "智能联动",
        true,
        checks.auto,
        None::<&str>,
    )?;
    let cat_item = CheckMenuItem::with_id(
        app,
        MENU_ID_FORM_CAT,
        "切换为小猫",
        true,
        checks.cat,
        None::<&str>,
    )?;
    let black_item = CheckMenuItem::with_id(
        app,
        MENU_ID_FORM_BLACK,
        "切换为黑发",
        true,
        checks.black,
        None::<&str>,
    )?;
    let white_item = CheckMenuItem::with_id(
        app,
        MENU_ID_FORM_WHITE,
        "切换为白发",
        true,
        checks.white,
        None::<&str>,
    )?;
    let sep1 = PredefinedMenuItem::separator(app)?;
    let open_settings_item = MenuItem::with_id(
        app,
        MENU_ID_OPEN_SETTINGS,
        "打开设置",
        true,
        None::<&str>,
    )?;
    let boss_item = MenuItem::with_id(
        app,
        MENU_ID_BOSS_TOGGLE,
        boss_menu_label(false),
        true,
        Some("Alt+H"),
    )?;
    let sep2 = PredefinedMenuItem::separator(app)?;
    let quit_item = MenuItem::with_id(app, MENU_ID_QUIT, "退出", true, None::<&str>)?;

    let menu = Menu::with_items(
        app,
        &[
            &auto_item,
            &cat_item,
            &black_item,
            &white_item,
            &sep1,
            &open_settings_item,
            &boss_item,
            &sep2,
            &quit_item,
        ],
    )?;

    let mut builder = TrayIconBuilder::with_id("xiaohei-tray")
        .menu(&menu)
        .tooltip("Project Xiaohei")
        .show_menu_on_left_click(false)
        .on_menu_event(|app_handle, event| {
            handle_tray_menu_event(app_handle, event.id().as_ref());
        })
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

    let tray_icon = builder.build(app)?;

    Ok(TrayState {
        auto_item,
        cat_item,
        black_item,
        white_item,
        boss_item,
        _tray_icon: tray_icon,
    })
}

fn handle_tray_menu_event(app: &tauri::AppHandle, menu_id: &str) {
    if menu_id == MENU_ID_QUIT {
        app.exit(0);
        return;
    }

    if menu_id == MENU_ID_BOSS_TOGGLE {
        win_platform::toggle_boss_key(app);
        return;
    }

    if menu_id == MENU_ID_OPEN_SETTINGS {
        win_platform::show_main_window(app);
        let _ = app.emit("evt_open_settings", ());
        return;
    }

    let Some(store) = app.try_state::<crate::storage::SettingsStore>() else {
        return;
    };
    let current_variant = store
        .load_settings()
        .map(|s| s.humanoid_variant)
        .unwrap_or_else(|_| "black".to_string());

    if let Some((form_mode, variant)) = resolve_form_for_menu_id(menu_id, &current_variant) {
        if let Err(err) = crate::apply_form_change(app, &store, form_mode, &variant) {
            eprintln!("[tray] failed to apply form change: {err}");
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn computes_exclusive_tray_check_states_from_settings() {
        let auto = AppSettings {
            form_mode: "auto".to_string(),
            humanoid_variant: "white".to_string(),
            ..AppSettings::default()
        };
        assert_eq!(
            compute_check_states(&auto),
            TrayCheckStates {
                auto: true,
                cat: false,
                black: false,
                white: false,
            }
        );

        let cat = AppSettings {
            form_mode: "cat_only".to_string(),
            humanoid_variant: "black".to_string(),
            ..AppSettings::default()
        };
        assert_eq!(
            compute_check_states(&cat),
            TrayCheckStates {
                auto: false,
                cat: true,
                black: false,
                white: false,
            }
        );

        let black = AppSettings {
            form_mode: "humanoid_only".to_string(),
            humanoid_variant: "black".to_string(),
            ..AppSettings::default()
        };
        assert_eq!(
            compute_check_states(&black),
            TrayCheckStates {
                auto: false,
                cat: false,
                black: true,
                white: false,
            }
        );

        let white = AppSettings {
            form_mode: "humanoid_only".to_string(),
            humanoid_variant: "white".to_string(),
            ..AppSettings::default()
        };
        assert_eq!(
            compute_check_states(&white),
            TrayCheckStates {
                auto: false,
                cat: false,
                black: false,
                white: true,
            }
        );
    }

    #[test]
    fn resolves_menu_ids_to_form_mode_and_variant() {
        assert_eq!(
            resolve_form_for_menu_id(MENU_ID_FORM_AUTO, "white"),
            Some(("auto", "white".to_string()))
        );
        assert_eq!(
            resolve_form_for_menu_id(MENU_ID_FORM_CAT, "black"),
            Some(("cat_only", "black".to_string()))
        );
        assert_eq!(
            resolve_form_for_menu_id(MENU_ID_FORM_BLACK, "white"),
            Some(("humanoid_only", "black".to_string()))
        );
        assert_eq!(
            resolve_form_for_menu_id(MENU_ID_FORM_WHITE, "black"),
            Some(("humanoid_only", "white".to_string()))
        );
        assert_eq!(resolve_form_for_menu_id(MENU_ID_OPEN_SETTINGS, "black"), None);
    }

    #[test]
    fn boss_menu_label_reflects_visibility_state() {
        assert_eq!(boss_menu_label(false), "老板键隐身");
        assert_eq!(boss_menu_label(true), "老板键显示");
    }
}
