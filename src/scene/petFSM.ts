import * as THREE from 'three';
import type { BoneController } from './boneController';
import { BASE_ANIM_TO_VRMA } from './animationRegistry';
import type { FormCoordinator } from './formCoordinator';
import type { HeixiuEffect } from './heixiuEffect';
import type {
  BaseAnimType,
  HitboxRect,
  PetRigAdapter,
} from '../types/protocol';

export type PetInteractionState =
  | 'idle'
  | 'petting'
  | 'playful'
  | 'startled'
  | 'greeting'
  | 'ai_action';

export interface PetFSMDeps {
  formCoordinator: FormCoordinator;
  boneController: BoneController;
  heixiu: HeixiuEffect;
  viewportWidth?: number;
  viewportHeight?: number;
  groundRatioY?: number;
  onSound?: (kind: 'greet' | 'pet') => void;
}

const MAX_FRAME_DT = 0.1;
const IDLE_THROTTLE_SEC = 10;
const PETTING_SEC = 1.6;
/** 待机、走路、打盹自带的片段；除此之外的片段在放，就是在跳舞或表演 */
const BASE_CLIP_IDS = new Set(Object.values(BASE_ANIM_TO_VRMA));
const RAPID_CLICK_WINDOW_MS = 1400;
const RAPID_CLICK_THRESHOLD = 4;
const DEFAULT_VIEWPORT_W = 1280;
const DEFAULT_VIEWPORT_H = 720;
const DEFAULT_GROUND_RATIO_Y = 0.86;

function clampFinite(
  value: number,
  min: number,
  max: number,
  fallback: number
): number {
  if (!Number.isFinite(value)) {
    return fallback;
  }
  return Math.min(Math.max(value, min), max);
}

/**
 * 根据空闲时长与隐藏状态计算目标渲染帧率：
 * - 隐藏 -> 0 FPS（暂停 rAF）
 * - 空闲 >= 10s -> 24 FPS
 * - 活跃（< 10s）-> 60 FPS
 */
export function computeTargetFps(
  idleSec: number,
  isHidden: boolean
): 60 | 24 | 0 {
  if (isHidden) {
    return 0;
  }
  if (Number.isFinite(idleSec) && idleSec >= IDLE_THROTTLE_SEC) {
    return 24;
  }
  return 60;
}

/**
 * 定时器提前多少毫秒醒来、再交给 rAF 对齐下一次垂直同步。
 * 要比 Windows 定时器的误差大：WebView2 用电池时不开高精度定时器，setTimeout 按 15.6ms 一跳，
 * 最多晚到 15.6ms；提前量比这小的话，待机那一帧会错过垂直同步、晚一个刷新周期，呼吸动作一卡一卡的。
 */
export const RAF_WAKE_LEAD_MS = 20;

/**
 * 渲染完一帧后，离下一帧还有多久才需要 rAF。
 * 24 FPS 待机时一帧要等约 42ms：一直挂着 rAF 的话，60Hz 屏每渲染一帧要空醒 2~3 次、
 * 144Hz 屏要空醒 5~6 次（每次都让合成器跑一轮），整天待机就是白白耗电。
 * 还早就先用定时器睡到“下一帧前 RAF_WAKE_LEAD_MS”，再交给 rAF；快到点（60 FPS）直接 rAF。
 * 返回 0 表示直接请求 rAF。
 */
export function computeFrameWakeDelayMs(nowMs: number, nextFrameMs: number): number {
  const wait = nextFrameMs - nowMs;
  if (!Number.isFinite(wait) || wait <= RAF_WAKE_LEAD_MS + 8) return 0;
  return Math.floor(wait - RAF_WAKE_LEAD_MS);
}

/**
 * 这一帧要不要先跳过（还没到出帧时间）。
 * 用“上一帧 + 当前帧间隔”和排好的下一帧取早的：待机 24 FPS 排到 42ms 后，
 * 这时用户一碰（拖动、说话、动作）目标变成 60 FPS，就按 60 FPS 的节奏马上出帧，不再干等完那 42ms。
 */
export function shouldSkipFrame(
  nowMs: number,
  lastRenderMs: number | null,
  nextFrameMs: number,
  intervalMs: number
): boolean {
  if (lastRenderMs === null) return false;
  return nowMs + 0.75 < Math.min(nextFrameMs, lastRenderMs + intervalMs);
}

/** 出完一帧后排下一帧：小数帧间隔跨刷新周期累计（60Hz 上跑 24 FPS），落后太多或提前出帧时从现在重排 */
export function advanceNextFrameMs(
  nowMs: number,
  lastRenderMs: number | null,
  nextFrameMs: number,
  intervalMs: number
): number {
  if (lastRenderMs === null || nowMs - nextFrameMs > intervalMs) return nowMs + intervalMs;
  return Math.min(nextFrameMs + intervalMs, nowMs + intervalMs);
}

/**
 * 将 Object3D 的世界空间包围盒投影为逻辑 CSS 像素矩形。
 */
export function projectScreenHitbox(
  object: THREE.Object3D,
  camera: THREE.Camera,
  viewportW: number,
  viewportH: number,
  id = 'pet'
): HitboxRect {
  if (
    !Number.isFinite(viewportW) ||
    !Number.isFinite(viewportH) ||
    viewportW <= 0 ||
    viewportH <= 0
  ) {
    return { id, x: 0, y: 0, w: 0, h: 0 };
  }

  object.updateWorldMatrix(true, true);
  camera.updateMatrixWorld();

  const box = new THREE.Box3().setFromObject(object);
  if (box.isEmpty()) {
    return { id, x: 0, y: 0, w: 0, h: 0 };
  }

  const xs = [box.min.x, box.max.x];
  const ys = [box.min.y, box.max.y];
  const zs = [box.min.z, box.max.z];
  const corner = new THREE.Vector3();

  let minX = Number.POSITIVE_INFINITY;
  let maxX = Number.NEGATIVE_INFINITY;
  let minY = Number.POSITIVE_INFINITY;
  let maxY = Number.NEGATIVE_INFINITY;
  let projectedAny = false;

  for (const x of xs) {
    for (const y of ys) {
      for (const z of zs) {
        corner.set(x, y, z).project(camera);
        if (!Number.isFinite(corner.x) || !Number.isFinite(corner.y)) {
          continue;
        }
        const sx = (corner.x * 0.5 + 0.5) * viewportW;
        const sy = (-corner.y * 0.5 + 0.5) * viewportH;
        minX = Math.min(minX, sx);
        maxX = Math.max(maxX, sx);
        minY = Math.min(minY, sy);
        maxY = Math.max(maxY, sy);
        projectedAny = true;
      }
    }
  }

  if (!projectedAny) {
    return { id, x: 0, y: 0, w: 0, h: 0 };
  }

  const clampedMinX = Math.min(Math.max(minX, 0), viewportW);
  const clampedMaxX = Math.min(Math.max(maxX, 0), viewportW);
  const clampedMinY = Math.min(Math.max(minY, 0), viewportH);
  const clampedMaxY = Math.min(Math.max(maxY, 0), viewportH);

  return {
    id,
    x: clampedMinX,
    y: clampedMinY,
    w: Math.max(0, clampedMaxX - clampedMinX),
    h: Math.max(0, clampedMaxY - clampedMinY),
  };
}

/**
 * 沿相机射线将屏幕 NDC 坐标反投影到世界平面 `z = 0`。
 */
/**
 * 舞台绕自身原点（脚底）转 theta 时，算出新的原点位置，让 pivot 这个点看起来没动。
 * 用在拖拽摆动上：鼠标抓住的位置当支点，身体绕着手摆，而不是绕脚转、让抓住的地方滑走。
 * 坐标在 z=0 平面上，y 向上，theta 逆时针为正。
 */
export function pivotStageOrigin(
  origin: { x: number; y: number },
  pivot: { x: number; y: number },
  theta: number,
  target = new THREE.Vector3()
): THREE.Vector3 {
  const dx = origin.x - pivot.x;
  const dy = origin.y - pivot.y;
  const c = Math.cos(theta);
  const s = Math.sin(theta);
  return target.set(pivot.x + c * dx - s * dy, pivot.y + s * dx + c * dy, 0);
}

const unprojectOrigin = new THREE.Vector3();
const unprojectDir = new THREE.Vector3();

/**
 * 把屏幕 NDC 坐标沿相机射线投到 z=0 平面。每帧都会调用，所以复用临时向量、不分配内存。
 */
export function unprojectNdcToZ0(
  ndcX: number,
  ndcY: number,
  camera: THREE.Camera,
  target = new THREE.Vector3()
): THREE.Vector3 {
  camera.updateMatrixWorld();
  const origin = unprojectOrigin.setFromMatrixPosition(camera.matrixWorld);
  const point = unprojectDir.set(ndcX, ndcY, 0.5).unproject(camera);
  const dz = point.z - origin.z;
  if (Math.abs(dz) < 1e-6) {
    // 射线和平面平行（正交相机侧视等极端情况）：直接取该点在平面上的投影
    return target.set(point.x, point.y, 0);
  }
  const t = -origin.z / dz;
  return target.set(
    origin.x + (point.x - origin.x) * t,
    origin.y + (point.y - origin.y) * t,
    0
  );
}

/**
 * 累计头部区域的平滑水平移动，检测来回抚摸动作（>= 2 次换向且 >= 24px）。
 */
export class HeadRubDetector {
  private static readonly IDLE_RESET_MS = 650;
  private lastDir: -1 | 0 | 1 = 0;
  private reversals = 0;
  private accumDist = 0;
  private lastMoveMs = Number.NEGATIVE_INFINITY;
  private lastTriggerMs = Number.NEGATIVE_INFINITY;

  reset(): void {
    this.lastDir = 0;
    this.reversals = 0;
    this.accumDist = 0;
    this.lastMoveMs = Number.NEGATIVE_INFINITY;
  }

  update(
    x: number,
    y: number,
    dx: number,
    hitbox: HitboxRect,
    nowMs = performance.now()
  ): boolean {
    const inHeadZone =
      hitbox.w > 0 &&
      hitbox.h > 0 &&
      x >= hitbox.x &&
      x <= hitbox.x + hitbox.w &&
      y >= hitbox.y &&
      y <= hitbox.y + hitbox.h * 0.42;

    if (!inHeadZone) {
      this.reset();
      return false;
    }

    if (!Number.isFinite(dx) || Math.abs(dx) <= 0.5) {
      return false;
    }

    if (nowMs - this.lastMoveMs > HeadRubDetector.IDLE_RESET_MS) {
      this.lastDir = 0;
      this.reversals = 0;
      this.accumDist = 0;
    }
    this.lastMoveMs = nowMs;

    this.accumDist += Math.abs(dx);
    const dir: -1 | 1 = dx > 0 ? 1 : -1;
    if (this.lastDir !== 0 && dir !== this.lastDir) {
      this.reversals += 1;
    }
    this.lastDir = dir;

    if (
      this.reversals >= 2 &&
      this.accumDist >= 24 &&
      nowMs - this.lastTriggerMs >= 350
    ) {
      this.reversals = 0;
      this.accumDist = 0;
      this.lastTriggerMs = nowMs;
      return true;
    }

    return false;
  }
}

/**
 * 桌宠交互状态机与渲染调度器：负责直接交互优先级仲裁、视线追踪与帧步长截断（dt <= 0.1s）。
 */
export class PetFSM {
  private readonly formCoordinator: FormCoordinator;
  private readonly boneController: BoneController;
  private readonly heixiu: HeixiuEffect;
  private readonly onSound?: (kind: 'greet' | 'pet') => void;

  private viewportWidth: number;
  private viewportHeight: number;
  private readonly groundRatioY: number;
  private motionAnimation: BaseAnimType | undefined;
  private externalPoseActive = false;

  private state: PetInteractionState = 'idle';
  private baseAnim: BaseAnimType = 'idle';
  private screenX: number;
  private screenY: number;
  private groundY: number;

  private idleSec = 0;
  private isHidden = false;
  private thinkingActive = false;
  private lastStepDt = 0;
  private elapsedMs = 0;
  private stateTimer = 0;

  private clickTimestamps: number[] = [];
  private cornerMini = false;
  private preCornerMiniAnim: BaseAnimType = 'idle';
  private disposed = false;

  constructor(deps: PetFSMDeps) {
    this.formCoordinator = deps.formCoordinator;
    this.boneController = deps.boneController;
    this.heixiu = deps.heixiu;
    this.onSound = deps.onSound;

    this.viewportWidth =
      deps.viewportWidth && deps.viewportWidth > 0
        ? deps.viewportWidth
        : DEFAULT_VIEWPORT_W;
    this.viewportHeight =
      deps.viewportHeight && deps.viewportHeight > 0
        ? deps.viewportHeight
        : DEFAULT_VIEWPORT_H;
    this.groundRatioY = deps.groundRatioY ?? DEFAULT_GROUND_RATIO_Y;

    this.groundY = this.viewportHeight * this.groundRatioY;
    this.screenX = this.viewportWidth * 0.5;
    this.screenY = this.groundY;
  }

  private setBaseAnimSafe(anim: BaseAnimType): void {
    const prev = this.baseAnim;
    this.baseAnim = anim;
    if (prev === 'sleep' && anim !== 'sleep') this.boneController.clearFlash();
    if (!this.motionAnimation) this.formCoordinator.getAdapter()?.setBaseAnim(anim);
    if (!this.externalPoseActive && !this.thinkingActive && this.state === 'idle') {
      if (anim === 'sleep' && prev !== 'sleep') {
        this.boneController.clearGaze();
        this.boneController.setTargetPose({
          eye: 'sleepy',
          ears: 'droop',
          tail_speed: 0.25,
        });
      } else if (prev === 'sleep' && anim !== 'sleep' && this.boneController.getCurrentEye() === 'sleepy') {
        this.boneController.setTargetPose(undefined);
      }
    }
  }

  computeTargetFps(
    idleSec = this.idleSec,
    isHidden = this.isHidden
  ): 60 | 24 | 0 {
    return computeTargetFps(idleSec, isHidden);
  }

  getTargetFps(): 60 | 24 | 0 {
    return computeTargetFps(this.idleSec, this.isHidden);
  }

  getState(): PetInteractionState {
    return this.state;
  }

  getBaseAnim(): BaseAnimType {
    return this.baseAnim;
  }

  setManualBaseAnim(anim: BaseAnimType): void {
    if (this.disposed) {
      return;
    }
    this.idleSec = 0;
    this.state = 'idle';
    if (!this.cornerMini) {
      this.preCornerMiniAnim = anim;
    }
    this.heixiu.setSignText(undefined);
    this.boneController.setTargetPose(undefined);
    this.formCoordinator.getAdapter()?.stopClip?.();
    if (anim === 'stretch') {
      this.state = 'ai_action';
      this.stateTimer = 3.2;
      this.setBaseAnimSafe('stretch');
    } else {
      this.setBaseAnimSafe(anim);
    }
  }

  isCornerMini(): boolean {
    return this.cornerMini;
  }

  setCornerMini(active: boolean): void {
    if (this.disposed) {
      return;
    }
    const next = Boolean(active);
    if (next === this.cornerMini) {
      return;
    }
    this.cornerMini = next;

    if (next) {
      this.preCornerMiniAnim =
        this.baseAnim === 'walk'
          ? 'idle'
          : this.baseAnim;
      if (this.baseAnim !== 'sleep') {
        this.setBaseAnimSafe('sit');
      }
      return;
    }

    if (this.baseAnim === 'sit') {
      this.setBaseAnimSafe(this.preCornerMiniAnim === 'sit' ? 'sit' : 'idle');
    }
  }

  syncMountedAdapter(
    adapter: PetRigAdapter | null = this.formCoordinator.getAdapter()
  ): void {
    if (this.disposed || !adapter) {
      return;
    }
    adapter.setBaseAnim(this.motionAnimation ?? this.baseAnim);
  }

  setDesktopAnimation(anim?: BaseAnimType): void {
    if (this.motionAnimation === anim) return;
    this.motionAnimation = anim;
    if (anim === 'drag') {
      // 正摸着头就被拎起来：享受的表情和“好舒服”马上收掉，不能一边吃惊一边挂着
      if (this.state === 'petting') this.finishReaction();
      this.boneController.clearFlash();
    }
    this.formCoordinator.getAdapter()?.setBaseAnim(anim ?? this.baseAnim);
    this.notifyActivity();
  }

  setPerformanceBase(anim: BaseAnimType): void {
    this.setBaseAnimSafe(anim);
  }

  setThinkingActive(active: boolean): void {
    this.thinkingActive = active;
    if (active) {
      this.idleSec = 0;
      this.boneController.clearGaze();
      this.boneController.clearFlash();
    }
  }

  setExternalPoseActive(active: boolean): void {
    this.externalPoseActive = active;
    if (active) {
      this.idleSec = 0;
      this.state = 'idle';
      this.stateTimer = 0;
      this.boneController.clearGaze();
      this.formCoordinator.getAdapter()?.setGazeTarget(0, 0);
    }
  }

  getPosition(): { x: number; y: number } {
    return { x: this.screenX, y: this.screenY };
  }

  getIdleSec(): number {
    return this.idleSec;
  }

  getIsHidden(): boolean {
    return this.isHidden;
  }

  getLastStepDt(): number {
    return this.lastStepDt;
  }

  setViewportSize(width: number, height: number): void {
    if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) {
      return;
    }
    const ratioX = this.viewportWidth > 0 ? this.screenX / this.viewportWidth : 0.5;
    this.viewportWidth = width;
    this.viewportHeight = height;
    this.groundY = height * this.groundRatioY;
    this.screenX = clampFinite(ratioX * width, 0, width, width * 0.5);
    this.screenY = this.groundY;
  }

  setHidden(hidden: boolean): void {
    this.isHidden = Boolean(hidden);
  }

  notifyActivity(): void {
    this.idleSec = 0;
  }

  setCursorPosition(x: number, y: number): void {
    if (this.externalPoseActive || this.thinkingActive || this.baseAnim === 'sleep') {
      this.boneController.clearGaze();
      return;
    }
    const adapter = this.formCoordinator.getAdapter();
    if (!adapter || !Number.isFinite(x) || !Number.isFinite(y)) {
      return;
    }

    const spanX = Math.max(120, this.viewportWidth * 0.35);
    const spanY = Math.max(120, this.viewportHeight * 0.35);
    const headAnchorY = this.screenY - 90;

    const nx = clampFinite((x - this.screenX) / spanX, -1, 1, 0);
    const ny = clampFinite((headAnchorY - y) / spanY, -1, 1, 0);
    adapter.setGazeTarget(nx, ny);

    if (this.state === 'idle') {
      this.boneController.setGaze(nx * 24, -ny * 16);
    } else {
      this.boneController.clearGaze();
    }
  }

  setPosition(screenX: number, screenY = this.groundY): void {
    if (this.disposed) {
      return;
    }
    this.idleSec = 0;
    this.screenX = clampFinite(screenX, 0, this.viewportWidth, this.screenX);
    this.screenY = clampFinite(screenY, 0, this.viewportHeight, this.groundY);
  }

  /** 正在说话、跳舞、演动作（导演安排的，或设置里点的预览） */
  private isPerforming(): boolean {
    if (this.externalPoseActive) return true;
    if (this.state !== 'idle') return false;
    const clip = this.formCoordinator.getAdapter()?.getActiveClip?.();
    return Boolean(clip && !BASE_CLIP_IDS.has(clip));
  }

  onPetHead(): void {
    if (this.disposed || this.thinkingActive) {
      return;
    }
    this.idleSec = 0;
    if (this.isPerforming() || this.baseAnim === 'sleep') {
      // 舞照跳、觉照睡，只眯眼、抖耳朵、冒爱心；动作、姿势和它举的牌子都不碰
      this.onSound?.('pet');
      this.boneController.flashExpression('happy_squint', 'twitch', PETTING_SEC);
      return;
    }
    this.heixiu.setSignText('好舒服');
    this.state = 'petting';
    this.stateTimer = PETTING_SEC;
    this.onSound?.('pet');

    const keepAnim: BaseAnimType = this.baseAnim === 'sit' ? 'sit' : 'idle';
    this.setBaseAnimSafe(keepAnim);
    this.boneController.setTargetPose({
      eye: 'happy_squint',
      ears: 'twitch',
      head_pitch: -10,
      head_roll: 8,
      spine_arch: -0.2,
      tail_speed: 1.9,
    });
  }

  /** 清空连点计数，让紧接着的点击不会凑满 4 下触发“吓了一跳”。 */
  resetClickStreak(): void {
    this.clickTimestamps = [];
  }

  onClick(timestampMs?: number): void {
    if (this.disposed) {
      return;
    }
    this.idleSec = 0;
    // 思考中点它不打招呼：不然“思考中…”的牌子和姿势会被换掉，看着像没在想了（双击开聊天不受影响）
    if (this.thinkingActive) {
      this.clickTimestamps = [];
      return;
    }

    const now =
      timestampMs !== undefined && Number.isFinite(timestampMs)
        ? timestampMs
        : this.elapsedMs;

    this.clickTimestamps = this.clickTimestamps.filter(
      (t) => now >= t && now - t <= RAPID_CLICK_WINDOW_MS
    );
    this.clickTimestamps.push(now);

    if (this.clickTimestamps.length >= RAPID_CLICK_THRESHOLD) {
      this.clickTimestamps = [];
      this.state = 'startled';
      this.stateTimer = 2.0;
      this.formCoordinator.getAdapter()?.stopClip?.();
      this.setBaseAnimSafe('idle');
      this.heixiu.setSignText('吓了一跳！');
      this.boneController.setTargetPose({
        eye: 'shock',
        ears: 'airplane_angry',
        spine_arch: 0.85,
        head_pitch: -12,
        tail_speed: 2.8,
      });
      return;
    }

    const canAnimateClip = this.baseAnim !== 'sit';
    const count = this.clickTimestamps.length;

    if (count === 2) {
      this.state = 'playful';
      this.stateTimer = 2.2;
      this.onSound?.('greet');
      this.setBaseAnimSafe(this.baseAnim === 'sit' ? 'sit' : 'idle');
      if (canAnimateClip) {
        this.formCoordinator.getAdapter()?.playClip?.('clap', { loop: true });
      }
      this.heixiu.setSignText('好开心！');
      this.boneController.setTargetPose({
        eye: 'star',
        ears: 'twitch',
        head_roll: -10,
        tail_speed: 2.0,
      });
      return;
    }

    if (count === 3) {
      this.state = 'playful';
      this.stateTimer = 2.4;
      this.onSound?.('greet');
      this.setBaseAnimSafe(this.baseAnim === 'sit' ? 'sit' : 'idle');
      if (canAnimateClip) {
        this.formCoordinator.getAdapter()?.playClip?.('happy_jump', { loop: false });
      }
      this.heixiu.setSignText('再来一次♪');
      this.boneController.setTargetPose({
        eye: 'happy_squint',
        ears: 'alert',
        body_yaw: 16,
        tail_speed: 2.4,
      });
      return;
    }

    if (this.state === 'idle' || this.state === 'greeting' || this.state === 'playful') {
      this.state = 'greeting';
      this.stateTimer = 3.93;
      this.onSound?.('greet');
      this.setBaseAnimSafe(this.baseAnim === 'sit' ? 'sit' : 'idle');
      if (canAnimateClip) {
        this.formCoordinator.getAdapter()?.playClip?.('greet', { loop: false });
      }
      this.heixiu.setSignText('你好呀');
      this.boneController.setTargetPose({
        head_roll: -8,
        ears: 'alert',
        tail_speed: 1.4,
      });
    }
  }

  /** 摸头、打招呼这些反应演完：原来坐着的继续坐着（和菜单里“起来走走”对得上），别的回到站着 */
  private finishReaction(): void {
    this.state = 'idle';
    this.setBaseAnimSafe(this.cornerMini || this.baseAnim === 'sit' ? 'sit' : 'idle');
    this.boneController.setTargetPose(undefined);
    this.formCoordinator.getAdapter()?.stopClip?.();
    this.heixiu.setSignText(undefined);
  }

  step(rawDt: number): void {
    if (
      this.disposed ||
      this.isHidden ||
      !Number.isFinite(rawDt) ||
      rawDt <= 0
    ) {
      return;
    }

    const dt = Math.min(Math.max(rawDt, 0), MAX_FRAME_DT);
    this.lastStepDt = dt;
    this.elapsedMs += dt * 1000;

    const mayIdleDecay =
      this.state === 'idle' &&
      !this.externalPoseActive &&
      !this.thinkingActive &&
      (!this.motionAnimation || this.motionAnimation === 'idle') &&
      (this.baseAnim === 'idle' || this.baseAnim === 'sit');
    if (mayIdleDecay) {
      this.idleSec += dt;
    } else {
      this.idleSec = 0;
    }

    switch (this.state) {
      case 'greeting':
      case 'petting':
      case 'playful':
      case 'startled':
      case 'ai_action': {
        this.stateTimer -= dt;
        if (this.stateTimer <= 0) this.finishReaction();
        break;
      }
      case 'idle':
      default:
        break;
    }

    // 在推进 VRM 与弹簧骨物理前应用阻尼后的目标姿态偏移
    const adapter = this.formCoordinator.getAdapter();
    if (adapter) {
      this.boneController.update(dt, adapter);
      adapter.update(dt);
    }
    this.heixiu.update(dt);
  }

  dispose(): void {
    if (this.disposed) {
      return;
    }
    this.disposed = true;
    this.clickTimestamps = [];
  }
}

export interface PetPointerControllerOptions {
  domElement: HTMLElement;
  windowTarget?: Pick<Window, 'addEventListener' | 'removeEventListener'>;
  petFSM: PetFSM;
  headRubDetector: HeadRubDetector;
  getPetHitbox: () => HitboxRect;
  isPointInPetHitbox: (x: number, y: number) => boolean;
  isOrbitMode?: () => boolean;
  onOrbitMove?: (dx: number, dy: number) => void;
  onNativeDrag?: (x: number, y: number) => void;
  onPetPointerDown?: () => void;
  onPetDoubleClick?: () => void;
  /** 认出双击后再等多久才开聊天，期间来第 3 下就当成连点逗小黑，不开窗。 */
  doubleClickDelayMs?: number;
  /** 两下点击最多隔多久算双击，默认 500 毫秒（Windows 默认值），启动后会换成系统里设的值。 */
  doubleClickWindowMs?: number;
  now?: () => number;
}

export const DEFAULT_DOUBLE_CLICK_WINDOW_MS = 500;
export const DEFAULT_DOUBLE_CLICK_CONFIRM_MS = 170;

const DRAG_THRESHOLD_PX = 5;

/**
 * 协调指针捕获、非冲突悬停摸头、全身任意部位拖拽、左键即时互动以及失焦/取消清理。
 */
export class PetPointerController {
  private readonly domElement: HTMLElement;
  private readonly windowTarget: Pick<Window, 'addEventListener' | 'removeEventListener'>;
  private readonly petFSM: PetFSM;
  private readonly headRubDetector: HeadRubDetector;
  private readonly getPetHitbox: () => HitboxRect;
  private readonly isPointInPetHitbox: (x: number, y: number) => boolean;
  private readonly isOrbitMode?: () => boolean;
  private readonly onOrbitMove?: (dx: number, dy: number) => void;
  private readonly onNativeDrag?: (x: number, y: number) => void;
  private readonly onPetPointerDown?: () => void;
  private readonly onPetDoubleClick?: () => void;
  private readonly doubleClickDelayMs: number;
  private doubleClickWindowMs: number;
  private readonly now: () => number;
  private readonly ac = new AbortController();

  private pointerDown = false;
  private pointerMoved = false;
  private pointerOnPet = false;
  private activePointerId: number | null = null;
  private capturedPointerId: number | null = null;
  private pointerStartX = 0;
  private pointerStartY = 0;
  private lastPointerX = 0;
  private lastPointerY = 0;
  private hasLastPointer = false;
  private lastPetTapAt = Number.NEGATIVE_INFINITY;
  private lastPetTapX = 0;
  private lastPetTapY = 0;
  private pendingDoubleClickTimer: ReturnType<typeof setTimeout> | null = null;
  private disposed = false;

  constructor(options: PetPointerControllerOptions) {
    this.domElement = options.domElement;
    this.windowTarget = options.windowTarget ?? window;
    this.petFSM = options.petFSM;
    this.headRubDetector = options.headRubDetector;
    this.getPetHitbox = options.getPetHitbox;
    this.isPointInPetHitbox = options.isPointInPetHitbox;
    this.isOrbitMode = options.isOrbitMode;
    this.onOrbitMove = options.onOrbitMove;
    this.onNativeDrag = options.onNativeDrag;
    this.onPetPointerDown = options.onPetPointerDown;
    this.onPetDoubleClick = options.onPetDoubleClick;
    this.doubleClickDelayMs = options.doubleClickDelayMs ?? DEFAULT_DOUBLE_CLICK_CONFIRM_MS;
    this.doubleClickWindowMs = PetPointerController.sanitizeDoubleClickWindow(
      options.doubleClickWindowMs ?? DEFAULT_DOUBLE_CLICK_WINDOW_MS
    );
    this.now = options.now ?? (() => performance.now());

    this.domElement.addEventListener(
      'pointerdown',
      (evt) => {
        this.handlePointerDown(evt);
      },
      { signal: this.ac.signal }
    );
    this.domElement.addEventListener(
      'pointercancel',
      (evt) => {
        this.endInteraction(false, evt.pointerId);
      },
      { signal: this.ac.signal }
    );
    this.windowTarget.addEventListener(
      'pointermove',
      (evt) => {
        this.handlePointerMove(evt as PointerEvent);
      },
      { signal: this.ac.signal }
    );
    this.windowTarget.addEventListener(
      'pointerup',
      (evt) => {
        this.endInteraction(true, (evt as PointerEvent).pointerId);
      },
      { signal: this.ac.signal }
    );
    this.windowTarget.addEventListener(
      'pointercancel',
      (evt) => {
        this.endInteraction(false, (evt as PointerEvent).pointerId);
      },
      { signal: this.ac.signal }
    );
    this.windowTarget.addEventListener(
      'blur',
      () => {
        this.endInteraction(false);
      },
      { signal: this.ac.signal }
    );
  }

  private releaseCapture(): void {
    if (this.capturedPointerId === null) {
      return;
    }
    const pointerId = this.capturedPointerId;
    this.capturedPointerId = null;
    try {
      const hasCapture =
        typeof this.domElement.hasPointerCapture === 'function'
          ? this.domElement.hasPointerCapture(pointerId)
          : true;
      if (hasCapture) {
        this.domElement.releasePointerCapture?.(pointerId);
      }
    } catch {
      // 忽略浏览器已主动释放指针捕获时的异常
    }
  }

  private handlePointerDown(evt: PointerEvent): void {
    if (this.disposed || this.pointerDown || evt.isPrimary === false) {
      return;
    }
    if (evt.button !== undefined && evt.button !== 0) {
      return;
    }

    this.pointerDown = true;
    this.pointerMoved = false;
    this.pointerOnPet = this.isPointInPetHitbox(evt.clientX, evt.clientY);
    if (this.pointerOnPet) this.onPetPointerDown?.();
    this.headRubDetector.reset();
    this.pointerStartX = evt.clientX;
    this.pointerStartY = evt.clientY;
    this.lastPointerX = evt.clientX;
    this.lastPointerY = evt.clientY;
    this.hasLastPointer = true;
    this.activePointerId = typeof evt.pointerId === 'number' ? evt.pointerId : null;
    this.releaseCapture();

    if (this.pointerOnPet && typeof evt.pointerId === 'number') {
      try {
        this.domElement.setPointerCapture?.(evt.pointerId);
        this.capturedPointerId = evt.pointerId;
      } catch {
        // 忽略不支持指针捕获的测试环境异常
      }
    }
  }

  private handlePointerMove(evt: PointerEvent): void {
    if (this.disposed) {
      return;
    }

    if (evt.isPrimary === false || (this.activePointerId !== null && evt.pointerId !== this.activePointerId)) return;

    const currentNow = this.now();
    const dx = this.hasLastPointer ? evt.clientX - this.lastPointerX : 0;
    const dy = this.hasLastPointer ? evt.clientY - this.lastPointerY : 0;
    this.lastPointerX = evt.clientX;
    this.lastPointerY = evt.clientY;
    this.hasLastPointer = true;

    if (this.pointerDown) {
      const totalMove = Math.hypot(
        evt.clientX - this.pointerStartX,
        evt.clientY - this.pointerStartY
      );
      if (totalMove > DRAG_THRESHOLD_PX) {
        this.pointerMoved = true;
      }

      if (this.isOrbitMode?.() && evt.buttons === 1) {
        this.onOrbitMove?.(dx, dy);
        this.petFSM.notifyActivity();
        return;
      }

      if (!this.isOrbitMode?.() && this.pointerOnPet && totalMove > DRAG_THRESHOLD_PX && this.onNativeDrag) {
        this.endInteraction(false);
        this.onNativeDrag(this.pointerStartX, this.pointerStartY);
      }
      return;
    }

    this.petFSM.setCursorPosition(evt.clientX, evt.clientY);

    // 仅在鼠标未按下时检测头部来回轻擦，彻底隔离按键拖拽与摸头反馈
    if (!this.isOrbitMode?.() && (evt.buttons === undefined || evt.buttons === 0)) {
      if (this.isPointInPetHitbox(evt.clientX, evt.clientY)) {
        if (this.headRubDetector.update(evt.clientX, evt.clientY, dx, this.getPetHitbox(), currentNow)) {
          this.petFSM.onPetHead();
        }
      } else {
        this.headRubDetector.reset();
      }
    } else {
      this.headRubDetector.reset();
    }
  }

  private clearDoubleClickTimer(): void {
    if (this.pendingDoubleClickTimer !== null) {
      clearTimeout(this.pendingDoubleClickTimer);
      this.pendingDoubleClickTimer = null;
    }
  }

  private endInteraction(triggerClick: boolean, pointerId?: number): void {
    if (!this.pointerDown) {
      return;
    }
    if (
      pointerId !== undefined &&
      this.activePointerId !== null &&
      pointerId !== this.activePointerId
    ) {
      return;
    }

    this.pointerDown = false;
    this.activePointerId = null;
    this.releaseCapture();

    if (triggerClick && !this.pointerMoved && this.pointerOnPet) {
      const clickAt = this.now();
      this.petFSM.onClick(clickAt);
      if (this.onPetDoubleClick) {
        const withinWindow =
          clickAt >= this.lastPetTapAt &&
          clickAt - this.lastPetTapAt <= this.doubleClickWindowMs &&
          Math.hypot(
            this.lastPointerX - this.lastPetTapX,
            this.lastPointerY - this.lastPetTapY
          ) <= 14;
        if (this.pendingDoubleClickTimer !== null) {
          this.clearDoubleClickTimer();
          this.lastPetTapAt = clickAt;
          this.lastPetTapX = this.lastPointerX;
          this.lastPetTapY = this.lastPointerY;
        } else if (withinWindow) {
          this.lastPetTapAt = Number.NEGATIVE_INFINITY;
          // 双击是要开聊天，不算进“连点 4 下吓一跳”的次数
          this.petFSM.resetClickStreak();
          if (this.doubleClickDelayMs <= 0) {
            this.onPetDoubleClick();
          } else {
            this.pendingDoubleClickTimer = setTimeout(() => {
              this.pendingDoubleClickTimer = null;
              if (!this.disposed) {
                this.onPetDoubleClick?.();
              }
            }, this.doubleClickDelayMs);
          }
        } else {
          this.lastPetTapAt = clickAt;
          this.lastPetTapX = this.lastPointerX;
          this.lastPetTapY = this.lastPointerY;
        }
      }
    }

    this.pointerOnPet = false;
    this.pointerMoved = false;
  }

  /** 换成系统里设的双击速度（毫秒），限制在 200–900。 */
  setDoubleClickWindowMs(ms: number): void {
    this.doubleClickWindowMs = PetPointerController.sanitizeDoubleClickWindow(ms);
  }

  getDoubleClickWindowMs(): number {
    return this.doubleClickWindowMs;
  }

  private static sanitizeDoubleClickWindow(ms: number): number {
    if (!Number.isFinite(ms) || ms <= 0) return DEFAULT_DOUBLE_CLICK_WINDOW_MS;
    return Math.min(900, Math.max(200, Math.round(ms)));
  }

  cancel(): void {
    this.clearDoubleClickTimer();
    this.endInteraction(false);
  }

  dispose(): void {
    if (this.disposed) {
      return;
    }
    this.disposed = true;
    this.clearDoubleClickTimer();
    this.endInteraction(false);
    this.ac.abort();
  }
}
