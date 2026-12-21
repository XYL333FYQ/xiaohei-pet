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

/** 整套测试并行跑时机器较忙，挂载窗口可能超过默认的 1 秒 */
const waitFor = <T,>(fn: () => T | Promise<T>) => vi.waitFor(fn, { timeout: 5000 });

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
    await waitFor(() => expect(root.querySelector<HTMLButtonElement>('.xchat-send')?.disabled).toBe(false));
    const input = root.querySelector<HTMLTextAreaElement>('[data-ui="text"]')!;

    setControlValue(input, '讲个故事');
    root.querySelector<HTMLButtonElement>('.xchat-send')!.click();
    await waitFor(() => expect(root.querySelector('[data-ui="stop"]')).not.toBeNull());
    setControlValue(input, '下一条：再讲个笑话');
    await waitFor(() => expect(input.value).toBe('下一条：再讲个笑话'));

    root.querySelector<HTMLButtonElement>('[data-ui="stop"]')!.click();
    await waitFor(() => expect(root.querySelector('[data-ui="stop"]')).toBeNull());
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
    await waitFor(() => expect(root.querySelector<HTMLButtonElement>('.xchat-send')?.disabled).toBe(false));
    const input = root.querySelector<HTMLTextAreaElement>('[data-ui="text"]')!;
    setControlValue(input, '讲个故事');
    root.querySelector<HTMLButtonElement>('.xchat-send')!.click();
    await waitFor(() => expect(root.querySelector('[data-ui="stop"]')).not.toBeNull());
    root.querySelector<HTMLButtonElement>('[data-ui="stop"]')!.click();
    await waitFor(() => expect(root.querySelector('[data-ui="retry"]')).not.toBeNull());
    expect(input.value).toBe('讲个故事');
    close();
  });

  it('回答到一半切到别的对话：会说一声已经停下；切回来原话和截图都还在', async () => {
    mockChat();
    const root = document.body.appendChild(document.createElement('div'));
    const close = mountChatWindow(root);
    await waitFor(() => expect(root.querySelector<HTMLButtonElement>('.xchat-send')?.disabled).toBe(false));
    await waitFor(() => expect(tauri.handlers.has('evt_cloud_attachment')).toBe(true));
    const input = root.querySelector<HTMLTextAreaElement>('[data-ui="text"]')!;

    tauri.handlers.get('evt_cloud_attachment')!({ payload: { image: PNG } });
    await waitFor(() => expect(root.querySelector('[data-ui="attachment"]')).not.toBeNull());
    setControlValue(input, '看看这张图');
    root.querySelector<HTMLButtonElement>('.xchat-send')!.click();
    await waitFor(() => expect(root.querySelector('[data-ui="stop"]')).not.toBeNull());
    expect(root.querySelector('[data-ui="attachment"]')).toBeNull();

    root.querySelector<HTMLButtonElement>('[data-ui="history"]')!.click();
    const other = await waitFor(() => {
      const btn = conversationButton('乙');
      expect(btn).toBeDefined();
      return btn!;
    });
    other.click();
    await waitFor(() =>
      expect(root.querySelector('[data-ui="status"]')?.textContent).toContain('切换时已停下'),
    );
    expect(tauri.invoke).toHaveBeenCalledWith('cmd_chat_cancel', expect.anything());
    expect(input.value).toBe('');
    expect(root.querySelector('[data-ui="attachment"]')).toBeNull();

    root.querySelector<HTMLButtonElement>('[data-ui="history"]')!.click();
    const back = await waitFor(() => {
      const btn = conversationButton('甲');
      expect(btn).toBeDefined();
      return btn!;
    });
    back.click();
    await waitFor(() => expect(input.value).toBe('看看这张图'));
    await waitFor(() => expect(root.querySelector('[data-ui="attachment"]')).not.toBeNull());
    // 普通切换不再挂着那句“已经停下”
    expect(root.querySelector('[data-ui="status"]')?.textContent).toBe('');

    close();
  });
  it('发送失败后切到别的对话再切回来：没发出去的那句话放回输入栏，不会就这么没了', async () => {
    tauri.invoke.mockImplementation(async (cmd: string, args?: { conversationId?: number }) => {
      if (cmd === 'cmd_cloud_status') return { chat_configured: true, model: 'deepseek-flash' };
      if (cmd === 'cmd_chat_history') return { conversation_id: args?.conversationId ?? 1, messages: [] };
      if (cmd === 'cmd_chat_conversations') return [{ id: 1, title: '甲' }, { id: 2, title: '乙' }];
      if (cmd === 'cmd_chat_send') throw new Error('网络断了');
      return [];
    });
    const root = document.body.appendChild(document.createElement('div'));
    const close = mountChatWindow(root);
    await waitFor(() => expect(root.querySelector<HTMLButtonElement>('.xchat-send')?.disabled).toBe(false));
    const input = root.querySelector<HTMLTextAreaElement>('[data-ui="text"]')!;
    setControlValue(input, '帮我写一封请假条');
    root.querySelector<HTMLButtonElement>('.xchat-send')!.click();
    await waitFor(() => expect(root.querySelector('[data-ui="turn-error"]')).not.toBeNull());
    expect(input.value).toBe('');

    for (const title of ['乙', '甲']) {
      root.querySelector<HTMLButtonElement>('[data-ui="history"]')!.click();
      const btn = await waitFor(() => {
        const b = conversationButton(title);
        expect(b).toBeDefined();
        return b!;
      });
      btn.click();
      await waitFor(() => expect(document.querySelector('[data-panel="history"]')).toBeNull());
    }
    await waitFor(() => expect(input.value).toBe('帮我写一封请假条'));
    close();
  });

  it('回答中的气泡也会折行长网址，复制按钮用键盘选中时看得见', async () => {
    tauri.invoke.mockImplementation(async (cmd: string) => {
      if (cmd === 'cmd_cloud_status') return { chat_configured: true, model: 'deepseek-flash' };
      if (cmd === 'cmd_chat_history')
        return { conversation_id: 1, messages: [{ id: 7, role: 'assistant', text: '你好' }] };
      if (cmd === 'cmd_chat_send') return new Promise(() => undefined);
      return [];
    });
    const root = document.body.appendChild(document.createElement('div'));
    const close = mountChatWindow(root);
    const copy = await waitFor(() => {
      const btn = root.querySelector<HTMLButtonElement>('[data-action="copy-msg-7"]');
      expect(btn).not.toBeNull();
      return btn!;
    });
    expect(copy.className).toContain('focus-visible:!opacity-100');

    await waitFor(() => expect(root.querySelector<HTMLButtonElement>('.xchat-send')?.disabled).toBe(false));
    setControlValue(root.querySelector<HTMLTextAreaElement>('[data-ui="text"]')!, '发个长链接');
    root.querySelector<HTMLButtonElement>('.xchat-send')!.click();
    await waitFor(() => expect(root.querySelector('[data-ui="stop"]')).not.toBeNull());
    const bubbles = [...root.querySelectorAll('article[data-role="assistant"] > div')];
    const streaming = bubbles[bubbles.length - 1] as HTMLElement;
    expect(streaming.textContent).toContain('思考中');
    expect(streaming.className).toContain('[overflow-wrap:anywhere]');
    expect(streaming.className).toContain('min-w-0');
    close();
  });
  it('深度思考时“思考中…”只出现一次；开关上说清楚它只管下一条', async () => {
    mockChat();
    const root = document.body.appendChild(document.createElement('div'));
    const close = mountChatWindow(root);
    await waitFor(() => expect(root.querySelector<HTMLButtonElement>('.xchat-send')?.disabled).toBe(false));
    await waitFor(() => expect(tauri.handlers.has('evt_chat_stream')).toBe(true));
    const deep = root.querySelector<HTMLButtonElement>('[data-ui="deep"]')!;
    expect(deep.title).toContain('只管这一条');
    deep.click();
    await waitFor(() => expect(deep.getAttribute('aria-pressed')).toBe('true'));
    expect(deep.title).toContain('自动关掉');

    setControlValue(root.querySelector<HTMLTextAreaElement>('[data-ui="text"]')!, '1+1 为什么等于 2');
    root.querySelector<HTMLButtonElement>('.xchat-send')!.click();
    const send = await waitFor(() => {
      const call = tauri.invoke.mock.calls.find(([cmd]) => cmd === 'cmd_chat_send');
      expect(call).toBeDefined();
      return call![1] as { request: { turn_id: string; deep_think: boolean } };
    });
    expect(send.request.deep_think).toBe(true);
    tauri.handlers.get('evt_chat_stream')!({
      payload: { turn_id: send.request.turn_id, kind: 'reasoning', text: '先想想加法的定义' },
    });
    const bubble = await waitFor(() => {
      const bubbles = [...root.querySelectorAll('article[data-role="assistant"] > div')];
      const last = bubbles[bubbles.length - 1] as HTMLElement;
      expect(last.querySelector('.xchat-thinking')).not.toBeNull();
      return last;
    });
    expect(bubble.textContent?.split('思考中').length).toBe(2);
    close();
  });
  it('还没连模型时按 Enter 会说明原因，不是没反应', async () => {
    tauri.invoke.mockImplementation(async (cmd: string) => {
      if (cmd === 'cmd_cloud_status') return { chat_configured: false, model: 'deepseek-flash' };
      if (cmd === 'cmd_chat_history') return { conversation_id: 1, messages: [] };
      return [];
    });
    const root = document.body.appendChild(document.createElement('div'));
    const close = mountChatWindow(root);
    await waitFor(() => expect(root.textContent).toContain('连接 DeepSeek'));
    const input = root.querySelector<HTMLTextAreaElement>('[data-ui="text"]')!;
    setControlValue(input, '你好');
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
    await waitFor(() =>
      expect(root.querySelector('[data-ui="status"]')?.textContent).toContain('设置 → 模型'),
    );
    expect(tauri.invoke.mock.calls.some(([cmd]) => cmd === 'cmd_chat_send')).toBe(false);
    expect(input.value).toBe('你好');
    close();
  });
  it('历史为空时用大白话说明，不用“暂无”这类公文腔', async () => {
    tauri.invoke.mockImplementation(async (cmd: string) => {
      if (cmd === 'cmd_cloud_status') return { chat_configured: true, model: 'deepseek-flash' };
      if (cmd === 'cmd_chat_history') return { conversation_id: null, messages: [] };
      return [];
    });
    const root = document.body.appendChild(document.createElement('div'));
    const close = mountChatWindow(root);
    await waitFor(() => expect(root.querySelector<HTMLButtonElement>('.xchat-send')?.disabled).toBe(false));
    root.querySelector<HTMLButtonElement>('[data-ui="history"]')!.click();
    await waitFor(() =>
      expect(document.querySelector('[data-ui="conversations"]')?.textContent).toContain('还没有对话'),
    );
    expect(document.body.textContent).not.toContain('暂无');
    close();
  });
  it('回复流式输出时往上翻着看，回复结束不会把你拽回底部；自己发消息时照常回到底部', async () => {
    let finish: (v: unknown) => void = () => undefined;
    tauri.invoke.mockImplementation(async (cmd: string) => {
      if (cmd === 'cmd_cloud_status') return { chat_configured: true, model: 'deepseek-flash' };
      if (cmd === 'cmd_chat_history') return { conversation_id: 1, messages: [] };
      if (cmd === 'cmd_chat_send') return new Promise((resolve) => (finish = resolve));
      return [];
    });
    const root = document.body.appendChild(document.createElement('div'));
    const close = mountChatWindow(root);
    await waitFor(() => expect(root.querySelector<HTMLButtonElement>('.xchat-send')?.disabled).toBe(false));
    const feed = root.querySelector<HTMLDivElement>('[data-ui="messages"]')!;
    let top = 0;
    Object.defineProperty(feed, 'scrollHeight', { configurable: true, get: () => 2000 });
    Object.defineProperty(feed, 'clientHeight', { configurable: true, get: () => 400 });
    Object.defineProperty(feed, 'scrollTop', {
      configurable: true,
      get: () => top,
      set: (v: number) => {
        top = Math.min(v, 1600);
      },
    });

    setControlValue(root.querySelector<HTMLTextAreaElement>('[data-ui="text"]')!, '讲个长故事');
    root.querySelector<HTMLButtonElement>('.xchat-send')!.click();
    await waitFor(() => expect(top).toBe(1600));

    await waitFor(() => expect(tauri.invoke.mock.calls.some(([cmd]) => cmd === 'cmd_chat_send')).toBe(true));
    // 用户往上翻
    top = 200;
    feed.dispatchEvent(new Event('scroll'));
    finish({
      conversation_id: 1,
      user: { id: 1, role: 'user', text: '讲个长故事' },
      assistant: { id: 2, role: 'assistant', text: '从前有座山' },
    });
    await waitFor(() => expect(root.querySelector('[data-ui="stop"]')).toBeNull());
    await new Promise((r) => setTimeout(r, 30));
    expect(top).toBe(200);
    close();
  });
  it('小黑回答时用快捷键放剪贴板内容，马上出现在输入栏，不再藏到回答完', async () => {
    mockChat();
    const root = document.body.appendChild(document.createElement('div'));
    const close = mountChatWindow(root);
    await waitFor(() => expect(root.querySelector<HTMLButtonElement>('.xchat-send')?.disabled).toBe(false));
    await waitFor(() => expect(tauri.handlers.has('evt_cloud_clipboard')).toBe(true));
    const input = root.querySelector<HTMLTextAreaElement>('[data-ui="text"]')!;
    setControlValue(input, '讲个故事');
    root.querySelector<HTMLButtonElement>('.xchat-send')!.click();
    await waitFor(() => expect(root.querySelector('[data-ui="stop"]')).not.toBeNull());

    tauri.handlers.get('evt_cloud_clipboard')!({ payload: { text: '复制来的一段话' } });
    await waitFor(() => expect(input.value).toBe('复制来的一段话'));
    expect(root.querySelector('[data-ui="stop"]')).not.toBeNull();
    close();
  });
  it('回答中删掉正在看的对话：不会把草稿存回这个已删的对话，也不会说“留在那个对话的输入栏里”', async () => {
    const store = new Map<string, string>();
    vi.stubGlobal('localStorage', {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => store.set(k, v),
      removeItem: (k: string) => store.delete(k),
    });
    mockChat();
    const root = document.body.appendChild(document.createElement('div'));
    const close = mountChatWindow(root);
    await waitFor(() => expect(root.querySelector<HTMLButtonElement>('.xchat-send')?.disabled).toBe(false));
    const input = root.querySelector<HTMLTextAreaElement>('[data-ui="text"]')!;
    setControlValue(input, '讲个故事');
    root.querySelector<HTMLButtonElement>('.xchat-send')!.click();
    await waitFor(() => expect(root.querySelector('[data-ui="stop"]')).not.toBeNull());
    setControlValue(input, '下一条草稿');

    root.querySelector<HTMLButtonElement>('[data-ui="history"]')!.click();
    const del = await waitFor(() => {
      const b = document.querySelector<HTMLButtonElement>('button[aria-label="删除 甲"]');
      expect(b).not.toBeNull();
      return b!;
    });
    del.click();
    const confirm = await waitFor(() => {
      const b = document.querySelector<HTMLButtonElement>('[data-action="confirm-delete-conv-1"]');
      expect(b).not.toBeNull();
      return b!;
    });
    confirm.click();
    await waitFor(() => expect(tauri.invoke).toHaveBeenCalledWith('cmd_delete_chat_conversation', { id: 1 }));
    await waitFor(() => expect(root.querySelector('[data-ui="stop"]')).toBeNull());
    await new Promise((r) => setTimeout(r, 20));
    expect(store.get('xiaohei.chat.draft.1')).toBeUndefined();
    expect(root.querySelector('[data-ui="status"]')?.textContent).not.toContain('留在原对话');
    expect(input.value).toBe('');
    close();
  });
  it('输入框下面的提示不截成省略号，窄窗口里也能看全', async () => {
    mockChat();
    const root = document.body.appendChild(document.createElement('div'));
    const close = mountChatWindow(root);
    const status = await waitFor(() => {
      const el = root.querySelector<HTMLElement>('[data-ui="status"]');
      expect(el).not.toBeNull();
      return el!;
    });
    expect(status.className).not.toContain('truncate');
    expect(status.className).toContain('break-words');
    close();
  });
});
