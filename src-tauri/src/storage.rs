use rusqlite::{params, Connection};
use serde::{Deserialize, Serialize};
use std::path::Path;
use std::sync::Mutex;

const VALID_FORM_MODES: &[&str] = &["auto", "cat_only", "humanoid_only"];
const VALID_HUMANOID_VARIANTS: &[&str] = &["black", "white"];
const VALID_FULLSCREEN_MODES: &[&str] = &["hide", "corner_mini", "keep"];

const MIN_AUTO_RETURN_DELAY_SEC: u32 = 1;
const MAX_AUTO_RETURN_DELAY_SEC: u32 = 3600;
const MIN_PET_SCALE: f32 = 0.5;
const MAX_PET_SCALE: f32 = 2.5;

const KEY_FORM_MODE: &str = "form_mode";
const KEY_HUMANOID_VARIANT: &str = "humanoid_variant";
const KEY_AUTO_RETURN_DELAY_SEC: &str = "auto_return_delay_sec";
const KEY_FULLSCREEN_MODE: &str = "fullscreen_mode";
const KEY_PET_SCALE: &str = "pet_scale";

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(default)]
pub struct AppSettings {
    pub form_mode: String,
    pub humanoid_variant: String,
    pub auto_return_delay_sec: u32,
    pub fullscreen_mode: String,
    pub pet_scale: f32,
}

impl Default for AppSettings {
    fn default() -> Self {
        Self {
            form_mode: "auto".to_string(),
            humanoid_variant: "black".to_string(),
            auto_return_delay_sec: 45,
            fullscreen_mode: "hide".to_string(),
            pet_scale: 1.0,
        }
    }
}

fn validate_enum<'a>(field: &str, value: &'a str, allowed: &[&str]) -> Result<&'a str, String> {
    if allowed.contains(&value) {
        Ok(value)
    } else {
        Err(format!("invalid {field}: {value}"))
    }
}

fn normalize_for_save(settings: &AppSettings) -> Result<AppSettings, String> {
    let form_mode = validate_enum("form_mode", &settings.form_mode, VALID_FORM_MODES)?;
    let humanoid_variant = validate_enum(
        "humanoid_variant",
        &settings.humanoid_variant,
        VALID_HUMANOID_VARIANTS,
    )?;
    let fullscreen_mode = validate_enum(
        "fullscreen_mode",
        &settings.fullscreen_mode,
        VALID_FULLSCREEN_MODES,
    )?;

    if !settings.pet_scale.is_finite() {
        return Err("pet_scale must be a finite number".to_string());
    }

    Ok(AppSettings {
        form_mode: form_mode.to_string(),
        humanoid_variant: humanoid_variant.to_string(),
        auto_return_delay_sec: settings
            .auto_return_delay_sec
            .clamp(MIN_AUTO_RETURN_DELAY_SEC, MAX_AUTO_RETURN_DELAY_SEC),
        fullscreen_mode: fullscreen_mode.to_string(),
        pet_scale: settings.pet_scale.clamp(MIN_PET_SCALE, MAX_PET_SCALE),
    })
}

fn sanitize_loaded(raw: AppSettings) -> AppSettings {
    let defaults = AppSettings::default();
    let form_mode = if VALID_FORM_MODES.contains(&raw.form_mode.as_str()) {
        raw.form_mode
    } else {
        defaults.form_mode
    };
    let humanoid_variant = if VALID_HUMANOID_VARIANTS.contains(&raw.humanoid_variant.as_str()) {
        raw.humanoid_variant
    } else {
        defaults.humanoid_variant
    };
    let fullscreen_mode = if VALID_FULLSCREEN_MODES.contains(&raw.fullscreen_mode.as_str()) {
        raw.fullscreen_mode
    } else {
        defaults.fullscreen_mode
    };
    let pet_scale = if raw.pet_scale.is_finite() {
        raw.pet_scale.clamp(MIN_PET_SCALE, MAX_PET_SCALE)
    } else {
        defaults.pet_scale
    };

    AppSettings {
        form_mode,
        humanoid_variant,
        auto_return_delay_sec: raw
            .auto_return_delay_sec
            .clamp(MIN_AUTO_RETURN_DELAY_SEC, MAX_AUTO_RETURN_DELAY_SEC),
        fullscreen_mode,
        pet_scale,
    }
}

pub struct SettingsStore {
    conn: Mutex<Connection>,
}

impl SettingsStore {
    pub fn open(path: impl AsRef<Path>) -> Result<Self, String> {
        let path_ref = path.as_ref();
        if let Some(parent) = path_ref.parent() {
            if !parent.as_os_str().is_empty() {
                std::fs::create_dir_all(parent)
                    .map_err(|e| format!("failed to create settings dir: {e}"))?;
            }
        }

        let conn =
            Connection::open(path_ref).map_err(|e| format!("failed to open settings db: {e}"))?;
        let _: Result<String, _> = conn.query_row("PRAGMA journal_mode = WAL;", [], |r| r.get(0));
        conn.execute_batch(
            "PRAGMA busy_timeout = 3000;
             CREATE TABLE IF NOT EXISTS settings (
                 key TEXT PRIMARY KEY,
                 value TEXT NOT NULL
             );",
        )
        .map_err(|e| format!("failed to initialize settings schema: {e}"))?;

        Ok(Self {
            conn: Mutex::new(conn),
        })
    }

    pub fn load_settings(&self) -> Result<AppSettings, String> {
        let conn = self
            .conn
            .lock()
            .map_err(|_| "settings mutex poisoned".to_string())?;
        Self::load_with_conn(&conn)
    }

    pub fn save_settings(&self, settings: &AppSettings) -> Result<(), String> {
        let normalized = normalize_for_save(settings)?;
        let mut conn = self
            .conn
            .lock()
            .map_err(|_| "settings mutex poisoned".to_string())?;
        Self::save_with_conn(&mut conn, &normalized)
    }

    pub fn set_form(&self, form_mode: &str, humanoid_variant: &str) -> Result<AppSettings, String> {
        validate_enum("form_mode", form_mode, VALID_FORM_MODES)?;
        validate_enum(
            "humanoid_variant",
            humanoid_variant,
            VALID_HUMANOID_VARIANTS,
        )?;

        let mut conn = self
            .conn
            .lock()
            .map_err(|_| "settings mutex poisoned".to_string())?;
        let mut current = Self::load_with_conn(&conn)?;
        current.form_mode = form_mode.to_string();
        current.humanoid_variant = humanoid_variant.to_string();
        let normalized = normalize_for_save(&current)?;
        Self::save_with_conn(&mut conn, &normalized)?;
        Ok(normalized)
    }

    fn load_with_conn(conn: &Connection) -> Result<AppSettings, String> {
        let mut settings = AppSettings::default();
        let mut stmt = conn
            .prepare("SELECT key, value FROM settings")
            .map_err(|e| format!("failed to prepare settings query: {e}"))?;
        let rows = stmt
            .query_map([], |row| {
                let key: String = row.get(0)?;
                let value: String = row.get(1)?;
                Ok((key, value))
            })
            .map_err(|e| format!("failed to query settings: {e}"))?;

        for row_res in rows {
            let (key, value) = row_res.map_err(|e| format!("failed to read settings row: {e}"))?;
            match key.as_str() {
                KEY_FORM_MODE => settings.form_mode = value,
                KEY_HUMANOID_VARIANT => settings.humanoid_variant = value,
                KEY_AUTO_RETURN_DELAY_SEC => {
                    if let Ok(parsed) = value.parse::<u32>() {
                        settings.auto_return_delay_sec = parsed;
                    }
                }
                KEY_FULLSCREEN_MODE => settings.fullscreen_mode = value,
                KEY_PET_SCALE => {
                    if let Ok(parsed) = value.parse::<f32>() {
                        settings.pet_scale = parsed;
                    }
                }
                _ => {}
            }
        }

        Ok(sanitize_loaded(settings))
    }

    fn save_with_conn(conn: &mut Connection, settings: &AppSettings) -> Result<(), String> {
        let tx = conn
            .transaction()
            .map_err(|e| format!("failed to start settings transaction: {e}"))?;

        let delay_str = settings.auto_return_delay_sec.to_string();
        let scale_str = settings.pet_scale.to_string();
        let entries = [
            (KEY_FORM_MODE, settings.form_mode.as_str()),
            (KEY_HUMANOID_VARIANT, settings.humanoid_variant.as_str()),
            (KEY_AUTO_RETURN_DELAY_SEC, delay_str.as_str()),
            (KEY_FULLSCREEN_MODE, settings.fullscreen_mode.as_str()),
            (KEY_PET_SCALE, scale_str.as_str()),
        ];

        {
            let mut stmt = tx
                .prepare(
                    "INSERT INTO settings (key, value) VALUES (?1, ?2)
                     ON CONFLICT(key) DO UPDATE SET value = excluded.value",
                )
                .map_err(|e| format!("failed to prepare settings upsert: {e}"))?;

            for (key, value) in entries {
                stmt.execute(params![key, value])
                    .map_err(|e| format!("failed to upsert setting '{key}': {e}"))?;
            }
        }

        tx.commit()
            .map_err(|e| format!("failed to commit settings transaction: {e}"))?;
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::PathBuf;
    use std::sync::atomic::{AtomicU64, Ordering};

    static TEST_COUNTER: AtomicU64 = AtomicU64::new(0);

    struct TempDbPath {
        dir: PathBuf,
        db_path: PathBuf,
    }

    impl TempDbPath {
        fn new(name: &str) -> Self {
            let seq = TEST_COUNTER.fetch_add(1, Ordering::Relaxed);
            let dir = std::env::temp_dir().join(format!(
                "xiaohei_pet_test_{}_{}_{}",
                name,
                std::process::id(),
                seq
            ));
            let _ = std::fs::remove_dir_all(&dir);
            std::fs::create_dir_all(&dir).expect("create temp test dir");
            let db_path = dir.join("settings.db");
            Self { dir, db_path }
        }
    }

    impl Drop for TempDbPath {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.dir);
        }
    }

    #[test]
    fn opens_empty_db_with_expected_defaults() {
        let temp = TempDbPath::new("defaults");
        let store = SettingsStore::open(&temp.db_path).expect("open fresh store");
        let loaded = store.load_settings().expect("load default settings");

        assert_eq!(loaded.form_mode, "auto");
        assert_eq!(loaded.humanoid_variant, "black");
        assert_eq!(loaded.auto_return_delay_sec, 45);
        assert_eq!(loaded.fullscreen_mode, "hide");
        assert!((loaded.pet_scale - 1.0).abs() < f32::EPSILON);
    }

    #[test]
    fn saves_and_reloads_settings_across_reopen() {
        let temp = TempDbPath::new("persist");
        {
            let store = SettingsStore::open(&temp.db_path).expect("open store for save");
            let updated = AppSettings {
                form_mode: "humanoid_only".to_string(),
                humanoid_variant: "white".to_string(),
                auto_return_delay_sec: 120,
                fullscreen_mode: "corner_mini".to_string(),
                pet_scale: 1.5,
            };
            store.save_settings(&updated).expect("save settings");
        }

        let reopened = SettingsStore::open(&temp.db_path).expect("reopen store");
        let loaded = reopened.load_settings().expect("load persisted settings");
        assert_eq!(loaded.form_mode, "humanoid_only");
        assert_eq!(loaded.humanoid_variant, "white");
        assert_eq!(loaded.auto_return_delay_sec, 120);
        assert_eq!(loaded.fullscreen_mode, "corner_mini");
        assert!((loaded.pet_scale - 1.5).abs() < f32::EPSILON);
    }

    #[test]
    fn set_form_updates_form_fields_while_preserving_other_settings() {
        let temp = TempDbPath::new("set_form");
        let store = SettingsStore::open(&temp.db_path).expect("open store");
        let initial = AppSettings {
            form_mode: "auto".to_string(),
            humanoid_variant: "black".to_string(),
            auto_return_delay_sec: 15,
            fullscreen_mode: "keep".to_string(),
            pet_scale: 1.25,
        };
        store.save_settings(&initial).expect("save initial settings");

        let updated = store
            .set_form("cat_only", "white")
            .expect("set_form should succeed");
        assert_eq!(updated.form_mode, "cat_only");
        assert_eq!(updated.humanoid_variant, "white");
        assert_eq!(updated.auto_return_delay_sec, 15);
        assert_eq!(updated.fullscreen_mode, "keep");
        assert!((updated.pet_scale - 1.25).abs() < f32::EPSILON);

        drop(store);
        let reopened = SettingsStore::open(&temp.db_path).expect("reopen store");
        let loaded = reopened.load_settings().expect("load after set_form");
        assert_eq!(loaded, updated);
    }

    #[test]
    fn rejects_invalid_enum_and_non_finite_scale_and_clamps_numeric_bounds() {
        let temp = TempDbPath::new("validation");
        let store = SettingsStore::open(&temp.db_path).expect("open store");

        let bad_form = AppSettings {
            form_mode: "invalid_mode".to_string(),
            ..AppSettings::default()
        };
        assert!(store.save_settings(&bad_form).is_err());

        let bad_variant = AppSettings {
            humanoid_variant: "blue".to_string(),
            ..AppSettings::default()
        };
        assert!(store.save_settings(&bad_variant).is_err());

        let bad_fullscreen = AppSettings {
            fullscreen_mode: "stretch".to_string(),
            ..AppSettings::default()
        };
        assert!(store.save_settings(&bad_fullscreen).is_err());

        let bad_scale = AppSettings {
            pet_scale: f32::NAN,
            ..AppSettings::default()
        };
        assert!(store.save_settings(&bad_scale).is_err());

        assert!(store.set_form("bad", "black").is_err());
        assert!(store.set_form("auto", "green").is_err());

        // Valid enums with out-of-bounds numeric fields should clamp cleanly
        let clamped_low = AppSettings {
            form_mode: "humanoid_only".to_string(),
            humanoid_variant: "white".to_string(),
            auto_return_delay_sec: 0,
            fullscreen_mode: "hide".to_string(),
            pet_scale: 0.1,
        };
        store
            .save_settings(&clamped_low)
            .expect("save clamped low values");
        let loaded_low = store.load_settings().expect("load clamped low");
        assert_eq!(loaded_low.auto_return_delay_sec, 1);
        assert!((loaded_low.pet_scale - 0.5).abs() < f32::EPSILON);

        let clamped_high = AppSettings {
            form_mode: "auto".to_string(),
            humanoid_variant: "black".to_string(),
            auto_return_delay_sec: 99_999,
            fullscreen_mode: "keep".to_string(),
            pet_scale: 9.0,
        };
        store
            .save_settings(&clamped_high)
            .expect("save clamped high values");
        let loaded_high = store.load_settings().expect("load clamped high");
        assert_eq!(loaded_high.auto_return_delay_sec, 3600);
        assert!((loaded_high.pet_scale - 2.5).abs() < f32::EPSILON);
    }

    #[test]
    fn corrupt_db_values_fallback_safely_on_load_and_json_contract_matches() {
        let temp = TempDbPath::new("corrupt_fallback");
        let store = SettingsStore::open(&temp.db_path).expect("open store");
        drop(store);

        let raw_conn = Connection::open(&temp.db_path).expect("open raw sqlite");
        raw_conn
            .execute(
                "INSERT INTO settings (key, value) VALUES ('form_mode', 'dragon'), ('pet_scale', 'NaN')",
                [],
            )
            .expect("insert corrupt rows");
        drop(raw_conn);

        let reopened = SettingsStore::open(&temp.db_path).expect("reopen store");
        let loaded = reopened.load_settings().expect("load corrupt fallback");
        assert_eq!(loaded.form_mode, "auto");
        assert!((loaded.pet_scale - 1.0).abs() < f32::EPSILON);

        let serialized = serde_json::to_value(&loaded).expect("serialize AppSettings");
        assert_eq!(serialized["form_mode"], "auto");
        assert_eq!(serialized["humanoid_variant"], "black");
        assert_eq!(serialized["auto_return_delay_sec"], 45);
        assert_eq!(serialized["fullscreen_mode"], "hide");
    }
}
