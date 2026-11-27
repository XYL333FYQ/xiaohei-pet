import { invoke } from '@tauri-apps/api/core';
import { emit, listen, type UnlistenFn } from '@tauri-apps/api/event';
import {
  normalizeCompanionPreferences,
  readCompanionPreferences,
  writeCompanionPreferences,
  type CompanionPreferences,
  type CompanionSignal,
} from '../scene/companion';
import type { DesktopRect } from '../bridge/desktopBridge';
import './ChatWindow.css';

interface ChatMessage {
  id: number;
  role: 'user' | 'assistant';
  text: string;
}

interface Conversation {
  id: number;
  title: string;
}

interface ChatHistory {
  conversation_id: number | null;
  messages: ChatMessage[];
}

interface ChatReply {
  conversation_id: number;
  user: ChatMessage;
  assistant: ChatMessage;
  action?: Record<string, unknown>;
}

interface CloudStatus {
  chat_configured: boolean;
  model: string;
}

interface Memory {
  id: number;
  text: string;
}

interface Attachment extends Partial<DesktopRect> {
  image: string;
}

type PendingChatInput = ({ kind: 'attachment' } & Attachment) | { kind: 'clipboard'; text: string };

interface ChatWindowOptions {
  getScene?(): unknown | Promise<unknown>;
  selectRegion?(): void | Promise<void>;
}

const CHAT_MARKUP = `
<section class="xchat">
  <header class="xchat-header">
    <h1>和小黑聊天</h1>
    <button type="button" data-ui="watch" aria-pressed="false">开始陪看</button>
  </header>
  <aside class="xchat-side">
    <button type="button" data-ui="new">新对话</button>
    <nav data-ui="conversations" aria-label="对话历史"></nav>
    <details data-ui="preferences">
      <summary>设置与记忆</summary>
      <form data-ui="cloud">
        <label>DeepSeek API 密钥
          <input data-ui="key" type="password" autocomplete="off" placeholder="未配置">
        </label>
        <label>模型
          <input data-ui="model" value="deepseek-flash" autocomplete="off" maxlength="100">
        </label>
        <button type="submit">保存模型配置</button>
      </form>
      <div data-ui="companion">
        <label>主动陪伴
          <select data-ui="mode"><option value="events">有事才回应</option><option value="occasional">偶尔主动</option><option value="manual">开启陪看后主动</option></select>
        </label>
        <fieldset>
          <legend>响应事件</legend>
          <label><input type="checkbox" value="music"> 音乐</label>
          <label><input type="checkbox" value="focus"> 窗口切换</label>
          <label><input type="checkbox" value="power"> 电源状态</label>
          <label><input type="checkbox" value="idle"> 久未操作</label>
        </fieldset>
        <label>何时查看画面
          <select data-ui="capture"><option value="explicit">框选或陪看时</option><option value="events">事件触发时也可查看</option><option value="continuous">闲时也可低频查看</option></select>
        </label>
        <label>允许小黑操作
          <select data-ui="effects"><option value="performance">只做桌面动作</option><option value="open">可打开或切换应用</option><option value="files">可交给办公 Agent 处理文件</option></select>
        </label>
      </div>
      <section class="xchat-memory">
        <h2>小黑的记忆</h2>
        <div data-ui="memories"></div>
        <form data-ui="memory">
          <textarea data-ui="memory-text" aria-label="记忆内容" maxlength="240" rows="2" placeholder="写一条你想让小黑记住的事"></textarea>
          <div class="xchat-actions">
            <button type="submit">保存记忆</button>
            <button type="button" data-ui="memory-cancel" hidden>取消编辑</button>
          </div>
        </form>
      </section>
    </details>
  </aside>
  <main class="xchat-main">
    <div data-ui="messages" class="xchat-messages" role="log" aria-label="聊天记录" aria-live="polite"></div>
    <form data-ui="compose" class="xchat-compose">
      <div data-ui="attachment" class="xchat-attachment" hidden>
        <img data-ui="image" alt="待发送的桌面截图">
        <button type="button" data-ui="remove-image">移除截图</button>
      </div>
      <textarea data-ui="text" rows="3" maxlength="12000" aria-label="给小黑的消息" placeholder="给小黑发条消息"></textarea>
      <div class="xchat-actions">
        <button type="button" data-ui="paste">剪贴板</button>
        <button type="button" data-ui="capture-active">截取活动窗口</button>
        <button type="button" data-ui="select">框选截图</button>
        <button class="xchat-send" type="submit" disabled>发送</button>
      </div>
      <p data-ui="status" role="status"></p>
    </form>
  </main>
</section>`;

export function mountChatWindow(container: HTMLElement, options: ChatWindowOptions = {}): () => void {
  container.innerHTML = CHAT_MARKUP;
  const control = <T extends HTMLElement>(name: string) =>
    container.querySelector<T>(`[data-ui="${name}"]`)!;
  const lifetime = new AbortController();
  const eventOptions = { signal: lifetime.signal };
  const unlisten: UnlistenFn[] = [];
  let conversationId: number | null = null;
  let messages: ChatMessage[] = [];
  let conversations: Conversation[] = [];
  let ready = false;
  let configured = false;
  let sending = false;
  let loadingHistory = false;
  let attachment: Attachment | undefined;
  let attachedAt = 0;
  let queuedClipboard = '';
  let historyVersion = 0;
  let preferences = readCompanionPreferences();
  let editingMemory: number | undefined;

  const input = control<HTMLTextAreaElement>('text');
  const feed = control('messages');
  const form = control<HTMLFormElement>('compose');
  const send = form.querySelector<HTMLButtonElement>('button[type="submit"]')!;
  const status = control('status');
  const key = control<HTMLInputElement>('key');
  const model = control<HTMLInputElement>('model');
  const nav = control('conversations');
  const memories = control('memories');
  const memoryText = control<HTMLTextAreaElement>('memory-text');

  function setStatus(message = ''): void {
    if (!lifetime.signal.aborted) status.textContent = message;
  }

  function setError(error: unknown): void {
    const message = error instanceof Error ? error.message : typeof error === 'string' ? error : '';
    setStatus(message || '操作没成功，请稍后重试。');
  }

  function renderMessages(): void {
    feed.replaceChildren();
    if (!messages.length) {
      const empty = document.createElement('p');
      empty.className = 'xchat-empty';
      empty.textContent = configured ? '今天想聊些什么？' : '在左侧设置里填写 DeepSeek API 密钥，即可开始聊天。';
      feed.append(empty);
    }
    for (const message of messages) {
      const item = document.createElement('div');
      item.className = 'xchat-message';
      item.dataset.role = message.role;
      const label = document.createElement('span');
      label.textContent = message.role === 'user' ? '你' : '小黑';
      const content = document.createElement('p');
      content.textContent = message.text || '截图';
      item.append(label, content);
      feed.append(item);
    }
    feed.scrollTop = feed.scrollHeight;
    updateComposerState();
  }

  function updateComposerState(): void {
    send.disabled = !ready || !configured || sending || loadingHistory;
    control<HTMLButtonElement>('new').disabled = sending;
    input.readOnly = sending;
  }

  function renderConversations(): void {
    nav.replaceChildren();
    for (const conversation of conversations) {
      const button = document.createElement('button');
      button.type = 'button';
      button.textContent = conversation.title || '未命名对话';
      button.title = button.textContent;
      if (conversation.id === conversationId) button.setAttribute('aria-current', 'true');
      button.disabled = sending;
      button.addEventListener('click', () => void chooseHistory(conversation.id));
      nav.append(button);
    }
  }

  async function chooseHistory(id: number | undefined): Promise<void> {
    const revision = ++historyVersion;
    loadingHistory = true;
    updateComposerState();
    const history = await invoke<ChatHistory>('cmd_chat_history', id === undefined ? undefined : { conversationId: id })
      .catch(error => {
        if (revision === historyVersion && !lifetime.signal.aborted) setError(error);
        return undefined;
      });
    if (revision !== historyVersion || lifetime.signal.aborted) return;
    loadingHistory = false;
    updateComposerState();
    if (!history) return;
    conversationId = history.conversation_id;
    messages = history.messages;
    renderMessages();
    renderConversations();
  }

  async function refreshConversations(): Promise<void> {
    conversations = await invoke<Conversation[]>('cmd_chat_conversations');
    if (!lifetime.signal.aborted) renderConversations();
  }

  function updateCloud(status: CloudStatus): void {
    configured = status.chat_configured;
    model.value = status.model || 'deepseek-flash';
    key.placeholder = configured ? '已配置，留空保留现有密钥' : '未配置';
    renderMessages();
  }

  function updateAttachment(value?: Attachment): void {
    if (value && (!/^data:image\/(jpeg|png|webp);base64,/.test(value.image) || value.image.length > 4 * 1024 * 1024)) {
      setStatus('截图格式无效或超过 4 MiB，请重新框选。');
      return;
    }
    attachment = value;
    attachedAt = value ? Date.now() : 0;
    const preview = control<HTMLImageElement>('image');
    preview.alt = value?.width && value.height ? `待发送截图，${value.width} × ${value.height}` : '待发送的桌面截图';
    if (value) preview.src = value.image;
    else preview.removeAttribute('src');
    control('attachment').hidden = !value;
  }

  function insertClipboard(text: string): void {
    if (!text) return;
    if (sending) {
      queuedClipboard = text;
      return;
    }
    const start = input.selectionStart;
    const end = input.selectionEnd;
    const remaining = Math.max(0, input.maxLength - input.value.length + end - start);
    input.setRangeText(text.slice(0, remaining), start, end, 'end');
    input.focus();
  }

  async function takeChatInput(): Promise<void> {
    const pending = await invoke<PendingChatInput[]>('cmd_take_chat_input');
    if (lifetime.signal.aborted) return;
    for (const item of pending) {
      if (item.kind === 'clipboard') insertClipboard(item.text);
      else if (item.kind === 'attachment') updateAttachment(item);
    }
  }

  async function submit(): Promise<void> {
    const text = input.value.trim();
    if (!ready || !configured || sending || loadingHistory || (!text && !attachment)) return;
    if (new TextEncoder().encode(text).length > 16_000) {
      setStatus('这条消息超过 16 KB，请缩短后再发送。');
      return;
    }
    sending = true;
    historyVersion++;
    renderMessages();
    renderConversations();
    setStatus('小黑正在想……');
    const image = attachment?.image;
    const rect = attachment;
    const imageRect = rect?.x !== undefined && rect.y !== undefined && rect.width && rect.height &&
      Date.now() - attachedAt <= 60_000 ? { x: rect.x, y: rect.y, width: rect.width, height: rect.height } : undefined;
    try {
      const scene = await Promise.resolve().then(options.getScene).catch(() => undefined);
      const reply = await invoke<ChatReply>('cmd_chat_send', {
        request: {
          text: text || '看看这张截图。',
          ...(conversationId === null ? {} : { conversation_id: conversationId }),
          ...(image ? { image } : {}),
          ...(imageRect ? { image_rect: imageRect } : {}),
          ...(scene ? { scene } : {}),
        },
      });
      if (lifetime.signal.aborted) return;
      conversationId = reply.conversation_id;
      messages = [...messages, reply.user, reply.assistant];
      input.value = '';
      if (image === attachment?.image) updateAttachment();
      setStatus();
      const speech = reply.action?.speech ?? (reply.assistant.text.length <= 90 ? reply.assistant.text : undefined);
      if (speech || reply.action) {
        void emit('evt_cloud_pet_reply', { ...reply.action, speech }).catch(() => {});
      }
      void refreshConversations().catch(setError);
      if (control<HTMLDetailsElement>('preferences').open) void refreshMemories().catch(setError);
    } catch (error) {
      if (!lifetime.signal.aborted) setError(error);
    } finally {
      sending = false;
      if (!lifetime.signal.aborted) {
        renderMessages();
        renderConversations();
        if (queuedClipboard) {
          insertClipboard(queuedClipboard);
          queuedClipboard = '';
        }
        input.focus();
      }
    }
  }

  function renderPreferences(): void {
    const watch = control<HTMLButtonElement>('watch');
    watch.setAttribute('aria-pressed', String(preferences.watching));
    watch.textContent = preferences.watching ? '结束陪看' : '开始陪看';
    control<HTMLSelectElement>('mode').value = preferences.mode;
    control<HTMLSelectElement>('capture').value = preferences.capture;
    control<HTMLSelectElement>('effects').value = preferences.effects;
    control('companion').querySelectorAll<HTMLInputElement>('input[type="checkbox"]').forEach(box => {
      box.checked = preferences.signals.includes(box.value as CompanionSignal);
    });
  }

  function updatePreferences(partial: Partial<CompanionPreferences>): void {
    preferences = normalizeCompanionPreferences({ ...preferences, ...partial });
    renderPreferences();
    void writeCompanionPreferences(preferences).catch(setError);
  }

  function clearMemoryEditor(): void {
    editingMemory = undefined;
    memoryText.value = '';
    control('memory-cancel').hidden = true;
  }

  async function refreshMemories(): Promise<void> {
    const items = await invoke<Memory[]>('cmd_chat_memories');
    if (lifetime.signal.aborted) return;
    memories.replaceChildren();
    for (const memory of items) {
      const item = document.createElement('div');
      item.className = 'xchat-memory-row';
      const text = document.createElement('p');
      text.textContent = memory.text;
      const edit = document.createElement('button');
      edit.type = 'button';
      edit.textContent = '编辑';
      edit.onclick = () => {
        editingMemory = memory.id;
        memoryText.value = memory.text;
        control('memory-cancel').hidden = false;
        memoryText.focus();
      };
      const remove = document.createElement('button');
      remove.type = 'button';
      remove.textContent = '删除';
      remove.onclick = async () => {
        remove.disabled = true;
        try {
          await invoke('cmd_delete_chat_memory', { id: memory.id });
          if (editingMemory === memory.id) clearMemoryEditor();
          await refreshMemories();
        } catch (error) {
          setError(error);
          remove.disabled = false;
        }
      };
      item.append(text, edit, remove);
      memories.append(item);
    }
  }

  form.addEventListener('submit', event => {
    event.preventDefault();
    void submit();
  }, eventOptions);
  input.addEventListener('keydown', event => {
    if (event.key === 'Enter' && !event.shiftKey && !event.isComposing) {
      event.preventDefault();
      void submit();
    }
  }, eventOptions);
  control('new').addEventListener('click', () => {
    if (sending) return;
    historyVersion++;
    loadingHistory = false;
    conversationId = null;
    messages = [];
    input.value = '';
    updateAttachment();
    setStatus();
    renderMessages();
    renderConversations();
    input.focus();
  }, eventOptions);
  control('paste').addEventListener('click', () => {
    void invoke<string>('cmd_read_clipboard').then(insertClipboard).catch(setError);
  }, eventOptions);
  control('capture-active').addEventListener('click', () => {
    void invoke<Attachment>('cmd_capture_desktop', { target: { kind: 'active_window' } })
      .then(updateAttachment).catch(setError);
  }, eventOptions);
  control<HTMLButtonElement>('select').disabled = !options.selectRegion;
  control('select').addEventListener('click', () => {
    void Promise.resolve().then(options.selectRegion).catch(setError);
  }, eventOptions);
  control('remove-image').addEventListener('click', () => updateAttachment(), eventOptions);
  control('watch').addEventListener('click', () => updatePreferences({ watching: !preferences.watching }), eventOptions);
  control('companion').addEventListener('change', () => {
    updatePreferences({
      mode: control<HTMLSelectElement>('mode').value as CompanionPreferences['mode'],
      capture: control<HTMLSelectElement>('capture').value as CompanionPreferences['capture'],
      effects: control<HTMLSelectElement>('effects').value as CompanionPreferences['effects'],
      signals: [...control('companion').querySelectorAll<HTMLInputElement>('input[type="checkbox"]:checked')]
        .map(box => box.value as CompanionSignal),
    });
  }, eventOptions);
  control('cloud').addEventListener('submit', event => {
    event.preventDefault();
    const settings = { model: model.value.trim() || 'deepseek-flash', chat_key: key.value.trim() || undefined };
    key.value = '';
    void invoke<CloudStatus>('cmd_cloud_configure', { settings }).then(value => {
      updateCloud(value);
      setStatus('模型配置已保存。');
    }).catch(setError);
  }, eventOptions);
  control('preferences').addEventListener('toggle', () => {
    if (control<HTMLDetailsElement>('preferences').open) void refreshMemories().catch(setError);
  }, eventOptions);
  control('memory').addEventListener('submit', event => {
    event.preventDefault();
    const text = memoryText.value.trim();
    if (!text) return;
    void invoke('cmd_save_chat_memory', { memory: { id: editingMemory, text } }).then(() => {
      clearMemoryEditor();
      return refreshMemories();
    }).catch(setError);
  }, eventOptions);
  control('memory-cancel').addEventListener('click', clearMemoryEditor, eventOptions);

  function attach<T>(name: string, listener: (value: T) => void): Promise<void> {
    return listen<T>(name, ({ payload }) => listener(payload)).then(dispose => {
      if (lifetime.signal.aborted) dispose();
      else unlisten.push(dispose);
    });
  }
  void Promise.all([
    attach<void>('evt_chat_input_pending', () => void takeChatInput().catch(setError)),
    attach<Attachment>('evt_cloud_attachment', updateAttachment),
    attach<{ text: string }>('evt_cloud_clipboard', ({ text }) => insertClipboard(text)),
    attach<CompanionPreferences>('evt_companion_preferences', value => {
      preferences = normalizeCompanionPreferences(value);
      renderPreferences();
    }),
  ]).then(() => takeChatInput()).then(() => emit('evt_cloud_chat_ready')).catch(setError);

  renderMessages();
  renderPreferences();
  void invoke<{ clipboard: string | null; capture: string | null }>('cmd_shortcut_status').then(shortcuts => {
    if (!shortcuts || lifetime.signal.aborted) return;
    control('paste').title = shortcuts.clipboard ?? '剪贴板快捷键已被占用';
    control('select').title = shortcuts.capture ?? '截图快捷键已被占用';
  }).catch(() => {});
  void Promise.all([
    invoke<CloudStatus>('cmd_cloud_status').then(updateCloud),
    chooseHistory(undefined),
    refreshConversations(),
  ]).catch(setError).finally(() => {
    ready = true;
    if (!lifetime.signal.aborted) renderMessages();
  });

  return () => {
    lifetime.abort();
    for (const dispose of unlisten.splice(0)) dispose();
    container.replaceChildren();
  };
}
