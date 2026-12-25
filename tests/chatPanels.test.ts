import React from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { HistoryDrawer, ReminderSheet, SettingsSheet, WatchSheet } from '../src/ui/ChatPanels';
import { TTS_STORAGE_KEY } from '../src/scene/tts';

const tauri = vi.hoisted(() => ({
  invoke: vi.fn(),
  emit: vi.fn().mockResolvedValue(undefined),
  listen: vi.fn().mockResolvedValue(() => {}),
}));
vi.mock('@tauri-apps/api/core', () => ({ invoke: tauri.invoke }));
vi.mock('@tauri-apps/api/event', () => ({ emit: tauri.emit, listen: tauri.listen }));

let root: Root | null = null;
let container: HTMLDivElement | null = null;

function mount(element: React.ReactElement): HTMLDivElement {
  container = document.body.appendChild(document.createElement('div'));
  root = createRoot(container);
  React.act(() => {
    root!.render(element);
  });
  return container;
}

function setInputValue(el: HTMLInputElement, value: string): void {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
  setter?.call(el, value);
  el.dispatchEvent(new Event('input', { bubbles: true }));
  el.dispatchEvent(new Event('change', { bubbles: true }));
}

const storage = new Map<string, string>();

beforeEach(() => {
  storage.clear();
  vi.stubGlobal('localStorage', {
    getItem: (k: string) => storage.get(k) ?? null,
    setItem: (k: string, v: string) => storage.set(k, v),
    removeItem: (k: string) => storage.delete(k),
  });
  vi.stubGlobal('SpeechSynthesisUtterance', class {});
  Object.defineProperty(window, 'speechSynthesis', {
    configurable: true,
    value: {
      getVoices: () => [],
      speak: vi.fn(),
      cancel: vi.fn(),
    },
  });
});

afterEach(() => {
  if (root) {
    React.act(() => {
      root!.unmount();
    });
    root = null;
  }
  container?.remove();
  container = null;
  delete (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__;
  delete (window as unknown as Record<string, unknown>).speechSynthesis;
  vi.unstubAllGlobals();
  vi.clearAllMocks();
  document.body.innerHTML = '';
});

describe('ChatPanels modules', () => {
  it('HistoryDrawer handles search, inline rename, and two-step delete', async () => {
    const onSearch = vi.fn();
    const onRename = vi.fn().mockResolvedValue(undefined);
    const onDelete = vi.fn().mockResolvedValue(undefined);

    const host = mount(
      React.createElement(HistoryDrawer, {
        open: true,
        activeId: 1,
        conversations: [
          { id: 1, title: '早安聊天' },
          { id: 2, title: '临时测试' },
        ],
        onClose: vi.fn(),
        onNew: vi.fn(),
        onSelect: vi.fn(),
        onSearch,
        onRename,
        onDelete,
      }),
    );

    const search = host.querySelector<HTMLInputElement>('input[data-ui="history-search"]')!;
    React.act(() => {
      setInputValue(search, '早安');
    });
    expect(onSearch).toHaveBeenCalledWith('早安');

    const renameBtn = host.querySelector<HTMLButtonElement>('[data-action="rename-conv-1"]')!;
    React.act(() => {
      renameBtn.click();
    });
    const titleInput = host.querySelector<HTMLInputElement>('input[aria-label="新对话标题"]')!;
    React.act(() => {
      setInputValue(titleInput, '重构复盘');
      titleInput.closest('form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    });
    await vi.waitFor(() => expect(onRename).toHaveBeenCalledWith(1, '重构复盘'));

    const delBtn = host.querySelector<HTMLButtonElement>('[data-action="delete-conv-2"]')!;
    React.act(() => {
      delBtn.click();
    });
    expect(onDelete).not.toHaveBeenCalled();

    const confirmBtn = host.querySelector<HTMLButtonElement>('[data-action="confirm-delete-conv-2"]')!;
    React.act(() => {
      confirmBtn.click();
    });
    await vi.waitFor(() => expect(onDelete).toHaveBeenCalledWith(2));
  });

  it('WatchSheet passes latest watch comment to chat via onContinueInChat', () => {
    tauri.invoke.mockResolvedValue([]);
    const onClose = vi.fn();
    const onContinueInChat = vi.fn();

    const host = mount(
      React.createElement(WatchSheet, {
        open: true,
        presence: {
          focus: 'auto',
          quiet: false,
          watch: 'active',
          scope: 'window',
          target: 'VS Code',
          reason: 'watching',
          epoch: 1,
          comment: '这段测试写得很规整。',
        },
        onClose,
        onPresenceUpdate: vi.fn(),
        onContinueInChat,
      }),
    );

    const continueBtn = host.querySelector<HTMLButtonElement>('[data-action="watch-continue-chat"]')!;
    expect(continueBtn).not.toBeNull();
    React.act(() => {
      continueBtn.click();
    });

    expect(onContinueInChat).toHaveBeenCalledTimes(1);
    expect(onContinueInChat.mock.calls[0][0]).toContain('VS Code');
    expect(onContinueInChat.mock.calls[0][0]).toContain('这段测试写得很规整。');
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('WatchSheet says screenshots go to the cloud and will not start without a key', () => {
    tauri.invoke.mockResolvedValue([]);
    const onOpenCloudSettings = vi.fn();
    const props = {
      open: true,
      presence: { focus: 'auto' as const, quiet: false, watch: 'off' as const, scope: 'window' as const, target: '', reason: '', epoch: 0 },
      onClose: vi.fn(),
      onPresenceUpdate: vi.fn(),
      onOpenCloudSettings,
    };
    const host = mount(React.createElement(WatchSheet, { ...props, cloudReady: false }));

    const note = host.querySelector('[data-field="watch-privacy"]');
    expect(note?.textContent).toContain('发给你在设置里连接的云端模型');
    expect(note?.textContent).toContain('网银');
    const start = host.querySelector<HTMLButtonElement>('[data-watch="start"]')!;
    expect(start.disabled).toBe(true);
    expect(host.querySelector('[data-field="watch-needs-key"]')?.textContent).toContain('先在「设置 → 模型」填好 API Key');
    React.act(() => {
      host.querySelector<HTMLButtonElement>('[data-action="watch-connect-cloud"]')!.click();
    });
    expect(onOpenCloudSettings).toHaveBeenCalledTimes(1);

    React.act(() => {
      root!.render(React.createElement(WatchSheet, { ...props, cloudReady: true }));
    });
    expect(host.querySelector<HTMLButtonElement>('[data-watch="start"]')!.disabled).toBe(false);
    expect(host.querySelector('[data-field="watch-needs-key"]')).toBeNull();
    expect(host.querySelector('[data-field="watch-privacy"]')).not.toBeNull();
  });

  it('ReminderSheet sends a checked reminder to Xiaohei, lists what is waiting and can cancel it', async () => {
    let onChanged: ((e: { payload: unknown }) => void) | undefined;
    tauri.listen.mockImplementation(async (name: string, handler: (e: { payload: unknown }) => void) => {
      if (name === 'evt_reminders_changed') onChanged = handler;
      return () => {};
    });
    tauri.emit.mockClear();
    const host = mount(React.createElement(ReminderSheet, { open: true, onClose: vi.fn() }));
    await vi.waitFor(() => expect(tauri.emit).toHaveBeenCalledWith('evt_reminders_request'));

    const label = host.querySelector<HTMLInputElement>('[data-field="reminder-label"]')!;
    React.act(() => setInputValue(label, '喝水'));
    React.act(() => host.querySelector<HTMLButtonElement>('[data-preset="25"]')!.click());
    await React.act(async () => {
      host.querySelector<HTMLButtonElement>('[data-action="reminder-add"]')!.click();
    });
    expect(tauri.emit).toHaveBeenCalledWith('evt_reminder_add', { label: '喝水', minutes: 25 });
    await vi.waitFor(() =>
      expect(host.querySelector('[data-field="reminder-status"]')?.textContent).toContain('25 分钟后小黑提醒你“喝水”'),
    );

    // 分钟数填错时不能提交
    const minutes = host.querySelector<HTMLInputElement>('[data-field="reminder-minutes"]')!;
    React.act(() => setInputValue(minutes, '0'));
    expect(host.querySelector<HTMLButtonElement>('[data-action="reminder-add"]')!.disabled).toBe(true);

    React.act(() => onChanged?.({ payload: [{ id: 'rem-1', label: '喝水', minutesLeft: 25 }] }));
    const row = host.querySelector('[data-reminder="rem-1"]')!;
    expect(row.textContent).toContain('还有 25 分钟');
    React.act(() => row.querySelector<HTMLButtonElement>('[data-action="reminder-cancel"]')!.click());
    expect(tauri.emit).toHaveBeenCalledWith('evt_reminder_cancel', { id: 'rem-1' });
    tauri.listen.mockResolvedValue(() => {});
  });

  it('SettingsSheet renders default-off TTS toggle and emits preview event for custom animation', async () => {
    tauri.invoke.mockImplementation(async (cmd: string) => {
      if (cmd === 'cmd_get_autostart') return false;
      if (cmd === 'cmd_presence_status') return { quiet: false, watch: 'off', focus: 'auto' };
      if (cmd === 'cmd_list_custom_animations') {
        return [
          {
            id: 'happy_hop',
            label: '开心跳',
            description: '轻快原地小跳',
            loop_clip: false,
            file_name: 'happy_hop.vrma',
            file_size: 2048,
          },
        ];
      }
      if (cmd === 'cmd_get_settings') {
        return { humanoid_variant: 'black', fullscreen_mode: 'hide', pet_scale: 1 };
      }
      return [];
    });

    const host = mount(
      React.createElement(SettingsSheet, {
        open: true,
        activeTab: 'general',
        onTabChange: vi.fn(),
        cloud: { chat_configured: false, model: 'deepseek-flash', base_url: 'https://api.deepseek.com' },
        onCloudChange: vi.fn(),
        presence: {
          quiet: false,
          watch: 'off',
          focus: 'auto',
          scope: 'window',
          target: '',
          reason: '',
          epoch: 1,
        },
        onPresenceUpdate: vi.fn(),
        shortcuts: {},
        onShortcutsUpdate: vi.fn(),
        memoryRefreshToken: 0,
        onClose: vi.fn(),
        onOpenOnboarding: vi.fn(),
      }),
    );

    // 角色大小滑块只到 145%：再往上窗口装不下，以前拖到 250% 看起来和 145% 一样大
    const scaleSlider = host.querySelector<HTMLInputElement>('input[data-field="scale"]');
    expect(scaleSlider?.max).toBe('1.45');

    const ttsToggle = host.querySelector<HTMLInputElement>('input[data-field="tts-enabled"]')!;
    expect(ttsToggle).not.toBeNull();
    expect(ttsToggle.disabled).toBe(false);
    expect(ttsToggle.checked).toBe(false);

    React.act(() => {
      ttsToggle.click();
    });
    expect(storage.get(TTS_STORAGE_KEY)).toBe('true');

    await vi.waitFor(() => {
      expect(host.querySelector('[data-action="preview-anim-happy_hop"]')).not.toBeNull();
    });

    const previewBtn = host.querySelector<HTMLButtonElement>('[data-action="preview-anim-happy_hop"]')!;
    React.act(() => {
      previewBtn.click();
    });
    expect(tauri.emit).toHaveBeenCalledWith('evt_preview_animation', { clipId: 'happy_hop' });
  });

  it('SettingsSheet memory page shows the count and warns before the 300 cap drops old memories', async () => {
    const full = Array.from({ length: 285 }, (_, i) => ({ id: i + 1, text: `记忆 ${i + 1}` }));
    tauri.invoke.mockImplementation(async (cmd: string) => {
      if (cmd === 'cmd_get_autostart') return false;
      if (cmd === 'cmd_presence_status') return { quiet: false, watch: 'off', focus: 'auto' };
      if (cmd === 'cmd_get_settings') return { humanoid_variant: 'black', fullscreen_mode: 'hide', pet_scale: 1 };
      if (cmd === 'cmd_chat_memories') return full;
      return [];
    });

    const host = mount(
      React.createElement(SettingsSheet, {
        open: true,
        activeTab: 'memory',
        onTabChange: vi.fn(),
        cloud: { chat_configured: true, model: 'deepseek-flash', base_url: 'https://api.deepseek.com' },
        onCloudChange: vi.fn(),
        presence: { quiet: false, watch: 'off', focus: 'auto', scope: 'window', target: '', reason: '', epoch: 1 },
        onPresenceUpdate: vi.fn(),
        shortcuts: {},
        onShortcutsUpdate: vi.fn(),
        memoryRefreshToken: 0,
        onClose: vi.fn(),
        onOpenOnboarding: vi.fn(),
      }),
    );

    await vi.waitFor(() => {
      expect(host.querySelector('[data-field="memory-capacity"]')?.textContent).toContain('已记住 285 / 300 条');
    });
    const warning = host.querySelector('[data-field="memory-full-warning"]');
    expect(warning?.textContent).toContain('记忆快满了');
    expect(warning?.textContent).toContain('你亲手添加或改过的会留到最后');
  });

  it('SettingsSheet sound toggle description names every interaction sound, including the bonk', async () => {
    tauri.invoke.mockImplementation(async (cmd: string) => {
      if (cmd === 'cmd_get_autostart') return false;
      if (cmd === 'cmd_get_settings') return { humanoid_variant: 'black', fullscreen_mode: 'hide', pet_scale: 1 };
      return [];
    });
    const host = mount(
      React.createElement(SettingsSheet, {
        open: true,
        activeTab: 'general',
        onTabChange: vi.fn(),
        cloud: { chat_configured: false, model: 'deepseek-flash', base_url: 'https://api.deepseek.com' },
        onCloudChange: vi.fn(),
        presence: { quiet: false, watch: 'off', focus: 'auto', scope: 'window', target: '', reason: '', epoch: 1 },
        onPresenceUpdate: vi.fn(),
        shortcuts: {},
        onShortcutsUpdate: vi.fn(),
        memoryRefreshToken: 0,
        onClose: vi.fn(),
        onOpenOnboarding: vi.fn(),
      }),
    );
    expect(host.textContent).toContain('摔晕时的“咚”');
    expect(host.textContent).toContain('打招呼、摸头、传送门、摔晕时的“咚”时播放很轻的短音效');
  });

  it('SettingsSheet supports behavior presets and fine-grained desktop freedom controls', async () => {
    (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__ = {};
    let saved: Record<string, unknown> = {
      humanoid_variant: 'black', fullscreen_mode: 'hide', pet_scale: 1,
      roam_range: 'normal', roam_frequency: 'medium', window_interaction: true,
    };
    tauri.invoke.mockImplementation(async (cmd: string, args?: Record<string, unknown>) => {
      if (cmd === 'cmd_get_autostart') return false;
      if (cmd === 'cmd_presence_status') return { quiet: false, watch: 'off', focus: 'auto' };
      if (cmd === 'cmd_list_custom_animations') return [];
      if (cmd === 'cmd_get_settings') {
        return {
          humanoid_variant: 'black',
          fullscreen_mode: 'hide',
          pet_scale: 1,
          roam_range: 'normal',
          roam_frequency: 'medium',
          window_interaction: true,
        };
      }
      if (cmd === 'cmd_save_settings') {
        // 和真后端一样：返回合并后的完整设置
        saved = { ...saved, ...(args?.settings as Record<string, unknown>) };
        return saved;
      }
      return [];
    });

    const host = mount(
      React.createElement(SettingsSheet, {
        open: true,
        activeTab: 'general',
        onTabChange: vi.fn(),
        cloud: { chat_configured: false, model: 'deepseek-flash', base_url: 'https://api.deepseek.com' },
        onCloudChange: vi.fn(),
        presence: {
          quiet: false,
          watch: 'off',
          focus: 'auto',
          scope: 'window',
          target: '',
          reason: '',
          epoch: 1,
        },
        onPresenceUpdate: vi.fn(),
        shortcuts: {},
        onShortcutsUpdate: vi.fn(),
        memoryRefreshToken: 0,
        onClose: vi.fn(),
        onOpenOnboarding: vi.fn(),
      }),
    );

    const freedomSection = host.querySelector('[data-section="behavior-freedom"]')!;
    expect(freedomSection).not.toBeNull();

    // 点击“活泼探索”预设
    const livelyBtn = host.querySelector<HTMLButtonElement>('[data-preset="lively"]')!;
    await React.act(async () => {
      livelyBtn.click();
      await Promise.resolve();
    });
    expect(tauri.invoke).toHaveBeenCalledWith('cmd_save_settings', {
      settings: { roam_range: 'wide', roam_frequency: 'high', window_interaction: true },
    });

    // 选了预设时三个细项收起来，点“自定义”才展开
    expect(host.querySelector('[data-section="behavior-custom"]')).toBeNull();
    await React.act(async () => {
      host.querySelector<HTMLButtonElement>('[data-action="toggle-custom-behavior"]')!.click();
      await Promise.resolve();
    });
    expect(host.querySelector('[data-section="behavior-custom"]')).not.toBeNull();

    // 关闭“爬到窗口上坐着”开关，状态应切换为自定义
    const winSwitch = host.querySelector<HTMLInputElement>('input[data-field="window-interaction"]')!;
    await React.act(async () => {
      winSwitch.click();
      await Promise.resolve();
    });
    expect(tauri.invoke).toHaveBeenCalledWith('cmd_save_settings', {
      settings: { window_interaction: false },
    });
    await vi.waitFor(() => {
      expect(freedomSection.textContent).toContain('自定义（正在使用）');
    });
    // 预设只管走动，不再顺带改“陪伴”页的说话节奏
    expect(window.localStorage.getItem('xiaohei.companion.v1')).toBeNull();
  });
});
