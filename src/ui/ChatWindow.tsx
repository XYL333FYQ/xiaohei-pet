import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { invoke } from '@tauri-apps/api/core';
import { emit, listen, type UnlistenFn } from '@tauri-apps/api/event';
import {
  AlertCircle,
  BellRing,
  ArrowUp,
  Brain,
  Briefcase,
  Camera,
  Check,
  ChevronDown,
  ChevronRight,
  ClipboardPaste,
  Copy,
  Crop,
  History,
  Image,
  ImagePlus,
  Pencil,
  RotateCw,
  Settings,
  Sparkles,
  Square,
  Undo2,
  X,
} from 'lucide-react';
import type { DesktopRect } from '../bridge/desktopBridge';
import { readCompanionPreferences, type CompanionSignal } from '../scene/companion';
import {
  HistoryDrawer,
  OnboardingSheet,
  ReminderSheet,
  REMEMBER_PREFS_KEY,
  SettingsSheet,
  WatchSheet,
} from './ChatPanels';
import {
  DEFAULT_DEEPSEEK_BASE_URL,
  type Attachment,
  type ChatHistory,
  type ChatMessage,
  type ChatReply,
  type CloudStatus,
  type Conversation,
  type OfficeSuggestion,
  type PanelKind,
  type PendingChatInput,
  type PresenceState,
  type SavedMemory,
  type SettingsTab,
  type StreamChunk,
} from './chatTypes';
import { StatusDot } from './components/ApplePrimitives';
import { copyTextSafe, MarkdownView } from './components/MarkdownView';
import { readLocal, writeLocal } from './localPreferences';
import './styles/apple-ui.css';

interface ChatWindowOptions {
  getScene?(): unknown | Promise<unknown>;
  selectRegion?(): void | Promise<void>;
}

interface ActiveTurnState {
  id: string;
  userText: string;
  rawInput: string;
  speechText: string;
  reasoningText: string;
  /** 本轮发送时携带的截图，用于“停止”后恢复，避免丢失 */
  attachment?: Attachment;
  attachedAt?: number;
}

/** 用户点“停止”后保留在界面上的半截回复（仅本地展示，未写入历史） */
interface StoppedTurnState {
  userText: string;
  speechText: string;
  reasoningText: string;
}

export interface ChatErrorDiagnosis {
  title: string;
  hint: string;
  openCloudSettings: boolean;
}

/** 将底层模型或网络报错翻译成通俗易懂的中文诊断建议，并指示是否适合打开模型设置排查。 */
export function diagnoseChatError(raw: string): ChatErrorDiagnosis {
  const msg = raw.trim();
  const lower = msg.toLowerCase();

  // 下面几句是后端（prompt.rs、stream.rs）自己写的，已经说清楚该怎么办，不用再猜是哪一类
  const known: Array<[string, string, string, boolean]> = [
    ['看不了图', '这个模型看不了图', '去掉图片再发一次，或者到「设置 → 模型 → 高级」换一个能看图的模型。', true],
    ['打开的是一个网页', '接口地址不对', '到「设置 → 模型 → 高级」检查接口地址，很多服务要以 /v1 结尾。', true],
    ['所在的地区', '这家模型在你这里用不了', '到「设置 → 模型 → 高级」换一家能用的模型。', true],
    ['安全检查', '这句话被拦下了', '模型那边的安全检查没让它通过，换个说法再发一次。', false],
    ['想得太久', '小黑想得太久了', '关掉「深度思考」再发一次，或者把问题拆小一点。', false],
    ['太忙了', '模型那边现在太忙了', '不是你这边的问题，过一两分钟再点「重新发送」。', false],
    ['出了故障', '模型那边出了故障', '不是你这边的问题，过一会儿再点「重新发送」。', false],
    ['内容太大', '发过去的内容太大了', '换张小一点的图，或者少写几个字再发。', false],
  ];
  const hit = known.find(([key]) => msg.includes(key));
  if (hit) return { title: hit[1], hint: hit[2], openCloudSettings: hit[3] };

  if (
    lower.includes('401') ||
    lower.includes('unauthorized') ||
    lower.includes('invalid_api_key') ||
    lower.includes('invalid api key') ||
    lower.includes('incorrect api key') ||
    lower.includes('api key') ||
    msg.includes('密钥无效') ||
    msg.includes('认证失败') ||
    msg.includes('未配置') ||
    msg.includes('缺少访问权限')
  ) {
    return {
      title: 'API Key 无效或尚未配置',
      hint: '请到「设置 → 模型」检查 API Key 有没有填对，前后不要带空格，也确认它没有过期。',
      openCloudSettings: true,
    };
  }

  if (
    lower.includes('402') ||
    lower.includes('403') ||
    lower.includes('insufficient_quota') ||
    lower.includes('quota') ||
    lower.includes('billing') ||
    lower.includes('balance') ||
    msg.includes('余额') ||
    msg.includes('欠费') ||
    msg.includes('额度')
  ) {
    return {
      title: '账户余额不够，或者这个 API Key 用不了',
      hint: '账户余额可能用完了，或者这个 API Key 用不了当前模型。可以到「设置 → 模型」看看。',
      openCloudSettings: true,
    };
  }

  if (
    lower.includes('404') ||
    lower.includes('model_not_found') ||
    lower.includes('does not exist') ||
    (lower.includes('model') && lower.includes('not found')) ||
    msg.includes('模型不存在') ||
    msg.includes('接口地址')
  ) {
    return {
      title: '模型名称或接口地址不匹配',
      hint: '请到「设置 → 模型 → 高级」检查模型名称和接口地址。用 DeepSeek 的话，点「恢复 DeepSeek 默认」就行。',
      openCloudSettings: true,
    };
  }

  if (
    lower.includes('429') ||
    lower.includes('rate limit') ||
    lower.includes('too many requests') ||
    msg.includes('频率') ||
    msg.includes('限流')
  ) {
    return {
      title: '发得太快了，模型那边暂时不接',
      hint: '请稍等几秒再点「重新发送」，或者到「设置 → 模型 → 高级」换一个模型。',
      openCloudSettings: true,
    };
  }

  if (
    lower.includes('timeout') ||
    lower.includes('timed out') ||
    lower.includes('econnrefused') ||
    lower.includes('enotfound') ||
    lower.includes('network') ||
    lower.includes('fetch') ||
    lower.includes('connection') ||
    lower.includes('failed to connect') ||
    msg.includes('超时') ||
    msg.includes('连接') ||
    msg.includes('网络')
  ) {
    return {
      title: '连不上模型，可能是网络不通',
      hint: '请检查网络或代理是否正常，也可以先点「重新发送」再试一次。',
      openCloudSettings: true,
    };
  }

  return {
    title: '消息发送遇到了问题',
    hint: '可以直接点下方「重新发送」再试一次，或放回输入栏修改后重发。',
    openCloudSettings: false,
  };
}

interface TurnErrorState {
  userText: string;
  rawInput: string;
  message: string;
  attachment?: Attachment;
  attachedAt?: number;
}

const DRAFT_PREFIX = 'xiaohei.chat.draft.';
const IMAGE_TTL = 10 * 60_000;
const MAX_INPUT_CHARS = 12_000;
/** 后端单条消息上限（字节）。一个汉字占 3 字节，所以大约 5300 个汉字。 */
const MAX_MESSAGE_BYTES = 16_000;

/** 把“超过多少字节”换成普通人看得懂的话 */
export function tooLongMessage(text: string): string | null {
  const bytes = new TextEncoder().encode(text).length;
  if (bytes <= MAX_MESSAGE_BYTES) return null;
  // 按这条消息自己的平均字节数估算要删掉多少字
  const chars = Array.from(text).length;
  const over = Math.max(1, Math.ceil(((bytes - MAX_MESSAGE_BYTES) / bytes) * chars));
  return `这条消息太长了，大约要删掉 ${over} 个字才能发送（上限约 5000 个汉字）。`;
}

/** 回答到一半切走时，说一声那条已经停下，不然切回来才发现没有回复 */
const INTERRUPTED_BY_SWITCH = '刚才那条没回完，切换时已停下，原话留在原对话的输入栏。';
/** 同上，但输入栏里已经提前写了下一条，原话没有放回去 */
const INTERRUPTED_BY_SWITCH_KEPT_NEXT = '刚才那条没回完，切换时已停下。';

function localDraftKey(id: number | null): string {
  return DRAFT_PREFIX + (id ?? 'new');
}

function putDraft(id: number | null, text: string): void {
  writeLocal(localDraftKey(id), text || null);
}

/**
 * 发送失败的原话在失败那一刻就记下来，和打字时随手存草稿一样：
 * 关窗、从托盘退出都可能来不及收尾，等到那时再存就晚了。截图不写进硬盘，只记“带过图”。
 */
interface FailedText {
  text: string;
  image: boolean;
}

function failedKey(id: number | null): string {
  return `xiaohei.chat.failed.${id ?? 'new'}`;
}

function putFailedText(id: number | null, value: FailedText | null): void {
  writeLocal(failedKey(id), value && JSON.stringify(value));
}

function readFailedText(id: number | null): FailedText | null {
  try {
    const value = JSON.parse(readLocal(failedKey(id)) ?? 'null') as Partial<FailedText> | null;
    return typeof value?.text === 'string' ? { text: value.text, image: value.image === true } : null;
  } catch {
    return null;
  }
}

/** 没发出去的原话放回输入栏：已经写了别的就放在它前面，两句都留着；本来就有这句则不重复放 */
function withFailedText(draft: string, failed: string): string {
  const text = failed.trim();
  if (!text || draft.includes(text)) return draft;
  return draft.trim() ? `${failed.trimEnd()}\n${draft}` : failed;
}

const FAILED_IMAGE_LOST = '上次没发出去的那条，截图没留住，需要的话请重新截一次。';
const FAILED_IN_NEW_CHAT = '上次有一句话没发出去，打开「历史」点「新对话」就能看到。';

function filteredScene(raw: unknown, shareTitles: boolean): unknown {
  if (shareTitles || !raw || typeof raw !== 'object') return raw;
  const scene = raw as Record<string, unknown>;
  if (!Array.isArray(scene.targets)) return undefined;
  return {
    ...scene,
    targets: scene.targets.map(({ id, kind, left, right, y }: Record<string, unknown>) => ({
      id,
      kind,
      left,
      right,
      y,
    })),
  };
}

function contextForSharing(
  raw: Record<string, unknown> | null | undefined,
  allowed: CompanionSignal[]
): Record<string, unknown> {
  if (!raw) return {};
  const fields: Record<CompanionSignal, string[]> = {
    focus: ['app_name', 'window_title'],
    music: ['track', 'music_playing', 'music_position_seconds'],
    power: ['battery_percent', 'charging'],
    idle: ['idle_seconds'],
  };
  return Object.fromEntries(
    allowed
      .flatMap((signal) => fields[signal] || [])
      .filter((key) => raw[key] != null)
      .map((key) => [key, raw[key]])
  );
}

const ThinkingCard: React.FC<{ text: string; streaming?: boolean }> = ({ text, streaming }) => {
  const [expanded, setExpanded] = useState(false);

  if (!text) return null;

  return (
    <div
      className="xchat-thinking mb-2 overflow-hidden rounded-[12px] border transition-colors"
      style={{ borderColor: 'var(--border-subtle)', background: 'var(--bg-subtle)' }}
    >
      <button
        type="button"
        aria-expanded={expanded}
        onClick={() => setExpanded((v) => !v)}
        className="flex w-full items-center gap-1.5 px-2.5 py-1.5 text-left text-[12px] font-medium"
        style={{ color: 'var(--text-secondary)' }}
      >
        {expanded ? <ChevronDown className="h-3.5 w-3.5" /> : <ChevronRight className="h-3.5 w-3.5" />}
        <Brain className="h-3 w-3" />
        <span>{streaming ? '思考中…' : '思考过程'}</span>
      </button>
      {expanded && (
        <div
          className="border-t px-2.5 py-2 text-[12px] leading-relaxed whitespace-pre-wrap"
          style={{ borderColor: 'var(--border-subtle)', color: 'var(--text-secondary)' }}
        >
          {text}
        </div>
      )}
    </div>
  );
};

const ChatWindowApp: React.FC<{
  options: ChatWindowOptions;
  registerCleanup: (fn: () => void) => void;
}> = ({ options, registerCleanup }) => {
  const [conversationId, setConversationId] = useState<number | null>(null);
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [conversations, setConversations] = useState<Conversation[]>([]);
  const [cloud, setCloud] = useState<CloudStatus>({
    chat_configured: false,
    model: 'deepseek-flash',
  });
  const [presence, setPresence] = useState<PresenceState>({
    focus: 'auto',
    quiet: false,
    watch: 'off',
    scope: 'window',
    target: '',
    reason: '',
    epoch: 0,
  });
  const [shortcuts, setShortcuts] = useState<Record<string, string | null>>({});

  const [ready, setReady] = useState(false);
  const [loading, setLoading] = useState(true);
  const [draftText, setDraftText] = useState('');
  const [deepThink, setDeepThink] = useState(false);
  const [attachment, setAttachmentState] = useState<Attachment | undefined>(undefined);
  const [activeTurn, setActiveTurn] = useState<ActiveTurnState | undefined>(undefined);
  const [turnError, setTurnError] = useState<TurnErrorState | null>(null);
  const [stoppedTurn, setStoppedTurn] = useState<StoppedTurnState | null>(null);
  const [remembered, setRemembered] = useState<SavedMemory[]>([]);
  const [statusMsg, setStatusMsg] = useState('');
  const [canRetry, setCanRetry] = useState(false);
  const [toolsOpen, setToolsOpen] = useState(false);
  const [undoBusy, setUndoBusy] = useState(false);
  const [memoryRefreshToken, setMemoryRefreshToken] = useState(0);

  const [openPanel, setOpenPanel] = useState<PanelKind | null>(null);
  const [settingsTab, setSettingsTab] = useState<SettingsTab>('general');
  /** 最新的模型连接状态，给事件回调读（闭包里的 cloud 可能是旧的） */
  const cloudConfiguredRef = useRef(false);
  cloudConfiguredRef.current = cloud.chat_configured;
  const [copiedMsgId, setCopiedMsgId] = useState<number | null>(null);

  // 使用 refs 保存热路径并发态，消除事件与异步竞态闭包问题
  const disposedRef = useRef(false);
  const conversationIdRef = useRef<number | null>(null);
  const historyVersionRef = useRef(0);
  const loadingRef = useRef(true);
  const readyRef = useRef(false);
  const draftTextRef = useRef('');
  const activeTurnRef = useRef<ActiveTurnState | undefined>(undefined);
  const turnErrorRef = useRef<TurnErrorState | null>(null);
  const attachmentRef = useRef<Attachment | undefined>(undefined);
  const attachedAtRef = useRef(0);
  const expiryTimerRef = useRef<number | undefined>(undefined);
  const imageGenerationRef = useRef(0);
  const cachedImagesRef = useRef(new Map<number | null, { value: Attachment; at: number; timer: number }>());
  /** 切到别的对话时，还没处理的失败卡片（连同截图）先收在这里，切回来再摆出来 */
  const failedTurnsRef = useRef(new Map<number | null, TurnErrorState>());
  const cloudRef = useRef(cloud);
  const presenceRef = useRef(presence);
  const feedRef = useRef<HTMLDivElement>(null);
  /** 用户是不是停在聊天记录底部；往上翻着看时，回复结束不再把他拽回底部 */
  const followFeedRef = useRef(true);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const toolsPopoverRef = useRef<HTMLDivElement>(null);
  const toolsTriggerRef = useRef<HTMLButtonElement>(null);

  conversationIdRef.current = conversationId;
  loadingRef.current = loading;
  readyRef.current = ready;
  draftTextRef.current = draftText;
  activeTurnRef.current = activeTurn;
  turnErrorRef.current = turnError;
  const canRetryRef = useRef(false);
  canRetryRef.current = canRetry;
  cloudRef.current = cloud;
  presenceRef.current = presence;

  const say = useCallback((value: unknown = '') => {
    if (!disposedRef.current) {
      setStatusMsg(value instanceof Error ? value.message : String(value ?? ''));
    }
  }, []);

  const clearImage = useCallback(() => {
    imageGenerationRef.current += 1;
    window.clearTimeout(expiryTimerRef.current);
    expiryTimerRef.current = undefined;
    attachmentRef.current = undefined;
    attachedAtRef.current = 0;
    setAttachmentState(undefined);
  }, []);

  const setImage = useCallback(
    (value: Attachment, at = Date.now()) => {
      if (
        !/^data:image\/(jpeg|png|webp);base64,/.test(value.image) ||
        value.image.length > 4 * 1024 * 1024
      ) {
        say('截图格式不对，或者超过 4 MB 了，请重新框选。');
        return;
      }
      clearImage();
      const remaining = IMAGE_TTL - (Date.now() - at);
      if (remaining <= 0) return;
      attachmentRef.current = value;
      attachedAtRef.current = at;
      setAttachmentState(value);
      expiryTimerRef.current = window.setTimeout(() => {
        clearImage();
        say('这张截图已经失效了，请重新截一次。');
      }, remaining);
    },
    [clearImage, say]
  );

  const pasteText = useCallback((value: string) => {
    if (!value) return;
    // 小黑回答时输入栏照样能写下一条，剪贴板内容也直接放进去；
    // 以前会先藏起来等回答完，按了快捷键看不到任何变化，以为没用
    const el = inputRef.current;
    const currentText = draftTextRef.current;
    const start = el?.selectionStart ?? currentText.length;
    const end = el?.selectionEnd ?? currentText.length;
    const room = Math.max(0, MAX_INPUT_CHARS - currentText.length + (end - start));
    const inserted = value.slice(0, room);
    if (inserted.length < value.length) {
      // 以前悄悄截掉，用户以为整篇都发出去了
      say(
        room > 0
          ? `粘贴的内容太长，只放进了前 ${inserted.length.toLocaleString('zh-CN')} 个字，后面 ${(value.length - inserted.length).toLocaleString('zh-CN')} 个字没放进来。`
          : '输入框已经满了，这次粘贴没有放进来。'
      );
    }
    const next = currentText.slice(0, start) + inserted + currentText.slice(end);
    if (next !== currentText && canRetryRef.current) {
      // 和打字一样：输入栏的字一变，“重试”就不再是原来那条了，按钮和提示一起收掉，
      // 否则点“重试”发出去的是原话加上刚粘贴的内容。
      // （发送失败的卡片不收：它的“重发”用的是卡片里记下的原话，不读输入栏）
      canRetryRef.current = false;
      setCanRetry(false);
      if (inserted.length === value.length) say('');
    }
    draftTextRef.current = next;
    setDraftText(next);
    putDraft(conversationIdRef.current, next);
    window.requestAnimationFrame(() => {
      if (el) {
        el.focus();
        const caret = start + inserted.length;
        el.setSelectionRange?.(caret, caret);
      }
    });
  }, [say]);

  /** 读一次剪贴板放进输入栏；读不到时说明原因（空的、密码管理器复制的内容、剪贴板正忙） */
  const readClipboard = useCallback(async () => {
    try {
      const text = await invoke<string>('cmd_read_clipboard');
      if (disposedRef.current) return;
      if (text) pasteText(text);
      else say('剪贴板里没有文字。');
    } catch (error) {
      say(error);
    }
  }, [pasteText, say]);

  const saveDraft = useCallback(() => {
    const convId = conversationIdRef.current;
    putDraft(convId, draftTextRef.current);
    const existing = cachedImagesRef.current.get(convId);
    if (existing) {
      window.clearTimeout(existing.timer);
      cachedImagesRef.current.delete(convId);
    }
    if (attachmentRef.current) {
      const targetKey = convId;
      const timer = window.setTimeout(
        () => cachedImagesRef.current.delete(targetKey),
        Math.max(0, attachedAtRef.current + IMAGE_TTL - Date.now())
      );
      cachedImagesRef.current.set(convId, {
        value: attachmentRef.current,
        at: attachedAtRef.current,
        timer,
      });
    }
  }, []);

  const restoreDraft = useCallback(
    (convId: number | null) => {
      const savedText = readLocal(localDraftKey(convId)) || '';
      draftTextRef.current = savedText;
      setDraftText(savedText);
      clearImage();
      const cachedImg = cachedImagesRef.current.get(convId);
      if (cachedImg) {
        window.clearTimeout(cachedImg.timer);
        cachedImagesRef.current.delete(convId);
        setImage(cachedImg.value, cachedImg.at);
      }
      setCanRetry(false);
    },
    [clearImage, setImage]
  );

  /**
   * 停掉正在回答的这一轮。返回原话有没有放回输入栏：
   * 回答中已经提前写了下一条时不放回，这一轮的截图也不放回——
   * 不然旧截图会挂到后写的那条上，一按发送就跟着发出去了。
   */
  const cancelActiveTurn = useCallback(
    (restore = true): boolean => {
      const turn = activeTurnRef.current;
      if (!turn) return false;
      activeTurnRef.current = undefined;
      setActiveTurn(undefined);
      const putBack = restore && !draftTextRef.current.trim();
      if (putBack) {
        draftTextRef.current = turn.rawInput;
        setDraftText(turn.rawInput);
        // 这一轮带的截图也放回去（输入栏里已经换了新图就不动），切换对话时会跟着草稿一起记住
        if (turn.attachment && !attachmentRef.current) {
          setImage(turn.attachment, turn.attachedAt);
        }
      }
      putDraft(conversationIdRef.current, draftTextRef.current);
      void invoke('cmd_chat_cancel', { turnId: turn.id }).catch(say);
      return putBack;
    },
    [say, setImage]
  );

  /**
   * 发送失败的那条还挂在对话里时切走：输入栏空着就把原话和截图收回这个对话的草稿；
   * 已经写了别的话，就把整张卡片收起来，切回来再摆出来——不然截图会挂到另一条话上。
   */
  const parkFailedTurn = useCallback(() => {
    const failed = turnErrorRef.current;
    if (!failed) return;
    const convId = conversationIdRef.current;
    if (draftTextRef.current.trim() || attachmentRef.current) {
      failedTurnsRef.current.set(convId, failed);
      return;
    }
    draftTextRef.current = failed.rawInput;
    putDraft(convId, failed.rawInput);
    putFailedText(convId, null);
    if (failed.attachment) setImage(failed.attachment, failed.attachedAt);
  }, [setImage]);

  /**
   * 打开一个对话时，把它没发出去的那句话找回来：刚切走的直接摆回失败卡片；
   * 窗口关过一次的，把原话放回输入栏。返回要跟用户说的话。
   */
  const recoverFailedTurn = useCallback((convId: number | null): string => {
    const parked = failedTurnsRef.current.get(convId) ?? null;
    failedTurnsRef.current.delete(convId);
    turnErrorRef.current = parked;
    setTurnError(parked);
    const saved = parked ? null : readFailedText(convId);
    if (!saved) return '';
    putFailedText(convId, null);
    const next = withFailedText(draftTextRef.current, saved.text);
    draftTextRef.current = next;
    setDraftText(next);
    putDraft(convId, next);
    return saved.image ? FAILED_IMAGE_LOST : '';
  }, []);

  /**
   * 历史列表只认最后一次请求的结果：打字搜索时先发的请求可能后回来，不能把新结果盖掉。
   * 刷新列表（比如发完一条消息）时也按搜索框里现在的字来查，免得框里写着“猫”，列表却是全部。
   */
  const conversationQueryRef = useRef('');
  const conversationListVersionRef = useRef(0);
  const loadConversationList = useCallback(async (query: string) => {
    const rev = ++conversationListVersionRef.current;
    const list = await invoke<Conversation[]>(
      query ? 'cmd_search_chat_conversations' : 'cmd_chat_conversations',
      query ? { query } : undefined
    );
    if (rev === conversationListVersionRef.current && !disposedRef.current && Array.isArray(list)) {
      setConversations(list);
    }
  }, []);

  const refreshConversations = useCallback(
    () => loadConversationList(conversationQueryRef.current),
    [loadConversationList]
  );

  const chooseConversation = useCallback(
    async (target?: number, initial = false) => {
      let interrupted = '';
      followFeedRef.current = true;
      if (!initial) {
        if (activeTurnRef.current) {
          interrupted = cancelActiveTurn() ? INTERRUPTED_BY_SWITCH : INTERRUPTED_BY_SWITCH_KEPT_NEXT;
        }
        parkFailedTurn();
        saveDraft();
      }
      const rev = ++historyVersionRef.current;
      loadingRef.current = true;
      setLoading(true);
      try {
        const history = await invoke<ChatHistory>(
          'cmd_chat_history',
          target === undefined ? undefined : { conversationId: target }
        );
        if (rev !== historyVersionRef.current || disposedRef.current) return;
        conversationIdRef.current = history.conversation_id;
        setConversationId(history.conversation_id);
        setMessages(history.messages);
        restoreDraft(history.conversation_id);
        const recovered = recoverFailedTurn(history.conversation_id);
        setStoppedTurn(null);
        setRemembered([]);
        let elsewhere = '';
        const inNewChat = initial && history.conversation_id !== null ? readFailedText(null) : null;
        if (inNewChat?.text.trim()) {
          // 新对话第一句就没发出去时，重开窗口会落在以前的对话里：告诉用户那句话在哪，只说一次
          putDraft(null, withFailedText(readLocal(localDraftKey(null)) ?? '', inNewChat.text));
          putFailedText(null, null);
          elsewhere = FAILED_IN_NEW_CHAT;
        }
        say(interrupted || recovered || elsewhere);
      } catch (err) {
        if (rev === historyVersionRef.current) {
          // 没切成，还留在原来的对话：刚才收起来的卡片、原话和截图照原样摆回去
          if (!initial) {
            restoreDraft(conversationIdRef.current);
            recoverFailedTurn(conversationIdRef.current);
          }
          say(err);
        }
      } finally {
        if (rev === historyVersionRef.current && !disposedRef.current) {
          loadingRef.current = false;
          setLoading(false);
        }
      }
    },
    [cancelActiveTurn, parkFailedTurn, recoverFailedTurn, restoreDraft, saveDraft, say]
  );

  const handleNewConversation = useCallback(() => {
    let interrupted = '';
    if (activeTurnRef.current) {
      interrupted = cancelActiveTurn() ? INTERRUPTED_BY_SWITCH : INTERRUPTED_BY_SWITCH_KEPT_NEXT;
    }
    followFeedRef.current = true;
    parkFailedTurn();
    saveDraft();
    historyVersionRef.current += 1;
    loadingRef.current = false;
    setLoading(false);
    conversationIdRef.current = null;
    setConversationId(null);
    setMessages([]);
    restoreDraft(null);
    const recovered = recoverFailedTurn(null);
    setStoppedTurn(null);
    setRemembered([]);
    say(interrupted || recovered);
    setOpenPanel(null);
    window.requestAnimationFrame(() => inputRef.current?.focus());
  }, [cancelActiveTurn, parkFailedTurn, recoverFailedTurn, restoreDraft, saveDraft, say]);

  /**
   * 关面板。面板会把焦点还给打开它的按钮；可那个按钮可能已经不在了
   * （比如空白页的「连接 DeepSeek」，填好 Key 以后就消失），焦点就掉到页面上，
   * 用户得再点一下输入栏才能打字。这种时候把焦点放回输入栏。
   */
  const closePanel = useCallback(() => {
    setOpenPanel(null);
    window.requestAnimationFrame(() => {
      if (disposedRef.current) return;
      const active = document.activeElement;
      if (!active || active === document.body || !active.isConnected) inputRef.current?.focus();
    });
  }, []);

  const showPanel = useCallback((panel: PanelKind, tab?: SettingsTab) => {
    if (tab) setSettingsTab(tab);
    setOpenPanel(panel);
  }, []);

  const handlePresenceUpdate = useCallback((value?: PresenceState) => {
    if (!value?.watch) return;
    if (value.epoch >= presenceRef.current.epoch) {
      presenceRef.current = value;
      setPresence(value);
    }
  }, []);

  const scrollFeedToBottom = useCallback(() => {
    const feed = feedRef.current;
    followFeedRef.current = true;
    if (feed) {
      feed.scrollTop = feed.scrollHeight;
    }
  }, []);

  // 注册卸载钩子：对齐原生挂载契约，保证退出时不丢草稿与停止流式请求
  useEffect(() => {
    registerCleanup(() => {
      cancelActiveTurn();
      if (!loadingRef.current) {
        putDraft(conversationIdRef.current, draftTextRef.current);
      }
      disposedRef.current = true;
      clearImage();
      for (const entry of cachedImagesRef.current.values()) {
        window.clearTimeout(entry.timer);
      }
      cachedImagesRef.current.clear();
    });
  }, [cancelActiveTurn, clearImage, registerCleanup]);

  // 点击外部收起工具气泡菜单
  useEffect(() => {
    if (!toolsOpen) return;
    const onPointerDown = (e: MouseEvent) => {
      if (toolsPopoverRef.current && !toolsPopoverRef.current.contains(e.target as Node)) {
        setToolsOpen(false);
      }
    };
    window.addEventListener('mousedown', onPointerDown);
    return () => window.removeEventListener('mousedown', onPointerDown);
  }, [toolsOpen]);

  // 核心初始化与 Tauri IPC 事件订阅
  useEffect(() => {
    let cancelled = false;
    const unlistenFns: UnlistenFn[] = [];
    let waitForInit: Promise<unknown> = Promise.resolve();

    const attach = <T,>(name: string, fn: (payload: T) => void) =>
      listen<T>(name, (evt) => {
        if (!disposedRef.current && !cancelled) fn(evt.payload);
      }).then((stop) => {
        if (disposedRef.current || cancelled) stop();
        else unlistenFns.push(stop);
      });

    const takePending = async () => {
      await waitForInit;
      if (disposedRef.current || cancelled) return;
      const pending = await invoke<PendingChatInput[]>('cmd_take_chat_input');
      if (disposedRef.current || cancelled || !Array.isArray(pending)) return;
      for (const item of pending) {
        if (item.kind === 'clipboard') {
          if (item.text) pasteText(item.text);
          // 快捷键那边没读到东西：在这里再读一次，把原因说出来，不然按了像没反应
          else void readClipboard();
        }
        else if (item.kind === 'attachment') setImage(item);
        // 还没连模型时，从托盘或整理文件窗口点「设置」直接落在「模型」页：那是新用户第一件要做的事
        else if (item.kind === 'settings' && !cloudConfiguredRef.current) showPanel('settings', 'cloud');
        else showPanel(item.kind);
      }
    };

    waitForInit = Promise.all([
      invoke<CloudStatus>('cmd_cloud_status').then((v) => {
        if (!cancelled && v) {
          cloudConfiguredRef.current = Boolean(v.chat_configured);
          setCloud(v);
        }
      }),
      chooseConversation(undefined, true),
      refreshConversations(),
      invoke<PresenceState>('cmd_presence_status')
        .then((p) => {
          if (!cancelled && p) handlePresenceUpdate(p);
        })
        .catch(() => undefined),
      invoke<Record<string, string | null>>('cmd_shortcut_status')
        .then((s) => {
          if (!cancelled && s) setShortcuts(s);
        })
        .catch(() => undefined),
      attach<StreamChunk>('evt_chat_stream', (chunk) => {
        const current = activeTurnRef.current;
        if (!current || chunk.turn_id !== current.id || !chunk.text) return;
        const feed = feedRef.current;
        const shouldFollow = feed
          ? feed.scrollHeight - feed.scrollTop - feed.clientHeight < 70
          : true;
        if (chunk.kind === 'reasoning') {
          current.reasoningText += chunk.text;
        } else if (chunk.kind === 'speech') {
          current.speechText += chunk.text;
          setStatusMsg('');
        }
        setActiveTurn({ ...current });
        if (shouldFollow) {
          window.requestAnimationFrame(scrollFeedToBottom);
        }
      }),
      attach('evt_chat_input_pending', () => {
        void takePending().catch(say);
      }),
      attach<Attachment>('evt_cloud_attachment', setImage),
      attach<{ text: string }>('evt_cloud_clipboard', (v) => pasteText(v.text)),
      attach<PresenceState>('evt_presence_changed', handlePresenceUpdate),
    ])
      .catch(say)
      .finally(() => {
        if (!cancelled && !disposedRef.current) {
          readyRef.current = true;
          setReady(true);
        }
      });

    void waitForInit
      .then(takePending)
      .then(() => emit('evt_cloud_chat_ready'))
      .catch(say);

    return () => {
      cancelled = true;
      for (const stop of unlistenFns) stop();
    };
  }, [
    chooseConversation,
    handlePresenceUpdate,
    pasteText,
    readClipboard,
    refreshConversations,
    say,
    scrollFeedToBottom,
    setImage,
    showPanel,
  ]);

  // 消息更新时滚到底部；但用户正往上翻着看时不打扰（换对话、自己发消息时照常回到底部）
  useEffect(() => {
    if (followFeedRef.current) scrollFeedToBottom();
  }, [messages, scrollFeedToBottom]);

  const sendDisabled = !cloud.chat_configured || !ready || loading || Boolean(activeTurn);
  // 输入时就提醒超长，不用等点了发送才知道
  const draftTooLong = useMemo(() => tooLongMessage(draftText.trim()) ?? '', [draftText]);

  const submit = async (override?: {
    rawText: string;
    attachment?: Attachment;
    attachedAt?: number;
  }) => {
    const raw = override ? override.rawText : draftTextRef.current;
    const typed = raw.trim();
    const captured = override ? override.attachment : attachmentRef.current;
    const captureTime = override ? (override.attachedAt ?? Date.now()) : attachedAtRef.current;
    if (!typed && !captured) return;
    // 还没连模型时按 Enter 以前没有任何反应，用户以为卡住了
    if (ready && !cloud.chat_configured && !activeTurn) {
      say('还没连接模型，先在「设置 → 模型」填好 API Key 再发送。');
      return;
    }
    if (sendDisabled) return;
    const tooLong = tooLongMessage(typed);
    if (tooLong) {
      say(tooLong);
      return;
    }

    const userText = typed || '看看这张截图。';
    const turnId = crypto.randomUUID();
    const previousConvId = conversationIdRef.current;
    const isOfficialBase =
      !cloudRef.current.base_url || cloudRef.current.base_url === DEFAULT_DEEPSEEK_BASE_URL;
    const flash = Boolean(captured && isOfficialBase && cloudRef.current.model === 'deepseek-v4-pro');

    // 点击发送后立刻清空输入栏并让消息乐观上屏，不再焊死在输入框
    if (!override) {
      draftTextRef.current = '';
      setDraftText('');
      putDraft(previousConvId, '');
      clearImage();
    }
    setTurnError(null);
    putFailedText(previousConvId, null);
    setStoppedTurn(null);
    setCanRetry(false);
    setRemembered([]);
    setToolsOpen(false);

    const turnState: ActiveTurnState = {
      id: turnId,
      userText,
      rawInput: raw,
      speechText: '',
      reasoningText: '',
      attachment: captured,
      attachedAt: captureTime,
    };
    activeTurnRef.current = turnState;
    setActiveTurn(turnState);
    say('');
    window.requestAnimationFrame(scrollFeedToBottom);

    const isStillCurrent = () =>
      activeTurnRef.current?.id === turnId && !disposedRef.current;
    const prefs = readCompanionPreferences();
    const shared = prefs.sharing ?? ['focus', 'music', 'power', 'idle'];

    try {
      const [scene, rawContext] = await Promise.all([
        Promise.resolve()
          .then(options.getScene)
          .catch(() => undefined),
        invoke<Record<string, unknown>>('cmd_desktop_context').catch(() => undefined),
      ]);
      if (!isStillCurrent()) return;

      const context = contextForSharing(rawContext, shared);
      const imageRect: DesktopRect | undefined =
        captured?.x !== undefined &&
        captured.y !== undefined &&
        captured.width &&
        captured.height &&
        Date.now() - captureTime <= 60_000
          ? { x: captured.x, y: captured.y, width: captured.width, height: captured.height }
          : undefined;

      const rememberEnabled = readLocal(REMEMBER_PREFS_KEY) !== 'false';
      const payload = {
        turn_id: turnId,
        deep_think: deepThink,
        use_flash_for_image: flash,
        effects: prefs.effects,
        remember: rememberEnabled,
        text: userText,
        ...(previousConvId === null ? {} : { conversation_id: previousConvId }),
        ...(captured ? { image: captured.image } : {}),
        ...(imageRect ? { image_rect: imageRect } : {}),
        ...(scene ? { scene: filteredScene(scene, shared.includes('focus')) } : {}),
        ...(Object.keys(context).length ? { context } : {}),
      };

      const reply = await invoke<ChatReply>('cmd_chat_send', { request: payload });
      if (!isStillCurrent()) return;

      const latestReasoning = activeTurnRef.current?.reasoningText || undefined;
      conversationIdRef.current = reply.conversation_id;
      setConversationId(reply.conversation_id);
      if (previousConvId !== reply.conversation_id) {
        // 新对话第一条回来才有编号：回答中提前写的下一条（含快捷键放进来的剪贴板文字）
        // 原来记在“新对话”名下，搬到这个对话里，不然下次点“新对话”还会冒出这段旧草稿
        putDraft(previousConvId, '');
        putDraft(reply.conversation_id, draftTextRef.current);
      }
      setMessages((prev) => [
        ...prev,
        reply.user,
        {
          ...reply.assistant,
          reasoning: reply.assistant.reasoning || latestReasoning,
          ...(reply.office_suggestion ? { office_suggestion: reply.office_suggestion } : {}),
        },
      ]);
      say('');
      setDeepThink(false);

      if (reply.new_memories?.length) {
        setRemembered(reply.new_memories);
        setMemoryRefreshToken((n) => n + 1);
      }

      void refreshConversations().catch(say);
      if (reply.has_intent) {
        try {
          const result = await invoke<string>('cmd_chat_execute_intent', { turnId });
          if (isStillCurrent()) say(result);
        } catch (err) {
          if (isStillCurrent()) say(err);
        }
      }
    } catch (err) {
      if (isStillCurrent()) {
        const message = err instanceof Error ? err.message : String(err ?? '请求失败');
        setTurnError({
          userText,
          rawInput: raw,
          message,
          attachment: captured,
          attachedAt: captureTime,
        });
        putFailedText(previousConvId, { text: raw, image: Boolean(captured) });
        setCanRetry(false);
        say('');
        window.requestAnimationFrame(scrollFeedToBottom);
      }
    } finally {
      if (isStillCurrent()) {
        activeTurnRef.current = undefined;
        setActiveTurn(undefined);
        window.requestAnimationFrame(() => inputRef.current?.focus());
      }
    }
  };

  const handleUndoMemories = async () => {
    setUndoBusy(true);
    let remaining = [...remembered];
    try {
      for (const mem of remembered) {
        await invoke('cmd_delete_chat_memory', { id: mem.id });
        remaining = remaining.filter((item) => item.id !== mem.id);
        setRemembered(remaining);
      }
      if (!remaining.length) {
        say('已撤销保存的记忆。');
        setMemoryRefreshToken((n) => n + 1);
      }
    } catch (err) {
      say(err);
    } finally {
      setUndoBusy(false);
    }
  };

  const handleImageFile = useCallback(
    (file: File) => {
      if (!['image/jpeg', 'image/png', 'image/webp'].includes(file.type)) {
        say('只能用 JPG、PNG 或 WebP 格式的图片。');
        return;
      }
      // 文件转成文字发送时会变大约三分之一，所以原图上限是 3 MB（转完约 4 MB）
      if (file.size > 3 * 1024 * 1024) {
        say('图片最大 3 MB，这张太大了，换一张小一点的吧。');
        return;
      }
      const reader = new FileReader();
      reader.onload = () => {
        if (typeof reader.result === 'string' && !disposedRef.current) {
          setImage({ image: reader.result });
          say('');
        }
      };
      reader.onerror = () => say('这张图片读不出来，换一张试试。');
      reader.readAsDataURL(file);
    },
    [say, setImage]
  );

  const handleCopyMessage = useCallback(
    (id: number, text: string) => {
      // 以前不管复制成没成功都显示“已复制”，没复制上用户也不知道
      void copyTextSafe(text).then((ok) => {
        if (disposedRef.current) return;
        if (!ok) {
          setCopiedMsgId((prev) => (prev === id ? null : prev));
          say('没复制上，可以用鼠标选中文字后按 Ctrl+C 复制。');
          return;
        }
        setCopiedMsgId(id);
        window.setTimeout(() => {
          if (!disposedRef.current) {
            setCopiedMsgId((prev) => (prev === id ? null : prev));
          }
        }, 1500);
      });
    },
    [say]
  );

  const openOfficeSuggestion = useCallback(
    (suggestion: OfficeSuggestion) => {
      writeLocal('xiaohei.office.prefill', suggestion.prompt);
      void invoke('office_open')
        .then(() => emit('evt_office_prefill', { prompt: suggestion.prompt }))
        .catch(say);
    },
    [say]
  );

  const searchConversations = useCallback(
    async (query: string) => {
      conversationQueryRef.current = query.trim();
      await loadConversationList(conversationQueryRef.current);
    },
    [loadConversationList]
  );

  const renameConversationById = useCallback(
    async (id: number, title: string) => {
      await invoke('cmd_rename_chat_conversation', { id, title });
      await refreshConversations();
    },
    [refreshConversations]
  );

  const deleteConversationById = useCallback(
    async (id: number) => {
      await invoke('cmd_delete_chat_conversation', { id });
      if (conversationIdRef.current === id) {
        // 删的是正在看的对话：它的草稿、截图、没回完或没发出去的那条都不要再存回这个已删的对话，
        // 不然新对话碰巧拿到同一个编号时，会冒出已删对话的旧草稿
        cancelActiveTurn(false);
        turnErrorRef.current = null;
        draftTextRef.current = '';
        clearImage();
        handleNewConversation();
      }
      writeLocal(localDraftKey(id), null);
      putFailedText(id, null);
      failedTurnsRef.current.delete(id);
      const cached = cachedImagesRef.current.get(id);
      if (cached) {
        window.clearTimeout(cached.timer);
        cachedImagesRef.current.delete(id);
      }
      await refreshConversations();
    },
    [cancelActiveTurn, clearImage, handleNewConversation, refreshConversations]
  );

  const watchLabel = {
    off: '陪看',
    active: '陪看中',
    paused: '陪看已暂停',
  }[presence.watch ?? 'off'];
  const watchTone =
    presence.watch === 'active'
      ? 'success'
      : presence.watch === 'paused'
        ? 'warning'
        : 'neutral';
  const showVisionHint = Boolean(
    attachment &&
      (!cloud.base_url || cloud.base_url === DEFAULT_DEEPSEEK_BASE_URL) &&
      cloud.model === 'deepseek-v4-pro'
  );

  return (
    <div className="apple-window xchat flex h-screen flex-col overflow-hidden">
      {/* -------- 顶部磨砂导航栏 -------- */}
      <header
        className="apple-frosted xchat-header flex shrink-0 items-center justify-between gap-2 border-b px-3.5 py-2.5"
        style={{ borderColor: 'var(--border-subtle)' }}
      >
        {/* 窗口最窄、或系统文字放大到 150% 以上时：先收起标题，再截短陪看状态，按钮上的字不折行 */}
        <div className="flex shrink-0 items-center gap-2">
          <button
            type="button"
            data-ui="history"
            onClick={() => showPanel('history')}
            aria-label="打开对话历史"
            title="对话历史"
            className="apple-btn-plain inline-flex h-8 shrink-0 items-center gap-1.5 whitespace-nowrap rounded-[8px] px-2.5 text-[13px] font-medium"
          >
            <History className="h-3.5 w-3.5" />
            <span>历史</span>
          </button>
          <div className="max-[370px]:hidden">
            <h1 className="whitespace-nowrap text-[14px] font-semibold tracking-[-0.01em]">和小黑聊天</h1>
          </div>
        </div>

        <nav aria-label="聊天工具" className="flex min-w-0 items-center gap-1.5">
          <button
            type="button"
            data-ui="watch"
            aria-pressed={presence.watch === 'active'}
            title={
              presence.target
                ? `${watchLabel} · ${presence.target}`
                : shortcuts.watch
                  ? `暂停陪看 · ${shortcuts.watch}`
                  : '管理陪看'
            }
            onClick={() => showPanel('watch')}
            className="inline-flex h-8 min-w-0 max-w-[200px] items-center gap-1.5 rounded-full border px-3 text-[12px] font-medium transition-colors"
            style={{
              borderColor:
                presence.watch === 'active' ? 'var(--success)' : 'var(--border-subtle)',
              background:
                presence.watch === 'active'
                  ? 'var(--success-soft)'
                  : presence.watch === 'paused'
                    ? 'var(--warning-soft)'
                    : 'var(--bg-subtle)',
              color:
                presence.watch === 'active'
                  ? 'var(--success)'
                  : presence.watch === 'paused'
                    ? 'var(--warning)'
                    : 'var(--text-primary)',
            }}
          >
            <StatusDot tone={watchTone} pulse={presence.watch === 'active'} />
            <span className="truncate">{watchLabel}</span>
            {presence.watch !== 'off' && presence.target && (
              <span
                className="hidden truncate text-[11px] sm:inline"
                style={{ maxWidth: '72px' }}
              >
                · {presence.target}
              </span>
            )}
          </button>

          <button
            type="button"
            data-ui="reminder"
            onClick={() => showPanel('reminder')}
            aria-label="定个提醒"
            title="定个提醒"
            className="apple-btn-plain inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-[8px]"
          >
            <BellRing className="h-3.5 w-3.5" />
          </button>

          <button
            type="button"
            data-ui="settings"
            // 还没连模型时先给「模型」页：新用户点设置多半就是来填 API Key 的
            onClick={() => showPanel('settings', cloud.chat_configured ? 'general' : 'cloud')}
            aria-label="打开设置"
            title="设置"
            className="apple-btn-plain inline-flex h-8 shrink-0 items-center gap-1.5 whitespace-nowrap rounded-[8px] px-2.5 text-[13px] font-medium"
          >
            <Settings className="h-3.5 w-3.5" />
            <span>设置</span>
          </button>
        </nav>
      </header>

      {/* -------- 主体区域：消息流 + 悬浮输入 -------- */}
      <main className="xchat-main flex min-h-0 min-w-0 flex-1 flex-col" style={{ background: 'var(--chat-bg)' }}>
        <div
          ref={feedRef}
          onScroll={(e) => {
            const feed = e.currentTarget;
            followFeedRef.current = feed.scrollHeight - feed.scrollTop - feed.clientHeight < 70;
          }}
          data-ui="messages"
          role="log"
          aria-label="聊天记录"
          aria-live="polite"
          className="apple-scroll xchat-messages flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto px-4 py-4"
        >
          {messages.length === 0 && !activeTurn && !turnError && !stoppedTurn && (
            <div className="xchat-empty my-auto flex flex-col items-center gap-3 px-4 py-8 text-center">
              <div
                className="flex h-11 w-11 items-center justify-center rounded-2xl"
                style={{ background: 'var(--accent-soft)', color: 'var(--accent-text)' }}
              >
                <Sparkles className="h-5 w-5" />
              </div>
              <h2 className="text-[16px] font-semibold tracking-[-0.01em]">今天想聊些什么？</h2>
              <p className="max-w-[300px] text-[13px] leading-relaxed" style={{ color: 'var(--text-secondary)' }}>
                可以直接聊天、让我跳一段舞，或者把桌面截图丢给我看。
              </p>
              {!cloud.chat_configured && ready && (
                <>
                  {/* 新用户第一次打开：先说清楚为什么要连、要准备什么，不然只看到一个按钮不知道点了会怎样 */}
                  <p
                    data-ui="empty-connect-hint"
                    className="max-w-[300px] text-[12px] leading-relaxed"
                    style={{ color: 'var(--text-tertiary)' }}
                  >
                    第一次用要先连上模型：准备一个 DeepSeek 的 API Key，填进「设置 → 模型」，小黑就能回你了。
                  </p>
                  <button
                    type="button"
                    data-action="empty-connect-cloud"
                    onClick={() => showPanel('settings', 'cloud')}
                    className="apple-btn-primary mt-1 rounded-full px-4 py-2 text-[13px] font-medium"
                  >
                    连接 DeepSeek
                  </button>
                </>
              )}
            </div>
          )}

          {messages.map((msg) => {
            const isUser = msg.role === 'user';
            return (
              <article
                key={msg.id}
                data-role={msg.role}
                className={`xchat-message group flex flex-col ${isUser ? 'items-end' : 'items-start'}`}
              >
                <div className="mb-1 flex items-center gap-2 px-1">
                  <small
                    className="text-[11px] font-medium"
                    style={{ color: 'var(--text-tertiary)' }}
                  >
                    {isUser ? '你' : '小黑'}
                  </small>
                  {msg.text && (
                    <button
                      type="button"
                      data-action={`copy-msg-${msg.id}`}
                      aria-label="复制这条消息"
                      title="复制这条消息"
                      onClick={() => handleCopyMessage(msg.id, msg.text)}
                      className="inline-flex h-5 items-center gap-0.5 rounded-[8px] px-1 text-[11px] opacity-0 transition-opacity group-hover:opacity-100 focus-visible:!opacity-100"
                      style={{ color: 'var(--text-tertiary)' }}
                    >
                      {copiedMsgId === msg.id ? (
                        <>
                          <Check className="h-2.5 w-2.5" style={{ color: 'var(--success)' }} />
                          <span style={{ color: 'var(--success)' }}>已复制</span>
                        </>
                      ) : (
                        <Copy className="h-2.5 w-2.5" />
                      )}
                    </button>
                  )}
                </div>
                <div
                  className="max-w-[88%] min-w-0 break-words [overflow-wrap:anywhere] rounded-[16px] px-3.5 py-2.5"
                  style={{
                    // iMessage 风格：你的消息是蓝色，小黑的是浅灰，都不加边框和阴影
                    background: isUser ? 'var(--user-bubble)' : 'var(--assistant-bubble)',
                    color: isUser ? 'var(--user-bubble-text)' : 'var(--text-primary)',
                  }}
                >
                  {!isUser && msg.reasoning && <ThinkingCard text={msg.reasoning} />}
                  {isUser ? (
                    <p className="whitespace-pre-wrap text-[14px] leading-relaxed">
                      {msg.text || '截图'}
                    </p>
                  ) : (
                    <MarkdownView content={msg.text || '截图'} />
                  )}
                </div>
                {!isUser && msg.office_suggestion && (
                  <div
                    data-ui="office-suggestion"
                    className="mt-1.5 flex max-w-[88%] flex-col gap-1.5 rounded-[12px] border px-3 py-2 text-[12px]"
                    style={{
                      borderColor: 'var(--border-subtle)',
                      background: 'var(--bg-surface)',
                      boxShadow: 'var(--shadow-sm)',
                    }}
                  >
                    <div className="flex items-center justify-between gap-2">
                      <span className="inline-flex items-center gap-1.5 font-medium">
                        <Briefcase className="h-3.5 w-3.5" style={{ color: 'var(--accent-text)' }} />
                        <span>{msg.office_suggestion.title}</span>
                      </span>
                      <button
                        type="button"
                        data-action="open-suggested-office"
                        onClick={() => openOfficeSuggestion(msg.office_suggestion!)}
                        className="apple-btn-primary rounded-full px-2.5 py-1 text-[11px] font-medium"
                      >
                        交给小黑处理
                      </button>
                    </div>
                    {msg.office_suggestion.reason && (
                      <p className="text-[12px]" style={{ color: 'var(--text-secondary)' }}>
                        {msg.office_suggestion.reason}
                      </p>
                    )}
                  </div>
                )}
              </article>
            );
          })}

          {activeTurn && (
            <>
              <article data-role="user" className="xchat-message flex flex-col items-end">
                <small className="mb-1 px-1 text-[11px] font-medium" style={{ color: 'var(--text-tertiary)' }}>
                  你
                </small>
                <div
                  className="max-w-[88%] min-w-0 break-words [overflow-wrap:anywhere] rounded-[16px] px-3.5 py-2.5"
                  style={{
                    background: 'var(--user-bubble)',
                    color: 'var(--user-bubble-text)',
                  }}
                >
                  <p className="whitespace-pre-wrap text-[14px] leading-relaxed">
                    {activeTurn.userText}
                  </p>
                </div>
              </article>

              <article data-role="assistant" className="xchat-message flex flex-col items-start">
                <small className="mb-1 px-1 text-[11px] font-medium" style={{ color: 'var(--text-tertiary)' }}>
                  小黑
                </small>
                <div
                  className="max-w-[88%] min-w-0 break-words [overflow-wrap:anywhere] rounded-[16px] px-3.5 py-2.5"
                  style={{
                    background: 'var(--assistant-bubble)',
                    color: 'var(--text-primary)',
                  }}
                >
                  {activeTurn.reasoningText && (
                    <ThinkingCard text={activeTurn.reasoningText} streaming />
                  )}
                  {activeTurn.speechText ? (
                    <MarkdownView content={activeTurn.speechText} />
                  ) : (
                    // 思考卡片上已经写着“思考中…”，这里就不再重复一遍
                    !activeTurn.reasoningText && (
                      <span className="text-[13px]" style={{ color: 'var(--text-tertiary)' }}>
                        思考中…
                      </span>
                    )
                  )}
                </div>
              </article>
            </>
          )}

          {stoppedTurn && !activeTurn && (
            <div data-ui="stopped-turn" className="flex flex-col gap-3">
              <article data-role="user" className="xchat-message flex flex-col items-end">
                <small className="mb-1 px-1 text-[11px] font-medium" style={{ color: 'var(--text-tertiary)' }}>
                  你 · 已停止
                </small>
                <div
                  className="max-w-[88%] min-w-0 break-words [overflow-wrap:anywhere] rounded-[16px] px-3.5 py-2.5"
                  style={{
                    background: 'var(--user-bubble)',
                    color: 'var(--user-bubble-text)',
                  }}
                >
                  <p className="whitespace-pre-wrap text-[14px] leading-relaxed">{stoppedTurn.userText}</p>
                </div>
              </article>
              <article data-role="assistant" className="xchat-message flex flex-col items-start">
                <small className="mb-1 px-1 text-[11px] font-medium" style={{ color: 'var(--text-tertiary)' }}>
                  小黑 · 未完成，不会保存到历史
                </small>
                <div
                  className="max-w-[88%] min-w-0 break-words [overflow-wrap:anywhere] rounded-[16px] px-3.5 py-2.5"
                  style={{
                    background: 'var(--assistant-bubble)',
                    color: 'var(--text-primary)',
                  }}
                >
                  {stoppedTurn.reasoningText && <ThinkingCard text={stoppedTurn.reasoningText} />}
                  {stoppedTurn.speechText && <MarkdownView content={stoppedTurn.speechText} />}
                </div>
              </article>
            </div>
          )}

          {turnError && !activeTurn && (
            <>
              <article data-role="user" className="xchat-message flex flex-col items-end">
                <small className="mb-1 px-1 text-[11px] font-medium" style={{ color: 'var(--danger)' }}>
                  你 · 未发送成功
                </small>
                <div
                  className="max-w-[88%] min-w-0 break-words [overflow-wrap:anywhere] rounded-[16px] px-3.5 py-2.5"
                  style={{
                    background: 'var(--user-bubble)',
                    color: 'var(--user-bubble-text)',
                  }}
                >
                  <p className="whitespace-pre-wrap text-[14px] leading-relaxed">
                    {turnError.userText}
                  </p>
                </div>
              </article>

              <article
                data-ui="turn-error"
                role="alert"
                className="xchat-message flex flex-col items-start"
              >
                <div
                  className="max-w-[92%] min-w-0 rounded-[16px] border px-3.5 py-2.5"
                  style={{
                    background: 'var(--danger-soft)',
                    borderColor: 'var(--danger)',
                    boxShadow: 'var(--shadow-sm)',
                  }}
                >
                  {(() => {
                    const diagnosis = diagnoseChatError(turnError.message);
                    return (
                      <>
                        <div className="flex items-start gap-2">
                          <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" style={{ color: 'var(--danger)' }} />
                          <div className="min-w-0 flex-1">
                            <div className="text-[13px] font-semibold" style={{ color: 'var(--danger)' }}>
                              {diagnosis.title}
                            </div>
                            <p className="mt-0.5 break-words text-[13px] leading-relaxed" style={{ color: 'var(--text-primary)' }}>
                              {diagnosis.hint}
                            </p>
                            {turnError.message.trim() && (
                              <p
                                data-ui="error-raw-detail"
                                className="mt-1 break-words text-[11px] leading-snug"
                                style={{ color: 'var(--text-tertiary)' }}
                              >
                                详情：{turnError.message}
                              </p>
                            )}
                          </div>
                        </div>
                        <div className="mt-2.5 flex flex-wrap items-center gap-2">
                          <button
                            type="button"
                            data-ui="error-resend"
                            onClick={() => {
                              const failed = turnError;
                              void submit({
                                rawText: failed.rawInput,
                                attachment: failed.attachment,
                                attachedAt: failed.attachedAt,
                              });
                            }}
                            className="apple-btn-primary inline-flex items-center gap-1 rounded-full px-3 py-1 text-[12px] font-medium"
                          >
                            <RotateCw className="h-3 w-3" />
                            <span>重新发送</span>
                          </button>
                          <button
                            type="button"
                            data-ui="error-restore"
                            onClick={() => {
                              const failed = turnError;
                              if (failed.attachment && attachmentRef.current) {
                                say('输入栏里已经有一张图了，先发出去或移除它，再放回这条。');
                                return;
                              }
                              const next = withFailedText(draftTextRef.current, failed.rawInput);
                              draftTextRef.current = next;
                              setDraftText(next);
                              putDraft(conversationIdRef.current, next);
                              putFailedText(conversationIdRef.current, null);
                              if (failed.attachment) {
                                setImage(failed.attachment, failed.attachedAt);
                              }
                              setTurnError(null);
                              window.requestAnimationFrame(() => inputRef.current?.focus());
                            }}
                            className="apple-btn-secondary inline-flex items-center gap-1 rounded-full px-3 py-1 text-[12px] font-medium"
                          >
                            <Pencil className="h-3 w-3" />
                            <span>放回输入栏修改</span>
                          </button>
                          {diagnosis.openCloudSettings && (
                            <button
                              type="button"
                              data-ui="error-open-cloud"
                              onClick={() => showPanel('settings', 'cloud')}
                              className="apple-btn-secondary inline-flex items-center gap-1 rounded-full px-3 py-1 text-[12px] font-medium"
                            >
                              <Settings className="h-3 w-3" />
                              <span>打开「设置 → 模型」</span>
                            </button>
                          )}
                        </div>
                      </>
                    );
                  })()}
                </div>
              </article>
            </>
          )}
        </div>

        {/* -------- 底部悬浮输入区 -------- */}
        <form
          data-ui="compose"
          onSubmit={(e) => {
            e.preventDefault();
            void submit();
          }}
          className="xchat-compose shrink-0 px-3.5 pb-3 pt-1"
        >
          {remembered.length > 0 && (
            <div
              data-ui="notice"
              className="mb-2 flex items-center justify-between gap-2 rounded-[12px] border px-3 py-1.5 text-[12px]"
              style={{
                borderColor: 'var(--border-subtle)',
                background: 'var(--accent-soft)',
                color: 'var(--text-primary)',
              }}
            >
              <span className="min-w-0 truncate">
                {'已记住 · ' + remembered.map((m) => m.text).join('、')}
              </span>
              <button
                type="button"
                data-ui="undo"
                disabled={undoBusy}
                onClick={() => void handleUndoMemories()}
                className="inline-flex shrink-0 items-center gap-1 rounded-[8px] px-2 py-0.5 text-[12px] font-medium"
                style={{ color: 'var(--accent-text)' }}
              >
                <Undo2 className="h-3 w-3" />
                <span>撤销记忆</span>
              </button>
            </div>
          )}

          {!cloud.chat_configured && ready && messages.length > 0 && (
            <div
              data-ui="connect-notice"
              className="mb-2 flex items-center justify-between gap-2 rounded-[12px] border px-3 py-1.5 text-[12px]"
              style={{
                borderColor: 'var(--border-subtle)',
                background: 'var(--accent-soft)',
                color: 'var(--text-primary)',
              }}
            >
              <span className="min-w-0">还没填 API Key，小黑现在回不了消息。</span>
              <button
                type="button"
                data-action="connect-cloud"
                onClick={() => showPanel('settings', 'cloud')}
                className="shrink-0 rounded-[8px] px-2 py-0.5 text-[12px] font-medium"
                style={{ color: 'var(--accent-text)' }}
              >
                去填写
              </button>
            </div>
          )}

          <div
            className="rounded-[16px] border p-2.5 transition-shadow"
            style={{
              background: 'var(--bg-surface)',
              borderColor: 'var(--border-subtle)',
              boxShadow: 'var(--shadow-sm)',
            }}
          >
            {attachment && (
              <div
                data-ui="attachment"
                className="mb-2 flex items-center justify-between gap-2.5 rounded-[12px] border p-2"
                style={{ borderColor: 'var(--border-subtle)', background: 'var(--bg-canvas)' }}
              >
                <div className="flex min-w-0 items-center gap-2.5">
                  <img
                    data-ui="image"
                    src={attachment.image}
                    alt={
                      attachment.width && attachment.height
                        ? `待发送截图，${attachment.width} × ${attachment.height}`
                        : '待发送的截图'
                    }
                    className="h-12 w-16 shrink-0 rounded-[8px] border object-cover"
                    style={{ borderColor: 'var(--border-subtle)' }}
                  />
                  <div className="min-w-0">
                    <div className="truncate text-[12px] font-medium">
                      {attachment.width && attachment.height
                        ? `桌面截图 ${attachment.width} × ${attachment.height}`
                        : '待发送截图'}
                    </div>
                    {showVisionHint && (
                      <span
                        data-ui="vision"
                        className="block truncate text-[11px]"
                        style={{ color: 'var(--accent-text)' }}
                      >
                        截图会发给云端模型看
                      </span>
                    )}
                  </div>
                </div>
                <button
                  type="button"
                  data-ui="remove-image"
                  onClick={clearImage}
                  aria-label="移除截图"
                  className="apple-btn-secondary inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-full"
                >
                  <X className="h-3.5 w-3.5" />
                </button>
              </div>
            )}

            <textarea
              ref={inputRef}
              data-ui="text"
              rows={2}
              maxLength={MAX_INPUT_CHARS}
              readOnly={loading}
              value={draftText}
              aria-label="给小黑的消息"
              placeholder={activeTurn ? '小黑回答中，可提前输入下一条…' : '想和小黑说什么？（支持粘贴图片）'}
              onPaste={(e) => {
                const items = Array.from(e.clipboardData?.items ?? []);
                const imgItem = items.find((item) => item.type.startsWith('image/'));
                const file = imgItem?.getAsFile();
                if (file) {
                  e.preventDefault();
                  handleImageFile(file);
                  return;
                }
                // 放不下的长文本交给 pasteText：它会说明截掉了多少，而不是让输入框悄悄截断
                const text = e.clipboardData?.getData('text/plain') ?? '';
                const el = e.currentTarget;
                const selected = (el.selectionEnd ?? 0) - (el.selectionStart ?? 0);
                if (text && el.value.length - selected + text.length > MAX_INPUT_CHARS) {
                  e.preventDefault();
                  pasteText(text);
                }
              }}
              onChange={(e) => {
                const next = e.target.value;
                draftTextRef.current = next;
                setDraftText(next);
                putDraft(conversationIdRef.current, next);
                if (canRetry) {
                  // “重试”按钮随改字消失，那句“可以编辑后重试”的提示也一起收掉
                  setCanRetry(false);
                  say('');
                }
                // 发送失败的卡片不跟着收：没发出去的那句话只在卡片里，收掉就找不回来了
              }}
              onKeyDown={(e) => {
                if (
                  e.key === 'Enter' &&
                  !e.shiftKey &&
                  !e.nativeEvent.isComposing &&
                  e.keyCode !== 229
                ) {
                  e.preventDefault();
                  void submit();
                }
              }}
              className="apple-scroll w-full resize-none bg-transparent px-1.5 py-1 text-[14px] leading-relaxed focus:outline-none"
            />
            <input
              ref={fileInputRef}
              type="file"
              accept="image/png,image/jpeg,image/webp"
              className="hidden"
              onChange={(e) => {
                const file = e.target.files?.[0];
                e.target.value = '';
                if (file) handleImageFile(file);
              }}
            />

            <div className="xchat-actions mt-1.5 flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-1.5">
                <button
                  type="button"
                  data-ui="deep"
                  aria-pressed={deepThink}
                  disabled={Boolean(activeTurn)}
                  title={
                    deepThink
                      ? '下一条会先想清楚再回答，会慢一些；回答完会自动关掉'
                      : '打开后下一条会先想清楚再回答，会慢一些；只管这一条'
                  }
                  onClick={() => setDeepThink((v) => !v)}
                  className="inline-flex h-7 items-center gap-1 whitespace-nowrap rounded-full border px-2.5 text-[12px] font-medium transition-colors disabled:opacity-50"
                  style={{
                    borderColor: deepThink ? 'var(--accent)' : 'var(--border-subtle)',
                    background: deepThink ? 'var(--accent-soft)' : 'transparent',
                    color: deepThink ? 'var(--accent-text)' : 'var(--text-secondary)',
                  }}
                >
                  <Brain className="h-3.5 w-3.5" />
                  <span>深度思考</span>
                </button>

                <div
                  ref={toolsPopoverRef}
                  className="xchat-tools relative"
                  onKeyDown={(e) => {
                    // 键盘用户按 Esc 收起菜单，焦点回到“添加内容”按钮，不会掉到页面开头
                    if (e.key === 'Escape' && toolsOpen) {
                      e.preventDefault();
                      e.stopPropagation();
                      setToolsOpen(false);
                      toolsTriggerRef.current?.focus();
                    }
                  }}
                >
                  <button
                    ref={toolsTriggerRef}
                    type="button"
                    aria-expanded={toolsOpen}
                    onClick={() => setToolsOpen((v) => !v)}
                    className="apple-btn-secondary inline-flex h-7 items-center gap-1 whitespace-nowrap rounded-full px-2.5 text-[12px] font-medium"
                  >
                    <ImagePlus className="h-3.5 w-3.5" />
                    <span>添加内容</span>
                  </button>

                  {toolsOpen && (
                    <div
                      className="apple-animate-sheet absolute bottom-9 left-0 z-20 flex w-44 flex-col gap-1 rounded-[12px] border p-1.5"
                      style={{
                        background: 'var(--bg-surface)',
                        borderColor: 'var(--border-subtle)',
                        boxShadow: 'var(--shadow-lg)',
                      }}
                    >
                      <button
                        type="button"
                        data-ui="paste"
                        title={shortcuts.clipboard || '剪贴板'}
                        onClick={() => {
                          setToolsOpen(false);
                          void readClipboard();
                        }}
                        className="flex items-center gap-2 rounded-[8px] px-2.5 py-1.5 text-left text-[13px] transition-colors hover:bg-[var(--bg-subtle)]"
                      >
                        <ClipboardPaste className="h-3.5 w-3.5" />
                        <span>剪贴板</span>
                      </button>
                      <button
                        type="button"
                        data-ui="pick-image"
                        onClick={() => {
                          setToolsOpen(false);
                          fileInputRef.current?.click();
                        }}
                        className="flex items-center gap-2 rounded-[8px] px-2.5 py-1.5 text-left text-[13px] transition-colors hover:bg-[var(--bg-subtle)]"
                      >
                        <Image className="h-3.5 w-3.5" />
                        <span>选择本地图片</span>
                      </button>
                      <button
                        type="button"
                        data-ui="capture-active"
                        onClick={() => {
                          setToolsOpen(false);
                          const gen = imageGenerationRef.current;
                          void invoke<Attachment>('cmd_capture_desktop', {
                            target: { kind: 'active_window' },
                          })
                            .then((img) => {
                              if (gen === imageGenerationRef.current && !disposedRef.current) {
                                setImage(img);
                              }
                            })
                            .catch(say);
                        }}
                        className="flex items-center gap-2 rounded-[8px] px-2.5 py-1.5 text-left text-[13px] transition-colors hover:bg-[var(--bg-subtle)]"
                      >
                        <Camera className="h-3.5 w-3.5" />
                        <span>截取活动窗口</span>
                      </button>
                      <button
                        type="button"
                        data-ui="select"
                        disabled={!options.selectRegion}
                        title={shortcuts.capture || '框选截图'}
                        onClick={() => {
                          setToolsOpen(false);
                          void Promise.resolve().then(options.selectRegion).catch(say);
                        }}
                        className="flex items-center gap-2 rounded-[8px] px-2.5 py-1.5 text-left text-[13px] transition-colors hover:bg-[var(--bg-subtle)] disabled:opacity-45"
                      >
                        <Crop className="h-3.5 w-3.5" />
                        <span>框选截图</span>
                      </button>
                    </div>
                  )}
                </div>
              </div>

              <div className="ml-auto flex items-center gap-1.5">
                {canRetry && !activeTurn && (
                  <button
                    type="button"
                    data-ui="retry"
                    onClick={() => void submit()}
                    className="apple-btn-secondary inline-flex h-7 items-center gap-1 whitespace-nowrap rounded-full px-2.5 text-[12px] font-medium"
                  >
                    <RotateCw className="h-3 w-3" />
                    <span>重试</span>
                  </button>
                )}

                {activeTurn ? (
                  <button
                    type="button"
                    data-ui="stop"
                    onClick={() => {
                      const stopped = activeTurnRef.current;
                      if (!stopped) return; // 回复刚好在这一刻回来了，没有可停的
                      // 回答中已经提前写了下一条时，原来那条（连同它的截图）不会放回输入栏；
                      // 这时不能给“重试”，否则点了发出去的是后来写的那条
                      const keptNextDraft = !cancelActiveTurn();
                      // 保留已流出的半截回复，供用户参考；不会写入历史
                      if (stopped.speechText || stopped.reasoningText) {
                        setStoppedTurn({
                          userText: stopped.userText,
                          speechText: stopped.speechText,
                          reasoningText: stopped.reasoningText,
                        });
                      }
                      if (keptNextDraft) {
                        say('已停止。输入栏里是你后来写的那条，原来那条没有放回去。');
                        setCanRetry(false);
                      } else {
                        say('已停止，你可以编辑消息后重试。');
                        setCanRetry(true);
                      }
                    }}
                    className="inline-flex h-8 items-center gap-1 whitespace-nowrap rounded-full px-3 text-[13px] font-medium"
                    style={{ background: 'var(--danger-soft)', color: 'var(--danger)' }}
                  >
                    <Square className="h-3 w-3" />
                    <span>停止</span>
                  </button>
                ) : (
                  <button
                    type="submit"
                    disabled={sendDisabled}
                    title={!cloud.chat_configured && ready ? '先在「设置 → 模型」填好 API Key 才能发送' : undefined}
                    className="apple-btn-primary xchat-send inline-flex h-8 items-center gap-1 whitespace-nowrap rounded-full px-3.5 text-[13px] font-medium"
                  >
                    <ArrowUp className="h-3.5 w-3.5" />
                    <span>发送</span>
                  </button>
                )}
              </div>
            </div>
          </div>

          <p
            data-ui="status"
            role="status"
            // 不截成省略号：提示里常有“按 Ctrl+C”“去设置 → 模型”这类要看全的话，窄窗口下折成两行
            className="mt-1.5 min-h-[16px] break-words px-1 text-[12px] leading-snug"
            style={{ color: !statusMsg && draftTooLong ? 'var(--danger)' : 'var(--text-tertiary)' }}
          >
            {statusMsg || draftTooLong}
          </p>
        </form>
      </main>

      {/* -------- 弹层与抽屉 -------- */}
      <HistoryDrawer
        open={openPanel === 'history'}
        conversations={conversations}
        activeId={conversationId}
        onClose={closePanel}
        onNew={handleNewConversation}
        onSelect={(targetId) => {
          setOpenPanel(null);
          // 点的就是正在看的这个对话：只收起抽屉。以前会重新加载，顺手把小黑正在说的回答停掉
          if (targetId === conversationIdRef.current && !loadingRef.current) return;
          void chooseConversation(targetId);
        }}
        onSearch={searchConversations}
        onRename={renameConversationById}
        onDelete={deleteConversationById}
      />

      <WatchSheet
        open={openPanel === 'watch'}
        presence={presence}
        onClose={closePanel}
        onPresenceUpdate={handlePresenceUpdate}
        cloudReady={cloud.chat_configured}
        onOpenCloudSettings={() => showPanel('settings', 'cloud')}
        onContinueInChat={(summary) => {
          const next = draftTextRef.current ? `${draftTextRef.current}\n${summary}` : summary;
          draftTextRef.current = next;
          setDraftText(next);
          putDraft(conversationIdRef.current, next);
          window.requestAnimationFrame(() => inputRef.current?.focus());
        }}
      />

      <SettingsSheet
        open={openPanel === 'settings'}
        activeTab={settingsTab}
        onTabChange={setSettingsTab}
        cloud={cloud}
        onCloudChange={setCloud}
        presence={presence}
        onPresenceUpdate={handlePresenceUpdate}
        shortcuts={shortcuts}
        onShortcutsUpdate={setShortcuts}
        memoryRefreshToken={memoryRefreshToken}
        onClose={closePanel}
        onOpenOnboarding={() => showPanel('onboarding')}
      />

      <OnboardingSheet
        open={openPanel === 'onboarding'}
        onClose={closePanel}
        onOpenCloudSettings={() => showPanel('settings', 'cloud')}
        shortcuts={shortcuts}
        cloudReady={cloud.chat_configured}
      />

      <ReminderSheet open={openPanel === 'reminder'} onClose={closePanel} />
    </div>
  );
};

export function mountChatWindow(container: HTMLElement, options: ChatWindowOptions = {}): () => void {
  const root = createRoot(container);
  let cleanup: () => void = () => {};

  root.render(
    <ChatWindowApp
      options={options}
      registerCleanup={(fn) => {
        cleanup = fn;
      }}
    />
  );

  return () => {
    cleanup();
    root.unmount();
    container.replaceChildren();
  };
}
