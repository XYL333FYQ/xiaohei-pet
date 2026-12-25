import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mountOfficeWindow, type OfficeView, type ProviderView } from '../src/ui/OfficeWindow';

const tauri = vi.hoisted(() => ({
  invoke: vi.fn(),
  listen: vi.fn().mockResolvedValue(() => {}),
}));
vi.mock('@tauri-apps/api/core', () => ({ invoke: tauri.invoke }));
vi.mock('@tauri-apps/api/event', () => ({ listen: tauri.listen }));

function setControlValue(el: HTMLInputElement | HTMLTextAreaElement, value: string): void {
  const proto =
    el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
  const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
  setter?.call(el, value);
  el.dispatchEvent(new Event('input', { bubbles: true }));
  el.dispatchEvent(new Event('change', { bubbles: true }));
}

function makeView(overrides: Partial<OfficeView> = {}): OfficeView {
  return {
    path: 'D:/projects/demo',
    connected: true,
    sessions: [
      { id: 'sess-1', title: '整理发布清单' },
      { id: 'sess-2', title: '核对单元测试' },
    ],
    session: 'sess-1',
    messages: [
      { id: 'm1', role: 'user', text: '检查目录状态', tools: [] },
      { id: 'm2', role: 'assistant', text: '已完成 **状态检查**。', tools: ['git_status'] },
    ],
    permissions: [],
    questions: [],
    trust: 'ask',
    ambientAllowed: false,
    busy: false,
    problem: null,
    revision: 10,
    ...overrides,
  };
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

describe('React OfficeWindow', () => {
  it('loads workspace status, switches trust & ambient settings, saves provider, and preserves per-session drafts', async () => {
    let rev = 10;
    const view1 = makeView({ revision: rev });
    const provider: ProviderView = {
      shared: true,
      baseUrl: 'https://api.deepseek.com/v1',
      model: 'deepseek-flash',
      hasKey: true,
    };

    tauri.invoke.mockImplementation(async (cmd: string, args?: Record<string, unknown>) => {
      if (cmd === 'office_get_provider') return provider;
      if (cmd === 'office_status') return view1;
      if (cmd === 'office_set_trust')
        return makeView({ trust: args?.trust as OfficeView['trust'], revision: ++rev });
      if (cmd === 'office_set_ambient')
        return makeView({ ambientAllowed: Boolean(args?.allowed), revision: ++rev });
      if (cmd === 'office_save_provider')
        return {
          shared: Boolean(args?.shared),
          baseUrl: String(args?.baseUrl ?? provider.baseUrl),
          model: String(args?.model ?? provider.model),
          hasKey: true,
        };
      if (cmd === 'office_view_session')
        return args?.id === 'sess-2'
          ? makeView({ session: 'sess-2', messages: [], revision: ++rev })
          : makeView({ session: 'sess-1', revision: ++rev });
      return makeView({ revision: rev });
    });

    const root = document.body.appendChild(document.createElement('div'));
    const unmount = mountOfficeWindow(root);

    await vi.waitFor(() => {
      expect(root.querySelector('.xoffice-path')?.textContent).toBe('D:/projects/demo');
      expect(root.textContent).toContain('可以开始了');
    });

    expect(root.querySelector('strong')?.textContent).toBe('状态检查');

    // 切换信任档位为“计划”，等待状态与互斥锁完全释放
    root.querySelector<HTMLButtonElement>('[data-trust="plan"]')!.click();
    await vi.waitFor(() => {
      expect(tauri.invoke).toHaveBeenCalledWith('office_set_trust', { trust: 'plan' });
      expect(root.querySelector('[data-trust="plan"]')?.getAttribute('aria-pressed')).toBe('true');
      expect(root.querySelector('[role="status"]')?.textContent).toBe('可以开始了');
    });

    // 切换允许聊天任务转交开关
    root.querySelector<HTMLInputElement>('[data-field="office-ambient"]')!.click();
    await vi.waitFor(() => {
      expect(tauri.invoke).toHaveBeenCalledWith('office_set_ambient', { allowed: true });
      expect(root.querySelector<HTMLInputElement>('[data-field="office-ambient"]')?.checked).toBe(true);
      expect(root.querySelector('[role="status"]')?.textContent).toBe('可以开始了');
    });

    // 在 sess-1 输入草稿后切到 sess-2，再切回 sess-1 验证草稿恢复
    const textarea = root.querySelector<HTMLTextAreaElement>('textarea[aria-label="要小黑做的事"]')!;
    setControlValue(textarea, '修改 CHANGELOG.md');
    const sess2Btn = [...root.querySelectorAll<HTMLButtonElement>('nav[aria-label="整理文件的对话"] button')].find(
      (b) => b.textContent?.includes('核对单元测试'),
    )!;
    await vi.waitFor(() => expect(sess2Btn.disabled).toBe(false));
    sess2Btn.click();
    await vi.waitFor(() => expect(textarea.value).toBe(''));

    const sess1Btn = [...root.querySelectorAll<HTMLButtonElement>('nav[aria-label="整理文件的对话"] button')].find(
      (b) => b.textContent?.includes('整理发布清单'),
    )!;
    await vi.waitFor(() => expect(sess1Btn.disabled).toBe(false));
    sess1Btn.click();
    await vi.waitFor(() => expect(textarea.value).toBe('修改 CHANGELOG.md'));

    // 展开办公模型面板并保存单独模型配置
    const modelToggle = [...root.querySelectorAll<HTMLButtonElement>('.xoffice-model button')].find(
      (b) => b.textContent?.includes('整理文件用的模型'),
    )!;
    modelToggle.click();
    await vi.waitFor(() => expect(root.querySelector('.xoffice-model form')).not.toBeNull());
    const separateTab = [...root.querySelectorAll<HTMLButtonElement>('.xoffice-model button')].find(
      (b) => b.textContent === '单独设置',
    )!;
    separateTab.click();
    await vi.waitFor(() => expect(root.querySelector('.xoffice-model input[type="url"]')).not.toBeNull());
    setControlValue(root.querySelector<HTMLInputElement>('.xoffice-model input[type="url"]')!, 'http://127.0.0.1:11434/v1');
    setControlValue(root.querySelector<HTMLInputElement>('.xoffice-model input[type="text"]')!, 'qwen2.5-coder');
    root.querySelector<HTMLFormElement>('.xoffice-model form')!.dispatchEvent(
      new Event('submit', { bubbles: true, cancelable: true }),
    );
    await vi.waitFor(() =>
      expect(tauri.invoke).toHaveBeenCalledWith('office_save_provider', {
        shared: false,
        baseUrl: 'http://127.0.0.1:11434/v1',
        model: 'qwen2.5-coder',
        key: null,
      }),
    );

    unmount();
    root.remove();
  });

  it('handles tool approval cards, question cards, and ignores stale revision updates', async () => {
    const events = new Map<string, (e: { payload: unknown }) => void>();
    tauri.listen.mockImplementation(async (event: string, fn: (e: { payload: unknown }) => void) => {
      events.set(event, fn);
      return () => {
        if (events.get(event) === fn) events.delete(event);
      };
    });

    const withReview = makeView({
      revision: 20,
      workspaceConfigWarning: true,
      permissions: [
        {
          id: 'perm-1',
          tool_name: 'edit_file',
          description: '写入 README.md',
          action: 'write',
          path: 'D:/projects/demo/README.md',
          danger: '会修改工作区文件',
          params: { line: 42 },
        },
      ],
      questions: [
        {
          id: 'q-1',
          confirm_title: '补充确认',
          questions: [{ id: 'item-1', type: 'yes_no', question: '是否顺便运行测试？' }],
        },
      ],
    });

    tauri.invoke.mockImplementation(async (cmd: string) => {
      if (cmd === 'office_get_provider') {
        return { shared: false, baseUrl: 'https://api.deepseek.com/v1', model: 'deepseek-flash', hasKey: true };
      }
      if (cmd === 'office_check_binary_status') {
        return { ready: true, version: '0.102.0', pathHint: 'crush.exe', guide: '' };
      }
      if (cmd === 'office_status') return withReview;
      return withReview;
    });

    const root = document.body.appendChild(document.createElement('div'));
    const unmount = mountOfficeWindow(root);

    await vi.waitFor(() => {
      expect(root.textContent).toContain('等待确认');
      expect(root.textContent).toContain('写入 README.md');
      expect(root.textContent).toContain('是否顺便运行测试？');
      expect(root.querySelector('[data-ui="workspace-config-warning"]')).not.toBeNull();
    });

    // 危险操作必须默认展开参数且禁用“本会话允许”
    const preTexts = [...root.querySelectorAll('.xoffice-review-card pre')].map((el) => el.textContent).join('\n');
    expect(preTexts).toContain('"line": 42');
    const sessionAllowBtn = [...root.querySelectorAll<HTMLButtonElement>('.xoffice-review-card button')].find(
      (b) => b.textContent === '这次对话里都允许',
    )!;
    expect(sessionAllowBtn.disabled).toBe(true);

    // 改为点击单次“允许”
    const allowBtn = [...root.querySelectorAll<HTMLButtonElement>('.xoffice-review-card button')].find(
      (b) => b.textContent === '允许',
    )!;
    allowBtn.click();
    const qSubmitBtn = root.querySelector<HTMLButtonElement>('form.xoffice-review-card button[type="submit"]')!;
    await vi.waitFor(() => {
      expect(tauri.invoke).toHaveBeenCalledWith('office_approve', { id: 'perm-1', action: 'allow' });
      // 点过的卡片马上收起来，不等后台推送
      expect(root.textContent).not.toContain('写入 README.md');
      expect(qSubmitBtn.disabled).toBe(false);
    });

    // 选择“是”并提交问题回答
    const yesRadio = root.querySelector<HTMLInputElement>('input[type="radio"][value="yes"]')!;
    yesRadio.click();
    await vi.waitFor(() => expect(yesRadio.checked).toBe(true));

    const qForm = root.querySelector<HTMLFormElement>('form.xoffice-review-card')!;
    qForm.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    await vi.waitFor(() =>
      expect(tauri.invoke).toHaveBeenCalledWith('office_answer', {
        id: 'q-1',
        responses: [{ request_id: 'item-1', yes: true }],
      }),
    );

    // 推送比当前 revision=20 更旧的 revision=5，状态必须保持不受污染
    events.get('office-update')?.({ payload: makeView({ revision: 5, problem: 'stale error' }) });
    expect(root.querySelector('[role="alert"]')).toBeNull();
    expect(root.textContent).not.toContain('stale error');

    unmount();
    root.remove();
  });

  it('submits on Enter (not Shift+Enter), enables input without pre-selected session, and collapses verbose tool outputs', async () => {
    const viewWithoutSession = makeView({
      session: null,
      sessions: [],
      messages: [
        {
          id: 't1',
          role: 'tool',
          text: Array.from({ length: 24 }, (_, i) => `${i + 1}| line output detail`).join('\n'),
          tools: ['bash'],
        },
        {
          id: 'a1',
          role: 'assistant',
          text: '我已经把文档草稿整理好啦。',
          tools: [],
        },
      ],
    });

    tauri.invoke.mockImplementation(async (cmd: string) => {
      if (cmd === 'office_get_provider') {
        return { shared: true, baseUrl: 'https://api.deepseek.com/v1', model: 'deepseek-flash', hasKey: true };
      }
      if (cmd === 'office_check_binary_status') {
        return { ready: true, version: '0.102.0', pathHint: 'crush.exe', guide: '' };
      }
      if (cmd === 'office_status') return viewWithoutSession;
      if (cmd === 'office_send') return undefined;
      return viewWithoutSession;
    });

    const root = document.body.appendChild(document.createElement('div'));
    const unmount = mountOfficeWindow(root);

    await vi.waitFor(() => {
      expect(root.textContent).toContain('我已经把文档草稿整理好啦');
    });

    // 工具长输出默认折叠，仅展示紧凑折叠卡片与行数提示
    const toggleBtn = root.querySelector<HTMLButtonElement>('[data-action="toggle-tool-output"]')!;
    expect(toggleBtn).not.toBeNull();
    expect(toggleBtn.getAttribute('aria-expanded')).toBe('false');
    expect(toggleBtn.textContent).toContain('展开（24 行）');

    toggleBtn.click();
    await vi.waitFor(() => {
      expect(toggleBtn.getAttribute('aria-expanded')).toBe('true');
      expect(root.textContent).toContain('24| line output detail');
    });

    // 即使 session 为 null 但 connected=true，输入框直接可用；Shift+Enter 不发送，Enter 直接发送
    const textarea = root.querySelector<HTMLTextAreaElement>('textarea[aria-label="要小黑做的事"]')!;
    expect(textarea.disabled).toBe(false);
    setControlValue(textarea, '写一个 800 字文档');

    textarea.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', shiftKey: true, bubbles: true, cancelable: true }));
    expect(tauri.invoke).not.toHaveBeenCalledWith('office_send', expect.anything());

    textarea.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', shiftKey: false, bubbles: true, cancelable: true }));
    await vi.waitFor(() => {
      expect(tauri.invoke).toHaveBeenCalledWith('office_send', { text: '写一个 800 字文档' });
    });

    unmount();
    root.remove();
  });

  it('renders quick task templates in empty connected state and populates prompt without auto-sending', async () => {
    const emptyConnected = makeView({
      path: 'D:/demo',
      connected: true,
      session: 'sess-1',
      messages: [],
    });

    tauri.invoke.mockImplementation(async (cmd: string) => {
      if (cmd === 'office_get_provider') {
        return { shared: true, baseUrl: 'https://api.deepseek.com/v1', model: 'deepseek-flash', hasKey: true };
      }
      if (cmd === 'office_check_binary_status') {
        return { ready: true, version: '0.102.0', pathHint: 'crush.exe', guide: '' };
      }
      if (cmd === 'office_status') return emptyConnected;
      if (cmd === 'office_send') return undefined;
      return emptyConnected;
    });

    const root = document.body.appendChild(document.createElement('div'));
    const unmount = mountOfficeWindow(root);

    const tplContainer = await vi.waitFor(() => {
      const el = root.querySelector('[data-ui="office-templates"]');
      expect(el).not.toBeNull();
      return el!;
    });

    const tplButtons = tplContainer.querySelectorAll<HTMLButtonElement>('[data-office-template]');
    expect(tplButtons.length).toBe(4);

    const organizeBtn = root.querySelector<HTMLButtonElement>('[data-office-template="整理杂乱文件"]')!;
    organizeBtn.click();

    const textarea = root.querySelector<HTMLTextAreaElement>('textarea[aria-label="要小黑做的事"]')!;
    await vi.waitFor(() => {
      expect(textarea.value).toContain('列出这个文件夹里有哪些文件');
      expect(document.activeElement).toBe(textarea);
    });
    expect(tauri.invoke).not.toHaveBeenCalledWith('office_send', expect.anything());

    textarea.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', shiftKey: false, bubbles: true, cancelable: true }));
    await vi.waitFor(() => {
      expect(tauri.invoke).toHaveBeenCalledWith('office_send', { text: textarea.value });
    });

    unmount();
    root.remove();
  });

  it('shows folder picker CTA and usage scenarios without templates when no workspace is selected', async () => {
    const noWorkspace = makeView({
      path: null,
      connected: false,
      session: null,
      sessions: [],
      messages: [],
    });

    tauri.invoke.mockImplementation(async (cmd: string) => {
      if (cmd === 'office_get_provider') {
        return { shared: true, baseUrl: 'https://api.deepseek.com/v1', model: 'deepseek-flash', hasKey: false };
      }
      if (cmd === 'office_check_binary_status') {
        return { ready: true, version: '0.102.0', pathHint: 'crush.exe', guide: '' };
      }
      if (cmd === 'office_status') return noWorkspace;
      return noWorkspace;
    });

    const root = document.body.appendChild(document.createElement('div'));
    const unmount = mountOfficeWindow(root);

    await vi.waitFor(() => {
      expect(root.querySelector('[data-action="empty-pick-folder"]')).not.toBeNull();
    });
    expect(root.querySelector('[data-ui="office-templates"]')).toBeNull();
    expect(root.textContent).toContain('比如：整理下载文件夹');

    unmount();
    root.remove();
  });
});
