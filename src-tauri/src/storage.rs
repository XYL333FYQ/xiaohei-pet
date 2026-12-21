use crate::desktop_world::{PatrolConfig, RoamFrequency, RoamRange};
use rusqlite::{params, Connection};
use serde::{Deserialize, Serialize};
use std::{path::Path, sync::Mutex};

const MIN_PET_SCALE: f32 = 0.5;
/// 小黑窗口是 360×440，145% 已经顶满；以前滑块能拉到 250%，但 145% 以上看起来一样大。
const MAX_PET_SCALE: f32 = 1.45;

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum HumanoidVariant {
    #[default]
    Black,
    White,
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum FullscreenMode {
    #[default]
    Hide,
    CornerMini,
    Keep,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct AppSettings {
    pub humanoid_variant: HumanoidVariant,
    pub fullscreen_mode: FullscreenMode,
    pub pet_scale: f32,
    pub roam_range: RoamRange,
    pub roam_frequency: RoamFrequency,
    pub window_interaction: bool,
}

impl AppSettings {
    pub fn patrol_config(&self) -> PatrolConfig {
        PatrolConfig {
            roam_range: self.roam_range,
            roam_frequency: self.roam_frequency,
            window_interaction: self.window_interaction,
        }
    }
}

impl Default for AppSettings {
    fn default() -> Self {
        Self {
            humanoid_variant: HumanoidVariant::Black,
            fullscreen_mode: FullscreenMode::Hide,
            pet_scale: 1.0,
            // 默认就是“安静伴读”：留在附近、2~4 分钟才动一次、不爬窗
            roam_range: RoamRange::Compact,
            roam_frequency: RoamFrequency::Low,
            window_interaction: false,
        }
    }
}

#[derive(Debug, Default, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct SettingsPatch {
    pub humanoid_variant: Option<HumanoidVariant>,
    pub fullscreen_mode: Option<FullscreenMode>,
    pub pet_scale: Option<f32>,
    pub roam_range: Option<RoamRange>,
    pub roam_frequency: Option<RoamFrequency>,
    pub window_interaction: Option<bool>,
}

/// 设置读写失败给用户看的话；技术细节只打到日志里。
fn settings_error(e: rusqlite::Error) -> String {
    eprintln!("[settings] {e}");
    if matches!(
        e.sqlite_error_code(),
        Some(rusqlite::ErrorCode::DatabaseBusy | rusqlite::ErrorCode::DatabaseLocked)
    ) {
        "设置文件正忙，请稍后再试".into()
    } else {
        "设置没能保存或读取，请稍后再试".into()
    }
}

pub struct SettingsStore {
    conn: Mutex<Connection>,
}

impl SettingsStore {
    pub fn open(path: impl AsRef<Path>) -> Result<Self, String> {
        let conn = Connection::open(path).map_err(|e| format!("打不开小黑的设置文件：{e}"))?;
        conn.execute_batch(
            "PRAGMA busy_timeout = 3000;
             PRAGMA journal_mode = WAL;
             CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
             DELETE FROM settings WHERE key IN ('form_mode', 'auto_return_delay_sec');",
        )
        .map_err(|e| format!("小黑的设置文件初始化失败：{e}"))?;
        Ok(Self {
            conn: Mutex::new(conn),
        })
    }

    fn load(conn: &Connection) -> rusqlite::Result<AppSettings> {
        let mut result = AppSettings::default();
        let mut stmt = conn.prepare("SELECT key, value FROM settings WHERE key IN ('humanoid_variant','fullscreen_mode','pet_scale','roam_range','roam_frequency','window_interaction')")?;
        let rows = stmt.query_map([], |row| {
            Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
        })?;
        for row in rows {
            let (key, value) = row?;
            match (key.as_str(), value.as_str()) {
                ("humanoid_variant", "white") => result.humanoid_variant = HumanoidVariant::White,
                ("fullscreen_mode", "keep") => result.fullscreen_mode = FullscreenMode::Keep,
                ("fullscreen_mode", "corner_mini") => {
                    result.fullscreen_mode = FullscreenMode::CornerMini
                }
                ("pet_scale", value) => {
                    if let Ok(scale) = value.parse::<f32>() {
                        if scale.is_finite() {
                            result.pet_scale = scale.clamp(MIN_PET_SCALE, MAX_PET_SCALE);
                        }
                    }
                }
                ("roam_range", "compact") => result.roam_range = RoamRange::Compact,
                ("roam_range", "normal") => result.roam_range = RoamRange::Normal,
                ("roam_range", "wide") => result.roam_range = RoamRange::Wide,
                ("roam_frequency", "low") => result.roam_frequency = RoamFrequency::Low,
                ("roam_frequency", "medium") => result.roam_frequency = RoamFrequency::Medium,
                ("roam_frequency", "high") => result.roam_frequency = RoamFrequency::High,
                ("window_interaction", "false") => result.window_interaction = false,
                ("window_interaction", "true") => result.window_interaction = true,
                _ => {}
            }
        }
        Ok(result)
    }

    pub fn load_settings(&self) -> Result<AppSettings, String> {
        // 别的线程写设置时崩了也不要让设置从此再也读不出来：锁中毒时照样拿到连接
        let conn = self.conn.lock().unwrap_or_else(|e| e.into_inner());
        Self::load(&conn).map_err(settings_error)
    }

    pub fn update(&self, patch: &SettingsPatch) -> Result<AppSettings, String> {
        let mut conn = self.conn.lock().unwrap_or_else(|e| e.into_inner());
        let tx = conn.transaction().map_err(settings_error)?;
        let write = |key: &str, value: &str| {
            tx.execute(
                "INSERT INTO settings (key,value) VALUES (?1,?2) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
                params![key, value],
            ).map_err(settings_error)
        };
        if let Some(variant) = patch.humanoid_variant {
            write(
                "humanoid_variant",
                match variant {
                    HumanoidVariant::Black => "black",
                    HumanoidVariant::White => "white",
                },
            )?;
        }
        if let Some(mode) = patch.fullscreen_mode {
            write(
                "fullscreen_mode",
                match mode {
                    FullscreenMode::Hide => "hide",
                    FullscreenMode::CornerMini => "corner_mini",
                    FullscreenMode::Keep => "keep",
                },
            )?;
        }
        if let Some(scale) = patch.pet_scale {
            if !scale.is_finite() {
                return Err("角色大小的数值无效".to_string());
            }
            write(
                "pet_scale",
                &scale.clamp(MIN_PET_SCALE, MAX_PET_SCALE).to_string(),
            )?;
        }
        if let Some(range) = patch.roam_range {
            write(
                "roam_range",
                match range {
                    RoamRange::Compact => "compact",
                    RoamRange::Normal => "normal",
                    RoamRange::Wide => "wide",
                },
            )?;
        }
        if let Some(freq) = patch.roam_frequency {
            write(
                "roam_frequency",
                match freq {
                    RoamFrequency::Low => "low",
                    RoamFrequency::Medium => "medium",
                    RoamFrequency::High => "high",
                },
            )?;
        }
        if let Some(interact) = patch.window_interaction {
            write("window_interaction", if interact { "true" } else { "false" })?;
        }
        let settings = Self::load(&tx).map_err(settings_error)?;
        tx.commit().map_err(settings_error)?;
        Ok(settings)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicU32, Ordering};

    #[test]
    fn legacy_databases_migrate_idempotently_without_losing_preferences() {
        static DB_SEQ: AtomicU32 = AtomicU32::new(0);
        for mode in ["auto", "cat_only", "humanoid_only"] {
            let path = std::env::temp_dir().join(format!(
                "xiaohei-legacy-{}-{}.db",
                std::process::id(),
                DB_SEQ.fetch_add(1, Ordering::Relaxed)
            ));
            {
                let conn = Connection::open(&path).unwrap();
                conn.execute_batch("CREATE TABLE settings(key TEXT PRIMARY KEY,value TEXT NOT NULL); INSERT INTO settings VALUES ('auto_return_delay_sec','15'),('humanoid_variant','white'),('pet_scale','1.4'),('fullscreen_mode','corner_mini'),('future_setting','keep');").unwrap();
                conn.execute("INSERT INTO settings VALUES ('form_mode', ?1)", [mode])
                    .unwrap();
            }
            for _ in 0..2 {
                let store = SettingsStore::open(&path).unwrap();
                let settings = store.load_settings().unwrap();
                assert_eq!(settings.humanoid_variant, HumanoidVariant::White);
                assert_eq!(settings.pet_scale, 1.4);
                assert_eq!(settings.fullscreen_mode, FullscreenMode::CornerMini);
                let conn = store.conn.lock().unwrap();
                let left: i32 = conn
                    .query_row("SELECT COUNT(*) FROM settings", [], |r| r.get(0))
                    .unwrap();
                assert_eq!(left, 4);
                assert!(conn
                    .query_row(
                        "SELECT 1 FROM settings WHERE key='future_setting'",
                        [],
                        |_| Ok(())
                    )
                    .is_ok());
            }
            std::fs::remove_file(&path).unwrap();
        }
    }

    #[test]
    fn fresh_and_corrupt_settings_load_valid_defaults() {
        let store = SettingsStore::open(":memory:").unwrap();
        assert_eq!(
            serde_json::to_value(store.load_settings().unwrap()).unwrap(),
            serde_json::json!({
                "humanoid_variant": "black",
                "fullscreen_mode": "hide",
                "pet_scale": 1.0,
                "roam_range": "compact",
                "roam_frequency": "low",
                "window_interaction": false,
            })
        );
        store.conn.lock().unwrap().execute_batch("INSERT INTO settings VALUES ('humanoid_variant','blue'),('pet_scale','NaN'),('fullscreen_mode','zoom'),('roam_range','galaxy'),('roam_frequency','turbo'),('window_interaction','maybe')").unwrap();
        assert_eq!(store.load_settings().unwrap(), AppSettings::default());
    }

    #[test]
    fn patch_merges_only_requested_fields_and_clamps_scale() {
        let store = SettingsStore::open(":memory:").unwrap();
        store
            .update(&SettingsPatch {
                humanoid_variant: Some(HumanoidVariant::White),
                ..Default::default()
            })
            .unwrap();
        let result = store
            .update(&SettingsPatch {
                fullscreen_mode: Some(FullscreenMode::Keep),
                pet_scale: Some(9.0),
                roam_range: Some(RoamRange::Wide),
                roam_frequency: Some(RoamFrequency::High),
                window_interaction: Some(false),
                ..Default::default()
            })
            .unwrap();
        assert_eq!(
            result,
            AppSettings {
                humanoid_variant: HumanoidVariant::White,
                fullscreen_mode: FullscreenMode::Keep,
                pet_scale: 1.45,
                roam_range: RoamRange::Wide,
                roam_frequency: RoamFrequency::High,
                window_interaction: false,
            }
        );
        assert_eq!(
            store
                .update(&SettingsPatch {
                    pet_scale: Some(0.1),
                    ..Default::default()
                })
                .unwrap()
                .pet_scale,
            0.5
        );
    }

    #[test]
    fn explicitly_saved_middle_values_survive_new_quiet_defaults() {
        // 默认改成安静档后，以前主动选过“日常”档的人不能被悄悄改回安静
        let store = SettingsStore::open(":memory:").unwrap();
        let saved = store
            .update(&SettingsPatch {
                roam_range: Some(RoamRange::Normal),
                roam_frequency: Some(RoamFrequency::Medium),
                window_interaction: Some(true),
                ..Default::default()
            })
            .unwrap();
        assert_eq!(saved.roam_range, RoamRange::Normal);
        assert_eq!(saved.roam_frequency, RoamFrequency::Medium);
        assert!(saved.window_interaction);
        assert_eq!(store.load_settings().unwrap(), saved);
    }

    #[test]
    fn settings_keep_working_after_a_panic_while_saving_and_errors_are_chinese() {
        let store = SettingsStore::open(":memory:").unwrap();
        let poisoned = std::thread::scope(|scope| {
            scope
                .spawn(|| {
                    let _guard = store.conn.lock().unwrap();
                    panic!("模拟写设置时崩溃");
                })
                .join()
        });
        assert!(poisoned.is_err() && store.conn.is_poisoned());
        assert_eq!(store.load_settings().unwrap(), AppSettings::default());
        let saved = store
            .update(&SettingsPatch {
                humanoid_variant: Some(HumanoidVariant::White),
                ..Default::default()
            })
            .unwrap();
        assert_eq!(saved.humanoid_variant, HumanoidVariant::White);
        let err = store
            .update(&SettingsPatch {
                pet_scale: Some(f32::INFINITY),
                ..Default::default()
            })
            .unwrap_err();
        assert!(!err.is_ascii(), "{err}");
    }

    #[test]
    fn invalid_patch_preserves_preceding_fields() {
        let store = SettingsStore::open(":memory:").unwrap();
        assert!(store
            .update(&SettingsPatch {
                humanoid_variant: Some(HumanoidVariant::White),
                pet_scale: Some(f32::NAN),
                ..Default::default()
            })
            .is_err());
        assert_eq!(store.load_settings().unwrap(), AppSettings::default());
        assert!(
            serde_json::from_str::<SettingsPatch>(r#"{"humanoid_variant":"invalid"}"#).is_err()
        );
    }
}
