#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod storage;
mod tray;
mod win_platform;

use serde::Serialize;
use std::io;
use storage::{AppSettings, SettingsStore};
use tauri::{Emitter, Manager};
use tauri_plugin_global_shortcut::{GlobalShortcutExt, ShortcutState};

#[derive(Debug, Clone, Serialize)]
pub struct FormChangedPayload {
    pub form_mode: String,
    pub humanoid_variant: String,
}

pub fn apply_form_change(
    app: &tauri::AppHandle,
    store: &SettingsStore,
    form_mode: &str,
    humanoid_variant: &str,
) -> Result<AppSettings, String> {
    let updated = store.set_form(form_mode, humanoid_variant)?;
    if let Some(tray_state) = app.try_state::<tray::TrayState>() {
        tray_state.sync_from_settings(&updated);
    }
    app.emit(
        "evt_form_changed",
        FormChangedPayload {
            form_mode: updated.form_mode.clone(),
            humanoid_variant: updated.humanoid_variant.clone(),
        },
    )
    .map_err(|e| format!("failed to emit evt_form_changed: {e}"))?;
    Ok(updated)
}

#[tauri::command]
fn cmd_get_settings(store: tauri::State<'_, SettingsStore>) -> Result<AppSettings, String> {
    store.load_settings()
}

#[tauri::command]
fn cmd_save_settings(
    app: tauri::AppHandle,
    settings: AppSettings,
    store: tauri::State<'_, SettingsStore>,
) -> Result<(), String> {
    store.save_settings(&settings)?;
    if let Ok(saved) = store.load_settings() {
        if let Some(tray_state) = app.try_state::<tray::TrayState>() {
            tray_state.sync_from_settings(&saved);
        }
    }
    Ok(())
}

#[tauri::command(rename_all = "snake_case")]
fn cmd_set_form(
    app: tauri::AppHandle,
    store: tauri::State<'_, SettingsStore>,
    form_mode: String,
    humanoid_variant: String,
) -> Result<AppSettings, String> {
    apply_form_change(&app, &store, &form_mode, &humanoid_variant)
}

fn main() {
    tauri::Builder::default()
        .plugin(tauri_plugin_global_shortcut::Builder::new().build())
        .setup(|app| {
            let app_data_dir = app.path().app_data_dir()?;
            std::fs::create_dir_all(&app_data_dir)?;
            let db_path = app_data_dir.join("xiaohei.db");
            let store = SettingsStore::open(&db_path).map_err(io::Error::other)?;
            let initial_settings = store.load_settings().map_err(io::Error::other)?;
            app.manage(store);

            let hitbox_state = win_platform::HitboxState::default();
            app.manage(hitbox_state.clone());

            if let Some(window) = app.get_webview_window("main") {
                if let Ok(Some(monitor)) = window.primary_monitor() {
                    let pos = *monitor.position();
                    let size = *monitor.size();
                    let _ = window.set_position(tauri::Position::Physical(pos));
                    let _ = window.set_size(tauri::Size::Physical(size));
                }
                let _ = window.set_ignore_cursor_events(true);
            }

            let tray_state = tray::setup_tray(app.handle(), &initial_settings)?;
            app.manage(tray_state);

            if let Err(err) =
                app.global_shortcut()
                    .on_shortcut("Alt+H", |app_handle, _shortcut, event| {
                        if event.state == ShortcutState::Pressed {
                            win_platform::toggle_boss_key(app_handle);
                        }
                    })
            {
                eprintln!("[win_platform] failed to register Alt+H global shortcut: {err}");
            }

            win_platform::start_platform_loop(app.handle().clone(), hitbox_state);

            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            cmd_get_settings,
            cmd_save_settings,
            cmd_set_form,
            win_platform::cmd_update_hitboxes,
            win_platform::cmd_adjust_system_volume
        ])
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}
