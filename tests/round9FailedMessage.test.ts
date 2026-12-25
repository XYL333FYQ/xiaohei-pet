import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mountChatWindow } from '../src/ui/ChatWindow';

/** 第 9 轮：发送失败的那句话不能丢——打字、关窗、切对话、带着截图都试一遍。 */

const tauri = vi.hoisted(() => ({
  invoke: vi.fn(),
  emit: vi.fn().mockResolvedValue(undefined),
  listen: vi.fn(),
  handlers: new Map<string, (evt: { payload: unknown }) => void>(),
}));
vi.mock('@tauri-apps/api/core', () => ({ invoke: tauri.invoke }));
vi.mock('@tauri-apps/api/event', () => ({ emit: tauri.emit, listen: tauri.listen }));

const waitFor = <T,>(fn: () => T | Promise<T>) => vi.waitFor(fn, { timeout: 5000 });
const PNG = 'data:image/png;base64,iVBORw0KGgo=';
const PNG2 = 'data:image/png;base64,iVBORw0KGgoAAAA=';
const LONG = '帮我想想论文第三章怎么写，我现在的思路是先讲背景';

let store: Map<string, string>;
let failing = true;
let latest: number | null = 1;
let historyBroken = false;
let sent: Array<{ text: string; image?: string }> = [];

function setText(root: HTMLElement, value: string): void {
  const el = root.querySelector<HTMLTextAreaElement>('[data-ui="text"]')!;
  Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set?.call(el, value);
  el.dispatchEvent(new Event('input', { bubbles: true }));
}
const text = (root: HTMLElement) => root.querySelector<HTMLTextAreaElement>('[data-ui="text"]')!.value;
const card = (root: HTMLElement) => root.querySelector('[data-ui="turn-error"]');
const image = (root: HTMLElement) => root.querySelector<HTMLImageElement>('[data-ui="image"]')?.getAttribute('src');
const status = (root: HTMLElement) => root.querySelector('[data-ui="status"]')?.textContent ?? '';
const click = (root: HTMLElement, selector: string) => root.querySelector<HTMLButtonElement>(selector)!.click();

async function open() {
  const root = document.body.appendChild(document.createElement('div'));
  const dispose = mountChatWindow(root);
  await waitFor(() => expect(root.querySelector<HTMLButtonElement>('.xchat-send')?.disabled).toBe(false));
  await waitFor(() => expect(tauri.handlers.has('evt_cloud_attachment')).toBe(true));
  return {
    root,
    close: () => {
      dispose();
      root.remove();
      tauri.handlers.clear();
    },
  };
}

async function attach(root: HTMLElement, src: string) {
  tauri.handlers.get('evt_cloud_attachment')!({ payload: { image: src } });
  await waitFor(() => expect(image(root)).toBe(src));
}

async function fail(root: HTMLElement, value = LONG) {
  setText(root, value);
  await waitFor(() => expect(text(root)).toBe(value));
  click(root, '.xchat-send');
  await waitFor(() => expect(card(root)).not.toBeNull());
  expect(text(root)).toBe('');
}

async function go(root: HTMLElement, title: string) {
  click(root, '[data-ui="history"]');
  const btn = await waitFor(() => {
    const found = [...document.querySelectorAll<HTMLButtonElement>('[data-ui="conversations"] button')].find(
      (b) => b.textContent?.trim() === title,
    );
    expect(found).toBeDefined();
    return found!;
  });
  btn.click();
  await waitFor(() => expect(document.querySelector('[data-panel="history"]')).toBeNull());
  await waitFor(() => expect(root.querySelector<HTMLButtonElement>('.xchat-send')?.disabled).toBe(false));
}

beforeEach(() => {
  store = new Map();
  failing = true;
  latest = 1;
  historyBroken = false;
  sent = [];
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
  tauri.invoke.mockImplementation(
    async (cmd: string, args?: { conversationId?: number; request?: { text: string; image?: string } }) => {
      if (cmd === 'cmd_cloud_status') return { chat_configured: true, model: 'deepseek-flash' };
      if (cmd === 'cmd_chat_history' && historyBroken) throw new Error('读不出这个对话');
      if (cmd === 'cmd_chat_history') return { conversation_id: args?.conversationId ?? latest, messages: [] };
      if (cmd === 'cmd_chat_conversations') return [{ id: 1, title: '甲' }, { id: 2, title: '乙' }];
      if (cmd === 'cmd_chat_send') {
        if (failing) throw new Error('连不上模型，请检查网络');
        sent.push({ text: args!.request!.text, image: args!.request!.image });
        return {
          conversation_id: 1,
          user: { id: 10 + sent.length * 2, role: 'user', text: args!.request!.text },
          assistant: { id: 11 + sent.length * 2, role: 'assistant', text: '收到啦' },
        };
      }
      return [];
    },
  );
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.clearAllMocks();
  document.body.innerHTML = '';
});

describe('第 9 轮：发送失败的那句话不能丢', () => {
  it('失败后在输入栏打字，失败卡片还在；下次发送时才收掉，每句话只发一次', async () => {
    const { root, close } = await open();
    await fail(root);
    setText(root, '在吗');
    await waitFor(() => expect(text(root)).toBe('在吗'));
    expect(card(root)).not.toBeNull();
    expect(root.textContent).toContain(LONG);

    // 重新发送用的是卡片里的原话，输入栏正在写的那句留着
    failing = false;
    click(root, '[data-ui="error-resend"]');
    await waitFor(() => expect(root.textContent).toContain('收到啦'));
    expect(sent.map((s) => s.text)).toEqual([LONG]);
    expect(text(root)).toBe('在吗');
    expect(card(root)).toBeNull();

    await waitFor(() => expect(root.querySelector<HTMLButtonElement>('.xchat-send')?.disabled).toBe(false));
    click(root, '.xchat-send');
    await waitFor(() => expect(sent.map((s) => s.text)).toEqual([LONG, '在吗']));
    close();
    // 已经发出去的话不会在重开后又冒出来
    const again = await open();
    expect(text(again.root)).toBe('');
    expect(card(again.root)).toBeNull();
    again.close();
  });

  it('不理失败卡片直接发下一条：卡片收掉，重开后也不再冒出来', async () => {
    const { root, close } = await open();
    await fail(root);
    failing = false;
    setText(root, '换个话题');
    await waitFor(() => expect(text(root)).toBe('换个话题'));
    click(root, '.xchat-send');
    await waitFor(() => expect(root.textContent).toContain('收到啦'));
    expect(card(root)).toBeNull();
    expect(sent.map((s) => s.text)).toEqual(['换个话题']);
    close();
    const again = await open();
    expect(text(again.root)).toBe('');
    again.close();
  });

  it('失败后关窗再开：原话回到输入栏，不会既有卡片又有草稿', async () => {
    const first = await open();
    await fail(first.root);
    first.close();
    const second = await open();
    await waitFor(() => expect(text(second.root)).toBe(LONG));
    expect(card(second.root)).toBeNull();
    second.close();
    // 再开一次也只有一份
    const third = await open();
    await waitFor(() => expect(text(third.root)).toBe(LONG));
    third.close();
  });

  it('失败后又写了半句才关窗：两句都在，没有哪句被盖掉', async () => {
    const first = await open();
    await fail(first.root);
    setText(first.root, '还有第四章');
    await waitFor(() => expect(text(first.root)).toBe('还有第四章'));
    first.close();
    const second = await open();
    await waitFor(() => expect(text(second.root)).toBe(`${LONG}\n还有第四章`));
    second.close();
  });

  it('窗口没来得及收尾就没了（托盘退出）：原话照样还在', async () => {
    const first = await open();
    await fail(first.root);
    const saved = new Map(store); // 退出那一刻硬盘上有的东西
    first.close();
    store = saved;
    const second = await open();
    await waitFor(() => expect(text(second.root)).toBe(LONG));
    second.close();
  });

  it('带截图的那条失败后打字：截图还在卡片里，重新发送会一起带上', async () => {
    const { root, close } = await open();
    await attach(root, PNG);
    await fail(root, '看看这张图');
    setText(root, '等等');
    await waitFor(() => expect(text(root)).toBe('等等'));
    failing = false;
    click(root, '[data-ui="error-resend"]');
    await waitFor(() => expect(sent).toEqual([{ text: '看看这张图', image: PNG }]));
    close();
  });

  it('带截图的那条失败后关窗：图留不住，重开时说清楚，免得只把字发出去', async () => {
    const first = await open();
    await attach(first.root, PNG);
    await fail(first.root, '看看这张图');
    first.close();
    expect([...store.values()].join('')).not.toContain('base64'); // 截图不写进硬盘
    const second = await open();
    await waitFor(() => expect(text(second.root)).toBe('看看这张图'));
    expect(status(second.root)).toContain('截图没留住');
    second.close();
    const third = await open();
    expect(status(third.root)).toBe('');
    third.close();
  });

  it('“放回输入栏修改”不会盖掉正在写的话；输入栏已有别的图时先不放', async () => {
    const { root, close } = await open();
    await attach(root, PNG);
    await fail(root, '看看这张图');
    setText(root, '顺便问一句');
    await attach(root, PNG2);
    click(root, '[data-ui="error-restore"]');
    await waitFor(() => expect(status(root)).toContain('已经有一张图'));
    expect(card(root)).not.toBeNull();
    expect(image(root)).toBe(PNG2);
    expect(text(root)).toBe('顺便问一句');

    click(root, '[data-ui="remove-image"]');
    await waitFor(() => expect(image(root)).toBeUndefined());
    click(root, '[data-ui="error-restore"]');
    await waitFor(() => expect(card(root)).toBeNull());
    expect(text(root)).toBe('看看这张图\n顺便问一句');
    expect(image(root)).toBe(PNG);
    close();
  });

  it('失败后写了别的话再切走切回：卡片和截图都还在，输入栏还是后写的那句', async () => {
    const { root, close } = await open();
    await attach(root, PNG);
    await fail(root, '看看这张图');
    setText(root, '换个话题');
    await waitFor(() => expect(text(root)).toBe('换个话题'));
    await go(root, '乙');
    expect(card(root)).toBeNull();
    expect(text(root)).toBe('');
    await go(root, '甲');
    await waitFor(() => expect(card(root)).not.toBeNull());
    expect(text(root)).toBe('换个话题');
    expect(image(root)).toBeUndefined();
    failing = false;
    click(root, '[data-ui="error-resend"]');
    await waitFor(() => expect(sent).toEqual([{ text: '看看这张图', image: PNG }]));
    // 发出去以后再切一圈，旧卡片不会回来
    await go(root, '乙');
    await go(root, '甲');
    expect(card(root)).toBeNull();
    close();
  });

  it('想切走但那个对话没打开：留在原地，原话回到输入栏，只有一份', async () => {
    const { root, close } = await open();
    await fail(root);
    historyBroken = true;
    await go(root, '乙');
    await waitFor(() => expect(status(root)).toContain('读不出这个对话'));
    expect(text(root)).toBe(LONG);
    expect(card(root)).toBeNull();
    close();
  });

  it('切走后直接关窗：另一个对话里没发出去的那句，回到那个对话还在', async () => {
    const first = await open();
    await fail(first.root);
    setText(first.root, '补一句');
    await waitFor(() => expect(text(first.root)).toBe('补一句'));
    await go(first.root, '乙');
    first.close();
    const second = await open();
    await waitFor(() => expect(text(second.root)).toBe(`${LONG}\n补一句`));
    second.close();
  });

  it('新对话第一句就失败再关窗：重开落在旧对话时，说一声那句话在哪', async () => {
    latest = null;
    const first = await open();
    await fail(first.root);
    first.close();
    latest = 1;
    const second = await open();
    expect(text(second.root)).toBe('');
    await waitFor(() => expect(status(second.root)).toContain('新对话'));
    click(second.root, '[data-ui="history"]');
    const button = await waitFor(() => {
      const found = [...document.querySelectorAll<HTMLButtonElement>('button')].find((b) => b.textContent?.trim() === '新对话');
      expect(found).toBeDefined();
      return found!;
    });
    button.click();
    await waitFor(() => expect(text(second.root)).toBe(LONG));
    second.close();
    // 说过一次就够了，以后每次打开不再重复
    const third = await open();
    expect(status(third.root)).toBe('');
    third.close();
  });
});
