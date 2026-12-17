/**
 * 可选的浏览器本地语音朗读（TTS）与口型权重驱动模块。
 * 默认严格关闭；仅当用户主动在设置中开启后，才会调用 Web Speech API 朗读气泡文本。
 */

export const TTS_STORAGE_KEY = 'xiaohei.tts.enabled';

const MAX_TTS_CHARS = 160;
const MAX_LIP_WEIGHT = 0.85;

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
  return Array.from(collapsed).slice(0, MAX_TTS_CHARS).join('');
}

function pickPreferredVoice(synth: SpeechSynthesis): SpeechSynthesisVoice | null {
  try {
    const voices = synth.getVoices();
    if (!voices || voices.length === 0) {
      return null;
    }
    const zhVoices = voices.filter((v) => v.lang.toLowerCase().startsWith('zh'));
    if (zhVoices.length === 0) {
      return null;
    }
    return (
      zhVoices.find((v) => /xiaoxiao|huihui|yaoyao|natural|zh-cn/i.test(`${v.name} ${v.lang}`)) ??
      zhVoices[0]
    );
  } catch {
    return null;
  }
}

export function stopSpeechSynthesis(onWeight?: (weight?: number) => void): void {
  if (activeSession) {
    const session = activeSession;
    activeSession = null;
    session.cancel();
  } else if (isTtsSupported()) {
    try {
      window.speechSynthesis.cancel();
    } catch {
      // 忽略异常
    }
  }
  onWeight?.(undefined);
}

/**
 * 朗读气泡文本并输出随语音波动的嘴部开合权重（范围 [0, 0.85]）。
 * 结束或取消时自动调用 onWeight(undefined)，将口型交还给内部状态机。
 */
export function speakWithLipSync(
  text: string,
  onWeight: (weight?: number) => void,
): () => void {
  stopSpeechSynthesis(onWeight);

  if (!isTtsEnabled() || !isTtsSupported()) {
    return () => {};
  }

  const clean = sanitizeSpeechText(text);
  if (!clean) {
    return () => {};
  }

  const synth = window.speechSynthesis;
  let disposed = false;
  let pulseBoost = 0.45;
  let phase = 0;

  const timer = globalThis.setInterval(() => {
    if (disposed) {
      return;
    }
    phase += 0.38;
    pulseBoost = Math.max(0.18, pulseBoost * 0.84);
    const wave = 0.24 + 0.22 * Math.sin(phase) + 0.1 * Math.cos(phase * 1.9);
    const weight = Math.max(0.06, Math.min(MAX_LIP_WEIGHT, wave + pulseBoost * 0.45));
    onWeight(weight);
  }, 55);

  const cleanup = (cancelSynth: boolean) => {
    if (disposed) {
      return;
    }
    disposed = true;
    globalThis.clearInterval(timer);
    if (activeSession?.cancel === sessionCancel) {
      activeSession = null;
    }
    if (cancelSynth) {
      try {
        synth.cancel();
      } catch {
        // 忽略清理异常
      }
    }
    onWeight(undefined);
  };

  const sessionCancel = () => cleanup(true);
  activeSession = { cancel: sessionCancel };

  try {
    synth.cancel();
    const utterance = new SpeechSynthesisUtterance(clean);
    utterance.lang = 'zh-CN';
    utterance.rate = 1.04;
    utterance.pitch = 1.06;
    const preferred = pickPreferredVoice(synth);
    if (preferred) {
      utterance.voice = preferred;
    }
    utterance.onboundary = () => {
      if (!disposed) {
        pulseBoost = 0.78;
      }
    };
    utterance.onend = () => cleanup(false);
    utterance.onerror = () => cleanup(false);
    synth.speak(utterance);
  } catch {
    cleanup(true);
    return () => {};
  }

  return sessionCancel;
}
