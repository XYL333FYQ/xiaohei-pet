use crate::desktop_world::{Surface, SurfaceKind};
use std::{
    hash::{DefaultHasher, Hash, Hasher},
    sync::{
        atomic::{AtomicBool, Ordering},
        Mutex, OnceLock,
    },
};

static SAMPLING: AtomicBool = AtomicBool::new(false);
static RUNNING: AtomicBool = AtomicBool::new(true);
static ICONS: OnceLock<Mutex<Vec<Surface>>> = OnceLock::new();

pub fn snapshot() -> Vec<Surface> {
    ICONS
        .get_or_init(Mutex::default)
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .clone()
}

pub fn set_sampling(enabled: bool) {
    SAMPLING.store(enabled, Ordering::Relaxed);
}

pub fn start() {
    RUNNING.store(true, Ordering::Release);
    #[cfg(windows)]
    let _ = std::thread::Builder::new()
        .name("xiaohei-desktop-icons".into())
        .spawn(|| {
            platform::scan_loop();
        });
}

pub fn stop() {
    RUNNING.store(false, Ordering::Release);
}

pub async fn open(id: String) -> Result<(), String> {
    #[cfg(windows)]
    return tauri::async_runtime::spawn_blocking(move || platform::open_icon(&id))
        .await
        .map_err(|e| e.to_string())?;
    #[cfg(not(windows))]
    {
        let _ = id;
        Err("桌面图标只能在 Windows 打开".into())
    }
}

#[cfg(windows)]
mod platform {
    use super::*;
    use std::time::Duration;
    use windows::{
        core::{w, Interface, PCWSTR},
        Win32::{
            Foundation::{BOOL, HWND, LPARAM},
            System::Com::{
                CoCreateInstance, CoInitializeEx, CoUninitialize, CLSCTX_INPROC_SERVER,
                COINIT_MULTITHREADED,
            },
            UI::{
                Accessibility::{
                    CUIAutomation8, IUIAutomation, IUIAutomation2, IUIAutomationElement,
                    IUIAutomationLegacyIAccessiblePattern, UIA_LegacyIAccessiblePatternId,
                    UIA_ListItemControlTypeId,
                },
                WindowsAndMessaging::{
                    EnumWindows, FindWindowExW, GetShellWindow, IsWindowVisible,
                },
            },
        },
    };

    unsafe fn desktop_list(parent: HWND) -> Option<HWND> {
        let def = unsafe {
            FindWindowExW(
                parent,
                HWND::default(),
                w!("SHELLDLL_DefView"),
                PCWSTR::null(),
            )
        }
        .ok()?;
        unsafe { FindWindowExW(def, HWND::default(), w!("SysListView32"), PCWSTR::null()) }.ok()
    }

    fn shell_list() -> Option<HWND> {
        unsafe extern "system" fn find(parent: HWND, result: LPARAM) -> BOOL {
            if let Some(list) = unsafe { desktop_list(parent) } {
                unsafe {
                    *(result.0 as *mut Option<HWND>) = Some(list);
                }
                return BOOL(0);
            }
            BOOL(1)
        }
        let mut list = unsafe { desktop_list(GetShellWindow()) };
        if list.is_none() {
            let _ = unsafe {
                EnumWindows(
                    Some(find),
                    LPARAM((&mut list as *mut Option<HWND>) as isize),
                )
            };
        }
        list.filter(|&handle| unsafe { IsWindowVisible(handle).as_bool() })
    }

    struct Apartment;

    impl Apartment {
        fn enter() -> windows::core::Result<Self> {
            unsafe {
                CoInitializeEx(None, COINIT_MULTITHREADED).ok()?;
            }
            Ok(Self)
        }
    }

    impl Drop for Apartment {
        fn drop(&mut self) {
            unsafe { CoUninitialize() }
        }
    }

    fn automation() -> windows::core::Result<IUIAutomation> {
        let automation: IUIAutomation =
            unsafe { CoCreateInstance(&CUIAutomation8, None, CLSCTX_INPROC_SERVER)? };
        if let Ok(tuned) = automation.cast::<IUIAutomation2>() {
            unsafe {
                let _ = tuned.SetConnectionTimeout(100);
                let _ = tuned.SetTransactionTimeout(110);
            }
        }
        Ok(automation)
    }

    fn visit(
        automation: &IUIAutomation,
        mut f: impl FnMut(Surface, &IUIAutomationElement) -> bool,
    ) {
        let Some(list) = shell_list() else {
            return;
        };
        let Ok(root) = (unsafe { automation.ElementFromHandle(list) }) else {
            return;
        };
        let Ok(walker) = (unsafe { automation.ControlViewWalker() }) else {
            return;
        };
        let mut element = unsafe { walker.GetFirstChildElement(&root).ok() };
        for _ in 0..92 {
            let Some(item) = element.take() else {
                break;
            };
            if let Some(surface) = inspect(&item) {
                if !f(surface, &item) {
                    break;
                }
            }
            element = unsafe { walker.GetNextSiblingElement(&item).ok() };
        }
    }

    fn inspect(item: &IUIAutomationElement) -> Option<Surface> {
        if unsafe { item.CurrentControlType() }.ok()? != UIA_ListItemControlTypeId {
            return None;
        }
        let rect = unsafe { item.CurrentBoundingRectangle() }.ok()?;
        let title = unsafe { item.CurrentName() }.ok()?.to_string();
        if rect.right - rect.left < 12 || rect.bottom - rect.top < 12 || title.trim().is_empty() {
            return None;
        }
        let mut hasher = DefaultHasher::new();
        title.hash(&mut hasher);
        rect.left.hash(&mut hasher);
        rect.top.hash(&mut hasher);
        let mut surface = Surface::window(
            format!("icon-{:x}", hasher.finish()),
            rect.left,
            rect.right,
            rect.top + (rect.bottom - rect.top) / 2,
            title,
        );
        surface.kind = SurfaceKind::Icon;
        Some(surface)
    }

    pub fn scan_loop() {
        let Ok(_apartment) = Apartment::enter() else {
            return;
        };
        let Ok(manager) = automation() else {
            return;
        };
        while RUNNING.load(Ordering::Acquire) {
            if !SAMPLING.load(Ordering::Relaxed) {
                std::thread::sleep(Duration::from_millis(250));
                continue;
            }
            let mut current = Vec::new();
            visit(&manager, |surface, _| {
                current.push(surface);
                true
            });
            *ICONS
                .get_or_init(Mutex::default)
                .lock()
                .unwrap_or_else(|e| e.into_inner()) = current;
            for _ in 0..20 {
                if !RUNNING.load(Ordering::Acquire) {
                    break;
                }
                std::thread::sleep(Duration::from_millis(250));
            }
        }
    }

    pub fn open_icon(id: &str) -> Result<(), String> {
        let _apartment = Apartment::enter().map_err(|e| e.to_string())?;
        let manager = automation().map_err(|e| e.to_string())?;
        let mut result = Err("桌面图标已移动或消失".into());
        visit(&manager, |target, item| {
            if target.id != id {
                return true;
            }
            result = unsafe {
                item.GetCurrentPatternAs::<IUIAutomationLegacyIAccessiblePattern>(
                    UIA_LegacyIAccessiblePatternId,
                )
                .and_then(|pattern| pattern.DoDefaultAction())
                .map_err(|e| e.to_string())
            };
            false
        });
        result
    }
}
