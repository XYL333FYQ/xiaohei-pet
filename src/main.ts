/// <reference types="vite/client" />
import { invoke } from '@tauri-apps/api/core';
import type { DesktopScene } from './bridge/desktopBridge';
import { isTauriRuntime } from './bridge/tauriBridge';

async function startWindow(): Promise<void> {
  const root = document.getElementById('app') ?? document.body;
  // 生产包严格限定 Tauri 原生容器内分发子窗口；开发预览模式下允许直接通过 ?window= 检查页面排版
  if (isTauriRuntime() || import.meta.env.DEV) {
    const view = new URLSearchParams(location.search).get('window');
    if (view === 'chat') {
      const { mountChatWindow } = await import('./ui/ChatWindow');
      const dispose = mountChatWindow(root, {
        getScene: () => invoke<DesktopScene | null>('cmd_desktop_scene'),
        selectRegion: () => invoke('cmd_open_capture'),
      });
      window.addEventListener('pagehide', dispose, { once: true });
      return;
    }
    if (view === 'capture') {
      const { mountCaptureWindow } = await import('./ui/CaptureWindow');
      await mountCaptureWindow(root);
      return;
    }
    if (view === 'office') {
      const { mountOfficeWindow } = await import('./ui/OfficeWindow');
      const dispose = mountOfficeWindow(root);
      window.addEventListener('pagehide', dispose, { once: true });
      return;
    }
  }
  const { bootstrapPetWindow } = await import('./petBootstrap');
  await bootstrapPetWindow();
}

void startWindow().catch((error) => {
  console.error('Failed to bootstrap Project Xiaohei', error);
  const root = document.getElementById('app');
  if (root && new URLSearchParams(location.search).has('window')) {
    root.textContent = '小黑窗口无法打开：' + String(error);
  }
});
