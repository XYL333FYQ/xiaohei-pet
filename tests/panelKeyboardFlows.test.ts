// 模拟用户点击 / 按键：点击测试里发现的 4 个问题，修好后各自的回归测试。
// 用真实的聊天窗口（mountChatWindow），只把 Tauri 的 invoke / emit / listen 换成假的。
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mountChatWindow } from '../src/ui/ChatWindow';
import { SETTINGS_TABS } from '../src/ui/chatTypes';
import { reminderMinutesError } from '../src/scene/companionTimer';

type Handler = (e: { payload: unknown }) => void;
const bus = vi.hoisted(() => ({ handlers: new Map<string, Handler[]>() }));
const tauri = vi.hoisted(() => ({ invoke: vi.fn(), emit: vi.fn(), listen: vi.fn() }));
vi.mock('@tauri-apps/api/core', () => ({ invoke: tauri.invoke }));
vi.mock('@tauri-apps/api/event', () => ({ emit: tauri.emit, listen: tauri.listen }));

// 和其他测试一样，不引入 @types/node，用 getBuiltinModule 读项目文件
const nodeProcess = (
  globalThis as unknown as {
    process: {
      cwd(): string;
      getBuiltinModule(name: 'node:fs'): {
        readFileSync(path: string, encoding: 'utf8'): string;
        readdirSync(path: string, options: { recursive: true }): string[];
      };
    };
  }
).process;
const fs = nodeProcess.getBuiltinModule('node:fs');
const ROOT = nodeProcess.cwd();
const join = (...parts: string[]) => parts.join('/');
const readFileSync = (path: string, enc: 'utf8') => fs.readFileSync(path, enc);
const WATCH_NEEDS_KEY = (() => {
  const src = readFileSync(join(ROOT, 'src-tauri/src/presence.rs'), 'utf8');
  const m = src.match(/pub const WATCH_NEEDS_KEY: &str = "([^"]+)";/);
  if (!m) throw new Error('presence.rs 里找不到 WATCH_NEEDS_KEY');
  return m[1];
})();

function fire(name: string, payload?: unknown) {
  for (const h of bus.handlers.get(name) ?? []) h({ payload });
}
function setValue(el: HTMLInputElement, value: string) {
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(el, value);
  el.dispatchEvent(new Event('input', { bubbles: true }));
  el.dispatchEvent(new Event('change', { bubbles: true }));
}
/** 像浏览器一样按一个键：先发 keydown，没被拦下的 Tab 再按 DOM 顺序挪焦点。 */
function press(k: string, extra: KeyboardEventInit = {}) {
  const target = (document.activeElement as HTMLElement | null) ?? document.body;
  const ev = new KeyboardEvent('keydown', { key: k, bubbles: true, cancelable: true, ...extra });
  const notCancelled = target.dispatchEvent(ev);
  if (k === 'Tab' && notCancelled) {
    const all = Array.from(
      document.querySelectorAll<HTMLElement>('button:not([disabled]), input:not([disabled]), textarea:not([disabled]), select, a[href], [tabindex]'),
    ).filter((el) => el.tabIndex >= 0 && !(el as HTMLButtonElement).disabled);
    const i = all.indexOf(target);
    const next = extra.shiftKey ? all[(i - 1 + all.length) % all.length] : all[(i + 1) % all.length];
    next?.focus();
  }
}
const $ = <T extends Element = HTMLElement>(sel: string) => document.querySelector<T>(sel);
const tick = (ms = 20) => new Promise((r) => setTimeout(r, ms));

let reminders: Array<{ id: string; label: string; minutesLeft: number }> = [];
let watchReject: string | null = null;

beforeEach(() => {
  const store = new Map<string, string>();
  vi.stubGlobal('localStorage', {
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => store.set(k, v),
    removeItem: (k: string) => store.delete(k),
  });
  bus.handlers.clear();
  reminders = [];
  watchReject = null;
  tauri.listen.mockImplementation(async (name: string, h: Handler) => {
    bus.handlers.set(name, [...(bus.handlers.get(name) ?? []), h]);
    return () => bus.handlers.set(name, (bus.handlers.get(name) ?? []).filter((x) => x !== h));
  });
  tauri.emit.mockImplementation(async (name: string, payload?: any) => {
    if (name === 'evt_reminder_add') {
      reminders = [...reminders, { id: String(reminders.length + 1), label: payload.label, minutesLeft: payload.minutes }];
      setTimeout(() => fire('evt_reminders_changed', reminders), 0);
    } else if (name === 'evt_reminders_request') {
      setTimeout(() => fire('evt_reminders_changed', reminders), 0);
    }
  });
  tauri.invoke.mockImplementation(async (cmd: string) => {
    if (cmd === 'cmd_cloud_status') return { chat_configured: true, model: 'deepseek-flash' };
    if (cmd === 'cmd_chat_history') return { conversation_id: null, messages: [] };
    if (cmd === 'cmd_presence_status')
      return { quiet: false, watch: 'off', focus: 'auto', scope: 'window', target: '', reason: '', epoch: 1 };
    if (cmd === 'cmd_watch_targets') return [{ key: 'w1', title: 'Bilibili 视频', app: 'msedge.exe' }];
    if (cmd === 'cmd_watch_control') {
      if (watchReject) throw watchReject;
      return { quiet: false, watch: 'active', focus: 'auto', scope: 'window', target: 'Bilibili 视频', reason: '', epoch: 2 };
    }
    if (cmd === 'cmd_chat_memories') return [];
    if (cmd === 'cmd_get_settings') return { humanoid_variant: 'black', fullscreen_mode: 'hide', pet_scale: 1 };
    if (cmd === 'cmd_get_autostart') return false;
    return [];
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.clearAllMocks();
  document.body.innerHTML = '';
});

async function openChat() {
  const root = document.body.appendChild(document.createElement('div'));
  const close = mountChatWindow(root);
  await vi.waitFor(() => expect(root.querySelector('.xchat-send')).not.toBeNull());
  await tick();
  return { root, close };
}

async function openSettings(root: HTMLElement) {
  root.querySelector<HTMLButtonElement>('[data-ui="settings"]')!.click();
  return vi.waitFor(() => {
    const list = $('[role="tablist"][aria-label="设置分类"]');
    expect(list).not.toBeNull();
    return list!;
  });
}

const tabLabels = SETTINGS_TABS.map((t) => t.label);

describe('提示里提到的设置页签名，必须是真实存在的页签', () => {
  it('前后端源码里所有「设置的『X』」都对得上设置页签', () => {
    const files = ['src', 'src-tauri/src'].flatMap((dir) =>
      fs
        .readdirSync(join(ROOT, dir), { recursive: true })
        .filter((name) => /\.(rs|ts|tsx)$/.test(name))
        .map((name) => join(ROOT, dir, name)),
    );
    expect(files.length).toBeGreaterThan(50);
    const found: string[] = [];
    for (const f of files) {
      // 两种写法：设置的「模型」，以及「设置 → 模型」/「设置 → 模型 → 高级」
      for (const m of readFileSync(f, 'utf8').matchAll(/设置(?:的|里的|里|中的)?「([^」]+)」|「设置 → ([^」→]+?)(?: → [^」]+)?」/g)) {
        const tab = m[1] ?? m[2];
        found.push(tab);
        expect(tabLabels, `${f} 里写的「${tab}」不是设置页签`).toContain(tab);
      }
    }
    expect(found).toContain('模型');
  });

  it('点击：开始陪看被后端拒绝（Key 不能用了）→ 提示说去「模型」→ 打开设置能点到这个页签', async () => {
    watchReject = WATCH_NEEDS_KEY;
    const { root, close } = await openChat();
    root.querySelector<HTMLButtonElement>('[data-ui="watch"]')!.click();
    const start = await vi.waitFor(() => {
      const b = $<HTMLButtonElement>('[data-watch="start"]');
      expect(b).not.toBeNull();
      expect(b!.disabled).toBe(false);
      return b!;
    });
    start.click();
    const msg = await vi.waitFor(() => {
      const p = $('[data-panel="watch"] [role="status"]');
      expect(p?.textContent).toContain('API Key');
      return p!.textContent!;
    });
    const named = msg.match(/「(?:设置 → )?([^」→]+)」/)?.[1];
    expect(named).toBe('模型');
    $<HTMLButtonElement>('[data-panel="watch"] [data-close]')!.click();
    await vi.waitFor(() => expect($('[data-panel="watch"]')).toBeNull());

    const tablist = await openSettings(root);
    const tab = Array.from(tablist.querySelectorAll<HTMLButtonElement>('[role="tab"]')).find((b) => b.textContent === named);
    expect(tab, `设置里没有「${named}」页签`).toBeTruthy();
    tab!.click();
    await vi.waitFor(() => expect($('[data-page="cloud"]')).not.toBeNull());
    close();
  });
});

describe('提醒：分钟数填错时说清楚原因', () => {
  it('各种错法都有对应说明，填对了没有说明', () => {
    expect(reminderMinutesError('')).toBe('先填多少分钟以后提醒。');
    expect(reminderMinutesError('  ')).toBe('先填多少分钟以后提醒。');
    expect(reminderMinutesError('abc')).toBe('分钟数只能填数字。');
    expect(reminderMinutesError('0')).toBe('最少 1 分钟。');
    expect(reminderMinutesError('0.4')).toBe('最少 1 分钟。');
    expect(reminderMinutesError('-5')).toBe('最少 1 分钟。');
    expect(reminderMinutesError('721')).toBe('最长 12 小时（720 分钟），请填小一点。');
    expect(reminderMinutesError('9999')).toContain('最长 12 小时');
    expect(reminderMinutesError('1')).toBe('');
    expect(reminderMinutesError('720')).toBe('');
    expect(reminderMinutesError('25')).toBe('');
  });

  it('点击：填 0 → 按钮灰掉且旁边写着为什么；清空、填 9999 也一样；改回 30 → 说明消失，能加上提醒', async () => {
    const { root, close } = await openChat();
    root.querySelector<HTMLButtonElement>('[data-ui="reminder"]')!.click();
    const minutes = await vi.waitFor(() => {
      const m = $<HTMLInputElement>('[data-field="reminder-minutes"]');
      expect(m).not.toBeNull();
      return m!;
    });
    const add = () => $<HTMLButtonElement>('[data-action="reminder-add"]')!;
    const error = () => $('[data-field="reminder-minutes-error"]');

    expect(error()).toBeNull();
    expect(add().disabled).toBe(false);

    for (const [value, text] of [
      ['0', '最少 1 分钟。'],
      ['', '先填多少分钟以后提醒。'],
      ['9999', '最长 12 小时（720 分钟），请填小一点。'],
    ] as const) {
      setValue(minutes, value);
      await vi.waitFor(() => expect(error()?.textContent).toBe(text));
      expect(add().disabled).toBe(true);
      expect(minutes.getAttribute('aria-invalid')).toBe('true');
      expect(minutes.getAttribute('aria-describedby')).toBe(error()!.id);
    }

    setValue(minutes, '30');
    await vi.waitFor(() => expect(error()).toBeNull());
    expect(minutes.hasAttribute('aria-invalid')).toBe(false);
    setValue($<HTMLInputElement>('[data-field="reminder-label"]')!, '喝水');
    add().click();
    await vi.waitFor(() => expect(tauri.emit).toHaveBeenCalledWith('evt_reminder_add', { label: '喝水', minutes: 30 }));
    await vi.waitFor(() => expect($('[data-field="reminder-status"]')?.textContent).toContain('30 分钟后'));

    // 点预设也会清掉错误说明
    setValue(minutes, '0');
    await vi.waitFor(() => expect(error()).not.toBeNull());
    $<HTMLButtonElement>('[data-preset="10"]')!.click();
    await vi.waitFor(() => expect(error()).toBeNull());
    close();
  });
});

describe('面板打开时，Tab 只在面板里转', () => {
  for (const panel of ['reminder', 'watch', 'settings', 'history'] as const) {
    it(`点击打开「${panel}」面板，连按 Tab / Shift+Tab 焦点都不会跑到后面的聊天窗口`, async () => {
      const { root, close } = await openChat();
      root.querySelector<HTMLButtonElement>(`[data-ui="${panel}"]`)!.click();
      const dialog = await vi.waitFor(() => {
        const d = $('[role="dialog"]');
        expect(d).not.toBeNull();
        return d!;
      });
      await vi.waitFor(() => expect(dialog.contains(document.activeElement)).toBe(true));
      for (let i = 0; i < 40; i += 1) {
        press('Tab');
        expect(dialog.contains(document.activeElement), `第 ${i + 1} 次 Tab 跑出面板`).toBe(true);
      }
      for (let i = 0; i < 40; i += 1) {
        press('Tab', { shiftKey: true });
        expect(dialog.contains(document.activeElement), `第 ${i + 1} 次 Shift+Tab 跑出面板`).toBe(true);
      }
      close();
    });
  }

  it('点击：最后一个按 Tab 回到第一个（关闭按钮），第一个按 Shift+Tab 到最后一个；焦点被拿到外面时下一次 Tab 拉回来', async () => {
    const { root, close } = await openChat();
    root.querySelector<HTMLButtonElement>('[data-ui="reminder"]')!.click();
    const dialog = await vi.waitFor(() => {
      const d = $('[role="dialog"]');
      expect(d).not.toBeNull();
      return d!;
    });
    const closeBtn = dialog.querySelector<HTMLButtonElement>('[data-close]')!;
    await vi.waitFor(() => expect(document.activeElement).toBe(closeBtn));
    press('Tab', { shiftKey: true });
    const last = document.activeElement as HTMLElement;
    expect(last).not.toBe(closeBtn);
    expect(dialog.contains(last)).toBe(true);
    press('Tab');
    expect(document.activeElement).toBe(closeBtn);

    root.querySelector<HTMLTextAreaElement>('textarea[aria-label="给小黑的消息"]')!.focus();
    press('Tab');
    expect(document.activeElement).toBe(closeBtn);

    // Esc 关掉以后焦点回到打开它的按钮
    press('Escape');
    await vi.waitFor(() => expect($('[role="dialog"]')).toBeNull());
    close();
  });

  it('点击：设置里下拉菜单开着时按 Esc 只关下拉菜单，设置面板还在；再按 Esc 才关面板', async () => {
    const { root, close } = await openChat();
    const tablist = await openSettings(root);
    Array.from(tablist.querySelectorAll<HTMLButtonElement>('[role="tab"]')).find((b) => b.textContent === '陪伴')!.click();
    const trigger = await vi.waitFor(() => {
      const t = $<HTMLButtonElement>('[data-field="effects"]');
      expect(t).not.toBeNull();
      return t!;
    });
    trigger.click();
    await vi.waitFor(() => expect($('[role="listbox"]')).not.toBeNull());
    trigger.focus();
    press('Escape');
    await vi.waitFor(() => expect($('[role="listbox"]')).toBeNull());
    expect($('[role="dialog"]')).not.toBeNull();
    press('Escape');
    await vi.waitFor(() => expect($('[role="dialog"]')).toBeNull());
    close();
  });
});

describe('设置页签支持方向键', () => {
  it('点击打开设置 → Tab 到页签 → →/←/End/Home 切页，焦点跟着走，页面内容跟着换', async () => {
    const { root, close } = await openChat();
    const tablist = await openSettings(root);
    const tabs = () => Array.from(tablist.querySelectorAll<HTMLButtonElement>('[role="tab"]'));
    const selected = () => tabs().find((t) => t.getAttribute('aria-selected') === 'true')!.textContent;

    // 只有选中的页签在 Tab 顺序里
    expect(tabs().filter((t) => t.tabIndex === 0)).toHaveLength(1);
    expect(tabs().find((t) => t.tabIndex === 0)!.textContent).toBe(selected());

    // 从关闭按钮按 Tab，下一个就是页签
    await vi.waitFor(() => expect((document.activeElement as HTMLElement).hasAttribute('data-close')).toBe(true));
    press('Tab');
    expect((document.activeElement as HTMLElement).getAttribute('role')).toBe('tab');
    expect(selected()).toBe('桌面');

    press('ArrowRight');
    await vi.waitFor(() => expect(selected()).toBe('模型'));
    expect(document.activeElement!.textContent).toBe('模型');
    await vi.waitFor(() => expect($('[data-page="cloud"]')).not.toBeNull());

    press('ArrowRight');
    await vi.waitFor(() => expect(selected()).toBe('陪伴'));
    press('End');
    await vi.waitFor(() => expect(selected()).toBe('记忆'));
    press('ArrowRight'); // 到头了绕回第一个
    await vi.waitFor(() => expect(selected()).toBe('桌面'));
    press('ArrowLeft'); // 反方向绕到最后一个
    await vi.waitFor(() => expect(selected()).toBe('记忆'));
    press('Home');
    await vi.waitFor(() => expect(selected()).toBe('桌面'));
    expect(document.activeElement!.textContent).toBe('桌面');
    await vi.waitFor(() => expect($('[data-page="general"]')).not.toBeNull());

    // 切完以后 Tab 从页签直接进到页面内容，不会在四个页签之间挨个停
    expect(tabs().filter((t) => t.tabIndex === 0).map((t) => t.textContent)).toEqual(['桌面']);
    press('Tab');
    expect(tablist.contains(document.activeElement)).toBe(false);
    expect($('[role="dialog"]')!.contains(document.activeElement)).toBe(true);
    close();
  });

  it('桌面页里其他的分段选项（比如发色）也能用方向键', async () => {
    const { root, close } = await openChat();
    await openSettings(root);
    const group = await vi.waitFor(() => {
      const g = $('[role="tablist"][aria-label="小黑的发色"]');
      expect(g).not.toBeNull();
      return g!;
    });
    const tabs = Array.from(group.querySelectorAll<HTMLButtonElement>('[role="tab"]'));
    const start = tabs.findIndex((t) => t.getAttribute('aria-selected') === 'true');
    tabs[start].focus();
    press('ArrowRight');
    const next = (start + 1) % tabs.length;
    await vi.waitFor(() => expect(document.activeElement).toBe(tabs[next]));
    close();
  });
});
