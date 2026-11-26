import type {
  EarPresetType,
  EyeStyleType,
  PetActionPayload,
  PetRigAdapter,
  ResolvedPose,
} from '../types/protocol';

export const POSE_LIMITS = {
  head_yaw: [-45, 45] as const,
  head_pitch: [-30, 35] as const,
  head_roll: [-30, 30] as const,
  spine_arch: [-1.0, 1.0] as const,
  tail_speed: [0.0, 3.0] as const,
} as const;

export type RequiredPoseTargets = ResolvedPose;

const VALID_EAR_PRESETS = new Set<EarPresetType>([
  'neutral',
  'alert',
  'droop',
  'airplane_angry',
  'twitch',
]);

const VALID_EYE_STYLES = new Set<EyeStyleType>([
  'normal',
  'happy_squint',
  'star',
  'half_lidded',
  'shock',
  'dizzy',
  'sleepy',
]);

const MAX_SPRING_DT = 0.1;
const MAX_SPRING_SUBSTEP = 1 / 60;

function clampFinite(
  value: number | undefined,
  limits: readonly [number, number],
  fallback: number
): number {
  const safe = value !== undefined && Number.isFinite(value) ? value : fallback;
  return Math.min(Math.max(safe, limits[0]), limits[1]);
}

/**
 * Clamps external/LLM pose targets into safe hard limits defined in SPEC.md.
 */
export function clampPoseInput(
  pose?: PetActionPayload['pose']
): RequiredPoseTargets {
  const ears: EarPresetType =
    pose?.ears !== undefined && VALID_EAR_PRESETS.has(pose.ears)
      ? pose.ears
      : 'neutral';
  const eye: EyeStyleType =
    pose?.eye !== undefined && VALID_EYE_STYLES.has(pose.eye)
      ? pose.eye
      : 'normal';

  return {
    head_yaw: clampFinite(pose?.head_yaw, POSE_LIMITS.head_yaw, 0),
    head_pitch: clampFinite(pose?.head_pitch, POSE_LIMITS.head_pitch, 0),
    head_roll: clampFinite(pose?.head_roll, POSE_LIMITS.head_roll, 0),
    ears,
    spine_arch: clampFinite(pose?.spine_arch, POSE_LIMITS.spine_arch, 0),
    tail_speed: clampFinite(pose?.tail_speed, POSE_LIMITS.tail_speed, 1),
    eye,
  };
}

/**
 * Second-order damped spring with dt spike clamping (<= 0.1s) and sub-stepping
 * so semi-implicit Euler stays stable across variable frame intervals.
 */
export class SpringScalar {
  private readonly stiffness: number;
  private readonly damping: number;
  private value = 0;
  private velocity = 0;

  constructor(stiffness = 120, damping = 24) {
    this.stiffness = Number.isFinite(stiffness) && stiffness > 0 ? stiffness : 120;
    this.damping = Number.isFinite(damping) && damping >= 0 ? damping : 24;
  }

  get current(): number {
    return this.value;
  }

  step(target: number, dt: number): number {
    if (!Number.isFinite(dt) || dt <= 0) {
      return this.value;
    }

    const safeTarget = Number.isFinite(target) ? target : this.value;
    const clampedDt = Math.min(Math.max(dt, 0), MAX_SPRING_DT);
    const steps = Math.max(1, Math.ceil(clampedDt / MAX_SPRING_SUBSTEP));
    const subDt = clampedDt / steps;

    for (let i = 0; i < steps; i++) {
      const acceleration =
        this.stiffness * (safeTarget - this.value) - this.damping * this.velocity;
      this.velocity += acceleration * subDt;
      this.value += this.velocity * subDt;
    }

    return this.value;
  }

  reset(value = 0): void {
    this.value = Number.isFinite(value) ? value : 0;
    this.velocity = 0;
  }
}

/**
 * Smoothly interpolates clamped pose targets via SpringScalar and drives PetRigAdapter.applyPose.
 */
export class BoneController {
  private readonly headYaw = new SpringScalar();
  private readonly headPitch = new SpringScalar();
  private readonly headRoll = new SpringScalar();
  private readonly spineArch = new SpringScalar();
  private readonly tailSpeed = new SpringScalar();
  private targets: RequiredPoseTargets = clampPoseInput(undefined);

  constructor() {
    this.tailSpeed.reset(1);
  }

  setTargetPose(pose?: PetActionPayload['pose']): void {
    this.targets = clampPoseInput(pose);
  }

  reset(pose?: PetActionPayload['pose']): void {
    const resolved = clampPoseInput(pose);
    this.targets = resolved;
    this.headYaw.reset(resolved.head_yaw);
    this.headPitch.reset(resolved.head_pitch);
    this.headRoll.reset(resolved.head_roll);
    this.spineArch.reset(resolved.spine_arch);
    this.tailSpeed.reset(resolved.tail_speed);
  }

  update(dt: number, adapter: PetRigAdapter): void {
    const pose: ResolvedPose = {
      head_yaw: clampFinite(
        this.headYaw.step(this.targets.head_yaw, dt),
        POSE_LIMITS.head_yaw,
        0
      ),
      head_pitch: clampFinite(
        this.headPitch.step(this.targets.head_pitch, dt),
        POSE_LIMITS.head_pitch,
        0
      ),
      head_roll: clampFinite(
        this.headRoll.step(this.targets.head_roll, dt),
        POSE_LIMITS.head_roll,
        0
      ),
      ears: this.targets.ears,
      spine_arch: clampFinite(
        this.spineArch.step(this.targets.spine_arch, dt),
        POSE_LIMITS.spine_arch,
        0
      ),
      tail_speed: clampFinite(
        this.tailSpeed.step(this.targets.tail_speed, dt),
        POSE_LIMITS.tail_speed,
        1
      ),
      eye: this.targets.eye,
    };

    adapter.applyPose(pose);
  }
}
