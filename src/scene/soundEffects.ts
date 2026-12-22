import { readLocal, writeLocal } from '../ui/localPreferences';

export const SOUND_MUTED_STORAGE_KEY = 'xiaohei.sound.muted';

export type InteractionSoundKind = 'greet' | 'pet' | 'portal' | 'bonk';

/**
 * 每种音效在设置说明里的叫法。用 Record 写死所有种类：以后再加一种音效，
 * 这里不补上就过不了类型检查，设置页的说明也就不会再漏写。
 */
export const INTERACTION_SOUND_LABELS: Record<InteractionSoundKind, string> = {
  greet: '打招呼',
  pet: '摸头',
  portal: '传送门',
  bonk: '摔晕时的“咚”',
};

/** 设置页“交互轻音效”开关的说明文字。 */
export function interactionSoundDescription(): string {
  return `${Object.values(INTERACTION_SOUND_LABELS).join('、')}时播放很轻的短音效`;
}

const MIN_INTERVAL_MS: Record<InteractionSoundKind, number> = {
  greet: 180,
  pet: 450,
  portal: 280,
  bonk: 700,
};

/** 挂起的音频恢复得太慢时就放弃这次音效（毫秒）。 */
const STALE_SOUND_MS = 400;

/**
 * 这么久没有新音效就把 AudioContext 挂起。它只要在运行，即使没声音，
 * 音频线程和声卡也一直醒着，笔记本会白白耗电。
 */
const IDLE_SUSPEND_MS = 8_000;
/** 音量包络从“现在”往后挪一点点再开始，免得开头被音频线程错过而“啪”一声 */
const LOOKAHEAD_SEC = 0.01;

let audioContext: AudioContext | null = null;
let idleTimer: ReturnType<typeof setTimeout> | undefined;
/** 已经要求挂起。挂起是异步的，这期间 state 仍是 running，直接排音会等到下次恢复才冒出来 */
let suspendRequested = false;
const lastPlayedAt: Partial<Record<InteractionSoundKind, number>> = {};

type AudioContextCtor = typeof AudioContext;

function getAudioContextConstructor(): AudioContextCtor | undefined {
  if (typeof window === 'undefined') {
    return undefined;
  }
  const win = window as Window & {
    AudioContext?: AudioContextCtor;
    webkitAudioContext?: AudioContextCtor;
  };
  return win.AudioContext ?? win.webkitAudioContext;
}

function getOrCreateContext(): AudioContext | null {
  if (audioContext && audioContext.state !== 'closed') {
    return audioContext;
  }
  const Ctor = getAudioContextConstructor();
  if (!Ctor) {
    return null;
  }
  try {
    audioContext = new Ctor();
    return audioContext;
  } catch {
    return null;
  }
}

function suspendWhenIdle(ctx: AudioContext): void {
  clearTimeout(idleTimer);
  idleTimer = setTimeout(() => {
    if (ctx !== audioContext || ctx.state !== 'running' || typeof ctx.suspend !== 'function') {
      return;
    }
    suspendRequested = true;
    void ctx.suspend().catch(() => undefined);
  }, IDLE_SUSPEND_MS);
}

function resumeContext(ctx: AudioContext): Promise<void> {
  suspendRequested = false;
  return ctx.resume();
}

function needsResume(ctx: AudioContext): boolean {
  return (ctx.state === 'suspended' || suspendRequested) && typeof ctx.resume === 'function';
}

/**
 * 桌宠窗口现在该不该出这种声音：藏起来时一律不响；全屏时缩在角落，
 * 只有用户自己点它、摸它才响，它自己走动的传送门和落地声不打扰。
 */
export function mayPlayPetSound(
  kind: InteractionSoundKind,
  state: { hidden: boolean; cornerMini: boolean },
): boolean {
  if (state.hidden) return false;
  return !(state.cornerMini && (kind === 'portal' || kind === 'bonk'));
}

export function isSoundMuted(): boolean {
  return readLocal(SOUND_MUTED_STORAGE_KEY) === 'true';
}

export function setSoundMuted(muted: boolean): void {
  writeLocal(SOUND_MUTED_STORAGE_KEY, muted ? 'true' : 'false');
}

function scheduleTone(
  ctx: AudioContext,
  startTime: number,
  durationSec: number,
  fromHz: number,
  toHz: number,
  peakGain: number,
  type: OscillatorType = 'sine'
): void {
  const osc = ctx.createOscillator();
  const gain = ctx.createGain();
  osc.type = type;
  osc.frequency.setValueAtTime(fromHz, startTime);
  if (toHz !== fromHz) {
    osc.frequency.exponentialRampToValueAtTime(Math.max(20, toHz), startTime + durationSec);
  }

  gain.gain.setValueAtTime(0.0001, startTime);
  gain.gain.linearRampToValueAtTime(peakGain, startTime + Math.min(0.014, durationSec * 0.25));
  gain.gain.exponentialRampToValueAtTime(0.0001, startTime + durationSec);

  osc.connect(gain);
  gain.connect(ctx.destination);
  osc.onended = () => {
    osc.disconnect();
    gain.disconnect();
  };
  osc.start(startTime);
  osc.stop(startTime + durationSec + 0.005);
}

/**
 * 播放克制的 Web Audio 合成短音效，静音或无音频上下文时安全跳过。
 */
export function playInteractionSound(kind: InteractionSoundKind): boolean {
  if (isSoundMuted()) {
    return false;
  }
  const nowMs = typeof performance !== 'undefined' ? performance.now() : Date.now();
  const previous = lastPlayedAt[kind];
  if (previous !== undefined && nowMs - previous < MIN_INTERVAL_MS[kind]) {
    return false;
  }

  const ctx = getOrCreateContext();
  if (!ctx) {
    return false;
  }

  try {
    lastPlayedAt[kind] = nowMs;
    suspendWhenIdle(ctx);
    if (needsResume(ctx)) {
      // WebView 还没被点过时 AudioContext 会被挂起。等它恢复了再排音，
      // 恢复太慢（超过 STALE_SOUND_MS）就不播了，免得过一会儿冒出一声不相干的音效。
      const askedAt = Date.now();
      void resumeContext(ctx)
        .then(() => {
          if (ctx.state === 'running' && !isSoundMuted() && Date.now() - askedAt <= STALE_SOUND_MS) {
            scheduleKind(ctx, kind);
          }
        })
        .catch(() => undefined);
      return true;
    }
    scheduleKind(ctx, kind);
    return true;
  } catch {
    return false;
  }
}

function scheduleKind(ctx: AudioContext, kind: InteractionSoundKind): void {
  const base = ctx.currentTime + LOOKAHEAD_SEC;
  if (kind === 'greet') {
    scheduleTone(ctx, base, 0.065, 1046.5, 1174.66, 0.036, 'sine');
    scheduleTone(ctx, base + 0.055, 0.085, 1318.51, 1318.51, 0.032, 'sine');
  } else if (kind === 'pet') {
    scheduleTone(ctx, base, 0.08, 392.0, 440.0, 0.028, 'triangle');
    scheduleTone(ctx, base + 0.06, 0.095, 493.88, 523.25, 0.024, 'sine');
  } else if (kind === 'bonk') {
    // 摔狠了：一声闷闷的“咚”，接一个往下滑的小“啵～”，音量比其他音效更轻
    scheduleTone(ctx, base, 0.11, 180.0, 70.0, 0.045, 'sine');
    scheduleTone(ctx, base + 0.08, 0.22, 660.0, 330.0, 0.018, 'triangle');
  } else {
    scheduleTone(ctx, base, 0.14, 320.0, 640.0, 0.032, 'sine');
    scheduleTone(ctx, base + 0.09, 0.13, 640.0, 440.0, 0.024, 'triangle');
  }
}

/**
 * 在用户第一次按下鼠标时调用：趁这次手势把 AudioContext 建好并恢复，
 * 后面的传送门、摔晕等不是由点击直接触发的音效也能正常出声。
 */
export function primeSoundEffects(): void {
  if (isSoundMuted()) return;
  const ctx = getOrCreateContext();
  if (!ctx) return;
  suspendWhenIdle(ctx);
  if (needsResume(ctx)) {
    void resumeContext(ctx).catch(() => undefined);
  }
}

export function disposeSoundEffects(): void {
  clearTimeout(idleTimer);
  suspendRequested = false;
  lastPlayedAt.greet = undefined;
  lastPlayedAt.pet = undefined;
  lastPlayedAt.portal = undefined;
  lastPlayedAt.bonk = undefined;
  if (!audioContext) {
    return;
  }
  const current = audioContext;
  audioContext = null;
  try {
    if (current.state !== 'closed' && typeof current.close === 'function') {
      void current.close().catch(() => undefined);
    }
  } catch {
    // 忽略关闭音频上下文时的环境异常
  }
}
