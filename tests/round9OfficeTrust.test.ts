import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mountOfficeWindow } from '../src/ui/OfficeWindow';
import { FakeOffice, bashCard, writeCard } from './fakeOffice';

const tauri = vi.hoisted(() => ({ invoke: vi.fn(), listen: vi.fn() }));
vi.mock('@tauri-apps/api/core', () => ({ invoke: tauri.invoke }));
vi.mock('@tauri-apps/api/event', () => ({ listen: tauri.listen }));

let office: FakeOffice;
let root: HTMLElement;
let unmount: () => void = () => {};
let store: Map<string, string>;

const $ = <T extends HTMLElement = HTMLElement>(sel: string) => root.querySelector<T>(sel);
const $$ = <T extends HTMLElement = HTMLElement>(sel: string) => [...root.querySelectorAll<T>(sel)];
const button = (text: string, within: ParentNode = root) =>
  [...within.querySelectorAll<HTMLButtonElement>('button')].find((b) => b.textContent?.trim() === text)!;
const input = () => $<HTMLTextAreaElement>('textarea[aria-label="要小黑做的事"]')!;
const status = () => $('header [role="status"]')!.textContent;
const cards = () => $$('.xoffice-review-card');
const until = (fn: () => void) => vi.waitFor(fn, { timeout: 3000, interval: 5 });

function type(text: string, el: HTMLTextAreaElement = input()): void {
  Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(el, text);
  el.dispatchEvent(new Event('input', { bubbles: true }));
}
async function click(text: string, within?: () => ParentNode): Promise<void> {
  await until(() => {
    const b = button(text, within?.() ?? root);
    expect(b, `没有按钮「${text}」`).toBeTruthy();
    expect(b.disabled, `「${text}」是灰的`).toBe(false);
  });
  button(text, within?.() ?? root).click();
}
async function open(): Promise<void> {
  root = document.body.appendChild(document.createElement('div'));
  unmount = mountOfficeWindow(root);
  await until(() => expect(office.count('office_check_binary_status')).toBeGreaterThan(0));
}
async function openConnected(): Promise<void> {
  office.lastWorkspace = 'D:/下载';
  await open();
  await until(() => expect(status()).toBe('可以开始了'));
}
async function send(text: string): Promise<void> {
  await until(() => expect(input().disabled).toBe(false));
  type(text);
  await click('发送');
  await until(() => expect(office.calls.some((c) => c.cmd === 'office_send' && c.args.text === text)).toBe(true));
}

beforeEach(() => {
  store = new Map();
  vi.stubGlobal('localStorage', {
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => store.set(k, v),
    removeItem: (k: string) => store.delete(k),
  });
  Element.prototype.scrollIntoView = vi.fn();
  office = new FakeOffice();
  tauri.invoke.mockImplementation(office.invoke);
  tauri.listen.mockImplementation(office.listen);
});
afterEach(() => {
  unmount();
  unmount = () => {};
  vi.unstubAllGlobals();
  document.body.innerHTML = '';
});

const trust = (t: string) => $<HTMLButtonElement>(`[data-trust="${t}"]`)!;
async function goFull(): Promise<void> {
  await until(() => expect(trust('full').disabled).toBe(false));
  trust('full').click();
  await click('确定，不用问我');
  await until(() => expect(trust('full').getAttribute('aria-pressed')).toBe('true'));
}

describe('「不用问我」要一直管用', () => {
  it('选过以后，关掉窗口重开、换了 API Key 重连、换文件夹再换回来，都还是这一档', async () => {
    await openConnected();
    await goFull();

    // 重启小黑：后台从头连，窗口从头开
    unmount();
    root.remove();
    office.active = null;
    await openConnected();
    await until(() => expect(trust('full').getAttribute('aria-pressed')).toBe('true'));

    // 换了 API Key，再发时会断开重连
    office.key = 'bad';
    office.active!.key = 'bad';
    await send('整理一下');
    await until(() => expect($('[role="alert"]')).not.toBeNull());
    office.key = 'good';
    await click('发送');
    await until(() => expect(office.active!.key).toBe('good'));
    await until(() => expect(status()).toBe('小黑正在处理'));
    expect(trust('full').getAttribute('aria-pressed')).toBe('true');
    office.ask(writeCard('p1', 'D:\\下载\\a.txt', 'a'), bashCard('p2', 'del b.txt'));
    office.message('assistant', '好了');
    office.finish();
    await until(() => expect(status()).toBe('可以开始了'));
    expect(cards()).toHaveLength(0);

    // 换到没选过的文件夹：那里还是先问；换回来还是不用问
    office.pickResult = 'D:/公司资料';
    await click('选文件夹');
    await until(() => expect(office.active!.view.path).toBe('D:/公司资料'));
    await until(() => expect(trust('ask').getAttribute('aria-pressed')).toBe('true'));
    office.pickResult = 'D:/下载';
    await click('选文件夹');
    await until(() => expect(trust('full').getAttribute('aria-pressed')).toBe('true'));
  });

  it('正被一张张问的时候就能改：说清眼前这一步也会做，改完卡片都收起来', async () => {
    await openConnected();
    await send('把错别字都改了');
    office.ask(writeCard('p1', 'D:\\下载\\a.txt', 'a'));
    await until(() => expect(cards()).toHaveLength(1));
    expect($('[data-ui="skip-asking-hint"]')!.textContent).toContain('不用问我');
    expect(trust('plan').disabled).toBe(true);
    await until(() => expect(trust('full').disabled).toBe(false));
    trust('full').click();
    await until(() => expect($('[data-ui="full-trust-confirm"]')).not.toBeNull());
    expect($('[data-ui="full-trust-confirm"]')!.textContent).toContain('现在等你点头的这一步也会直接做');
    expect(office.granted).toEqual([]);
    await click('确定，不用问我');
    await until(() => expect(cards()).toHaveLength(0));
    expect(office.granted).toEqual([{ id: 'p1', action: 'allow' }]);
    office.ask(writeCard('p2', 'D:\\下载\\b.txt', 'b'));
    await new Promise((r) => setTimeout(r, 20));
    expect(cards()).toHaveLength(0);
    expect(status()).toBe('小黑正在处理');

    // 想收紧也不用等它做完
    await until(() => expect(trust('ask').disabled).toBe(false));
    trust('ask').click();
    await until(() => expect(trust('ask').getAttribute('aria-pressed')).toBe('true'));
    office.ask(writeCard('p3', 'D:\\下载\\c.txt', 'c'));
    await until(() => expect(cards()).toHaveLength(1));
  });

  it('在「只出主意」里做事时，不能半路变成能动手', async () => {
    office.trusts.set('D:/下载', 'plan');
    await openConnected();
    await until(() => expect(trust('plan').getAttribute('aria-pressed')).toBe('true'));
    await send('看看有什么');
    await until(() => expect(trust('ask').disabled && trust('full').disabled).toBe(true));
  });

  it('先问我：小黑问的每一步都弹出来，不点就不放行', async () => {
    await openConnected();
    await send('改三个文件');
    for (const id of ['p1', 'p2', 'p3']) office.ask(writeCard(id, `D:\\下载\\${id}.txt`, id));
    await until(() => expect(cards()).toHaveLength(3));
    expect(office.granted).toEqual([]);
  });
});

it('大文件的审批卡：只有改动附近的几行，说清没显示全', async () => {
  await openConnected();
  await send('改小说');
  const card = writeCard('p1', 'D:\\下载\\小说.txt', '上一行\n新的一行\n', '上一行\n旧的一行\n');
  office.ask({ ...card, params: { ...card.params, shortened: true } });
  await until(() => expect(cards()).toHaveLength(1));
  expect(cards()[0].querySelector('[data-ui="approval-diff"]')!.textContent).toContain('+ 新的一行');
  expect(cards()[0].querySelector('[data-ui="shortened-note"]')!.textContent).toContain('只显示了一部分');
});
