use tauri::WebviewWindow;
use windows::{
    core::w,
    Win32::{Foundation::ERROR_FILE_NOT_FOUND, System::Registry::*},
};

fn startup_command() -> Result<Vec<u16>, String> {
    use std::os::windows::ffi::OsStrExt;
    let path = std::env::current_exe().map_err(|e| e.to_string())?;
    Ok(std::iter::once(34)
        .chain(path.as_os_str().encode_wide())
        .chain([34, 0])
        .collect())
}
#[tauri::command]
pub fn cmd_get_autostart() -> Result<bool, String> {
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
    result.ok().map_err(|e| e.to_string())?;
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
        result.ok().map_err(|e| e.to_string())?;
    }
    cmd_get_autostart()
}
