#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod animations;
mod capture;
mod cloud;
mod desktop_icons;
mod desktop_runtime;
mod desktop_world;
mod diagnostics;
mod office;
mod presence;
mod privacy;
mod sensors;
mod shell_preferences;
mod shortcut_keys;
mod shortcuts;
mod storage;
mod tray;
mod ui_windows;
mod wheel;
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
    if patch.roam_range.is_some()
        || patch.roam_frequency.is_some()
        || patch.window_interaction.is_some()
    {
        app.state::<desktop_runtime::DesktopState>()
            .set_patrol_config(updated.patrol_config());
    }
    Ok(updated)
}

#[tauri::command]
fn cmd_get_settings(
    window: tauri::WebviewWindow,
    store: tauri::State<'_, SettingsStore>,
) -> Result<AppSettings, String> {
    if !matches!(window.label(), "main" | "chat") {
        return Err("当前窗口无权读取配置".into());
    }
    store.load_settings()
}

#[tauri::command]
fn cmd_save_settings(
    window: tauri::WebviewWindow,
    app: tauri::AppHandle,
    settings: SettingsPatch,
    store: tauri::State<'_, SettingsStore>,
) -> Result<AppSettings, String> {
    if !matches!(window.label(), "main" | "chat") {
        return Err("当前窗口无权修改配置".into());
    }
    apply_settings(&app, &store, &settings)
}

#[tauri::command(rename_all = "snake_case")]
fn cmd_set_variant(
    window: tauri::WebviewWindow,
    app: tauri::AppHandle,
    store: tauri::State<'_, SettingsStore>,
    humanoid_variant: HumanoidVariant,
) -> Result<AppSettings, String> {
    if !matches!(window.label(), "main" | "chat") {
        return Err("当前窗口无权切换角色外观".into());
    }
    apply_settings(
        &app,
        &store,
        &SettingsPatch {
            humanoid_variant: Some(humanoid_variant),
            ..Default::default()
        },
    )
}

fn debug_test_data_dir() -> Option<std::path::PathBuf> {
    #[cfg(debug_assertions)]
    {
        std::env::var_os("XIAOHEI_TEST_DATA_DIR")
            .map(std::path::PathBuf::from)
            .filter(|dir| dir.is_absolute())
    }
    #[cfg(not(debug_assertions))]
    {
        None
    }
}

struct DataDirectory(std::path::PathBuf);
fn main() {
    tauri::Builder::default()
        // 单实例插件必须最先注册：重复启动时不再多开桌宠，而是唤出已运行实例的聊天窗口。
        .plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| {
            // 这个回调跑在主线程上，直接新建窗口在 Windows 里会卡死，放到异步里开
            let app = app.clone();
            tauri::async_runtime::spawn(async move {
                let _ = ui_windows::open_chat(&app);
            });
        }))
        .plugin(tauri_plugin_global_shortcut::Builder::new().build())
        .setup(|app| {
            // 仅在开发调试构建允许隔离测试目录，防止 Release 环境下环境变量劫持数据路径。
            let app_data_dir = match debug_test_data_dir() {
                Some(dir) => dir,
                None => app.path().app_data_dir()?,
            };
            app.manage(DataDirectory(app_data_dir.clone()));
            std::fs::create_dir_all(&app_data_dir)?;
            diagnostics::install_panic_hook(app_data_dir.clone());
            app.manage(animations::AnimationLibrary::new(
                app_data_dir.join("animations"),
            ));
            let store =
                SettingsStore::open(app_data_dir.join("xiaohei.db")).map_err(io::Error::other)?;
            let initial = store.load_settings().map_err(io::Error::other)?;
            app.manage(store);
            app.manage(cloud::CloudState::open(&app_data_dir).map_err(io::Error::other)?);
            app.manage(ui_windows::ChatInput::default());
            app.manage(office::OfficeState::new(app_data_dir.clone()));
            app.manage(presence::Presence::default());
            desktop_icons::start();
            let hitboxes = win_platform::HitboxState::default();
            app.manage(hitboxes.clone());
            let overlay = win_platform::OverlayState::new(initial.fullscreen_mode);
            app.manage(overlay.clone());
            app.manage(desktop_runtime::DesktopState::new(
                initial.pet_scale,
                initial.patrol_config(),
            ));

            let window = app
                .get_webview_window("main")
                .ok_or_else(|| io::Error::other("main window missing"))?;
            if let Some(monitor) = window.primary_monitor()? {
                win_platform::place_in_corner(&window, &monitor)?;
            }
            let tray_state = tray::setup_tray(app.handle(), initial.humanoid_variant)?;
            app.manage(tray_state);

            // 开发版的程序位置是临时的，只有正式版才去改开机启动的路径
            if !cfg!(debug_assertions) {
                shell_preferences::repair_autostart();
            }
            sensors::start(app.handle().clone());
            shortcuts::register(app.handle())?;
            win_platform::start_platform_loop(app.handle().clone(), hitboxes, overlay)?;
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            cmd_get_settings,
            presence::cmd_presence_status,
            presence::cmd_set_focus,
            presence::cmd_watch_targets,
            presence::cmd_watch_control,
            presence::cmd_watch_frame,
            presence::cmd_watch_comment,
            shell_preferences::cmd_get_autostart,
            shell_preferences::cmd_set_autostart,
            shell_preferences::cmd_open_external_url,
            wheel::cmd_forward_wheel,
            tray::cmd_pet_menu_action,
            shortcuts::cmd_set_shortcut,
            ui_windows::cmd_open_preferences,
            cmd_save_settings,
            cmd_set_variant,
            office::office_open,
            office::office_pick_folder,
            office::office_check_binary_status,
            office::office_status,
            office::office_get_provider,
            office::office_save_provider,
            office::office_test_provider,
            office::office_connect,
            office::office_create_session,
            office::office_view_session,
            office::office_send,
            office::office_set_trust,
            office::office_set_ambient,
            office::office_approve,
            office::office_answer,
            office::office_cancel,
            office::local_tools::office_local_overview,
            office::local_tools::office_local_search,
            office::local_tools::office_local_organize_preview,
            office::local_tools::office_local_organize_apply,
            office::local_tools::office_local_organize_undo_info,
            office::local_tools::office_local_organize_undo,
            office::local_tools::office_open_workspace_item,
            cloud::cmd_cloud_status,
            cloud::cmd_cloud_configure,
            cloud::cmd_chat_send,
            cloud::cmd_chat_cancel,
            cloud::cmd_cloud_test_connection,
            cloud::cmd_chat_execute_intent,
            tray::cmd_office_badge,
            cloud::cmd_chat_history,
            cloud::cmd_chat_conversations,
            cloud::cmd_search_chat_conversations,
            cloud::cmd_rename_chat_conversation,
            cloud::cmd_delete_chat_conversation,
            cloud::cmd_chat_memories,
            cloud::cmd_save_chat_memory,
            cloud::cmd_delete_chat_memory,
            cloud::cmd_ambient_plan,
            sensors::cmd_desktop_context,
            sensors::cmd_input_idle,
            sensors::cmd_read_clipboard,
            capture::cmd_desktop_monitors,
            capture::cmd_capture_desktop,
            shortcuts::cmd_shortcut_status,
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
            desktop_runtime::cmd_desktop_autonomy,
            win_platform::cmd_begin_window_drag,
            win_platform::cmd_update_hitboxes,
            win_platform::cmd_adjust_system_volume,
            win_platform::cmd_double_click_ms,
            ui_windows::cmd_welcome_pending,
            ui_windows::cmd_welcome_shown,
            tray::cmd_tray_pomodoro,
            tray::cmd_tray_rest,
            animations::cmd_list_custom_animations,
            animations::cmd_read_custom_animation,
            animations::cmd_open_animations_dir,
            diagnostics::cmd_open_log_dir
        ])
        .on_window_event(|window, event| {
            if window.label() == "chat" && matches!(event, tauri::WindowEvent::Destroyed) {
                cloud::cancel_chat(&window.state::<cloud::CloudState>());
            }
            // 点过小黑再按 Alt+F4、或者安装包请它让位时，关掉的是桌宠窗口。
            // 桌宠窗口没了就再也叫不回来，所以整个退出，不留一个只剩托盘的空壳。
            if window.label() == "main"
                && matches!(event, tauri::WindowEvent::CloseRequested { .. })
            {
                window.app_handle().exit(0);
            }
        })
        .build(tauri::generate_context!())
        .expect("error while building tauri application")
        .run(|app, event| {
            if matches!(event, tauri::RunEvent::Exit) {
                sensors::stop();
                desktop_icons::stop();
                office::shutdown(app);
            }
        });
}
