import { invoke } from '@tauri-apps/api/core';
import { emit, listen, type UnlistenFn } from '@tauri-apps/api/event';
import { readCompanionPreferences, type CompanionSignal } from '../scene/companion';
import type { DesktopRect } from '../bridge/desktopBridge';
import { mountPanels, PANELS, type CloudStatus, type SavedMemory } from './ChatPanels';
import { readLocal, writeLocal } from './localPreferences';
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
  new_memories?: SavedMemory[];
  has_intent?: boolean;
}
interface Attachment extends Partial<DesktopRect> {
  image: string;
}
type Pending =
  | ({ kind: 'attachment' } & Attachment)
  | { kind: 'clipboard'; text: string }
  | { kind: 'settings' | 'onboarding' };
interface Options {
  getScene?(): unknown | Promise<unknown>;
  selectRegion?(): void | Promise<void>;
}
interface Stream {
  turn_id: string;
  kind: 'speech' | 'reasoning';
  text: string;
}
interface Turn {
  id: string;
  user: string;
  text: HTMLElement;
  reasoning: HTMLElement;
  thinking: HTMLDetailsElement;
}

const MARKUP = `<section class="xchat">
  <header class="xchat-header"><div><h1>和小黑聊天</h1></div><nav aria-label="聊天工具">
  <button type="button" data-ui="history">历史</button><button type="button" data-ui="watch">陪看</button><button type="button" data-ui="settings">设置</button></nav></header>
  <main class="xchat-main"><div data-ui="messages" class="xchat-messages" role="log" aria-label="聊天记录" aria-live="polite"></div>
  <form data-ui="compose" class="xchat-compose">
    <div data-ui="notice" class="xchat-notice" hidden><span></span><button type="button" data-ui="undo">撤销记忆</button></div>
    <div data-ui="attachment" class="xchat-attachment" hidden><img data-ui="image" alt="待发送的桌面截图"><span data-ui="vision"></span><button type="button" data-ui="remove-image">移除截图</button></div>
    <textarea data-ui="text" rows="2" maxlength="12000" aria-label="给小黑的消息" placeholder="想和小黑说什么？"></textarea>
    <div class="xchat-actions"><button type="button" data-ui="deep" aria-pressed="false">深思</button>
      <details class="xchat-tools"><summary>添加内容</summary><div>
        <button type="button" data-ui="paste">剪贴板</button><button type="button" data-ui="capture-active">截取活动窗口</button>
        <button type="button" data-ui="select">框选截图</button></div></details>
      <button type="button" data-ui="retry" hidden>重试</button><button type="button" data-ui="stop" hidden>停止</button>
      <button class="xchat-send primary" type="submit" disabled>发送</button></div>
    <p data-ui="status" role="status"></p>
  </form></main>${PANELS}</section>`;

const DRAFT_PREFIX = 'xiaohei.chat.draft.';
const IMAGE_TTL = 10 * 60_000;
function localDraft(id: number | null) {
  return DRAFT_PREFIX + (id ?? 'new');
}
function putDraft(id: number | null, text: string) {
  writeLocal(localDraft(id), text || null);
}

function filteredScene(raw: unknown, shareTitles: boolean): unknown {
  if (shareTitles || !raw || typeof raw !== 'object') return raw;
  const scene = raw as Record<string, unknown>;
  if (!Array.isArray(scene.targets)) return undefined;
  return {
    ...scene,
    targets: scene.targets.map(({ id, kind, left, right, y }) => ({ id, kind, left, right, y })),
  };
}
function contextForSharing(raw: Record<string, unknown> | null | undefined, allowed: CompanionSignal[]) {
  if (!raw) return {};
  const fields = {
    focus: ['app_name', 'window_title'],
    music: ['track', 'music_playing', 'music_position_seconds'],
    power: ['battery_percent', 'charging'],
    idle: ['idle_seconds'],
  };
  return Object.fromEntries(
    allowed
      .flatMap((signal) => fields[signal] || [])
      .filter((key) => raw[key] != null)
      .map((key) => [key, raw[key]]),
  );
}

export function mountChatWindow(container: HTMLElement, options: Options = {}): () => void {
  container.innerHTML = MARKUP;
  const pick = <T extends HTMLElement>(name: string) =>
    container.querySelector<T>(`[data-ui="${name}"]`)!;
  const input = pick<HTMLTextAreaElement>('text'),
    feed = pick('messages'),
    form = pick<HTMLFormElement>('compose');
  const send = form.querySelector<HTMLButtonElement>('button[type="submit"]')!,
    nav = pick('conversations');
  const status = pick('status'),
    retry = pick<HTMLButtonElement>('retry'),
    deep = pick<HTMLButtonElement>('deep');
  const stop = pick<HTMLButtonElement>('stop');
  const release: UnlistenFn[] = [];
  const lifetime = new AbortController();
  let id: number | null = null,
    historyVersion = 0,
    loading = true,
    ready = false;
  let cloud: CloudStatus = { chat_configured: false, model: 'deepseek-flash' };
  let messages: ChatMessage[] = [],
    conversations: Conversation[] = [];
  let active: Turn | undefined,
    remembered: SavedMemory[] = [];
  let attachment: Attachment | undefined,
    attachedAt = 0,
    expiry: number | undefined;
  let imageGeneration = 0;
  let queuedPaste = '';
  const images = new Map<number | null, { value: Attachment; at: number; timer: number }>();
  const panels = mountPanels(container, (profile) => {
    cloud = profile;
    renderVision();
    controls();
    if (!active && !messages.length) renderHistory();
  });
  const say = (value: unknown = '') => {
    if (!lifetime.signal.aborted)
      status.textContent = value instanceof Error ? value.message : String(value);
  };
  function controls() {
    send.disabled = !cloud.chat_configured || !ready || loading || !!active;
    input.readOnly = !!active || loading;
    stop.hidden = !active;
    send.hidden = !!active;
    deep.disabled = !!active;
  }
  function renderVision() {
    pick('vision').textContent =
      attachment && cloud.model !== 'deepseek-flash' ? '本次截图将使用 DeepSeek Flash' : '';
  }
  function row(role: 'user' | 'assistant', text: string) {
    const item = document.createElement('article');
    item.dataset.role = role;
    item.className = 'xchat-message';
    const label = document.createElement('small');
    label.textContent = role === 'assistant' ? '小黑' : '你';
    const p = document.createElement('p');
    p.textContent = text;
    item.append(label, p);
    feed.append(item);
    return { item, p };
  }
  function renderHistory() {
    feed.replaceChildren();
    if (!messages.length) {
      const empty = document.createElement('div');
      empty.className = 'xchat-empty';
      const heading = document.createElement('h2');
      heading.textContent = '今天想聊些什么？';
      empty.append(heading);
      if (!cloud.chat_configured && ready) {
        const connect = document.createElement('button');
        connect.type = 'button';
        connect.textContent = '连接 DeepSeek';
        connect.onclick = () => {
          panels.show('settings');
          container.querySelector<HTMLButtonElement>('[data-tab="cloud"]')!.click();
        };
        empty.append(connect);
      }
      feed.append(empty);
    }
    for (const message of messages) row(message.role, message.text || '截图');
    feed.scrollTop = feed.scrollHeight;
    controls();
  }
  function renderConversations() {
    nav.replaceChildren();
    for (const c of conversations) {
      const button = document.createElement('button');
      button.type = 'button';
      button.textContent = c.title || '未命名对话';
      if (c.id === id) button.setAttribute('aria-current', 'true');
      button.onclick = () => {
        panels.close();
        void choose(c.id);
      };
      nav.append(button);
    }
  }
  function cancel(restore = true) {
    if (!active) return;
    const turn = active;
    active = undefined;
    if (restore && !input.value) input.value = turn.user;
    putDraft(id, input.value);
    if (queuedPaste) {
      pasteText(queuedPaste);
      queuedPaste = '';
    }
    void invoke('cmd_chat_cancel', { turnId: turn.id }).catch(say);
    turn.thinking.remove();
    controls();
  }
  function clearImage() {
    imageGeneration++;
    window.clearTimeout(expiry);
    expiry = undefined;
    attachment = undefined;
    attachedAt = 0;
    pick<HTMLImageElement>('image').removeAttribute('src');
    pick('attachment').hidden = true;
    renderVision();
  }
  function setImage(value: Attachment, at = Date.now()) {
    if (
      !/^data:image\/(jpeg|png|webp);base64,/.test(value.image) ||
      value.image.length > 4 * 1024 * 1024
    ) {
      say('截图格式无效或超过 4 MiB，请重新框选。');
      return;
    }
    clearImage();
    const remaining = IMAGE_TTL - (Date.now() - at);
    if (remaining <= 0) return;
    attachment = value;
    attachedAt = at;
    const img = pick<HTMLImageElement>('image');
    img.src = value.image;
    img.alt =
      value.width && value.height ? `待发送截图，${value.width} × ${value.height}` : '待发送的截图';
    pick('attachment').hidden = false;
    renderVision();
    expiry = window.setTimeout(() => {
      clearImage();
      say('截图草稿已过期。');
    }, remaining);
  }
  function saveDraft() {
    putDraft(id, input.value);
    const saved = images.get(id);
    if (saved) {
      clearTimeout(saved.timer);
      images.delete(id);
    }
    if (attachment) {
      const key = id;
      const timer = window.setTimeout(
        () => images.delete(key),
        Math.max(0, attachedAt + IMAGE_TTL - Date.now()),
      );
      images.set(id, { value: attachment, at: attachedAt, timer });
    }
  }
  function restoreDraft() {
    input.value = readLocal(localDraft(id)) || '';
    clearImage();
    const saved = images.get(id);
    if (saved) {
      clearTimeout(saved.timer);
      images.delete(id);
      setImage(saved.value, saved.at);
    }
    retry.hidden = true;
  }
  async function choose(target?: number, initial = false) {
    if (!initial) {
      cancel();
      saveDraft();
    }
    const rev = ++historyVersion;
    loading = true;
    controls();
    try {
      const history = await invoke<ChatHistory>(
        'cmd_chat_history',
        target === undefined ? undefined : { conversationId: target },
      );
      if (rev !== historyVersion || lifetime.signal.aborted) return;
      id = history.conversation_id;
      messages = history.messages;
      restoreDraft();
      clearNotice();
      say('');
      renderConversations();
      renderHistory();
    } catch (e) {
      if (rev === historyVersion) say(e);
    } finally {
      if (rev === historyVersion) {
        loading = false;
        controls();
      }
    }
  }
  async function refreshConversations() {
    const list = await invoke<Conversation[]>('cmd_chat_conversations');
    if (!lifetime.signal.aborted && Array.isArray(list)) {
      conversations = list;
      renderConversations();
    }
  }
  function clearNotice() {
    remembered = [];
    pick('notice').hidden = true;
  }
  function showNotice(memories: SavedMemory[]) {
    clearNotice();
    if (!memories.length) return;
    remembered = memories;
    pick('notice').querySelector('span')!.textContent =
      '已记住 · ' + memories.map((m) => m.text).join('、');
    pick('notice').hidden = false;
    panels.memoryChanged();
  }
  function onStream(chunk: Stream) {
    if (!active || chunk.turn_id !== active.id || !chunk.text) return;
    const follow = feed.scrollHeight - feed.scrollTop - feed.clientHeight < 70;
    if (chunk.kind === 'reasoning') {
      active.thinking.hidden = false;
      active.reasoning.append(document.createTextNode(chunk.text));
    } else if (chunk.kind === 'speech') {
      active.text.append(document.createTextNode(chunk.text));
      say('');
    }
    if (follow) feed.scrollTop = feed.scrollHeight;
  }
  async function submit() {
    const typed = input.value.trim();
    if (send.disabled || (!typed && !attachment)) return;
    if (new TextEncoder().encode(typed).length > 16_000) {
      say('这条消息超过 16 KB，请缩短后再发送。');
      return;
    }
    const user = typed || '看看这张截图。',
      key = crypto.randomUUID(),
      previous = id;
    const captured = attachment,
      captureTime = attachedAt;
    const deepThink = deep.getAttribute('aria-pressed') === 'true';
    const flash = Boolean(captured && cloud.model !== 'deepseek-flash');
    putDraft(id, input.value);
    retry.hidden = true;
    clearNotice();
    renderHistory();
    feed.querySelector('.xchat-empty')?.remove();
    row('user', user);
    const assistant = row('assistant', '');
    const thinking = document.createElement('details');
    thinking.hidden = true;
    const summary = document.createElement('summary');
    summary.textContent = '本轮思考';
    const reasoning = document.createElement('div');
    thinking.className = 'xchat-thinking';
    thinking.append(summary, reasoning);
    assistant.item.insertBefore(thinking, assistant.p);
    active = { id: key, text: assistant.p, user: typed, reasoning, thinking };
    feed.scrollTop = feed.scrollHeight;
    controls();
    say('小黑正在回应…');
    const current = () => active?.id === key && !lifetime.signal.aborted;
    const prefs = readCompanionPreferences();
    const shared = prefs.sharing ?? ['focus', 'music', 'power', 'idle'];
    try {
      const [scene, raw] = await Promise.all([
        Promise.resolve()
          .then(options.getScene)
          .catch(() => undefined),
        invoke<Record<string, unknown>>('cmd_desktop_context').catch(() => undefined),
      ]);
      if (!current()) return;
      const context = contextForSharing(raw, shared);
      const imageRect =
        captured?.x !== undefined &&
        captured.y !== undefined &&
        captured.width &&
        captured.height &&
        Date.now() - captureTime <= 60_000
          ? { x: captured.x, y: captured.y, width: captured.width, height: captured.height }
          : undefined;
      const payload = {
        turn_id: key,
        deep_think: deepThink,
        use_flash_for_image: flash,
        effects: prefs.effects,
        remember: panels.memoryEnabled(),
        text: user,
        ...(id === null ? {} : { conversation_id: id }),
        ...(captured ? { image: captured.image } : {}),
        ...(imageRect ? { image_rect: imageRect } : {}),
        ...(scene ? { scene: filteredScene(scene, shared.includes('focus')) } : {}),
        ...(Object.keys(context).length ? { context } : {}),
      };
      const reply = await invoke<ChatReply>('cmd_chat_send', { request: payload });
      if (!current()) return;
      id = reply.conversation_id;
      messages = [...messages, reply.user, reply.assistant];
      active!.text.textContent = reply.assistant.text;
      say('');
      putDraft(previous, '');
      input.value = '';
      if (captured === attachment) clearImage();
      deep.setAttribute('aria-pressed', 'false');
      showNotice(reply.new_memories || []);
      void refreshConversations().catch(say);
      if (reply.has_intent) {
        try {
          const result = await invoke<string>('cmd_chat_execute_intent', { turnId: key });
          if (current()) say(result);
        } catch (error) {
          if (current()) say(error);
        }
      }
    } catch (error) {
      if (current()) {
        say(error);
        retry.hidden = false;
      }
    } finally {
      if (current()) {
        active = undefined;
        controls();
        if (queuedPaste) {
          pasteText(queuedPaste);
          queuedPaste = '';
        }
        input.focus();
      }
    }
  }
  function pasteText(value: string) {
    if (!value) return;
    if (active) {
      queuedPaste = (queuedPaste + value).slice(0, input.maxLength);
      return;
    }
    const room = Math.max(
      0,
      input.maxLength - input.value.length + input.selectionEnd - input.selectionStart,
    );
    input.setRangeText(value.slice(0, room), input.selectionStart, input.selectionEnd, 'end');
    putDraft(id, input.value);
    input.focus();
  }
  let waitForInit: Promise<unknown>;
  async function takePending() {
    await waitForInit;
    if (lifetime.signal.aborted) return;
    const pending = await invoke<Pending[]>('cmd_take_chat_input');
    if (lifetime.signal.aborted || !Array.isArray(pending)) return;
    for (const item of pending) {
      if (item.kind === 'clipboard') pasteText(item.text);
      else if (item.kind === 'attachment') setImage(item);
      else panels.show(item.kind);
    }
  }
  pick('undo').onclick = async () => {
    const button = pick<HTMLButtonElement>('undo');
    button.disabled = true;
    const ids = remembered;
    try {
      for (const memory of ids) {
        await invoke('cmd_delete_chat_memory', { id: memory.id });
        remembered = remembered.filter((m) => m.id !== memory.id);
      }
      if (!remembered.length) {
        clearNotice();
        say('已撤销保存的记忆。');
        panels.memoryChanged();
      }
    } catch (e) {
      say(e);
    } finally {
      button.disabled = false;
    }
  };
  pick('new').onclick = () => {
    cancel();
    saveDraft();
    loading = false;
    ++historyVersion;
    id = null;
    messages = [];
    restoreDraft();
    clearNotice();
    say('');
    renderHistory();
    renderConversations();
    panels.close();
    input.focus();
  };
  for (const kind of ['history', 'watch', 'settings'] as const)
    pick(kind).onclick = () => panels.show(kind);
  stop.onclick = () => {
    cancel();
    clearImage();
    say('已停止，你可以编辑消息后重试。');
    retry.hidden = false;
  };
  retry.onclick = () => {
    void submit();
  };
  input.oninput = () => {
    putDraft(id, input.value);
    retry.hidden = true;
  };
  input.onkeydown = (event) => {
    if (event.key === 'Enter' && !event.shiftKey && !event.isComposing && event.keyCode !== 229) {
      event.preventDefault();
      void submit();
    }
  };
  form.onsubmit = (event) => {
    event.preventDefault();
    void submit();
  };
  deep.onclick = () =>
    deep.setAttribute('aria-pressed', String(deep.getAttribute('aria-pressed') !== 'true'));
  pick('remove-image').onclick = clearImage;
  pick('paste').onclick = () => {
    void invoke<string>('cmd_read_clipboard').then(pasteText).catch(say);
  };
  pick('capture-active').onclick = () => {
    const gen = imageGeneration;
    void invoke<Attachment>('cmd_capture_desktop', { target: { kind: 'active_window' } })
      .then((image) => {
        if (gen === imageGeneration && !lifetime.signal.aborted) setImage(image);
      })
      .catch(say);
  };
  pick<HTMLButtonElement>('select').disabled = !options.selectRegion;
  pick('select').onclick = () => {
    void Promise.resolve().then(options.selectRegion).catch(say);
  };
  form.querySelector('.xchat-tools')!.addEventListener('click', (event) => {
    if ((event.target as Element).closest('button')) form.querySelector('details')!.open = false;
  });
  function attach<T>(name: string, fn: (value: T) => void) {
    return listen<T>(name, (e) => {
      if (!lifetime.signal.aborted) fn(e.payload);
    }).then((stop) => {
      if (lifetime.signal.aborted) stop();
      else release.push(stop);
    });
  }
  renderHistory();
  waitForInit = Promise.all([
    invoke<CloudStatus>('cmd_cloud_status').then(panels.setCloud),
    choose(undefined, true),
    refreshConversations(),
    attach<Stream>('evt_chat_stream', onStream),
    attach('evt_chat_input_pending', () => {
      void takePending().catch(say);
    }),
    attach<Attachment>('evt_cloud_attachment', setImage),
    attach<{ text: string }>('evt_cloud_clipboard', (v) => pasteText(v.text)),
  ])
    .catch(say)
    .finally(() => {
      if (!lifetime.signal.aborted) {
        ready = true;
        renderHistory();
      }
    });
  void waitForInit
    .then(takePending)
    .then(() => emit('evt_cloud_chat_ready'))
    .catch(say);
  return () => {
    cancel();
    if (!loading) putDraft(id, input.value);
    lifetime.abort();
    panels.dispose();
    clearImage();
    for (const value of images.values()) clearTimeout(value.timer);
    images.clear();
    for (const stop of release) stop();
    container.replaceChildren();
  };
}
