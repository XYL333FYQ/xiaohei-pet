import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mountChatWindow } from '../src/ui/ChatWindow';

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

beforeEach(() => {
  const store = new Map<string, string>();
  vi.stubGlobal('localStorage', {
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => store.set(k, v),
    removeItem: (k: string) => store.delete(k),
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.clearAllMocks();
  tauri.listen.mockReset();
  tauri.listen.mockResolvedValue(() => {});
  document.body.innerHTML = '';
});

describe('聊天输入区：复制、图片、菜单、提示', () => {
  it('复制失败时不会显示“已复制”，而是说清楚没复制上', async () => {
    const writeText = vi.fn().mockRejectedValue(new Error('denied'));
    vi.stubGlobal('navigator', { clipboard: { writeText } });
    const execCommand = vi.fn().mockReturnValue(false);
    Object.defineProperty(document, 'execCommand', { configurable: true, value: execCommand });
    tauri.invoke.mockImplementation(async (cmd: string) => {
      if (cmd === 'cmd_cloud_status') return { chat_configured: true, model: 'deepseek-flash' };
      if (cmd === 'cmd_chat_history')
        return { conversation_id: 1, messages: [{ id: 5, role: 'assistant', text: '一段回复' }] };
      return [];
    });
    const root = document.body.appendChild(document.createElement('div'));
    const close = mountChatWindow(root);
    const copy = await vi.waitFor(() => {
      const btn = root.querySelector<HTMLButtonElement>('[data-action="copy-msg-5"]');
      expect(btn).not.toBeNull();
      return btn!;
    });
    copy.click();
    await vi.waitFor(() => expect(writeText).toHaveBeenCalledWith('一段回复'));
    await vi.waitFor(() =>
      expect(root.querySelector('[data-ui="status"]')?.textContent).toContain('没复制上'),
    );
    expect(copy.textContent).not.toContain('已复制');

    // 能复制时照常显示“已复制”
    writeText.mockResolvedValue(undefined);
    copy.click();
    await vi.waitFor(() => expect(copy.textContent).toContain('已复制'));

    close();
    root.remove();
    delete (document as unknown as Record<string, unknown>).execCommand;
  });

  it('选的本地图片太大时，提示里的上限和真正的上限一致（3 MB）', async () => {
    tauri.invoke.mockImplementation(async (cmd: string) => {
      if (cmd === 'cmd_cloud_status') return { chat_configured: true, model: 'deepseek-flash' };
      if (cmd === 'cmd_chat_history') return { conversation_id: 1, messages: [] };
      return [];
    });
    const root = document.body.appendChild(document.createElement('div'));
    const close = mountChatWindow(root);
    await vi.waitFor(() => expect(root.querySelector<HTMLButtonElement>('.xchat-send')?.disabled).toBe(false));

    const picker = root.querySelector<HTMLInputElement>('input[type="file"]')!;
    const big = new File([new Uint8Array(Math.round(3.5 * 1024 * 1024))], 'big.png', { type: 'image/png' });
    Object.defineProperty(picker, 'files', { configurable: true, value: [big] });
    picker.dispatchEvent(new Event('change', { bubbles: true }));

    await vi.waitFor(() => {
      const status = root.querySelector('[data-ui="status"]')?.textContent ?? '';
      expect(status).toContain('3 MB');
      expect(status).not.toContain('4 MB');
    });

    close();
    root.remove();
  });

  it('“添加内容”菜单按 Esc 能收起，焦点回到按钮上', async () => {
    tauri.invoke.mockImplementation(async (cmd: string) => {
      if (cmd === 'cmd_cloud_status') return { chat_configured: true, model: 'deepseek-flash' };
      if (cmd === 'cmd_chat_history') return { conversation_id: 1, messages: [] };
      return [];
    });
    const root = document.body.appendChild(document.createElement('div'));
    const close = mountChatWindow(root);
    await vi.waitFor(() => expect(root.querySelector<HTMLButtonElement>('.xchat-send')?.disabled).toBe(false));

    const trigger = root.querySelector<HTMLButtonElement>('.xchat-tools > button')!;
    trigger.click();
    await vi.waitFor(() => expect(trigger.getAttribute('aria-expanded')).toBe('true'));
    const paste = await vi.waitFor(() => {
      const btn = root.querySelector<HTMLButtonElement>('[data-ui="paste"]');
      expect(btn).not.toBeNull();
      return btn!;
    });
    paste.focus();
    keydown(paste, 'Escape');
    await vi.waitFor(() => expect(root.querySelector('[data-ui="paste"]')).toBeNull());
    expect(document.activeElement).toBe(trigger);
    expect(trigger.getAttribute('aria-expanded')).toBe('false');

    close();
    root.remove();
  });

  it('停止后提示“可以重试”；开始改字后“重试”按钮没了，这句提示也跟着消失', async () => {
    tauri.invoke.mockImplementation(async (cmd: string) => {
      if (cmd === 'cmd_cloud_status') return { chat_configured: true, model: 'deepseek-flash' };
      if (cmd === 'cmd_chat_history') return { conversation_id: 1, messages: [] };
      if (cmd === 'cmd_chat_send') return new Promise(() => undefined);
      return [];
    });
    const root = document.body.appendChild(document.createElement('div'));
    const close = mountChatWindow(root);
    await vi.waitFor(() => expect(root.querySelector<HTMLButtonElement>('.xchat-send')?.disabled).toBe(false));

    const input = root.querySelector<HTMLTextAreaElement>('[data-ui="text"]')!;
    setControlValue(input, '你好');
    root.querySelector<HTMLButtonElement>('.xchat-send')!.click();
    await vi.waitFor(() => expect(root.querySelector('[data-ui="stop"]')).not.toBeNull());
    root.querySelector<HTMLButtonElement>('[data-ui="stop"]')!.click();
    await vi.waitFor(() => {
      expect(root.querySelector('[data-ui="retry"]')).not.toBeNull();
      expect(root.querySelector('[data-ui="status"]')?.textContent).toContain('重试');
    });

    setControlValue(input, '你好呀');
    await vi.waitFor(() => {
      expect(root.querySelector('[data-ui="retry"]')).toBeNull();
      expect(root.querySelector('[data-ui="status"]')?.textContent).toBe('');
    });

    close();
    root.remove();
  });
});
