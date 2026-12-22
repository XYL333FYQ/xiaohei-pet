// 第 5 轮：一个全新用户第一次用小黑的完整路线（聊天窗口 + 设置 + 入门引导 + 整理文件窗口）。
// 用真实的窗口组件挂载，只把 Tauri 的 invoke / emit / listen 换成假的，后端状态在这里模拟。
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mountChatWindow } from '../src/ui/ChatWindow';
import { mountOfficeWindow, officeEmptyHint, officeKeyState, problemNeedsKey, type OfficeView } from '../src/ui/OfficeWindow';
import { cloudSavedMessage, companionModeHint } from '../src/ui/panels/SettingsSheet';
import { guideSteps } from '../src/ui/panels/shared';
import { tabbableWithin } from '../src/ui/components/ApplePrimitives';
import { SETTINGS_TABS } from '../src/ui/chatTypes';
import MENU_LABELS from '../src/menuLabels.json';
import { PetContextMenu } from '../src/ui/petContextMenu';

type Handler = (e: { payload: unknown }) => void;
const bus = vi.hoisted(() => ({ handlers: new Map<string, Handler[]>() }));
const tauri = vi.hoisted(() => ({ invoke: vi.fn(), emit: vi.fn(), listen: vi.fn() }));
vi.mock('@tauri-apps/api/core', () => ({ invoke: tauri.invoke }));
vi.mock('@tauri-apps/api/event', () => ({ emit: tauri.emit, listen: tauri.listen }));

const nodeProcess = (
  globalThis as unknown as {
    process: { cwd(): string; getBuiltinModule(name: 'node:fs'): { readFileSync(path: string, enc: 'utf8'): string } };
  }
).process;
const readProject = (rel: string) =>
  nodeProcess.getBuiltinModule('node:fs').readFileSync(`${nodeProcess.cwd()}/${rel}`, 'utf8');

const SHORTCUTS = { chat: 'Ctrl+Alt+Shift+C', capture: 'Ctrl+Alt+Shift+A', boss: 'Ctrl+Alt+Shift+H' };

/** 模拟的后端：一开始什么都没配 */
let backend: {
  configured: boolean;
  pending: Array<{ kind: string }>;
  sent: string[];
};

const $ = <T extends Element = HTMLElement>(sel: string) => document.querySelector<T>(sel);
const tick = (ms = 20) => new Promise((r) => setTimeout(r, ms));
function setValue(el: HTMLInputElement | HTMLTextAreaElement, value: string) {
  const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
  Object.getOwnPropertyDescriptor(proto, 'value')!.set!.call(el, value);
  el.dispatchEvent(new Event('input', { bubbles: true }));
  el.dispatchEvent(new Event('change', { bubbles: true }));
}

beforeEach(() => {
  const store = new Map<string, string>();
  vi.stubGlobal('localStorage', {
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => store.set(k, v),
    removeItem: (k: string) => store.delete(k),
  });
  backend = { configured: false, pending: [], sent: [] };
  bus.handlers.clear();
  tauri.listen.mockImplementation(async (name: string, h: Handler) => {
    bus.handlers.set(name, [...(bus.handlers.get(name) ?? []), h]);
    return () => bus.handlers.set(name, (bus.handlers.get(name) ?? []).filter((x) => x !== h));
  });
  tauri.emit.mockResolvedValue(undefined);
  tauri.invoke.mockImplementation(async (cmd: string, args?: any) => {
    switch (cmd) {
      case 'cmd_cloud_status':
        return { chat_configured: backend.configured, model: 'deepseek-flash', base_url: 'https://api.deepseek.com/v1' };
      case 'cmd_cloud_configure': {
        const key = args?.settings?.chat_key;
        if (typeof key === 'string') backend.configured = key.length > 0;
        return { chat_configured: backend.configured, model: 'deepseek-flash', base_url: 'https://api.deepseek.com/v1' };
      }
      case 'cmd_take_chat_input': {
        const items = backend.pending;
        backend.pending = [];
        return items;
      }
      case 'cmd_chat_history':
        return { conversation_id: null, messages: [] };
      case 'cmd_shortcut_status':
        return SHORTCUTS;
      case 'cmd_presence_status':
        return { quiet: false, watch: 'off', focus: 'auto', scope: 'window', target: '', reason: '', epoch: 1 };
      case 'cmd_get_settings':
        return {
          humanoid_variant: 'black',
          fullscreen_mode: 'hide',
          pet_scale: 1,
          roam_range: 'compact',
          roam_frequency: 'low',
          window_interaction: false,
        };
      case 'cmd_get_autostart':
        return false;
      case 'cmd_chat_send':
        backend.sent.push(args?.request?.text);
        return {
          conversation_id: 1,
          user: { id: 1, role: 'user', text: args?.request?.text },
          assistant: { id: 2, role: 'assistant', text: '你好，我是小黑，很高兴认识你。' },
        };
      default:
        return [];
    }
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

describe('第一步：右键 → 更多 → 入门引导', () => {
  it('菜单里“入门引导”收在“更多”里，点开更多才看得到；点了发出 tray_guide，后端把它转成打开引导', () => {
    const root = document.body.appendChild(document.createElement('div'));
    const onAction = vi.fn();
    const menu = new PetContextMenu({ root, onAction });
    menu.open(20, 20, { variant: 'black', resting: false, quiet: false, watch: 'off', bossHidden: false });
    const visibleLabels = () =>
      Array.from(root.querySelectorAll<HTMLElement>('[role="menuitem"]'))
        .filter((el) => !el.closest('[hidden]'))
        .map((el) => el.querySelector('.xh-apple-menu-label')?.textContent ?? '');
    expect(visibleLabels()).not.toContain(MENU_LABELS.guide);
    // 欢迎气泡里说的路径和菜单真实的名字一致
    expect(visibleLabels()).toContain(MENU_LABELS.more);

    root.querySelector<HTMLButtonElement>('[data-action="more"]')!.click();
    expect(visibleLabels()).toContain(MENU_LABELS.guide);
    const guide = Array.from(root.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')).find(
      (el) => el.querySelector('.xh-apple-menu-label')?.textContent === MENU_LABELS.guide,
    )!;
    guide.click();
    expect(onAction).toHaveBeenCalledWith('tray_guide');
    menu.dispose();

    // Rust 一侧：tray_guide → open_onboarding → 聊天窗口收到 kind=onboarding
    const tray = readProject('src-tauri/src/tray.rs');
    expect(tray).toMatch(/MENU_GUIDE => \{[\s\S]*?open_onboarding/);
    expect(readProject('src-tauri/src/ui_windows.rs')).toMatch(/fn open_onboarding[\s\S]*?Input::Onboarding/);
  });
});

describe('第二步：入门引导', () => {
  it('从菜单打开：四步按顺序讲，用的是用户真实的聊天快捷键；最后一步“去填 API Key”直接到模型页、光标在输入框里', async () => {
    backend.pending = [{ kind: 'onboarding' }];
    const { root, close } = await openChat();
    const sheet = await vi.waitFor(() => {
      const el = $('[data-panel="onboarding"]');
      expect(el).not.toBeNull();
      return el!;
    });
    const titles: string[] = [];
    const texts: string[] = [];
    for (let i = 0; i < 4; i += 1) {
      expect(sheet.querySelector('[data-field="step"]')!.textContent).toBe(`${i + 1} / 4`);
      titles.push(sheet.querySelector('[data-field="guide-title"]')!.textContent!);
      texts.push(sheet.querySelector('[data-field="guide-text"]')!.textContent!);
      expect(sheet.querySelector('[data-field="step"]')!.textContent).toBe(`${i + 1} / 4`);
      if (i < 3) {
        sheet.querySelector<HTMLButtonElement>('[data-field="next"]')!.click();
        await vi.waitFor(() => expect(sheet.querySelector('[data-field="step"]')!.textContent).toBe(`${i + 2} / 4`));
      }
    }
    // 先认识小黑（点、摸、拖），再聊天，最后告诉你更多功能在哪
    expect(titles).toEqual(['打个招呼', '换个地方', '和她聊天', '更多功能在右键']);
    expect(texts[2]).toContain(`按 ${SHORTCUTS.chat}`);
    expect(texts[2]).toContain('「设置 → 模型」');
    expect(texts[3]).toContain('右键 → 更多 → 入门引导');

    const toKey = sheet.querySelector<HTMLButtonElement>('[data-field="open-model"]')!;
    expect(toKey.textContent).toBe('去填 API Key');
    toKey.click();
    await vi.waitFor(() => expect($('[data-page="cloud"]')).not.toBeNull());
    expect($('[data-panel="onboarding"]')).toBeNull();
    await vi.waitFor(() => expect(document.activeElement?.getAttribute('data-field')).toBe('key'));
    close();
    root.remove();
  });

  it('模型已经连好时重看引导：不再催着去填 API Key', async () => {
    backend.configured = true;
    backend.pending = [{ kind: 'onboarding' }];
    const { root, close } = await openChat();
    const sheet = await vi.waitFor(() => {
      const el = $('[data-panel="onboarding"]');
      expect(el).not.toBeNull();
      return el!;
    });
    for (let i = 0; i < 3; i += 1) {
      if (i === 2) expect(sheet.querySelector('[data-field="guide-text"]')!.textContent).toContain('模型已经连好了');
      sheet.querySelector<HTMLButtonElement>('[data-field="next"]')!.click();
      await tick(0);
    }
    expect(sheet.querySelector('[data-field="open-model"]')).toBeNull();
    expect(sheet.querySelector('[data-field="next"]')!.textContent).toBe('开始使用');
    close();
    root.remove();
  });

  it('引导文字：没连模型时说要先填 API Key，连好后不说；没有聊天快捷键时只说双击', () => {
    expect(guideSteps({ chat: 'Ctrl+Alt+Shift+C' })[2].text).toContain('要在「设置 → 模型」里填好 DeepSeek 的 API Key');
    expect(guideSteps({ chat: 'Ctrl+Alt+Shift+C' }, true)[2].text).not.toContain('API Key');
    expect(guideSteps({ chat: null })[2].text.startsWith('双击小黑就能聊天')).toBe(true);
  });
});

describe('第三步：双击打开聊天，还没连模型', () => {
  it('空白页说清楚要先连模型、要准备什么；点「连接 DeepSeek」到模型页，光标在 API Key 输入框', async () => {
    const { root, close } = await openChat();
    const hint = root.querySelector('[data-ui="empty-connect-hint"]')!;
    expect(hint.textContent).toContain('API Key');
    expect(hint.textContent).toContain('「设置 → 模型」');
    const send = root.querySelector<HTMLButtonElement>('.xchat-send')!;
    expect(send.disabled).toBe(true);

    // 写了字按 Enter：告诉用户为什么发不出去，而不是没反应
    const input = root.querySelector<HTMLTextAreaElement>('textarea[aria-label="给小黑的消息"]')!;
    setValue(input, '你好');
    input.closest('form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    await vi.waitFor(() =>
      expect(root.querySelector('[data-ui="status"]')!.textContent).toContain('先在「设置 → 模型」填好 API Key'),
    );
    expect(backend.sent).toEqual([]);

    root.querySelector<HTMLButtonElement>('[data-action="empty-connect-cloud"]')!.click();
    await vi.waitFor(() => expect($('[data-page="cloud"]')).not.toBeNull());
    await vi.waitFor(() => expect(document.activeElement?.getAttribute('data-field')).toBe('key'));
    close();
    root.remove();
  });

  it('填好 API Key 保存 → 底部告诉下一步；关掉设置焦点回到输入栏，草稿还在，能发出去并看到第一条回复', async () => {
    const { root, close } = await openChat();
    const input = root.querySelector<HTMLTextAreaElement>('textarea[aria-label="给小黑的消息"]')!;
    setValue(input, '你好呀');
    root.querySelector<HTMLButtonElement>('[data-action="empty-connect-cloud"]')!.click();
    const key = await vi.waitFor(() => {
      const el = $<HTMLInputElement>('[data-field="key"]');
      expect(el).not.toBeNull();
      // 光标进到输入框，说明面板打开时的初始化已经做完
      expect(document.activeElement).toBe(el);
      return el!;
    });
    setValue(key, '  sk-test-123  ');
    key.form!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    await vi.waitFor(() =>
      expect($('[data-panel="settings"] [role="status"]')!.textContent).toBe('API Key 已保存。关掉设置，就能和小黑聊天了。'),
    );
    expect(tauri.invoke).toHaveBeenCalledWith('cmd_cloud_configure', {
      settings: expect.objectContaining({ chat_key: 'sk-test-123' }),
    });
    // 测试连接现在能点了
    expect($<HTMLButtonElement>('[data-field="test"]')!.disabled).toBe(false);

    // 用 Esc 关掉设置：打开它的「连接 DeepSeek」按钮已经没了，焦点不能掉到页面上
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    await vi.waitFor(() => expect($('[data-panel="settings"]')).toBeNull());
    expect(root.querySelector('[data-action="empty-connect-cloud"]')).toBeNull();
    expect(root.querySelector('[data-ui="empty-connect-hint"]')).toBeNull();
    await vi.waitFor(() => expect(document.activeElement).toBe(input));
    expect(input.value).toBe('你好呀');

    const send = root.querySelector<HTMLButtonElement>('.xchat-send')!;
    expect(send.disabled).toBe(false);
    send.click();
    await vi.waitFor(() => expect(backend.sent).toEqual(['你好呀']));
    await vi.waitFor(() =>
      expect(root.querySelector('[data-ui="messages"]')!.textContent).toContain('很高兴认识你'),
    );
    close();
    root.remove();
  });

  it('没填 API Key 就点保存：不说“已保存”糊弄过去，而是说还回不了消息', async () => {
    const { root, close } = await openChat();
    root.querySelector<HTMLButtonElement>('[data-action="empty-connect-cloud"]')!.click();
    const key = await vi.waitFor(() => {
      const el = $<HTMLInputElement>('[data-field="key"]');
      expect(el).not.toBeNull();
      // 光标进到输入框，说明面板打开时的初始化已经做完
      expect(document.activeElement).toBe(el);
      return el!;
    });
    key.form!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    await vi.waitFor(() =>
      expect($('[data-panel="settings"] [role="status"]')!.textContent).toContain('还没填 API Key'),
    );
    expect(root.querySelector<HTMLButtonElement>('.xchat-send')!.disabled).toBe(true);
    close();
    root.remove();

    expect(cloudSavedMessage(true, true)).toContain('就能和小黑聊天了');
    expect(cloudSavedMessage(false, true)).toBe('模型设置已保存。');
    expect(cloudSavedMessage(false, false)).toContain('还回不了消息');
  });

  it('还没连模型时从托盘、整理文件窗口或聊天窗口右上角点「设置」：直接落在「模型」页，而不是「桌面」页', async () => {
    backend.pending = [{ kind: 'settings' }];
    const { root, close } = await openChat();
    await vi.waitFor(() => expect($('[data-page="cloud"]')).not.toBeNull());
    close();
    root.remove();

    // 聊天窗口右上角的「设置」也一样
    const header = await openChat();
    header.root.querySelector<HTMLButtonElement>('[data-ui="settings"]')!.click();
    await vi.waitFor(() => expect($('[data-page="cloud"]')).not.toBeNull());
    header.close();
    header.root.remove();

    // 连好以后，点「设置」照常打开上次的页（默认「桌面」）
    backend.configured = true;
    backend.pending = [{ kind: 'settings' }];
    const again = await openChat();
    await vi.waitFor(() => expect($('[data-page="general"]')).not.toBeNull());
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    await vi.waitFor(() => expect($('[data-panel="settings"]')).toBeNull());
    again.root.querySelector<HTMLButtonElement>('[data-ui="settings"]')!.click();
    await vi.waitFor(() => expect($('[data-page="general"]')).not.toBeNull());
    again.close();
    again.root.remove();
  });
});

describe('第四步：第一次看设置', () => {
  it('默认打开「桌面」页；每个页签上的每个控件都能用 Tab（分段选项用方向键）够到', async () => {
    backend.configured = true;
    const { root, close } = await openChat();
    root.querySelector<HTMLButtonElement>('[data-ui="settings"]')!.click();
    const dialog = await vi.waitFor(() => {
      const el = $('[data-panel="settings"]');
      expect(el).not.toBeNull();
      return el!;
    });
    await vi.waitFor(() => expect($('[data-page="general"]')).not.toBeNull());
    expect(SETTINGS_TABS[0].value).toBe('general');

    for (const tab of SETTINGS_TABS) {
      const tabBtn = Array.from(dialog.querySelectorAll<HTMLButtonElement>('[role="tab"]')).find(
        (t) => t.textContent === tab.label,
      )!;
      tabBtn.click();
      await vi.waitFor(() => expect($(`[data-page="${tab.value}"]`)).not.toBeNull());
      await tick();
      // 折叠的「高级」也展开看看
      dialog.querySelectorAll('details').forEach((d) => d.setAttribute('open', ''));
      await tick(0);
      const reachable = new Set(tabbableWithin(dialog as HTMLElement));
      const controls = Array.from(
        dialog.querySelectorAll<HTMLElement>('button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), summary'),
      ).filter((el) => !el.closest('[hidden]'));
      const unreachable = controls.filter((el) => {
        if (reachable.has(el)) return false;
        if (el.tagName === 'SUMMARY') return false; // summary 天生能 Tab 到（jsdom 不算）
        // 分段选项 / 页签：组里只有选中的那个在 Tab 顺序里，其余用方向键
        const group = el.closest('[role="radiogroup"], [role="tablist"]');
        if (group && Array.from(group.querySelectorAll<HTMLElement>('[role="radio"], [role="tab"]')).some((x) => reachable.has(x)))
          return false;
        return true;
      });
      expect(unreachable.map((el) => `${tab.label}:${el.outerHTML.slice(0, 80)}`)).toEqual([]);
    }
    close();
    root.remove();
  });

  it('「陪伴」页的说话节奏三档，选中哪档就说明哪档会怎样', async () => {
    backend.configured = true;
    const { root, close } = await openChat();
    root.querySelector<HTMLButtonElement>('[data-ui="settings"]')!.click();
    const tab = await vi.waitFor(() => {
      const el = Array.from(document.querySelectorAll<HTMLButtonElement>('[role="tab"]')).find((t) => t.textContent === '陪伴');
      expect(el).toBeDefined();
      return el!;
    });
    tab.click();
    const hint = await vi.waitFor(() => {
      const el = $('[data-page="companion"] [data-field="mode-hint"]');
      expect(el).not.toBeNull();
      return el!;
    });
    expect(hint.textContent).toBe(companionModeHint('events'));
    const manual = $<HTMLButtonElement>('[data-mode="manual"]')!;
    expect(manual.textContent).toBe('仅陪看时');
    manual.click();
    await vi.waitFor(() => expect(hint.textContent).toBe(companionModeHint('manual')));
    expect(new Set(['events', 'occasional', 'manual'].map((m) => companionModeHint(m as 'events'))).size).toBe(3);
    close();
    root.remove();
  });

  it('模型名称的几个预设按钮会说出哪个是选中的（读屏和键盘用户也知道）', async () => {
    const { root, close } = await openChat();
    root.querySelector<HTMLButtonElement>('[data-action="empty-connect-cloud"]')!.click();
    await vi.waitFor(() => expect($('[data-page="cloud"]')).not.toBeNull());
    const presets = Array.from(document.querySelectorAll<HTMLButtonElement>('[data-field="model-preset"]'));
    expect(presets.length).toBeGreaterThan(0);
    expect(presets.filter((b) => b.getAttribute('aria-pressed') === 'true').map((b) => b.textContent)).toEqual([
      'deepseek-flash',
    ]);
    presets[presets.length - 1].click();
    await vi.waitFor(() => expect(presets[presets.length - 1].getAttribute('aria-pressed')).toBe('true'));
    expect($<HTMLInputElement>('[data-field="model"]')!.value).toBe(presets[presets.length - 1].textContent);
    close();
    root.remove();
  });
});

describe('第五步：第一次打开「让小黑整理文件」，没选文件夹也没连模型', () => {
  const emptyView: OfficeView = {
    path: null,
    connected: false,
    sessions: [],
    session: null,
    messages: [],
    permissions: [],
    questions: [],
    trust: 'ask',
    ambientAllowed: false,
    busy: false,
    problem: null,
    revision: 1,
  } as unknown as OfficeView;

  it('说清先选文件夹；模型那一栏自己展开，并告诉用户 API Key 去哪填；「小黑设置」打开聊天窗口的设置', async () => {
    tauri.invoke.mockImplementation(async (cmd: string) => {
      if (cmd === 'office_get_provider')
        return { shared: true, baseUrl: 'https://api.deepseek.com/v1', model: 'deepseek-flash', hasKey: false };
      if (cmd === 'office_status') return emptyView;
      if (cmd === 'office_check_binary_status') return { ready: true };
      return null;
    });
    const root = document.body.appendChild(document.createElement('div'));
    const close = mountOfficeWindow(root);
    await vi.waitFor(() => expect(root.querySelector('[data-action="empty-pick-folder"]')).not.toBeNull());
    expect(root.querySelector('.xoffice-empty')!.textContent).toContain('先选一个文件夹');
    const prompt = root.querySelector<HTMLTextAreaElement>('textarea[aria-label="要小黑做的事"]')!;
    expect(prompt.disabled).toBe(true);
    // 「小黑动手前要不要问你」是灰的，旁边说为什么
    expect(root.querySelector('[data-ui="trust-locked-hint"]')!.textContent).toBe('先选好文件夹，连上以后才能改。');
    expect(prompt.placeholder).toContain('先在左边选一个文件夹');

    // 没有 API Key：模型栏自动展开，并说去哪里填（沿用聊天时这里没有输入框）
    const keyState = await vi.waitFor(() => {
      const el = root.querySelector('[data-ui="office-key-state"]');
      expect(el).not.toBeNull();
      return el!;
    });
    expect(keyState.textContent).toContain('「小黑设置」');
    expect(keyState.textContent).toContain('「模型」页');
    const settingsBtn = Array.from(root.querySelectorAll<HTMLButtonElement>('button')).find(
      (b) => b.textContent === '小黑设置',
    )!;
    settingsBtn.click();
    await vi.waitFor(() => expect(tauri.invoke).toHaveBeenCalledWith('cmd_open_preferences'));
    // 没 API Key 时不会自己去连
    expect(tauri.invoke).not.toHaveBeenCalledWith('office_connect', expect.anything());
    close();
    root.remove();
  });

  it('没填 API Key 就选了文件夹：红色提示里叫人去「设置 → 模型」，旁边有按钮直接过去（单独设置时展开这里的模型栏）', async () => {
    let shared = true;
    tauri.invoke.mockImplementation(async (cmd: string) => {
      if (cmd === 'office_get_provider')
        return { shared, baseUrl: 'https://api.deepseek.com/v1', model: 'deepseek-flash', hasKey: false };
      if (cmd === 'office_status') return emptyView;
      if (cmd === 'office_check_binary_status') return { ready: true };
      if (cmd === 'office_pick_folder') return 'D:/下载';
      if (cmd === 'office_connect') throw '还没填 API Key，请先在「设置 → 模型」填好';
      return null;
    });
    const root = document.body.appendChild(document.createElement('div'));
    const close = mountOfficeWindow(root);
    const pick = await vi.waitFor(() => {
      const el = root.querySelector<HTMLButtonElement>('[data-action="empty-pick-folder"]');
      expect(el?.disabled).toBe(false);
      return el!;
    });
    pick.click();
    const goKey = await vi.waitFor(() => {
      const el = root.querySelector<HTMLButtonElement>('[role="alert"] [data-action="problem-open-key"]');
      expect(el).not.toBeNull();
      return el!;
    });
    expect(root.querySelector('[role="alert"]')!.textContent).toContain('还没填 API Key');
    goKey.click();
    await vi.waitFor(() => expect(tauri.invoke).toHaveBeenCalledWith('cmd_open_preferences'));
    close();
    root.remove();

    // 单独设置：API Key 填在整理文件窗口自己的模型栏里，按钮把它展开
    shared = false;
    tauri.invoke.mockClear();
    const root2 = document.body.appendChild(document.createElement('div'));
    const close2 = mountOfficeWindow(root2);
    await vi.waitFor(() => expect(root2.querySelector('[data-ui="office-key-state"]')).not.toBeNull());
    root2.querySelector<HTMLButtonElement>('[data-action="toggle-office-model"]')!.click();
    await vi.waitFor(() => expect(root2.querySelector('[data-ui="office-key-state"]')).toBeNull());
    root2.querySelector<HTMLButtonElement>('[data-action="empty-pick-folder"]')!.click();
    const goKey2 = await vi.waitFor(() => {
      const el = root2.querySelector<HTMLButtonElement>('[data-action="problem-open-key"]');
      expect(el).not.toBeNull();
      return el!;
    });
    goKey2.click();
    await vi.waitFor(() => expect(root2.querySelector('[data-ui="office-key-state"]')).not.toBeNull());
    expect(tauri.invoke).not.toHaveBeenCalledWith('cmd_open_preferences');
    close2();
    root2.remove();

    expect(problemNeedsKey('还没填 API Key，请先在「设置 → 模型」填好')).toBe(true);
    expect(problemNeedsKey('整理文件功能刚启动就停了，请检查「设置 → 模型」里的 API Key。')).toBe(true);
    expect(problemNeedsKey('网络不通')).toBe(false);
  });

  it('去聊天窗口填好 API Key 再回到整理文件窗口：旧的红色提示收掉，选好的文件夹自己连上', async () => {
    let hasKey = false;
    let view: OfficeView = { ...emptyView };
    tauri.invoke.mockImplementation(async (cmd: string, args?: any) => {
      if (cmd === 'office_get_provider')
        return { shared: true, baseUrl: 'https://api.deepseek.com/v1', model: 'deepseek-flash', hasKey };
      if (cmd === 'office_status') return view;
      if (cmd === 'office_check_binary_status') return { ready: true };
      if (cmd === 'office_pick_folder') return 'D:/下载';
      if (cmd === 'office_connect') {
        if (!hasKey) {
          view = { ...view, path: args.path };
          throw '还没填 API Key，请先在「设置 → 模型」填好';
        }
        view = { ...view, path: args.path, connected: true, revision: view.revision + 1 };
        return view;
      }
      return null;
    });
    const root = document.body.appendChild(document.createElement('div'));
    const close = mountOfficeWindow(root);
    const pick = await vi.waitFor(() => {
      const el = root.querySelector<HTMLButtonElement>('[data-action="empty-pick-folder"]');
      expect(el?.disabled).toBe(false);
      return el!;
    });
    pick.click();
    await vi.waitFor(() => expect(root.querySelector('[role="alert"]')?.textContent).toContain('还没填 API Key'));

    // 用户切到聊天窗口填好 API Key，再点回整理文件窗口
    hasKey = true;
    window.dispatchEvent(new Event('focus'));
    await vi.waitFor(() => expect(tauri.invoke).toHaveBeenCalledWith('office_connect', { path: 'D:/下载' }));
    await vi.waitFor(() => expect(root.querySelector('[role="alert"]')).toBeNull());
    await vi.waitFor(() =>
      expect(root.querySelector<HTMLTextAreaElement>('textarea[aria-label="要小黑做的事"]')!.disabled).toBe(false),
    );
    expect(root.querySelector('[data-ui="office-key-state"]')?.textContent).toBe('API Key 已填好');
    expect(root.querySelector('[data-ui="trust-locked-hint"]')).toBeNull();
    close();
    root.remove();
  });

  it('选好文件夹但还没连上时的说明，指向真的存在的地方', () => {
    const hint = officeEmptyHint(false, true);
    expect(hint).toContain('聊天窗口的「设置 → 模型」');
    expect(hint).toContain('「小黑设置」');
    expect(hint).toContain('「重新连接」');
    expect(officeKeyState(true, true)).toBe('API Key 已填好');
    expect(officeKeyState(false, false)).toContain('「保存模型」');
  });

  it('整理文件窗口里也叫 API Key，不叫密钥', () => {
    expect(readProject('src/ui/OfficeWindow.tsx')).not.toContain('密钥');
  });
});
