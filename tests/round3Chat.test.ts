import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mountChatWindow } from '../src/ui/ChatWindow';

/** 第 3 轮：按真实用户的走法点一遍聊天窗口，找到的毛病先复现、再修好。 */

const tauri = vi.hoisted(() => ({
  invoke: vi.fn(),
  emit: vi.fn().mockResolvedValue(undefined),
  listen: vi.fn(),
  handlers: new Map<string, (evt: { payload: unknown }) => void>(),
}));
vi.mock('@tauri-apps/api/core', () => ({ invoke: tauri.invoke }));
vi.mock('@tauri-apps/api/event', () => ({ emit: tauri.emit, listen: tauri.listen }));

const PNG = 'data:image/png;base64,iVBORw0KGgo=';

function setControlValue(el: HTMLTextAreaElement, value: string): void {
  Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set?.call(el, value);
  el.dispatchEvent(new Event('input', { bubbles: true }));
}

function conversationButton(title: string): HTMLButtonElement | undefined {
  return [...document.querySelectorAll<HTMLButtonElement>('[data-ui="conversations"] button')].find(
    (b) => b.textContent?.trim() === title,
  );
}

function mockChat() {
  tauri.invoke.mockImplementation(async (cmd: string, args?: { conversationId?: number }) => {
    if (cmd === 'cmd_cloud_status') return { chat_configured: true, model: 'deepseek-flash' };
    if (cmd === 'cmd_chat_history') return { conversation_id: args?.conversationId ?? 1, messages: [] };
    if (cmd === 'cmd_chat_conversations') return [{ id: 1, title: '甲' }, { id: 2, title: '乙' }];
    if (cmd === 'cmd_chat_send') return new Promise(() => undefined);
    return [];
  });
}

beforeEach(() => {
  const store = new Map<string, string>();
  vi.stubGlobal('localStorage', {
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => store.set(k, v),
    removeItem: (k: string) => store.delete(k),
  });
  tauri.handlers.clear();
  tauri.listen.mockImplementation(async (name: string, cb: (evt: { payload: unknown }) => void) => {
    tauri.handlers.set(name, cb);
    return () => tauri.handlers.delete(name);
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.clearAllMocks();
  document.body.innerHTML = '';
});

describe('第 3 轮：聊天窗口找茬', () => {
  it('回答中提前写了下一条再点停止：不给“重试”（否则发出去的是后写的那条），并说清楚', async () => {
    mockChat();
    const root = document.body.appendChild(document.createElement('div'));
    const close = mountChatWindow(root);
    await vi.waitFor(() => expect(root.querySelector<HTMLButtonElement>('.xchat-send')?.disabled).toBe(false));
    const input = root.querySelector<HTMLTextAreaElement>('[data-ui="text"]')!;

    setControlValue(input, '讲个故事');
    root.querySelector<HTMLButtonElement>('.xchat-send')!.click();
    await vi.waitFor(() => expect(root.querySelector('[data-ui="stop"]')).not.toBeNull());
    setControlValue(input, '下一条：再讲个笑话');
    await vi.waitFor(() => expect(input.value).toBe('下一条：再讲个笑话'));

    root.querySelector<HTMLButtonElement>('[data-ui="stop"]')!.click();
    await vi.waitFor(() => expect(root.querySelector('[data-ui="stop"]')).toBeNull());
    expect(root.querySelector('[data-ui="retry"]')).toBeNull();
    expect(input.value).toBe('下一条：再讲个笑话');
    expect(root.querySelector('[data-ui="status"]')?.textContent).toContain('原来那条没有放回去');
    expect(root.querySelector('[data-ui="status"]')?.textContent).not.toContain('重试');

    close();
  });

  it('输入栏空着时停止，照旧放回原话并给“重试”', async () => {
    mockChat();
    const root = document.body.appendChild(document.createElement('div'));
    const close = mountChatWindow(root);
    await vi.waitFor(() => expect(root.querySelector<HTMLButtonElement>('.xchat-send')?.disabled).toBe(false));
    const input = root.querySelector<HTMLTextAreaElement>('[data-ui="text"]')!;
    setControlValue(input, '讲个故事');
    root.querySelector<HTMLButtonElement>('.xchat-send')!.click();
    await vi.waitFor(() => expect(root.querySelector('[data-ui="stop"]')).not.toBeNull());
    root.querySelector<HTMLButtonElement>('[data-ui="stop"]')!.click();
    await vi.waitFor(() => expect(root.querySelector('[data-ui="retry"]')).not.toBeNull());
    expect(input.value).toBe('讲个故事');
    close();
  });

  it('回答到一半切到别的对话：会说一声已经停下；切回来原话和截图都还在', async () => {
    mockChat();
    const root = document.body.appendChild(document.createElement('div'));
    const close = mountChatWindow(root);
    await vi.waitFor(() => expect(root.querySelector<HTMLButtonElement>('.xchat-send')?.disabled).toBe(false));
    await vi.waitFor(() => expect(tauri.handlers.has('evt_cloud_attachment')).toBe(true));
    const input = root.querySelector<HTMLTextAreaElement>('[data-ui="text"]')!;

    tauri.handlers.get('evt_cloud_attachment')!({ payload: { image: PNG } });
    await vi.waitFor(() => expect(root.querySelector('[data-ui="attachment"]')).not.toBeNull());
    setControlValue(input, '看看这张图');
    root.querySelector<HTMLButtonElement>('.xchat-send')!.click();
    await vi.waitFor(() => expect(root.querySelector('[data-ui="stop"]')).not.toBeNull());
    expect(root.querySelector('[data-ui="attachment"]')).toBeNull();

    root.querySelector<HTMLButtonElement>('[data-ui="history"]')!.click();
    const other = await vi.waitFor(() => {
      const btn = conversationButton('乙');
      expect(btn).toBeDefined();
      return btn!;
    });
    other.click();
    await vi.waitFor(() =>
      expect(root.querySelector('[data-ui="status"]')?.textContent).toContain('切换对话时已经停下了'),
    );
    expect(tauri.invoke).toHaveBeenCalledWith('cmd_chat_cancel', expect.anything());
    expect(input.value).toBe('');
    expect(root.querySelector('[data-ui="attachment"]')).toBeNull();

    root.querySelector<HTMLButtonElement>('[data-ui="history"]')!.click();
    const back = await vi.waitFor(() => {
      const btn = conversationButton('甲');
      expect(btn).toBeDefined();
      return btn!;
    });
    back.click();
    await vi.waitFor(() => expect(input.value).toBe('看看这张图'));
    await vi.waitFor(() => expect(root.querySelector('[data-ui="attachment"]')).not.toBeNull());
    // 普通切换不再挂着那句“已经停下”
    expect(root.querySelector('[data-ui="status"]')?.textContent).toBe('');

    close();
  });
});
