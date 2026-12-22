import { afterEach, describe, expect, it, vi } from 'vitest';

// 「第一次打开」的预览：要在假后台模块加载前把地址的 #v= 设好
vi.hoisted(() => {
  window.location.hash = '#v=first-chat';
});
vi.mock('@tauri-apps/api/core', async () => await import('../src/preview/fakeTauri'));
vi.mock('@tauri-apps/api/event', async () => await import('../src/preview/fakeTauri'));

import { mountChatWindow } from '../src/ui/ChatWindow';
import { mountOfficeWindow } from '../src/ui/OfficeWindow';

describe('界面预览：第一次打开（还没连模型、没选文件夹）', () => {
  afterEach(() => {
    document.body.innerHTML = '';
  });

  it('聊天窗口是空的，看得到“要先连模型”的说明和「连接 DeepSeek」', async () => {
    const root = document.body.appendChild(document.createElement('div'));
    const unmount = mountChatWindow(root, { getScene: async () => null, selectRegion: async () => undefined });
    await vi.waitFor(() => expect(root.querySelector('[data-ui="empty-connect-hint"]')).not.toBeNull());
    expect(root.querySelector('[data-action="empty-connect-cloud"]')!.textContent).toBe('连接 DeepSeek');
    expect(root.querySelectorAll('article.xchat-message').length).toBe(0);
    unmount();
  });

  it('整理文件窗口：没选文件夹，模型栏展开并说 API Key 去哪填', async () => {
    const root = document.body.appendChild(document.createElement('div'));
    const unmount = mountOfficeWindow(root);
    await vi.waitFor(() => expect(root.querySelector('[data-action="empty-pick-folder"]')).not.toBeNull());
    await vi.waitFor(() => expect(root.querySelector('[data-ui="office-key-state"]')?.textContent).toContain('小黑设置'));
    unmount();
  });
});
