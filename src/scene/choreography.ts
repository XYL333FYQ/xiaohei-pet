import type {
  ArmGesture,
  BaseAnimType,
  MotionResult,
  DesktopMovement,
  PetHeixiuInput,
  PetPoseInput,
} from '../types/protocol';
import { isKnownVrmaClipId } from './animationRegistry';
import { clampPoseInput } from './boneController';
import { plainBubbleText } from './plainText';

const MAX_STEPS = 12;
const MAX_PLAN_DURATION = 35;
const MAX_SPEECH_CHARS = 320;
const ANIMATIONS = new Set<BaseAnimType>(['idle', 'walk', 'sit', 'sleep', 'stretch', 'thinking', 'stumble']);
const GESTURES = new Set<ArmGesture>(['relaxed', 'wave', 'reach', 'hand_on_hip', 'salute']);
const MOVEMENTS = new Set<DesktopMovement>(['walk', 'jump', 'climb', 'portal', 'look']);
const TARGET_ID = /^[A-Za-z0-9_.:-]{1,96}$/;
const SCREEN_COORDINATE_LIMIT = 65_536;

type ImageAttention = 'look_at_image' | 'point_at_image';
interface ScreenPoint { x: number; y: number }

type MotionStep = { seconds: number } & (
  | { kind: 'wait' }
  | { kind: 'pose'; pose: PetPoseInput }
  | { kind: 'play'; anim: BaseAnimType }
  | { kind: 'clip'; clip: string; loop?: boolean }
  | { kind: 'say'; text: string }
  | { kind: 'heixiu'; input: PetHeixiuInput }
  | { kind: ImageAttention; point: ScreenPoint }
  | { kind: DesktopMovement; targetId: string }
);

export interface MotionPlan {
  speech?: string;
  initialAnimation?: BaseAnimType;
  initialClip?: string;
  initialPose?: PetPoseInput;
  heixiu?: PetHeixiuInput;
  steps: MotionStep[];
  cues?: Cue[];
}

function record(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

function cleanText(value: unknown, max = MAX_SPEECH_CHARS): string | undefined {
  return typeof value === 'string' ? value.trim().slice(0, max) || undefined : undefined;
}

function seconds(value: unknown, fallback: number, maxSeconds = 6): number {
  return typeof value === 'number' && Number.isFinite(value)
    ? Math.max(0.1, Math.min(maxSeconds, value))
    : fallback;
}

function parseTargetId(value: unknown): string | undefined {
  return typeof value === 'string' && TARGET_ID.test(value) ? value : undefined;
}

function screenCoordinate(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && Math.abs(value) <= SCREEN_COORDINATE_LIMIT;
}

function parseAnimation(value: unknown): BaseAnimType | undefined {
  return ANIMATIONS.has(value as BaseAnimType) ? value as BaseAnimType : undefined;
}

function parseClipId(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return isKnownVrmaClipId(trimmed) ? trimmed : undefined;
}

function parseStep(value: unknown): MotionStep | undefined {
  const step = record(value);
  if (!step || typeof step.kind !== 'string') return;
  const kind = step.kind;
  if (kind === 'wait') return { kind, seconds: seconds(step.seconds, 0.5) };
  if (kind === 'clip') {
    const clip = parseClipId(step.clip ?? step.anim);
    return clip
      ? {
          kind,
          clip,
          loop: typeof step.loop === 'boolean' ? step.loop : undefined,
          seconds: seconds(step.seconds, 4, 35),
        }
      : undefined;
  }
  if (kind === 'play') {
    const anim = parseAnimation(step.anim ?? step.base_anim);
    if (anim) return { kind, anim, seconds: seconds(step.seconds, 1) };
    const clip = parseClipId(step.anim ?? step.clip);
    return clip ? { kind: 'clip', clip, seconds: seconds(step.seconds, 4, 35) } : undefined;
  }
  if (kind === 'pose' && record(step.pose)) {
    return { kind, pose: clampPoseInput(step.pose as PetPoseInput), seconds: seconds(step.seconds, 0.7) };
  }
  if (kind === 'gesture' && (step.side === 'left' || step.side === 'right')) {
    const gesture = step.gesture as ArmGesture;
    if (GESTURES.has(gesture)) {
      return {
        kind: 'pose',
        pose: { [`${step.side}_arm`]: gesture },
        seconds: seconds(step.seconds, 1.2),
      };
    }
  }
  if (kind === 'say') {
    const text = cleanText(step.text);
    if (!text) return undefined;
    // 云端常给很短的时长，气泡至少留到能读完，否则一闪就没了
    const readable = speechDuration(text);
    return { kind, text, seconds: Math.max(readable, seconds(step.seconds, readable)) };
  }
  if (kind === 'heixiu' && typeof step.count === 'number' && Number.isFinite(step.count)) {
    const signText = cleanText(typeof step.sign_text === 'string' ? plainBubbleText(step.sign_text) : undefined, 100);
    const requested = seconds(step.seconds, 1);
    return { kind, input: { count: Math.max(0, Math.min(3, Math.round(step.count))), sign_text: signText },
      seconds: signText ? Math.max(speechDuration(signText), requested) : requested };
  }
  if (kind === 'look_at_image' || kind === 'point_at_image') {
    if (!screenCoordinate(step.screen_x) || !screenCoordinate(step.screen_y)) return;
    return { kind, point: { x: step.screen_x, y: step.screen_y }, seconds: seconds(step.seconds, 1.2) };
  }
  if (MOVEMENTS.has(kind as DesktopMovement)) {
    const targetId = parseTargetId(step.target_id ?? step.targetId);
    return targetId ? { kind: kind as DesktopMovement, targetId, seconds: seconds(step.seconds, 0.25) } : undefined;
  }
}

function speechDuration(text: string): number {
  return Math.min(8, Math.max(1.8, text.length * 0.075));
}

/** Treat cloud data as input. Only known commands and sanitized values survive. */
export function parseMotionPlan(value: unknown): MotionPlan | undefined {
  const data = record(value);
  if (!data) return;
  const speech = cleanText(data.speech);
  const initialAnimation = parseAnimation(data.base_anim);
  const initialClip = parseClipId(data.clip);
  const initialPose = record(data.pose) ? clampPoseInput(data.pose as PetPoseInput) : undefined;
  const rawHeixiu = record(data.heixiu);
  const heixiu = rawHeixiu && typeof rawHeixiu.count === 'number' && Number.isFinite(rawHeixiu.count)
    ? { count: Math.max(0, Math.min(3, Math.round(rawHeixiu.count))), sign_text: cleanText(rawHeixiu.sign_text, 100) }
    : undefined;
  const steps: MotionStep[] = [];
  let plannedSeconds = 0;
  if (Array.isArray(data.steps)) {
    for (const raw of data.steps.slice(0, MAX_STEPS)) {
      const step = parseStep(raw);
      if (!step) continue;
      if (plannedSeconds + step.seconds > MAX_PLAN_DURATION - 5) break;
      plannedSeconds += step.seconds;
      steps.push(step);
    }
  }
  const wire = record(data.motion_plan);
  const cues: Cue[] = [];
  if (wire?.version === 2 && Array.isArray(wire.cues)) {
    const known = new Set<string>();
    for (const value of wire.cues.slice(0, MAX_STEPS)) {
      const cue = record(value);
      const id = parseTargetId(cue?.id);
      if (!cue || !id || known.has(id) || (cue.after !== undefined && !known.has(String(cue.after)))) continue;
      const start = cue.start_ms ?? 0;
      const duration = cue.duration_ms ?? 800;
      if (typeof start !== 'number' || !Number.isFinite(start) || start < 0 ||
        typeof duration !== 'number' || !Number.isFinite(duration) || duration < 0 ||
        (start + duration) / 1000 > MAX_PLAN_DURATION) continue;
      const step = parseStep({ ...cue, seconds: duration / 1000 });
      if (!step) continue;
      known.add(id);
      cues.push({ id, step, start: start / 1000, after: cue.after as string | undefined });
    }
  }
  if (!speech && !initialAnimation && !initialClip && !initialPose && !heixiu && !steps.length && !cues.length) return;
  return { speech, initialAnimation, initialClip, initialPose, heixiu, steps, cues: cues.length ? cues : undefined };
}

type Outcome = boolean | MotionResult;
type Track = 'movement' | 'base' | 'pose' | 'gaze' | 'speech' | 'heixiu' | 'wait';

interface Cue {
  id: string;
  start: number;
  after?: string;
  step: MotionStep;
}

function trackOf(step: MotionStep): Track {
  if (step.kind === 'look' || 'point' in step) return 'gaze';
  if ('targetId' in step) return 'movement';
  if (step.kind === 'play' || step.kind === 'clip') return 'base';
  if (step.kind === 'say') return 'speech';
  return step.kind;
}

export interface ChoreographyOptions {
  applyPose(pose: PetPoseInput): void;
  playAnimation(anim: BaseAnimType): void;
  playClip?(clipId: string, options?: { loop?: boolean }): void;
  speak(text: string, seconds: number): void;
  move(kind: DesktopMovement, targetId: string, signal: AbortSignal): Outcome | Promise<Outcome>;
  attendImage?(kind: ImageAttention, point: ScreenPoint, signal: AbortSignal): boolean | Promise<boolean>;
  heixiu?(input: PetHeixiuInput): void;
  release?(track: Track): void;
  /** 演出结束时调用；finished 为 true 表示自然演完，false 表示被打断或取消。 */
  reset(finished?: boolean): void;
}

interface ActiveCue {
  cue: Cue;
  started: number;
  controller: AbortController;
  outcome?: Outcome;
}

export class Choreography {
  private queue: Cue[] = [];
  private active = new Map<Track, ActiveCue>();
  private outcomes = new Map<string, boolean>();
  private planRunning = false;
  private elapsed = 0;
  private speechEnd = 0;
  private timedTracks = false;

  constructor(private readonly options: ChoreographyOptions) {}

  get running(): boolean { return this.planRunning; }

  start(reply: unknown): boolean {
    const plan = parseMotionPlan(reply);
    if (!plan) return false;
    this.cancel();
    this.planRunning = true;
    this.elapsed = 0;
    this.timedTracks = Boolean(plan.cues);
    this.speechEnd = plan.speech ? speechDuration(plan.speech) : 0;
    if (plan.initialAnimation) this.options.playAnimation(plan.initialAnimation);
    if (plan.initialClip) this.options.playClip?.(plan.initialClip);
    if (plan.initialPose) this.options.applyPose(plan.initialPose);
    if (plan.heixiu) this.options.heixiu?.(plan.heixiu);
    if (plan.speech) this.options.speak(plan.speech, this.speechEnd);
    this.queue = plan.cues ?? plan.steps.map((step, index) => ({
      id: String(index), start: 0, step, after: index ? String(index - 1) : undefined,
    }));
    if (!this.queue.length) this.queue.push({
      id: 'idle', start: 0, step: { kind: 'wait', seconds: Math.max(1.2, this.speechEnd) },
    });
    this.advance();
    return true;
  }

  step(delta: number): void {
    if (!this.planRunning || !Number.isFinite(delta) || delta <= 0) return;
    this.elapsed += Math.min(delta, 0.2);
    if (this.elapsed >= MAX_PLAN_DURATION) { this.cancel(); return; }
    this.advance();
  }

  /** Preserve the physical landing and discard earlier intent immediately. */
  finishLanding(): void {
    if (!this.active.has('movement')) { this.cancel(); return; }
    this.queue = [];
    this.speechEnd = 0;
    for (const [track, cue] of this.active) {
      if (track === 'movement') continue;
      cue.controller.abort();
      this.active.delete(track);
      this.options.release?.(track);
    }
  }

  cancel(finished = false): void {
    if (!this.planRunning) return;
    this.planRunning = false;
    for (const current of this.active.values()) current.controller.abort();
    this.active.clear();
    this.outcomes.clear();
    this.queue = [];
    this.options.reset(finished);
  }

  private advance(): void {
    for (const [track, current] of this.active) {
      const age = this.elapsed - current.started;
      if (current.outcome === undefined && age >= 12) {
        current.controller.abort();
        current.outcome = 'cancelled';
      }
      if (current.outcome === undefined || age + 1e-6 < current.cue.step.seconds) continue;
      const result = current.outcome;
      this.outcomes.set(current.cue.id, result === true || result === 'arrived' || result === 'replanned');
      this.active.delete(track);
      if (this.timedTracks) this.options.release?.(track);
    }
    this.queue = this.queue.filter(cue => {
      if (cue.after && this.outcomes.get(cue.after) === false) {
        this.outcomes.set(cue.id, false);
        return false;
      }
      const track = trackOf(cue.step);
      if (this.elapsed + 1e-6 < cue.start || (cue.after && !this.outcomes.has(cue.after)) || this.active.has(track)) return true;
      const current: ActiveCue = { cue, started: this.elapsed, controller: new AbortController() };
      this.active.set(track, current);
      const result = this.run(cue.step, current.controller.signal);
      if (result instanceof Promise) {
        void result.then(value => { current.outcome = value; }, () => { current.outcome = false; });
      } else current.outcome = result;
      return false;
    });
    if (!this.queue.length && !this.active.size && this.elapsed >= this.speechEnd) this.cancel(true);
  }

  private run(step: MotionStep, signal: AbortSignal): Outcome | Promise<Outcome> {
    try {
      if ('targetId' in step) return this.options.move(step.kind, step.targetId, signal);
      if ('point' in step) return this.options.attendImage?.(step.kind, step.point, signal) ?? false;
      if (step.kind === 'pose') this.options.applyPose(step.pose);
      if (step.kind === 'play') this.options.playAnimation(step.anim);
      if (step.kind === 'clip') this.options.playClip?.(step.clip, { loop: step.loop });
      if (step.kind === 'say') {
        this.speechEnd = this.elapsed + step.seconds;
        this.options.speak(step.text, step.seconds);
      }
      if (step.kind === 'heixiu') this.options.heixiu?.(step.input);
      return true;
    } catch { return false; }
  }
}
