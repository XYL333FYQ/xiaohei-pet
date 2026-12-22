use tauri::WebviewWindow;
use windows::{
    core::{w, PCWSTR},
    Win32::{Foundation::ERROR_FILE_NOT_FOUND, System::Registry::*},
};

const RUN_KEY: PCWSTR = w!("Software\\Microsoft\\Windows\\CurrentVersion\\Run");
const RUN_NAME: PCWSTR = w!("XiaoheiPet");

fn startup_command() -> Result<Vec<u16>, String> {
    use std::os::windows::ffi::OsStrExt;
    let path = std::env::current_exe().map_err(|e| format!("找不到小黑的程序位置：{e}"))?;
    Ok(std::iter::once(34)
        .chain(path.as_os_str().encode_wide())
        .chain([34, 0])
        .collect())
}
/// 注册表里存着的启动命令（带结尾的 0）；没有这一项时返回 None。
fn saved_command() -> Result<Option<Vec<u16>>, String> {
    let mut buffer = vec![0u16; 32768];
    let mut bytes = (buffer.len() * 2) as u32;
    let result = unsafe {
        RegGetValueW(
            HKEY_CURRENT_USER,
            RUN_KEY,
            RUN_NAME,
            RRF_RT_REG_SZ,
            None,
            Some(buffer.as_mut_ptr().cast()),
            Some(&mut bytes),
        )
    };
    if result == ERROR_FILE_NOT_FOUND {
        return Ok(None);
    }
    result
        .ok()
        .map_err(|e| format!("读不到开机启动设置：{}", e.message()))?;
    buffer.truncate(bytes as usize / 2);
    Ok(Some(buffer))
}

fn save_command(command: &[u16]) -> windows::Win32::Foundation::WIN32_ERROR {
    unsafe {
        RegSetKeyValueW(
            HKEY_CURRENT_USER,
            RUN_KEY,
            RUN_NAME,
            REG_SZ.0,
            Some(command.as_ptr().cast()),
            std::mem::size_of_val(command) as u32,
        )
    }
}

/// 存着的启动命令指向的程序已经不在了（换了安装位置），就该改成现在这份。
/// 旧程序还在时不动它：可能是用户同时留着两份，开机启动哪份由用户定。
fn points_to_missing_program(saved: &[u16], exists: impl Fn(&std::path::Path) -> bool) -> bool {
    let text = String::from_utf16_lossy(saved);
    let text = text.trim_end_matches('\0').trim();
    let program = match text.strip_prefix('"') {
        Some(rest) => rest.split('"').next().unwrap_or_default(),
        None => text,
    };
    !program.is_empty() && !exists(std::path::Path::new(program))
}

/// 换个文件夹重装以后，注册表里还是旧路径：开机不会启动，设置里也悄悄变成“关”。
/// 用户没关过它，所以启动时把路径改对。没开过开机启动的人不受影响。
pub fn repair_autostart() {
    let Ok(Some(saved)) = saved_command() else {
        return;
    };
    let Ok(current) = startup_command() else {
        return;
    };
    if saved != current && points_to_missing_program(&saved, |path| path.is_file()) {
        if let Err(e) = save_command(&current).ok() {
            eprintln!("[autostart] {}", e.message());
        }
    }
}

#[tauri::command]
pub fn cmd_get_autostart(window: WebviewWindow) -> Result<bool, String> {
    if window.label() != "chat" {
        return Err("请在设置中查看开机启动状态".into());
    }
    let expected = startup_command()?;
    Ok(saved_command()?.as_deref() == Some(expected.as_slice()))
}
#[tauri::command]
pub fn cmd_set_autostart(window: WebviewWindow, enabled: bool) -> Result<bool, String> {
    if window.label() != "chat" {
        return Err("请在设置中更改登录启动".into());
    }
    let result = if enabled {
        save_command(&startup_command()?)
    } else {
        unsafe { RegDeleteKeyValueW(HKEY_CURRENT_USER, RUN_KEY, RUN_NAME) }
    };
    if result != ERROR_FILE_NOT_FOUND || enabled {
        result
            .ok()
            .map_err(|e| format!("开机启动没改成功：{}", e.message()))?;
    }
    cmd_get_autostart(window)
}

#[tauri::command]
pub fn cmd_open_external_url(window: WebviewWindow, url: String) -> Result<(), String> {
    if !matches!(window.label(), "chat" | "office") {
        return Err("当前窗口无权打开外部链接".into());
    }
    let trimmed = url.trim();
    let parsed = reqwest::Url::parse(trimmed).map_err(|_| "链接格式不对".to_string())?;
    if !matches!(parsed.scheme(), "https" | "http") {
        return Err("只能打开网页链接".into());
    }
    #[cfg(windows)]
    {
        use std::os::windows::ffi::OsStrExt;
        use windows::core::{w, PCWSTR};
        use windows::Win32::UI::Shell::ShellExecuteW;
        use windows::Win32::UI::WindowsAndMessaging::SW_SHOWNORMAL;

        let wide: Vec<u16> = std::ffi::OsStr::new(parsed.as_str())
            .encode_wide()
            .chain(std::iter::once(0))
            .collect();
        let ret = unsafe {
            ShellExecuteW(
                None,
                w!("open"),
                PCWSTR(wide.as_ptr()),
                PCWSTR::null(),
                PCWSTR::null(),
                SW_SHOWNORMAL,
            )
        };
        if (ret.0 as isize) <= 32 {
            return Err("无法用系统浏览器打开该链接".into());
        }
        Ok(())
    }
    #[cfg(not(windows))]
    {
        Err("打开链接目前只支持 Windows".into())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn autostart_is_repointed_only_when_the_saved_program_is_gone() {
        let wide = |text: &str| text.encode_utf16().chain([0]).collect::<Vec<u16>>();
        let quoted = wide(r#""C:\Users\小 黑\AppData\Local\Xiaohei Pet\xiaohei-pet.exe""#);
        let path = std::path::Path::new(r"C:\Users\小 黑\AppData\Local\Xiaohei Pet\xiaohei-pet.exe");
        // 带空格、带中文的路径也要整段拿来判断
        assert!(!points_to_missing_program(&quoted, |p| p == path));
        assert!(points_to_missing_program(&quoted, |_| false));
        let bare = wide(r"D:\Pet\xiaohei-pet.exe");
        assert!(!points_to_missing_program(&bare, |p| p == std::path::Path::new(r"D:\Pet\xiaohei-pet.exe")));
        // 空值不当成“程序没了”，不去动它
        assert!(!points_to_missing_program(&wide(""), |_| false));
        assert!(!points_to_missing_program(&wide("\"\""), |_| false));
    }

    #[test]
    fn startup_command_is_quoted_and_terminated() {
        let command = startup_command().unwrap();
        assert_eq!(command.first(), Some(&34));
        assert_eq!(&command[command.len() - 2..], &[34, 0]);
        assert!(!points_to_missing_program(&command, |path| path.is_file()));
    }
}
