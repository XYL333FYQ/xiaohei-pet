use crate::desktop_world::{
    Action, DragGrip, MotionEvent, PatrolConfig, Screen, Surface, SurfaceKind, World,
};
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::sync::Mutex;
use tauri::{AppHandle, Emitter, WebviewWindow};

#[derive(Serialize)]
pub struct DesktopScene {
    targets: Vec<Surface>,
    x: f64,
    y: f64,
    phase: crate::desktop_world::Phase,
    support_id: Option<String>,
}

#[derive(Deserialize)]
pub struct DesktopAction {
    kind: Action,
    target_id: String,
    x: Option<f64>,
}

pub struct DesktopState(Mutex<Runtime>);

#[derive(Default)]
struct Runtime {
    world: Option<World>,
    scale: f64,
    pet_scale: f32,
    patrol_config: PatrolConfig,
    paused: bool,
    autonomy_disabled: bool,
    surfaces: Vec<Surface>,
    screens: Vec<Screen>,
    grip: Option<DragGrip>,
    windows: HashMap<isize, WindowIdentity>,
    next_window_id: u64,
}

struct WindowIdentity {
    id: String,
    process: u32,
}

#[derive(Clone)]
struct NativeRect {
    hwnd: isize,
    process: u32,
    left: i32,
    top: i32,
    right: i32,
    bottom: i32,
    title: String,
}

impl DesktopState {
    pub fn new(pet_scale: f32, patrol_config: PatrolConfig) -> Self {
        Self(Mutex::new(Runtime {
            pet_scale,
            patrol_config,
            ..Runtime::default()
        }))
    }

    pub fn set_pet_scale(&self, pet_scale: f32) {
        let mut state = self.guard();
        state.pet_scale = pet_scale;
        if let Some(world) = state.world.as_mut() {
            world.set_pet_scale(f64::from(pet_scale));
        }
    }

    pub fn set_patrol_config(&self, config: PatrolConfig) {
        let mut state = self.guard();
        state.patrol_config = config;
        if let Some(world) = state.world.as_mut() {
            world.set_patrol_config(config);
        }
    }

    fn guard(&self) -> std::sync::MutexGuard<'_, Runtime> {
        self.0.lock().unwrap_or_else(|e| e.into_inner())
    }

    pub fn survey(&self, window: &WebviewWindow) {
        let Ok(monitors) = window.available_monitors() else {
            return;
        };
        let pet_scale = self.guard().pet_scale;
        let mut floors = Vec::new();
        let screens = monitors
            .iter()
            .map(|monitor| {
                let (at, size) = (monitor.position(), monitor.size());
                Screen {
                    left: at.x,
                    top: at.y,
                    right: at.x.saturating_add(size.width as i32),
                    bottom: at.y.saturating_add(size.height as i32),
                }
            })
            .collect::<Vec<_>>();
        for monitor in monitors {
            let rect = *monitor.work_area();
            let left = rect.position.x;
            let top = rect.position.y;
            let right = left.saturating_add(rect.size.width as i32);
            let bottom = top.saturating_add(rect.size.height as i32);
            if right > left && bottom > top {
                let floor = Surface::floor(format!("floor-{left}-{top}"), left, right, bottom, top);
                // 角色大小最大 145%（窗口 360×440 装不下更大的小黑）。
                let headroom = (crate::desktop_world::PET_HEIGHT_PX
                    * f64::from(pet_scale.min(1.45))
                    * monitor.scale_factor())
                .ceil() as i32;
                floors.push((floor, headroom));
            }
        }

        let rectangles = visible_windows();
        let current = window
            .current_monitor()
            .ok()
            .flatten()
            .map(|m| {
                let area = m.work_area();
                (area.position.x, area.position.y)
            });
        let half_width = 180.0 * window.scale_factor().unwrap_or(1.0);
        let mut state = self.guard();
        state.screens = screens;
        if state.world.is_none() {
            if let Some(floor) = current
                .and_then(|(left, top)| {
                    floors
                        .iter()
                        .find(|(floor, _)| floor.left == left && floor.monitor_top == top)
                })
                .or_else(|| floors.first())
                .map(|(floor, _)| floor)
            {
                let mut world = World::new(
                    f64::from(floor.right) - half_width - 12.0,
                    floor,
                );
                world.set_patrol_config(state.patrol_config);
                world.set_pet_scale(f64::from(state.pet_scale));
                state.world = Some(world);
            }
        }
        state
            .windows
            .retain(|hwnd, _| rectangles.iter().any(|r| r.hwnd == *hwnd));
        let mut surfaces = Vec::new();
        for (z, rect) in rectangles.iter().enumerate() {
            let spans = exposed_spans(rect, &rectangles[..z], &floors);
            let Some(&(left, right)) = spans.iter().max_by_key(|(l, r)| r - l) else {
                continue;
            };
            let id = match state
                .windows
                .get(&rect.hwnd)
                .filter(|w| w.process == rect.process)
            {
                Some(window) => window.id.clone(),
                None => {
                    state.next_window_id = state.next_window_id.wrapping_add(1);
                    let id = format!("window-{}", state.next_window_id);
                    state.windows.insert(
                        rect.hwnd,
                        WindowIdentity {
                            id: id.clone(),
                            process: rect.process,
                        },
                    );
                    id
                }
            };
            let mut surface = Surface::window(id, left, right, rect.top, rect.title.clone());
            surface.origin_left = rect.left;
            surface.spans = spans;
            surfaces.push(surface);
        }
        surfaces.extend(floors.into_iter().map(|(floor, _)| floor));
        surfaces.extend(
            crate::desktop_icons::snapshot()
                .into_iter()
                .filter(|icon| {
                    let x = (icon.left + icon.right) / 2;
                    !rectangles.iter().any(|rect| {
                        x >= rect.left
                            && x < rect.right
                            && icon.y >= rect.top
                            && icon.y < rect.bottom
                    })
                })
                .take(28),
        );
        state.surfaces = surfaces;
    }

    /// 拖拽中这一帧小黑脚底该在哪里（物理像素）。`anchor` 是按下时指针在窗口里的逻辑坐标。
    pub fn drag_feet(
        &self,
        anchor: (f64, f64),
        cursor: (f64, f64),
        size: (f64, f64),
        scale: f64,
    ) -> (f64, f64) {
        let mut state = self.guard();
        let Runtime { screens, grip, .. } = &mut *state;
        let mut current = grip
            .filter(|grip| grip.anchor() == anchor)
            .unwrap_or_else(|| DragGrip::new(anchor));
        let feet = current.feet(cursor, size, scale, screens);
        *grip = Some(current);
        feet
    }

    /// 松手后忘掉抓握点，下次按下重新算
    pub fn end_drag(&self) {
        self.guard().grip = None;
    }

    pub fn frame(
        &self,
        dt: f64,
        scale: f64,
        drag: Option<(f64, f64, bool)>,
        cursor: Option<(i32, i32)>,
    ) -> Option<(f64, f64, MotionEvent)> {
        let mut state = self.guard();
        state.scale = scale;
        let Runtime {
            world,
            surfaces,
            paused,
            autonomy_disabled,
            ..
        } = &mut *state;
        let world = world.as_mut()?;
        if let Some((x, y, held)) = drag {
            world.drag_move(x, y, dt, scale);
            if !held {
                world.release();
            }
        } else if !*paused {
            world.release();
            world.step(surfaces, dt, scale);
            let pointer_near = cursor.is_some_and(|(x, y)| {
                let x = f64::from(x);
                let y = f64::from(y);
                (world.x - x).abs() < 64.0 * scale
                    && y >= world.y - 230.0 * scale
                    && y < world.y + 15.0 * scale
            });
            if pointer_near {
                world.settle_near_pointer();
            } else if !*autonomy_disabled {
                world.patrol(surfaces, dt, scale);
            }
        }
        Some((world.x, world.y, world.event()))
    }

    pub fn suppress(&self) {
        let mut state = self.guard();
        if let Some(world) = state.world.as_mut() {
            if let Some(id) = world.event().active_id {
                world.cancel(id);
            }
            world.release();
        }
    }
}

fn exposed_spans(
    rect: &NativeRect,
    above: &[NativeRect],
    floors: &[(Surface, i32)],
) -> Vec<(i32, i32)> {
    let mut spans = floors
        .iter()
        .filter(|(floor, headroom)| {
            rect.top >= floor.monitor_top.saturating_add(*headroom) && rect.top < floor.y
        })
        .filter_map(|(floor, _)| {
            let left = rect.left.max(floor.left);
            let right = rect.right.min(floor.right);
            (right > left).then_some((left, right))
        })
        .collect::<Vec<_>>();
    for cover in above
        .iter()
        .filter(|a| a.top <= rect.top && a.bottom > rect.top)
    {
        spans = spans
            .into_iter()
            .flat_map(|(left, right)| {
                if cover.left >= right || cover.right <= left {
                    return [Some((left, right)), None];
                }
                [
                    (cover.left > left).then_some((left, cover.left)),
                    (cover.right < right).then_some((cover.right, right)),
                ]
            })
            .flatten()
            .collect();
    }
    spans.retain(|(left, right)| right - left >= 24);
    spans
}

#[cfg(windows)]
fn visible_windows() -> Vec<NativeRect> {
    use windows::Win32::Foundation::{BOOL, HWND, LPARAM, RECT};
    use windows::Win32::Graphics::Dwm::{
        DwmGetWindowAttribute, DWMWA_CLOAKED, DWMWA_EXTENDED_FRAME_BOUNDS,
    };
    use windows::Win32::UI::WindowsAndMessaging::{
        EnumWindows, GetClassNameW, GetWindowLongW, GetWindowRect, GetWindowTextW,
        GetWindowThreadProcessId, IsIconic, IsWindowVisible, GWL_EXSTYLE, WS_EX_TOOLWINDOW,
    };

    unsafe extern "system" fn collect(hwnd: HWND, lparam: LPARAM) -> BOOL {
        let list = unsafe { &mut *(lparam.0 as *mut Vec<NativeRect>) };
        if list.len() >= 64 {
            return BOOL(0);
        }
        if !unsafe { IsWindowVisible(hwnd).as_bool() } || unsafe { IsIconic(hwnd).as_bool() } {
            return BOOL(1);
        }
        let mut process = 0;
        unsafe { GetWindowThreadProcessId(hwnd, Some(&mut process)) };
        if process == std::process::id() || process == 0 {
            return BOOL(1);
        }
        let style = unsafe { GetWindowLongW(hwnd, GWL_EXSTYLE) } as u32;
        if style & WS_EX_TOOLWINDOW.0 != 0 {
            return BOOL(1);
        }
        let mut class = [0u16; 128];
        let len = unsafe { GetClassNameW(hwnd, &mut class) }.max(0) as usize;
        let class = String::from_utf16_lossy(&class[..len]);
        if crate::win_platform::is_ignored_shell_class(&class)
            || class == "ApplicationFrameInputSinkWindow"
        {
            return BOOL(1);
        }

        let mut cloaked = 0u32;
        let _ = unsafe {
            DwmGetWindowAttribute(hwnd, DWMWA_CLOAKED, (&mut cloaked as *mut u32).cast(), 4)
        };
        if cloaked != 0 {
            return BOOL(1);
        }
        let mut rect = RECT::default();
        if unsafe {
            DwmGetWindowAttribute(
                hwnd,
                DWMWA_EXTENDED_FRAME_BOUNDS,
                (&mut rect as *mut RECT).cast(),
                std::mem::size_of::<RECT>() as u32,
            )
        }
        .is_err()
            && unsafe { GetWindowRect(hwnd, &mut rect) }.is_err()
        {
            return BOOL(1);
        }
        if rect.right - rect.left < 110 || rect.bottom - rect.top < 75 {
            return BOOL(1);
        }

        let mut title = [0u16; 256];
        let len = unsafe { GetWindowTextW(hwnd, &mut title) }.max(0) as usize;
        if len == 0 {
            return BOOL(1);
        }
        let title = String::from_utf16_lossy(&title[..len]);
        if matches!(
            title.as_str(),
            "Xiaohei Pet" | "和小黑聊聊" | "小黑 · 整理文件" | "框选截图"
        ) {
            return BOOL(1);
        }
        list.push(NativeRect {
            hwnd: hwnd.0 as isize,
            process,
            left: rect.left,
            top: rect.top,
            right: rect.right,
            bottom: rect.bottom,
            title,
        });
        BOOL(1)
    }

    let mut list = Vec::new();
    let _ = unsafe {
        EnumWindows(
            Some(collect),
            LPARAM((&mut list as *mut Vec<NativeRect>) as isize),
        )
    };
    list
}

#[cfg(not(windows))]
fn visible_windows() -> Vec<NativeRect> {
    Vec::new()
}

pub fn desktop_scene(state: &DesktopState) -> Option<DesktopScene> {
    let state = state.guard();
    let world = state.world.as_ref()?;
    Some(DesktopScene {
        targets: state.surfaces.clone(),
        x: world.x,
        y: world.y,
        phase: world.phase,
        support_id: world.support_id().map(str::to_owned),
    })
}

#[tauri::command]
pub fn cmd_desktop_scene(
    window: WebviewWindow,
    state: tauri::State<'_, DesktopState>,
) -> Result<Option<DesktopScene>, String> {
    if !matches!(window.label(), "main" | "chat" | "capture") {
        return Err("当前窗口无权读取桌面场景".into());
    }
    Ok(desktop_scene(&state))
}

#[tauri::command]
pub fn cmd_desktop_action(
    window: WebviewWindow,
    state: tauri::State<'_, DesktopState>,
    request: DesktopAction,
) -> Result<u32, String> {
    if window.label() != "main" {
        return Err("桌面动作只能由桌宠执行".into());
    }
    let mut state = state.guard();
    if state.paused {
        return Err("小黑暂时停止移动".into());
    }
    let scale = state.scale.max(1.0);
    let target = state
        .surfaces
        .iter()
        .find(|s| s.id == request.target_id)
        .ok_or("桌面目标已消失")?;
    let (surface, x) = if target.kind == SurfaceKind::Icon {
        let x = f64::from((target.left + target.right) / 2);
        let world = state.world.as_ref().ok_or("小黑还没准备好")?;
        let surface = state
            .surfaces
            .iter()
            .find(|s| {
                Some(s.id.as_str()) == world.support_id()
                    && x >= f64::from(s.left)
                    && x < f64::from(s.right)
            })
            .ok_or("这个图标附近没有能落脚的地方")?;
        (surface.clone(), Some(x))
    } else {
        (target.clone(), request.x)
    };
    state
        .world
        .as_mut()
        .ok_or("小黑还没准备好")?
        .action(request.kind, &surface, x, scale)
        .map_err(str::to_owned)
}

#[tauri::command]
pub fn cmd_desktop_cancel(window: WebviewWindow, state: tauri::State<'_, DesktopState>, id: u32) {
    if window.label() == "main" {
        if let Some(world) = state.guard().world.as_mut() {
            world.cancel(id);
        }
    }
}

#[tauri::command]
pub fn cmd_desktop_autonomy(
    window: WebviewWindow,
    state: tauri::State<'_, DesktopState>,
    enabled: bool,
) {
    if window.label() == "main" {
        let mut runtime = state.guard();
        runtime.autonomy_disabled = !enabled;
        if !enabled {
            if let Some(world) = runtime.world.as_mut() {
                world.stop_exploring();
            }
        }
    }
}

pub fn focus_desktop_target(
    window: WebviewWindow,
    state: tauri::State<'_, DesktopState>,
    target_id: String,
) -> Result<(), String> {
    if window.label() != "main" {
        return Err("无效的桌宠窗口".into());
    }
    let state = state.guard();
    let visible = state
        .surfaces
        .iter()
        .any(|s| s.kind == SurfaceKind::Window && s.id == target_id);
    let hwnd = state
        .windows
        .iter()
        .find(|(_, entry)| entry.id == target_id && visible)
        .map(|(&id, _)| id)
        .ok_or("目标窗口已消失")?;
    focus_window(hwnd)
}

pub async fn open_desktop_target(
    window: WebviewWindow,
    state: tauri::State<'_, DesktopState>,
    target_id: String,
) -> Result<(), String> {
    if window.label() != "main" {
        return Err("无效的桌宠窗口".into());
    }
    let icon_is_visible = state
        .guard()
        .surfaces
        .iter()
        .any(|s| s.kind == SurfaceKind::Icon && s.id == target_id);
    if icon_is_visible {
        crate::desktop_icons::open(target_id).await
    } else {
        focus_desktop_target(window, state, target_id)
    }
}

#[cfg(windows)]
fn focus_window(id: isize) -> Result<(), String> {
    use windows::Win32::Foundation::HWND;
    use windows::Win32::UI::WindowsAndMessaging::{IsWindow, SetForegroundWindow};
    let hwnd = HWND(id as *mut _);
    if unsafe { IsWindow(hwnd).as_bool() && SetForegroundWindow(hwnd).as_bool() } {
        return Ok(());
    }
    Err("Windows 没有切换到该窗口".into())
}

#[cfg(not(windows))]
fn focus_window(_id: isize) -> Result<(), String> {
    Err("仅在 Windows 上可用".into())
}

pub fn notify_motion(app: &AppHandle, event: MotionEvent) {
    let _ = app.emit_to("main", "evt_desktop_motion", event);
}

#[cfg(test)]
mod tests {
    use super::*;

    fn rect(left: i32, top: i32, right: i32, bottom: i32) -> NativeRect {
        NativeRect {
            hwnd: 0,
            process: 0,
            left,
            top,
            right,
            bottom,
            title: String::new(),
        }
    }

    #[test]
    fn subtracts_covering_windows_without_joining_the_gap() {
        let screens = [(Surface::floor("floor".into(), -600, 600, 800, 0), 200)];
        let ledge = rect(-250, 300, 410, 700);
        let cover = rect(0, 200, 75, 420);
        assert_eq!(
            exposed_spans(&ledge, &[cover], &screens),
            [(-250, 0), (75, 410)]
        );
        assert!(exposed_spans(&ledge, &[rect(-350, 200, 500, 420)], &screens).is_empty());
        assert!(exposed_spans(&rect(-250, 199, 410, 700), &[], &screens).is_empty());
        assert_eq!(
            exposed_spans(&rect(-250, 200, 410, 700), &[], &screens),
            [(-250, 410)]
        );
    }

    #[test]
    fn a_window_across_two_screens_is_checked_against_each_screen_separately() {
        // 左屏 100%（顶上要留 248px），右屏 150%（要留 372px）、整体低 200px；左屏在负坐标
        let screens = [
            (Surface::floor("left".into(), -1920, 0, 1032, 0), 248),
            (Surface::floor("right".into(), 0, 2880, 1928, 200), 372),
        ];
        // 左半边够高、右半边头会顶出屏幕：只能站左半边
        assert_eq!(
            exposed_spans(&rect(-400, 400, 600, 900), &[], &screens),
            [(-400, 0)]
        );
        // 往下挪以后两边都能站，但仍按屏幕分成两段
        assert_eq!(
            exposed_spans(&rect(-400, 600, 600, 900), &[], &screens),
            [(-400, 0), (0, 600)]
        );
        // 最大化窗口顶着屏幕上沿，哪边都站不下
        assert!(exposed_spans(&rect(0, 200, 2880, 1928), &[], &screens).is_empty());
    }
}
