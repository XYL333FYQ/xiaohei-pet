import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mountOfficeWindow } from '../src/ui/OfficeWindow';
import { explainOfficeProblem } from '../src/ui/office/problemText';
import { approvalDetails, isOutsideFolder, lineDiff, visibleText } from '../src/ui/office/approvalDetails';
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
const alertText = () => $('[role="alert"]')?.textContent ?? '';
const cards = () => $$('.xoffice-review-card');
const until = (fn: () => void) => vi.waitFor(fn, { timeout: 3000, interval: 5 });

function type(text: string, el: HTMLTextAreaElement = input()): void {
  Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(el, text);
  el.dispatchEvent(new Event('input', { bubbles: true }));
}
const key = (init: KeyboardEventInit, el: HTMLElement = input()) => {
  const e = new KeyboardEvent('keydown', { bubbles: true, cancelable: true, ...init });
  el.dispatchEvent(e);
  return e;
};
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

describe('整理文件：从头走到尾', () => {
  it('选文件夹 → 发任务 → 一次两张审批卡 → 问答 → 做完；离开窗口再回来接着能用', async () => {
    await open();
    await click('选一个文件夹');
    await until(() => expect(status()).toBe('可以开始了'));
    await send('把会议记录整理一下');
    await until(() => expect(status()).toBe('小黑正在处理'));
    await until(() => expect(input().value).toBe(''));

    office.ask(writeCard('p1', 'D:\\下载\\记录.md', '一\n二\n'), writeCard('p2', 'D:\\下载\\会议.txt', '新的一行\n尾', '旧的一行\n尾'));
    await until(() => expect(cards()).toHaveLength(2));
    expect(status()).toBe('等待确认');
    // 卡片说的是人话，不是组件发来的英文；改了哪几行看得到
    expect(root.textContent).not.toContain('Create file');
    expect(cards()[0].querySelector('strong')!.textContent).toBe('新建或改写文件：记录.md');
    expect(cards()[1].querySelector('[data-ui="approval-diff"]')!.textContent).toBe('- 旧的一行+ 新的一行  尾');

    // 连点「允许」：第二下不能落到还没看的第二张上
    const first = button('允许', cards()[0]);
    first.dispatchEvent(new MouseEvent('click', { bubbles: true, detail: 1 }));
    await until(() => expect(cards()).toHaveLength(1));
    button('允许', cards()[0]).dispatchEvent(new MouseEvent('click', { bubbles: true, detail: 2 }));
    button('允许', cards()[0]).dispatchEvent(new MouseEvent('click', { bubbles: true, detail: 1 }));
    await new Promise((r) => setTimeout(r, 60));
    expect(office.granted).toEqual([{ id: 'p1', action: 'allow' }]);
    await click('这次对话里都允许', () => cards()[0]);
    await until(() => expect(office.granted[1]).toEqual({ id: 'p2', action: 'allow_session' }));

    office.question({
      id: 'q1',
      confirm_title: '怎么分类？',
      questions: [
        { id: 'a', type: 'single_choice', question: '按什么分', choices: [{ id: 'm', label: '月份', description: '一个月一个文件夹' }, { id: 't', label: '类型' }] },
        { id: 'b', type: 'multi_choice', question: '哪些要留', choices: [{ id: 'x', label: '照片' }, { id: 'y', label: '文档' }] },
        { id: 'c', type: 'fill_in', question: '新文件夹叫什么' },
      ],
    });
    await until(() => expect(root.textContent).toContain('一个月一个文件夹'));
    $<HTMLInputElement>('input[value="m"]')!.click();
    $<HTMLInputElement>('input[value="x"]')!.click();
    $<HTMLInputElement>('input[value="y"]')!.click();
    type('归档', $<HTMLTextAreaElement>('textarea[aria-label="新文件夹叫什么"]')!);
    await click('提交回答');
    await until(() =>
      expect(office.answered).toEqual([
        { id: 'q1', responses: [
          { request_id: 'a', selected_ids: ['m'] },
          { request_id: 'b', selected_ids: ['x', 'y'] },
          { request_id: 'c', fill_in_text: '归档' },
        ] },
      ])
    );
    office.question({ id: 'q2', questions: [{ id: 'z', type: 'yes_no', question: '要不要继续' }] });
    await click('先不回答');
    await until(() => expect(office.answered[1]).toEqual({ id: 'q2', responses: null }));

    office.message('assistant', '都弄好了');
    office.finish();
    await until(() => expect(status()).toBe('可以开始了'));
    expect(root.textContent).toContain('都弄好了');
    window.dispatchEvent(new Event('focus'));
    await new Promise((r) => setTimeout(r, 20));
    expect(root.textContent).toContain('都弄好了');
    expect(input().disabled).toBe(false);
  });

  it('点「先不回答」后那边直接停下：说明停在哪，不当成出错', async () => {
    await openConnected();
    await send('整理照片');
    office.question({ id: 'q9', questions: [{ id: 'z', type: 'yes_no', question: '要不要继续' }] });
    await click('先不回答');
    office.finish();
    await until(() => expect($('[data-ui="office-notice"]')?.textContent).toContain('这个问题你先没回答'));
    expect($('[role="alert"]')).toBeNull();
  });

  it('危险步骤和文件夹外面的位置：醒目提醒，不能一次放行整个对话', async () => {
    await openConnected();
    await send('清理');
    office.ask(bashCard('p1', 'del made.txt'), writeCard('p2', 'C:\\Windows\\a.txt', 'x'));
    await until(() => expect(cards()).toHaveLength(2));
    expect(cards()[0].querySelector('[data-ui="approval-command"]')!.textContent).toBe('del made.txt');
    expect(cards()[0].textContent).toContain('删除文件');
    for (const card of cards()) expect(button('这次对话里都允许', card).disabled).toBe(true);
    expect(cards()[0].querySelector('[data-ui="outside-folder"]')).toBeNull();
    expect(cards()[1].querySelector('[data-ui="outside-folder"]')!.textContent).toContain('不在你选的文件夹里');
    await click('拒绝', () => cards()[0]);
    await click('拒绝', () => cards()[0]);
    // 拒绝以后那边会直接停下、什么都不说：这里补一句，不让人对着空白等
    office.finish();
    await until(() => expect($('[data-ui="office-notice"]')?.textContent).toContain('你拒绝了这一步'));
  });

  it('处理完一张卡片，键盘焦点停在下一张卡片上而不是“允许”按钮上；都处理完回到输入框', async () => {
    await openConnected();
    await send('写文件');
    office.ask(writeCard('p1', 'D:/下载/a.txt', 'a'), writeCard('p2', 'D:/下载/b.txt', 'b'));
    await until(() => expect(cards()).toHaveLength(2));
    button('待处理 2').click();
    expect(document.activeElement).toBe(cards()[0]);
    button('允许', cards()[0]).focus();
    await click('允许', () => cards()[0]);
    await until(() => expect(document.activeElement).toBe(cards()[0]));
    expect(cards()[0].textContent).toContain('b.txt');
    button('允许', cards()[0]).focus();
    await click('允许', () => cards()[0]);
    await until(() => expect(document.activeElement).toBe(input()));
  });

  it('推送和命令回话谁先到都一样：点过的卡片不会再冒出来报错', async () => {
    await openConnected();
    await send('写');
    office.ask(writeCard('p1', 'D:/下载/a.txt', 'a'));
    await until(() => expect(cards()).toHaveLength(1));
    office.queue = [];
    await click('允许');
    await until(() => expect(cards()).toHaveLength(0));
    const late = office.queue;
    office.queue = null;
    late.forEach((v) => office.fire('office-update', v));
    // 另一边已经处理过的，再点也只是收起来，不弹红字
    office.active!.view.busy = true;
    office.ask(writeCard('p2', 'D:/下载/b.txt', 'b'));
    await until(() => expect(cards()).toHaveLength(1));
    office.active!.view.permissions = [];
    await click('允许');
    await until(() => expect(cards()).toHaveLength(0));
    expect($('[role="alert"]')).toBeNull();
  });
});

describe('整理文件：信任档位和对话', () => {
  it('三档来回切；「不用问我」先确认；忙的时候换不了「只出主意」和对话', async () => {
    await openConnected();
    const trust = (t: string) => $<HTMLButtonElement>(`[data-trust="${t}"]`)!;
    trust('plan').click();
    await until(() => expect(trust('plan').getAttribute('aria-pressed')).toBe('true'));
    await until(() => expect(trust('full').disabled).toBe(false));
    trust('full').click();
    await until(() => expect($('[data-ui="full-trust-confirm"]')).not.toBeNull());
    expect(office.active!.view.trust).toBe('plan');
    await click('确定，不用问我');
    await until(() => expect($('[data-ui="full-trust-warning"]')).not.toBeNull());
    await until(() => expect(trust('ask').disabled).toBe(false));
    trust('ask').click();
    await until(() => expect(office.active!.view.trust).toBe('ask'));
    await send('做点事');
    await until(() => expect(trust('plan').disabled).toBe(true));
    expect(button('新对话').disabled).toBe(true);
    expect(button('选文件夹').disabled).toBe(true);
  });

  it('切换对话时，旧对话迟到的推送不会把画面拉回去；新建对话是空的，各自的草稿都在', async () => {
    await openConnected();
    await send('第一件事');
    office.message('assistant', '第一件做完了');
    office.finish();
    await until(() => expect(button('新对话').disabled).toBe(false));
    type('写了一半');
    await until(() => expect(input().value).toBe('写了一半'));
    const stale = office.snapshot();
    await click('新对话');
    await until(() => expect(root.textContent).not.toContain('第一件做完了'));
    office.fire('office-update', stale);
    await new Promise((r) => setTimeout(r, 20));
    expect(root.textContent).not.toContain('第一件做完了');
    expect(input().value).toBe('');
    const old = $$<HTMLButtonElement>('nav button')[1];
    await until(() => expect(old.disabled).toBe(false));
    old.click();
    await until(() => expect(root.textContent).toContain('第一件做完了'));
    expect(input().value).toBe('写了一半');
  });
});

describe('整理文件：停止、失败、断线', () => {
  it('停止：没反应时过一会儿告诉用户怎么办；停下来不算出错，提示自己收掉', async () => {
    await openConnected();
    await send('慢慢做');
    await until(() => expect(status()).toBe('小黑正在处理'));
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      await vi.waitFor(() => expect(button('停止任务').disabled).toBe(false));
      button('停止任务').click();
      await vi.waitFor(() => expect(office.count('office_cancel')).toBe(1));
      await vi.advanceTimersByTimeAsync(9000);
      expect($('[data-ui="office-notice"]')!.textContent).toContain('还没停下来');
    } finally {
      vi.useRealTimers();
    }
    office.finish('context canceled');
    await until(() => expect(status()).toBe('可以开始了'));
    expect($('[role="alert"]')).toBeNull();
    expect($('[data-ui="office-notice"]')).toBeNull();
    expect(input().value).toBe('');
  });

  it('API Key 失效：说人话、留原文、能去换；原话放回输入框；换好再发时先用上新的 Key', async () => {
    office.key = 'bad';
    await openConnected();
    await click('只出主意');
    await until(() => expect(office.active!.view.trust).toBe('plan'));
    await until(() => expect(input().disabled).toBe(false));
    await send('整理下载文件夹');
    await until(() => expect(alertText()).toContain('API Key 不对，或者已经失效了'));
    expect($('[data-ui="problem-detail"] span')!.textContent).toContain('Authentication Fails');
    expect($<HTMLDetailsElement>('[data-ui="problem-detail"]')!.open).toBe(false);
    await until(() => expect(input().value).toBe('整理下载文件夹'));
    await click('去换 API Key');
    await until(() => expect(office.count('cmd_open_preferences')).toBe(1));

    office.key = 'good';
    window.dispatchEvent(new Event('focus'));
    await click('发送');
    await until(() => expect(status()).toBe('小黑正在处理'));
    expect(office.active!.key).toBe('good');
    // 重连后没有悄悄从「只出主意」变成能动手
    expect(office.active!.view.trust).toBe('plan');
    expect($('[role="alert"]')).toBeNull();
    office.message('assistant', '好了');
    office.finish();
    await until(() => expect(input().value).toBe(''));
  });

  it('任务没交出去：原话还在，红字关一次就关掉', async () => {
    await openConnected();
    office.sendError = '连接整理文件那边超时了，请稍后再试';
    await send('别丢了这句');
    await until(() => expect(alertText()).toContain('超时了'));
    expect(input().value).toBe('别丢了这句');
    $<HTMLButtonElement>('[data-action="dismiss-problem"]')!.click();
    await until(() => expect($('[role="alert"]')).toBeNull());
    office.sendError = null;
    await click('发送');
    await until(() => expect(input().value).toBe(''));
  });

  it('做到一半断线：显示正在重连，不让点会报错的按钮；接上以后继续，画面不重复', async () => {
    await openConnected();
    await send('做一半');
    office.dropConnection();
    await until(() => expect(status()).toBe('断开了，正在重连'));
    expect(button('重新连接').disabled).toBe(true);
    office.restore(true);
    await until(() => expect(status()).toBe('小黑正在处理'));
    expect($$('[data-role="user"]')).toHaveLength(1);
    office.finish();
    await until(() => expect(status()).toBe('可以开始了'));
  });

  it('崩溃：日志折叠，原话回到输入框，点「重新连接」接着用', async () => {
    await openConnected();
    await send('写到一半');
    office.crash('panic: runtime error');
    await until(() => expect(alertText()).toContain('整理文件功能意外停了'));
    expect($('[role="alert"] > span')!.firstChild!.textContent).not.toContain('panic');
    expect($('[data-ui="problem-detail"]')!.textContent).toContain('panic');
    expect(input().value).toBe('写到一半');
    expect($$<HTMLButtonElement>('nav button').every((b) => b.disabled)).toBe(true);
    await click('重新连接');
    await until(() => expect(status()).toBe('可以开始了'));
    expect(input().value).toBe('写到一半');
    expect(root.textContent).toContain('写到一半');
  });

  it('第一次没填 API Key 就选了文件夹：填好回来自己连上，不用重选', async () => {
    office.provider.hasKey = false;
    await open();
    await click('选一个文件夹');
    await until(() => expect(alertText()).toContain('还没填 API Key'));
    expect($('[data-ui="failed-folder"]')!.textContent).toContain('D:/下载');
    office.provider = { ...office.provider, hasKey: true };
    window.dispatchEvent(new Event('focus'));
    await until(() => expect(status()).toBe('可以开始了'));
    expect($('[data-ui="failed-folder"]')).toBeNull();
  });

  it('换文件夹没成功：不再写着“可以开始了”，能再连一次，也能连回原来的', async () => {
    await openConnected();
    office.pickResult = 'E:/资料';
    office.connectError = '整理文件功能 20 秒内没启动起来，请稍后再试';
    await click('选文件夹');
    await until(() => expect(alertText()).toContain('没启动起来'));
    expect(status()).toBe('离线小工具可用');
    office.connectError = null;
    await click('再连一次');
    await until(() => expect($('.xoffice-path')!.textContent).toBe('E:/资料'));
    expect(status()).toBe('可以开始了');
  });
});

describe('整理文件：输入', () => {
  it('输入法回车、按住 Enter、连按两下 Enter 都只发一次，也不会多出空行', async () => {
    await openConnected();
    type('你好');
    await until(() => expect(button('发送').disabled).toBe(false));
    key({ key: 'Enter', isComposing: true });
    key({ key: 'Enter', keyCode: 229 } as KeyboardEventInit);
    expect(office.count('office_send')).toBe(0);
    expect(key({ key: 'Enter', shiftKey: true }).defaultPrevented).toBe(false);
    expect(key({ key: 'Enter' }).defaultPrevented).toBe(true);
    expect(key({ key: 'Enter' }).defaultPrevented).toBe(true);
    expect(key({ key: 'Enter', repeat: true }).defaultPrevented).toBe(true);
    button('发送').click();
    await until(() => expect(input().value).toBe(''));
    expect(office.count('office_send')).toBe(1);
    type('下一件');
    await until(() => expect(input().value).toBe('下一件'));
    key({ key: 'Enter' });
    await until(() => expect(root.textContent).toContain('做完再发。写的字会留着'));
    expect(input().value).toBe('下一件');
    expect(office.count('office_send')).toBe(1);
  });

  it('从聊天或桌宠带进来的任务只放进输入框，绝不自己发；收到后不留底，下次打开不会又冒出来', async () => {
    store.set('xiaohei.office.prefill', '帮我整理下载');
    await openConnected();
    await until(() => expect(input().value).toBe('帮我整理下载'));
    store.set('xiaohei.office.prefill', '再整理桌面');
    office.fire('evt_office_prefill', { prompt: '再整理桌面' });
    await until(() => expect(input().value).toContain('再整理桌面'));
    await new Promise((r) => setTimeout(r, 30));
    expect(store.has('xiaohei.office.prefill')).toBe(false);
    for (const cmd of ['office_send', 'office_approve', 'office_local_organize_apply']) expect(office.count(cmd)).toBe(0);
  });
});

describe('整理文件：出错文字和审批内容', () => {
  it.each([
    ['payment required: Insufficient Balance', '余额不够', 'balance'],
    ['bad request: Model Not Exist', '模型名称', 'model'],
    ['retry error: too many requests: Rate limit reached', '太快了', 'busy'],
    ['retry error: internal server error: Server error', '故障', 'busy'],
    ['retry error: stream transport error: unexpected EOF', '网络', 'offline'],
    ["invalid character '不' looking for beginning of object key string", '没做完', 'other'],
  ])('%s', (raw, words, kind) => {
    const info = explainOfficeProblem(raw);
    expect(info.text).toContain(words);
    expect(info.kind).toBe(kind);
    expect(info.detail).toBe(raw);
  });

  it('小黑自己写的中文原样显示；单独设置模型时指向这个窗口左边', () => {
    expect(explainOfficeProblem('请先选一个文件夹')).toEqual({ text: '请先选一个文件夹', detail: null, kind: 'other' });
    expect(explainOfficeProblem('unauthorized: x', false).text).toContain('在左边「整理文件用的模型」里换一个');
  });

  it('改动对比：只标改了的地方；特别长的截断并说清还有多少；藏字的控制符看得见', () => {
    expect(lineDiff('a\nb\nc', 'a\nB\nc').diff.map((l) => l.sign + l.text)).toEqual([' a', '-b', '+B', ' c']);
    const huge = lineDiff('x\n'.repeat(5000), Array.from({ length: 50_000 }, (_, i) => `行${i}`).join('\n'));
    expect(huge.diff.length).toBeLessThanOrEqual(204);
    expect(huge.diff.some((l) => l.sign === '+') && huge.diff.some((l) => l.sign === '-')).toBe(true);
    expect(huge.hiddenLines).toBe(55_000 - 200);
    expect(visibleText('del \u202egpj.exe')).toBe('del \ufffdgpj.exe');
    expect(approvalDetails({ tool_name: 'x', params: { line: 1 } }).diff).toBeNull();
  });

  it('判断是不是在文件夹外面：大小写、斜杠方向、同名前缀、..、网络路径', () => {
    const out = (p: string) => isOutsideFolder(p, 'D:\\下载');
    expect(out('d:/下载/a.txt')).toBe(false);
    expect(out('\\\\?\\D:\\下载\\a.txt')).toBe(false);
    expect(out('子文件夹/a.txt')).toBe(false);
    expect(out('D:\\下载2\\a.txt')).toBe(true);
    expect(out('D:\\下载\\..\\a.txt')).toBe(true);
    expect(out('\\\\server\\share\\a.txt')).toBe(true);
    expect(out('C:\\Windows')).toBe(true);
  });
});
