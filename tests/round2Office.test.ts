import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mountOfficeWindow, type OfficeView } from '../src/ui/OfficeWindow';

const tauri = vi.hoisted(() => ({
  invoke: vi.fn(),
  listen: vi.fn().mockResolvedValue(() => {}),
}));
vi.mock('@tauri-apps/api/core', () => ({ invoke: tauri.invoke }));
vi.mock('@tauri-apps/api/event', () => ({ listen: tauri.listen }));

function setControlValue(el: HTMLInputElement | HTMLTextAreaElement, value: string): void {
  const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
  Object.getOwnPropertyDescriptor(proto, 'value')?.set?.call(el, value);
  el.dispatchEvent(new Event('input', { bubbles: true }));
}

function makeView(overrides: Partial<OfficeView> = {}): OfficeView {
  return {
    path: 'D:/demo',
    connected: true,
    sessions: [],
    session: 'sess-1',
    messages: [],
    permissions: [],
    questions: [],
    trust: 'ask',
    ambientAllowed: false,
    busy: false,
    problem: null,
    revision: 1,
    ...overrides,
  };
}

function mockBackend(view: OfficeView, extra: (cmd: string) => unknown = () => undefined) {
  tauri.invoke.mockImplementation(async (cmd: string) => {
    if (cmd === 'office_get_provider') {
      return { shared: false, baseUrl: 'https://api.deepseek.com/v1', model: 'deepseek-flash', hasKey: true };
    }
    if (cmd === 'office_check_binary_status') return { ready: true, version: '1', pathHint: '', guide: '' };
    const res = extra(cmd);
    if (res !== undefined) return res;
    return view;
  });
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

describe('第 2 轮：整理文件窗口找茬', () => {
  it('点常用任务不会冲掉已经写好的字，而是接在后面', async () => {
    mockBackend(makeView());
    const root = document.body.appendChild(document.createElement('div'));
    const unmount = mountOfficeWindow(root);
    const textarea = await vi.waitFor(() => {
      const el = root.querySelector<HTMLTextAreaElement>('textarea[aria-label="要小黑做的事"]');
      expect(el?.disabled).toBe(false);
      expect(root.querySelector('[data-office-template]')).not.toBeNull();
      return el!;
    });
    setControlValue(textarea, '只看 D 盘的照片文件夹');
    await vi.waitFor(() => expect(textarea.value).toBe('只看 D 盘的照片文件夹'));

    root.querySelector<HTMLButtonElement>('[data-office-template="找出大文件"]')!.click();
    await vi.waitFor(() => {
      expect(textarea.value).toContain('只看 D 盘的照片文件夹');
      expect(textarea.value).toContain('最大的 15 个');
    });
    unmount();
  });

  it('审批卡片用大白话；风险说明和真正锁住的操作一致；空对话列表措辞统一', async () => {
    mockBackend(
      makeView({
        permissions: [
          { id: 'p1', tool_name: 'bash', description: '运行 npm test', action: 'exec' },
        ],
      })
    );
    const root = document.body.appendChild(document.createElement('div'));
    const unmount = mountOfficeWindow(root);
    await vi.waitFor(() => expect(root.textContent).toContain('运行 npm test'));
    const text = root.textContent ?? '';
    expect(text).not.toContain('需要工具权限确认');
    expect(text).toContain('小黑想做这一步，要你点头');
    // 改文件（edit/write）其实可以“这次对话里都允许”，说明里不能说它也被锁住
    expect(text).not.toContain('文件修改');
    expect(text).toContain('删除文件或运行命令这类操作，每次都要你单独点“允许”');
    expect(text).toContain('还没有对话');
    expect(text).not.toContain('暂无会话');
    unmount();
  });

  it('测试连接的结果在改了设置或保存后就清掉，不再挂着说旧设置', async () => {
    mockBackend(makeView(), (cmd) => {
      if (cmd === 'office_test_provider') return '连接成功，可以用了';
      if (cmd === 'office_save_provider') {
        return { shared: false, baseUrl: 'https://example.com/v1', model: 'deepseek-flash', hasKey: true };
      }
      return undefined;
    });
    const root = document.body.appendChild(document.createElement('div'));
    const unmount = mountOfficeWindow(root);

    // 已经填了 Key，模型面板默认收起，先展开
    const toggle = await vi.waitFor(() => {
      const btn = Array.from(root.querySelectorAll('button')).find((b) => b.textContent?.includes('整理文件用的模型'));
      expect(btn).toBeDefined();
      return btn!;
    });
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
    toggle.click();
    await vi.waitFor(() => expect(toggle.getAttribute('aria-expanded')).toBe('true'));
    const testBtn = await vi.waitFor(() => {
      const btn = root.querySelector<HTMLButtonElement>('[data-action="office-test-provider"]');
      expect(btn?.disabled).toBe(false);
      return btn!;
    });
    testBtn.click();
    await vi.waitFor(() => expect(root.textContent).toContain('连接成功，可以用了'));

    const endpoint = root.querySelector<HTMLInputElement>('input[type="url"]')!;
    setControlValue(endpoint, 'https://example.com/v1');
    await vi.waitFor(() => expect(root.textContent).not.toContain('连接成功，可以用了'));

    testBtn.click();
    await vi.waitFor(() => expect(root.textContent).toContain('连接成功，可以用了'));
    const save = Array.from(root.querySelectorAll<HTMLButtonElement>('button[type="submit"]')).find((b) =>
      b.textContent?.includes('保存模型')
    )!;
    save.click();
    await vi.waitFor(() => {
      expect(tauri.invoke).toHaveBeenCalledWith('office_save_provider', expect.anything());
      expect(root.textContent).not.toContain('连接成功，可以用了');
    });
    unmount();
  });

  it('过程卡片和问题卡片不用“工具输出”“取消问题”这类说法', async () => {
    mockBackend(
      makeView({
        messages: [{ id: 't1', role: 'tool', text: 'ok', tools: ['ls', 'grep'] }],
        questions: [{ id: 'q1', questions: [{ id: 'i1', type: 'text', question: '新文件夹叫什么？' }] }],
      })
    );
    const root = document.body.appendChild(document.createElement('div'));
    const unmount = mountOfficeWindow(root);
    await vi.waitFor(() => expect(root.textContent).toContain('新文件夹叫什么？'));
    const text = root.textContent ?? '';
    expect(text).toContain('运行结果 · ls · grep');
    expect(text).not.toContain('工具输出');
    expect(text).not.toContain('取消问题');
    expect(text).toContain('先不回答');
    expect(root.querySelector('[aria-label="对话记录"]')).not.toBeNull();
    unmount();
  });

  it('出错提示能关掉，长路径会折行；后台换了新问题再显示', async () => {
    const longPath = 'D:/' + 'very-long-folder-name/'.repeat(12) + 'report.docx';
    const view = makeView({ problem: `打不开 ${longPath}` });
    mockBackend(view);
    const root = document.body.appendChild(document.createElement('div'));
    const unmount = mountOfficeWindow(root);
    const alert = await vi.waitFor(() => {
      const el = root.querySelector('[role="alert"]');
      expect(el?.textContent).toContain('report.docx');
      return el!;
    });
    expect(alert.querySelector('span')?.className).toContain('[overflow-wrap:anywhere]');
    root.querySelector<HTMLButtonElement>('[data-action="dismiss-problem"]')!.click();
    await vi.waitFor(() => expect(root.querySelector('[role="alert"]')).toBeNull());

    // 窗口重新获得焦点会再拉一次状态：同一条问题不再冒出来，换了一条才显示
    tauri.invoke.mockClear();
    window.dispatchEvent(new Event('focus'));
    await vi.waitFor(() => expect(tauri.invoke).toHaveBeenCalledWith('office_status'));
    expect(root.querySelector('[role="alert"]')).toBeNull();
    mockBackend(makeView({ problem: '连不上办公助手了', revision: 2 }));
    window.dispatchEvent(new Event('focus'));
    await vi.waitFor(() => expect(root.querySelector('[role="alert"]')?.textContent).toContain('连不上办公助手了'));

    // 问题消失后又出现同一条：要重新提示，不能因为上次关过就一直藏着
    root.querySelector<HTMLButtonElement>('[data-action="dismiss-problem"]')!.click();
    await vi.waitFor(() => expect(root.querySelector('[role="alert"]')).toBeNull());
    let cleared = false;
    mockBackend(makeView({ problem: null, revision: 3 }), (cmd) => {
      if (cmd === 'office_status') cleared = true;
      return undefined;
    });
    window.dispatchEvent(new Event('focus'));
    await vi.waitFor(() => expect(cleared).toBe(true));
    await new Promise((r) => setTimeout(r, 20));
    mockBackend(makeView({ problem: '连不上办公助手了', revision: 4 }));
    tauri.invoke.mockClear();
    window.dispatchEvent(new Event('focus'));
    await vi.waitFor(() => expect(root.querySelector('[role="alert"]')?.textContent).toContain('连不上办公助手了'));
    unmount();
  });

  it('对话名太长被截断时，鼠标停上去能看到全名', async () => {
    const longTitle = '把二〇二六年下半年所有的会议纪要按月份整理好并生成目录';
    mockBackend(makeView({ sessions: [{ id: 'sess-1', title: longTitle }] }));
    const root = document.body.appendChild(document.createElement('div'));
    const unmount = mountOfficeWindow(root);
    await vi.waitFor(() => {
      const btn = root.querySelector('nav[aria-label="整理文件的对话"] button');
      expect(btn?.getAttribute('title')).toBe(longTitle);
    });
    unmount();
  });
});
