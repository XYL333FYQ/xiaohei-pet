import type * as THREE from 'three';

export type BaseAnimType =
  | 'idle'
  | 'walk'
  | 'sit'
  | 'sleep'
  | 'stretch'
  | 'peek_edge';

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

export type AccessoryType =
  | 'none'
  | 'red_scarf'
  | 'sunglasses'
  | 'yellow_umbrella'
  | 'headphones'
  | 'blanket';

export interface PetPoseInput {
  head_yaw?: number;
  head_pitch?: number;
  head_roll?: number;
  ears?: EarPresetType;
  spine_arch?: number;
  tail_speed?: number;
  eye?: EyeStyleType;
}

export interface PetHeixiuInput {
  count: number;
  sign_text?: string;
  portal_move?: boolean;
}

export interface PetActionPayload {
  speech?: string;
  base_anim?: BaseAnimType;
  pose?: PetPoseInput;
  heixiu?: PetHeixiuInput;
}

export interface ResolvedPose {
  head_yaw: number;
  head_pitch: number;
  head_roll: number;
  ears: EarPresetType;
  spine_arch: number;
  tail_speed: number;
  eye: EyeStyleType;
}

export type FormMode = 'auto' | 'cat_only' | 'humanoid_only';

export type HumanoidVariant = 'black' | 'white';

export type ActiveForm = 'cat' | 'humanoid_black' | 'humanoid_white';

export type FullscreenMode = 'hide' | 'corner_mini' | 'keep';

export interface AppSettings {
  form_mode: FormMode;
  humanoid_variant: HumanoidVariant;
  auto_return_delay_sec: number;
  fullscreen_mode: FullscreenMode;
  pet_scale: number;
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
  battery_pct: number;
  is_charging: boolean;
  typing_cpm: number;
}

export interface FormChangedEvent {
  form_mode: FormMode;
  humanoid_variant: HumanoidVariant;
}

export interface BossToggleEvent {
  hidden: boolean;
}

export interface PetRigAdapter {
  readonly kind: 'cat' | 'humanoid';
  readonly root: THREE.Group;
  update(dt: number): void;
  setBaseAnim(anim: BaseAnimType): void;
  applyPose(pose: ResolvedPose): void;
  setGazeTarget(ndcX: number, ndcY: number): void;
  setSpeechActive(speaking: boolean): void;
  getWorldBounds(): THREE.Box3;
  dispose(): void;
}
