use serde::{Deserialize, Serialize};

#[derive(Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum CaptureTarget {
    ActiveWindow,
    #[serde(skip)]
    WatchWindow {
        raw: isize,
        pid: u32,
    },
    Region {
        x: i32,
        y: i32,
        width: u32,
        height: u32,
    },
}

#[derive(Clone, Copy, Serialize)]
struct Rect {
    x: i32,
    y: i32,
    width: u32,
    height: u32,
}

#[derive(Serialize)]
pub struct MonitorRect {
    x: i32,
    y: i32,
    width: u32,
    height: u32,
    scale_factor: f64,
}

#[derive(Serialize)]
pub struct Screenshot {
    #[serde(skip)]
    pub(crate) thumbnail: Vec<u8>,
    #[serde(flatten)]
    rect: Rect,
    image: String,
}

#[tauri::command]
pub fn cmd_desktop_monitors(
    window: tauri::WebviewWindow,
    app: tauri::AppHandle,
) -> Result<Vec<MonitorRect>, String> {
    if !matches!(window.label(), "main" | "chat" | "capture") {
        return Err("当前窗口无权获取显示器信息".into());
    }
    let monitors = app
        .available_monitors()
        .map_err(|_| "无法获取显示器位置".to_string())?;
    Ok(monitors
        .iter()
        .map(|monitor| MonitorRect {
            x: monitor.position().x,
            y: monitor.position().y,
            width: monitor.size().width,
            height: monitor.size().height,
            scale_factor: monitor.scale_factor(),
        })
        .collect())
}

#[tauri::command]
pub async fn cmd_capture_desktop(
    window: tauri::WebviewWindow,
    target: CaptureTarget,
) -> Result<Screenshot, String> {
    if !matches!(window.label(), "chat" | "capture") {
        return Err("只能在聊天或截图窗口发起截屏".into());
    }
    bounded_capture(target).await
}

pub async fn capture_watch(raw: isize, pid: u32) -> Result<Screenshot, String> {
    bounded_capture(CaptureTarget::WatchWindow { raw, pid }).await
}

async fn bounded_capture(target: CaptureTarget) -> Result<Screenshot, String> {
    // PrintWindow can block on an unrelated application. Bound both pending capture
    // work and the time the caller waits, keeping rendering and chat responsive.
    static CAPTURE: tokio::sync::Semaphore = tokio::sync::Semaphore::const_new(1);
    let permit = CAPTURE
        .try_acquire()
        .map_err(|_| "上一张截图还在处理".to_string())?;
    let task = tauri::async_runtime::spawn_blocking(move || {
        let _permit = permit;
        platform::capture(target)
    });
    tokio::time::timeout(std::time::Duration::from_secs(5), task)
        .await
        .map_err(|_| "截取画面超时，请重试".to_string())?
        .map_err(|_| "截取画面失败".to_string())?
}

#[cfg(windows)]
const PRIVATE_WINDOW: &str = "这个窗口可能有密码或隐私内容，小黑不截它；真要截的话请用框选截图";

#[cfg(any(windows, test))]
fn clip_region(request: Rect, desk: Rect) -> Result<Rect, String> {
    fn bounds(start: i32, len: u32) -> (i64, i64) {
        let start = i64::from(start);
        (start, start + i64::from(len))
    }
    let (l, r) = bounds(request.x, request.width);
    let (t, b) = bounds(request.y, request.height);
    let (desk_l, desk_r) = bounds(desk.x, desk.width);
    let (desk_t, desk_b) = bounds(desk.y, desk.height);
    let (left, top) = (l.max(desk_l), t.max(desk_t));
    let (right, bottom) = (r.min(desk_r), b.min(desk_b));
    if right <= left || bottom <= top {
        return Err("截图选区超出了可用桌面".into());
    }
    let width = i32::try_from(right - left).map_err(|_| "截图选区过大")? as u32;
    let height = i32::try_from(bottom - top).map_err(|_| "截图选区过大")? as u32;
    Ok(Rect {
        x: left as i32,
        y: top as i32,
        width,
        height,
    })
}

#[cfg(windows)]
mod platform {
    use super::{clip_region, CaptureTarget, Rect, Screenshot};
    use base64::{engine::general_purpose::STANDARD, Engine};
    use image::{codecs::jpeg::JpegEncoder, imageops::FilterType, ExtendedColorType, RgbImage};
    use windows::Win32::{
        Foundation::{HWND, RECT},
        Graphics::Gdi::{
            CreateCompatibleDC, CreateDIBSection, DeleteDC, DeleteObject, GdiFlush, GetDC,
            ReleaseDC, SelectObject, SetStretchBltMode, StretchBlt, BITMAPINFO, BITMAPINFOHEADER,
            BI_RGB, CAPTUREBLT, DIB_RGB_COLORS, HALFTONE, HBITMAP, HDC, HGDIOBJ, SRCCOPY,
        },
        Storage::Xps::{PrintWindow, PRINT_WINDOW_FLAGS},
        UI::WindowsAndMessaging::{
            GetForegroundWindow, GetSystemMetrics, GetWindowRect, IsHungAppWindow,
            SM_CXVIRTUALSCREEN, SM_CYVIRTUALSCREEN, SM_XVIRTUALSCREEN, SM_YVIRTUALSCREEN,
        },
    };

    const MAX_IMAGE_SIDE: u32 = 1600;
    const MAX_PRINT_PIXELS: u64 = 16 * 1024 * 1024;

    struct Screen(HDC);
    impl Screen {
        fn open() -> Result<Self, String> {
            let dc = unsafe { GetDC(None) };
            if dc.is_invalid() {
                return Err("无法读取桌面画面".into());
            }
            Ok(Self(dc))
        }
    }
    impl Drop for Screen {
        fn drop(&mut self) {
            unsafe { ReleaseDC(None, self.0) };
        }
    }

    struct Frame {
        dc: HDC,
        bitmap: HBITMAP,
        before: HGDIOBJ,
        bits: *mut u8,
        width: u32,
        height: u32,
    }

    impl Frame {
        fn new(screen: &Screen, width: u32, height: u32) -> Result<Self, String> {
            let info = BITMAPINFO {
                bmiHeader: BITMAPINFOHEADER {
                    biSize: std::mem::size_of::<BITMAPINFOHEADER>() as u32,
                    biWidth: width as i32,
                    biHeight: -(height as i32),
                    biPlanes: 1,
                    biBitCount: 32,
                    biCompression: BI_RGB.0,
                    ..Default::default()
                },
                ..Default::default()
            };
            let dc = unsafe { CreateCompatibleDC(screen.0) };
            if dc.is_invalid() {
                return Err("无法创建截图缓冲".into());
            }
            let mut bits = std::ptr::null_mut();
            let bitmap =
                match unsafe { CreateDIBSection(dc, &info, DIB_RGB_COLORS, &mut bits, None, 0) } {
                    Ok(bitmap) => bitmap,
                    Err(_) => {
                        let _ = unsafe { DeleteDC(dc) };
                        return Err("无法创建截图位图".into());
                    }
                };
            let before = unsafe { SelectObject(dc, HGDIOBJ(bitmap.0)) };
            if before.is_invalid() || bits.is_null() {
                let _ = unsafe { DeleteDC(dc) };
                let _ = unsafe { DeleteObject(HGDIOBJ(bitmap.0)) };
                return Err("无法读取截图位图".into());
            }
            // Some windows draw only part of the destination. Initialize every pixel
            // so uncovered sections are defined and cannot expose stale memory.
            unsafe {
                std::ptr::write_bytes(bits.cast::<u8>(), 0, width as usize * height as usize * 4)
            };
            Ok(Self {
                dc,
                bitmap,
                before,
                bits: bits.cast(),
                width,
                height,
            })
        }

        fn rgb(&self) -> Result<RgbImage, String> {
            let _ = unsafe { GdiFlush() };
            let pixels = self.width as usize * self.height as usize;
            // The bitmap owns a 32-bit top-down buffer until the capture frame drops.
            let source = unsafe { std::slice::from_raw_parts(self.bits, pixels * 4) };
            let mut rgb = Vec::with_capacity(pixels * 3);
            for bgra in source.as_chunks::<4>().0 {
                rgb.extend_from_slice(&[bgra[2], bgra[1], bgra[0]]);
            }
            RgbImage::from_raw(self.width, self.height, rgb)
                .ok_or_else(|| "无法转换截图像素".into())
        }
    }

    impl Drop for Frame {
        fn drop(&mut self) {
            unsafe {
                SelectObject(self.dc, self.before);
                let _ = DeleteObject(HGDIOBJ(self.bitmap.0));
                let _ = DeleteDC(self.dc);
            }
        }
    }

    fn desktop() -> Rect {
        unsafe {
            Rect {
                x: GetSystemMetrics(SM_XVIRTUALSCREEN),
                y: GetSystemMetrics(SM_YVIRTUALSCREEN),
                width: GetSystemMetrics(SM_CXVIRTUALSCREEN).max(0) as u32,
                height: GetSystemMetrics(SM_CYVIRTUALSCREEN).max(0) as u32,
            }
        }
    }

    fn fit(width: u32, height: u32) -> (u32, u32) {
        let longest = width.max(height);
        if longest <= MAX_IMAGE_SIDE {
            (width, height)
        } else {
            let scale = |dim: u32| {
                ((u64::from(dim) * u64::from(MAX_IMAGE_SIDE)) / u64::from(longest)).max(1) as u32
            };
            (scale(width), scale(height))
        }
    }

    fn from_screen(screen: &Screen, region: Rect) -> Result<RgbImage, String> {
        let (width, height) = fit(region.width, region.height);
        let frame = Frame::new(screen, width, height)?;
        unsafe {
            SetStretchBltMode(frame.dc, HALFTONE);
            if !StretchBlt(
                frame.dc,
                0,
                0,
                width as i32,
                height as i32,
                screen.0,
                region.x,
                region.y,
                region.width as i32,
                region.height as i32,
                SRCCOPY | CAPTUREBLT,
            )
            .as_bool()
            {
                return Err("显示器画面暂时无法截取".into());
            }
        }
        frame.rgb()
    }

    fn window_rect(hwnd: HWND) -> Result<Rect, String> {
        let mut bounds = RECT::default();
        unsafe { GetWindowRect(hwnd, &mut bounds) }.map_err(|_| "窗口已经关闭".to_string())?;
        let width = bounds.right.saturating_sub(bounds.left);
        let height = bounds.bottom.saturating_sub(bounds.top);
        if width <= 0 || height <= 0 {
            return Err("窗口不在可用桌面上".into());
        }
        Ok(Rect {
            x: bounds.left,
            y: bounds.top,
            width: width as u32,
            height: height as u32,
        })
    }

    fn from_window(
        screen: &Screen,
        hwnd: HWND,
        region: Rect,
        screen_fallback: bool,
    ) -> Result<RgbImage, String> {
        if u64::from(region.width) * u64::from(region.height) <= MAX_PRINT_PIXELS
            && !unsafe { IsHungAppWindow(hwnd) }.as_bool()
        {
            let frame = Frame::new(screen, region.width, region.height)?;
            // PW_RENDERFULLCONTENT (2) also asks DWM-backed applications for non-client pixels.
            if unsafe { PrintWindow(hwnd, frame.dc, PRINT_WINDOW_FLAGS(2)) }.as_bool() {
                let image = frame.rgb()?;
                if image.as_raw().iter().any(|&value| value != 0) {
                    let (width, height) = fit(image.width(), image.height());
                    return if width == image.width() && height == image.height() {
                        Ok(image)
                    } else {
                        Ok(image::imageops::resize(
                            &image,
                            width,
                            height,
                            FilterType::Triangle,
                        ))
                    };
                }
            }
        }
        // If focus has since moved to another app, a screen crop could disclose its contents.
        if !screen_fallback || unsafe { GetForegroundWindow() } != hwnd {
            return Err("该窗口无法单独截图，请切回窗口后用框选截图".into());
        }
        from_screen(screen, clip_region(region, desktop())?)
    }

    fn ensure_not_private(hwnd: HWND) -> Result<(), String> {
        let executable = crate::sensors::external_window(hwnd)
            .and_then(crate::sensors::executable_path)
            .unwrap_or_default();
        let title = crate::sensors::window_title(hwnd).unwrap_or_default();
        if crate::sensors::is_sensitive_window(&executable, &title) {
            Err(super::PRIVATE_WINDOW.into())
        } else {
            Ok(())
        }
    }

    pub fn capture(target: CaptureTarget) -> Result<Screenshot, String> {
        let screen = Screen::open()?;
        let watching = matches!(target, CaptureTarget::WatchWindow { .. });
        let (rect, pixels) = match target {
            CaptureTarget::WatchWindow { raw, pid } => {
                let hwnd = HWND(raw as *mut _);
                if crate::sensors::external_window(hwnd) != Some(pid) {
                    return Err("所选窗口已关闭".into());
                }
                let rect = window_rect(hwnd)?;
                (rect, from_window(&screen, hwnd, rect, false)?)
            }
            CaptureTarget::Region {
                x,
                y,
                width,
                height,
            } => {
                let rect = clip_region(
                    Rect {
                        x,
                        y,
                        width,
                        height,
                    },
                    desktop(),
                )?;
                (rect, from_screen(&screen, rect)?)
            }
            CaptureTarget::ActiveWindow => {
                let hwnd = crate::sensors::capture_window()
                    .ok_or_else(|| "请先打开要截取的窗口".to_string())?;
                // 「截取活动窗口」截的是用户切到聊天前的那个窗口，可能是刚离开的网银或密码管理器：
                // 截之前、截完之后都按窗口此刻的标题查一次。
                ensure_not_private(hwnd)?;
                let rect = window_rect(hwnd)?;
                let pixels = from_window(&screen, hwnd, rect, true)?;
                ensure_not_private(hwnd)?;
                (rect, pixels)
            }
        };
        let mut jpeg = Vec::new();
        JpegEncoder::new_with_quality(&mut jpeg, 80)
            .encode(
                pixels.as_raw(),
                pixels.width(),
                pixels.height(),
                ExtendedColorType::Rgb8,
            )
            .map_err(|_| "无法编码截图".to_string())?;
        let image = format!("data:image/jpeg;base64,{}", STANDARD.encode(jpeg));
        if image.len() > crate::cloud::MAX_IMAGE_BYTES {
            return Err("截图太大，请缩小选区".into());
        }
        let thumbnail = if watching {
            image::imageops::grayscale(&image::imageops::resize(
                &pixels,
                32,
                18,
                FilterType::Triangle,
            ))
            .into_raw()
        } else {
            vec![]
        };
        Ok(Screenshot {
            rect,
            image,
            thumbnail,
        })
    }
}

#[cfg(not(windows))]
mod platform {
    use super::{CaptureTarget, Screenshot};

    fn ensure_not_private(hwnd: HWND) -> Result<(), String> {
        let executable = crate::sensors::external_window(hwnd)
            .and_then(crate::sensors::executable_path)
            .unwrap_or_default();
        let title = crate::sensors::window_title(hwnd).unwrap_or_default();
        if crate::sensors::is_sensitive_window(&executable, &title) {
            Err(super::PRIVATE_WINDOW.into())
        } else {
            Ok(())
        }
    }

    pub fn capture(target: CaptureTarget) -> Result<Screenshot, String> {
        if let CaptureTarget::Region {
            x,
            y,
            width,
            height,
        } = target
        {
            let _ = (x, y, width, height);
        }
        Err("此功能仅支持 Windows".into())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn clamps_physical_region_to_desktop_including_negative_monitor_origins() {
        let desktop = Rect {
            x: -1920,
            y: 0,
            width: 3840,
            height: 1080,
        };
        let crop = clip_region(
            Rect {
                x: -2000,
                y: 1000,
                width: 300,
                height: 100,
            },
            desktop,
        )
        .unwrap();
        assert_eq!(
            (crop.x, crop.y, crop.width, crop.height),
            (-1920, 1000, 220, 80)
        );
        assert!(clip_region(
            Rect {
                x: 2500,
                y: 0,
                width: 300,
                height: 100
            },
            desktop
        )
        .is_err());
    }
}
