import { invoke } from '@tauri-apps/api/core';
import { listen, type UnlistenFn } from '@tauri-apps/api/event';
import { readLocal, writeLocal } from './localPreferences';
import './OfficeWindow.css';

type Trust = 'plan' | 'ask' | 'full';
type ApprovalAction = 'allow' | 'allow_session' | 'deny';

interface Session {
  id: string;
  title: string;
}

interface Message {
  id: string;
  role: 'user' | 'assistant' | 'tool';
  text: string;
  tools: string[];
}

interface Permission {
  id: string;
  tool_name: string;
  description?: string;
  action?: string;
  path?: string;
  params?: unknown;
  danger?: string;
}

interface QuestionItem {
  id: string;
  type: string;
  question: string;
  description?: string;
  choices?: { id: string; label: string; description?: string }[];
}

interface Question {
  id: string;
  questions: QuestionItem[];
  confirm_title?: string;
  confirm_description?: string;
}

interface Answer {
  request_id: string;
  selected_ids?: string[];
  fill_in_text?: string;
  yes?: boolean;
}

interface OfficeView {
  path: string | null;
  connected: boolean;
  sessions: Session[];
  session: string | null;
  messages: Message[];
  permissions: Permission[];
  questions: Question[];
  trust: Trust;
  ambientAllowed: boolean;
  busy: boolean;
  problem: string | null;
  revision: number;
}

interface ProviderView {
  shared: boolean;
  baseUrl: string;
  model: string;
  hasKey: boolean;
}

function node<K extends keyof HTMLElementTagNameMap>(
  tag: K, text = '', className = '',
): HTMLElementTagNameMap[K] {
  const element = document.createElement(tag);
  if (text) element.textContent = text;
  if (className) element.className = className;
  return element;
}

function button(text: string, activate: () => void): HTMLButtonElement {
  const element = node('button', text);
  element.type = 'button';
  element.addEventListener('click', activate);
  return element;
}

function label(title: string, target: HTMLElement): HTMLLabelElement {
  const field = node('label', title);
  field.append(target);
  return field;
}

function option(label: string, value: string): HTMLOptionElement {
  const item = node('option', label);
  item.value = value;
  return item;
}

function expression(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function mountOfficeWindow(container: HTMLElement): void {
  const root = node('div', '', 'xoffice');
  const top = node('header', '', 'xoffice-header');
  const status = node('span', '未连接');
  status.setAttribute('role', 'status');
  const reviewLink = button('查看待确认项', () => {
    review.scrollIntoView({ block: 'nearest' }); review.querySelector<HTMLElement>('button, input, textarea')?.focus();
  });
  reviewLink.hidden = true;
  top.append(node('h1', '小黑办公'), status, reviewLink);

  const side = node('aside', '', 'xoffice-sidebar');
  const workspacePath = node('div', '未选择目录', 'xoffice-path');
  const choose = button('选择工作目录', () => {
    void run(async () => {
      const path = await invoke<string | null>('office_pick_folder');
      if (path) await connect(path);
    });
  });
  const reconnect = button('重新连接', () => {
    if (state.path) void run(() => connect(state.path!));
  });
  const workButtons = node('div', '', 'xoffice-actions');
  workButtons.append(choose, reconnect);
  const create = button('新会话', () => {
    void run(async () => render(await invoke<OfficeView>('office_create_session')));
  });
  const sessionHeading = node('header', '', 'xoffice-session-heading');
  sessionHeading.append(node('h2', '会话'), create);
  const sessions = node('nav');
  sessions.setAttribute('aria-label', '办公会话');
  const trust = node('select');
  trust.append(option('计划', 'plan'), option('询问', 'ask'), option('完全信任', 'full'));
  trust.value = 'ask';
  trust.addEventListener('change', () => {
    void run(async () => render(await invoke<OfficeView>('office_set_trust', { trust: trust.value })));
  });

  const ambient = node('input');
  ambient.type = 'checkbox';
  ambient.addEventListener('change', () => {
    const allowed = ambient.checked;
    void run(async () => render(await invoke<OfficeView>('office_set_ambient', { allowed })));
  });
  const ambientLabel = label('允许小黑将我在聊天中交代的任务交到此目录', ambient);
  ambientLabel.className = 'xoffice-ambient';

  const modelSettings = node('details', '', 'xoffice-model');
  const modelForm = node('form');
  const source = node('select');
  source.append(option('使用聊天模型', 'shared'), option('单独配置', 'separate'));
  const endpoint = node('input');
  endpoint.type = 'url';
  endpoint.placeholder = 'https://api.deepseek.com/v1';
  const model = node('input');
  model.placeholder = 'deepseek-flash';
  const key = node('input');
  key.type = 'password';
  key.autocomplete = 'off';
  const separate = node('div');
  separate.append(label('API 地址', endpoint), label('模型 ID', model), label('API Key', key));
  const keyStatus = node('p', '', 'xoffice-muted');
  const save = node('button', '保存模型');
  save.type = 'submit';
  source.addEventListener('change', () => { separate.hidden = source.value === 'shared'; });
  const sharedSettings = button('打开小黑设置', () => { void run(async () => {await invoke('cmd_open_preferences');}); });
  modelForm.append(label('配置来源', source), separate, keyStatus, sharedSettings, save);
  modelSettings.append(node('summary', '办公模型'), modelForm);
  modelForm.addEventListener('submit', (event) => {
    event.preventDefault();
    void run(async () => {
      const profile = await invoke<ProviderView>('office_save_provider', {
        shared: source.value === 'shared', baseUrl: endpoint.value, model: model.value.trim(),
        key: key.value || null,
      });
      key.value = '';
      renderProvider(profile);
      const latest = await invoke<OfficeView>('office_status');
      render(latest);
      if (profile.hasKey && latest.path && !latest.connected) await connect(latest.path);
    });
  });
  side.append(node('h2', '工作目录'), workspacePath, workButtons, sessionHeading, sessions,
    label('信任档位', trust), ambientLabel, modelSettings);

  const main = node('main', '', 'xoffice-main');
  const history = node('div', '', 'xoffice-history');
  history.setAttribute('aria-label', '消息和工具输出');
  const review = node('section', '', 'xoffice-review');
  review.setAttribute('aria-label', '等待确认');
  const errorBanner = node('div', '', 'xoffice-error');
  errorBanner.setAttribute('role', 'alert');
  errorBanner.hidden = true;
  const composer = node('form', '', 'xoffice-composer');
  const prompt = node('textarea');
  prompt.placeholder = '把任务交给 Crush';
  prompt.setAttribute('aria-label', '办公任务');
  prompt.rows = 3;
  prompt.maxLength = 80_000;
  const send = node('button', '发送');
  send.type = 'submit';
  const stop = button('停止任务', () => {
    void run(async () => { await invoke('office_cancel'); });
  });
  const actions = node('div', '', 'xoffice-actions');
  actions.append(node('span', 'Ctrl+Enter 发送', 'xoffice-keyhint'), stop, send);
  composer.append(prompt, actions);
  main.append(history, review, errorBanner, composer);
  root.append(top, side, main);
  container.replaceChildren(root);

  let state: OfficeView = {
    path: null, connected: false, sessions: [], session: null, messages: [],
    permissions: [], questions: [], trust: 'ask', ambientAllowed: false, busy: false, problem: null, revision: 0,
  };
  let pending = false;
  let lastReview = '';
  let renderedMessages: { id: string; signature: string; article: HTMLElement }[] = [];
  let renderedSession: string | null = null;
  let sessionSignature = '';
  let problem: string | null = null;
  let unlisten: UnlistenFn | undefined;
  let closed = false;

  async function run(operation: () => Promise<void>): Promise<void> {
    if (pending) return;
    pending = true;
    problem = null;
    renderControls();
    try {
      await operation();
    } catch (error) {
      problem = expression(error);
    } finally {
      pending = false;
      renderControls();
    }
  }

  async function connect(path: string): Promise<void> {
    renderControls();
    const latest = await invoke<OfficeView>('office_connect', { path });
    render(latest);
  }

  function renderProvider(profile: ProviderView): void {
    source.value = profile.shared ? 'shared' : 'separate';
    endpoint.value = profile.baseUrl;
    model.value = profile.model;
    separate.hidden = profile.shared;
    keyStatus.textContent = profile.hasKey ? 'API Key 已配置' : '尚未配置 API Key';
    if (!profile.hasKey) modelSettings.open = true;
  }

  function renderControls(): void {
    const blocked = pending || state.busy || !!(state.permissions.length || state.questions.length);
    choose.disabled = blocked;
    reconnect.hidden = state.connected || !state.path;
    reconnect.disabled = pending;
    create.disabled = blocked || !state.connected;
    trust.disabled = blocked || !state.connected;
    trust.value = state.trust;
    ambient.disabled = pending || !state.connected;
    ambient.checked = state.ambientAllowed;
    prompt.disabled = !state.connected || !state.session;
    send.disabled = blocked || prompt.disabled || !prompt.value.trim();
    stop.disabled = pending || !state.busy || !state.connected;
    save.disabled = blocked;
    sessions.querySelectorAll('button').forEach((item) => { item.disabled = blocked; });
    workspacePath.textContent = state.path || '未选择目录';
    workspacePath.title = state.path || '';
    status.textContent = state.permissions.length || state.questions.length ? '等待确认'
      : state.busy ? '任务进行中' : pending ? '正在处理'
      : state.connected ? 'Crush 已连接' : '未连接';
    reviewLink.hidden = !state.permissions.length && !state.questions.length;
    reviewLink.textContent = '待处理 ' + (state.permissions.length + state.questions.length);
    errorBanner.textContent = problem ?? state.problem ?? '';
    errorBanner.hidden = !errorBanner.textContent;
  }

  function renderMessages(): void {
    const stickToEnd = history.scrollHeight - history.clientHeight - history.scrollTop <= 60
      || renderedSession !== state.session;
    renderedSession = state.session;
    const previous = new Map(renderedMessages.map((entry) => [entry.id, entry]));
    const entries = state.messages.map((message) => {
      const signature = JSON.stringify(message);
      const old = previous.get(message.id);
      if (old?.signature === signature) return old;
      const article = node('article', '', 'xoffice-message');
      article.dataset.role = message.role;
      const title = message.role === 'user' ? '你' : message.role === 'assistant' ? 'Crush' : '工具结果';
      article.append(node('span', title, 'xoffice-muted'));
      if (message.text) article.append(node('p', message.text));
      if (message.tools.length) article.append(node('span', message.tools.join(' · '), 'xoffice-tools'));
      return { id: message.id, signature, article };
    });
    const unchanged = entries.length > 0 && entries.length === renderedMessages.length
      && entries.every((entry, index) => entry === renderedMessages[index]);
    if (!unchanged) {
      const empty = state.session ? '输入任务，直接交给 Crush。' : state.connected
        ? '选择或新建会话。' : '选择一个工作目录，开始办公。';
      history.replaceChildren(...(entries.length ? entries.map((entry) => entry.article) : [
        node('p', empty, 'xoffice-empty'),
      ]));
    }
    renderedMessages = entries;
    if (stickToEnd) history.scrollTop = history.scrollHeight;
  }

  function approvalCard(request: Permission): HTMLElement {
    const card = node('article', '', 'xoffice-review-card');
    card.append(node('strong', request.description || request.tool_name || '工具请求'));
    const info = [request.tool_name, request.action, request.path, request.danger].filter(Boolean).join('\n');
    if (info) card.append(node('pre', info));
    if (request.params != null) {
      const details = node('details');
      details.append(node('summary', '查看调用参数'), node('pre', JSON.stringify(request.params, null, 2)));
      card.append(details);
    }
    const choices = node('div', '', 'xoffice-actions');
    const reply = (action: ApprovalAction) => {
      void run(async () => { await invoke('office_approve', { id: request.id, action }); });
    };
    choices.append(button('允许', () => reply('allow')),
      button('本会话允许', () => reply('allow_session')), button('拒绝', () => reply('deny')));
    card.append(choices);
    return card;
  }

  function questionField(item: QuestionItem, group: string): {
    element: HTMLFieldSetElement; getAnswer: () => Answer;
  } {
    const element = node('fieldset');
    element.append(node('legend', item.question));
    if (item.description) element.append(node('p', item.description, 'xoffice-muted'));
    if (item.type === 'yes_no' || item.type === 'multi_choice' || item.type === 'single_choice') {
      const yesNo = item.type === 'yes_no';
      const choices = yesNo ? [{ id: 'yes', label: '是' }, { id: 'no', label: '否' }] : (item.choices ?? []);
      const inputs = choices.map((choice) => {
        const input = node('input');
        input.type = item.type === 'multi_choice' ? 'checkbox' : 'radio';
        input.name = group;
        input.value = choice.id;
        input.required = input.type === 'radio';
        const select = node('label');
        select.append(input, node('span', choice.label));
        element.append(select);
        return input;
      });
      return {
        element,
        getAnswer: () => {
          const selected = inputs.filter((input) => input.checked).map((input) => input.value);
          return yesNo ? { request_id: item.id, yes: selected[0] === 'yes' }
            : { request_id: item.id, selected_ids: selected };
        },
      };
    }
    const text = node('textarea');
    text.setAttribute('aria-label', item.question);
    text.rows = 2;
    text.required = true;
    element.append(text);
    return { element, getAnswer: () => ({ request_id: item.id, fill_in_text: text.value }) };
  }

  function questionCard(question: Question): HTMLElement {
    const card = node('form', '', 'xoffice-review-card');
    card.append(node('strong', question.confirm_title || 'Crush 需要你补充信息'));
    if (question.confirm_description) card.append(node('p', question.confirm_description, 'xoffice-muted'));
    const fields = question.questions.map((item, index) => questionField(item, question.id + '-' + index));
    card.append(...fields.map((field) => field.element));
    const submit = node('button', '提交回答');
    submit.type = 'submit';
    card.addEventListener('submit', (event) => {
      event.preventDefault();
      void run(async () => {
        await invoke('office_answer', { id: question.id, responses: fields.map((field) => field.getAnswer()) });
      });
    });
    card.append(submit, button('取消问题', () => {
      void run(async () => { await invoke('office_answer', { id: question.id, responses: null }); });
    }));
    return card;
  }

  function render(next: OfficeView): void {
    if (closed) return;
    if (state.path === next.path && state.connected === next.connected && next.revision < state.revision) return;
    if (state.path !== next.path || state.session !== next.session) {
      storeOfficeDraft();
      prompt.value = next.path && next.session ? readLocal(draftKey(next)) || '' : '';
    }
    state = next;
    const signature = JSON.stringify([state.session, state.sessions.map((session) => [session.id, session.title])]);
    if (sessionSignature !== signature) {
      const entries = state.sessions.map((session) => {
        const item = button(session.title || '未命名会话', () => {
          void run(async () => render(await invoke<OfficeView>('office_view_session', { id: session.id })));
        });
        if (session.id === state.session) item.setAttribute('aria-current', 'true');
        return item;
      });
      sessions.replaceChildren(...entries);
      sessionSignature = signature;
    }
    const reviewSignature = JSON.stringify([state.permissions, state.questions]);
    if (lastReview !== reviewSignature) {
      review.replaceChildren(...state.permissions.map(approvalCard), ...state.questions.map(questionCard));
      review.hidden = !review.children.length;
      lastReview = reviewSignature;
    }
    renderControls();
    renderMessages();
  }

  composer.addEventListener('submit', (event) => {
    event.preventDefault();
    const text = prompt.value;
    if (!text.trim()) return;
    void run(async () => {
      await invoke('office_send', { text });
      if (prompt.value === text) {prompt.value = ''; storeOfficeDraft();}
    });
  });

  function draftKey(view: OfficeView) {
    return 'xiaohei.office.draft.' + JSON.stringify([view.path, view.session]);
  }
  function storeOfficeDraft() {
    if (!state.path || !state.session) return;
    writeLocal(draftKey(state),prompt.value || null);
  }
  prompt.addEventListener('input', () => {storeOfficeDraft(); renderControls();});
  prompt.addEventListener('keydown', (event) => {
    if (event.key === 'Enter' && (event.ctrlKey || event.metaKey) && !event.isComposing && !send.disabled) {
      event.preventDefault();
      composer.requestSubmit();
    }
  });

  function refresh(): void {
    if (pending) return;
    void invoke<OfficeView>('office_status').then((latest) => {
      if (!closed && !pending) render(latest);
    }).catch(() => undefined);
  }
  window.addEventListener('focus', refresh);
  window.addEventListener('pagehide', () => {
    closed = true;
    window.removeEventListener('focus', refresh);
    unlisten?.();
  }, { once: true });

  render(state);
  void run(async () => {
    const stopListening = await listen<OfficeView>('office-update', ({ payload }) => {
      if (!closed) render(payload);
    });
    if (closed) {
      stopListening();
      return;
    }
    unlisten = stopListening;
    const [profile, latest] = await Promise.all([
      invoke<ProviderView>('office_get_provider'), invoke<OfficeView>('office_status'),
    ]);
    renderProvider(profile);
    render(latest);
    if (profile.hasKey && latest.path && !latest.connected) await connect(latest.path);
  });
}
