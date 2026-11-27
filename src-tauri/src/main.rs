#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod capture;
mod cloud;
mod desktop_icons;
mod desktop_runtime;
mod desktop_world;
mod office;
mod sensors;
mod storage;
mod tray;
mod ui_windows;
mod win_platform;

use serde::Serialize;
use std::io;
use storage::{AppSettings, HumanoidVariant, SettingsPatch, SettingsStore};
use tauri::Manager;

#[derive(Clone, Serialize)]
pub struct VariantChanged {
    humanoid_variant: HumanoidVariant,
}

fn apply_settings(
    app: &tauri::AppHandle,
    store: &SettingsStore,
    patch: &SettingsPatch,
) -> Result<AppSettings, String> {
    let updated = store.update(patch)?;
    if patch.humanoid_variant.is_some() {
        app.state::<tray::TrayState>()
            .sync_variant(updated.humanoid_variant);
    }
    if patch.fullscreen_mode.is_some() {
        app.state::<win_platform::OverlayState>()
            .set_mode(updated.fullscreen_mode);
    }
    if patch.pet_scale.is_some() {
        app.state::<desktop_runtime::DesktopState>()
            .set_pet_scale(updated.pet_scale);
    }
    Ok(updated)
}

#[tauri::command]
fn cmd_get_settings(store: tauri::State<'_, SettingsStore>) -> Result<AppSettings, String> {
    store.load_settings()
}

#[tauri::command]
fn cmd_save_settings(
    app: tauri::AppHandle,
    settings: SettingsPatch,
    store: tauri::State<'_, SettingsStore>,
) -> Result<AppSettings, String> {
    apply_settings(&app, &store, &settings)
}

#[tauri::command(rename_all = "snake_case")]
fn cmd_set_variant(
    app: tauri::AppHandle,
    store: tauri::State<'_, SettingsStore>,
    humanoid_variant: HumanoidVariant,
) -> Result<AppSettings, String> {
    apply_settings(
        &app,
        &store,
        &SettingsPatch {
            humanoid_variant: Some(humanoid_variant),
            ..Default::default()
        },
    )
}

#[tauri::command]
async fn office_delegate_ambient(
    window: tauri::WebviewWindow,
    app: tauri::AppHandle,
    text: String,
) -> Result<(), String> {
    if window.label() != "main" {
        return Err("只接受桌宠的陪伴任务".into());
    }
    office::delegate_ambient_file_task(&app, text).await
}

fn main() {
    tauri::Builder::default()
        .plugin(tauri_plugin_global_shortcut::Builder::new().build())
        .setup(|app| {
            let app_data_dir = app.path().app_data_dir()?;
            std::fs::create_dir_all(&app_data_dir)?;
            let store =
                SettingsStore::open(app_data_dir.join("xiaohei.db")).map_err(io::Error::other)?;
            let initial = store.load_settings().map_err(io::Error::other)?;
            app.manage(store);
            app.manage(cloud::CloudState::open(&app_data_dir).map_err(io::Error::other)?);
            app.manage(ui_windows::ChatInput::default());
            app.manage(office::OfficeState::new(app_data_dir.clone()));
            sensors::start(app.handle().clone());
            desktop_icons::start();
            let hitboxes = win_platform::HitboxState::default();
            app.manage(hitboxes.clone());
            let overlay = win_platform::OverlayState::new(initial.fullscreen_mode);
            app.manage(overlay.clone());
            app.manage(desktop_runtime::DesktopState::new(initial.pet_scale));

            let window = app
                .get_webview_window("main")
                .ok_or_else(|| io::Error::other("main window missing"))?;
            if let Some(monitor) = window.primary_monitor()? {
                win_platform::place_in_corner(&window, &monitor)?;
            }
            let tray_state = tray::setup_tray(app.handle(), initial.humanoid_variant)?;
            app.manage(tray_state);

            ui_windows::register_shortcuts(app.handle());
            win_platform::start_platform_loop(app.handle().clone(), hitboxes, overlay)?;
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            cmd_get_settings,
            cmd_save_settings,
            cmd_set_variant,
            office::office_open,
            office::office_pick_folder,
            office::office_status,
            office::office_get_provider,
            office::office_save_provider,
            office::office_connect,
            office::office_create_session,
            office::office_view_session,
            office::office_send,
            office::office_set_trust,
            office::office_set_ambient,
            office::office_approve,
            office::office_answer,
            office::office_cancel,
            office_delegate_ambient,
            cloud::cmd_cloud_status,
            cloud::cmd_cloud_configure,
            cloud::cmd_chat_send,
            cloud::cmd_chat_history,
            cloud::cmd_chat_conversations,
            cloud::cmd_chat_memories,
            cloud::cmd_save_chat_memory,
            cloud::cmd_delete_chat_memory,
            cloud::cmd_ambient_plan,
            sensors::cmd_desktop_context,
            sensors::cmd_read_clipboard,
            capture::cmd_desktop_monitors,
            capture::cmd_capture_desktop,
            ui_windows::cmd_shortcut_status,
            ui_windows::cmd_open_chat,
            ui_windows::cmd_open_capture,
            ui_windows::cmd_capture_geometry,
            ui_windows::cmd_set_capture_visible,
            ui_windows::cmd_finish_capture,
            ui_windows::cmd_take_chat_input,
            win_platform::cmd_overlay_ready,
            desktop_runtime::cmd_desktop_scene,
            desktop_runtime::cmd_desktop_action,
            desktop_runtime::cmd_desktop_cancel,
            desktop_runtime::cmd_desktop_pause,
            desktop_runtime::cmd_desktop_autonomy,
            desktop_runtime::cmd_desktop_focus,
            desktop_runtime::cmd_desktop_open,
            win_platform::cmd_begin_window_drag,
            win_platform::cmd_update_hitboxes,
            win_platform::cmd_adjust_system_volume
        ])
        .build(tauri::generate_context!())
        .expect("error while building tauri application")
        .run(|app, event| {
            if matches!(event, tauri::RunEvent::Exit) {
                office::shutdown(app);
            }
        });
}
