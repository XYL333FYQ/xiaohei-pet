import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mountChatWindow } from '../src/ui/ChatWindow';
import { mountOfficeWindow, type OfficeView } from '../src/ui/OfficeWindow';

/** 第 5 轮复查：剪贴板粘贴也要收掉“重试”；换文件夹后没回答的「不用问我」确认不再自己弹回来。 */

const tauri = vi.hoisted(() => ({
  invoke: vi.fn(),
  emit: vi.fn().mockResolvedValue(undefined),
  listen: vi.fn(),
  handlers: new Map<string, (evt: { payload: unknown }) => void>(),
}));
vi.mock('@tauri-apps/api/core', () => ({ invoke: tauri.invoke }));
vi.mock('@tauri-apps/api/event', () => ({ emit: tauri.emit, listen: tauri.listen }));

const waitFor = <T,>(fn: () => T | Promise<T>) => vi.waitFor(fn, { timeout: 5000 });

function setControlValue(el: HTMLTextAreaElement, value: string): void {
  Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set?.call(el, value);
  el.dispatchEvent(new Event('input', { bubbles: true }));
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

describe('第 5 轮：剪贴板粘贴和打字一样收掉“重试”', () => {
  it('停止后用快捷键粘贴剪贴板：“重试”按钮和提示一起消失，不会把原话加粘贴内容一起重发', async () => {
    const sent: string[] = [];
    tauri.invoke.mockImplementation(async (cmd: string, args?: Record<string, unknown>) => {
      if (cmd === 'cmd_cloud_status') return { chat_configured: true, model: 'deepseek-flash' };
      if (cmd === 'cmd_chat_history') return { conversation_id: 1, messages: [] };
      if (cmd === 'cmd_chat_send') {
        sent.push(JSON.stringify(args));
        return new Promise(() => undefined);
      }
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
    root.querySelector<HTMLButtonElement>('[data-ui="stop"]')!.click();
    await waitFor(() => {
      expect(root.querySelector('[data-ui="retry"]')).not.toBeNull();
      expect(root.querySelector('[data-ui="status"]')?.textContent).toContain('重试');
    });
    expect(input.value).toBe('你好');

    tauri.handlers.get('evt_cloud_clipboard')!({ payload: { text: '，粘贴的' } });
    await waitFor(() => {
      expect(input.value).toBe('你好，粘贴的');
      expect(root.querySelector('[data-ui="retry"]')).toBeNull();
      expect(root.querySelector('[data-ui="status"]')?.textContent).toBe('');
    });
    expect(sent).toHaveLength(1);

    close();
    root.remove();
  });
});

function makeView(overrides: Partial<OfficeView> = {}): OfficeView {
  return {
    path: 'D:/a',
    connected: true,
    sessions: [],
    session: 'sess-1',
    messages: [],
    permissions: [],
    questions: [],
    trust: 'ask',
    ambientAllowed: false,
    busy: false,
    problem: null,
    revision: 1,
    ...overrides,
  };
}

describe('第 5 轮：换文件夹后「不用问我」确认作废', () => {
  it('A 弹出确认没回答 → 切到 B → 切回 A：确认不再自己出现，也没有改档位', async () => {
    const view = makeView();
    tauri.invoke.mockImplementation(async (cmd: string) => {
      if (cmd === 'office_get_provider') {
        return { shared: false, baseUrl: 'https://api.deepseek.com/v1', model: 'deepseek-flash', hasKey: true };
      }
      if (cmd === 'office_check_binary_status') return { ready: true, version: '1', pathHint: '', guide: '' };
      return view;
    });
    const root = document.body.appendChild(document.createElement('div'));
    const unmount = mountOfficeWindow(root);
    const fullBtn = await waitFor(() => {
      const btn = root.querySelector<HTMLButtonElement>('[data-trust="full"]');
      expect(btn?.disabled).toBe(false);
      return btn!;
    });
    await waitFor(() => expect(tauri.handlers.has('office-update')).toBe(true));
    fullBtn.click();
    await waitFor(() => expect(root.querySelector('[data-ui="full-trust-confirm"]')).not.toBeNull());

    const update = tauri.handlers.get('office-update')!;
    update({ payload: makeView({ path: 'D:/b', session: 'sess-b', revision: 2 }) });
    await waitFor(() => expect(root.querySelector('[data-ui="full-trust-confirm"]')).toBeNull());
    update({ payload: makeView({ path: 'D:/a', revision: 3 }) });
    // 等切回 A 的界面渲染完，再确认确认框没有回来
    await new Promise((r) => setTimeout(r, 50));
    expect(root.querySelector('[data-ui="full-trust-confirm"]')).toBeNull();
    expect(root.querySelector('[data-trust="ask"]')?.getAttribute('aria-selected')).toBe('true');
    expect(tauri.invoke.mock.calls.filter(([cmd]) => cmd === 'office_set_trust')).toHaveLength(0);
    unmount();
  });
});
