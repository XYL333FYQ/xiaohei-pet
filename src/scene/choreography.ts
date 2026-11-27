import type {
  ArmGesture,
  BaseAnimType,
  DesktopEffect,
  DesktopMovement,
  PetHeixiuInput,
  PetPoseInput,
} from '../types/protocol';
import { clampPoseInput } from './boneController';

const MAX_STEPS = 12;
const MAX_PLAN_DURATION = 35;
const MAX_SPEECH_CHARS = 320;
const ANIMATIONS = new Set<BaseAnimType>(['idle', 'walk', 'sit', 'sleep', 'stretch']);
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
  | { kind: 'say'; text: string }
  | { kind: 'effect'; effect: DesktopEffect }
  | { kind: ImageAttention; point: ScreenPoint }
  | { kind: DesktopMovement; targetId: string }
);

export interface MotionPlan {
  speech?: string;
  initialAnimation?: BaseAnimType;
  initialPose?: PetPoseInput;
  heixiu?: PetHeixiuInput;
  steps: MotionStep[];
}

function record(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

function cleanText(value: unknown, max = MAX_SPEECH_CHARS): string | undefined {
  return typeof value === 'string' ? value.trim().slice(0, max) || undefined : undefined;
}

function seconds(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value)
    ? Math.max(0.1, Math.min(6, value))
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

function parseEffect(value: unknown): DesktopEffect | undefined {
  const data = record(value);
  if (!data) return;
  if (data.kind === 'open' || data.kind === 'focus') {
    const targetId = parseTargetId(data.target_id ?? data.targetId);
    return targetId ? { kind: data.kind, targetId } : undefined;
  }
  if (data.kind === 'file_task') {
    const text = cleanText(data.text, 500);
    return text ? { kind: data.kind, text } : undefined;
  }
}

function parseStep(value: unknown): MotionStep | undefined {
  const step = record(value);
  if (!step || typeof step.kind !== 'string') return;
  const kind = step.kind;
  if (kind === 'wait') return { kind, seconds: seconds(step.seconds, 0.5) };
  if (kind === 'play') {
    const anim = parseAnimation(step.anim ?? step.base_anim);
    return anim ? { kind, anim, seconds: seconds(step.seconds, 1) } : undefined;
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
    return text ? { kind, text, seconds: seconds(step.seconds, speechDuration(text)) } : undefined;
  }
  if (kind === 'effect') {
    const effect = parseEffect(step.effect);
    return effect ? { kind, effect, seconds: seconds(step.seconds, 0.25) } : undefined;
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
  if (!speech && !initialAnimation && !initialPose && !heixiu && steps.length === 0) return;
  return { speech, initialAnimation, initialPose, heixiu, steps };
}

export interface ChoreographyOptions {
  applyPose(pose: PetPoseInput): void;
  playAnimation(anim: BaseAnimType): void;
  speak(text: string, seconds: number): void;
  move(kind: DesktopMovement, targetId: string, signal: AbortSignal): boolean | Promise<boolean>;
  attendImage?(kind: ImageAttention, point: ScreenPoint, signal: AbortSignal): boolean | Promise<boolean>;
  effect?(effect: DesktopEffect, signal: AbortSignal): boolean | Promise<boolean>;
  heixiu?(input: PetHeixiuInput): void;
  reset(): void;
}

interface ActiveStep {
  required: number;
  elapsed: number;
  pending: boolean;
  controller: AbortController;
}

/** A single interruptible timeline, advanced by the existing scene frame loop. */
export class Choreography {
  private queue: MotionStep[] = [];
  private active: ActiveStep | undefined;
  private planRunning = false;
  private elapsed = 0;
  private speechRemaining = 0;

  constructor(private readonly options: ChoreographyOptions) {}

  get running(): boolean {
    return this.planRunning;
  }

  start(reply: unknown): boolean {
    const plan = parseMotionPlan(reply);
    if (!plan) return false;
    this.cancel();
    this.planRunning = true;
    this.queue = plan.steps;
    this.elapsed = 0;
    if (plan.initialAnimation) this.options.playAnimation(plan.initialAnimation);
    if (plan.initialPose) this.options.applyPose(plan.initialPose);
    if (plan.heixiu) this.options.heixiu?.(plan.heixiu);
    if (plan.speech) {
      this.speechRemaining = speechDuration(plan.speech);
      this.options.speak(plan.speech, this.speechRemaining);
    }
    if (!this.queue.length) {
      this.queue.push({ kind: 'wait', seconds: Math.max(1.2, this.speechRemaining) });
    }
    this.next();
    return true;
  }

  step(deltaSeconds: number): void {
    if (!this.planRunning || !Number.isFinite(deltaSeconds) || deltaSeconds <= 0) return;
    const delta = Math.min(deltaSeconds, 0.2);
    this.elapsed += delta;
    this.speechRemaining = Math.max(0, this.speechRemaining - delta);
    if (this.elapsed >= MAX_PLAN_DURATION) {
      this.cancel();
      return;
    }
    const current = this.active;
    if (!current) {
      if (this.speechRemaining <= 0) this.cancel();
      return;
    }
    current.elapsed += delta;
    if (current.pending && current.elapsed < Math.max(current.required + 5, 8)) return;
    if (current.elapsed + Number.EPSILON >= current.required) this.next();
  }

  cancel(): void {
    if (!this.planRunning) return;
    this.planRunning = false;
    if (this.active?.pending) this.active.controller.abort();
    this.active = undefined;
    this.queue = [];
    this.speechRemaining = 0;
    this.options.reset();
  }

  private next(): void {
    if (this.active?.pending) this.active.controller.abort();
    const step = this.queue.shift();
    if (!step) {
      this.active = undefined;
      if (this.speechRemaining <= 0) this.cancel();
      return;
    }
    const current: ActiveStep = {
      required: step.seconds,
      elapsed: 0,
      pending: false,
      controller: new AbortController(),
    };
    this.active = current;
    const { signal } = current.controller;
    if ('targetId' in step) {
      this.awaitAction(current, () => this.options.move(step.kind, step.targetId, signal));
    } else if ('point' in step) {
      this.awaitAction(current, () => this.options.attendImage?.(step.kind, step.point, signal) ?? false);
    } else if (step.kind === 'effect') {
      this.awaitAction(current, () => this.options.effect?.(step.effect, signal) ?? false);
    } else if (step.kind === 'pose') {
      this.options.applyPose(step.pose);
    } else if (step.kind === 'play') {
      this.options.playAnimation(step.anim);
    } else if (step.kind === 'say') {
      this.speechRemaining = step.seconds;
      this.options.speak(step.text, step.seconds);
    }
  }

  private awaitAction(current: ActiveStep, run: () => boolean | Promise<boolean>): void {
    current.pending = true;
    try {
      void Promise.resolve(run()).then(
        () => { current.pending = false; },
        () => { current.pending = false; },
      );
    } catch {
      current.pending = false;
    }
  }
}
