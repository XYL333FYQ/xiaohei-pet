import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SOUND_MUTED_STORAGE_KEY } from '../src/scene/soundEffects';
import { diagnoseChatError, mountChatWindow, tooLongMessage } from '../src/ui/ChatWindow';

const tauri = vi.hoisted(() => ({
  invoke: vi.fn(),
  emit: vi.fn().mockResolvedValue(undefined),
  listen: vi.fn().mockResolvedValue(() => {}),
}));
vi.mock('@tauri-apps/api/core', () => ({ invoke: tauri.invoke }));
vi.mock('@tauri-apps/api/event', () => ({ emit: tauri.emit, listen: tauri.listen }));

function setControlValue(
  el: HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement,
  value: string,
): void {
  const proto =
    el instanceof HTMLTextAreaElement
      ? HTMLTextAreaElement.prototype
      : el instanceof HTMLSelectElement
        ? HTMLSelectElement.prototype
        : HTMLInputElement.prototype;
  const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
  setter?.call(el, value);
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
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.clearAllMocks();
  document.body.innerHTML = '';
});

describe('React ChatWindow', () => {
  it('sends a scoped direct turn and renders the reply after native action validation', async () => {
    tauri.invoke.mockImplementation(async (command: string) => {
      if (command === 'cmd_cloud_status') return { chat_configured: true, model: 'deepseek-flash' };
      if (command === 'cmd_chat_history') return { conversation_id: null, messages: [] };
      if (command === 'cmd_chat_send')
        return {
          conversation_id: 7,
          user: { id: 1, role: 'user', text: '给我敬个礼' },
          assistant: { id: 2, role: 'assistant', text: '收到' },
          action: { steps: [{ kind: 'gesture', gesture: 'salute', side: 'right' }] },
        };
      return [];
    });

    const container = document.body.appendChild(document.createElement('div'));
    const unmount = mountChatWindow(container, { getScene: () => ({ targets: [] }) });

    await vi.waitFor(() => {
      const send = container.querySelector<HTMLButtonElement>('.xchat-send');
      expect(send).not.toBeNull();
      expect(send!.disabled).toBe(false);
    });

    const input = container.querySelector<HTMLTextAreaElement>('textarea[aria-label="给小黑的消息"]')!;
    const send = container.querySelector<HTMLButtonElement>('.xchat-send')!;
    setControlValue(input, '给我敬个礼');
    send.click();

    await vi.waitFor(() =>
      expect(tauri.invoke).toHaveBeenCalledWith('cmd_chat_send', {
        request: expect.objectContaining({
          text: '给我敬个礼',
          scene: { targets: [] },
          turn_id: expect.any(String),
          deep_think: false,
          effects: 'performance',
        }),
      }),
    );

    await vi.waitFor(() => {
      expect(container.querySelector('[data-ui="messages"]')?.textContent).toContain('收到');
      expect(tauri.emit).not.toHaveBeenCalledWith('evt_cloud_pet_reply', expect.anything());
    });

    unmount();
    container.remove();
  });

  it('loads pending shortcut input and waits for a conversation switch before allowing sends', async () => {
    let finishHistory!: (value: unknown) => void;
    tauri.invoke.mockImplementation(async (command: string, args?: { conversationId?: number }) => {
      if (command === 'cmd_cloud_status') return { chat_configured: true, model: 'deepseek-flash' };
      if (command === 'cmd_chat_conversations') return [{ id: 8, title: '旧对话' }];
      if (command === 'cmd_take_chat_input')
        return [
          { kind: 'clipboard', text: '待发送剪贴板内容' },
          { kind: 'attachment', image: 'data:image/jpeg;base64,YWJj', width: 100, height: 80 },
        ];
      if (command === 'cmd_chat_history' && args?.conversationId === 8) {
        return new Promise((resolve) => {
          finishHistory = resolve;
        });
      }
      return { conversation_id: null, messages: [] };
    });

    const container = document.body.appendChild(document.createElement('div'));
    const unmount = mountChatWindow(container);

    await vi.waitFor(() => {
      const input = container.querySelector<HTMLTextAreaElement>('textarea[aria-label="给小黑的消息"]');
      expect(input?.value).toBe('待发送剪贴板内容');
    });
    expect(container.querySelector('img[data-ui="image"]')?.getAttribute('src')).toBe(
      'data:image/jpeg;base64,YWJj',
    );
    expect(tauri.invoke).not.toHaveBeenCalledWith('cmd_chat_send', expect.anything());

    // 打开历史抽屉并切换对话
    container.querySelector<HTMLButtonElement>('[data-ui="history"]')!.click();
    await vi.waitFor(() => {
      const old = [...container.querySelectorAll<HTMLButtonElement>('[data-ui="conversations"] button')].find(
        (el) => el.textContent?.includes('旧对话'),
      );
      expect(old).toBeDefined();
      old!.click();
    });

    await vi.waitFor(() => {
      const send = container.querySelector<HTMLButtonElement>('.xchat-send')!;
      expect(send.disabled).toBe(true);
    });

    finishHistory({ conversation_id: 8, messages: [] });
    await vi.waitFor(() => {
      const send = container.querySelector<HTMLButtonElement>('.xchat-send')!;
      expect(send.disabled).toBe(false);
    });

    unmount();
    container.remove();
  });

  it('keeps screenshot coordinates local until the user sends the draft', async () => {
    const image = 'data:image/jpeg;base64,YWJj';
    const rectangle = { x: -200, y: 25, width: 400, height: 300 };
    tauri.invoke.mockImplementation(async (command: string) => {
      if (command === 'cmd_cloud_status') return { chat_configured: true, model: 'deepseek-flash' };
      if (command === 'cmd_chat_history') return { conversation_id: null, messages: [] };
      if (command === 'cmd_take_chat_input') return [{ kind: 'attachment', image, ...rectangle }];
      if (command === 'cmd_chat_send') throw new Error('Stop after recording the request');
      return [];
    });

    const container = document.body.appendChild(document.createElement('div'));
    const unmount = mountChatWindow(container);

    await vi.waitFor(() => {
      const send = container.querySelector<HTMLButtonElement>('[data-ui="compose"] button[type="submit"]');
      expect(send?.disabled).toBe(false);
      expect(container.querySelector('img[data-ui="image"]')?.getAttribute('src')).toBe(image);
    });
    expect(tauri.invoke).not.toHaveBeenCalledWith('cmd_chat_send', expect.anything());

    container.querySelector<HTMLButtonElement>('[data-ui="compose"] button[type="submit"]')!.click();
    await vi.waitFor(() =>
      expect(tauri.invoke).toHaveBeenCalledWith('cmd_chat_send', {
        request: expect.objectContaining({ text: '看看这张截图。', image, image_rect: rectangle }),
      }),
    );

    unmount();
    container.remove();
  });

  it('streams only this turn, drops late text on switch, and restores the interrupted draft', async () => {
    let complete!: (reply: unknown) => void;
    const events = new Map<string, (e: { payload: unknown }) => void>();
    tauri.listen.mockImplementation(async (event: string, fn: (e: { payload: unknown }) => void) => {
      events.set(event, fn);
      // 只删自己：旧的监听晚一步取消时，不能把新挂上的同名监听也删掉（真实 Tauri 也是各管各的）
      return () => {
        if (events.get(event) === fn) events.delete(event);
      };
    });
    tauri.invoke.mockImplementation(async (cmd: string, args?: { conversationId?: number }) => {
      if (cmd === 'cmd_cloud_status') return { chat_configured: true, model: 'deepseek-flash' };
      if (cmd === 'cmd_chat_history') return { conversation_id: args?.conversationId ?? 1, messages: [] };
      if (cmd === 'cmd_chat_conversations')
        return [
          { id: 1, title: '甲' },
          { id: 2, title: '乙' },
        ];
      if (cmd === 'cmd_chat_send')
        return new Promise((resolve) => {
          complete = resolve;
        });
      return [];
    });

    const root = document.body.appendChild(document.createElement('div'));
    const close = mountChatWindow(root);

    await vi.waitFor(() => {
      expect(root.querySelector<HTMLButtonElement>('.xchat-send')?.disabled).toBe(false);
    });

    root.querySelector<HTMLButtonElement>('[data-ui="deep"]')!.click();
    const input = root.querySelector<HTMLTextAreaElement>('[data-ui="text"]')!;
    setControlValue(input, '一起看星星');
    root.querySelector<HTMLButtonElement>('.xchat-send')!.click();

    await vi.waitFor(() => expect(complete).toBeTypeOf('function'));
    expect(root.querySelector('[data-ui="messages"]')?.textContent).toContain('一起看星星');

    const request = tauri.invoke.mock.calls.find(([cmd]) => cmd === 'cmd_chat_send')![1].request;
    expect(request.deep_think).toBe(true);

    const stream = (turn_id: string, kind: string, text: string) =>
      events.get('evt_chat_stream')!({ payload: { turn_id, kind, text } });
    stream(request.turn_id, 'reasoning', '本轮折叠');
    stream(request.turn_id, 'speech', '抬头');
    stream('不同轮', 'speech', '迟到消息');

    await vi.waitFor(() => {
      const thinkingBtn = root.querySelector<HTMLButtonElement>('.xchat-thinking button');
      expect(thinkingBtn).not.toBeNull();
      thinkingBtn!.click();
    });
    await vi.waitFor(() => {
      expect(root.querySelector('.xchat-thinking')?.textContent).toContain('本轮折叠');
      expect(root.querySelector('[data-ui="messages"]')?.textContent).toContain('抬头');
      expect(root.querySelector('[data-ui="messages"]')?.textContent).not.toContain('迟到消息');
    });

    // 打开历史抽屉切换到“乙”
    root.querySelector<HTMLButtonElement>('[data-ui="history"]')!.click();
    await vi.waitFor(() => {
      const btnB = [...root.querySelectorAll<HTMLButtonElement>('[data-ui="conversations"] button')].find(
        (b) => b.textContent?.includes('乙'),
      );
      expect(btnB).toBeDefined();
      btnB!.click();
    });

    expect(tauri.invoke).toHaveBeenCalledWith('cmd_chat_cancel', { turnId: request.turn_id });
    await vi.waitFor(() => {
      const send = root.querySelector<HTMLButtonElement>('.xchat-send');
      expect(send?.disabled).toBe(false);
    });

    complete({
      conversation_id: 1,
      user: { id: 1, role: 'user', text: '星星' },
      assistant: { id: 2, role: 'assistant', text: '旧回复' },
      has_intent: true,
    });
    stream(request.turn_id, 'speech', '旧回复');
    expect(root.querySelector('[data-ui="messages"]')?.textContent).not.toMatch(/旧回复|本轮折叠/);
    expect(tauri.invoke).not.toHaveBeenCalledWith('cmd_chat_execute_intent', expect.anything());

    // 切回“甲”确认未发出的草稿恢复
    root.querySelector<HTMLButtonElement>('[data-ui="history"]')!.click();
    await vi.waitFor(() => {
      const btnA = [...root.querySelectorAll<HTMLButtonElement>('[data-ui="conversations"] button')].find(
        (b) => b.textContent?.includes('甲'),
      );
      expect(btnA).toBeDefined();
      btnA!.click();
    });
    await vi.waitFor(() => expect(root.querySelector<HTMLTextAreaElement>('[data-ui="text"]')?.value).toBe('一起看星星'));

    close();
    root.remove();
  });

  it('keeps the partial reply and the screenshot after the user stops a streaming turn', async () => {
    const image = 'data:image/jpeg;base64,YWJj';
    const events = new Map<string, (e: { payload: unknown }) => void>();
    tauri.listen.mockImplementation(async (event: string, fn: (e: { payload: unknown }) => void) => {
      events.set(event, fn);
      // 只删自己：旧的监听晚一步取消时，不能把新挂上的同名监听也删掉（真实 Tauri 也是各管各的）
      return () => {
        if (events.get(event) === fn) events.delete(event);
      };
    });
    tauri.invoke.mockImplementation(async (cmd: string) => {
      if (cmd === 'cmd_cloud_status') return { chat_configured: true, model: 'deepseek-flash' };
      if (cmd === 'cmd_chat_history') return { conversation_id: null, messages: [] };
      if (cmd === 'cmd_take_chat_input') return [{ kind: 'attachment', image }];
      if (cmd === 'cmd_chat_send') return new Promise(() => undefined);
      return [];
    });

    const root = document.body.appendChild(document.createElement('div'));
    const close = mountChatWindow(root);

    await vi.waitFor(() => {
      expect(root.querySelector('img[data-ui="image"]')?.getAttribute('src')).toBe(image);
      expect(root.querySelector<HTMLButtonElement>('.xchat-send')?.disabled).toBe(false);
    });

    setControlValue(root.querySelector<HTMLTextAreaElement>('[data-ui="text"]')!, '讲个长故事');
    root.querySelector<HTMLButtonElement>('.xchat-send')!.click();
    await vi.waitFor(() => expect(root.querySelector('[data-ui="stop"]')).not.toBeNull());
    // 发送后截图随本轮一起提交，输入区不再显示
    expect(root.querySelector('img[data-ui="image"]')).toBeNull();

    const request = tauri.invoke.mock.calls.find(([cmd]) => cmd === 'cmd_chat_send')![1].request;
    events.get('evt_chat_stream')!({ payload: { turn_id: request.turn_id, kind: 'speech', text: '从前有座山' } });
    await vi.waitFor(() =>
      expect(root.querySelector('[data-ui="messages"]')?.textContent).toContain('从前有座山'),
    );

    root.querySelector<HTMLButtonElement>('[data-ui="stop"]')!.click();

    await vi.waitFor(() => {
      const stopped = root.querySelector('[data-ui="stopped-turn"]');
      expect(stopped?.textContent).toContain('从前有座山');
      expect(stopped?.textContent).toContain('不会保存到历史');
    });
    expect(tauri.invoke).toHaveBeenCalledWith('cmd_chat_cancel', { turnId: request.turn_id });
    // 截图恢复到输入区，且原文回到输入栏，“重试”可直接重发
    expect(root.querySelector('img[data-ui="image"]')?.getAttribute('src')).toBe(image);
    expect(root.querySelector<HTMLTextAreaElement>('[data-ui="text"]')?.value).toBe('讲个长故事');
    expect(root.querySelector('[data-ui="retry"]')).not.toBeNull();

    close();
    root.remove();
  });

  it('previews image model substitution and exposes a reversible saved memory', async () => {
    const image = 'data:image/jpeg;base64,YWJj';
    tauri.invoke.mockImplementation(async (cmd: string) => {
      if (cmd === 'cmd_cloud_status') return { chat_configured: true, model: 'deepseek-v4-pro' };
      if (cmd === 'cmd_chat_history') return { conversation_id: 4, messages: [] };
      if (cmd === 'cmd_take_chat_input') return [{ kind: 'attachment', image }];
      if (cmd === 'cmd_chat_send')
        return {
          conversation_id: 4,
          user: { id: 1, role: 'user', text: '看看' },
          assistant: { id: 2, role: 'assistant', text: '看到了' },
          new_memories: [{ id: 12, text: '喜欢海蓝色' }],
        };
      return [];
    });

    const root = document.body.appendChild(document.createElement('div'));
    const close = mountChatWindow(root);

    await vi.waitFor(() => expect(root.querySelector('[data-ui="vision"]')?.textContent).toContain('云端模型'));
    expect(tauri.invoke).not.toHaveBeenCalledWith('cmd_chat_send', expect.anything());

    root.querySelector<HTMLButtonElement>('.xchat-send')!.click();
    await vi.waitFor(() =>
      expect(root.querySelector('[data-ui="notice"]')?.textContent).toContain('喜欢海蓝色'),
    );
    expect(tauri.invoke).toHaveBeenCalledWith('cmd_chat_send', {
      request: expect.objectContaining({ use_flash_for_image: true, image }),
    });

    root.querySelector<HTMLButtonElement>('[data-ui="undo"]')!.click();
    await vi.waitFor(() =>
      expect(tauri.invoke).toHaveBeenCalledWith('cmd_delete_chat_memory', { id: 12 }),
    );

    close();
    root.remove();
  });

  it('keeps the independently running watch session and shows its latest comment on returning', async () => {
    const events = new Map<string, (event: { payload: unknown }) => void>();
    tauri.listen.mockImplementation(async (event: string, fn: (e: { payload: unknown }) => void) => {
      events.set(event, fn);
      // 只删自己：旧的监听晚一步取消时，不能把新挂上的同名监听也删掉（真实 Tauri 也是各管各的）
      return () => {
        if (events.get(event) === fn) events.delete(event);
      };
    });
    const active = {
      scope: 'window',
      watch: 'active',
      focus: 'auto',
      quiet: false,
      epoch: 6,
      target: '周报',
      reason: '',
      comment: '这份周报更新了。',
    };
    tauri.invoke.mockImplementation(async (command: string) => {
      if (command === 'cmd_cloud_status') return { chat_configured: false, model: 'deepseek-flash' };
      if (command === 'cmd_chat_history') return { conversation_id: null, messages: [] };
      if (command === 'cmd_presence_status') return active;
      if (command === 'cmd_watch_control') return { ...active, watch: 'paused', epoch: 7 };
      if (command === 'cmd_take_chat_input') return [{ kind: 'onboarding' }];
      return [];
    });

    const root = document.body.appendChild(document.createElement('div'));
    const close = mountChatWindow(root);

    await vi.waitFor(() => expect(root.querySelector('[data-panel="onboarding"]')).not.toBeNull());
    expect(root.querySelector('[data-field="guide-title"]')?.textContent).toContain('打个招呼');

    root.querySelector<HTMLButtonElement>('[data-field="skip"]')!.click();
    await vi.waitFor(() => expect(root.querySelector('[data-panel="onboarding"]')).toBeNull());

    root.querySelector<HTMLButtonElement>('[data-ui="watch"]')!.click();
    await vi.waitFor(() => {
      expect(root.querySelector('[data-panel="watch"]')).not.toBeNull();
      expect(root.querySelector('[data-field="watch-comment"] p')?.textContent).toBe('这份周报更新了。');
    });

    root.querySelector<HTMLButtonElement>('[data-watch="pause"]')!.click();
    await vi.waitFor(() =>
      expect(root.querySelector('[data-ui="watch"]')?.textContent).toContain('陪看已暂停'),
    );

    // epoch=6 的旧状态推送不得回退 epoch=7 的暂停状态
    events.get('evt_presence_changed')!({ payload: active });
    expect(root.querySelector('[data-ui="watch"]')?.textContent).toContain('陪看已暂停');

    close();
    root.remove();
    expect(tauri.invoke).not.toHaveBeenCalledWith('cmd_watch_control', { action: 'stop' });
  });

  it('opens the watch panel directly when pending input requests watch', async () => {
    tauri.invoke.mockImplementation(async (command: string) => {
      if (command === 'cmd_cloud_status') return { chat_configured: true, model: 'deepseek-flash' };
      if (command === 'cmd_chat_history') return { conversation_id: null, messages: [] };
      if (command === 'cmd_take_chat_input') return [{ kind: 'watch' }];
      return [];
    });

    const root = document.body.appendChild(document.createElement('div'));
    const close = mountChatWindow(root);

    await vi.waitFor(() => expect(root.querySelector('[data-panel="watch"]')).not.toBeNull());
    expect(root.querySelector('[data-panel="settings"]')).toBeNull();

    close();
    root.remove();
  });

  it('renders Markdown safely against XSS and copies fenced code blocks', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal('navigator', { clipboard: { writeText } });

    const markdownReply = [
      '## 今日总结',
      '',
      '包含 **重点加粗** 与 `inline_code`。',
      '',
      '- 条目 A',
      '- 条目 B',
      '',
      '| 名称 | 状态 |',
      '| :--- | :--- |',
      '| 渲染 | 正常 |',
      '',
      '```ts',
      'const hello = "world";',
      '```',
      '',
      '<script>window.__xss=1</script>',
      '[危险链接](javascript:alert(1))',
      '[安全链接](https://example.com)',
    ].join('\n');

    tauri.invoke.mockImplementation(async (command: string) => {
      if (command === 'cmd_cloud_status') return { chat_configured: true, model: 'deepseek-flash' };
      if (command === 'cmd_chat_history') {
        return {
          conversation_id: 1,
          messages: [{ id: 10, role: 'assistant', text: markdownReply }],
        };
      }
      return [];
    });

    const root = document.body.appendChild(document.createElement('div'));
    const close = mountChatWindow(root);

    await vi.waitFor(() => expect(root.querySelector('h2')?.textContent).toBe('今日总结'));
    expect(root.querySelector('strong')?.textContent).toBe('重点加粗');
    expect(root.querySelectorAll('table th').length).toBe(2);
    expect(root.querySelector('script')).toBeNull();
    expect(root.textContent).toContain('<script>window.__xss=1</script>');

    const anchors = [...root.querySelectorAll('a')];
    expect(anchors.some((a) => a.getAttribute('href')?.startsWith('javascript:'))).toBe(false);
    expect(anchors.some((a) => a.getAttribute('href') === 'https://example.com/')).toBe(true);

    const copyBtn = root.querySelector<HTMLButtonElement>('button[aria-label="复制代码"]')!;
    copyBtn.click();
    await vi.waitFor(() => {
      expect(writeText).toHaveBeenCalledWith('const hello = "world";');
      expect(copyBtn.textContent).toContain('已复制');
    });

    close();
    root.remove();
  });

  it('saves custom base_url and model id and toggles interaction sound preference', async () => {
    tauri.invoke.mockImplementation(async (command: string, args?: { settings?: Record<string, unknown> }) => {
      if (command === 'cmd_cloud_status') {
        return { chat_configured: true, model: 'deepseek-flash', base_url: 'https://api.deepseek.com' };
      }
      if (command === 'cmd_chat_history') return { conversation_id: null, messages: [] };
      if (command === 'cmd_get_settings') {
        return { humanoid_variant: 'black', fullscreen_mode: 'hide', pet_scale: 1 };
      }
      if (command === 'cmd_cloud_configure') {
        return {
          chat_configured: true,
          model: args?.settings?.model ?? 'deepseek-flash',
          base_url: args?.settings?.base_url ?? 'https://api.deepseek.com',
        };
      }
      return [];
    });

    const root = document.body.appendChild(document.createElement('div'));
    const close = mountChatWindow(root);

    await vi.waitFor(() => expect(root.querySelector('[data-ui="settings"]')).not.toBeNull());
    root.querySelector<HTMLButtonElement>('[data-ui="settings"]')!.click();

    await vi.waitFor(() => expect(root.querySelector('[data-field="sound-enabled"]')).not.toBeNull());
    const soundToggle = root.querySelector<HTMLInputElement>('[data-field="sound-enabled"]')!;
    expect(soundToggle.checked).toBe(true);
    soundToggle.click();
    await vi.waitFor(() => expect(localStorage.getItem(SOUND_MUTED_STORAGE_KEY)).toBe('true'));
    soundToggle.click();
    await vi.waitFor(() => expect(localStorage.getItem(SOUND_MUTED_STORAGE_KEY)).toBe('false'));

    // 切换到模型设置并提交自定义 Base URL + 模型 ID
    root.querySelector<HTMLButtonElement>('[data-tab="cloud"]')!.click();
    await vi.waitFor(() => expect(root.querySelector('[data-field="base-url"]')).not.toBeNull());

    const baseUrlInput = root.querySelector<HTMLInputElement>('[data-field="base-url"]')!;
    const modelInput = root.querySelector<HTMLInputElement>('[data-field="model"]')!;
    const keyInput = root.querySelector<HTMLInputElement>('[data-field="key"]')!;
    setControlValue(baseUrlInput, 'https://openrouter.ai/api/v1');
    setControlValue(modelInput, 'anthropic/claude-3.7-sonnet');
    setControlValue(keyInput, 'sk-custom');

    root.querySelector<HTMLFormElement>('form[data-cloud]')!.dispatchEvent(
      new Event('submit', { bubbles: true, cancelable: true }),
    );

    await vi.waitFor(() =>
      expect(tauri.invoke).toHaveBeenCalledWith('cmd_cloud_configure', {
        settings: {
          base_url: 'https://openrouter.ai/api/v1',
          model: 'anthropic/claude-3.7-sonnet',
          chat_key: 'sk-custom',
        },
      }),
    );

    // 确认已彻底移除所有原生 <select>，全靠 AppleSelect / SegmentedControl 渲染
    expect(root.querySelector('select')).toBeNull();

    close();
    root.remove();
  });

  it('uses SegmentedControl and AppleSelect cleanly inside WatchSheet without any native <select>', async () => {
    tauri.invoke.mockImplementation(async (command: string) => {
      if (command === 'cmd_cloud_status') return { chat_configured: true, model: 'deepseek-flash' };
      if (command === 'cmd_chat_history') return { conversation_id: null, messages: [] };
      if (command === 'cmd_watch_targets') {
        return [{ id: 'win-1', title: '工作文档.md', app: 'Code' }];
      }
      if (command === 'cmd_take_chat_input') return [{ kind: 'watch' }];
      return [];
    });

    const root = document.body.appendChild(document.createElement('div'));
    const close = mountChatWindow(root);

    await vi.waitFor(() => expect(root.querySelector('[data-panel="watch"]')).not.toBeNull());
    expect(root.querySelector('select')).toBeNull();

    // 点击 AppleSelect 打开自定义磨砂列表并选中目标窗口
    const targetTrigger = root.querySelector<HTMLButtonElement>('[data-field="target"]')!;
    targetTrigger.click();
    await vi.waitFor(() => expect(root.querySelector('[role="listbox"]')).not.toBeNull());
    const opt = [...root.querySelectorAll<HTMLElement>('[role="option"]')].find((el) =>
      el.textContent?.includes('工作文档.md'),
    )!;
    opt.click();
    await vi.waitFor(() => expect(targetTrigger.textContent).toContain('工作文档.md'));

    // 切换陪看范围为“跟随前台”时隐藏目标选择框
    root.querySelector<HTMLButtonElement>('[data-scope="foreground"]')!.click();
    await vi.waitFor(() => expect(root.querySelector('[data-field="target-label"]')).toBeNull());

    close();
    root.remove();
  });

  it('displays animation library stats and invokes open-dir and hot rescan inside desktop settings', async () => {
    const events = new Map<string, (e: { payload: unknown }) => void>();
    tauri.listen.mockImplementation(async (event: string, fn: (e: { payload: unknown }) => void) => {
      events.set(event, fn);
      // 只删自己：旧的监听晚一步取消时，不能把新挂上的同名监听也删掉（真实 Tauri 也是各管各的）
      return () => {
        if (events.get(event) === fn) events.delete(event);
      };
    });

    const initialClips = [
      {
        id: 'moonwalk',
        label: '太空步',
        description: '炫酷滑步',
        loop: false,
        file_name: 'moonwalk.vrma',
        file_size: 2048,
      },
    ];
    const rescannedClips = [
      ...initialClips,
      {
        id: 'twirl_spin',
        label: '原地转圈',
        description: '轻快转圈圈',
        loop: true,
        file_name: 'twirl_spin.vrma',
        file_size: 4096,
      },
    ];

    tauri.invoke.mockImplementation(async (command: string, args?: { notify?: boolean }) => {
      if (command === 'cmd_cloud_status') {
        return { chat_configured: true, model: 'deepseek-flash', base_url: 'https://api.deepseek.com' };
      }
      if (command === 'cmd_chat_history') return { conversation_id: null, messages: [] };
      if (command === 'cmd_get_settings') {
        return { humanoid_variant: 'black', fullscreen_mode: 'hide', pet_scale: 1 };
      }
      if (command === 'cmd_list_custom_animations') {
        return args?.notify ? rescannedClips : initialClips;
      }
      if (command === 'cmd_open_animations_dir') {
        return 'C:\\Users\\Demo\\AppData\\Roaming\\xiaohei-pet\\animations';
      }
      return [];
    });

    const root = document.body.appendChild(document.createElement('div'));
    const close = mountChatWindow(root);

    await vi.waitFor(() => expect(root.querySelector('[data-ui="settings"]')).not.toBeNull());
    root.querySelector<HTMLButtonElement>('[data-ui="settings"]')!.click();

    await vi.waitFor(() => {
      const counts = root.querySelector('[data-field="anim-counts"]')?.textContent;
      expect(counts).toContain('内置 12 个');
      expect(counts).toContain('自定义 1 个');
      expect(root.querySelector('[data-field="custom-anim-list"]')?.textContent).toContain('太空步');
    });

    root.querySelector<HTMLButtonElement>('[data-action="open-animations-dir"]')!.click();
    await vi.waitFor(() =>
      expect(tauri.invoke).toHaveBeenCalledWith('cmd_open_animations_dir'),
    );

    root.querySelector<HTMLButtonElement>('[data-action="rescan-animations"]')!.click();
    await vi.waitFor(() => {
      expect(tauri.invoke).toHaveBeenCalledWith('cmd_list_custom_animations', { notify: true });
      expect(root.querySelector('[data-field="anim-counts"]')?.textContent).toContain('自定义 2 个');
      expect(root.querySelector('[data-field="custom-anim-list"]')?.textContent).toContain('原地转圈');
    });

    // 通过后端广播也能实时更新 UI 动作数量
    events.get('evt_animations_updated')!({ payload: [] });
    await vi.waitFor(() =>
      expect(root.querySelector('[data-field="anim-counts"]')?.textContent).toContain('自定义 0 个'),
    );

    expect(root.querySelector('select')).toBeNull();

    close();
    root.remove();
  });

  it('clears composer immediately on send and displays inline error card with resend and restore actions on failure', async () => {
    let shouldFail = true;
    tauri.invoke.mockImplementation(async (command: string) => {
      if (command === 'cmd_cloud_status') return { chat_configured: true, model: 'deepseek-flash' };
      if (command === 'cmd_chat_history') return { conversation_id: null, messages: [] };
      if (command === 'cmd_chat_send') {
        if (shouldFail) throw new Error('网络超时，请检查网关状态');
        return {
          conversation_id: 9,
          user: { id: 1, role: 'user', text: '你可以干嘛' },
          assistant: { id: 2, role: 'assistant', text: '我能陪你聊天和帮你处理桌面工作呀~' },
        };
      }
      return [];
    });

    const root = document.body.appendChild(document.createElement('div'));
    const close = mountChatWindow(root);

    await vi.waitFor(() => {
      expect(root.querySelector<HTMLButtonElement>('.xchat-send')?.disabled).toBe(false);
    });

    const input = root.querySelector<HTMLTextAreaElement>('textarea[aria-label="给小黑的消息"]')!;
    setControlValue(input, '你可以干嘛');
    root.querySelector<HTMLButtonElement>('.xchat-send')!.click();

    // 发送后输入栏立刻清空，不把字焊死在输入栏
    await vi.waitFor(() => {
      expect(input.value).toBe('');
      const errCard = root.querySelector('[data-ui="turn-error"]');
      expect(errCard).not.toBeNull();
      expect(errCard!.textContent).toContain('网络超时，请检查网关状态');
      expect(root.querySelector('[data-ui="messages"]')?.textContent).toContain('你可以干嘛');
    });

    // 点“放回输入栏修改”将草稿恢复回输入框
    root.querySelector<HTMLButtonElement>('[data-ui="error-restore"]')!.click();
    await vi.waitFor(() => {
      expect(input.value).toBe('你可以干嘛');
      expect(root.querySelector('[data-ui="turn-error"]')).toBeNull();
    });

    // 再发送失败后，直接点击“重新发送”恢复成功对话
    root.querySelector<HTMLButtonElement>('.xchat-send')!.click();
    await vi.waitFor(() => {
      expect(root.querySelector('[data-ui="turn-error"]')).not.toBeNull();
    });

    shouldFail = false;
    root.querySelector<HTMLButtonElement>('[data-ui="error-resend"]')!.click();
    await vi.waitFor(() => {
      expect(root.querySelector('[data-ui="turn-error"]')).toBeNull();
      expect(root.querySelector('[data-ui="messages"]')?.textContent).toContain(
        '我能陪你聊天和帮你处理桌面工作呀~',
      );
    });

    close();
    root.remove();
  });

  it('diagnoses common cloud and network errors in plain language', () => {
    expect(diagnoseChatError('401 Unauthorized: invalid_api_key')).toMatchObject({
      title: 'API Key 无效或尚未配置',
      openCloudSettings: true,
    });
    expect(diagnoseChatError('402 insufficient_quota: 余额不足')).toMatchObject({
      title: '账户余额不够，或者这个 API Key 用不了',
      openCloudSettings: true,
    });
    expect(diagnoseChatError('404 model_not_found: bad-model')).toMatchObject({
      title: '模型名称或接口地址不匹配',
      openCloudSettings: true,
    });
    expect(diagnoseChatError('429 Too Many Requests: rate limit')).toMatchObject({
      title: '发得太快了，模型那边暂时不接',
      openCloudSettings: true,
    });
    expect(diagnoseChatError('request timed out after 15s')).toMatchObject({
      title: '连不上模型，可能是网络不通',
      openCloudSettings: true,
    });
    expect(diagnoseChatError('云端返回的动作数据不完整')).toMatchObject({
      title: '消息发送遇到了问题',
      openCloudSettings: false,
    });
  });

  it('recognizes the real Chinese messages returned by the Rust backend', () => {
    // 与 src-tauri/src/cloud/prompt.rs 的 status_error 及 cloud.rs 缺少 Key 的文案保持一致
    for (const raw of ['API Key 无效或缺少访问权限', '请在设置里填写 API Key']) {
      expect(diagnoseChatError(raw)).toMatchObject({
        title: 'API Key 无效或尚未配置',
        openCloudSettings: true,
      });
    }
    expect(diagnoseChatError('模型账户余额不足').openCloudSettings).toBe(true);
    expect(diagnoseChatError('模型调用频率过高，请稍后再试').title).toBe('发得太快了，模型那边暂时不接');
    expect(diagnoseChatError('连不上模型，请检查网络').title).toBe('连不上模型，可能是网络不通');
    expect(diagnoseChatError('模型回复超时了，请重试').title).toBe('连不上模型，可能是网络不通');

    // prompt.rs / stream.rs 里已经说清原因的几句，不能再笼统地说“遇到了问题”
    for (const [raw, title, settings] of [
      ['这个模型看不了图。可以去掉图片再发，或者到「设置 → 模型」换一个能看图的模型', '这个模型看不了图', true],
      ['接口地址不对：打开的是一个网页。很多服务的地址要以 /v1 结尾', '接口地址不对', true],
      ['找不到这个模型，请到「设置 → 模型」检查模型名称和接口地址', '模型名称或接口地址不匹配', true],
      ['这家模型不支持你所在的地区，请换一家再试', '这家模型在你这里用不了', true],
      ['这句话被模型那边的安全检查拦下了，换个说法试试', '这句话被拦下了', false],
      ['小黑想得太久，还没来得及回答。可以关掉「深度思考」再发一次', '小黑想得太久了', false],
      ['模型那边现在太忙了，请过一会儿再试', '模型那边现在太忙了', false],
      ['模型那边出了故障，请过一会儿再试（错误码 500）', '模型那边出了故障', false],
      ['发过去的内容太大了，换张小一点的图，或者少写几个字再试', '发过去的内容太大了', false],
    ] as const) {
      expect(diagnoseChatError(raw), raw).toMatchObject({ title, openCloudSettings: settings });
    }
  });

  it.each([
    ['密码管理器复制的内容', () => Promise.reject('剪贴板里是密码管理器复制的内容，小黑不读；需要的话请手动粘贴'), '小黑不读'],
    ['空剪贴板', () => Promise.resolve(''), '剪贴板里没有文字'],
  ])('clipboard shortcut explains why nothing was pasted: %s', async (_name, read, expected) => {
    tauri.invoke.mockImplementation(async (command: string) => {
      if (command === 'cmd_cloud_status') return { chat_configured: true, model: 'deepseek-flash' };
      if (command === 'cmd_chat_conversations') return [];
      // 快捷键那边没读到东西时，Rust 送来的文字是空的
      if (command === 'cmd_take_chat_input') return [{ kind: 'clipboard', text: '' }];
      if (command === 'cmd_read_clipboard') return read();
      return { conversation_id: null, messages: [] };
    });
    const container = document.body.appendChild(document.createElement('div'));
    const unmount = mountChatWindow(container);
    await vi.waitFor(() => expect(container.textContent).toContain(expected));
    expect(container.querySelector<HTMLTextAreaElement>('textarea[aria-label="给小黑的消息"]')?.value).toBe('');
    unmount();
    container.remove();
  });

  it('opens cloud settings sheet when clicking error-open-cloud on a 401 failure', async () => {
    tauri.invoke.mockImplementation(async (command: string) => {
      if (command === 'cmd_cloud_status') return { chat_configured: true, model: 'deepseek-flash' };
      if (command === 'cmd_chat_history') return { conversation_id: null, messages: [] };
      if (command === 'cmd_chat_send') {
        throw new Error('HTTP 401 Unauthorized: invalid api key');
      }
      return [];
    });

    const root = document.body.appendChild(document.createElement('div'));
    const close = mountChatWindow(root);

    await vi.waitFor(() => {
      expect(root.querySelector<HTMLButtonElement>('.xchat-send')?.disabled).toBe(false);
    });

    const input = root.querySelector<HTMLTextAreaElement>('textarea[aria-label="给小黑的消息"]')!;
    setControlValue(input, '检查一下模型配置');
    root.querySelector<HTMLButtonElement>('.xchat-send')!.click();

    const jumpBtn = await vi.waitFor(() => {
      const card = root.querySelector('[data-ui="turn-error"]');
      expect(card).not.toBeNull();
      expect(card!.textContent).toContain('API Key 无效或尚未配置');
      const btn = card!.querySelector<HTMLButtonElement>('[data-ui="error-open-cloud"]');
      expect(btn).not.toBeNull();
      return btn!;
    });

    jumpBtn.click();
    await vi.waitFor(() => {
      expect(root.querySelector('[data-panel="settings"]')).not.toBeNull();
      expect(root.querySelector('[data-page="cloud"]')).not.toBeNull();
    });

    close();
    root.remove();
  });

  it('tells the user why Send is grey when the key is missing but old messages are on screen', async () => {
    tauri.invoke.mockImplementation(async (command: string) => {
      if (command === 'cmd_cloud_status') return { chat_configured: false, model: 'deepseek-flash' };
      if (command === 'cmd_chat_history')
        return {
          conversation_id: 3,
          messages: [
            { id: 1, role: 'user', text: '在吗' },
            { id: 2, role: 'assistant', text: '在呀' },
          ],
        };
      return [];
    });

    const root = document.body.appendChild(document.createElement('div'));
    const close = mountChatWindow(root);

    const notice = await vi.waitFor(() => {
      const el = root.querySelector('[data-ui="connect-notice"]');
      expect(el).not.toBeNull();
      return el!;
    });
    expect(notice.textContent).toContain('还没填 API Key');
    const send = root.querySelector<HTMLButtonElement>('.xchat-send')!;
    expect(send.disabled).toBe(true);
    expect(send.title).toContain('填好 API Key');

    notice.querySelector<HTMLButtonElement>('[data-action="connect-cloud"]')!.click();
    await vi.waitFor(() => {
      expect(root.querySelector('[data-page="cloud"]')).not.toBeNull();
    });

    close();
    root.remove();
  });

  it('says how much to cut instead of "16 KB", and warns while typing', async () => {
    expect(tooLongMessage('短消息')).toBeNull();
    const longChinese = '字'.repeat(6000);
    expect(tooLongMessage(longChinese)).toMatch(/大约要删掉 \d+ 个字/);
    expect(tooLongMessage(longChinese)).not.toContain('KB');
    // 6000 个汉字 = 18000 字节，上限 16000：大约要删 667 个字
    expect(tooLongMessage(longChinese)).toContain('667');

    tauri.invoke.mockImplementation(async (command: string) => {
      if (command === 'cmd_cloud_status') return { chat_configured: true, model: 'deepseek-flash' };
      if (command === 'cmd_chat_history') return { conversation_id: null, messages: [] };
      return [];
    });
    const root = document.body.appendChild(document.createElement('div'));
    const close = mountChatWindow(root);
    await vi.waitFor(() => {
      expect(root.querySelector<HTMLButtonElement>('.xchat-send')?.disabled).toBe(false);
    });
    const input = root.querySelector<HTMLTextAreaElement>('textarea[aria-label="给小黑的消息"]')!;
    setControlValue(input, longChinese);
    await vi.waitFor(() => {
      expect(root.querySelector('[data-ui="status"]')?.textContent).toContain('大约要删掉');
    });
    root.querySelector<HTMLButtonElement>('.xchat-send')!.click();
    expect(tauri.invoke).not.toHaveBeenCalledWith('cmd_chat_send', expect.anything());

    // 粘贴一篇超过输入框上限的长文：说清楚截掉了多少，不再悄悄截断
    setControlValue(input, '');
    const paste = new Event('paste', { bubbles: true, cancelable: true }) as Event & {
      clipboardData: { items: unknown[]; getData: (type: string) => string };
    };
    paste.clipboardData = { items: [], getData: () => 'a'.repeat(12_500) };
    input.dispatchEvent(paste);
    expect(paste.defaultPrevented).toBe(true);
    await vi.waitFor(() => {
      const status = root.querySelector('[data-ui="status"]')?.textContent ?? '';
      expect(status).toContain('只放进了前 12,000 个字');
      expect(status).toContain('后面 500 个字没放进来');
    });

    close();
    root.remove();
  });
});
