use std::sync::Mutex;
use tauri::WebviewWindow;
use windows::Win32::{
    Foundation::{HWND, LPARAM, POINT, RECT, WPARAM},
    Graphics::Dwm::{DwmGetWindowAttribute, DWMWA_CLOAKED},
    Graphics::Gdi::ScreenToClient,
    UI::WindowsAndMessaging::*,
};

fn under_cursor(overlay: HWND, point: POINT) -> Option<HWND> {
    let mut next = unsafe { GetTopWindow(None) }.ok();
    while let Some(hwnd) = next {
        next = unsafe { GetWindow(hwnd, GW_HWNDNEXT) }.ok();
        let mut bounds = RECT::default();
        if hwnd == overlay
            || !unsafe { IsWindowVisible(hwnd) }.as_bool()
            || unsafe { IsIconic(hwnd) }.as_bool()
        {
            continue;
        }
        let ex_style = unsafe { GetWindowLongW(hwnd, GWL_EXSTYLE) } as u32;
        if ex_style & WS_EX_TRANSPARENT.0 != 0 {
            continue;
        }
        let mut cloaked = 0u32;
        let _ = unsafe {
            DwmGetWindowAttribute(
                hwnd,
                DWMWA_CLOAKED,
                (&mut cloaked as *mut u32).cast(),
                std::mem::size_of::<u32>() as u32,
            )
        };
        if cloaked != 0
            || unsafe { GetWindowRect(hwnd, &mut bounds) }.is_err()
            || !(bounds.left..bounds.right).contains(&point.x)
            || !(bounds.top..bounds.bottom).contains(&point.y)
        {
            continue;
        }
        let mut child = hwnd;
        for _ in 0..20 {
            let mut local = point;
            if !unsafe { ScreenToClient(child, &mut local) }.as_bool() {
                break;
            }
            let hit = unsafe { RealChildWindowFromPoint(child, local) };
            if hit.is_invalid() || hit == child {
                break;
            }
            child = hit;
        }
        return Some(child);
    }
    None
}

#[tauri::command]
pub fn cmd_forward_wheel(
    window: WebviewWindow,
    delta_x: f64,
    delta_y: f64,
    delta_mode: u32,
    ctrl: bool,
    alt: Option<bool>,
) -> Result<(), String> {
    let _ = alt;
    static RESIDUE: Mutex<(isize, [f64; 2])> = Mutex::new((0, [0.0; 2]));
    if window.label() != "main" || !delta_x.is_finite() || !delta_y.is_finite() {
        return Ok(());
    }
    let overlay = HWND(window.hwnd().map_err(|e| e.to_string())?.0);
    let mut point = POINT::default();
    unsafe { GetCursorPos(&mut point) }.map_err(|e| e.to_string())?;
    let mut route = MOUSEWHEEL_ROUTING_MOUSE_POS;
    let _ = unsafe {
        SystemParametersInfoW(
            SPI_GETMOUSEWHEELROUTING,
            0,
            Some((&mut route as *mut u32).cast()),
            SYSTEM_PARAMETERS_INFO_UPDATE_FLAGS(0),
        )
    };
    let target = if route == MOUSEWHEEL_ROUTING_FOCUS || route == MOUSEWHEEL_ROUTING_HYBRID {
        let mut gui = GUITHREADINFO {
            cbSize: std::mem::size_of::<GUITHREADINFO>() as u32,
            ..Default::default()
        };
        unsafe { GetGUIThreadInfo(0, &mut gui) }
            .ok()
            .map(|_| gui.hwndFocus)
            .filter(|h| !h.is_invalid() && unsafe { GetAncestor(*h, GA_ROOT) } != overlay)
    } else {
        None
    }
    .or_else(|| under_cursor(overlay, point));
    let Some(target) = target else { return Ok(()) };
    let coords = LPARAM((u32::from(point.x as u16) | (u32::from(point.y as u16) << 16)) as isize);
    let factor = match delta_mode {
        1 => 40.0,
        2 => 120.0,
        _ => 1.2,
    };
    let mut state = RESIDUE.lock().unwrap_or_else(|e| e.into_inner());
    if state.0 != target.0 as isize {
        *state = (target.0 as isize, [0.0; 2]);
    }
    for (i, (message, delta)) in [(WM_MOUSEHWHEEL, delta_x), (WM_MOUSEWHEEL, -delta_y)]
        .into_iter()
        .enumerate()
    {
        let amount = (delta * factor + state.1[i]).clamp(-32767.0, 32767.0);
        let units = amount.trunc() as i16;
        state.1[i] = amount - units as f64;
        if units != 0 {
            let keys = if ctrl { 8 } else { 0 };
            let params = WPARAM(((units as u16 as usize) << 16) | keys);
            unsafe { PostMessageW(target, message, params, coords) }.map_err(|e| e.to_string())?;
        }
    }
    Ok(())
}
