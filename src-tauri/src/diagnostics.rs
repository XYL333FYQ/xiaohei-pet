//! 轻量诊断：崩溃日志与“打开日志目录”入口。
//!
//! Release 构建使用 `windows_subsystem = "windows"`，panic 信息不会出现在任何控制台；
//! 这里把 panic 追加写入应用数据目录下的 `crash.log`，便于用户反馈问题时提供。

use std::fs::{self, OpenOptions};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};
use tauri::WebviewWindow;

/// 单个崩溃日志文件的体积上限，超过后下次写入前先清空，避免无限增长。
const MAX_CRASH_LOG_BYTES: u64 = 512 * 1024;

fn crash_log_path(data_dir: &Path) -> PathBuf {
    data_dir.join("crash.log")
}

/// 把一条崩溃记录追加到日志文件，超过体积上限时先重置。
fn append_crash_report(path: &Path, report: &str) -> std::io::Result<()> {
    if fs::metadata(path).is_ok_and(|m| m.len() > MAX_CRASH_LOG_BYTES) {
        fs::remove_file(path)?;
    }
    let mut file = OpenOptions::new().create(true).append(true).open(path)?;
    file.write_all(report.as_bytes())
}

fn format_panic_report(info: &std::panic::PanicHookInfo<'_>, unix_secs: u64) -> String {
    let payload = info
        .payload()
        .downcast_ref::<&str>()
        .map(|s| (*s).to_string())
        .or_else(|| info.payload().downcast_ref::<String>().cloned())
        .unwrap_or_else(|| "<非字符串 panic 载荷>".into());
    let location = info
        .location()
        .map_or_else(|| "<未知位置>".into(), |l| format!("{}:{}", l.file(), l.line()));
    format!(
        "[unix_time={unix_secs}] xiaohei-pet v{} panic at {location}: {payload}\n",
        env!("CARGO_PKG_VERSION")
    )
}

/// 安装 panic 钩子：先写崩溃日志，再调用原有钩子（保持调试构建的控制台输出）。
pub fn install_panic_hook(data_dir: PathBuf) {
    let previous = std::panic::take_hook();
    std::panic::set_hook(Box::new(move |info| {
        let secs = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map_or(0, |d| d.as_secs());
        let _ = append_crash_report(&crash_log_path(&data_dir), &format_panic_report(info, secs));
        previous(info);
    }));
}

/// 在资源管理器中打开应用数据目录（含 `crash.log` 与办公 Crush 日志），仅限聊天/设置窗口。
#[tauri::command]
pub fn cmd_open_log_dir(
    window: WebviewWindow,
    data_dir: tauri::State<'_, crate::DataDirectory>,
) -> Result<String, String> {
    if window.label() != "chat" {
        return Err("请在设置窗口里打开日志文件夹".into());
    }
    let dir = data_dir.0.clone();
    fs::create_dir_all(&dir).map_err(|e| format!("没能创建日志文件夹：{e}"))?;
    #[cfg(target_os = "windows")]
    {
        let explorer = std::env::var_os("SystemRoot")
            .map(PathBuf::from)
            .filter(|root| root.is_absolute())
            .map(|root| root.join("explorer.exe"))
            .filter(|exe| exe.is_file())
            .unwrap_or_else(|| PathBuf::from(r"C:\Windows\explorer.exe"));
        std::process::Command::new(explorer)
            .arg(&dir)
            .spawn()
            .map_err(|e| format!("无法打开日志文件夹：{e}"))?;
    }
    Ok(dir.to_string_lossy().into_owned())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn scratch(tag: &str) -> PathBuf {
        let unique = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map_or(0, |d| d.as_nanos());
        let dir = std::env::temp_dir().join(format!("xiaohei-diag-{tag}-{unique}"));
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn appends_reports_and_resets_oversized_log() {
        let dir = scratch("append");
        let path = crash_log_path(&dir);

        append_crash_report(&path, "first\n").unwrap();
        append_crash_report(&path, "second\n").unwrap();
        assert_eq!(fs::read_to_string(&path).unwrap(), "first\nsecond\n");

        fs::write(&path, vec![b'x'; (MAX_CRASH_LOG_BYTES + 1) as usize]).unwrap();
        append_crash_report(&path, "fresh\n").unwrap();
        assert_eq!(fs::read_to_string(&path).unwrap(), "fresh\n");

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn panic_hook_writes_message_and_location() {
        let dir = scratch("hook");
        install_panic_hook(dir.clone());
        let _ = std::panic::catch_unwind(|| panic!("diagnostics-test-boom"));
        // 恢复默认钩子，避免影响同进程内其他测试
        let _ = std::panic::take_hook();

        let log = fs::read_to_string(crash_log_path(&dir)).unwrap();
        assert!(log.contains("diagnostics-test-boom"), "{log}");
        assert!(log.contains("diagnostics.rs"), "{log}");

        let _ = fs::remove_dir_all(&dir);
    }
}
