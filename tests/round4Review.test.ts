import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mountChatWindow } from '../src/ui/ChatWindow';

/** 第 4 轮复查：第 3 轮聊天改动里，截图挂错到别的话上、提示说错的几处。 */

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

describe('第 4 轮复查：停止 / 切换时截图不挂到后写的那条上', () => {
  async function startTurnWithImage(root: HTMLElement) {
    await waitFor(() => expect(root.querySelector<HTMLButtonElement>('.xchat-send')?.disabled).toBe(false));
    await waitFor(() => expect(tauri.handlers.has('evt_cloud_attachment')).toBe(true));
    const input = root.querySelector<HTMLTextAreaElement>('[data-ui="text"]')!;
    tauri.handlers.get('evt_cloud_attachment')!({ payload: { image: PNG } });
    await waitFor(() => expect(root.querySelector('[data-ui="attachment"]')).not.toBeNull());
    setControlValue(input, '看看这张图');
    root.querySelector<HTMLButtonElement>('.xchat-send')!.click();
    await waitFor(() => expect(root.querySelector('[data-ui="stop"]')).not.toBeNull());
    expect(root.querySelector('[data-ui="attachment"]')).toBeNull();
    setControlValue(input, '下一条：只是文字');
    await waitFor(() => expect(input.value).toBe('下一条：只是文字'));
    return input;
  }

  it('提前写了下一条再点停止：原来那条的截图也不放回，免得跟着下一条发出去', async () => {
    mockChat();
    const root = document.body.appendChild(document.createElement('div'));
    const close = mountChatWindow(root);
    const input = await startTurnWithImage(root);
    root.querySelector<HTMLButtonElement>('[data-ui="stop"]')!.click();
    await waitFor(() => expect(root.querySelector('[data-ui="stop"]')).toBeNull());
    expect(input.value).toBe('下一条：只是文字');
    expect(root.querySelector('[data-ui="attachment"]')).toBeNull();
    expect(root.querySelector('[data-ui="retry"]')).toBeNull();
    close();
  });

  it('提前写了下一条再切到别的对话：切回来只有后写的那条，没有旧截图；提示不说“原话留在输入栏”', async () => {
    mockChat();
    const root = document.body.appendChild(document.createElement('div'));
    const close = mountChatWindow(root);
    const input = await startTurnWithImage(root);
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
    expect(root.querySelector('[data-ui="status"]')?.textContent).not.toContain('原话');

    root.querySelector<HTMLButtonElement>('[data-ui="history"]')!.click();
    const back = await waitFor(() => {
      const btn = conversationButton('甲');
      expect(btn).toBeDefined();
      return btn!;
    });
    back.click();
    await waitFor(() => expect(input.value).toBe('下一条：只是文字'));
    expect(root.querySelector('[data-ui="attachment"]')).toBeNull();
    close();
  });

  it('发送失败后输入栏已写了别的话再切走：失败那条的截图不挂到这句话上', async () => {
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
    await waitFor(() => expect(tauri.handlers.has('evt_cloud_attachment')).toBe(true));
    const input = root.querySelector<HTMLTextAreaElement>('[data-ui="text"]')!;
    tauri.handlers.get('evt_cloud_attachment')!({ payload: { image: PNG } });
    await waitFor(() => expect(root.querySelector('[data-ui="attachment"]')).not.toBeNull());
    setControlValue(input, '看看这张图');
    root.querySelector<HTMLButtonElement>('.xchat-send')!.click();
    await waitFor(() => expect(root.querySelector('[data-ui="turn-error"]')).not.toBeNull());
    // 不点“放回输入栏”，用快捷键放进来一段剪贴板文字（这不会收起失败卡片）
    tauri.handlers.get('evt_cloud_clipboard')!({ payload: { text: '换个话题' } });
    await waitFor(() => expect(input.value).toBe('换个话题'));
    expect(root.querySelector('[data-ui="turn-error"]')).not.toBeNull();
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
    await waitFor(() => expect(input.value).toBe('换个话题'));
    expect(root.querySelector('[data-ui="attachment"]')).toBeNull();
    close();
  });
});

describe('第 4 轮复查：新对话的第一条回答中提前写的下一条', () => {
  it('回答回来后草稿跟着搬到这个对话，点“新对话”不会冒出这段旧字', async () => {
    let resolveSend: (v: unknown) => void = () => undefined;
    tauri.invoke.mockImplementation(async (cmd: string, args?: { conversationId?: number }) => {
      if (cmd === 'cmd_cloud_status') return { chat_configured: true, model: 'deepseek-flash' };
      if (cmd === 'cmd_chat_history') return { conversation_id: args?.conversationId ?? null, messages: [] };
      if (cmd === 'cmd_chat_conversations') return [];
      if (cmd === 'cmd_chat_send') return new Promise((r) => { resolveSend = r; });
      return [];
    });
    const root = document.body.appendChild(document.createElement('div'));
    const close = mountChatWindow(root);
    await waitFor(() => expect(root.querySelector<HTMLButtonElement>('.xchat-send')?.disabled).toBe(false));
    await waitFor(() => expect(tauri.handlers.has('evt_cloud_clipboard')).toBe(true));
    const input = root.querySelector<HTMLTextAreaElement>('[data-ui="text"]')!;
    setControlValue(input, '你好');
    root.querySelector<HTMLButtonElement>('.xchat-send')!.click();
    await waitFor(() => expect(root.querySelector('[data-ui="stop"]')).not.toBeNull());
    tauri.handlers.get('evt_cloud_clipboard')!({ payload: { text: '回答中贴进来的' } });
    await waitFor(() => expect(input.value).toBe('回答中贴进来的'));
    expect(localStorage.getItem('xiaohei.chat.draft.new')).toBe('回答中贴进来的');

    resolveSend({
      conversation_id: 9,
      user: { id: 1, role: 'user', text: '你好' },
      assistant: { id: 2, role: 'assistant', text: '你好呀' },
    });
    await waitFor(() => expect(root.querySelector('[data-ui="stop"]')).toBeNull());
    expect(localStorage.getItem('xiaohei.chat.draft.new')).toBeNull();
    expect(localStorage.getItem('xiaohei.chat.draft.9')).toBe('回答中贴进来的');
    expect(input.value).toBe('回答中贴进来的');
    close();
  });
});

describe('第 4 轮复查：防 T 字的手臂速度', () => {
  it('某只手被程序化手势接管（比如挥手）时速度也清零，恢复后不按跳过之前的方向选抬 / 压', () => {
    const proc = (globalThis as unknown as {
      process: { cwd(): string; getBuiltinModule(name: 'node:fs'): { readFileSync(p: string, e: 'utf8'): string } };
    }).process;
    const src = proc.getBuiltinModule('node:fs').readFileSync(`${proc.cwd()}/src/scene/vrmRig.ts`, 'utf8');
    const body = src.slice(src.indexOf('const keepArmsOutOfTPose'), src.indexOf('const keepHandsOutOfSkirt'));
    expect(body).toMatch(/if \(skip\[side\]\) \{[^}]*tPosePrevElev\[side\] = NaN;[^}]*tPoseElevVel\[side\] = 0;\s*\}\s*if \(skip\[side\]\) continue;/);
  });
});
