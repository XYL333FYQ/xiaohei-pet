/**
 * 可选的浏览器本地语音朗读（TTS）与口型权重驱动模块。
 * 默认严格关闭；仅当用户主动在设置中开启后，才会调用 Web Speech API 朗读气泡文本。
 */

export const TTS_STORAGE_KEY = 'xiaohei.tts.enabled';

const MAX_TTS_CHARS = 160;
const MAX_LIP_WEIGHT = 0.85;
/** 一次交给语音引擎的字数。一口气念太长时 Chromium 会在十几秒处卡住，按句子分开念就没事 */
const CHUNK_CHARS = 48;
/** Chromium 刚 cancel 完马上 speak，新的一句常被一起取消掉，隔一小会儿再念 */
const CANCEL_SETTLE_MS = 90;
/** 语音列表是后台慢慢加载的，第一次可能是空的：最多等这么久 */
const VOICE_WAIT_MS = 1_200;
/** 交给引擎后这么久还没出声，就当这台电脑念不了 */
const START_TIMEOUT_MS = 5_000;
/** 开口以后，按每个字最多这么久估算；到点还没回“念完了”就不再等 */
const MAX_MS_PER_CHAR = 350;

interface ActiveSpeechSession {
  cancel: () => void;
}

let activeSession: ActiveSpeechSession | null = null;

/** 朗读是否还在进行（念完、出错或被取消后为 false）。 */
export function isTtsSpeaking(): boolean {
  return activeSession !== null;
}

function readStorageFlag(key: string): boolean {
  try {
    if (typeof window === 'undefined' || !window.localStorage) {
      return false;
    }
    return window.localStorage.getItem(key) === 'true';
  } catch {
    return false;
  }
}

export function isTtsEnabled(): boolean {
  return readStorageFlag(TTS_STORAGE_KEY);
}

export function setTtsEnabled(enabled: boolean): void {
  try {
    if (typeof window === 'undefined' || !window.localStorage) {
      return;
    }
    window.localStorage.setItem(TTS_STORAGE_KEY, enabled ? 'true' : 'false');
  } catch {
    // 忽略隐私模式或受限存储异常
  }
  if (!enabled) {
    stopSpeechSynthesis();
  }
}

export function isTtsSupported(): boolean {
  return (
    typeof window !== 'undefined' &&
    'speechSynthesis' in window &&
    typeof SpeechSynthesisUtterance !== 'undefined'
  );
}

export function sanitizeSpeechText(raw: string): string {
  const collapsed = raw
    // 链接只念文字，网址和表情符号不念（语音引擎会逐个字母或读出表情名字）
    .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/https?:\/\/\S+/gi, ' ')
    .replace(/[\p{Extended_Pictographic}\u{FE0F}\u{200D}]/gu, ' ')
    .replace(/[`*_~>#]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!collapsed) {
    return '';
  }
  const chars = Array.from(collapsed);
  if (chars.length <= MAX_TTS_CHARS) {
    return collapsed;
  }
  // 太长只念前面一部分，停在一句话的结尾，不在半个词上断掉
  const head = chars.slice(0, MAX_TTS_CHARS);
  for (const marks of ['。！？!?；;', '，,、 ']) {
    let at = head.length - 1;
    while (at >= 0 && !marks.includes(head[at])) at -= 1;
    if (at >= MAX_TTS_CHARS / 2) {
      return head.slice(0, at + 1).join('').trim();
    }
  }
  return head.join('');
}

/** 按句子切成小段；只有标点、没有字的段落不念（有的引擎对空句子不回“念完了”）。 */
export function splitSpeech(text: string): string[] {
  const out: string[] = [];
  let current = '';
  const push = (piece: string): void => {
    if (current && Array.from(current).length + Array.from(piece).length > CHUNK_CHARS) {
      out.push(current);
      current = '';
    }
    current += piece;
  };
  for (const sentence of text.match(/[^。！？!?；;…]+[。！？!?；;…]*|[。！？!?；;…]+/gu) ?? []) {
    if (Array.from(sentence).length <= CHUNK_CHARS) {
      push(sentence);
      continue;
    }
    for (const clause of sentence.match(/[^，,、：]+[，,、：]*|[，,、：]+/gu) ?? []) {
      const chars = Array.from(clause);
      for (let i = 0; i < chars.length; i += CHUNK_CHARS) {
        push(chars.slice(i, i + CHUNK_CHARS).join(''));
      }
    }
  }
  out.push(current);
  return out.map((c) => c.trim()).filter((c) => /[\p{L}\p{N}]/u.test(c));
}

type VoiceInfo = Pick<SpeechSynthesisVoice, 'name' | 'lang'> & { localService?: boolean };

/** 越大越合适；0 表示不是中文。小黑说的是普通话，粤语、方言和台湾语音只在没别的可选时才用。 */
function rankVoice(voice: VoiceInfo): number {
  const lang = voice.lang.toLowerCase().replace(/_/g, '-');
  if (!/^(zh|cmn|yue|wuu)(-|$)/.test(lang)) {
    return 0;
  }
  let score = 40;
  if (/^(yue|wuu)|-(hk|mo|yue)\b/.test(lang) || /cantonese|粤|粵/i.test(voice.name)) {
    score = 10;
  } else if (/-(tw|hant)\b/.test(lang)) {
    score = 20;
  } else if (/-cn-[a-z]/.test(lang)) {
    // zh-CN-liaoning、zh-CN-shaanxi 这类是方言
    score = 30;
  } else if (/-cn$/.test(lang)) {
    score = 50;
  }
  // 设置里写的是“用电脑自带的声音”：同样是普通话时，先用不联网的
  if (voice.localService !== false) {
    score += 5;
  }
  if (/xiaoxiao|xiaoyi/i.test(voice.name)) {
    score += 2;
  } else if (/huihui|yaoyao/i.test(voice.name)) {
    score += 1;
  }
  return score;
}

/** 从系统语音里挑最适合小黑的一个；没有中文语音时返回 null。 */
export function pickChineseVoice<T extends VoiceInfo>(voices: readonly T[]): T | null {
  let best: T | null = null;
  let bestScore = 0;
  for (const voice of voices) {
    const score = rankVoice(voice);
    if (score > bestScore) {
      best = voice;
      bestScore = score;
    }
  }
  return best;
}

function listVoices(): SpeechSynthesisVoice[] {
  try {
    return isTtsSupported() ? window.speechSynthesis.getVoices() ?? [] : [];
  } catch {
    return [];
  }
}

/** 这台电脑确定没装中文语音（列表还没加载出来时不算）。 */
export function lacksChineseVoice(): boolean {
  const voices = listVoices();
  return voices.length > 0 && !pickChineseVoice(voices);
}

/** 语音列表加载好、或装了新语音时通知；返回取消订阅。 */
export function onVoicesChanged(listener: () => void): () => void {
  const synth = isTtsSupported() ? window.speechSynthesis : undefined;
  synth?.addEventListener?.('voiceschanged', listener);
  return () => synth?.removeEventListener?.('voiceschanged', listener);
}

/**
 * 桌宠窗口用：朗读开关是在聊天窗口里改的，那边停不掉这边正在念的话。
 * 收到“开关关了”就马上闭嘴；开着时先把语音列表加载起来，第一句就能选对声音。
 */
export function followTtsSetting(signal: AbortSignal): void {
  const apply = (): void => {
    if (isTtsEnabled()) {
      listVoices();
    } else {
      stopSpeechSynthesis();
    }
  };
  if (isTtsEnabled()) {
    listVoices();
  }
  window.addEventListener(
    'storage',
    (event) => {
      if (event.key === TTS_STORAGE_KEY || event.key === null) {
        apply();
      }
    },
    { signal },
  );
}

let lastCancelAt = Number.NEGATIVE_INFINITY;

function cancelSynth(): void {
  try {
    const synth = window.speechSynthesis;
    if (synth.speaking || synth.pending) {
      lastCancelAt = Date.now();
    }
    synth.cancel();
  } catch {
    // 忽略清理异常
  }
}

export function stopSpeechSynthesis(onWeight?: (weight?: number) => void): void {
  if (activeSession) {
    const session = activeSession;
    activeSession = null;
    session.cancel();
  } else if (isTtsSupported() && (window.speechSynthesis.speaking || window.speechSynthesis.pending)) {
    cancelSynth();
  }
  onWeight?.(undefined);
}

/**
 * 朗读气泡文本并输出随语音波动的嘴部开合权重（范围 [0, 0.85]）。
 * 真正出声时嘴才动，等引擎准备、两句之间停顿时闭着。
 * 念完、念不了、被取消时都会调用 onWeight(undefined)，将口型交还给内部状态机。
 */
export function speakWithLipSync(
  text: string,
  onWeight: (weight?: number) => void,
): () => void {
  stopSpeechSynthesis(onWeight);

  if (!isTtsEnabled() || !isTtsSupported()) {
    return () => {};
  }

  const chunks = splitSpeech(sanitizeSpeechText(text));
  if (chunks.length === 0) {
    return () => {};
  }

  const synth = window.speechSynthesis;
  let disposed = false;
  let talking = false;
  let pulseBoost = 0.45;
  let phase = 0;
  let voice: SpeechSynthesisVoice | null = null;
  // 一直留着引用：Chromium 会把没人引用的 utterance 回收掉，onend 就再也不来了
  let current: SpeechSynthesisUtterance | null = null;
  let retried = false;
  let step: ReturnType<typeof setTimeout> | undefined;
  let stopWaiting: (() => void) | undefined;

  const later = (ms: number, run: () => void): void => {
    globalThis.clearTimeout(step);
    step = globalThis.setTimeout(run, ms);
  };

  const timer = globalThis.setInterval(() => {
    if (disposed || !talking) {
      return;
    }
    phase += 0.38;
    pulseBoost = Math.max(0.18, pulseBoost * 0.84);
    const wave = 0.24 + 0.22 * Math.sin(phase) + 0.1 * Math.cos(phase * 1.9);
    const weight = Math.max(0.06, Math.min(MAX_LIP_WEIGHT, wave + pulseBoost * 0.45));
    onWeight(weight);
  }, 55);

  const cleanup = (cancel: boolean): void => {
    if (disposed) {
      return;
    }
    disposed = true;
    current = null;
    globalThis.clearInterval(timer);
    globalThis.clearTimeout(step);
    stopWaiting?.();
    if (activeSession?.cancel === sessionCancel) {
      activeSession = null;
    }
    if (cancel) {
      cancelSynth();
    }
    onWeight(undefined);
  };

  const sessionCancel = (): void => cleanup(true);
  activeSession = { cancel: sessionCancel };

  const speakChunk = (index: number): void => {
    if (disposed) {
      return;
    }
    const words = chunks[index];
    if (words === undefined) {
      cleanup(false);
      return;
    }
    try {
      const utterance = new SpeechSynthesisUtterance(words);
      current = utterance;
      utterance.lang = voice?.lang ?? 'zh-CN';
      utterance.rate = 1.04;
      utterance.pitch = 1.06;
      if (voice) {
        utterance.voice = voice;
      }
      const started = (): void => {
        if (disposed || current !== utterance || talking) {
          return;
        }
        talking = true;
        // onend 偶尔永远不来：到点就收，嘴不会一直动、气泡也不会一直挂着
        later(Array.from(words).length * MAX_MS_PER_CHAR + 4_000, sessionCancel);
      };
      utterance.onstart = started;
      utterance.onboundary = () => {
        started();
        if (!disposed && current === utterance) {
          pulseBoost = 0.78;
        }
      };
      utterance.onend = () => {
        if (disposed || current !== utterance) {
          return;
        }
        talking = false;
        if (index + 1 < chunks.length) {
          onWeight(0);
        }
        speakChunk(index + 1);
      };
      utterance.onerror = (event) => {
        if (disposed || current !== utterance) {
          return;
        }
        // 还没开口就被“取消”：是上一句的 cancel 误伤，再试一次
        const reason = event?.error;
        if (!talking && !retried && (reason === 'canceled' || reason === 'interrupted')) {
          retried = true;
          later(CANCEL_SETTLE_MS * 2, () => speakChunk(index));
          return;
        }
        cleanup(true);
      };
      later(START_TIMEOUT_MS, () => {
        if (synth.speaking && !synth.pending) {
          started();
        } else {
          sessionCancel();
        }
      });
      if (synth.paused) {
        synth.resume();
      }
      synth.speak(utterance);
    } catch {
      cleanup(true);
    }
  };

  const begin = (): void => {
    if (disposed) {
      return;
    }
    stopWaiting?.();
    stopWaiting = undefined;
    const voices = listVoices();
    voice = pickChineseVoice(voices);
    if (voices.length > 0 && !voice) {
      // 没装中文语音：英文语音念中文只会漏字或乱读，干脆不念，气泡照常显示
      cleanup(false);
      return;
    }
    const settle = Math.min(CANCEL_SETTLE_MS, lastCancelAt + CANCEL_SETTLE_MS - Date.now());
    if (settle > 0) {
      later(settle, () => speakChunk(0));
    } else {
      speakChunk(0);
    }
  };

  onWeight(0);
  if (listVoices().length > 0) {
    begin();
  } else {
    stopWaiting = onVoicesChanged(begin);
    later(VOICE_WAIT_MS, begin);
  }

  return sessionCancel;
}
