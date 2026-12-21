import React from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  mountOfficeWindow,
  OFFICE_PROMPT_MAX_BYTES,
  officePromptTooLongHint,
  utf8ByteLength,
  type OfficeView,
} from '../src/ui/OfficeWindow';
import { MarkdownView } from '../src/ui/components/MarkdownView';

const tauri = vi.hoisted(() => ({
  invoke: vi.fn(),
  listen: vi.fn().mockResolvedValue(() => {}),
}));
vi.mock('@tauri-apps/api/core', () => ({ invoke: tauri.invoke }));
vi.mock('@tauri-apps/api/event', () => ({ listen: tauri.listen }));

/** 整套测试并行跑时机器较忙，挂载窗口可能超过默认的 1 秒 */
const waitFor = <T,>(fn: () => T | Promise<T>) => vi.waitFor(fn, { timeout: 5000 });

const fs = (globalThis as unknown as {
  process: { getBuiltinModule: (id: string) => { readFileSync: (p: string, enc: string) => string } };
}).process.getBuiltinModule('node:fs');

function setControlValue(el: HTMLTextAreaElement, value: string): void {
  Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set?.call(el, value);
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

function mockBackend(view: OfficeView) {
  let current = view;
  tauri.invoke.mockImplementation(async (cmd: string, args?: Record<string, unknown>) => {
    if (cmd === 'office_get_provider') {
      return { shared: false, baseUrl: 'https://api.deepseek.com/v1', model: 'deepseek-flash', hasKey: true };
    }
    if (cmd === 'office_check_binary_status') return { ready: true, version: '1', pathHint: '', guide: '' };
    if (cmd === 'office_set_trust') {
      current = { ...current, trust: args?.trust as OfficeView['trust'], revision: current.revision + 1 };
    }
    return current;
  });
}

function trustCalls(): unknown[] {
  return tauri.invoke.mock.calls.filter(([cmd]) => cmd === 'office_set_trust');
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

describe('第 3 轮：「不用问我」要先确认', () => {
  async function mountReady() {
    mockBackend(makeView());
    const root = document.body.appendChild(document.createElement('div'));
    const unmount = mountOfficeWindow(root);
    const fullBtn = await waitFor(() => {
      const btn = root.querySelector<HTMLButtonElement>('[data-trust="full"]');
      expect(btn?.disabled).toBe(false);
      return btn!;
    });
    return { root, unmount, fullBtn };
  }

  it('点「不用问我」只弹出确认，不会马上切换；点“算了”保持原来的档位', async () => {
    const { root, unmount, fullBtn } = await mountReady();
    fullBtn.click();
    const dialog = await waitFor(() => {
      const el = root.querySelector('[data-ui="full-trust-confirm"]');
      expect(el).not.toBeNull();
      return el!;
    });
    expect(dialog.textContent).toContain('直接新建、修改、删除这个文件夹里的文件');
    expect(dialog.textContent).toContain('不再先问你');
    expect(trustCalls()).toHaveLength(0);

    root.querySelector<HTMLButtonElement>('[data-action="cancel-full-trust"]')!.click();
    await waitFor(() => expect(root.querySelector('[data-ui="full-trust-confirm"]')).toBeNull());
    expect(trustCalls()).toHaveLength(0);
    expect(root.querySelector('[data-trust="ask"]')?.getAttribute('aria-selected')).toBe('true');
    expect(root.querySelector('[data-trust="full"]')?.getAttribute('aria-selected')).toBe('false');
    expect(root.querySelector('[data-ui="full-trust-warning"]')).toBeNull();
    unmount();
  });

  it('确认以后才真的切到「不用问我」，并显示风险提示', async () => {
    const { root, unmount, fullBtn } = await mountReady();
    fullBtn.click();
    const ok = await waitFor(() => {
      const btn = root.querySelector<HTMLButtonElement>('[data-action="confirm-full-trust"]');
      expect(btn).not.toBeNull();
      return btn!;
    });
    ok.click();
    await waitFor(() => expect(root.querySelector('[data-ui="full-trust-warning"]')).not.toBeNull());
    expect(trustCalls()).toEqual([['office_set_trust', { trust: 'full' }]]);
    expect(root.querySelector('[data-ui="full-trust-confirm"]')).toBeNull();
    unmount();
  });

  it('切到别的档位不用确认，并收起没点的确认框', async () => {
    const { root, unmount, fullBtn } = await mountReady();
    fullBtn.click();
    await waitFor(() => expect(root.querySelector('[data-ui="full-trust-confirm"]')).not.toBeNull());
    root.querySelector<HTMLButtonElement>('[data-trust="plan"]')!.click();
    await waitFor(() => expect(trustCalls()).toEqual([['office_set_trust', { trust: 'plan' }]]));
    expect(root.querySelector('[data-ui="full-trust-confirm"]')).toBeNull();
    unmount();
  });
});

describe('第 3 轮：高危审批卡的说明和这一步对得上', () => {
  it('后端标了风险提示的改文件请求：不能整个对话放行，说明写“这一步有风险”而不是“删除文件或运行命令”', async () => {
    mockBackend(
      makeView({
        permissions: [
          { id: 'p1', tool_name: 'edit', description: '改写 notes.md', action: 'write', danger: '会覆盖已有内容' },
          { id: 'p2', tool_name: 'edit', description: '新建 todo.md', action: 'write' },
        ],
      })
    );
    const root = document.body.appendChild(document.createElement('div'));
    const unmount = mountOfficeWindow(root);
    await waitFor(() => expect(root.textContent).toContain('改写 notes.md'));
    const cards = [...root.querySelectorAll('.xoffice-review-card')];
    const sessionBtn = (card: Element) =>
      [...card.querySelectorAll('button')].find((b) => b.textContent?.includes('这次对话里都允许'))!;
    const risky = cards.find((c) => c.textContent?.includes('改写 notes.md'))!;
    const plain = cards.find((c) => c.textContent?.includes('新建 todo.md'))!;
    expect(sessionBtn(risky).disabled).toBe(true);
    // 说明要和这一步对得上：这是改文件，不能说成“删除文件或运行命令”
    expect(risky.querySelector('[data-ui="danger-note"]')?.textContent).toContain('这一步有风险');
    expect(risky.querySelector('[data-ui="danger-note"]')?.textContent).not.toContain('运行命令');
    expect(sessionBtn(plain).disabled).toBe(false);
    expect(plain.querySelector('[data-ui="danger-note"]')).toBeNull();
    unmount();
  });
});

describe('第 3 轮：办公任务长度按字节算，和后端 80 KB 上限一致', () => {
  it('后端上限确实是 80 000 字节，前端用的是同一个数', () => {
    const rust = fs.readFileSync('src-tauri/src/office.rs', 'utf8');
    expect(rust).toMatch(/text\.len\(\) > 80_000/);
    expect(OFFICE_PROMPT_MAX_BYTES).toBe(80_000);
  });

  it('汉字按 3 个字节算：2.7 万个汉字就超了，8 万个英文字母刚好不超', () => {
    expect(utf8ByteLength('小黑')).toBe(6);
    expect(utf8ByteLength('a😀')).toBe(5);
    expect(officePromptTooLongHint('a'.repeat(80_000))).toBeNull();
    expect(officePromptTooLongHint('a'.repeat(80_001))).not.toBeNull();
    const hint = officePromptTooLongHint('字'.repeat(27_000));
    expect(hint).toContain('80 KB');
    expect(hint).toContain('分几次发');
    expect(officePromptTooLongHint('字'.repeat(26_000))).toBeNull();
  });

  it('写太长时发送前就提示、发送按钮变灰，按 Enter 也不会发出去', async () => {
    mockBackend(makeView());
    const root = document.body.appendChild(document.createElement('div'));
    const unmount = mountOfficeWindow(root);
    const textarea = await waitFor(() => {
      const el = root.querySelector<HTMLTextAreaElement>('textarea[aria-label="要小黑做的事"]');
      expect(el?.disabled).toBe(false);
      return el!;
    });
    // 不再按字数截断，否则汉字会被放行到后端才报错
    expect(textarea.hasAttribute('maxlength')).toBe(false);

    setControlValue(textarea, '整理'.repeat(14_000));
    const hint = await waitFor(() => {
      const el = root.querySelector('[data-ui="office-prompt-too-long"]');
      expect(el).not.toBeNull();
      return el!;
    });
    expect(hint.textContent).toContain('80 KB');
    const send = root.querySelector<HTMLButtonElement>('button[type="submit"]')!;
    expect(send.disabled).toBe(true);
    textarea.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    await new Promise((r) => setTimeout(r, 20));
    expect(tauri.invoke.mock.calls.some(([cmd]) => cmd === 'office_send')).toBe(false);

    setControlValue(textarea, '整理一下下载文件夹');
    await waitFor(() => expect(root.querySelector('[data-ui="office-prompt-too-long"]')).toBeNull());
    expect(send.disabled).toBe(false);
    unmount();
  });
});

describe('第 3 轮：代码块复制失败要有反馈', () => {
  let root: Root | null = null;

  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  });

  afterEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = false;
    if (root) React.act(() => root!.unmount());
    root = null;
  });

  function renderCode(): HTMLDivElement {
    const container = document.body.appendChild(document.createElement('div'));
    root = createRoot(container);
    React.act(() => {
      root!.render(React.createElement(MarkdownView, { content: '```js\nconsole.log(1)\n```' }));
    });
    return container;
  }

  it('剪贴板和退回方案都失败时，按钮显示“没复制上”，不是没反应', async () => {
    vi.stubGlobal('navigator', { clipboard: { writeText: vi.fn().mockRejectedValue(new Error('denied')) } });
    const execCommand = vi.fn().mockReturnValue(false);
    Object.defineProperty(document, 'execCommand', { value: execCommand, configurable: true });
    const container = renderCode();
    const btn = container.querySelector<HTMLButtonElement>('[data-action="copy-code"]')!;
    expect(btn.textContent).toBe('复制');
    await React.act(async () => {
      btn.click();
      await new Promise((r) => setTimeout(r, 0));
    });
    expect(btn.getAttribute('data-copy-state')).toBe('failed');
    expect(btn.textContent).toBe('没复制上');
    expect(btn.getAttribute('aria-label')).toContain('Ctrl+C');
  });

  it('复制成功仍显示“已复制”', async () => {
    vi.stubGlobal('navigator', { clipboard: { writeText: vi.fn().mockResolvedValue(undefined) } });
    const container = renderCode();
    const btn = container.querySelector<HTMLButtonElement>('[data-action="copy-code"]')!;
    await React.act(async () => {
      btn.click();
      await new Promise((r) => setTimeout(r, 0));
    });
    expect(btn.textContent).toBe('已复制');
  });
});
