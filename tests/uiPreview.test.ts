import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('@tauri-apps/api/core', async () => await import('../src/preview/fakeTauri'));
vi.mock('@tauri-apps/api/event', async () => await import('../src/preview/fakeTauri'));

import { mountChatWindow } from '../src/ui/ChatWindow';
import { PetContextMenu } from '../src/ui/petContextMenu';

describe('界面预览页用的假后台能把真实界面撑起来', () => {
  afterEach(() => {
    document.body.innerHTML = '';
  });

  it('聊天窗口：示例对话的 4 条消息都画出来，代码块和表格也在', async () => {
    const root = document.body.appendChild(document.createElement('div'));
    const unmount = mountChatWindow(root, { getScene: async () => null, selectRegion: async () => undefined });
    await vi.waitFor(() => {
      expect(root.querySelectorAll('article.xchat-message').length).toBe(4);
    });
    expect(root.querySelector('table')).not.toBeNull();
    expect(root.querySelector('pre')).not.toBeNull();
    unmount();
  });

  it('右键菜单：打开后有聊天、陪看、更多和退出', () => {
    const root = document.body.appendChild(document.createElement('div'));
    const menu = new PetContextMenu({ root, onAction: () => undefined });
    menu.open(20, 20, { variant: 'black', resting: false, quiet: false, watch: 'active', bossHidden: false });
    const text = root.textContent ?? '';
    for (const label of ['和小黑聊天', '暂停陪看', '更多', '退出']) expect(text).toContain(label);
    menu.dispose();
  });
});
