import * as THREE from 'three';
import type { BoneController } from './boneController';
import type { FormCoordinator } from './formCoordinator';
import type { HeixiuEffect } from './heixiuEffect';
import type {
  BaseAnimType,
  HitboxRect,
  PetActionPayload,
  PetRigAdapter,
} from '../types/protocol';

export type PetInteractionState =
  | 'idle'
  | 'patrol'
  | 'dragging'
  | 'petting'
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
  edgeThresholdPx?: number;
  safeMarginPx?: number;
  patrolIntervalSec?: number;
  desktopPhysics?: boolean;
}

const MAX_FRAME_DT = 0.1;
const IDLE_THROTTLE_SEC = 10;
const RAPID_CLICK_WINDOW_MS = 1200;
const RAPID_CLICK_THRESHOLD = 4;
const DEFAULT_VIEWPORT_W = 1280;
const DEFAULT_VIEWPORT_H = 720;
const DEFAULT_GROUND_RATIO_Y = 0.86;
const DEFAULT_EDGE_THRESHOLD_PX = 48;
const DEFAULT_SAFE_MARGIN_PX = 140;
const DEFAULT_PATROL_INTERVAL_SEC = 7.5;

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
 * Computes target render cadence based on idle duration and visibility:
 * - hidden -> 0 FPS (pause rAF)
 * - idle >= 10s -> 24 FPS
 * - active (< 10s) -> 60 FPS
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
 * Projects an Object3D's world-space Box3 into logical CSS pixel coordinates.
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
 * Unprojects screen NDC coordinates onto the world `z = 0` plane along the camera ray.
 */
export function unprojectNdcToZ0(
  ndcX: number,
  ndcY: number,
  camera: THREE.Camera,
  target = new THREE.Vector3()
): THREE.Vector3 {
  camera.updateMatrixWorld();
  const origin = new THREE.Vector3().setFromMatrixPosition(camera.matrixWorld);
  const point = new THREE.Vector3(ndcX, ndcY, 0.5).unproject(camera);
  const dir = point.sub(origin);
  if (Math.abs(dir.z) < 1e-6) {
    return target.set(point.x, point.y, 0);
  }
  const t = -origin.z / dir.z;
  return target.copy(origin).addScaledVector(dir, t).setZ(0);
}

/**
 * Accumulates smooth horizontal pointer motion within the pet's upper head region
 * and detects back-and-forth rubbing gestures (>= 2 direction reversals & >= 24px).
 */
export class HeadRubDetector {
  private lastDir: -1 | 0 | 1 = 0;
  private reversals = 0;
  private accumDist = 0;
  private lastTriggerMs = Number.NEGATIVE_INFINITY;

  reset(): void {
    this.lastDir = 0;
    this.reversals = 0;
    this.accumDist = 0;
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
 * Pure Three.js-compatible interaction state machine & priority arbiter:
 * A direct interaction takes priority over an action or an autonomous patrol.
 * Enforces dt <= 0.1s clamping across all subsystems (including unhide recovery).
 */
export class PetFSM {
  private readonly formCoordinator: FormCoordinator;
  private readonly boneController: BoneController;
  private readonly heixiu: HeixiuEffect;

  private viewportWidth: number;
  private viewportHeight: number;
  private readonly groundRatioY: number;
  private readonly edgeThresholdPx: number;
  private readonly safeMarginPx: number;
  private readonly patrolIntervalSec: number;
  private readonly desktopPhysics: boolean;
  private motionAnimation: BaseAnimType | undefined;
  private externalPoseActive = false;

  private state: PetInteractionState = 'idle';
  private baseAnim: BaseAnimType = 'idle';
  private screenX: number;
  private screenY: number;
  private groundY: number;

  private idleSec = 0;
  private isHidden = false;
  private lastStepDt = 0;
  private elapsedMs = 0;

  private stateTimer = 0;
  private patrolCooldown: number;
  private patrolTargetX: number;
  private patrolDirection = 1;

  private dragTilt = 0;
  private dragOffsetX = 0;
  private dragOffsetY = 0;
  private fallVelY = 0;
  private isFalling = false;
  private squashTimer = 0;

  private facingYaw = 0;
  private portalMoveInFlight = false;

  private clickTimestamps: number[] = [];
  private cornerMini = false;
  private preCornerMiniAnim: BaseAnimType = 'idle';
  private disposed = false;

  constructor(deps: PetFSMDeps) {
    this.formCoordinator = deps.formCoordinator;
    this.boneController = deps.boneController;
    this.heixiu = deps.heixiu;
    this.desktopPhysics = deps.desktopPhysics ?? false;

    this.viewportWidth =
      deps.viewportWidth && deps.viewportWidth > 0
        ? deps.viewportWidth
        : DEFAULT_VIEWPORT_W;
    this.viewportHeight =
      deps.viewportHeight && deps.viewportHeight > 0
        ? deps.viewportHeight
        : DEFAULT_VIEWPORT_H;
    this.groundRatioY = deps.groundRatioY ?? DEFAULT_GROUND_RATIO_Y;
    this.edgeThresholdPx = deps.edgeThresholdPx ?? DEFAULT_EDGE_THRESHOLD_PX;
    this.safeMarginPx = deps.safeMarginPx ?? DEFAULT_SAFE_MARGIN_PX;
    this.patrolIntervalSec =
      deps.patrolIntervalSec ?? DEFAULT_PATROL_INTERVAL_SEC;

    this.groundY = this.viewportHeight * this.groundRatioY;
    this.screenX = this.viewportWidth * 0.5;
    this.screenY = this.groundY;
    this.patrolCooldown = this.patrolIntervalSec;
    this.patrolTargetX = this.screenX;
  }

  private getEffectiveSafeMargin(): number {
    return Math.min(this.safeMarginPx, this.viewportWidth * 0.35);
  }

  private setBaseAnimSafe(anim: BaseAnimType): void {
    this.baseAnim = anim;
    if (!this.motionAnimation) this.formCoordinator.getAdapter()?.setBaseAnim(anim);
  }

  private isAtEdge(x: number): boolean {
    return x <= this.edgeThresholdPx || x >= this.viewportWidth - this.edgeThresholdPx;
  }

  private triggerPortalReposition(targetX?: number): void {
    if (this.desktopPhysics || this.disposed || this.portalMoveInFlight) {
      return;
    }

    const safeMargin = this.getEffectiveSafeMargin();
    const minX = safeMargin;
    const maxX = Math.max(minX, this.viewportWidth - safeMargin);

    let resolvedX: number;
    if (targetX !== undefined && Number.isFinite(targetX)) {
      resolvedX = Math.min(Math.max(targetX, minX), maxX);
    } else if (this.screenX <= this.viewportWidth * 0.5) {
      resolvedX = Math.min(maxX, Math.max(minX, minX + 40));
    } else {
      resolvedX = Math.max(minX, Math.min(maxX, maxX - 40));
    }

    this.portalMoveInFlight = true;
    void this.heixiu
      .playPortalTransition(() => {
        if (this.disposed || this.state === 'dragging') {
          return;
        }
        this.screenX = resolvedX;
        this.screenY = this.groundY;
        this.facingYaw = 0;
      })
      .catch(() => undefined)
      .finally(() => {
        this.portalMoveInFlight = false;
      });
  }

  private startPatrol(): void {
    const safeMargin = this.getEffectiveSafeMargin();
    const span = Math.max(40, this.viewportWidth - safeMargin * 2);
    this.patrolDirection *= -1;
    const offset = this.patrolDirection * Math.min(120, span * 0.25);
    this.patrolTargetX = clampFinite(
      this.screenX + offset,
      safeMargin,
      this.viewportWidth - safeMargin,
      this.viewportWidth * 0.5
    );
    this.state = 'patrol';
    this.stateTimer = 2.4;
    this.setBaseAnimSafe('walk');
  }

  private returnFromEdge(): void {
    this.screenY = this.groundY;
    this.isFalling = false;
    this.fallVelY = 0;
    this.state = 'idle';
    this.setBaseAnimSafe('idle');
    this.boneController.setTargetPose(undefined);
    this.triggerPortalReposition();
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
    if (this.disposed || this.state === 'dragging') {
      return;
    }
    this.idleSec = 0;
    this.state = 'idle';
    this.facingYaw = 0;
    if (!this.cornerMini) {
      this.preCornerMiniAnim = anim;
    }
    this.heixiu.setSignText(undefined);
    this.boneController.setTargetPose(undefined);
    if (anim === 'walk' && !this.desktopPhysics && !this.cornerMini) {
      this.startPatrol();
    } else if (anim === 'stretch') {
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
      this.facingYaw = 0;
      if (this.state === 'patrol') {
        this.state = 'idle';
      }
      if (
        this.state !== 'dragging' &&
        this.baseAnim !== 'sleep'
      ) {
        this.setBaseAnimSafe('sit');
      }
      return;
    }

    this.patrolCooldown = this.patrolIntervalSec;
    if (
      this.state !== 'dragging' &&
      this.baseAnim === 'sit'
    ) {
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
    this.formCoordinator.getAdapter()?.setBaseAnim(anim ?? this.baseAnim);
    this.notifyActivity();
  }

  setPerformanceBase(anim: BaseAnimType): void {
    this.setBaseAnimSafe(anim);
  }

  setExternalPoseActive(active: boolean): void {
    this.externalPoseActive = active;
    if (active && this.state !== 'dragging') {
      this.state = 'idle';
      this.stateTimer = 0;
    }
  }

  getPosition(): { x: number; y: number } {
    return { x: this.screenX, y: this.screenY };
  }

  getFacingYaw(): number {
    return this.facingYaw;
  }

  getDragTilt(): number {
    return this.dragTilt;
  }

  getBounceScale(): { x: number; y: number } {
    if (this.squashTimer <= 0) {
      return { x: 1, y: 1 };
    }
    const t = 1 - this.squashTimer / 0.24;
    const wave = Math.sin(t * Math.PI * 2) * (1 - t) * 0.14;
    return {
      x: 1 + wave,
      y: Math.max(0.75, 1 - wave),
    };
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
    if (this.state !== 'dragging' && !this.isFalling) {
      this.screenY = this.groundY;
    }
  }

  setHidden(hidden: boolean): void {
    this.isHidden = Boolean(hidden);
  }

  notifyActivity(): void {
    this.idleSec = 0;
  }

  setCursorPosition(x: number, y: number): void {
    if (this.externalPoseActive) return;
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

    if (this.state === 'idle' || this.state === 'patrol') {
      this.boneController.setTargetPose({
        head_yaw: nx * 24,
        head_pitch: -ny * 16,
      });
    }
  }

  startDrag(screenX: number, screenY: number): void {
    if (this.disposed) {
      return;
    }
    this.idleSec = 0;
    this.heixiu.setSignText(undefined);
    this.state = 'dragging';
    this.stateTimer = 0;
    this.facingYaw = 0;
    this.isFalling = false;
    this.fallVelY = 0;
    this.squashTimer = 0;
    this.dragTilt = 0;

    // Preserve grab offset from initial pointer anchor so clicking/picking up never teleports the pet.
    const safePointerX = clampFinite(screenX, 0, this.viewportWidth, this.screenX);
    const safePointerY = clampFinite(screenY, 0, this.viewportHeight, this.screenY);
    this.dragOffsetX = this.screenX - safePointerX;
    this.dragOffsetY = this.screenY - safePointerY;

    this.setBaseAnimSafe('idle');
    this.formCoordinator.getAdapter()?.setSpeechActive(false);
    this.boneController.setTargetPose({
      head_pitch: -8,
      ears: 'droop',
      tail_speed: 1.5,
      eye: 'normal',
    });
  }

  dragMove(screenX: number, screenY: number, dt = 1 / 60): void {
    if (this.disposed || this.state !== 'dragging') {
      return;
    }
    this.idleSec = 0;

    const safeDt =
      Number.isFinite(dt) && dt > 0 ? Math.min(dt, MAX_FRAME_DT) : 1 / 60;
    const safePointerX = clampFinite(
      screenX,
      0,
      this.viewportWidth,
      this.screenX - this.dragOffsetX
    );
    const safePointerY = clampFinite(
      screenY,
      0,
      this.viewportHeight,
      this.screenY - this.dragOffsetY
    );
    const nextX = clampFinite(
      safePointerX + this.dragOffsetX,
      0,
      this.viewportWidth,
      this.screenX
    );
    const nextY = clampFinite(
      safePointerY + this.dragOffsetY,
      0,
      this.viewportHeight,
      this.screenY
    );
    const vx = (nextX - this.screenX) / safeDt;

    this.screenX = nextX;
    this.screenY = nextY;

    this.dragTilt = clampFinite(-vx * 0.0005, -0.45, 0.45, 0);
    const headRoll = clampFinite(-vx * 0.015, -30, 30, 0);

    this.boneController.setTargetPose({
      head_roll: headRoll,
      head_pitch: -8,
      ears: 'droop',
      tail_speed: 1.8,
      eye: 'normal',
    });
  }

  endDrag(): void {
    if (this.disposed || this.state !== 'dragging') {
      return;
    }
    this.idleSec = 0;
    this.dragTilt = 0;
    this.dragOffsetX = 0;
    this.dragOffsetY = 0;

    if (!this.cornerMini) {
      if (this.isAtEdge(this.screenX)) {
        this.returnFromEdge();
        return;
      }
    }

    if (this.screenY < this.groundY - 2) {
      this.isFalling = true;
      this.fallVelY = 0;
    } else {
      this.screenY = this.groundY;
      this.squashTimer = 0.24;
    }

    this.state = 'idle';
    this.patrolCooldown = this.patrolIntervalSec;
    this.setBaseAnimSafe(this.cornerMini ? 'sit' : 'idle');
    this.boneController.setTargetPose(undefined);
  }

  setPosition(screenX: number, screenY = this.groundY): void {
    if (this.disposed || this.state === 'dragging') {
      return;
    }
    this.idleSec = 0;
    this.screenX = clampFinite(screenX, 0, this.viewportWidth, this.screenX);
    this.screenY = clampFinite(screenY, 0, this.viewportHeight, this.groundY);

    if (!this.cornerMini) {
      if (this.isAtEdge(this.screenX)) {
        this.returnFromEdge();
      }
    }
  }

  onPetHead(): void {
    if (this.disposed || this.state === 'dragging') {
      return;
    }
    this.idleSec = 0;
    this.heixiu.setSignText('好舒服');
    this.state = 'petting';
    this.stateTimer = 1.6;
    this.facingYaw = 0;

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

  onClick(timestampMs?: number): void {
    if (this.disposed || this.state === 'dragging') {
      return;
    }
    this.idleSec = 0;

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
        this.facingYaw = 0;
        this.setBaseAnimSafe('idle');
      this.heixiu.setSignText('吓了一跳');
      this.boneController.setTargetPose({
        eye: 'shock',
        ears: 'airplane_angry',
        spine_arch: 0.85,
        head_pitch: -12,
        tail_speed: 2.8,
      });
      return;
    }

    if (this.state === 'idle' || this.state === 'patrol' || this.state === 'greeting') {
      this.state = 'greeting';
      this.stateTimer = 1.6;
      this.setBaseAnimSafe(this.baseAnim === 'sit' ? 'sit' : 'idle');
      this.heixiu.setSignText('你好呀');
      const sign = this.clickTimestamps.length % 2 === 0 ? 1 : -1;
      this.boneController.setTargetPose({
        right_arm: 'wave',
        head_roll: sign * 8,
        ears: 'alert',
        tail_speed: 1.4,
      });
    }
  }

  applyAiAction(payload: PetActionPayload): void {
    if (this.disposed) {
      return;
    }
    if (
      this.state === 'dragging' ||
      this.state === 'startled' ||
      this.state === 'petting' ||
      this.state === 'greeting'
    ) {
      return;
    }

    this.idleSec = 0;
    this.state = 'ai_action';
    this.stateTimer = payload.speech ? 4.5 : 3.2;
    this.facingYaw = 0;

    if (payload.base_anim) {
      this.setBaseAnimSafe(payload.base_anim);
    }
    if (payload.pose) {
      this.boneController.setTargetPose(payload.pose);
    }
    if (payload.heixiu) {
      this.heixiu.setCount(payload.heixiu.count);
      this.heixiu.setSignText(payload.heixiu.sign_text);
      if (payload.heixiu.portal_move) {
        this.triggerPortalReposition();
      }
    }

    const speaking = Boolean(payload.speech && payload.speech.trim().length > 0);
    this.formCoordinator.getAdapter()?.setSpeechActive(speaking);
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

    // Gravity drop & rebound squash-stretch
    if (this.isFalling) {
      this.fallVelY += 2800 * dt;
      this.screenY += this.fallVelY * dt;
      if (this.screenY >= this.groundY) {
        this.screenY = this.groundY;
        if (Math.abs(this.fallVelY) > 220) {
          this.fallVelY = -this.fallVelY * 0.32;
          this.squashTimer = 0.24;
        } else {
          this.fallVelY = 0;
          this.isFalling = false;
          this.squashTimer = 0.24;
        }
      }
    }
    if (this.squashTimer > 0) {
      this.squashTimer = Math.max(0, this.squashTimer - dt);
    }

    // Priority state progression
    switch (this.state) {
      case 'dragging': {
        this.idleSec = 0;
        this.dragTilt *= Math.exp(-8 * dt);
        break;
      }
      case 'greeting':
      case 'petting':
      case 'startled':
      case 'ai_action': {
        this.idleSec += dt;
        this.stateTimer -= dt;
        if (this.stateTimer <= 0) {
          this.state = 'idle';
          this.patrolCooldown = this.patrolIntervalSec;
          this.setBaseAnimSafe(this.cornerMini ? 'sit' : 'idle');
          this.boneController.setTargetPose(undefined);
          this.formCoordinator.getAdapter()?.setSpeechActive(false);
          this.heixiu.setSignText(undefined);
        }
        break;
      }
      case 'patrol': {
        this.idleSec += dt;
        if (this.cornerMini) {
          this.state = 'idle';
          this.facingYaw = 0;
          this.setBaseAnimSafe(this.cornerMini ? 'sit' : 'idle');
          break;
        }
        this.stateTimer -= dt;
        const dx = this.patrolTargetX - this.screenX;
        if (Math.abs(dx) > 4 && this.stateTimer > 0) {
          this.screenX += Math.sign(dx) * Math.min(Math.abs(dx), 95 * dt);
          this.facingYaw = dx >= 0 ? 0.35 : -0.35;
        } else {
          this.state = 'idle';
          this.facingYaw = 0;
          this.patrolCooldown = this.patrolIntervalSec;
          this.setBaseAnimSafe('idle');
        }
        break;
      }
      case 'idle':
      default: {
        this.idleSec += dt;
        if (this.cornerMini || this.desktopPhysics) {
          break;
        }
        this.patrolCooldown -= dt;
        if (this.patrolCooldown <= 0) {
          this.patrolCooldown = this.patrolIntervalSec;
          if (this.baseAnim === 'idle') {
            this.startPatrol();
          }
        }
        break;
      }
    }

    // Apply damped offsets before advancing the VRM and its spring bones.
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
  onDragStateChange?: (dragging: boolean) => void;
  onNativeDrag?: (x: number, y: number) => void;
  onPetPointerDown?: () => void;
  now?: () => number;
}

/**
 * Coordinates pointer capture, active-drag hitbox expansion notifications, and
 * pointerup / pointercancel / window.blur cleanup so fast drags never drop mid-air.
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
  private readonly onDragStateChange?: (dragging: boolean) => void;
  private readonly onNativeDrag?: (x: number, y: number) => void;
  private readonly onPetPointerDown?: () => void;
  private readonly now: () => number;
  private readonly ac = new AbortController();

  private pointerDown = false;
  private pointerMoved = false;
  private rubbingHead = false;
  private pointerOnPet = false;
  private dragStarted = false;
  private activePointerId: number | null = null;
  private capturedPointerId: number | null = null;
  private pointerStartX = 0;
  private pointerStartY = 0;
  private lastPointerX = 0;
  private lastPointerY = 0;
  private lastPointerTime: number;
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
    this.onDragStateChange = options.onDragStateChange;
    this.onNativeDrag = options.onNativeDrag;
    this.onPetPointerDown = options.onPetPointerDown;
    this.now = options.now ?? (() => performance.now());
    this.lastPointerTime = this.now();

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
      // Ignore release errors when browser already dropped capture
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
    this.dragStarted = false;
    this.pointerOnPet = this.isPointInPetHitbox(evt.clientX, evt.clientY);
    if (this.pointerOnPet) this.onPetPointerDown?.();
    const bounds = this.getPetHitbox();
    this.rubbingHead = this.pointerOnPet && evt.clientY < bounds.y + bounds.h * 0.42;
    this.headRubDetector.reset();
    this.pointerStartX = evt.clientX;
    this.pointerStartY = evt.clientY;
    this.lastPointerX = evt.clientX;
    this.lastPointerY = evt.clientY;
    this.lastPointerTime = this.now();
    this.activePointerId = typeof evt.pointerId === 'number' ? evt.pointerId : null;
    this.releaseCapture();

    if (this.pointerOnPet && typeof evt.pointerId === 'number') {
      try {
        this.domElement.setPointerCapture?.(evt.pointerId);
        this.capturedPointerId = evt.pointerId;
      } catch {
        // Ignore capture errors in non-DOM/unsupported test environments
      }
    }
  }

  private handlePointerMove(evt: PointerEvent): void {
    if (this.disposed) {
      return;
    }

    if (evt.isPrimary === false || (this.activePointerId !== null && evt.pointerId !== this.activePointerId)) return;

    const currentNow = this.now();
    const dt = Math.max(0.001, (currentNow - this.lastPointerTime) / 1000);
    const dx = evt.clientX - this.lastPointerX;
    const dy = evt.clientY - this.lastPointerY;
    this.lastPointerX = evt.clientX;
    this.lastPointerY = evt.clientY;
    this.lastPointerTime = currentNow;

    if (this.pointerDown) {
      const totalMove = Math.hypot(
        evt.clientX - this.pointerStartX,
        evt.clientY - this.pointerStartY
      );
      if (totalMove > 4) {
        this.pointerMoved = true;
      }

      if (this.isOrbitMode?.() && evt.buttons === 1) {
        this.onOrbitMove?.(dx, dy);
        this.petFSM.notifyActivity();
        return;
      }

      if (this.rubbingHead && !this.isOrbitMode?.()) {
        if (this.headRubDetector.update(evt.clientX, evt.clientY, dx, this.getPetHitbox(), currentNow)) {
          this.petFSM.onPetHead();
        }
        return;
      }
      if (!this.isOrbitMode?.() && this.pointerOnPet) {
        if (!this.dragStarted && totalMove > 4) {
          if (this.onNativeDrag) {
            this.endInteraction(false);
            this.onNativeDrag(this.pointerStartX, this.pointerStartY);
            return;
          }
          this.dragStarted = true;
          this.petFSM.startDrag(this.pointerStartX, this.pointerStartY);
          this.onDragStateChange?.(true);
        }
        if (this.dragStarted) {
          this.petFSM.dragMove(evt.clientX, evt.clientY, dt);
        }
      }
      return;
    }

    this.petFSM.setCursorPosition(evt.clientX, evt.clientY);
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

    if (this.dragStarted) {
      this.dragStarted = false;
      this.petFSM.endDrag();
      this.onDragStateChange?.(false);
    } else if (triggerClick && !this.pointerMoved && this.pointerOnPet) {
      this.petFSM.onClick();
    }

    this.pointerOnPet = false;
    this.pointerMoved = false;
  }

  isDragging(): boolean {
    return this.dragStarted;
  }

  cancel(): void {
    this.endInteraction(false);
  }

  dispose(): void {
    if (this.disposed) {
      return;
    }
    this.disposed = true;
    this.endInteraction(false);
    this.ac.abort();
  }
}
