import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mountChatWindow } from '../src/ui/ChatWindow';

/**
 * SPEC 红线：聊天里提到整理文件，不经用户点头，绝不会自己开始动文件。
 * 模型给的建议只能变成一张卡片；点了也只是把话放进整理文件窗口的输入框。
 */
const tauri = vi.hoisted(() => ({
  invoke: vi.fn(),
  emit: vi.fn().mockResolvedValue(undefined),
  listen: vi.fn().mockResolvedValue(() => {}),
}));
vi.mock('@tauri-apps/api/core', () => ({ invoke: tauri.invoke }));
vi.mock('@tauri-apps/api/event', () => ({ emit: tauri.emit, listen: tauri.listen }));

const store = new Map<string, string>();
let root: HTMLElement;
let close: () => void;
let reply: Record<string, unknown>;
let handOver: () => string;

beforeEach(() => {
  store.clear();
  vi.stubGlobal('localStorage', {
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => store.set(k, v),
    removeItem: (k: string) => store.delete(k),
  });
  tauri.invoke.mockImplementation(async (cmd: string) => {
    if (cmd === 'cmd_cloud_status') return { chat_configured: true, model: 'deepseek-flash' };
    if (cmd === 'cmd_chat_history') return { conversation_id: null, messages: [] };
    if (cmd === 'cmd_chat_send') return reply;
    if (cmd === 'cmd_chat_execute_intent') return handOver();
    return [];
  });
});
afterEach(() => {
  close();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
  document.body.innerHTML = '';
});

async function say(text: string, extra: Record<string, unknown>): Promise<void> {
  reply = {
    conversation_id: 7,
    user: { id: 1, role: 'user', text },
    assistant: { id: 2, role: 'assistant', text: '好呀' },
    ...extra,
  };
  root = document.body.appendChild(document.createElement('div'));
  close = mountChatWindow(root, { getScene: () => ({ targets: [] }) });
  await vi.waitFor(() => expect(root.querySelector<HTMLButtonElement>('.xchat-send')?.disabled).toBe(false));
  const input = root.querySelector<HTMLTextAreaElement>('textarea[aria-label="给小黑的消息"]')!;
  Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(input, text);
  input.dispatchEvent(new Event('input', { bubbles: true }));
  root.querySelector<HTMLButtonElement>('.xchat-send')!.click();
  await vi.waitFor(() => expect(root.textContent).toContain('好呀'));
}
const officeCalls = () => tauri.invoke.mock.calls.map(([cmd]) => cmd as string).filter((c) => c.startsWith('office_'));

describe('聊天里说「帮我整理文件」', () => {
  it('模型的建议只是一张卡片：不点什么都不发生；点了只打开窗口、把话放进输入框', async () => {
    await say('下载文件夹好乱', {
      office_suggestion: { title: '整理下载文件夹', prompt: '请先给出分类方案', reason: '文件比较多' },
    });
    const card = await vi.waitFor(() => {
      const el = root.querySelector('[data-ui="office-suggestion"]');
      expect(el?.textContent).toContain('整理下载文件夹');
      return el!;
    });
    await new Promise((r) => setTimeout(r, 30));
    expect(officeCalls()).toEqual([]);
    expect(tauri.invoke).not.toHaveBeenCalledWith('cmd_chat_execute_intent', expect.anything());
    expect(store.has('xiaohei.office.prefill')).toBe(false);

    card.querySelector<HTMLButtonElement>('[data-action="open-suggested-office"]')!.click();
    await vi.waitFor(() =>
      expect(tauri.emit).toHaveBeenCalledWith('evt_office_prefill', { prompt: '请先给出分类方案' })
    );
    expect(officeCalls()).toEqual(['office_open']);
  });

  it('用户自己开口交代的：那边正忙时原样告诉用户，不误报成“连不上模型”', async () => {
    handOver = () => {
      throw '整理文件那边正忙，或者正在重新连接，请稍等';
    };
    await say('帮我整理文件', { has_intent: true });
    await vi.waitFor(() => expect(root.textContent).toContain('整理文件那边正忙'));
    expect(root.textContent).not.toContain('连不上模型');
    expect(root.textContent).toContain('帮我整理文件');
  });
});
