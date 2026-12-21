import type * as THREE from 'three';

export type BaseAnimType =
  | 'idle' | 'walk' | 'sit' | 'sleep' | 'stretch' | 'thinking'
  | 'jump' | 'climb' | 'fall' | 'stumble' | 'drag';
export type SeatSupport = 'floor' | 'window' | null;

export interface RigMotion {
  progress: number;
  seatSupport: SeatSupport;
  airSpeed: number;
  impact: number;
  facing: number;
}

export type ArmGesture = 'relaxed' | 'wave' | 'reach' | 'hand_on_hip' | 'salute';

export type EyeStyleType =
  | 'normal'
  | 'happy_squint'
  | 'star'
  | 'half_lidded'
  | 'shock'
  | 'dizzy'
  | 'sleepy';

export type EarPresetType =
  | 'neutral'
  | 'alert'
  | 'droop'
  | 'airplane_angry'
  | 'twitch';

export type ArmJoint = `${'left' | 'right'}_${'shoulder' | 'elbow' | 'wrist'}`;

export interface JointRotation {
  pitch?: number;
  yaw?: number;
  roll?: number;
}

export interface PetPoseInput extends Partial<Record<ArmJoint, JointRotation>> {
  head_yaw?: number;
  head_pitch?: number;
  head_roll?: number;
  ears?: EarPresetType;
  spine_arch?: number;
  tail_speed?: number;
  eye?: EyeStyleType;
  left_arm?: ArmGesture;
  right_arm?: ArmGesture;
  /** Degrees. Positive yaw turns towards screen right, positive lean inclines right. */
  body_yaw?: number;
  body_lean?: number;
  /** Downward nod amplitude, in degrees. */
  nod?: number;
}

export interface PetHeixiuInput {
  count: number;
  sign_text?: string;
  portal_move?: boolean;
}

export interface PetActionPayload {
  speech?: string;
  base_anim?: BaseAnimType;
  clip?: string;
  pose?: PetPoseInput;
  heixiu?: PetHeixiuInput;
  steps?: PetActionStep[];
  motion_plan?: MotionPlanV2;
}

export type ResolvedPose = Required<Omit<PetPoseInput, ArmJoint>> &
  Partial<Record<ArmJoint, Required<JointRotation>>>;

export type DesktopMovement = 'walk' | 'jump' | 'climb' | 'portal' | 'look';

type ModelAnimation = Exclude<BaseAnimType, 'jump' | 'climb' | 'fall' | 'drag'>;
export type MotionResult = 'arrived' | 'replanned' | 'blocked' | 'target_lost' | 'cancelled';
export interface MotionPlanV2 {
  version: 2;
  cues: Array<{ id: string; start_ms: number; duration_ms: number; after?: string } & (
    Exclude<PetActionStep, {kind: 'effect'}> |
    { kind: 'heixiu'; count: number; sign_text?: string } |
    { kind: 'look_at_image' | 'point_at_image'; screen_x: number; screen_y: number }
  )>;
}

/** Wire format for cloud plans. Physical motion always uses a live scene target. */
export type PetActionStep = { seconds?: number } & (
  | { kind: 'wait' }
  | { kind: 'play'; anim: ModelAnimation }
  | { kind: 'clip'; clip: string; loop?: boolean }
  | { kind: 'pose'; pose: PetPoseInput }
  | { kind: 'gesture'; side: 'left' | 'right'; gesture: ArmGesture }
  | { kind: 'say'; text: string }
  | { kind: DesktopMovement; target_id: string }
  | { kind: 'effect'; effect:
      { kind: 'open' | 'focus'; target_id: string } | { kind: 'file_task'; text: string } }
);

export type HumanoidVariant = 'black' | 'white';

export type FullscreenMode = 'hide' | 'corner_mini' | 'keep';

export type RoamRange = 'compact' | 'normal' | 'wide';

export type RoamFrequency = 'low' | 'medium' | 'high';

export interface AppSettings {
  humanoid_variant: HumanoidVariant;
  fullscreen_mode: FullscreenMode;
  pet_scale: number;
  roam_range?: RoamRange;
  roam_frequency?: RoamFrequency;
  window_interaction?: boolean;
}

export interface HitboxRect {
  id: string;
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface CursorGlobalEvent {
  x: number;
  y: number;
  is_over_pet: boolean;
}

export interface SystemStateEvent {
  is_fullscreen: boolean;
}

export interface VariantChangedEvent {
  humanoid_variant: HumanoidVariant;
}

export interface BossToggleEvent {
  hidden: boolean;
}

export interface PetRigAdapter {
  readonly kind: 'humanoid';
  readonly root: THREE.Group;
  update(dt: number): void;
  setBaseAnim(anim: BaseAnimType): void;
  setDesktopMotion?(frame: RigMotion): void;
  applyPose(pose: ResolvedPose): void;
  /**
   * 只记下目标姿态，不立刻摆骨骼：调用方保证同一帧紧接着调 update(dt)，由 update 统一摆好。
   * 每帧都要给姿态的 BoneController 用它，省掉一整套重复的骨骼/表情/矩阵同步。
   */
  setPose?(pose: ResolvedPose): void;
  setGazeTarget(ndcX: number, ndcY: number): void;
  setSpeechActive(speaking: boolean): void;
  setExternalSpeechWeight?(weight?: number): void;
  playClip?(clipId: string, options?: { loop?: boolean; fadeSec?: number }): boolean;
  stopClip?(fadeSec?: number): void;
  invalidateClips?(clipIds?: readonly string[]): void;
  getActiveClip?(): string | null;
  getWorldBounds(): THREE.Box3;
  dispose(): void;
}
