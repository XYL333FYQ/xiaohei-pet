import { expect, it, vi } from 'vitest';
import { mountChatWindow } from '../src/ui/ChatWindow';

const tauri = vi.hoisted(() => ({
  invoke: vi.fn(),
  emit: vi.fn().mockResolvedValue(undefined),
  listen: vi.fn().mockResolvedValue(() => {}),
}));
vi.mock('@tauri-apps/api/core', () => ({ invoke: tauri.invoke }));
vi.mock('@tauri-apps/api/event', () => ({ emit: tauri.emit, listen: tauri.listen }));

it('sends direct chat from the composer and forwards the returned action to the pet', async () => {
  tauri.invoke.mockImplementation(async (command: string) => {
    if (command === 'cmd_cloud_status') return { chat_configured: true, model: 'deepseek-flash' };
    if (command === 'cmd_chat_history') return { conversation_id: null, messages: [] };
    if (command === 'cmd_chat_send') return {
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
  const send = [...container.querySelectorAll<HTMLButtonElement>('button')].find(el => el.textContent === '发送')!;
  await vi.waitFor(() => expect(send.disabled).toBe(false));
  input.value = '给我敬个礼';
  send.click();
  await vi.waitFor(() => expect(tauri.invoke).toHaveBeenCalledWith('cmd_chat_send', {
    request: { text: '给我敬个礼', scene: { targets: [] } },
  }));
  await vi.waitFor(() => {
    expect(container.textContent).toContain('收到');
    expect(tauri.emit).toHaveBeenCalledWith('evt_cloud_pet_reply', {
      speech: '收到', steps: [{ kind: 'gesture', gesture: 'salute', side: 'right' }],
    });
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
    if (command === 'cmd_take_chat_input') return [
      { kind: 'clipboard', text: '待发送剪贴板内容' },
      { kind: 'attachment', image: 'data:image/jpeg;base64,YWJj', width: 100, height: 80 },
    ];
    if (command === 'cmd_chat_history' && args?.conversationId === 8) {
      return new Promise(resolve => { finishHistory = resolve; });
    }
    return { conversation_id: null, messages: [] };
  });
  const container = document.body.appendChild(document.createElement('div'));
  const unmount = mountChatWindow(container);
  const send = [...container.querySelectorAll<HTMLButtonElement>('button')].find(el => el.textContent === '发送')!;
  const input = container.querySelector<HTMLTextAreaElement>('textarea[aria-label="给小黑的消息"]')!;
  await vi.waitFor(() => expect(input.value).toBe('待发送剪贴板内容'));
  expect(container.querySelector('img[data-ui="image"]')?.getAttribute('src')).toBe('data:image/jpeg;base64,YWJj');
  expect(tauri.invoke).not.toHaveBeenCalledWith('cmd_chat_send', expect.anything());
  const old = [...container.querySelectorAll<HTMLButtonElement>('button')].find(el => el.textContent === '旧对话')!;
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
  await vi.waitFor(() => expect(tauri.invoke).toHaveBeenCalledWith('cmd_chat_send', {
    request: { text: '看看这张截图。', image, image_rect: rectangle },
  }));
  unmount();
  container.remove();
});
