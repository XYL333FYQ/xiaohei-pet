use tauri::WebviewWindow;
use windows::{
    core::w,
    Win32::{Foundation::ERROR_FILE_NOT_FOUND, System::Registry::*},
};

fn startup_command() -> Result<Vec<u16>, String> {
    use std::os::windows::ffi::OsStrExt;
    let path = std::env::current_exe().map_err(|e| format!("找不到小黑的程序位置：{e}"))?;
    Ok(std::iter::once(34)
        .chain(path.as_os_str().encode_wide())
        .chain([34, 0])
        .collect())
}
#[tauri::command]
pub fn cmd_get_autostart(window: WebviewWindow) -> Result<bool, String> {
    if window.label() != "chat" {
        return Err("请在设置中查看开机启动状态".into());
    }
    let expected = startup_command()?;
    let mut buffer = vec![0u16; 32768];
    let mut bytes = (buffer.len() * 2) as u32;
    let result = unsafe {
        RegGetValueW(
            HKEY_CURRENT_USER,
            w!("Software\\Microsoft\\Windows\\CurrentVersion\\Run"),
            w!("XiaoheiPet"),
            RRF_RT_REG_SZ,
            None,
            Some(buffer.as_mut_ptr().cast()),
            Some(&mut bytes),
        )
    };
    if result == ERROR_FILE_NOT_FOUND {
        return Ok(false);
    }
    result
        .ok()
        .map_err(|e| format!("读不到开机启动设置：{}", e.message()))?;
    Ok(buffer.get(..bytes as usize / 2) == Some(expected.as_slice()))
}
#[tauri::command]
pub fn cmd_set_autostart(window: WebviewWindow, enabled: bool) -> Result<bool, String> {
    if window.label() != "chat" {
        return Err("请在设置中更改登录启动".into());
    }
    let subkey = w!("Software\\Microsoft\\Windows\\CurrentVersion\\Run");
    let name = w!("XiaoheiPet");
    let result = if enabled {
        let command = startup_command()?;
        unsafe {
            RegSetKeyValueW(
                HKEY_CURRENT_USER,
                subkey,
                name,
                REG_SZ.0,
                Some(command.as_ptr().cast()),
                (command.len() * 2) as u32,
            )
        }
    } else {
        unsafe { RegDeleteKeyValueW(HKEY_CURRENT_USER, subkey, name) }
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
    let parsed = reqwest::Url::parse(trimmed).map_err(|_| "链接格式无效".to_string())?;
    if !matches!(parsed.scheme(), "https" | "http") {
        return Err("仅支持打开 http/https 链接".into());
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
        Err("外部链接打开当前仅支持 Windows".into())
    }
}
