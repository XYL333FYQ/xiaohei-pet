import { beforeEach, afterEach, expect, it, vi } from 'vitest';
import { mountChatWindow } from '../src/ui/ChatWindow';

const tauri = vi.hoisted(() => ({
  invoke: vi.fn(),
  emit: vi.fn().mockResolvedValue(undefined),
  listen: vi.fn().mockResolvedValue(() => {}),
}));
vi.mock('@tauri-apps/api/core', () => ({ invoke: tauri.invoke }));
vi.mock('@tauri-apps/api/event', () => ({ emit: tauri.emit, listen: tauri.listen }));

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
});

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
  const container = document.createElement('div');
  document.body.append(container);
  const unmount = mountChatWindow(container, { getScene: () => ({ targets: [] }) });
  const input = container.querySelector<HTMLTextAreaElement>('textarea[aria-label="给小黑的消息"]')!;
  const send = [...container.querySelectorAll<HTMLButtonElement>('button')].find(
    (el) => el.textContent === '发送',
  )!;
  await vi.waitFor(() => expect(send.disabled).toBe(false));
  input.value = '给我敬个礼';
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
    expect(container.textContent).toContain('收到');
    expect(tauri.emit).not.toHaveBeenCalledWith('evt_cloud_pet_reply', expect.anything());
  });
  unmount();
  container.remove();
});

it('loads pending shortcut input and waits for a conversation switch before allowing sends', async () => {
  tauri.invoke.mockClear();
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
  const send = [...container.querySelectorAll<HTMLButtonElement>('button')].find(
    (el) => el.textContent === '发送',
  )!;
  const input = container.querySelector<HTMLTextAreaElement>('textarea[aria-label="给小黑的消息"]')!;
  await vi.waitFor(() => expect(input.value).toBe('待发送剪贴板内容'));
  expect(container.querySelector('img[data-ui="image"]')?.getAttribute('src')).toBe(
    'data:image/jpeg;base64,YWJj',
  );
  expect(tauri.invoke).not.toHaveBeenCalledWith('cmd_chat_send', expect.anything());
  const old = [...container.querySelectorAll<HTMLButtonElement>('button')].find(
    (el) => el.textContent === '旧对话',
  )!;
  old.click();
  expect(send.disabled).toBe(true);
  finishHistory({ conversation_id: 8, messages: [] });
  await vi.waitFor(() => expect(send.disabled).toBe(false));
  unmount();
  container.remove();
});

it('keeps screenshot coordinates local until the user sends the draft', async () => {
  const image = 'data:image/jpeg;base64,YWJj';
  const rectangle = { x: -200, y: 25, width: 400, height: 300 };
  tauri.invoke.mockClear();
  tauri.invoke.mockImplementation(async (command: string) => {
    if (command === 'cmd_cloud_status') return { chat_configured: true, model: 'deepseek-flash' };
    if (command === 'cmd_chat_history') return { conversation_id: null, messages: [] };
    if (command === 'cmd_take_chat_input') return [{ kind: 'attachment', image, ...rectangle }];
    if (command === 'cmd_chat_send') throw new Error('Stop after recording the request');
    return [];
  });
  const container = document.body.appendChild(document.createElement('div'));
  const unmount = mountChatWindow(container);
  const send = container.querySelector<HTMLButtonElement>('[data-ui="compose"] button[type="submit"]')!;
  await vi.waitFor(() => {
    expect(send.disabled).toBe(false);
    expect(container.querySelector('img[data-ui="image"]')?.getAttribute('src')).toBe(image);
  });
  expect(tauri.invoke).not.toHaveBeenCalledWith('cmd_chat_send', expect.anything());
  send.click();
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
    return () => events.delete(event);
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
  const send = root.querySelector<HTMLButtonElement>('.xchat-send')!;
  const input = root.querySelector<HTMLTextAreaElement>('[data-ui="text"]')!;
  await vi.waitFor(() => expect(send.disabled).toBe(false));
  root.querySelector<HTMLButtonElement>('[data-ui=deep]')!.click();
  input.value = '一起看星星';
  send.click();
  expect(root.querySelector('[data-ui=messages]')?.textContent).toContain('一起看星星');
  await vi.waitFor(() => expect(complete).toBeTypeOf('function'));
  const request = tauri.invoke.mock.calls.find(([cmd]) => cmd === 'cmd_chat_send')![1].request;
  expect(request.deep_think).toBe(true);
  const stream = (turn_id: string, kind: string, text: string) =>
    events.get('evt_chat_stream')!({ payload: { turn_id, kind, text } });
  stream(request.turn_id, 'reasoning', '本轮折叠');
  stream(request.turn_id, 'speech', '抬头');
  stream('不同轮', 'speech', '迟到消息');
  expect(root.querySelector('.xchat-thinking')?.textContent).toContain('本轮折叠');
  expect(root.querySelector('[data-ui=messages]')?.textContent).toContain('抬头');
  expect(root.querySelector('[data-ui=messages]')?.textContent).not.toContain('迟到消息');
  [...root.querySelectorAll<HTMLButtonElement>('[data-ui=conversations] button')]
    .find((b) => b.textContent === '乙')!
    .click();
  expect(tauri.invoke).toHaveBeenCalledWith('cmd_chat_cancel', { turnId: request.turn_id });
  await vi.waitFor(() => expect(send.disabled).toBe(false));
  complete({
    conversation_id: 1,
    user: { id: 1, role: 'user', text: '星星' },
    assistant: { id: 2, role: 'assistant', text: '旧回复' },
    has_intent: true,
  });
  stream(request.turn_id, 'speech', '旧回复');
  expect(root.querySelector('[data-ui=messages]')?.textContent).not.toMatch(/旧回复|本轮折叠/);
  expect(tauri.invoke).not.toHaveBeenCalledWith('cmd_chat_execute_intent', expect.anything());
  [...root.querySelectorAll<HTMLButtonElement>('[data-ui=conversations] button')]
    .find((b) => b.textContent === '甲')!
    .click();
  await vi.waitFor(() => expect(input.value).toBe('一起看星星'));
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
  await vi.waitFor(() => expect(root.querySelector('[data-ui=vision]')?.textContent).toContain('Flash'));
  expect(tauri.invoke).not.toHaveBeenCalledWith('cmd_chat_send', expect.anything());
  root.querySelector<HTMLButtonElement>('.xchat-send')!.click();
  await vi.waitFor(() =>
    expect(root.querySelector('[data-ui=notice]')?.textContent).toContain('喜欢海蓝色'),
  );
  expect(tauri.invoke).toHaveBeenCalledWith('cmd_chat_send', {
    request: expect.objectContaining({ use_flash_for_image: true, image }),
  });
  root.querySelector<HTMLButtonElement>('[data-ui=undo]')!.click();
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
    return () => events.delete(event);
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
  const root = document.body.appendChild(document.createElement('div')),
    close = mountChatWindow(root);
  await vi.waitFor(() => expect(root.querySelector<HTMLDialogElement>('dialog')!.open).toBe(true));
  expect(root.querySelector('[data-field=guide-title]')?.textContent).toContain('打招呼');
  root.querySelector<HTMLButtonElement>('[data-field=skip]')!.click();
  root.querySelector<HTMLButtonElement>('[data-ui=watch]')!.click();
  expect(root.querySelector('[data-field=watch-comment] p')?.textContent).toBe('这份周报更新了。');
  root.querySelector<HTMLButtonElement>('[data-watch=pause]')!.click();
  await vi.waitFor(() => expect(root.querySelector('[data-ui=watch]')?.textContent).toBe('陪看已暂停'));
  events.get('evt_presence_changed')!({ payload: active });
  expect(root.querySelector('[data-ui=watch]')?.textContent).toBe('陪看已暂停');
  close();
  root.remove();
  expect(tauri.invoke).not.toHaveBeenCalledWith('cmd_watch_control', { action: 'stop' });
});
