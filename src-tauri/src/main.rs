#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod storage;

use serde::Serialize;
use std::io;
use storage::{AppSettings, SettingsStore};
use tauri::{Emitter, Manager};

#[derive(Debug, Clone, Serialize)]
struct FormChangedPayload {
    form_mode: String,
    humanoid_variant: String,
}

#[tauri::command]
fn cmd_get_settings(store: tauri::State<'_, SettingsStore>) -> Result<AppSettings, String> {
    store.load_settings()
}

#[tauri::command]
fn cmd_save_settings(
    settings: AppSettings,
    store: tauri::State<'_, SettingsStore>,
) -> Result<(), String> {
    store.save_settings(&settings)
}

#[tauri::command(rename_all = "snake_case")]
fn cmd_set_form(
    app: tauri::AppHandle,
    store: tauri::State<'_, SettingsStore>,
    form_mode: String,
    humanoid_variant: String,
) -> Result<AppSettings, String> {
    let updated = store.set_form(&form_mode, &humanoid_variant)?;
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

fn main() {
    tauri::Builder::default()
        .plugin(tauri_plugin_global_shortcut::Builder::new().build())
        .setup(|app| {
            let app_data_dir = app.path().app_data_dir()?;
            std::fs::create_dir_all(&app_data_dir)?;
            let db_path = app_data_dir.join("xiaohei.db");
            let store = SettingsStore::open(&db_path)
                .map_err(|e| io::Error::new(io::ErrorKind::Other, e))?;
            app.manage(store);

            if let Some(window) = app.get_webview_window("main") {
                if let Ok(Some(monitor)) = window.primary_monitor() {
                    let pos = *monitor.position();
                    let size = *monitor.size();
                    let _ = window.set_position(tauri::Position::Physical(pos));
                    let _ = window.set_size(tauri::Size::Physical(size));
                }
            }

            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            cmd_get_settings,
            cmd_save_settings,
            cmd_set_form
        ])
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}
