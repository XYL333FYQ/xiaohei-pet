import React from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SettingsSheet } from '../src/ui/ChatPanels';

/** 每条都是先能复现、再修好的界面毛病。 */

const tauri = vi.hoisted(() => ({
  invoke: vi.fn(),
  emit: vi.fn().mockResolvedValue(undefined),
  listen: vi.fn().mockResolvedValue(() => {}),
}));
vi.mock('@tauri-apps/api/core', () => ({ invoke: tauri.invoke }));
vi.mock('@tauri-apps/api/event', () => ({ emit: tauri.emit, listen: tauri.listen }));

function setControlValue(el: HTMLInputElement | HTMLTextAreaElement, value: string): void {
  const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
  Object.getOwnPropertyDescriptor(proto, 'value')?.set?.call(el, value);
  el.dispatchEvent(new Event('input', { bubbles: true }));
  el.dispatchEvent(new Event('change', { bubbles: true }));
}

let reactRoot: Root | null = null;
let host: HTMLDivElement | null = null;

function mount(element: React.ReactElement): HTMLDivElement {
  host = document.body.appendChild(document.createElement('div'));
  reactRoot = createRoot(host);
  React.act(() => reactRoot!.render(element));
  return host;
}

function rerender(element: React.ReactElement): void {
  React.act(() => reactRoot!.render(element));
}

beforeEach(() => {
  const store = new Map<string, string>();
  vi.stubGlobal('localStorage', {
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => store.set(k, v),
    removeItem: (k: string) => store.delete(k),
  });
});

afterEach(() => {
  if (reactRoot) {
    React.act(() => reactRoot!.unmount());
    reactRoot = null;
  }
  host?.remove();
  host = null;
  vi.unstubAllGlobals();
  vi.clearAllMocks();
  tauri.listen.mockReset();
  tauri.listen.mockResolvedValue(() => {});
  document.body.innerHTML = '';
});

describe('设置：没保存的改动与提示', () => {
  it('模型页改了没保存就关掉，再打开显示的是已保存的配置，Key 输入框是空的；换页签时上一页的提示不跟过去', async () => {
    tauri.invoke.mockImplementation(async (cmd: string) => {
      if (cmd === 'cmd_get_autostart') return false;
      if (cmd === 'cmd_presence_status') return { quiet: false, watch: 'off', focus: 'auto' };
      if (cmd === 'cmd_get_settings') return { humanoid_variant: 'black', fullscreen_mode: 'hide', pet_scale: 1 };
      if (cmd === 'cmd_cloud_test_connection') return '连接成功。';
      return [];
    });
    const cloud = { chat_configured: true, model: 'deepseek-flash', base_url: 'https://api.deepseek.com' };
    const props = (open: boolean, activeTab: 'cloud' | 'general') => ({
      open,
      activeTab,
      onTabChange: vi.fn(),
      cloud,
      onCloudChange: vi.fn(),
      presence: { quiet: false, watch: 'off' as const, focus: 'auto' as const, scope: 'window' as const, target: '', reason: '', epoch: 1 },
      onPresenceUpdate: vi.fn(),
      shortcuts: {},
      onShortcutsUpdate: vi.fn(),
      memoryRefreshToken: 0,
      onClose: vi.fn(),
      onOpenOnboarding: vi.fn(),
    });
    const root = mount(React.createElement(SettingsSheet, props(true, 'cloud')));

    React.act(() => {
      setControlValue(document.querySelector<HTMLInputElement>('[data-field="model"]')!, 'my-typo-model');
      setControlValue(document.querySelector<HTMLInputElement>('[data-field="base-url"]')!, 'https://example.invalid');
      setControlValue(document.querySelector<HTMLInputElement>('[data-field="key"]')!, 'sk-not-saved');
    });
    expect(document.querySelector<HTMLInputElement>('[data-field="model"]')?.value).toBe('my-typo-model');

    rerender(React.createElement(SettingsSheet, props(false, 'cloud')));
    rerender(React.createElement(SettingsSheet, props(true, 'cloud')));
    await vi.waitFor(() => {
      expect(document.querySelector<HTMLInputElement>('[data-field="model"]')?.value).toBe('deepseek-flash');
      expect(document.querySelector<HTMLInputElement>('[data-field="base-url"]')?.value).toBe('https://api.deepseek.com');
      expect(document.querySelector<HTMLInputElement>('[data-field="key"]')?.value).toBe('');
    });

    // 在模型页点“测试连接”，提示写在底部
    React.act(() => document.querySelector<HTMLButtonElement>('[data-field="test"]')!.click());
    await vi.waitFor(() => expect(document.querySelector('[role="status"]')?.textContent).toBe('连接成功。'));
    // 换到通用页，这句模型页的提示不应该还挂着
    rerender(React.createElement(SettingsSheet, props(true, 'general')));
    await vi.waitFor(() => expect(document.querySelector('[role="status"]')).toBeNull());
    void root;
  });
});
