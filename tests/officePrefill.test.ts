import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mountOfficeWindow, type OfficeView } from '../src/ui/OfficeWindow';

/** 聊天里点“交给小黑处理”把任务带进办公窗口：带进来的字不能丢，也不能冲掉用户已经写的字。 */

const tauri = vi.hoisted(() => ({
  invoke: vi.fn(),
  listen: vi.fn().mockResolvedValue(() => {}),
}));
vi.mock('@tauri-apps/api/core', () => ({ invoke: tauri.invoke }));
vi.mock('@tauri-apps/api/event', () => ({ listen: tauri.listen }));

const store = new Map<string, string>();

function connectedView(): OfficeView {
  return {
    path: 'D:/demo',
    connected: true,
    sessions: [{ id: 'sess-1', title: '整理' }],
    session: 'sess-1',
    messages: [],
    permissions: [],
    questions: [],
    trust: 'ask',
    ambientAllowed: false,
    busy: false,
    problem: null,
    revision: 3,
  };
}

function mockBackend(): void {
  tauri.invoke.mockImplementation(async (cmd: string) => {
    if (cmd === 'office_get_provider')
      return { shared: true, baseUrl: 'https://api.deepseek.com/v1', model: 'deepseek-flash', hasKey: true };
    if (cmd === 'office_check_binary_status') return { ready: true, version: '0.102.0', pathHint: '', guide: '' };
    return connectedView();
  });
}

function setControlValue(el: HTMLTextAreaElement, value: string): void {
  Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set?.call(el, value);
  el.dispatchEvent(new Event('input', { bubbles: true }));
}

beforeEach(() => {
  store.clear();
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

describe('办公窗口：从聊天带进来的任务', () => {
  it('办公窗口刚打开时，带进来的任务不会被读出来的空草稿冲掉，并记成这个对话的草稿', async () => {
    store.set('xiaohei.office.prefill', '把下载文件夹按类型整理一下');
    mockBackend();
    const root = document.body.appendChild(document.createElement('div'));
    const unmount = mountOfficeWindow(root);

    const textarea = await vi.waitFor(() => {
      const el = root.querySelector<HTMLTextAreaElement>('textarea[aria-label="要小黑做的事"]');
      expect(el?.disabled).toBe(false);
      return el!;
    });
    await new Promise((r) => setTimeout(r, 20));
    expect(textarea.value).toBe('把下载文件夹按类型整理一下');
    expect(store.get('xiaohei.office.prefill')).toBeUndefined();
    expect(store.get('xiaohei.office.draft.' + JSON.stringify(['D:/demo', 'sess-1']))).toBe(
      '把下载文件夹按类型整理一下',
    );

    unmount();
    root.remove();
  });

  it('窗口开着时又带进来一条任务：已经写了的字留着，新任务接在后面', async () => {
    const handlers = new Map<string, (e: { payload: unknown }) => void>();
    tauri.listen.mockImplementation(async (event: string, fn: (e: { payload: unknown }) => void) => {
      handlers.set(event, fn);
      return () => undefined;
    });
    mockBackend();
    const root = document.body.appendChild(document.createElement('div'));
    const unmount = mountOfficeWindow(root);

    const textarea = await vi.waitFor(() => {
      const el = root.querySelector<HTMLTextAreaElement>('textarea[aria-label="要小黑做的事"]');
      expect(el?.disabled).toBe(false);
      expect(handlers.has('evt_office_prefill')).toBe(true);
      return el!;
    });
    setControlValue(textarea, '先别动照片文件夹');
    await vi.waitFor(() => expect(textarea.value).toBe('先别动照片文件夹'));

    handlers.get('evt_office_prefill')!({ payload: { prompt: '总结一下本周的会议记录' } });
    await vi.waitFor(() => expect(textarea.value).toBe('先别动照片文件夹\n\n总结一下本周的会议记录'));
    expect(store.get('xiaohei.office.draft.' + JSON.stringify(['D:/demo', 'sess-1']))).toBe(
      '先别动照片文件夹\n\n总结一下本周的会议记录',
    );

    // 同一条任务再带一次（比如连点了两下）不会重复接上
    handlers.get('evt_office_prefill')!({ payload: { prompt: '总结一下本周的会议记录' } });
    await new Promise((r) => setTimeout(r, 20));
    expect(textarea.value).toBe('先别动照片文件夹\n\n总结一下本周的会议记录');

    unmount();
    root.remove();
  });
});
