import React from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import MENU_LABELS from '../src/menuLabels.json';
import { WatchSheet } from '../src/ui/ChatPanels';

const tauri = vi.hoisted(() => ({
  invoke: vi.fn(),
  emit: vi.fn().mockResolvedValue(undefined),
  listen: vi.fn().mockResolvedValue(() => {}),
}));
vi.mock('@tauri-apps/api/core', () => ({ invoke: tauri.invoke }));
vi.mock('@tauri-apps/api/event', () => ({ emit: tauri.emit, listen: tauri.listen }));

let root: Root | null = null;

function mount(element: React.ReactElement): HTMLDivElement {
  const container = document.body.appendChild(document.createElement('div'));
  root = createRoot(container);
  React.act(() => {
    root!.render(element);
  });
  return container;
}

afterEach(() => {
  React.act(() => root?.unmount());
  root = null;
  vi.clearAllMocks();
  document.body.innerHTML = '';
});

const presence = (watch: 'off' | 'active' | 'paused') => ({
  focus: 'auto' as const,
  quiet: false,
  watch,
  scope: 'window' as const,
  target: '',
  reason: '',
  epoch: 0,
});

describe('第 2 轮：陪看面板找茬', () => {
  it('按钮名字和右键菜单一致：暂停陪看 / 继续陪看 / 停止陪看', () => {
    tauri.invoke.mockResolvedValue([]);
    const props = { open: true, onClose: vi.fn(), onPresenceUpdate: vi.fn() };
    const host = mount(React.createElement(WatchSheet, { ...props, presence: presence('active') }));
    expect(host.querySelector('[data-watch="pause"]')?.textContent).toBe(MENU_LABELS.watch_pause);
    expect(host.querySelector('[data-watch="stop"]')?.textContent).toBe(MENU_LABELS.watch_stop);
    React.act(() => root!.render(React.createElement(WatchSheet, { ...props, presence: presence('paused') })));
    expect(host.querySelector('[data-watch="resume"]')?.textContent).toBe(MENU_LABELS.watch_resume);
    React.act(() => root!.render(React.createElement(WatchSheet, { ...props, presence: presence('off') })));
    expect(host.querySelector('[data-watch="start"]')?.textContent).toBe(MENU_LABELS.watch_start);
  });

  it('换陪看范围时不留上一档的目标列表，“这个软件”的默认项也说软件', async () => {
    tauri.invoke.mockResolvedValueOnce([
      { id: 'w1', title: 'README - VS Code', app: 'Code' },
      { id: 'w2', title: 'main.ts - VS Code', app: 'Code' },
    ]);
    tauri.invoke.mockReturnValueOnce(new Promise(() => {}));
    const host = mount(
      React.createElement(WatchSheet, { open: true, onClose: vi.fn(), onPresenceUpdate: vi.fn(), presence: presence('off') })
    );
    const select = () => host.querySelector<HTMLButtonElement>('[data-field="target"]')!;
    const openOptions = () => {
      React.act(() => select().click());
      const labels = Array.from(document.querySelectorAll('[role="option"]')).map((el) => el.textContent?.trim());
      React.act(() => select().click());
      return labels;
    };
    await vi.waitFor(() => expect(openOptions()).toHaveLength(3));

    React.act(() => host.querySelector<HTMLButtonElement>('[data-scope="app"]')!.click());
    expect(select().textContent).toContain('最近使用的软件');
    // 新列表还没回来：只剩默认项，不会出现两行一样的 “Code”
    expect(openOptions()).toEqual(['最近使用的软件']);
  });
});

describe('第 2 轮：陪看面板出错提示', () => {
  it('拉窗口列表失败的提示，换成“当前窗口”后不再挂着', async () => {
    tauri.invoke.mockRejectedValueOnce(new Error('读不到窗口列表'));
    const host = mount(
      React.createElement(WatchSheet, { open: true, onClose: vi.fn(), onPresenceUpdate: vi.fn(), presence: presence('off') })
    );
    await vi.waitFor(() => expect(host.textContent).toContain('读不到窗口列表'));
    React.act(() => host.querySelector<HTMLButtonElement>('[data-scope="foreground"]')!.click());
    expect(host.textContent).not.toContain('读不到窗口列表');
  });
});

describe('第 2 轮：提醒面板', () => {
  it('面板开着时定时刷新剩余时间，关掉后不再刷新', async () => {
    vi.useFakeTimers();
    try {
      const { ReminderSheet } = await import('../src/ui/ChatPanels');
      const props = { onClose: vi.fn() };
      mount(React.createElement(ReminderSheet, { ...props, open: true }));
      await vi.advanceTimersByTimeAsync(0);
      const requests = () => tauri.emit.mock.calls.filter((c) => c[0] === 'evt_reminders_request').length;
      expect(requests()).toBe(1);
      await vi.advanceTimersByTimeAsync(30_000);
      expect(requests()).toBe(2);
      React.act(() => root!.render(React.createElement(ReminderSheet, { ...props, open: false })));
      await vi.advanceTimersByTimeAsync(90_000);
      expect(requests()).toBe(2);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('第 2 轮：入门引导', () => {
  it('换页内容在读屏播报区里，装饰小圆点不念', async () => {
    const { OnboardingSheet } = await import('../src/ui/ChatPanels');
    const host = mount(
      React.createElement(OnboardingSheet, { open: true, onClose: vi.fn(), onOpenCloudSettings: vi.fn() })
    );
    const body = host.querySelector('[data-field="guide-body"]')!;
    expect(body.getAttribute('aria-live')).toBe('polite');
    expect(body.querySelector('[data-field="guide-title"]')?.textContent).toBe('打个招呼');
    React.act(() => host.querySelector<HTMLButtonElement>('[data-field="next"]')!.click());
    expect(body.querySelector('[data-field="guide-title"]')?.textContent).toBe('换个地方');
    expect(host.querySelector('[data-field="step"]')?.nextElementSibling?.getAttribute('aria-hidden')).toBe('true');
  });
});
