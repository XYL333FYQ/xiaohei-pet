import { invoke } from '@tauri-apps/api/core';
import { listen, type UnlistenFn } from '@tauri-apps/api/event';
import { MathUtils } from 'three';
import { DesktopMotionBridge, getDesktopScene, type DesktopPhase } from '../bridge/desktopBridge';
import { moveToTarget, stable } from './moveToTarget';
import { Choreography, parseMotionPlan } from './choreography';
import { CompanionController } from './companion';
import type { BoneController } from './boneController';
import type { FormCoordinator } from './formCoordinator';
import type { HeixiuEffect } from './heixiuEffect';
import type { PetFSM } from './petFSM';
import { isTtsSpeaking, speakWithLipSync, stopSpeechSynthesis } from './tts';
import { plainBubbleText } from './plainText';

export { plainBubbleText };
import type { BaseAnimType, PetPoseInput, HitboxRect, RigMotion } from '../types/protocol';

const ANIMATION: Partial<Record<DesktopPhase, BaseAnimType>> = {
  sit: 'sit', rise: 'idle', observe: 'idle', walk: 'walk', jump: 'jump', climb: 'climb', fall: 'fall', stumble: 'stumble', drag: 'drag',
};
const HEAD_OFFSET_PX = 190;
const MAX_BUBBLE_CHARS = 96;
// 朗读自己保证会结束（tts.ts 每一小段都有时限），这里只是最后一道保险。
// 最多念 160 个字，要三十多秒；以前只多留 20 秒，长一点的话会念到一半被掐断
const TTS_BUBBLE_GRACE_MS = 60_000;


interface DesktopMonitor {
  x: number;
  y: number;
  width: number;
  height: number;
  scale_factor: number;
}

function containsPoint(monitor: DesktopMonitor, x: number, y: number): boolean {
  return x >= monitor.x && x < monitor.x + monitor.width &&
    y >= monitor.y && y < monitor.y + monitor.height;
}

interface DirectorOptions {
  root: HTMLElement;
  pet: PetFSM;
  bones: BoneController;
  model: FormCoordinator;
  heixiu: HeixiuEffect;
  isAvailable(): boolean;
  onOpenChat?: () => Promise<unknown> | void;
  onHitboxChange?: () => void;
  /** 摔狠了落地时调用一次（播放音效等） */
  onHardLanding?: () => void;
  /** 坐下休息 / 起来了：托盘和右键菜单的那一项要跟着变 */
  onRestingChange?: (resting: boolean) => void;
}

/** 本地提醒：番茄钟、自定义提醒、久坐深夜关怀、整理文件的提示 */
interface LocalNotice {
  message: string;
  seconds: number;
  bypassQuiet: boolean;
  /** 用户自己定的事（番茄钟、自定义提醒）：没读完之前别的话不能把它顶掉 */
  important: boolean;
  /** 同一个 key 的只留最新一条（例如番茄钟：“专注到了”还没说，“休息结束”就来了） */
  key?: string;
  target: 'chat' | 'office';
  /** 排队的最晚时间（performance.now 毫秒），过了就不说了；没有表示一直留着 */
  expiresAt?: number;
  onShown?: () => void;
}

/** 普通提示碰上还没读完的重要提醒时，最多排队等这么久 */
const QUEUE_KEEP_SEC = 20;
const MAX_HELD_NOTICES = 8;

const BUBBLE_THEME_ID = 'xh-bubble-theme';

/**
 * 头顶气泡和办公徽章的配色：跟随系统浅色/深色（规范红线 4）。
 * 颜色放在 CSS 变量里，深色模式下整体换一套，不再固定白底。
 */
export function ensureBubbleTheme(): void {
  if (typeof document === 'undefined' || document.getElementById(BUBBLE_THEME_ID)) return;
  const style = document.createElement('style');
  style.id = BUBBLE_THEME_ID;
  style.textContent = `
    :root {
      --xh-bubble-text: #16222a;
      --xh-bubble-muted: #475569;
      --xh-bubble-bg: rgba(250, 252, 255, 0.92);
      --xh-bubble-border: rgba(15, 23, 42, 0.12);
      --xh-bubble-shadow: 0 8px 22px rgba(15, 23, 42, 0.14);
      --xh-bubble-accent: #0071e3;
      --xh-bubble-raised: #ffffff;
    }
    @media (prefers-color-scheme: dark) {
      :root {
        --xh-bubble-text: #f5f5f7;
        --xh-bubble-muted: #a1a1a6;
        --xh-bubble-bg: rgba(34, 34, 38, 0.9);
        --xh-bubble-border: rgba(255, 255, 255, 0.14);
        --xh-bubble-shadow: 0 10px 26px rgba(0, 0, 0, 0.5);
        --xh-bubble-accent: #0071e3;
        --xh-bubble-raised: rgba(255, 255, 255, 0.1);
      }
    }
  `;
  document.head.appendChild(style);
}

/**
 * 拖拽时身体像被拎着一样往速度反方向摆（脚落在后面），被甩出去或跳跃时顺着飞行方向微微前倾。
 * 返回绕屏幕法线的转角（弧度），正值为逆时针。
 */
export function dragTilt(phase: string, drift: number): number {
  const speed = Math.tanh(drift * 1.6);
  if (phase === 'drag') return 0.08 - 0.26 * speed;
  if (phase === 'fall' || phase === 'jump') return -0.12 * speed;
  return 0;
}

/** 落地冲击（0..1）达到这个值算“摔狠了”：眼睛转圈、耳朵耷拉一会儿 */
export const HARD_LANDING_IMPACT = 0.8;
/** 一句话至少留多久才读得完（秒） */
function readableSeconds(text: string): number {
  return Math.min(8, Math.max(1.8, Array.from(text).length * 0.075));
}

const DIZZY_MS = 1400;
/** 被拎起来时吃惊一下（头上冒“！？”）；短时间内反复拖不重复吃惊 */
const GRAB_SURPRISE_MS = 800;
const GRAB_SURPRISE_COOLDOWN_MS = 6000;

export class PetDirector {
  private readonly desktop = new DesktopMotionBridge();
  private readonly choreography: Choreography;
  private readonly companion: CompanionController;
  private readonly bubble = document.createElement('button');
  private readonly bubbleText = document.createElement('span');
  private readonly bubbleHint = document.createElement('span');
  private readonly officeBadge = document.createElement('button');
  private readonly officeDot = document.createElement('span');
  private readonly officeText = document.createElement('span');
  private readonly officePointer = document.createElement('span');
  private officeStatus = '';
  /** 点头顶气泡打开哪个窗口：平时是聊天；“文件那边要你确认/弄好了”这类提示点了应去整理文件窗口 */
  private bubbleTarget: 'chat' | 'office' = 'chat';
  private quiet = false;
  private resting = false;
  private corner = false;
  private thinkingActive = false;
  private motion: RigMotion = { progress: 0, seatSupport: null, airSpeed: 0, impact: 0, facing: 1 };
  private directTurn?: string;
  private pending?: { action: unknown; direct: boolean };
  private source: 'direct' | 'ambient' | undefined;
  private holdUntil = 0;
  /** 短暂表情（被拎起来吃惊、摔狠了晕乎乎）的结束时间（performance.now 毫秒），0 表示没有 */
  private reactUntil = 0;
  private lastGrabSurprise = Number.NEGATIVE_INFINITY;
  private bodyPose: PetPoseInput = {};
  private gazePose: PetPoseInput = {};
  private readonly listeners: UnlistenFn[] = [];
  private speechUntil = 0;
  private lastWatchError = '';
  private lastWatchErrorAt = 0;
  /** 小黑隐藏/全屏/正在思考，或上一条还没读完时到点的番茄钟和提醒，等能说了再一条条补上 */
  private heldNotices: LocalNotice[] = [];
  /** 气泡里现在这句如果是本地提醒，就是它；readUntil 之前算“还没读完” */
  private shownNotice: { item: LocalNotice; readUntil: number } | null = null;
  private cancelTts: (() => void) | null = null;
  private cachedBubbleHitbox: HitboxRect | null = null;
  private cachedOfficeHitbox: HitboxRect | null = null;
  private phase: DesktopPhase = 'idle';
  private facing = 1;
  private disposed = false;
  yaw = 0;
  tilt = 0;
  /** 后端给的水平速度（-1..1），拖拽和被抛出时用来做身体摆动 */
  private drift = 0;
  /**
   * 摆动支点在“鼠标抓点”和“脚底”之间的混合：拖拽时为 1（绕手摆），
   * 松手后平滑回到 0（绕脚），这样落地踉跄时脚不会在地上滑。
   */
  grabPivot = 0;

  constructor(private readonly options: DirectorOptions) {
    const { root, pet, bones, heixiu } = options;
    ensureBubbleTheme();
    this.bubble.type = 'button';
    // 保持按钮身份（能点开聊天），读屏念的是气泡里的话本身；新话出来时礼貌地播报
    this.bubble.dataset.ui = 'pet-bubble';
    this.bubble.setAttribute('aria-live', 'polite');
    this.bubble.title = '点击打开聊天窗口查看完整回复';
    this.bubble.style.cssText = [
      'position:fixed',
      'top:12px',
      'left:50%',
      'transform:translateX(-50%)',
      'width:max-content',
      'max-width:calc(100% - 28px)',
      'display:none',
      'flex-direction:column',
      'align-items:flex-start',
      'gap:3px',
      'pointer-events:auto',
      'cursor:pointer',
      'appearance:none',
      'text-align:left',
      'margin:0',
      'padding:9px 13px',
      'box-sizing:border-box',
      'border-radius:16px',
      'color:var(--xh-bubble-text)',
      'background:var(--xh-bubble-bg)',
      'backdrop-filter:blur(12px)',
      'border:1px solid var(--xh-bubble-border)',
      'box-shadow:var(--xh-bubble-shadow)',
      'font:13px/1.45 system-ui,-apple-system,"Segoe UI",sans-serif',
      'overflow-wrap:anywhere',
      'z-index:24',
    ].join(';');
    this.bubbleText.style.cssText =
      'display:-webkit-box;-webkit-line-clamp:5;-webkit-box-orient:vertical;overflow:hidden;width:100%;';
    this.bubbleHint.textContent = '点击查看完整回复 ›';
    this.bubbleHint.style.cssText =
      'display:none;font-size:11px;line-height:1.2;color:var(--xh-bubble-muted);';
    this.bubble.append(this.bubbleText, this.bubbleHint);
    this.bubble.addEventListener('pointerdown', (evt) => {
      evt.stopPropagation();
    });
    this.bubble.onclick = (evt) => {
      evt.stopPropagation();
      if (this.bubbleTarget === 'office') {
        void invoke('office_open').catch(console.error);
        return;
      }
      const openChat = this.options.onOpenChat ?? (() => invoke('cmd_open_chat'));
      void Promise.resolve(openChat()).catch(console.error);
    };
    this.officeBadge.type = 'button';
    this.officeBadge.title = '打开整理文件窗口';
    this.officeBadge.style.cssText = [
      'position:fixed',
      'left:50%',
      'bottom:212px',
      'transform:translateX(-50%)',
      'z-index:25',
      'display:none',
      'align-items:center',
      'gap:6px',
      'max-width:calc(100% - 28px)',
      'padding:6px 12px',
      'border:1px solid var(--xh-bubble-border)',
      'border-radius:999px',
      'background:var(--xh-bubble-bg)',
      'backdrop-filter:blur(16px) saturate(170%)',
      '-webkit-backdrop-filter:blur(16px) saturate(170%)',
      'box-shadow:var(--xh-bubble-shadow)',
      'color:var(--xh-bubble-text)',
      'font:600 12px/1.3 -apple-system,BlinkMacSystemFont,"Segoe UI","PingFang SC",sans-serif',
      'cursor:pointer',
      'white-space:nowrap',
    ].join(';');
    this.officeDot.style.cssText =
      'width:7px;height:7px;border-radius:999px;flex-shrink:0;background:var(--xh-bubble-accent);';
    this.officePointer.style.cssText = [
      'position:absolute',
      'left:50%',
      'bottom:-5px',
      'width:9px',
      'height:9px',
      'transform:translateX(-50%) rotate(45deg)',
      'background:var(--xh-bubble-bg)',
      'border-right:1px solid var(--xh-bubble-border)',
      'border-bottom:1px solid var(--xh-bubble-border)',
      'pointer-events:none',
    ].join(';');
    this.officeBadge.append(this.officeDot, this.officeText, this.officePointer);
    this.officeBadge.addEventListener('pointerdown', (evt) => {
      evt.stopPropagation();
    });
    this.officeBadge.onclick = () => { void invoke('office_open').catch(console.error); };
    root.append(this.bubble, this.officeBadge);
    this.choreography = new Choreography({
      applyPose: pose => {
        this.bodyPose = pose;
        this.applyPose();
      },
      playAnimation: anim => {
        this.options.model.getAdapter()?.stopClip?.();
        pet.setPerformanceBase(anim);
      },
      playClip: (clipId, clipOptions) => {
        this.options.model.getAdapter()?.playClip?.(clipId, clipOptions);
      },
      speak: (message, seconds) => {
        this.requeueUnreadNotice();
        this.speak(message, seconds);
      },
      move: async (kind, id, signal) => {
        if (!options.isAvailable() || signal.aborted) return false;
        if (kind !== 'look') return moveToTarget({
          scene: getDesktopScene, move: this.desktop.move.bind(this.desktop),
        }, kind, id, signal, this.source === 'direct');
        const scene = await getDesktopScene();
        const target = scene?.targets.find(item => item.id === id);
        if (!scene || !target || signal.aborted) return false;
        this.gazePose = {
          head_yaw: MathUtils.clamp(((target.left + target.right) * 0.5 - scene.x) / 8, -34, 34),
          head_pitch: MathUtils.clamp((target.y - scene.y) / 20, -28, 25),
        };
        this.applyPose();
        return true;
      },
      attendImage: async (kind, point, signal) => {
        if (!options.isAvailable() || signal.aborted) return false;
        const [scene, monitors] = await Promise.all([
          getDesktopScene(),
          invoke<DesktopMonitor[]>('cmd_desktop_monitors'),
        ]);
        if (!scene || signal.aborted || !options.isAvailable() ||
          !monitors.some(monitor => containsPoint(monitor, point.x, point.y))) return false;

        const petMonitor = monitors.find(monitor => containsPoint(monitor, scene.x, scene.y - 1));
        const scale = petMonitor?.scale_factor || 1;
        const dx = (point.x - scene.x) / scale;
        const dy = (point.y - scene.y) / scale + HEAD_OFFSET_PX;
        const pose: PetPoseInput = {
          head_yaw: MathUtils.clamp(dx / 8, -34, 34),
          head_pitch: MathUtils.clamp(dy / 20, -28, 25),
        };
        // The model's anatomical left arm is on the viewer's right.
        if (kind === 'point_at_image') {
          const side = dx >= 0 ? 'left' : 'right';
          pose[`${side}_arm`] = 'reach';
          pose[`${side}_shoulder`] = { pitch: MathUtils.clamp(-dy / 6, -48, 48) };
        }
        this.gazePose = pose;
        this.applyPose();
        options.model.getAdapter()?.setGazeTarget(
          MathUtils.clamp(dx / 120, -1, 1),
          MathUtils.clamp(-dy / 120, -1, 1),
        );
        return true;
      },
      release: track => {
        if (track === 'pose') this.bodyPose = {};
        if (track === 'gaze') {
          this.gazePose = {};
          options.model.getAdapter()?.setGazeTarget(0, 0);
        }
        if (track === 'pose' || track === 'gaze') this.applyPose();
        if (track === 'base') {
          options.model.getAdapter()?.stopClip?.();
          pet.setPerformanceBase(this.restPose());
        }
        if (track === 'heixiu') { heixiu.setCount(0); heixiu.setSignText(undefined); }
      },
      heixiu: input => {
        heixiu.setCount(input.count);
        heixiu.setSignText(input.sign_text);
        if (input.portal_move) this.portal();
      },
      reset: finished => {
        // 演出收尾时如果已经在思考（比如跳到一半收到新消息），要回到思考的样子，而不是平时的样子
        const thinking = this.thinkingActive;
        pet.setExternalPoseActive(false);
        this.autonomy(!thinking);
        this.bodyPose = {};
        this.gazePose = {};
        this.source = undefined;
        options.model.getAdapter()?.stopClip?.();
        pet.setPerformanceBase(this.restPose());
        bones.setTargetPose(undefined);
        options.model.getAdapter()?.setGazeTarget(0, 0);
        heixiu.setCount(0);
        heixiu.setSignText(undefined);
        // 自然演完但朗读还没念完：留着气泡和声音，由 step() 等念完再收；被打断时照常立即收
        // 气泡里要是本地提醒（不是这场演出说的话），也留着让它自己到时间再收
        if (!this.shownNotice && !(finished && isTtsSpeaking())) this.stopSpeech();
        if (thinking) this.showThinking();
      },
    });
    this.companion = new CompanionController({
      getScene: getDesktopScene, isVisible: options.isAvailable,
      onReply: action => this.play(action, false),
      onError: error => console.debug('Companion response skipped', error),
      onWatchError: error => this.reportWatchError(error),
    });
  }

  /** 陪看发图失败时说一声，10 分钟内同样的话不重复。 */
  private reportWatchError(error: unknown): void {
    const now = Date.now();
    const message = watchErrorNotice(error);
    if (message === this.lastWatchError && now - this.lastWatchErrorAt < 10 * 60_000) return;
    this.lastWatchError = message;
    this.lastWatchErrorAt = now;
    this.speakLocalNotice(message, 6, true, true);
  }

  private autonomy(enabled: boolean): void {
    void invoke('cmd_desktop_autonomy', { enabled: enabled && !this.quiet && !this.resting }).catch(() => undefined);
  }

  async start(): Promise<{ quiet: boolean; watch?: 'off' | 'active' | 'paused' } | undefined> {
    const attach = (unlisten: UnlistenFn) => {
      if (this.disposed) unlisten(); else this.listeners.push(unlisten);
    };
    await Promise.all([
      this.desktop.start(motion => {
        this.facing = motion.facing;
        this.drift = (motion.drift ?? 0) / 100;
        const previous = this.motion.seatSupport;
        this.motion = {
          progress: motion.progress, seatSupport: motion.seat_support,
          airSpeed: motion.air_speed / 100, impact: motion.impact / 100, facing: motion.facing,
        };
        this.syncContact();
        if (previous !== this.motion.seatSupport && !this.thinkingActive && !this.choreography.running && (this.quiet || this.resting)) {
          this.options.pet.setPerformanceBase(this.restPose());
        }
        if (this.phase === motion.phase) return;
        const leftObserve = this.phase === 'observe';
        this.phase = motion.phase;
        // 张望时扭过去的头，离开张望就转回来，不能一路歪着头走路、坐下
        if (leftObserve && !this.thinkingActive && !this.reactUntil) this.applyPose();
        if (!this.corner) this.options.pet.setDesktopAnimation(ANIMATION[motion.phase]);
        if (motion.phase === 'drag') {
          this.interrupt();
          const now = performance.now();
          if (now - this.lastGrabSurprise > GRAB_SURPRISE_COOLDOWN_MS) {
            this.lastGrabSurprise = now;
            this.react({ eye: 'shock', ears: 'alert' }, GRAB_SURPRISE_MS);
          }
        }
        if (motion.phase === 'observe' && !this.quiet && !this.thinkingActive && !this.choreography.running) {
          this.options.bones.setTargetPose({ head_yaw: this.facing * 23, nod: 6, ears: 'alert' });
        }
        if (motion.phase === 'portal') this.portal();
        if (
          motion.phase === 'stumble' &&
          this.motion.impact >= HARD_LANDING_IMPACT &&
          !this.thinkingActive &&
          !this.choreography.running
        ) {
          this.react({ eye: 'dizzy', ears: 'droop' }, DIZZY_MS);
          this.options.onHardLanding?.();
        }
      }),
      listen<{turn_id: string}>('evt_chat_ack', ({ payload }) => {
        this.companion.interruptAmbient();
        this.pending = undefined;
        this.directTurn = payload.turn_id;
        // 深度思考最长等 6 分钟（cloud.rs 的 DEEP_REPLY_TIMEOUT）；答完或停下都会把它清掉
        this.holdUntil = performance.now() + 370_000;
        if (stable(this.phase)) this.choreography.cancel();
        else this.choreography.finishLanding();
        if (this.options.isAvailable() && this.phase !== 'drag') {
          this.enterThinking();
        }
      }).then(attach),
      listen<{turn_id: string}>('evt_chat_cancelled', ({ payload }) => {
        // 停下回答、断网出错都走这里，不算“叫它起来”：坐着休息时问的，停了还坐回去
        if (payload.turn_id === this.directTurn) this.interrupt(false);
      }).then(attach),
      listen<{turn_id: string; speech?: string; action?: Record<string, unknown>}>(
        'evt_cloud_pet_reply', ({ payload }) => {
          if (!payload.turn_id || payload.turn_id !== this.directTurn) return;
          this.directTurn = undefined;
          this.holdUntil = 0;
          const hadThinking = this.thinkingActive;
          this.exitThinking();
          const started = this.play({ ...payload.action, speech: payload.action?.speech ?? payload.speech }, true);
          if (hadThinking && !started && !this.pending) this.settle();
        }).then(attach),
      listen('evt_pet_toggle_seat', () => {
        this.setResting(!this.resting);
        this.interrupt(false);
        this.options.pet.setPerformanceBase(this.restPose());
        this.options.pet.notifyActivity();
        this.autonomy(true);
      }).then(attach),
      listen<boolean>('evt_focus_changed', ({ payload }) => this.setQuiet(payload)).then(attach),
      listen<string>('evt_office_badge', ({ payload }) => {
        this.officeStatus = payload;
        this.updateOfficeBadge();
      }).then(attach),
      listen<{ status?: string }>('office-companion', ({ payload }) => {
        const nextStatus = typeof payload?.status === 'string' ? payload.status : '';
        if (!nextStatus) return;
        this.officeStatus = nextStatus;
        this.updateOfficeBadge();
        if (nextStatus === 'waiting') {
          this.speakOfficeNotice('文件那边有一步要你确认，点我头上的小牌子。', true);
        } else if (nextStatus === 'completed') {
          this.speakOfficeNotice('文件弄好了，点我头上的小牌子看看。', false);
        } else if (nextStatus === 'failed') {
          this.speakOfficeNotice('文件那边出了点问题，点我头上的小牌子看看。', true);
        }
      }).then(attach),
    ]);
    if (!this.disposed) {
      const badge = await invoke<string>('cmd_office_badge').catch(() => '');
      if (badge && !this.disposed && !this.officeStatus) { this.officeStatus = badge; this.updateOfficeBadge(); }
      const status = await invoke<{ quiet: boolean; watch?: 'off' | 'active' | 'paused' }>('cmd_presence_status').catch(() => undefined);
      if (status && !this.disposed) this.setQuiet(status.quiet);
      if (!this.disposed) void this.companion.start();
      return status;
    }
    return undefined;
  }

  private portal(): void {
    if (!this.options.heixiu.isTransitionActive()) {
      void this.options.heixiu.playPortalTransition(() => undefined);
    }
  }

  /** 短暂的表情反应（吃惊、晕），盖在当前姿势上，到时间由 step 恢复 */
  private react(pose: PetPoseInput, ms: number): void {
    this.reactUntil = performance.now() + ms;
    this.options.bones.setTargetPose({ ...this.bodyPose, ...this.gazePose, ...pose });
  }

  private applyPose(): void {
    this.options.bones.setTargetPose({ ...this.bodyPose, ...this.gazePose });
  }

  private enterThinking(): void {
    this.thinkingActive = true;
    // 连点时的拍手是循环片段，靠点击状态的计时收尾；思考会清掉那个计时，得先在这里停掉，不然一直拍下去
    this.options.model.getAdapter()?.stopClip?.();
    this.showThinking();
    this.autonomy(false);
  }

  private showThinking(): void {
    this.options.pet.setThinkingActive?.(true);
    this.options.pet.setExternalPoseActive(true);
    this.options.pet.notifyActivity();
    this.options.pet.setPerformanceBase('thinking');
    this.options.bones.setTargetPose({ ears: 'alert', head_roll: 5, tail_speed: 0.4 });
    this.options.heixiu.setCount(1);
    this.options.heixiu.setSignText('思考中…');
  }

  /** 思考结束或被打断、又没有演出接上时，回到平时的样子，并让小黑重新能自己走动 */
  private settle(): void {
    if (this.choreography.running || this.thinkingActive) return;
    this.options.pet.setExternalPoseActive(false);
    this.options.bones.setTargetPose(undefined);
    this.options.pet.setPerformanceBase(this.restPose());
    this.autonomy(true);
  }

  /**
   * 要开口了：先把托腮的手放下来，头也摆正。不然它会一直捂着嘴说话，挥手时另一只手还托着腮。
   * 坐着休息时问的，说话时就坐回去；但坐着放不了动捕片段（跳舞、拍手），这种先站着演完再坐。
   */
  private lowerThinkingHand(action: unknown): void {
    if (this.thinkingActive || this.options.pet.getBaseAnim() !== 'thinking') return;
    const plan = parseMotionPlan(action);
    const hasClip = Boolean(
      plan && (plan.initialClip || plan.steps.some(step => step.kind === 'clip') || plan.cues?.some(cue => cue.step.kind === 'clip')),
    );
    this.options.pet.setPerformanceBase(hasClip ? 'idle' : this.restPose());
    this.applyPose();
  }

  private exitThinking(): void {
    if (!this.thinkingActive) return;
    this.thinkingActive = false;
    this.options.pet.setThinkingActive?.(false);
    this.options.heixiu.setCount(0);
    this.options.heixiu.setSignText(undefined);
  }

  isThinking(): boolean {
    return this.thinkingActive;
  }

  private setQuiet(quiet: boolean): void {
    this.quiet = quiet;
    if (quiet) {
      this.companion.interruptAmbient();
      // 番茄钟和自定义提醒在专注模式下照样要说，正说着的那句只停朗读、不收气泡
      if (this.shownNotice?.item.bypassQuiet) this.stopVoice();
      else this.stopSpeech();
      if (this.source === 'ambient') this.choreography.cancel();
      if (!this.choreography.running && !this.thinkingActive) this.options.pet.setPerformanceBase(this.restPose());
    } else if (!this.choreography.running && !this.thinkingActive) this.options.pet.setPerformanceBase(this.restPose());
    this.autonomy(!this.choreography.running && !this.thinkingActive);
    this.updateOfficeBadge();
  }

  private updateOfficeBadge(): void {
    const labels: Record<string, { text: string; color: string }> = {
      working: { text: '正在整理文件…', color: '#10b981' },
      waiting: { text: '等你确认 · 点我', color: '#f59e0b' },
      completed: { text: '整理好了 · 点我看', color: '#0071e3' },
      failed: { text: '出了点问题 · 点我看', color: '#ef4444' },
    };
    const meta = labels[this.officeStatus];
    const urgent = this.officeStatus === 'waiting' || this.officeStatus === 'failed';
    const visible = Boolean(meta && this.options.isAvailable() && (!this.quiet || urgent));
    if (!visible || !meta) {
      this.officeBadge.style.display = 'none';
      this.cachedOfficeHitbox = null;
      return;
    }

    this.officeText.textContent = meta.text;
    this.officeDot.style.background = meta.color;
    this.officeDot.style.boxShadow =
      this.officeStatus === 'waiting' || this.officeStatus === 'working'
        ? `0 0 0 3px ${meta.color}33`
        : 'none';
    this.officeBadge.style.borderColor =
      urgent ? `${meta.color}55` : 'var(--xh-bubble-border)';
    this.officeBadge.style.display = 'inline-flex';
    this.positionOfficeBadge();
    this.cachedOfficeHitbox = this.measureOfficeHitbox();
  }

  private positionOfficeBadge(): void {
    const viewH = window.innerHeight > 0 ? window.innerHeight : 440;
    const baseHeadBottom = Math.min(Math.max(150, HEAD_OFFSET_PX + 22), Math.max(150, viewH - 54));
    // 如果头顶上方正在展示发言气泡，把微气泡紧贴摆放在模型头顶与发言气泡之间的安全间隙，避免互相遮挡
    if (this.bubble.style.display !== 'none') {
      const bubbleRect = this.bubble.getBoundingClientRect();
      const maxBottomAllowed = Math.max(132, viewH - bubbleRect.bottom - 42);
      const safeBottom = Math.min(baseHeadBottom, maxBottomAllowed);
      this.officeBadge.style.bottom = `${Math.round(safeBottom)}px`;
    } else {
      this.officeBadge.style.bottom = `${Math.round(baseHeadBottom)}px`;
    }
  }

  private measureBubbleHitbox(): HitboxRect | null {
    if (this.bubble.style.display === 'none') return null;
    const { x, y, width: w, height: h } = this.bubble.getBoundingClientRect();
    if (!Number.isFinite(w) || !Number.isFinite(h) || w <= 0 || h <= 0) return null;
    return { id: 'pet-bubble', x, y, w, h };
  }

  private measureOfficeHitbox(): HitboxRect | null {
    if (this.officeBadge.style.display === 'none') return null;
    const { x, y, width: w, height: h } = this.officeBadge.getBoundingClientRect();
    if (!Number.isFinite(w) || !Number.isFinite(h) || w <= 0 || h <= 0) return null;
    return { id: 'office-status', x, y, w, h };
  }

  refreshLayoutHitboxes(): void {
    this.cachedBubbleHitbox = this.measureBubbleHitbox();
    this.cachedOfficeHitbox = this.measureOfficeHitbox();
  }

  isResting(): boolean {
    return this.resting;
  }

  bubbleHitbox(): HitboxRect | null {
    return this.bubble.style.display === 'none' ? null : this.cachedBubbleHitbox;
  }

  officeHitbox(): HitboxRect | null {
    return this.officeBadge.style.display === 'none' ? null : this.cachedOfficeHitbox;
  }

  isStationary(): boolean {
    return this.phase === 'idle' && !this.choreography.running && !this.directTurn && !this.thinkingActive;
  }

  private play(action: unknown, direct: boolean): boolean {
    if (!this.options.isAvailable()) return false;
    if (!direct && (this.quiet || this.thinkingActive || this.source === 'direct' || performance.now() < this.holdUntil)) return false;
    // 提醒还没读完，闲聊就不插嘴了
    if (!direct && this.noticeUnread()) return false;
    if (!stable(this.phase)) {
      if (direct) {
        this.pending = { action, direct };
        this.lowerThinkingHand(action);
      }
      return false;
    }
    this.choreography.cancel();
    if (direct) this.lowerThinkingHand(action);
    // 点击、摸头的反应还没演完就来了回复：它的计时马上会被清掉，片段和小牌子先在这里收走
    if (this.options.pet.getState() !== 'idle') {
      this.options.model.getAdapter()?.stopClip?.();
      this.options.heixiu.setSignText(undefined);
    }
    this.source = direct ? 'direct' : 'ambient';
    if (!this.choreography.start(action)) { this.source = undefined; return false; }
    this.options.pet.setExternalPoseActive(true);
    this.options.pet.notifyActivity();
    this.autonomy(false);
    return true;
  }

  async climbNearby(): Promise<void> {
    const scene = await getDesktopScene();
    if (!scene) return;
    const nearest = scene.targets.filter(t => t.kind === 'window' && t.y < scene.y - 40)
      .map(t => ({ t, distance: Math.max(t.left - scene.x, scene.x - t.right, 0) }))
      .sort((a, b) => a.distance + (scene.y - a.t.y) * 0.3 - (b.distance + (scene.y - b.t.y) * 0.3))[0];
    if (!nearest) { this.speak('附近还没有能落脚的窗沿。', 2.6); return; }
    this.play({ steps: [{ kind: 'climb', target_id: nearest.t.id, seconds: 1.4 }] }, true);
  }

  /**
   * 本地提醒气泡。holdUntilVisible 用于番茄钟、自定义提醒这类用户自己定的事：
   * 小黑暂时说不了话（隐藏、全屏、正在思考）时不丢，等能说了再补上；
   * 几条同时到点时排队一条条说，不会互相顶掉。
   */
  speakLocalNotice(
    message: string,
    seconds = 5.0,
    bypassQuiet = false,
    holdUntilVisible = false,
    onShown?: () => void,
    extra: { key?: string; keepSec?: number } = {},
  ): void {
    this.offerNotice(
      { message, seconds, bypassQuiet, important: holdUntilVisible, key: extra.key, target: 'chat', onShown },
      extra.keepSec,
    );
  }

  /** 整理文件的提示：说出来以后，点气泡也打开整理文件窗口（而不是聊天） */
  private speakOfficeNotice(message: string, bypassQuiet: boolean): void {
    this.offerNotice({ message, seconds: 5.0, bypassQuiet, important: false, key: 'office', target: 'office' });
  }

  private offerNotice(item: LocalNotice, keepSec?: number): void {
    if (!this.canSpeakNow()) {
      if (item.important || keepSec) this.holdNotice(item, keepSec);
      return;
    }
    if (!item.bypassQuiet && this.quiet) return;
    const busy = keepSec ? this.noticeUnread(true) : this.noticeUnread();
    if (busy && !(item.key && item.key === this.shownNotice?.item.key)) {
      this.holdNotice(item, keepSec ?? QUEUE_KEEP_SEC);
      return;
    }
    this.showNotice(item);
  }

  private showNotice(item: LocalNotice): void {
    // 睡着、跳舞这类自己找乐子的表演先收掉（正跳在半空就落稳再收），再说正事
    if (this.source === 'ambient' && this.choreography.running) {
      if (stable(this.phase)) this.choreography.cancel();
      else this.choreography.finishLanding();
    }
    // 同一件事的旧话还在排队就不用说了
    if (item.key) this.heldNotices = this.heldNotices.filter((held) => held.key !== item.key);
    this.speak(item.message, item.seconds);
    if (this.speechUntil) {
      this.shownNotice = { item, readUntil: performance.now() + readableSeconds(plainBubbleText(item.message)) * 1000 };
      if (item.target === 'office') {
        this.bubbleTarget = 'office';
        this.bubble.title = '点击打开整理文件窗口';
      }
    }
    item.onShown?.();
  }

  private canSpeakNow(): boolean {
    return this.options.isAvailable() && !this.thinkingActive && this.source !== 'direct';
  }

  /** 气泡里是用户自己定的提醒（any 为 true 时任何本地提示都算），而且还没够时间读完 */
  private noticeUnread(any = false): boolean {
    const shown = this.shownNotice;
    return Boolean(shown && (any || shown.item.important) && performance.now() < shown.readUntil);
  }

  /** 提醒刚冒出来就要被收掉（回复来了、突然全屏）：放回队伍最前面，等会儿重说 */
  private requeueUnreadNotice(): void {
    if (!this.shownNotice || !this.noticeUnread()) return;
    this.heldNotices.unshift({ ...this.shownNotice.item, onShown: undefined });
    this.shownNotice = null;
  }

  private holdNotice(item: LocalNotice, keepSec?: number): void {
    this.heldNotices = this.heldNotices.filter(
      (held) => held.message !== item.message && !(item.key && held.key === item.key),
    );
    this.heldNotices.push({
      ...item,
      expiresAt: item.important || !keepSec ? undefined : performance.now() + keepSec * 1000,
    });
    if (this.heldNotices.length > MAX_HELD_NOTICES) this.heldNotices.shift();
  }

  /** 排队的提醒里取下一条还该说的；过期的、专注时不该说的直接扔掉 */
  private nextHeldNotice(now: number): LocalNotice | undefined {
    while (this.heldNotices.length) {
      const item = this.heldNotices.shift()!;
      if (item.expiresAt !== undefined && now > item.expiresAt) continue;
      if (!item.bypassQuiet && this.quiet) continue;
      return item;
    }
    return undefined;
  }

  private speak(message: string, seconds: number): void {
    const normalized = plainBubbleText(message);
    if (!normalized) {
      this.stopSpeech();
      return;
    }
    this.stopSpeech();
    this.bubbleTarget = 'chat';
    this.bubble.title = '点击打开聊天窗口查看完整回复';
    const chars = Array.from(normalized);
    const truncated = chars.length > MAX_BUBBLE_CHARS;
    this.bubbleText.textContent = truncated
      ? `${chars.slice(0, MAX_BUBBLE_CHARS).join('')}…`
      : normalized;
    this.bubbleHint.style.display = truncated ? 'block' : 'none';
    this.bubble.style.display = 'flex';
    this.cachedBubbleHitbox = this.measureBubbleHitbox();
    if (this.officeBadge.style.display !== 'none') {
      this.positionOfficeBadge();
      this.cachedOfficeHitbox = this.measureOfficeHitbox();
    }
    // 至少留够读完的时间（每字 0.075 秒，1.8～8 秒），和云端编排的 say 规则一致
    this.speechUntil = performance.now() + Math.max(seconds, readableSeconds(normalized)) * 1000;
    this.options.model.getAdapter()?.setSpeechActive(true);
    if (!this.quiet) {
      this.cancelTts = speakWithLipSync(normalized, (weight) => {
        this.options.model.getAdapter()?.setExternalSpeechWeight?.(weight);
      });
    } else {
      this.options.model.getAdapter()?.setExternalSpeechWeight?.(undefined);
    }
    this.options.onHitboxChange?.();
  }

  private stopSpeech(): void {
    const wasVisible = this.bubble.style.display !== 'none' || this.speechUntil > 0;
    this.speechUntil = 0;
    this.shownNotice = null;
    this.bubble.style.display = 'none';
    this.cachedBubbleHitbox = null;
    if (this.officeBadge.style.display !== 'none') {
      this.positionOfficeBadge();
      this.cachedOfficeHitbox = this.measureOfficeHitbox();
    }
    this.stopVoice();
    this.options.model.getAdapter()?.setSpeechActive(false);
    if (wasVisible) {
      this.options.onHitboxChange?.();
    }
  }

  private stopVoice(): void {
    this.cancelTts?.();
    this.cancelTts = null;
    stopSpeechSynthesis((weight) => {
      this.options.model.getAdapter()?.setExternalSpeechWeight?.(weight);
    });
  }

  /** 坐下/起身的唯一入口：托盘和右键菜单那一项（“坐下休息”/“起来走走”）靠 onRestingChange 跟着真实状态写。 */
  private setResting(resting: boolean): void {
    if (this.resting === resting) return;
    this.resting = resting;
    this.options.onRestingChange?.(resting);
  }

  private restPose(): BaseAnimType {
    return (this.quiet || this.resting) && this.motion.seatSupport ? 'sit' : 'idle';
  }

  private syncContact(): void {
    this.options.model.getAdapter()?.setDesktopMotion?.(this.corner
      ? { progress: 0, seatSupport: 'floor', airSpeed: 0, impact: 0, facing: 1 }
      : this.motion);
  }

  setCorner(active: boolean): void {
    this.corner = active;
    this.syncContact();
    this.options.pet.setDesktopAnimation(active ? undefined : ANIMATION[this.phase]);
  }

  syncMountedRig(): void {
    this.syncContact();
    if (this.speechUntil) this.options.model.getAdapter()?.setSpeechActive(true);
  }

  visibilityChanged(): void {
    this.updateOfficeBadge();
    this.companion.visibilityChanged();
    if (!this.options.isAvailable()) {
      // 看全屏视频、按老板键不算“叫它起来”：坐着休息的，回来还坐着
      this.interrupt(false);
      this.requeueUnreadNotice();
      this.stopSpeech();
    }
  }

  interrupt(leaveSeat = true): void {
    // 回复已经到了、在等落地再演（pending）时，身上也还是思考的姿势，打断后一样要恢复
    const heldPose = this.thinkingActive || this.pending !== undefined;
    const hadChoreo = this.choreography.running;
    this.exitThinking();
    if (leaveSeat && this.resting) {
      this.setResting(false);
      if (!this.choreography.running) this.options.pet.setPerformanceBase(this.restPose());
      this.autonomy(true);
    }
    this.companion.interruptAmbient();
    this.directTurn = undefined;
    this.pending = undefined;
    this.holdUntil = performance.now() + 2_000;
    if (this.phase === 'drag' || stable(this.phase) || !this.options.isAvailable()) {
      this.choreography.cancel();
    } else {
      this.choreography.finishLanding();
    }
    if (heldPose && !hadChoreo) this.settle();
  }

  step(dt: number, now: number): void {
    if (this.pending && stable(this.phase)) {
      const next = this.pending;
      this.pending = undefined;
      if (!this.play(next.action, next.direct)) this.settle();
    }
    if (this.heldNotices.length && !this.speechUntil && this.canSpeakNow()) {
      const held = this.nextHeldNotice(now);
      if (held) this.showNotice(held);
    }
    this.choreography.step(dt);
    // 开了朗读时，气泡等这句念完再收（最多多留 60 秒，防止语音引擎不回调）
    if (
      this.speechUntil &&
      now >= this.speechUntil &&
      !(isTtsSpeaking() && now < this.speechUntil + TTS_BUBBLE_GRACE_MS)
    ) this.stopSpeech();
    if (this.reactUntil && now >= this.reactUntil) {
      this.reactUntil = 0;
      // 晕完回到当前该有的姿势；如果这期间开始思考或在表演，就交给它们，不去覆盖
      if (!this.thinkingActive && !this.choreography.running) this.applyPose();
    }
    // 行走时模型转向行进方向约 ±80°（±75°~85°），彻底消除螃蟹侧向滑步
    const targetYaw =
      this.phase === 'walk'
        ? this.facing * 1.4
        : this.phase === 'climb'
          ? this.facing * 1.25
          : 0;
    const tip = dragTilt(this.phase, this.drift);
    this.yaw = MathUtils.damp(this.yaw, targetYaw, 10, dt);
    this.tilt = MathUtils.damp(this.tilt, tip, 12, dt);
    this.grabPivot = MathUtils.damp(this.grabPivot, this.phase === 'drag' ? 1 : 0, 9, dt);
  }

  dispose(): void {
    this.disposed = true;
    this.companion.dispose();
    this.interrupt();
    this.stopSpeech();
    this.desktop.dispose();
    this.listeners.splice(0).forEach(unlisten => unlisten());
    this.bubble.remove();
    this.officeBadge.remove();
  }
}

/** 陪看发给云端失败时小黑说的话：把后端的错误原文放在后面，方便用户判断是 Key、网络还是额度的问题。 */
export function watchErrorNotice(error: unknown): string {
  const raw = error instanceof Error ? error.message : typeof error === 'string' ? error : '';
  const detail = raw.replace(/\s+/g, ' ').trim().slice(0, 60);
  return detail ? `陪看没能连上模型：${detail}` : '陪看没能连上模型，请到「设置 → 模型」看看 API Key，也检查一下网络。';
}
