import type {
  ArmGesture,
  ArmJoint,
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
  body_yaw: [-65, 65] as const,
  body_lean: [-18, 18] as const,
  nod: [0, 20] as const,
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

const ARM_GESTURES = new Set<ArmGesture>(['relaxed', 'wave', 'reach', 'hand_on_hip', 'salute']);

export const ARM_JOINT_LIMITS = {
  left_shoulder: [-50, 50],
  right_shoulder: [-50, 50],
  left_elbow: [-65, 65],
  right_elbow: [-65, 65],
  left_wrist: [-35, 35],
  right_wrist: [-35, 35],
} as const satisfies Record<ArmJoint, readonly [number, number]>;

const ARM_JOINTS = Object.keys(ARM_JOINT_LIMITS) as ArmJoint[];
function resolveArm(value?: ArmGesture): ArmGesture {
  return value && ARM_GESTURES.has(value) ? value : 'relaxed';
}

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

  const result: RequiredPoseTargets = {
    head_yaw: clampFinite(pose?.head_yaw, POSE_LIMITS.head_yaw, 0),
    head_pitch: clampFinite(pose?.head_pitch, POSE_LIMITS.head_pitch, 0),
    head_roll: clampFinite(pose?.head_roll, POSE_LIMITS.head_roll, 0),
    ears,
    left_arm: resolveArm(pose?.left_arm),
    right_arm: resolveArm(pose?.right_arm),
    body_yaw: clampFinite(pose?.body_yaw, POSE_LIMITS.body_yaw, 0),
    body_lean: clampFinite(pose?.body_lean, POSE_LIMITS.body_lean, 0),
    nod: clampFinite(pose?.nod, POSE_LIMITS.nod, 0),
    spine_arch: clampFinite(pose?.spine_arch, POSE_LIMITS.spine_arch, 0),
    tail_speed: clampFinite(pose?.tail_speed, POSE_LIMITS.tail_speed, 1),
    eye,
  };
  for (const joint of ARM_JOINTS) {
    const rotation = pose?.[joint];
    if (rotation && typeof rotation === 'object') {
      const limits = ARM_JOINT_LIMITS[joint];
      result[joint] = {
        pitch: clampFinite(rotation.pitch, limits, 0),
        yaw: clampFinite(rotation.yaw, limits, 0),
        roll: clampFinite(rotation.roll, limits, 0),
      };
    }
  }
  return result;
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
  private readonly springs = {
    head_yaw: new SpringScalar(),
    head_pitch: new SpringScalar(),
    head_roll: new SpringScalar(),
    spine_arch: new SpringScalar(),
    tail_speed: new SpringScalar(),
    body_yaw: new SpringScalar(),
    body_lean: new SpringScalar(),
    nod: new SpringScalar(),
  };

  private targets = clampPoseInput();
  /** 短暂盖在当前姿态上的眼睛和耳朵（跳舞、睡觉时被摸头），到时间自己消失，下面的姿态一点不动 */
  private flash: { eye: EyeStyleType; ears: EarPresetType } | null = null;
  private flashLeft = 0;
  private gazeYaw = 0;
  private gazePitch = 0;
  private readonly numericKeys = Object.keys(POSE_LIMITS) as (keyof typeof POSE_LIMITS)[];

  constructor() {
    this.reset();
  }

  setTargetPose(pose?: PetActionPayload['pose']): void {
    this.targets = clampPoseInput(pose);
  }

  setGaze(headYaw: number, headPitch: number): void {
    this.gazeYaw = Number.isFinite(headYaw) ? headYaw : 0;
    this.gazePitch = Number.isFinite(headPitch) ? headPitch : 0;
  }

  clearGaze(): void {
    this.gazeYaw = 0;
    this.gazePitch = 0;
  }

  getCurrentEye(): EyeStyleType {
    return this.flash?.eye ?? this.targets.eye;
  }

  flashExpression(eye: EyeStyleType, ears: EarPresetType, seconds: number): void {
    this.flash = { eye, ears };
    this.flashLeft = seconds;
  }

  clearFlash(): void {
    this.flash = null;
  }

  reset(pose?: PetActionPayload['pose']): void {
    this.setTargetPose(pose);
    this.clearGaze();
    this.clearFlash();
    for (const key of this.numericKeys) this.springs[key].reset(this.targets[key]);
  }

  update(dt: number, adapter: PetRigAdapter): void {
    const pose = { ...this.targets };
    if (this.flash) {
      this.flashLeft -= dt;
      if (this.flashLeft <= 0) this.flash = null;
      else Object.assign(pose, this.flash);
    }
    for (const key of this.numericKeys) {
      let desired = this.targets[key];
      if (key === 'head_yaw') {
        desired = clampFinite(desired + this.gazeYaw, POSE_LIMITS.head_yaw, desired);
      } else if (key === 'head_pitch') {
        desired = clampFinite(desired + this.gazePitch, POSE_LIMITS.head_pitch, desired);
      }
      const value = this.springs[key].step(desired, dt);
      pose[key] = clampFinite(value, POSE_LIMITS[key], desired);
    }
    // 调用方（petFSM.step）紧接着就 adapter.update(dt)，那里会按新姿态整体摆一遍：
    // 这里只交姿态，不再先完整同步一遍骨骼、表情和整棵树的矩阵（每帧白算一次）
    if (adapter.setPose) adapter.setPose(pose);
    else adapter.applyPose(pose);
  }
}
