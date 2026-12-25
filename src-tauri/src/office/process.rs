use crate::office::CRUSH_VERSION;
use serde::Serialize;
use std::{
    fs,
    path::{Path, PathBuf},
};
use tauri::{AppHandle, Manager};
use tokio::process::Child;
use uuid::Uuid;

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BinaryStatus {
    pub ready: bool,
    pub version: String,
    pub path_hint: String,
    pub guide: String,
}

#[cfg(windows)]
pub(super) struct ProcessJob(isize);

#[cfg(not(windows))]
pub(super) struct ProcessJob;

#[cfg(windows)]
impl ProcessJob {
    pub(super) fn attach(child: &Child) -> Option<Self> {
        use windows::Win32::Foundation::{CloseHandle, HANDLE};
        use windows::Win32::System::JobObjects::{
            AssignProcessToJobObject, CreateJobObjectW, JobObjectExtendedLimitInformation,
            SetInformationJobObject, JOBOBJECT_EXTENDED_LIMIT_INFORMATION,
            JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
        };

        let raw = child.raw_handle()?;
        unsafe {
            let Ok(job) = CreateJobObjectW(None, None) else {
                return None;
            };
            let mut info = JOBOBJECT_EXTENDED_LIMIT_INFORMATION::default();
            info.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
            let ok_info = SetInformationJobObject(
                job,
                JobObjectExtendedLimitInformation,
                (&raw const info).cast(),
                std::mem::size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>() as u32,
            );
            if ok_info.is_err() || AssignProcessToJobObject(job, HANDLE(raw)).is_err() {
                let _ = CloseHandle(job);
                return None;
            }
            Some(Self(job.0 as isize))
        }
    }
}

#[cfg(windows)]
impl Drop for ProcessJob {
    fn drop(&mut self) {
        use windows::Win32::Foundation::{CloseHandle, HANDLE};
        if self.0 != 0 {
            unsafe {
                let _ = CloseHandle(HANDLE(self.0 as *mut _));
            }
        }
    }
}

#[cfg(not(windows))]
impl ProcessJob {
    pub(super) fn attach(_child: &Child) -> Option<Self> {
        None
    }
}

pub(super) fn binary(app: &AppHandle) -> Result<PathBuf, String> {
    let exe = std::env::current_exe().map_err(|e| e.to_string())?;
    let executable_dir = exe.parent().ok_or("找不到小黑的安装位置，请重新安装小黑")?;
    let bundled = executable_dir.join("crush.exe");
    let resources = app
        .path()
        .resource_dir()
        .ok()
        .map(|path| path.join("crush.exe"));
    let development =
        Path::new(env!("CARGO_MANIFEST_DIR")).join("binaries/crush-x86_64-pc-windows-msvc.exe");
    [Some(bundled), resources, Some(development)]
        .into_iter()
        .flatten()
        .find(|path| path.is_file())
        // 开发时缺这个文件：先运行 pnpm.cmd run prepare:crush（给用户看的话里不提命令）
        .ok_or_else(|| {
            "整理文件的组件还没装好，请重新安装小黑。左边的「离线小工具」不用联网，现在就能用。".into()
        })
}

pub(super) fn check_binary_status(app: &AppHandle) -> BinaryStatus {
    match binary(app) {
        Ok(path) => BinaryStatus {
            ready: true,
            version: CRUSH_VERSION.to_string(),
            path_hint: path
                .file_name()
                .and_then(|n| n.to_str())
                .unwrap_or("crush")
                .to_string(),
            guide: String::new(),
        },
        Err(msg) => BinaryStatus {
            ready: false,
            version: CRUSH_VERSION.to_string(),
            path_hint: String::new(),
            guide: msg,
        },
    }
}

pub(super) fn next_log_path(office_dir: &Path) -> PathBuf {
    let logs_dir = office_dir.join("logs");
    let _ = fs::create_dir_all(&logs_dir);
    if let Ok(entries) = fs::read_dir(&logs_dir) {
        let mut files: Vec<_> = entries
            .filter_map(Result::ok)
            .map(|e| e.path())
            .filter(|p| p.extension().and_then(|s| s.to_str()) == Some("log"))
            .filter_map(|p| {
                let mtime = fs::metadata(&p).ok()?.modified().ok()?;
                Some((mtime, p))
            })
            .collect();
        files.sort_by_key(|(mtime, _)| std::cmp::Reverse(*mtime));
        for (_, old) in files.into_iter().skip(4) {
            let _ = fs::remove_file(old);
        }
    }
    let stamp = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_or(0, |d| d.as_secs());
    let short = Uuid::new_v4().simple().to_string();
    logs_dir.join(format!("crush-{stamp}-{}.log", &short[..8]))
}

pub(super) fn read_log_tail(log_path: &Path, max_lines: usize) -> String {
    let Ok(bytes) = fs::read(log_path) else {
        return String::new();
    };
    let tail_start = bytes.len().saturating_sub(4096);
    let text = String::from_utf8_lossy(&bytes[tail_start..]);
    let lines: Vec<String> = text
        .lines()
        .map(str::trim)
        .filter(|line| !line.is_empty())
        .map(|line| {
            line.chars()
                .filter(|c| !c.is_control())
                .take(140)
                .collect::<String>()
        })
        .collect();
    let keep_from = lines.len().saturating_sub(max_lines);
    lines[keep_from..].join(" | ")
}

pub(super) fn has_workspace_config(workspace_path: &str) -> bool {
    let root = Path::new(workspace_path);
    [".crush.json", "crush.json", ".crushrc", "crushrc"]
        .iter()
        .any(|name| root.join(name).exists())
}
