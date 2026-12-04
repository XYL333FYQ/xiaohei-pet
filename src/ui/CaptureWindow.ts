import { invoke } from '@tauri-apps/api/core';
import type { DesktopCapture, DesktopRect } from '../bridge/desktopBridge';
import './CaptureWindow.css';

export async function mountCaptureWindow(root: HTMLElement): Promise<void> {
  const geometry = await invoke<DesktopRect>('cmd_capture_geometry');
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
    const sx = geometry.width / window.innerWidth;
    const sy = geometry.height / window.innerHeight;
    const left = Math.floor(rect.left * sx);
    const top = Math.floor(rect.top * sy);
    const width = Math.min(geometry.width - left, Math.ceil(rect.width * sx));
    const height = Math.min(geometry.height - top, Math.ceil(rect.height * sy));
    void (async () => {
      await invoke('cmd_set_capture_visible', { visible: false });
      await new Promise(resolve => setTimeout(resolve, 140));
      const attachment = await invoke<DesktopCapture>('cmd_capture_desktop', {
        target: { kind: 'region', x: geometry.x + left, y: geometry.y + top, width, height },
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
