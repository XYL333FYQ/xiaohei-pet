import { invoke } from '@tauri-apps/api/core';
import type { DesktopCapture, DesktopRect } from '../bridge/desktopBridge';
import './CaptureWindow.css';

export interface SelectionBox {
  left: number;
  top: number;
  width: number;
  height: number;
}

/**
 * 把框选窗口里的选区（CSS 像素）换算成桌面物理像素。
 * 截图窗口铺满指针所在的那块屏，它在主屏左边或上面时 geometry.x / y 是负数；
 * 结果的左上角向下取整、右下角向上取整，保证框到的内容一点不少，且不会超出桌面。
 */
export function selectionToDesktopRegion(
  box: SelectionBox,
  geometry: DesktopRect,
  viewport: { width: number; height: number },
): { x: number; y: number; width: number; height: number } {
  const sx = geometry.width / Math.max(1, viewport.width);
  const sy = geometry.height / Math.max(1, viewport.height);
  const left = Math.max(0, Math.floor(box.left * sx));
  const top = Math.max(0, Math.floor(box.top * sy));
  const right = Math.min(geometry.width, Math.ceil((box.left + box.width) * sx));
  const bottom = Math.min(geometry.height, Math.ceil((box.top + box.height) * sy));
  return {
    x: geometry.x + left,
    y: geometry.y + top,
    width: Math.max(1, right - left),
    height: Math.max(1, bottom - top),
  };
}

export async function mountCaptureWindow(root: HTMLElement): Promise<void> {
  const guide = document.createElement('div');
  guide.className = 'capture-guide';
  guide.textContent = '拖动框选截图 · Esc 取消';
  const frame = document.createElement('div');
  frame.className = 'capture-frame';
  root.replaceChildren(guide, frame);
  root.classList.add('capture-mode');

  let start: { x: number; y: number; id: number } | undefined;
  let finishing = false;
  const close = (attachment?: DesktopCapture) => invoke('cmd_finish_capture', { attachment });
  const position = (event: PointerEvent) => ({
    x: Math.min(Math.max(event.clientX, 0), window.innerWidth),
    y: Math.min(Math.max(event.clientY, 0), window.innerHeight),
  });
  const box = (point: {x: number; y: number}) => ({
    left: Math.min(start!.x, point.x), top: Math.min(start!.y, point.y),
    width: Math.abs(start!.x - point.x), height: Math.abs(start!.y - point.y),
  });
  const error = (reason: unknown) => {
    finishing = false;
    start = undefined;
    frame.style.display = 'none';
    root.querySelector('.capture-guide')!.textContent = String(reason);
  };
  root.addEventListener('pointerdown', event => {
    if (event.button !== 0 || start || finishing) return;
    start = { ...position(event), id: event.pointerId };
    root.setPointerCapture(event.pointerId);
  });
  root.addEventListener('pointermove', event => {
    if (start?.id !== event.pointerId || finishing) return;
    const rect = box(position(event));
    Object.assign(frame.style, {
      display: 'block', left: rect.left + 'px', top: rect.top + 'px',
      width: rect.width + 'px', height: rect.height + 'px',
    });
  });
  root.addEventListener('pointercancel', () => { start = undefined; frame.style.display = 'none'; });
  root.addEventListener('pointerup', event => {
    if (start?.id !== event.pointerId || finishing) return;
    const rect = box(position(event));
    start = undefined;
    if (rect.width < 8 || rect.height < 8) { frame.style.display = 'none'; return; }
    finishing = true;
    const viewport = { width: window.innerWidth, height: window.innerHeight };
    void (async () => {
      // 窗口挪到缩放不同的副屏后，系统会再改一次大小；松手时才量，免得拿着旧尺寸换算、截偏了
      const geometry = await invoke<DesktopRect>('cmd_capture_geometry');
      const region = selectionToDesktopRegion(rect, geometry, viewport);
      await invoke('cmd_set_capture_visible', { visible: false });
      await new Promise(resolve => setTimeout(resolve, 140));
      const attachment = await invoke<DesktopCapture>('cmd_capture_desktop', {
        target: { kind: 'region', ...region },
      });
      await close(attachment);
    })().catch(async reason => {
      error(reason);
      await invoke('cmd_set_capture_visible', { visible: true }).catch(() => undefined);
    });
  });
  window.addEventListener('keydown', event => {
    if (event.key === 'Escape' && !finishing) void close().catch(error);
  });
}
