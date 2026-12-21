import React from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mountChatWindow } from '../src/ui/ChatWindow';
import { HistoryDrawer } from '../src/ui/ChatPanels';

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

function keydown(target: EventTarget, key: string): void {
  target.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }));
}

function conversationButton(root: ParentNode, title: string): HTMLButtonElement | undefined {
  return [...root.querySelectorAll<HTMLButtonElement>('[data-ui="conversations"] button')].find(
    (b) => b.textContent?.trim() === title,
  );
}

let reactRoot: Root | null = null;
let host: HTMLDivElement | null = null;

function mount(element: React.ReactElement): HTMLDivElement {
  host = document.body.appendChild(document.createElement('div'));
  reactRoot = createRoot(host);
  React.act(() => reactRoot!.render(element));
  return host;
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

describe('历史抽屉：点当前对话、搜索、改名', () => {
  it('小黑回答到一半时，在历史里点“当前这个对话”不会把回答停掉', async () => {
    tauri.invoke.mockImplementation(async (cmd: string) => {
      if (cmd === 'cmd_cloud_status') return { chat_configured: true, model: 'deepseek-flash' };
      if (cmd === 'cmd_chat_history') return { conversation_id: 1, messages: [] };
      if (cmd === 'cmd_chat_conversations') return [{ id: 1, title: '甲' }, { id: 2, title: '乙' }];
      if (cmd === 'cmd_chat_send') return new Promise(() => undefined);
      return [];
    });
    const root = document.body.appendChild(document.createElement('div'));
    const close = mountChatWindow(root);
    await vi.waitFor(() => expect(root.querySelector<HTMLButtonElement>('.xchat-send')?.disabled).toBe(false));

    setControlValue(root.querySelector<HTMLTextAreaElement>('[data-ui="text"]')!, '讲个故事');
    root.querySelector<HTMLButtonElement>('.xchat-send')!.click();
    await vi.waitFor(() => expect(root.querySelector('[data-ui="stop"]')).not.toBeNull());

    root.querySelector<HTMLButtonElement>('[data-ui="history"]')!.click();
    const current = await vi.waitFor(() => {
      const btn = conversationButton(document, '甲');
      expect(btn?.getAttribute('aria-current')).toBe('true');
      return btn!;
    });
    current.click();

    await vi.waitFor(() => expect(document.querySelector('[data-panel="history"]')).toBeNull());
    expect(tauri.invoke).not.toHaveBeenCalledWith('cmd_chat_cancel', expect.anything());
    expect(root.querySelector('[data-ui="stop"]')).not.toBeNull();
    expect(tauri.invoke.mock.calls.filter(([cmd]) => cmd === 'cmd_chat_history')).toHaveLength(1);

    close();
    root.remove();
  });

  it('历史搜索：先打的字结果回来得晚，也不会盖掉后打的字的结果；关掉再打开，搜索框和列表都回到全部', async () => {
    const pending = new Map<string, (list: unknown) => void>();
    tauri.invoke.mockImplementation(async (cmd: string, args?: { query?: string }) => {
      if (cmd === 'cmd_cloud_status') return { chat_configured: true, model: 'deepseek-flash' };
      if (cmd === 'cmd_chat_history') return { conversation_id: 1, messages: [] };
      if (cmd === 'cmd_chat_conversations')
        return [{ id: 1, title: '猫咪日记' }, { id: 2, title: '猫粮清单' }, { id: 3, title: '周末计划' }];
      if (cmd === 'cmd_search_chat_conversations')
        return new Promise((resolve) => pending.set(args!.query!, resolve));
      return [];
    });
    const root = document.body.appendChild(document.createElement('div'));
    const close = mountChatWindow(root);
    await vi.waitFor(() => expect(root.querySelector<HTMLButtonElement>('.xchat-send')?.disabled).toBe(false));

    root.querySelector<HTMLButtonElement>('[data-ui="history"]')!.click();
    const search = await vi.waitFor(() => {
      const el = document.querySelector<HTMLInputElement>('[data-ui="history-search"]');
      expect(el).not.toBeNull();
      return el!;
    });
    setControlValue(search, '猫');
    setControlValue(search, '猫粮');
    await vi.waitFor(() => expect(pending.size).toBe(2));

    pending.get('猫粮')!([{ id: 2, title: '猫粮清单' }]);
    await vi.waitFor(() => expect(conversationButton(document, '猫咪日记')).toBeUndefined());
    // 旧的“猫”搜索结果这时才回来，不能把列表换回两条
    pending.get('猫')!([{ id: 1, title: '猫咪日记' }, { id: 2, title: '猫粮清单' }]);
    await new Promise((r) => setTimeout(r, 20));
    expect(conversationButton(document, '猫咪日记')).toBeUndefined();
    expect(conversationButton(document, '猫粮清单')).toBeDefined();
    expect(document.querySelector('[data-panel="history"] header p')?.textContent).toBe('找到 1 条相关对话');

    document.querySelector<HTMLButtonElement>('[data-panel="history"] [data-close]')!.click();
    await vi.waitFor(() => expect(document.querySelector('[data-panel="history"]')).toBeNull());
    root.querySelector<HTMLButtonElement>('[data-ui="history"]')!.click();
    await vi.waitFor(() => {
      expect(document.querySelector<HTMLInputElement>('[data-ui="history-search"]')?.value).toBe('');
      expect(conversationButton(document, '周末计划')).toBeDefined();
      expect(document.querySelector('[data-panel="history"] header p')?.textContent).toBe('共 3 条聊天记录');
    });

    close();
    root.remove();
  });

  it('改名时按 Esc 只取消改名，抽屉还开着', async () => {
    const onClose = vi.fn();
    const onRename = vi.fn().mockResolvedValue(undefined);
    const root = mount(
      React.createElement(HistoryDrawer, {
        open: true,
        activeId: 1,
        conversations: [{ id: 1, title: '旧标题' }],
        onClose,
        onNew: vi.fn(),
        onSelect: vi.fn(),
        onRename,
      }),
    );
    React.act(() => root.querySelector<HTMLButtonElement>('[data-action="rename-conv-1"]')!.click());
    const input = root.querySelector<HTMLInputElement>('input[aria-label="新对话标题"]')!;
    expect(input).not.toBeNull();
    React.act(() => keydown(input, 'Escape'));

    expect(root.querySelector('input[aria-label="新对话标题"]')).toBeNull();
    expect(onClose).not.toHaveBeenCalled();
    expect(onRename).not.toHaveBeenCalled();
    expect(conversationButton(root, '旧标题')).toBeDefined();
    await vi.waitFor(() =>
      expect(document.activeElement).toBe(root.querySelector('[data-action="rename-conv-1"]')),
    );
  });
});
