import * as THREE from 'three';
import { GLTFLoader, type GLTF } from 'three/examples/jsm/loaders/GLTFLoader.js';
import {
  VRM,
  VRMHumanBoneName,
  VRMLoaderPlugin,
  VRMUtils,
} from '@pixiv/three-vrm';
import type { VRMAnimation } from '@pixiv/three-vrm-animation';
import type {
  BaseAnimType,
  EarPresetType,
  HumanoidVariant,
  PetRigAdapter,
  ResolvedPose,
  RigMotion,
} from '../types/protocol';
import {
  BASE_ANIM_TO_VRMA,
  BUILTIN_VRMA_IDS,
  PRELOAD_VRMA_IDS,
  getVrmaClip,
} from './animationRegistry';
import { disposeObject3DTree, normalizeAndGroundObject } from './rigAdapter';
import { clampPoseInput } from './boneController';
import { easeMotion, sampleHumanoidMotion, WALK_CYCLE_PX } from './humanoidMotion';
import { buildSafeVrmAnimationClip, dropFrozenTracks, parseVrmaBuffer, type BuildSafeClipOptions } from './vrmaLoader';
import { createVrmExpressionDriver, mapEyeStyleToVrmBlink } from './vrmExpressions';
import { createEarFlickScheduler, createMicroSaccades, idleDrift, seededRng } from './idleLife';
import { animeLookFor, applyAnimeLook } from './animeLook';
import { createChairAndMask, parseChairGroup } from './vrmChairAndMask';

export { mapEyeStyleToVrmBlink };

export interface LoadVrmRigOptions {
  targetHeight?: number;
  chairBuffer?: ArrayBuffer;
  vrmaBuffers?: Record<string, ArrayBuffer>;
  loadVrma?: (clipId: string) => Promise<VRMAnimation | null>;
}

const DEFAULT_VRM_TARGET_HEIGHT = 0.99;
const MAX_FRAME_DT = 0.1;
const DEFAULT_CROSSFADE_SEC = 0.3;
const VRMA_BLEND_DURATION_SEC = 0.28;
// 步频常量放在 humanoidMotion 里，主走路（walk.vrma）和程序化备用走路共用一个数
export { WALK_CYCLE_PX } from './humanoidMotion';

const MAX_EYE_YAW_RAD = THREE.MathUtils.degToRad(14);
const MAX_EYE_PITCH_RAD = THREE.MathUtils.degToRad(10);

/** 进入睡觉后多久坐下来打盹（之前是一直站着揉眼睛） */
export const SLEEP_SIT_AFTER_SEC = 2.6;
/** 视线一次跳开超过这么多（NDC 距离）就顺带眨一下眼；两次之间至少隔 GAZE_BLINK_COOLDOWN_SEC 秒 */
const GAZE_JUMP_BLINK_NDC = 0.75;
const GAZE_BLINK_COOLDOWN_SEC = 1.5;
/** 思考时眼睛轮流瞟向的几个位置（NDC，x 正 = 画面右，y 正 = 上）：多在上方两侧，偶尔平视一侧 */
const PONDER_SPOTS: readonly (readonly [number, number])[] = [
  [-0.5, 0.55],
  [0.42, 0.5],
  [-0.3, 0.2],
  [0.2, 0.62],
];
const PONDER_FIRST_GLANCE_SEC = 0.45;
const PONDER_HOLD_MIN_SEC = 1.4;
const PONDER_HOLD_RANGE_SEC = 2.2;
const ZERO_GAZE = { x: 0, y: 0 } as const;
/** 说话点头：嘴型包络满时低头约 3°；包络跟随速度（1/秒） */
const TALK_NOD_RAD = THREE.MathUtils.degToRad(3);
const TALK_NOD_RATE = 6;
/** 椅子比屁股早多久开始长出来（秒） */
export const CHAIR_LEAD_SEC = 0.3;
/** 椅子提前长出来的程度：坐下前 CHAIR_LEAD_SEC 秒从 0 涨到 1（untilSit = 离开始坐下还有几秒，负数表示已经在坐） */
export function chairLeadAt(untilSit: number): number {
  return THREE.MathUtils.clamp(1 - untilSit / CHAIR_LEAD_SEC, 0, 1);
}
export const SIT_DOWN_SEC = 0.8;
const TAIL_SIDE_CURL = 0.8;
const LIFT_DEADBAND = 0.012;
const TAIL_TIP_LIFT = -0.22;
export const STAND_UP_SEC = 0.75;
/** 屁股落到窗沿/椅面那一下的“顿”：身子往下沉一点、上身往前一点头，再回正 */
export const SEAT_SETTLE_SEC = 0.36;
const SEAT_SETTLE_SINK = 0.014;
const SEAT_SETTLE_NOD = 0.11;
/** 0→1→0 的一次起伏，u 超出 [0,1] 时为 0 */
export function seatSettleCurve(u: number): number {
  return u <= 0 || u >= 1 ? 0 : Math.sin(Math.PI * u) * (1 - 0.35 * u);
}

const smoothstep = (a: number, b: number, x: number): number => {
  const t = THREE.MathUtils.clamp((x - a) / (b - a), 0, 1);
  return t * t * (3 - 2 * t);
};

/** 平举成 T 字时，上臂往身前收的角度（弧度，约 13°） */
export const T_POSE_FORWARD_SWING = 0.22;
/** 胳膊本来就朝身前伸时，上臂往身前收的角度（弧度，约 34°，第 1 轮的做法） */
export const T_POSE_FORWARD_SWING_FRONT = 0.6;
/** 朝身前伸的直胳膊再往身前弯手肘的角度（弧度，约 40°） */
export const T_POSE_ELBOW_BEND = 0.7;
/** 上臂朝身前的程度（uz = 上臂方向的前后分量）：0 = 朝两侧，1 = 明显朝前 */
export function tPoseForwardShare(uz: number): number {
  return smoothstep(0.2, 0.55, uz);
}
/**
 * 手臂“平举像 T 字”的程度（方向都在模型根空间里，+y 向上、+z 朝前）。
 * u = 上臂方向（肩→肘），f = 小臂方向（肘→手）。
 * arm：上臂接近水平、正面看横着伸得很开、小臂没往上举 —— 正面看就是一字平举
 *      （小臂朝前时正对镜头被压扁了，正面看照样是 T 字）。
 *      举过头、垂下、往正前方伸、或者小臂竖起来（拍手前、欢呼的“仙人掌”手）都不算。
 * elbow：再乘上手肘伸直的程度，只有直胳膊才需要往前弯手肘。
 */
export function tPoseWeight(
  ux: number, uy: number, uz: number,
  fx: number, fy: number, fz: number
): { arm: number; elbow: number } {
  // 往下 20° 以内全算、45° 外不算（A 字站姿）；往上抬过 3° 就开始减、24° 外完全不管（欢呼的 V 字、伸懒腰）
  const level = uy >= 0 ? 1 - smoothstep(0.05, 0.4, uy) : 1 - smoothstep(0.35, 0.7, -uy);
  // 正面看上臂横着伸出去多长（往前伸 60° 时正面看仍有一半长，手心朝下照样像 T 字）
  const sideways = smoothstep(0.25, 0.6, Math.abs(ux));
  const notRaised = 1 - smoothstep(0.2, 0.5, fy);
  const straight = smoothstep(0.55, 0.9, ux * fx + uy * fy + uz * fz);
  const arm = level * sideways * notRaised;
  return { arm, elbow: arm * straight };
}

/** 平举时上臂往上抬到的仰角（弧度，约 26°）：正面看是 V 字，不是 T 字 */
export const T_POSE_LIFT_TARGET = 0.45;
/** 偏下的平举往下压到的俯角（弧度，约 -46°）：正面看是 A 字 */
export const T_POSE_DROP_TARGET = -0.8;
/** 上臂仰角在这以上往上抬、以下往下压（弧度，约 -17°），中间 ±7° 平滑过渡 */
const T_POSE_SPLIT = -0.3;
const T_POSE_SPLIT_BLEND = 0.12;
/**
 * 上臂要绕前后轴转多少（弧度，正 = 往上抬）才离开水平线，elev = 上臂当前仰角。
 * 接近水平或偏上的往上抬成 V 字（伸懒腰、欢呼本来就往上举）；
 * 往下斜 20° 以上的往下压成 A 字（欢呼舞 2.2 秒那种小臂朝前、上臂斜向下的姿势，
 * 以前一律往上抬会被抬成一字平举）。垂到 46° 以下的手不动（片段结束放手时缓动残留的权重不会把手托回来）。
 */
export function tPoseLiftAngle(elev: number, split = tPoseSplitTarget(elev, 0)): number {
  const up = THREE.MathUtils.clamp(T_POSE_LIFT_TARGET - elev, 0, T_POSE_MAX_LIFT);
  const down = THREE.MathUtils.clamp(T_POSE_DROP_TARGET - elev, -T_POSE_MAX_DROP, 0);
  const s = THREE.MathUtils.clamp(split, 0, 1);
  return down + (up - down) * s;
}
/** 按多久之后的仰角来选“往上抬”还是“往下压”（秒） */
export const T_POSE_SPLIT_LOOKAHEAD = 0.2;
/**
 * 往上抬（1）还是往下压（0）。elevVel = 上臂仰角每秒变化多少（弧度/秒）。
 * 第 3 轮：只按当前仰角选时，手臂在交叉过渡里从 V 字往下放（relax 结束），
 * 一路被托在 V 字，划过 -17° 那一帧才一下子压到 A 字，手一帧从头顶掉到腰边。
 * 现在胳膊正在往下放就提前选往下压、正在往上抬就提前选往上抬，跟着原动作的方向走。
 */
export function tPoseSplitTarget(elev: number, elevVel: number): number {
  const ahead = elev + THREE.MathUtils.clamp(elevVel * T_POSE_SPLIT_LOOKAHEAD, -0.8, 0.8);
  return smoothstep(T_POSE_SPLIT - T_POSE_SPLIT_BLEND, T_POSE_SPLIT + T_POSE_SPLIT_BLEND, ahead);
}
/**
 * 胳膊正在快速划过水平线（抬起来或放下去的半路上）的程度，elevVel 单位弧度/秒。
 * 第 3 轮：伸懒腰、打招呼开头胳膊从两侧往上抬，划过水平线那几帧原来按“朝前”的办法
 * 往身前收、弯手肘，两只手先往中间一并挡在下巴前，再弹回两侧往上举。
 * 半路上的胳膊只顺着原来的方向抬上去 / 放下去，不往身前折；停在平举附近时照旧往前收。
 */
export function tPoseTransitShare(elevVel: number): number {
  return smoothstep(1.2, 3.0, Math.abs(elevVel));
}
/** “往上抬还是往下压”也随时间缓动（约 0.07 秒），换方向时手臂扫过去而不是一帧翻过去 */
export function easeTPoseSplit(cur: number, target: number, dt: number): number {
  if (dt <= 0) return target;
  return cur + (target - cur) * (1 - Math.exp(-14 * dt));
}
/** 单次往上抬的最大角度（弧度，约 57°） */
export const T_POSE_MAX_LIFT = 1.0;
/** 单次往下压的最大角度（弧度，约 34°） */
export const T_POSE_MAX_DROP = 0.6;
/** 这只手是不是“侧着伸出去、没垂到底”：两只手都是时左右共用一个权重 */
export function tPoseArmEligible(ux: number, uy: number): boolean {
  return Math.abs(ux) > 0.4 && uy > -0.75;
}
const T_POSE_GAIN = 1.6;
/** 两只手都在侧平举附近时取大的那个，对称的动作改出来也对称 */
export function tPoseSharedTargets(
  left: number, right: number, leftEligible: boolean, rightEligible: boolean
): { left: number; right: number } {
  // 权重放大一些：从垂手往上抬时尽早开始抬，划过水平线那一下更短
  const l = Math.min(1, left * T_POSE_GAIN);
  const r = Math.min(1, right * T_POSE_GAIN);
  if (leftEligible && rightEligible) {
    const m = Math.max(l, r);
    return { left: m, right: m };
  }
  return { left: l, right: r };
}
/** 权重随时间缓动：要抬就快（约 0.05 秒），放回去稍慢（约 0.1 秒），不会一帧跳 */
export function easeTPoseWeight(cur: number, target: number, dt: number): number {
  if (dt <= 0) return target;
  const rate = target > cur ? 22 : 9;
  const next = cur + (target - cur) * (1 - Math.exp(-rate * dt));
  return next < 1e-4 ? 0 : next;
}

/**
 * 金色裙摆在某个高度的水平半径（模型根空间，单位同身高 0.99 的模型）。
 * dy = 高度 - 胯骨高度；front = 方向朝正前方的程度（0 = 正侧面，1 = 正前方）。
 * 数字是按 衣服 网格待机姿态实测的：裙摆从胯下约 0.09 处的下摆往上收到腰，
 * 侧面最宽约 0.20、正前方约 0.17；腰以上是衣服躯干（约 0.10~0.12）。
 * 不在裙摆高度范围里返回 0。
 */
const SKIRT_PROFILE_DY = [-0.095, -0.083, -0.053, -0.023, -0.003, 0.017, 0.04, 0.1] as const;
const SKIRT_PROFILE_SIDE = [0.0, 0.15, 0.2, 0.19, 0.175, 0.135, 0.115, 0.115] as const;
const SKIRT_PROFILE_FRONT = [0.0, 0.17, 0.17, 0.157, 0.125, 0.1, 0.095, 0.095] as const;
export function skirtRadiusAt(dy: number, front: number): number {
  if (dy <= SKIRT_PROFILE_DY[0] || dy >= SKIRT_PROFILE_DY[SKIRT_PROFILE_DY.length - 1]) return 0;
  let i = 0;
  while (dy > SKIRT_PROFILE_DY[i + 1]) i++;
  const t = (dy - SKIRT_PROFILE_DY[i]) / (SKIRT_PROFILE_DY[i + 1] - SKIRT_PROFILE_DY[i]);
  const side = SKIRT_PROFILE_SIDE[i] + (SKIRT_PROFILE_SIDE[i + 1] - SKIRT_PROFILE_SIDE[i]) * t;
  const fr = SKIRT_PROFILE_FRONT[i] + (SKIRT_PROFILE_FRONT[i + 1] - SKIRT_PROFILE_FRONT[i]) * t;
  if (side <= 0 || fr <= 0) return 0;
  // 俯视是个椭圆：前后半径 fr、左右半径 side
  const c = THREE.MathUtils.clamp(front, 0, 1);
  const sn = Math.sqrt(Math.max(0, 1 - c * c));
  return 1 / Math.sqrt((c / fr) ** 2 + (sn / side) ** 2);
}

/**
 * 挥手、敬礼、指东西这类手势抬起来 / 放下去各用多久（秒）。
 * 以前只靠每帧追 35% 的阻尼：第一帧就追掉三分之一，手臂一帧从身侧甩到水平，看着像瞬移。
 */
export const ARM_GESTURE_RAISE_SEC = 0.4;
export const ARM_GESTURE_LOWER_SEC = 0.46;
/** 抬手时小臂比上臂早到位的倍数：先弯手肘再抬胳膊，半路上不会伸直成一字平举 */
const ARM_GESTURE_ELBOW_LEAD = 1.35;

const PHYSICS_LOCKED_ANIMS = new Set<BaseAnimType>([
  'sit',
  'drag',
  'climb',
  'fall',
  'jump',
  'stumble',
]);

interface VrmBoneSet {
  hips: THREE.Object3D | null;
  spine: THREE.Object3D | null;
  chest: THREE.Object3D | null;
  upperChest: THREE.Object3D | null;
  neck: THREE.Object3D | null;
  head: THREE.Object3D | null;
  leftShoulder: THREE.Object3D | null;
  leftUpperArm: THREE.Object3D | null;
  leftLowerArm: THREE.Object3D | null;
  leftHand: THREE.Object3D | null;
  rightShoulder: THREE.Object3D | null;
  rightUpperArm: THREE.Object3D | null;
  rightLowerArm: THREE.Object3D | null;
  rightHand: THREE.Object3D | null;
  leftUpperLeg: THREE.Object3D | null;
  leftLowerLeg: THREE.Object3D | null;
  leftFoot: THREE.Object3D | null;
  rightUpperLeg: THREE.Object3D | null;
  rightLowerLeg: THREE.Object3D | null;
  rightFoot: THREE.Object3D | null;
  leftEyeNorm: THREE.Object3D | null;
  leftEyeRaw: THREE.Object3D | null;
  rightEyeNorm: THREE.Object3D | null;
  rightEyeRaw: THREE.Object3D | null;
  earLeft: THREE.Object3D | null;
  earLeftTip: THREE.Object3D | null;
  earRight: THREE.Object3D | null;
  earRightTip: THREE.Object3D | null;
  tail: THREE.Object3D[];
}

function findFirstObject(
  root: THREE.Object3D,
  candidates: readonly string[]
): THREE.Object3D | null {
  for (const name of candidates) {
    const found = root.getObjectByName(name);
    if (found) {
      return found;
    }
  }
  return null;
}

function getHumanoidBone(vrm: VRM, name: VRMHumanBoneName): THREE.Object3D | null {
  return (
    vrm.humanoid.getNormalizedBoneNode(name) ??
    vrm.humanoid.getRawBoneNode(name) ??
    null
  );
}

function resolveVrmBones(vrm: VRM): VrmBoneSet {
  const scene = vrm.scene;
  const tailCandidates: ReadonlyArray<readonly string[]> = [
    ['wb'],
    ['wb.001', 'wb001'],
    ['wb.002', 'wb002'],
    ['wb.003', 'wb003'],
    ['wb.004', 'wb004'],
    ['wb.005', 'wb005'],
  ];

  const tail: THREE.Object3D[] = [];
  for (const names of tailCandidates) {
    const seg = findFirstObject(scene, names);
    if (seg) {
      tail.push(seg);
    }
  }

  const leftEyeNorm = vrm.humanoid.getNormalizedBoneNode(VRMHumanBoneName.LeftEye);
  const leftEyeRaw =
    vrm.humanoid.getRawBoneNode(VRMHumanBoneName.LeftEye) ??
    findFirstObject(scene, ['eye.L', 'eyeL']);
  const rightEyeNorm = vrm.humanoid.getNormalizedBoneNode(VRMHumanBoneName.RightEye);
  const rightEyeRaw =
    vrm.humanoid.getRawBoneNode(VRMHumanBoneName.RightEye) ??
    findFirstObject(scene, ['eye.R', 'eyeR']);

  return {
    hips: getHumanoidBone(vrm, VRMHumanBoneName.Hips),
    spine: getHumanoidBone(vrm, VRMHumanBoneName.Spine),
    chest: getHumanoidBone(vrm, VRMHumanBoneName.Chest),
    upperChest: getHumanoidBone(vrm, VRMHumanBoneName.UpperChest),
    neck: getHumanoidBone(vrm, VRMHumanBoneName.Neck),
    head: getHumanoidBone(vrm, VRMHumanBoneName.Head),
    leftShoulder: getHumanoidBone(vrm, VRMHumanBoneName.LeftShoulder),
    leftUpperArm: getHumanoidBone(vrm, VRMHumanBoneName.LeftUpperArm),
    leftLowerArm: getHumanoidBone(vrm, VRMHumanBoneName.LeftLowerArm),
    leftHand: getHumanoidBone(vrm, VRMHumanBoneName.LeftHand),
    rightShoulder: getHumanoidBone(vrm, VRMHumanBoneName.RightShoulder),
    rightUpperArm: getHumanoidBone(vrm, VRMHumanBoneName.RightUpperArm),
    rightLowerArm: getHumanoidBone(vrm, VRMHumanBoneName.RightLowerArm),
    rightHand: getHumanoidBone(vrm, VRMHumanBoneName.RightHand),
    leftUpperLeg: getHumanoidBone(vrm, VRMHumanBoneName.LeftUpperLeg),
    leftLowerLeg: getHumanoidBone(vrm, VRMHumanBoneName.LeftLowerLeg),
    leftFoot: getHumanoidBone(vrm, VRMHumanBoneName.LeftFoot),
    rightUpperLeg: getHumanoidBone(vrm, VRMHumanBoneName.RightUpperLeg),
    rightLowerLeg: getHumanoidBone(vrm, VRMHumanBoneName.RightLowerLeg),
    rightFoot: getHumanoidBone(vrm, VRMHumanBoneName.RightFoot),
    leftEyeNorm,
    leftEyeRaw,
    rightEyeNorm,
    rightEyeRaw,
    earLeft: findFirstObject(scene, ['耳朵.L', '耳朵L']),
    earLeftTip: findFirstObject(scene, ['耳朵.001.L', '耳朵001L']),
    earRight: findFirstObject(scene, ['耳朵.R', '耳朵R']),
    earRightTip: findFirstObject(scene, ['耳朵.001.R', '耳朵001R']),
    tail,
  };
}

function parseVrmBuffer(buffer: ArrayBuffer): Promise<VRM> {
  if (!buffer || buffer.byteLength === 0) {
    return Promise.reject(new Error('Cannot load VRM rig from an empty ArrayBuffer'));
  }

  const localBuffer =
    buffer instanceof ArrayBuffer
      ? buffer
      : new Uint8Array(buffer).slice().buffer;

  return new Promise((resolve, reject) => {
    const loader = new GLTFLoader();
    loader.register((parser) => new VRMLoaderPlugin(parser));

    try {
      loader.parse(
        localBuffer,
        '',
        (gltf: GLTF) => {
          const vrm = (gltf.userData as { vrm?: VRM } | undefined)?.vrm;
          if (!vrm) {
            reject(new Error('Parsed glTF does not contain a valid VRM payload'));
            return;
          }
          // Blender exports shared vertex streams across material primitives. Compact
          // each indexed primitive so Three.js allocates smaller morph textures.
          try {
            VRMUtils.removeUnnecessaryVertices(vrm.scene);
            resolve(vrm);
          } catch (error) {
            disposeObject3DTree(vrm.scene);
            reject(error);
          }
        },
        (err) => reject(err instanceof Error ? err : new Error(String(err)))
      );
    } catch (err) {
      reject(err instanceof Error ? err : new Error(String(err)));
    }
  });
}

function getVrmEarPresetEuler(
  preset: EarPresetType,
  side: 'left' | 'right',
  time: number,
  target = new THREE.Euler()
): THREE.Euler {
  const s = side === 'left' ? 1 : -1;
  switch (preset) {
    case 'alert':
      return target.set(-0.14, 0, -s * 0.16);
    case 'droop':
      return target.set(0.18, 0, s * 0.38);
    case 'airplane_angry':
      return target.set(0.28, -s * 0.22, s * 0.72);
    case 'twitch': {
      const wave =
        side === 'right' ? Math.sin(time * 14) : Math.cos(time * 7) * 0.3;
      return target.set(-0.06, 0, s * (0.1 + 0.22 * Math.abs(wave)));
    }
    case 'neutral':
    default:
      return target.set(0, 0, 0);
  }
}

const EAR_FLICK_ANIMS = new Set<BaseAnimType>(['idle', 'sit', 'thinking', 'stretch']);

/** 耳朵抖动：向后外侧快速一甩，叠加在当前耳朵预设上。 */
function addEarFlick(euler: THREE.Euler, side: 'left' | 'right', amount: number): void {
  if (amount <= 0) return;
  const s = side === 'left' ? 1 : -1;
  euler.x += 0.16 * amount;
  euler.y += -s * 0.30 * amount;
  euler.z += s * 0.34 * amount;
}

function hasExplicitArmOverride(pose: ResolvedPose, side: 'left' | 'right'): boolean {
  const gesture = side === 'left' ? pose.left_arm : pose.right_arm;
  if (gesture !== 'relaxed') {
    return true;
  }
  return Boolean(
    pose[`${side}_shoulder`] || pose[`${side}_elbow`] || pose[`${side}_wrist`]
  );
}

type JointOffset = ResolvedPose['left_shoulder'];
const sameJoint = (a: JointOffset, b: JointOffset): boolean =>
  a === b || ((a?.pitch ?? 0) === (b?.pitch ?? 0) && (a?.yaw ?? 0) === (b?.yaw ?? 0) && (a?.roll ?? 0) === (b?.roll ?? 0));
/** 这只手要摆的手势和上一帧是不是同一个（每帧都会收到新的姿态对象，所以比内容） */
function sameArmGesture(a: ResolvedPose, b: ResolvedPose, side: 'left' | 'right'): boolean {
  return (
    a[`${side}_arm`] === b[`${side}_arm`] &&
    sameJoint(a[`${side}_shoulder`], b[`${side}_shoulder`]) &&
    sameJoint(a[`${side}_elbow`], b[`${side}_elbow`]) &&
    sameJoint(a[`${side}_wrist`], b[`${side}_wrist`])
  );
}

interface InternalVrmAdapterOptions {
  preloadedVrmas?: Map<string, VRMAnimation>;
  loadVrma?: (clipId: string) => Promise<VRMAnimation | null>;
}

function createVrmRigAdapter(
  vrm: VRM,
  variant: HumanoidVariant,
  targetHeight: number,
  chair?: THREE.Group,
  internalOptions?: InternalVrmAdapterOptions
): PetRigAdapter {
  const root = new THREE.Group();
  root.name = `xiaohei-vrm-${variant}`;
  root.userData.variant = variant;

  VRMUtils.rotateVRM0(vrm);
  root.add(vrm.scene);
  normalizeAndGroundObject(vrm.scene, targetHeight);

  // Prevent VRMLookAt from overwriting leftEye or driving empty Look* expressions.
  if (vrm.lookAt) {
    vrm.lookAt.autoUpdate = false;
    vrm.lookAt.target = null;
    (vrm.lookAt as unknown as { update: () => void }).update = () => {};
  }

  root.updateWorldMatrix(true, true);
  vrm.springBoneManager?.setInitState();

  const bones = resolveVrmBones(vrm);
  const expressions = createVrmExpressionDriver(vrm);
  // 待机时耳朵偶尔随机抖一下（只在耳朵处于自然状态的安静动作里）
  const earFlicks = createEarFlickScheduler();
  let earFlickState = earFlicks.update(0);

  const trackedHumanoidBones: THREE.Object3D[] = [];
  for (const candidate of [
    bones.hips,
    bones.spine,
    bones.chest,
    bones.upperChest,
    bones.neck,
    bones.head,
    bones.leftShoulder,
    bones.leftUpperArm,
    bones.leftLowerArm,
    bones.leftHand,
    bones.rightShoulder,
    bones.rightUpperArm,
    bones.rightLowerArm,
    bones.rightHand,
    bones.leftUpperLeg,
    bones.leftLowerLeg,
    bones.leftFoot,
    bones.rightUpperLeg,
    bones.rightLowerLeg,
    bones.rightFoot,
  ]) {
    if (candidate && !trackedHumanoidBones.includes(candidate)) {
      trackedHumanoidBones.push(candidate);
    }
  }

  const armBoneMap: Record<'left' | 'right', THREE.Object3D[]> = {
    left: [bones.leftShoulder, bones.leftUpperArm, bones.leftLowerArm, bones.leftHand].filter(
      (b): b is THREE.Object3D => b !== null
    ),
    right: [bones.rightShoulder, bones.rightUpperArm, bones.rightLowerArm, bones.rightHand].filter(
      (b): b is THREE.Object3D => b !== null
    ),
  };

  const humanoidRestQuats = new Map<THREE.Object3D, THREE.Quaternion>();
  const idleRestQuats = new Map<THREE.Object3D, THREE.Quaternion>();
  const proceduralQuats = new Map<THREE.Object3D, THREE.Quaternion>();
  const finalBaseQuats = new Map<THREE.Object3D, THREE.Quaternion>();
  const smoothedOutputQuats = new Map<THREE.Object3D, THREE.Quaternion>();
  const vrmaQuats = new Map<THREE.Object3D, THREE.Quaternion>();
  /** 手势换了的那一刻手臂停在哪，过渡从这里出发 */
  const gestureFromQuats = new Map<THREE.Object3D, THREE.Quaternion>();
  for (const bone of [...armBoneMap.left, ...armBoneMap.right]) gestureFromQuats.set(bone, bone.quaternion.clone());
  /** 手势过渡走到哪了（0..1），1 = 没在过渡 */
  const gestureBlend = { left: 1, right: 1 };
  /** 护脸、防 T 字的修正这一帧用几成力 */
  const correctionShare = { left: 1, right: 1 };
  const hipsRestPos = bones.hips?.position.clone() ?? null;
  for (const bone of trackedHumanoidBones) {
    humanoidRestQuats.set(bone, bone.quaternion.clone());
    idleRestQuats.set(bone, bone.quaternion.clone());
    proceduralQuats.set(bone, bone.quaternion.clone());
    finalBaseQuats.set(bone, bone.quaternion.clone());
    smoothedOutputQuats.set(bone, bone.quaternion.clone());
    vrmaQuats.set(bone, bone.quaternion.clone());
  }

  const tmpEuler = new THREE.Euler();
  const earEulerL = new THREE.Euler();
  const earEulerR = new THREE.Euler();
  const tmpQuat = new THREE.Quaternion();
  const tmpDeltaQuat = new THREE.Quaternion();

  const extraBones: THREE.Object3D[] = [];
  for (const candidate of [
    bones.earLeft,
    bones.earLeftTip,
    bones.earRight,
    bones.earRightTip,
    ...bones.tail,
  ]) {
    if (candidate && !extraBones.includes(candidate)) {
      extraBones.push(candidate);
    }
  }

  const sprungExtraBones = new Set<THREE.Object3D>();
  if (vrm.springBoneManager) {
    for (const joint of vrm.springBoneManager.joints) {
      sprungExtraBones.add(joint.bone);
    }
  }

  const extraRestQuats = new Map<THREE.Object3D, THREE.Quaternion>();
  const extraBaseQuats = new Map<THREE.Object3D, THREE.Quaternion>();
  for (const bone of extraBones) {
    const rest = bone.quaternion.clone();
    extraRestQuats.set(bone, rest);
    extraBaseQuats.set(bone, rest.clone());
  }

  const leftEyeNormRest = bones.leftEyeNorm?.quaternion.clone() ?? null;
  const leftEyeRawRest = bones.leftEyeRaw?.quaternion.clone() ?? null;
  const leftEyeRawRestInv = leftEyeRawRest ? leftEyeRawRest.clone().invert() : null;
  const rightEyeNormRest = bones.rightEyeNorm?.quaternion.clone() ?? null;
  const rightEyeRawRest = bones.rightEyeRaw?.quaternion.clone() ?? null;

  const restScenePos = vrm.scene.position.clone();
  const contactPoint = new THREE.Vector3();
  const localHeight = (node: THREE.Object3D) =>
    root.worldToLocal(node.getWorldPosition(contactPoint)).y;
  const feet = [bones.leftFoot, bones.rightFoot].filter((foot): foot is THREE.Object3D => foot !== null);
  const ankleHeight = () => feet.reduce((height, foot) => Math.min(height, localHeight(foot)), Infinity);
  const restAnkle = ankleHeight();
  const pelvisPadding = 0.031 * targetHeight;
  const chairAndMask = createChairAndMask(root, targetHeight, chair);
  const seatSurface = chairAndMask.seatSurface;
  const tailRoot = bones.tail[0];
  const tailRestPosition = tailRoot?.position.clone();
  const tailContact = new THREE.Vector3();
  let tailTuck = 0;
  let motion: RigMotion = { seatSupport: chair ? 'floor' : 'window', progress: 0, airSpeed: 0, impact: 0, facing: 1 };
  let seated = 0;
  let seatContact = 0;
  let risingToThink = false;
  let seatSettleT = -1;
  let seatSettle = 0;
  let walkPosition = 0;
  let prevWalkPosition = 0;
  let lastTarget = 0;
  let walkTarget = 0;
  let nativeMotion = false;
  let airborneOffset = 0;

  let currentAnim: BaseAnimType = 'idle';
  let currentPose: ResolvedPose = clampPoseInput();
  /** 上一帧手臂用的姿态和动作，用来认出“手势换了”“不托腮了” */
  let armPose: ResolvedPose = currentPose;
  let armAnim: BaseAnimType = currentAnim;

  // 以自然待机姿态填充 idleRestQuats，防止局部骨骼 VRMA 片段暴露原始 T-pose
  sampleHumanoidMotion(
    'idle',
    0,
    currentPose,
    (name, x, y, z) => {
      const bone = bones[name];
      if (!bone) return;
      const rest = humanoidRestQuats.get(bone);
      const idleQ = idleRestQuats.get(bone);
      const procQ = proceduralQuats.get(bone);
      const smoothQ = smoothedOutputQuats.get(bone);
      if (!rest || !idleQ || !procQ || !smoothQ) return;
      tmpEuler.set(x, y, z, 'YXZ');
      tmpQuat.setFromEuler(tmpEuler).premultiply(rest);
      idleQ.copy(tmpQuat);
      procQ.copy(tmpQuat);
      smoothQ.copy(tmpQuat);
    },
    0,
    undefined,
    motion,
    0
  );

  let animTime = 0;
  let animElapsed = 0;
  let tailPhase = 0;
  let gazeX = 0;
  let gazeY = 0;
  let lastGazeBlinkAt = -Infinity;
  /** 思考时自己瞟向的位置（NDC），以及下次换位置的倒计时 */
  let ponderActive = false;
  let ponderX = 0;
  let ponderY = 0;
  let ponderTimer = PONDER_FIRST_GLANCE_SEC;
  let ponderSpot = -1;
  // 固定种子：同一时刻两套外观（以及测试里的两条路径）眼睛跳得一模一样
  const microSaccades = createMicroSaccades(seededRng(0x5eed));
  let microGaze = microSaccades.update(0);
  /** 说话点头的包络（嘴型权重的慢跟随） */
  let talkNod = 0;
  /** 待机发呆漂移的淡入权重 0..1 */
  let idleDriftWeight = 0;
  let disposed = false;

  // --- 底层 VRMA AnimationMixer 引擎 ---
  const mixer = new THREE.AnimationMixer(vrm.scene);
  const clipCache = new Map<string, THREE.AnimationClip>();
  const failedClips = new Set<string>();
  const loadingClips = new Set<string>();
  let activeAction: THREE.AnimationAction | null = null;
  let activeClipId: string | null = null;
  let activeLoop = true;
  let overrideClipId: string | null = null;
  let overrideLoop = true;
  let overrideFadeSec: number | undefined;
  let vrmaWeight = 0;
  let vrmaGroundBlend = 1;

  const resetBoneNames = new Set(trackedHumanoidBones.map(bone => bone.name).filter(Boolean));
  const registerVrmAnimation = (clipId: string, vrmAnimation: VRMAnimation): THREE.AnimationClip => {
    const existing = clipCache.get(clipId);
    if (existing) return existing;
    const clip = buildSafeVrmAnimationClip(vrmAnimation, vrm, {
      name: clipId,
      preserveHipsY: true,
      swingLimits: getVrmaClip(clipId)?.swingLimits as BuildSafeClipOptions['swingLimits'],
    });
    // 每帧先被重置回待机基姿的骨骼：常量轨道只会在开头 / 循环回绕时闪一下，去掉（见 dropFrozenTracks）
    dropFrozenTracks(clip, resetBoneNames);
    clipCache.set(clipId, clip);
    return clip;
  };

  if (internalOptions?.preloadedVrmas) {
    for (const [clipId, vrmAnimation] of internalOptions.preloadedVrmas.entries()) {
      registerVrmAnimation(clipId, vrmAnimation);
    }
  }

  const ensureClipLoaded = (clipId: string): void => {
    if (
      disposed ||
      clipCache.has(clipId) ||
      loadingClips.has(clipId) ||
      failedClips.has(clipId) ||
      !internalOptions?.loadVrma
    ) {
      return;
    }
    loadingClips.add(clipId);
    void internalOptions
      .loadVrma(clipId)
      .then((vrmAnimation) => {
        loadingClips.delete(clipId);
        if (disposed) return;
        if (!vrmAnimation) {
          failedClips.add(clipId);
          return;
        }
        registerVrmAnimation(clipId, vrmAnimation);
      })
      .catch(() => {
        loadingClips.delete(clipId);
        failedClips.add(clipId);
      });
  };

  // 非隔离单元测试环境下后台预热核心日常动作
  if (internalOptions?.loadVrma) {
    for (const id of PRELOAD_VRMA_IDS) {
      ensureClipLoaded(id);
    }
  }

  const onMixerFinished = (event: { action: THREE.AnimationAction }): void => {
    if (disposed || !overrideClipId || overrideLoop) return;
    if (event.action === activeAction) {
      overrideClipId = null;
      overrideFadeSec = undefined;
    }
  };
  mixer.addEventListener('finished', onMixerFinished);

  const switchMixerAction = (
    clipId: string,
    loop: boolean,
    fadeSec: number
  ): void => {
    const clip = clipCache.get(clipId);
    if (!clip) return;
    if (activeClipId === clipId && activeLoop === loop && activeAction) {
      return;
    }

    const nextAction = mixer.clipAction(clip);
    // 清理除即将参与交叉融合的两个动作外其余残余权重极低或旧片段，避免多重轨道互扯四肢
    for (const [cachedId, cachedClip] of clipCache.entries()) {
      if (cachedId === clipId || cachedId === activeClipId) continue;
      const stale = mixer.existingAction(cachedClip);
      if (stale && stale !== activeAction && stale !== nextAction) {
        stale.stop();
      }
    }
    nextAction.reset();
    nextAction.enabled = true;
    nextAction.setEffectiveWeight(1);
    nextAction.setEffectiveTimeScale(1);
    nextAction.setLoop(loop ? THREE.LoopRepeat : THREE.LoopOnce, loop ? Infinity : 1);
    nextAction.clampWhenFinished = !loop;

    if (clipId === 'walk' && nativeMotion) {
      const normalized = ((walkPosition % WALK_CYCLE_PX) + WALK_CYCLE_PX) % WALK_CYCLE_PX;
      nextAction.time = (normalized / WALK_CYCLE_PX) * clip.duration;
      prevWalkPosition = walkPosition;
    }

    nextAction.play();
    if (activeAction && activeAction !== nextAction) {
      activeAction.crossFadeTo(nextAction, fadeSec, false);
    }
    activeAction = nextAction;
    activeClipId = clipId;
    activeLoop = loop;
  };

  const resetHumanoidToIdleRest = (): void => {
    for (const bone of trackedHumanoidBones) {
      const rest = idleRestQuats.get(bone);
      if (rest) bone.quaternion.copy(rest);
    }
    if (bones.hips && hipsRestPos) {
      bones.hips.position.copy(hipsRestPos);
    }
  };

  let motionAlpha = 1;
  const rotateMotionBone: Parameters<typeof sampleHumanoidMotion>[3] = (name, x, y, z) => {
    const bone = bones[name];
    if (!bone) return;
    const rest = humanoidRestQuats.get(bone)!;
    const proc = proceduralQuats.get(bone)!;
    tmpEuler.set(x, y, z, 'YXZ');
    tmpQuat.setFromEuler(tmpEuler).premultiply(rest);
    proc.slerp(tmpQuat, motionAlpha);
  };

  const applyHumanoidWithOffset = (
    bone: THREE.Object3D | null,
    x: number,
    y: number,
    z: number
  ): void => {
    if (!bone) {
      return;
    }
    const base = finalBaseQuats.get(bone);
    if (!base) {
      return;
    }
    bone.quaternion.copy(base);
    if (x !== 0 || y !== 0 || z !== 0) {
      tmpEuler.set(x, y, z, 'YXZ');
      tmpQuat.setFromEuler(tmpEuler);
      bone.quaternion.multiply(tmpQuat);
    }
  };

  const applyExtraWithOffset = (
    bone: THREE.Object3D | null,
    x: number,
    y: number,
    z: number
  ): void => {
    if (!bone) {
      return;
    }
    const base = extraBaseQuats.get(bone);
    if (!base) {
      return;
    }
    bone.quaternion.copy(base);
    if (x !== 0 || y !== 0 || z !== 0) {
      tmpEuler.set(x, y, z, 'YXZ');
      tmpQuat.setFromEuler(tmpEuler);
      bone.quaternion.multiply(tmpQuat);
    }
    if (!bone.matrixAutoUpdate) {
      bone.updateMatrix();
    }
  };

  // 走路时身体侧过去约 80°，正侧面只剩一条脸的轮廓，还被耳朵挡住。
  // 像动画里那样边走边把头回过来看向屏幕：身体照样走，脸保持约 3/4 朝向用户。
  let walkLook = 0;
  const WALK_LOOK_YAW = 0.62;
  const applyHumanoidPoseOffsets = (): void => {
    const walkLookYaw = -WALK_LOOK_YAW * walkLook * (motion.facing >= 0 ? 1 : -1);
    const yawRad = THREE.MathUtils.degToRad(currentPose.head_yaw) + walkLookYaw * 0.62;
    const nodAngle = currentPose.nod * (0.5 - 0.5 * Math.cos(animTime * 4.6));
    // 说话时脑袋跟着语句轻轻一点一点（随嘴型的慢包络，停顿时抬回来），不是只有嘴在动
    const pitchRad = THREE.MathUtils.degToRad(currentPose.head_pitch + nodAngle) + talkNod * TALK_NOD_RAD;
    const rollRad = THREE.MathUtils.degToRad(currentPose.head_roll);
    // 待机发呆漂移：歪头、转头、重心挪动（只在纯待机时淡入）
    const drift = idleDriftWeight > 0 ? idleDrift(animTime) : null;
    const driftW = idleDriftWeight;

    // VRMUtils.rotateVRM0(vrm) rotates vrm.scene by Math.PI around Y, leaving normalized bones
    // in VRM 0.x local space (-Z forward, -X viewer's right), so X/Z angles are negated while Y stays +yawRad.
    applyHumanoidWithOffset(
      bones.head,
      -pitchRad - (drift ? drift.headPitch * driftW : 0),
      yawRad + (drift ? drift.headYaw * driftW * 0.7 : 0),
      -rollRad - (drift ? drift.headRoll * driftW : 0)
    );
    applyHumanoidWithOffset(
      bones.neck,
      -pitchRad * 0.25,
      yawRad * 0.25 + walkLookYaw * 0.38 + (drift ? drift.headYaw * driftW * 0.3 : 0),
      drift ? -drift.headRoll * driftW * 0.3 : 0
    );

    const spineOffset = currentPose.spine_arch * 0.16;
    const bodyYaw = THREE.MathUtils.degToRad(currentPose.body_yaw);
    const lean = THREE.MathUtils.degToRad(currentPose.body_lean);
    applyHumanoidWithOffset(bones.hips, 0, bodyYaw, 0);
    const settleNod = SEAT_SETTLE_NOD * seatSettle;
    applyHumanoidWithOffset(bones.spine, -spineOffset - settleNod * 0.45, 0, lean * 0.65 + (drift ? drift.spineRoll * driftW : 0));
    applyHumanoidWithOffset(bones.chest, -spineOffset - settleNod * 0.55, 0, lean * 0.35);
  };

  const updateBasePose = (alpha: number, dt = 0, immediateVrmaInit = false): void => {
    const supported = motion.seatSupport === 'window' || (motion.seatSupport === 'floor' && seatSurface > 0);
    // 睡觉：先站着揉眼睛打哈欠，过一会儿坐下来（地上坐椅子、窗沿上坐窗沿）低头打盹
    const dozing = currentAnim === 'sleep' && animElapsed >= SLEEP_SIT_AFTER_SEC;
    const sitting = (currentAnim === 'sit' || dozing) && supported;
    // 坐着时来了问题要站起来想，也得慢慢撑起来，不能一下弹直
    const leaving = currentAnim === 'sit' || currentAnim === 'idle' || currentAnim === 'sleep' || currentAnim === 'thinking';
    // 坐下、起身各约 0.8 秒，看得清弯腿、落座、撑起来的过程
    seated = supported && leaving
      ? THREE.MathUtils.clamp(seated + (sitting ? dt / SIT_DOWN_SEC : -dt / STAND_UP_SEC), 0, 1)
      : 0;
    const seatBlend = easeMotion(seated);
    if (seatBlend <= 0) seatContact = 0;
    if (seatSettleT >= 0 && dt > 0) seatSettleT += dt;
    if (seatSettleT > SEAT_SETTLE_SEC || !sitting) seatSettleT = -1;
    seatSettle = seatSettleT >= 0 ? seatSettleCurve(seatSettleT / SEAT_SETTLE_SEC) : 0;
    // 睡觉坐下前 CHAIR_LEAD_SEC 秒椅子先长出来；直接坐下（sit）时按 seatBlend 在弯腿的头几帧就到齐
    const untilSit = currentAnim === 'sleep' ? SLEEP_SIT_AFTER_SEC - animElapsed : Infinity;
    const chairLead = supported && currentAnim === 'sleep' ? chairLeadAt(untilSit) : 0;
    chairAndMask.update(seatBlend, motion, leaving, chairLead);
    tailTuck = seatBlend > 0.01 && motion.seatSupport === 'window'
      ? easeMotion(seatBlend / 0.72)
      : 0;

    const anim = currentAnim === 'sit' && !supported ? 'idle' : currentAnim;
    // 发呆漂移只在纯待机（站着，或坐好了的 sit；没有点播动作）时淡入，约 1 秒淡入淡出，切走时不跳
    const driftTarget = !overrideClipId && ((anim === 'idle' && seatBlend <= 0.01) || anim === 'sit') ? 1 : 0;
    idleDriftWeight = dt > 0 ? THREE.MathUtils.damp(idleDriftWeight, driftTarget, 2.5, dt) : idleDriftWeight;
    walkLook = dt > 0 ? THREE.MathUtils.damp(walkLook, anim === 'walk' ? 1 : 0, 6, dt) : anim === 'walk' ? 1 : 0;
    const physicsLocked = PHYSICS_LOCKED_ANIMS.has(anim) || seatBlend > 0.01;
    // 坐着时来了问题、正撑起来想，回答就到了还要跳舞：先记着，站稳了再跳，不能丢掉
    if (seated <= 0 || sitting) risingToThink = false;
    else if (currentAnim === 'thinking') risingToThink = true;
    if (physicsLocked && (PHYSICS_LOCKED_ANIMS.has(anim) || !risingToThink)) {
      overrideClipId = null;
      overrideFadeSec = undefined;
    }

    const desiredClipId = physicsLocked
      ? null
      : overrideClipId ?? BASE_ANIM_TO_VRMA[anim] ?? null;

    if (desiredClipId) {
      ensureClipLoaded(desiredClipId);
    }

    const clipReady = Boolean(desiredClipId && clipCache.has(desiredClipId));
    const clipLoading = Boolean(
      desiredClipId &&
        !clipReady &&
        !failedClips.has(desiredClipId) &&
        internalOptions?.loadVrma
    );
    if (desiredClipId && clipReady) {
      const def = getVrmaClip(desiredClipId);
      const desiredLoop =
        overrideClipId === desiredClipId
          ? overrideLoop
          : (def?.loop ?? true);
      const fadeSec =
        overrideClipId === desiredClipId && overrideFadeSec !== undefined
          ? overrideFadeSec
          : (def?.fadeInSec ?? DEFAULT_CROSSFADE_SEC);
      switchMixerAction(desiredClipId, desiredLoop, fadeSec);
      vrmaWeight = immediateVrmaInit
        ? 1
        : Math.min(1, vrmaWeight + dt / VRMA_BLEND_DURATION_SEC);
    } else if (clipLoading && activeClipId && clipCache.has(activeClipId)) {
      // 目标动作仍在异步加载时维持当前 VRMA 片段，避免中间掉回 T-pose 或程序化动作闪烁
      vrmaWeight = immediateVrmaInit
        ? 1
        : Math.min(1, vrmaWeight + dt / VRMA_BLEND_DURATION_SEC);
    } else {
      const fadeOutSec =
        (activeClipId ? getVrmaClip(activeClipId)?.fadeOutSec : undefined) ??
        VRMA_BLEND_DURATION_SEC;
      vrmaWeight = immediateVrmaInit
        ? 0
        : Math.max(0, vrmaWeight - dt / fadeOutSec);
      if (vrmaWeight <= 0.001 && activeAction) {
        mixer.stopAllAction();
        activeAction = null;
        activeClipId = null;
      }
    }

    const leftOverride = hasExplicitArmOverride(currentPose, 'left');
    const rightOverride = hasExplicitArmOverride(currentPose, 'right');

    // 1. 采样底层 VRMA 动作（以自然待机姿态填充未包含轨道的骨骼）
    if (vrmaWeight > 0.001 && activeAction) {
      resetHumanoidToIdleRest();
      let mixerDt = dt;
      if (activeClipId === 'walk' && !overrideClipId && nativeMotion) {
        const walkDelta = Math.max(0, walkPosition - prevWalkPosition);
        prevWalkPosition = walkPosition;
        const clipDur = Math.max(activeAction.getClip().duration, 0.01);
        mixerDt = walkDelta > 0.01 ? (walkDelta / WALK_CYCLE_PX) * clipDur : dt * 0.45;
      } else {
        prevWalkPosition = walkPosition;
      }
      mixer.update(Math.max(0, mixerDt));
      const lift = activeClipId ? getVrmaClip(activeClipId)?.liftScale : undefined;
      if (lift && bones.hips && hipsRestPos) {
        // 只放大真正离地的那段（高出站姿一点以上），站着时的细小起伏不动，落地后能回到原位
        const above = bones.hips.position.y - hipsRestPos.y - LIFT_DEADBAND;
        if (above > 0) bones.hips.position.y += above * (lift - 1);
      }
      for (const bone of trackedHumanoidBones) {
        vrmaQuats.get(bone)?.copy(bone.quaternion);
      }
    } else if (bones.hips && hipsRestPos) {
      bones.hips.position.copy(hipsRestPos);
      prevWalkPosition = walkPosition;
    }

    // 2. 采样程序化基姿到独立的 proceduralQuats（绝不被 vrmaQuats 脏写）
    let proceduralHeight = 0;
    if (vrmaWeight < 0.999 || leftOverride || rightOverride) {
      motionAlpha = vrmaWeight >= 0.999 ? 1 : alpha;
      const progress =
        anim === 'walk' && nativeMotion
          ? walkPosition
          : anim === 'climb'
            ? motion.progress
            : undefined;
      proceduralHeight = sampleHumanoidMotion(
        anim,
        animTime,
        currentPose,
        rotateMotionBone,
        animElapsed,
        progress,
        motion,
        seatBlend
      );
    }

    // 手势刚换（开始挥手、挥完放下、换成敬礼）：记下手臂现在的位置，从这里慢慢加速过去。
    // 想完了把托腮的手放下来也一样；但被拎起来、掉下去要马上变，不等它慢慢放
    const doneThinking = armAnim === 'thinking' && (anim === 'idle' || anim === 'sit');
    for (const side of ['left', 'right'] as const) {
      const overridden = side === 'left' ? leftOverride : rightOverride;
      if (immediateVrmaInit) {
        gestureBlend[side] = 1;
        continue;
      }
      if (doneThinking || !sameArmGesture(armPose, currentPose, side)) {
        gestureBlend[side] = 0;
        for (const bone of armBoneMap[side]) gestureFromQuats.get(bone)?.copy(smoothedOutputQuats.get(bone)!);
      }
      if (gestureBlend[side] < 1) {
        gestureBlend[side] = Math.min(
          1,
          gestureBlend[side] + dt / (overridden ? ARM_GESTURE_RAISE_SEC : ARM_GESTURE_LOWER_SEC)
        );
      }
    }
    armPose = currentPose;
    armAnim = anim;

    // 3. 分层合成底部姿态到 finalBaseQuats，并施加自适应平滑阻尼以消除动作切换瞬间的骨骼抽搐
    const outSpeed = anim === 'walk' || anim === 'stumble' ? 32 : 26;
    const outAlpha = !immediateVrmaInit && dt > 0 ? 1 - Math.exp(-outSpeed * dt) : 1;
    for (const bone of trackedHumanoidBones) {
      const procQ = proceduralQuats.get(bone);
      const finalQ = finalBaseQuats.get(bone);
      const smoothQ = smoothedOutputQuats.get(bone);
      if (!procQ || !finalQ || !smoothQ) continue;

      if (vrmaWeight <= 0.001) {
        finalQ.copy(procQ);
      } else {
        const isLeftArm = armBoneMap.left.includes(bone);
        const isRightArm = armBoneMap.right.includes(bone);
        if ((isLeftArm && leftOverride) || (isRightArm && rightOverride)) {
          finalQ.copy(procQ);
        } else {
          const vrmaQ = vrmaQuats.get(bone) ?? procQ;
          if (vrmaWeight >= 0.999) {
            finalQ.copy(vrmaQ);
          } else {
            finalQ.copy(procQ).slerp(vrmaQ, vrmaWeight);
          }
        }
      }

      const armSide = armBoneMap.left.includes(bone) ? 'left' : armBoneMap.right.includes(bone) ? 'right' : null;
      if (armSide && gestureBlend[armSide] < 1) {
        const from = gestureFromQuats.get(bone)!;
        const forearm = bone === bones[`${armSide}LowerArm`] || bone === bones[`${armSide}Hand`];
        const lead = forearm && (armSide === 'left' ? leftOverride : rightOverride) ? ARM_GESTURE_ELBOW_LEAD : 1;
        tmpQuat.copy(finalQ);
        finalQ.copy(from).slerp(tmpQuat, easeMotion(gestureBlend[armSide] * lead));
      }

      if (outAlpha >= 0.999) {
        smoothQ.copy(finalQ);
      } else {
        smoothQ.slerp(finalQ, outAlpha);
      }
      finalQ.copy(smoothQ);
      bone.quaternion.copy(smoothQ);
    }

    // 4. 顶层叠加头部/躯干眼神倾角姿态偏移
    applyHumanoidPoseOffsets();

    // 5. 动捕手臂不挡脸（只作用于 VRMA 驱动的手臂，程序化手势如挥手保持原样）
    {
      const def = activeClipId ? getVrmaClip(activeClipId) : undefined;
      // 整棵骨骼树（连同上层舞台）在这里同步一次世界矩阵。下面三个修正只转上臂/小臂，
      // 转完立刻刷新自己那一支（rotateUpperArmAbout / rotateUpperArmDown），
      // 所以之后整棵树一直是同步的，不用每个修正、以及修正之后再各刷一遍整棵树（以前每帧多刷 3 次，约 700 个节点）。
      root.updateWorldMatrix(true, true);
      syncRootInverse();
      // 手势放下的那半秒里慢慢加上修正：手还举在脸旁边就全力“往下压、往里收”，会一帧把手甩到身前
      correctionShare.left = easeMotion(gestureBlend.left) ** 2;
      correctionShare.right = easeMotion(gestureBlend.right) ** 2;
      keepArmsOutOfTPose(dt, { left: leftOverride, right: rightOverride });
      keepHandsOffFace(dt, vrmaWeight, !!def?.handsNearFace, { left: leftOverride, right: rightOverride });
      // 坐着时裙摆摊在腿上，手本来就放在腿上，不用往外推
      keepHandsOutOfSkirt(dt, { left: leftOverride || seated > 0.5, right: rightOverride || seated > 0.5 });
    }

    // 脚踝与骨盆的世界坐标：上面的修正已保证整棵树同步，这里不用再刷一遍

    const from = vrm.scene.position.y;
    const floorHeight = restScenePos.y + targetHeight * proceduralHeight;
    const ankle = ankleHeight();
    const footAnchor =
      Number.isFinite(ankle) && Number.isFinite(restAnkle)
        ? from + restAnkle - ankle
        : floorHeight;
    const dampedFootAnchor =
      !immediateVrmaInit && dt > 0
        ? THREE.MathUtils.damp(from, footAnchor, 22, dt)
        : footAnchor;
    const activeDef = activeClipId ? getVrmaClip(activeClipId) : undefined;
    const targetVrmaGround = vrmaWeight > 0.01 ? ((activeDef?.groundFoot ?? true) ? 1 : 0) : 1;
    const groundBlendAlpha = dt > 0 ? 1 - Math.exp(-16 * dt) : 1;
    vrmaGroundBlend = immediateVrmaInit
      ? targetVrmaGround
      : THREE.MathUtils.lerp(vrmaGroundBlend, targetVrmaGround, groundBlendAlpha);

    if (seatBlend > 0 && bones.hips) {
      const seatY = motion.seatSupport === 'floor' ? seatSurface : 0;
      const pelvis = from + seatY + pelvisPadding - localHeight(bones.hips);
      const contact = easeMotion((seatBlend - 0.12) / 0.78);
      // 刚坐实的那一刻起一次小小的下沉和点头，之前是直接停住，像被钉在窗沿上
      if (contact >= 0.999 && seatContact < 0.999 && currentAnim !== 'idle') seatSettleT = 0;
      seatContact = contact;
      // 先脚部承重过渡，再将重心平滑移至椅面/窗沿
      const seatedY = THREE.MathUtils.lerp(dampedFootAnchor, pelvis, contact);
      // 坐地面椅子时脚不能穿进地板：上一个动捕动作还在淡出、腿还没弯下来时，
      // 先等腿弯，身体再落到椅面上（窗沿坐姿是腿悬空，不受这条限制）。
      // 完全坐稳后让位给椅面高度（坐姿脚掌本就略低于站立地面），只在过渡中托底。
      const floorGuard = footAnchor - contact * contact * 0.06 * targetHeight;
      vrm.scene.position.y =
        (motion.seatSupport === 'floor' ? Math.max(seatedY, floorGuard) : seatedY) -
        SEAT_SETTLE_SINK * targetHeight * seatSettle;
    } else if (anim === 'fall' || anim === 'jump') {
      vrm.scene.position.y = floorHeight + airborneOffset * (1 - easeMotion(animElapsed / 0.34));
    } else if (!physicsLocked && vrmaGroundBlend < 0.999) {
      // 平滑混合 groundFoot，消除跳跃动作起落瞬间的垂直高度阶跃跳变
      vrm.scene.position.y = THREE.MathUtils.lerp(restScenePos.y, dampedFootAnchor, vrmaGroundBlend);
    } else if (anim === 'walk' || anim === 'stumble' || anim === 'idle' || vrmaGroundBlend >= 0.999) {
      vrm.scene.position.y = dampedFootAnchor;
    } else {
      vrm.scene.position.y = THREE.MathUtils.lerp(from, floorHeight, alpha);
    }
  };

  // —— 手不挡脸 ——
  // 动捕是按成人比例录的。小黑头大、脖子短、肩膀几乎贴着下巴，
  // 成人在胸前拍手、挥手时，手到小黑这里就正好落在脸前或腮边。
  // 每帧检查指尖：若在脸的范围内且高过下巴，就绕肩把上臂往下压，
  // 压的角度做阻尼平滑，避免一帧一跳。
  // 手臂修正里的世界坐标查询：调用时整棵树的世界矩阵已经同步（updateBasePose 第 5 步开头刷过一次，
  // 之后每次转骨骼都立刻刷新那一支），所以直接读 matrixWorld，结果和 getWorldPosition / getWorldQuaternion /
  // root.worldToLocal 逐位相同，但不用每次查询都把骨骼到场景根的整条父链重新算一遍（每帧约 40 次查询）。
  const syncedTmpPos = new THREE.Vector3();
  const syncedTmpScale = new THREE.Vector3();
  const rootWorldInverse = new THREE.Matrix4();
  const syncRootInverse = (): void => {
    rootWorldInverse.copy(root.matrixWorld).invert();
  };
  const syncedPos = (node: THREE.Object3D, out: THREE.Vector3): THREE.Vector3 =>
    out.setFromMatrixPosition(node.matrixWorld);
  const syncedQuat = (node: THREE.Object3D, out: THREE.Quaternion): THREE.Quaternion => {
    node.matrixWorld.decompose(syncedTmpPos, out, syncedTmpScale);
    return out;
  };
  const toRootLocal = (node: THREE.Object3D, out: THREE.Vector3): THREE.Vector3 =>
    syncedPos(node, out).applyMatrix4(rootWorldInverse);
  const faceGuard = { left: 0, right: 0 };
  const faceTmp = {
    tip: new THREE.Vector3(),
    head: new THREE.Vector3(),
    pivot: new THREE.Vector3(),
    arm: new THREE.Vector3(),
    axis: new THREE.Vector3(),
    q: new THREE.Quaternion(),
    parentQ: new THREE.Quaternion(),
    worldQ: new THREE.Quaternion(),
  };
  const fingerTips = {
    left: getHumanoidBone(vrm, VRMHumanBoneName.LeftMiddleDistal) ?? bones.leftHand,
    right: getHumanoidBone(vrm, VRMHumanBoneName.RightMiddleDistal) ?? bones.rightHand,
  };
  const FACE_HALF_WIDTH = 0.16 * targetHeight;
  // 指尖要低于“头骨根往下 0.09”（大约锁骨/上胸口）：头骨根在下巴后面，以前只留 0.03，
  // 拍手、打招呼开头双手就合在下巴底下，正面看像在托下巴
  const CHIN_MARGIN = 0.09 * targetHeight;
  const faceDropAngle = (side: 'left' | 'right'): number => {
    const upper = side === 'left' ? bones.leftUpperArm : bones.rightUpperArm;
    const tipNode = fingerTips[side];
    if (!upper || !tipNode || !bones.head) return 0;
    const { tip, head, pivot, arm } = faceTmp;
    toRootLocal(tipNode, tip);
    toRootLocal(bones.head, head);
    toRootLocal(upper, pivot);
    const chinY = head.y - CHIN_MARGIN;
    const overFace = Math.abs(tip.x - head.x) < FACE_HALF_WIDTH && tip.z > head.z - 0.02 * targetHeight;
    if (!overFace || tip.y <= chinY) return 0;
    arm.subVectors(tip, pivot);
    const reach = Math.max(arm.length(), 1e-4);
    // 小角度近似：指尖沿圆弧下移 (tip.y - chinY) 需要的转角
    return Math.min(1.1, Math.asin(Math.min(1, (tip.y - chinY) / reach)) * 1.15);
  };
  const rotateUpperArmDown = (side: 'left' | 'right', angle: number): void => {
    const upper = side === 'left' ? bones.leftUpperArm : bones.rightUpperArm;
    const tipNode = fingerTips[side];
    if (!upper || !tipNode || !upper.parent || angle <= 1e-4) return;
    const { tip, pivot, arm, axis, q, parentQ, worldQ } = faceTmp;
    syncedPos(upper, pivot);
    syncedPos(tipNode, tip);
    arm.subVectors(tip, pivot);
    // 转轴 = 手臂方向 × 世界向下，绕它转正角度就是把指尖往下带
    axis.set(0, -1, 0).applyQuaternion(syncedQuat(root, q));
    axis.crossVectors(arm, axis);
    if (axis.lengthSq() < 1e-10) return;
    axis.normalize();
    q.setFromAxisAngle(axis, angle);
    syncedQuat(upper, worldQ);
    worldQ.premultiply(q);
    syncedQuat(upper.parent, parentQ);
    upper.quaternion.copy(parentQ.invert().multiply(worldQ));
    upper.updateMatrixWorld(true);
  };
  // —— 手不插进金色裙摆 ——
  // 裙摆是一块硬的、向外张开的板子：从胯下约 0.09 的下摆往上收到腰，侧面宽、正前方窄（见 skirtRadiusAt）。
  // 指尖落进裙摆里时，沿“胯 → 指尖”的水平方向把上臂往外带一点，刚好让手落在裙摆外沿：
  // 手在两侧就往外开，手在肚子前面就往前推一点点。
  // 以前按一个方盒子算、而且一律往两侧推：拍手、欢呼结束手从胸前放下来时，
  // 手还在肚子正前方（离裙摆很远）就被判成“插进裙摆”，一帧之内两只手被甩向两边。
  const skirtGuard = { left: 0, right: 0 };
  const SKIRT_SCALE = targetHeight / 0.99;
  const SKIRT_MARGIN = 0.012 * SKIRT_SCALE;
  /** 推手的方向（模型根空间里的水平单位向量），在算出要推时更新，松开回位时沿用上一次的方向 */
  const skirtDir = { left: new THREE.Vector3(1, 0, 0), right: new THREE.Vector3(-1, 0, 0) };
  const skirtFwd = new THREE.Vector3();
  const skirtHipsQ = new THREE.Quaternion();
  let skirtHipsRestInv: THREE.Quaternion | null = null;
  const skirtOutAngle = (side: 'left' | 'right'): number => {
    const upper = side === 'left' ? bones.leftUpperArm : bones.rightUpperArm;
    const tipNode = fingerTips[side];
    if (!upper || !tipNode || !bones.hips) return 0;
    const { tip, head: hips, pivot, arm, q } = faceTmp;
    toRootLocal(tipNode, tip);
    toRootLocal(bones.hips, hips);
    toRootLocal(upper, pivot);
    // 裙摆跟着胯走：跳起来、扭腰时裙摆的高度和朝向一起变
    const dy = (tip.y - hips.y) / SKIRT_SCALE;
    const dx = tip.x - hips.x;
    const dz = tip.z - hips.z;
    const r = Math.hypot(dx, dz);
    syncedQuat(root, q).invert();
    skirtHipsQ.copy(q).multiply(syncedQuat(bones.hips, faceTmp.worldQ));
    if (!skirtHipsRestInv) skirtHipsRestInv = skirtHipsQ.clone().invert();
    skirtFwd.set(0, 0, 1).applyQuaternion(skirtHipsQ.multiply(skirtHipsRestInv));
    skirtFwd.y = 0;
    if (skirtFwd.lengthSq() < 1e-8) skirtFwd.set(0, 0, 1);
    skirtFwd.normalize();
    const front = r > 1e-5 ? Math.abs(dx * skirtFwd.x + dz * skirtFwd.z) / r : 0;
    const radius = skirtRadiusAt(dy, front) * SKIRT_SCALE;
    if (radius <= 0) return 0;
    const need = radius + SKIRT_MARGIN - r;
    if (need <= 0) return 0;
    if (r > 1e-5) skirtDir[side].set(dx / r, 0, dz / r);
    arm.subVectors(tip, pivot);
    const reach = Math.max(arm.length(), 1e-4);
    return Math.min(0.45, Math.asin(Math.min(1, need / reach)) * 1.1);
  };
  /** 把骨骼（默认上臂）绕世界空间的 worldAxis 转 angle */
  const rotateUpperArmAbout = (
    side: 'left' | 'right',
    worldAxis: THREE.Vector3,
    angle: number,
    bone: THREE.Object3D | null = side === 'left' ? bones.leftUpperArm : bones.rightUpperArm
  ): void => {
    const upper = bone;
    if (!upper || !upper.parent || Math.abs(angle) <= 1e-4) return;
    const { q, parentQ, worldQ } = faceTmp;
    q.setFromAxisAngle(worldAxis, angle);
    syncedQuat(upper, worldQ);
    worldQ.premultiply(q);
    syncedQuat(upper.parent, parentQ);
    upper.quaternion.copy(parentQ.invert().multiply(worldQ));
    upper.updateMatrixWorld(true);
  };
  const rotateUpperArmOut = (side: 'left' | 'right', angle: number): void => {
    const upper = side === 'left' ? bones.leftUpperArm : bones.rightUpperArm;
    const tipNode = fingerTips[side];
    if (!upper || !tipNode || angle <= 1e-4) return;
    const { tip, pivot, arm, axis, q } = faceTmp;
    syncedPos(upper, pivot);
    syncedPos(tipNode, tip);
    arm.subVectors(tip, pivot);
    // 往“胯 → 指尖”的水平方向带指尖：转轴 = 手臂方向 × 推的方向
    axis.copy(skirtDir[side]).applyQuaternion(syncedQuat(root, q));
    axis.crossVectors(arm, axis);
    if (axis.lengthSq() < 1e-10) return;
    rotateUpperArmAbout(side, axis.normalize(), angle);
  };
  // —— 手臂别平举成 T 字 ——
  // 不少动捕片段抬手时是从身体两侧平着抬上去的（打招呼开头、伸展 relax 一整段），
  // 起跳、下落的程序化甩手在交叉过渡里也会划过水平线。小黑手臂短、手心朝下，
  // 正面看就是一个 T 字（红线 3：不许露出 T-pose）。
  // 处理办法：快要平举时把上臂往上抬成 V 字（伸懒腰、欢呼本来就是往上举），再稍微往身前收一点。
  // 第 1 轮是绕竖直轴把胳膊往身前收、手肘往里弯，伸懒腰时小臂会折成两个拳头挡在胸前，
  // 而且左右各算各的，一边先抬过阈值就一只手平举、另一只手缩在肩旁。现在：
  //  - 两只手都在侧平举附近时，左右用同一个权重（取大的），对称的动作改出来也对称；
  //  - 权重随时间缓动（来得快、走得慢），不按单帧阈值跳；
  //  - 只抬上臂，不再弯手肘。
  const tPoseTmp = { s: new THREE.Vector3(), e: new THREE.Vector3(), w: new THREE.Vector3(), axis: new THREE.Vector3() };
  const tPoseLift = { left: 0, right: 0 };
  const tPoseRaw = { left: 0, right: 0 };
  const tPoseElev = { left: 0, right: 0 };
  const tPoseEligible = { left: false, right: false };
  const tPoseForward = { left: 0, right: 0 };
  const tPoseStraight = { left: 0, right: 0 };
  const tPosePrevElev = { left: NaN, right: NaN };
  const tPoseElevVel = { left: 0, right: 0 };
  const tPoseSplit = { left: NaN, right: NaN };
  // 三个修正都要求调用前整棵树的世界矩阵已同步（见 updateBasePose 第 5 步）
  const keepArmsOutOfTPose = (dt: number, skip: { left: boolean; right: boolean }): void => {
    const { s: sh, e: el, w: wr, axis } = tPoseTmp;
    for (const side of ['left', 'right'] as const) {
      tPoseRaw[side] = 0;
      tPoseEligible[side] = false;
      tPoseForward[side] = 0;
      tPoseStraight[side] = 0;
      if (skip[side]) {
        // 重新开始算速度：别拿很久以前的仰角算，也别留着跳过之前的速度
        // （不然恢复后头几帧还按旧方向选抬 / 压、按“正在划过水平线”伸直手肘）
        tPosePrevElev[side] = NaN;
        tPoseElevVel[side] = 0;
      }
      if (skip[side]) continue;
      const upper = side === 'left' ? bones.leftUpperArm : bones.rightUpperArm;
      const lower = side === 'left' ? bones.leftLowerArm : bones.rightLowerArm;
      const hand = side === 'left' ? bones.leftHand : bones.rightHand;
      if (!upper || !lower || !hand) continue;
      toRootLocal(upper, sh);
      toRootLocal(lower, el);
      toRootLocal(hand, wr);
      wr.sub(el);
      el.sub(sh);
      if (el.lengthSq() < 1e-10 || wr.lengthSq() < 1e-10) continue;
      el.normalize();
      wr.normalize();
      const tw = tPoseWeight(el.x, el.y, el.z, wr.x, wr.y, wr.z);
      tPoseRaw[side] = tw.arm;
      tPoseStraight[side] = tw.arm > 1e-3 ? tw.elbow / tw.arm : 0;
      tPoseForward[side] = tPoseForwardShare(el.z);
      tPoseElev[side] = Math.asin(THREE.MathUtils.clamp(el.y, -1, 1));
      tPoseEligible[side] = tPoseArmEligible(el.x, el.y);
      // 仰角变化速度（原动作的，不含本函数的修正），平滑一下免得单帧抖动
      const prev = tPosePrevElev[side];
      if (dt > 0 && Number.isFinite(prev)) {
        const v = (tPoseElev[side] - prev) / dt;
        tPoseElevVel[side] += (v - tPoseElevVel[side]) * (1 - Math.exp(-20 * dt));
      }
      tPosePrevElev[side] = tPoseElev[side];
    }
    // 往上抬还是往下压：两只手都侧伸时左右一样（取平均），再随时间缓动
    const splitTarget = {
      left: tPoseSplitTarget(tPoseElev.left, tPoseElevVel.left),
      right: tPoseSplitTarget(tPoseElev.right, tPoseElevVel.right),
    };
    if (tPoseEligible.left && tPoseEligible.right) {
      const m = (splitTarget.left + splitTarget.right) / 2;
      splitTarget.left = m;
      splitTarget.right = m;
    }
    for (const side of ['left', 'right'] as const) {
      tPoseSplit[side] = Number.isFinite(tPoseSplit[side]) && tPoseLift[side] > 1e-3
        ? easeTPoseSplit(tPoseSplit[side], splitTarget[side], dt)
        : splitTarget[side];
    }
    const target = tPoseSharedTargets(tPoseRaw.left, tPoseRaw.right, tPoseEligible.left, tPoseEligible.right);
    target.left *= correctionShare.left;
    target.right *= correctionShare.right;
    // 两只手都侧伸时，“往上抬还是往前收”也左右一样（取朝前少的那只）：
    // relax 里右手比左手多朝前一点，各算各的就一只抬成 V、另一只折在胸前
    // 正在快速抬起 / 放下的胳膊不往里弯手肘（两只手都侧伸时取快的那只，左右一样）
    let transitL = tPoseTransitShare(tPoseElevVel.left);
    let transitR = tPoseTransitShare(tPoseElevVel.right);
    if (tPoseEligible.left && tPoseEligible.right) transitL = transitR = Math.max(transitL, transitR);
    tPoseStraight.left *= 1 - transitL;
    tPoseStraight.right *= 1 - transitR;
    // 程序化伸懒腰本来就是从两侧举过头：只往上抬成 V 字，不按“朝前”往身前折
    // （以前划过水平线那两帧两只手先并到下巴前，再弹回两侧往上举）
    if (currentAnim === 'stretch' && !overrideClipId) {
      tPoseForward.left = 0;
      tPoseForward.right = 0;
    }
    if (tPoseEligible.left && tPoseEligible.right) {
      const f = Math.min(tPoseForward.left, tPoseForward.right);
      tPoseForward.left = f;
      tPoseForward.right = f;
    }
    for (const side of ['left', 'right'] as const) {
      tPoseLift[side] = easeTPoseWeight(tPoseLift[side], skip[side] ? 0 : target[side], dt);
      const w = tPoseLift[side];
      if (w <= 1e-3) continue;
      // 胳膊本来就朝身前伸（跳舞往前出拳、欢呼前伸）时，往上抬反而像侧平举，
      // 这种照第 1 轮的办法往身前收、手肘往里弯；朝两侧伸（伸懒腰）时往上抬成 V 字。
      const fwd = tPoseForward[side];
      const sign = side === 'left' ? 1 : -1;
      // 绕模型的前后轴转：左手（+x）往上抬是正角度，右手相反；抬成 V 字或压成 A 字
      axis.set(0, 0, 1).applyQuaternion(syncedQuat(root, faceTmp.q));
      rotateUpperArmAbout(side, axis, sign * w * (1 - fwd) * tPoseLiftAngle(tPoseElev[side], tPoseSplit[side]));
      // 再往身前收：朝两侧时收一点（像张开双臂），朝前时收得多
      axis.set(0, 1, 0).applyQuaternion(syncedQuat(root, faceTmp.q));
      const swing = T_POSE_FORWARD_SWING + fwd * (T_POSE_FORWARD_SWING_FRONT - T_POSE_FORWARD_SWING);
      rotateUpperArmAbout(side, axis, -sign * w * swing);
      const lower = side === 'left' ? bones.leftLowerArm : bones.rightLowerArm;
      rotateUpperArmAbout(side, axis, -sign * w * fwd * tPoseStraight[side] * T_POSE_ELBOW_BEND, lower);
    }
  };
  const keepHandsOutOfSkirt = (dt: number, skip: { left: boolean; right: boolean }): void => {
    const alpha = dt > 0 ? 1 - Math.exp(-12 * dt) : 1;
    for (const side of ['left', 'right'] as const) {
      // 每一帧按这一帧原本的手位算要打开多少：要开得多就马上开，要收就慢慢收。
      // 以前动捕片段里是“只攒不收”：开心小跳时手反复碰到裙摆，角度一路攒到 56°，
      // 一只手就一直平举着；片段结束时也会先往外甩一下再一点点挪回。
      const need = skip[side] ? 0 : skirtOutAngle(side);
      const rate = need > skirtGuard[side] ? alpha : alpha * 0.35;
      skirtGuard[side] += (need - skirtGuard[side]) * rate;
      if (skirtGuard[side] < 1e-4) {
        skirtGuard[side] = 0;
        continue;
      }
      rotateUpperArmOut(side, skirtGuard[side]);
      // 平滑后还差一点时这一帧直接补齐，保证手不插进裙摆
      const rest = skip[side] ? 0 : skirtOutAngle(side);
      if (rest > 0.01) rotateUpperArmOut(side, rest);
    }
  };
  const keepHandsOffFace = (dt: number, weight: number, allow: boolean, skip: { left: boolean; right: boolean }): void => {
    // 程序化动作（拖拽、爬窗等）或允许手靠近脸的动作里，且没有残留的下压角度时，整段跳过
    if ((allow || weight <= 0.001) && faceGuard.left < 1e-3 && faceGuard.right < 1e-3) return;
    const alpha = dt > 0 ? 1 - Math.exp(-14 * dt) : 1;
    for (const side of ['left', 'right'] as const) {
      const strength = weight * correctionShare[side];
      const need = allow || skip[side] || weight <= 0.001 ? 0 : faceDropAngle(side) * strength;
      // 往下压要快（别让手先盖住脸），松开回原位慢一点
      const rate = need > faceGuard[side] ? alpha : alpha * 0.45;
      faceGuard[side] += (need - faceGuard[side]) * rate;
      if (faceGuard[side] > 1e-3) {
        rotateUpperArmDown(side, faceGuard[side]);
        // 再查一遍，单步小角度近似不够时补齐，保证这一帧就不挡脸
        const rest = allow || skip[side] ? 0 : faceDropAngle(side) * strength;
        if (rest > 0.01) {
          rotateUpperArmDown(side, rest);
          faceGuard[side] += rest;
        }
      }
    }
  };

  const applyExtraBoneOffsets = (): void => {
    const earPreset: EarPresetType =
      currentAnim === 'drag' && currentPose.ears === 'neutral' ? 'droop' : currentPose.ears;
    const earLEuler = getVrmEarPresetEuler(earPreset, 'left', animTime, earEulerL);
    const earREuler = getVrmEarPresetEuler(earPreset, 'right', animTime, earEulerR);
    if (earPreset === 'neutral' && EAR_FLICK_ANIMS.has(currentAnim)) {
      addEarFlick(earLEuler, 'left', earFlickState.left);
      addEarFlick(earREuler, 'right', earFlickState.right);
    }
    applyExtraWithOffset(bones.earLeft, earLEuler.x, earLEuler.y, earLEuler.z);
    applyExtraWithOffset(
      bones.earLeftTip,
      earLEuler.x * 0.3,
      0,
      earLEuler.z * 0.3
    );
    applyExtraWithOffset(bones.earRight, earREuler.x, earREuler.y, earREuler.z);
    applyExtraWithOffset(
      bones.earRightTip,
      earREuler.x * 0.3,
      0,
      earREuler.z * 0.3
    );

    if (tailRoot?.parent && tailRestPosition) {
      tailRoot.position.copy(tailRestPosition);
      tailRoot.updateMatrix();
      if (tailTuck > 0) {
        root.worldToLocal(tailRoot.getWorldPosition(tailContact));
        tailContact.y -= tailTuck * targetHeight * 0.058;
        tailRoot.position.copy(tailRoot.parent.worldToLocal(root.localToWorld(tailContact)));
        tailRoot.updateMatrix();
      }
    }

    // 安静时尾巴也保持慵懒的小幅摆动（幅度随时间缓慢起伏），而不是几乎静止
    const tailAmp = currentPose.tail_speed <= 0.01 ? 0.085 + 0.035 * Math.sin(animTime * 0.37) : 0.18;
    for (let i = 0; i < bones.tail.length; i++) {
      const phase = tailPhase - i * 0.55;
      // 尾巴根部往身体一侧弯、尾巴梢往上翘一点，正面看时尾巴尖能从腿边露出来
      // （以前直直拖在正后方，只有侧身才看得到）
      const yaw = Math.sin(phase) * tailAmp * (1 + i * 0.15) + (i === 0 ? TAIL_SIDE_CURL : TAIL_SIDE_CURL * 0.25);
      const pitch = Math.cos(phase * 0.5) * tailAmp * 0.3 + (i === 0 ? 0 : TAIL_TIP_LIFT);
      applyExtraWithOffset(bones.tail[i], pitch, yaw, 0);
    }
  };

  const syncEyeBones = (syncHumanoidImmediate: boolean): void => {
    // 思考时眼睛不再定在进入思考前鼠标的位置，而是自己往上方两侧「想事情」地瞟
    // 再叠一点小跳视：鼠标不动时眼睛也会在注视点附近轻轻跳一下，不像玻璃珠
    const pitchRad = THREE.MathUtils.clamp((ponderActive ? ponderY : gazeY) + microGaze.y, -1, 1) * MAX_EYE_PITCH_RAD;
    const yawRad = THREE.MathUtils.clamp((ponderActive ? ponderX : gazeX) + microGaze.x, -1, 1) * MAX_EYE_YAW_RAD;
    tmpEuler.set(pitchRad, yawRad, 0, 'YXZ');
    tmpQuat.setFromEuler(tmpEuler);

    if (bones.leftEyeNorm && leftEyeNormRest) {
      bones.leftEyeNorm.quaternion.copy(leftEyeNormRest).multiply(tmpQuat);
    } else if (bones.leftEyeRaw && leftEyeRawRest) {
      bones.leftEyeRaw.quaternion.copy(leftEyeRawRest).multiply(tmpQuat);
    }

    if (bones.rightEyeNorm && rightEyeNormRest) {
      bones.rightEyeNorm.quaternion.copy(rightEyeNormRest).multiply(tmpQuat);
    }

    if (syncHumanoidImmediate) {
      vrm.humanoid.update();
    }

    // Pair unmapped eye.R directly with leftEye raw rotation delta so both eyes track identically.
    if (!bones.rightEyeNorm && bones.rightEyeRaw && rightEyeRawRest) {
      if (bones.leftEyeRaw && leftEyeRawRestInv) {
        tmpDeltaQuat
          .copy(leftEyeRawRestInv)
          .multiply(bones.leftEyeRaw.quaternion);
        bones.rightEyeRaw.quaternion.copy(rightEyeRawRest).multiply(tmpDeltaQuat);
      } else {
        bones.rightEyeRaw.quaternion.copy(rightEyeRawRest).multiply(tmpQuat);
      }
    }
  };

  const updatePonderGaze = (dt: number): void => {
    if (currentAnim !== 'thinking') {
      ponderActive = false;
      ponderTimer = PONDER_FIRST_GLANCE_SEC;
      return;
    }
    ponderTimer -= dt;
    if (ponderTimer > 0) return;
    // 换一个和上次不同的位置，加一点随机偏移；有时顺带眨一下
    let next = Math.floor(Math.random() * PONDER_SPOTS.length);
    if (next === ponderSpot) next = (next + 1) % PONDER_SPOTS.length;
    ponderSpot = next;
    ponderX = PONDER_SPOTS[next][0] + (Math.random() - 0.5) * 0.12;
    ponderY = PONDER_SPOTS[next][1] + (Math.random() - 0.5) * 0.1;
    if (ponderActive && Math.random() < 0.4) expressions.triggerBlink();
    ponderActive = true;
    ponderTimer = PONDER_HOLD_MIN_SEC + Math.random() * PONDER_HOLD_RANGE_SEC;
  };

  const applyExpressions = (safeDt: number): void => {
    expressions.apply(safeDt, currentAnim, currentPose.eye);
  };

  const eyeNodes = [bones.leftEyeNorm, bones.leftEyeRaw, bones.rightEyeNorm, bones.rightEyeRaw].filter(
    (node, i, all): node is THREE.Object3D => !!node && all.indexOf(node) === i
  );
  /** setGazeTarget 至少真正摆过一次眼睛（初始 gaze 为 0，第一次调用即使是 (0,0) 也照常同步） */
  let gazeSynced = false;

  // 初始化即进入待机姿态，避免首帧出现 T-pose
  updateBasePose(1, 0, true);
  applyExpressions(0);
  vrm.update(0);
  applyExtraBoneOffsets();
  syncEyeBones(false);
  root.updateWorldMatrix(true, true);

  return {
    kind: 'humanoid',
    root,
    update(dt: number): void {
      if (disposed || !Number.isFinite(dt) || dt <= 0) {
        return;
      }
      const safeDt = Math.min(dt, MAX_FRAME_DT);
      animTime += safeDt;
      animElapsed += safeDt;
      tailPhase += safeDt * (1.1 + currentPose.tail_speed * 2.5);
      earFlickState = earFlicks.update(safeDt);
      updatePonderGaze(safeDt);
      microGaze = currentAnim === 'sleep' ? ZERO_GAZE : microSaccades.update(safeDt);
      talkNod = THREE.MathUtils.damp(talkNod, expressions.getMouthWeight(), TALK_NOD_RATE, safeDt);
      if (talkNod < 1e-4) talkNod = 0;

      walkPosition = THREE.MathUtils.damp(walkPosition, walkTarget, 24, safeDt);
      const response = currentAnim === 'sit' ? 23 : currentAnim === 'stumble' ? 19 : 13;
      updateBasePose(1 - Math.exp(-response * safeDt), safeDt);
      // Reset un-sprung extra bones to rest before vrm.update() so spring solvers and pose offsets never accumulate.
      for (const bone of extraBones) {
        if (!sprungExtraBones.has(bone)) {
          const rest = extraRestQuats.get(bone);
          const base = extraBaseQuats.get(bone);
          if (rest && base) {
            bone.quaternion.copy(rest);
            base.copy(rest);
          }
        }
      }
      // Set normalized eye target before vrm.update() copies normalized -> raw bones.
      syncEyeBones(false);
      applyExpressions(safeDt);

      vrm.update(safeDt);

      // Only re-snapshot sprung bones overwritten by SpringBoneManager; un-sprung bones keep their rest base.
      for (const bone of extraBones) {
        if (sprungExtraBones.has(bone)) {
          extraBaseQuats.get(bone)!.copy(bone.quaternion);
        }
      }
      applyExtraBoneOffsets();
      // Pair raw eye.R after vrm.update() has synchronized raw eye.L.
      syncEyeBones(false);
      root.updateWorldMatrix(true, true);
    },
    setDesktopMotion(frame): void {
      nativeMotion = true;
      const delta = ((frame.progress - lastTarget + 24_000) % 16_000) - 8_000;
      if (currentAnim === 'walk') {
        walkTarget += Math.max(0, Math.min(delta, 140));
      } else {
        walkPosition = walkTarget = prevWalkPosition = frame.progress;
      }
      lastTarget = frame.progress;
      motion = frame;
    },
    setBaseAnim(anim: BaseAnimType): void {
      if (disposed) {
        return;
      }
      if (currentAnim !== anim) {
        if (anim === 'fall' || anim === 'jump') airborneOffset = vrm.scene.position.y - restScenePos.y;
        animElapsed = 0;
        if (PHYSICS_LOCKED_ANIMS.has(anim)) {
          overrideClipId = null;
          overrideFadeSec = undefined;
        }
      }
      currentAnim = anim;
    },
    setPose(pose: ResolvedPose): void {
      if (disposed) {
        return;
      }
      currentPose = { ...pose };
      // 猫耳等弹簧骨在 vrm.update 里以“当下的头和耳朵”为输入，所以头部偏移和耳朵预设要和 applyPose 一样
      // 先摆进原始骨骼；表情和整棵树的矩阵同步不用做：紧接着的 update(dt) 会重新算一遍
      applyHumanoidPoseOffsets();
      syncEyeBones(true);
      applyExtraBoneOffsets();
    },
    applyPose(pose: ResolvedPose): void {
      if (disposed) {
        return;
      }
      currentPose = { ...pose };
      applyHumanoidPoseOffsets();
      syncEyeBones(true);
      applyExpressions(0);
      vrm.expressionManager?.update();
      applyExtraBoneOffsets();
      root.updateWorldMatrix(true, true);
    },
    setGazeTarget(ndcX: number, ndcY: number): void {
      if (disposed) {
        return;
      }
      const nextX = Number.isFinite(ndcX) ? THREE.MathUtils.clamp(ndcX, -1, 1) : 0;
      const nextY = Number.isFinite(ndcY) ? THREE.MathUtils.clamp(ndcY, -1, 1) : 0;
      // 鼠标一动就会调（约 30Hz）；鼠标在远处时目标被夹在边上，常常一模一样，没变就不用再摆
      if (nextX === gazeX && nextY === gazeY && gazeSynced) return;
      // 视线一下子跳开很远（鼠标猛地甩到另一边）：顺带眨一下眼，真人大角度扫视时常这样，也遮住眼珠瞬移
      if (gazeSynced && Math.hypot(nextX - gazeX, nextY - gazeY) >= GAZE_JUMP_BLINK_NDC &&
        animTime - lastGazeBlinkAt >= GAZE_BLINK_COOLDOWN_SEC) {
        lastGazeBlinkAt = animTime;
        expressions.triggerBlink();
      }
      gazeX = nextX;
      gazeY = nextY;
      gazeSynced = true;
      syncEyeBones(true);
      // 只有眼睛变了：刷新眼睛这几支的世界矩阵就够了，不用整棵树（下一帧 update 本来就会整体同步）
      for (const eye of eyeNodes) eye.updateWorldMatrix(false, true);
    },
    setSpeechActive(speaking: boolean): void {
      if (disposed) {
        return;
      }
      expressions.setSpeechActive(speaking);
    },
    setExternalSpeechWeight(weight?: number): void {
      if (disposed) {
        return;
      }
      expressions.setExternalMouthWeight(weight);
    },
    playClip(clipId: string, options?: { loop?: boolean; fadeSec?: number }): boolean {
      if (disposed) {
        return false;
      }
      const def = getVrmaClip(clipId);
      if (!def && !clipCache.has(clipId)) {
        return false;
      }
      if (PHYSICS_LOCKED_ANIMS.has(currentAnim)) {
        return false;
      }
      overrideClipId = clipId;
      overrideLoop = options?.loop ?? def?.loop ?? true;
      overrideFadeSec = options?.fadeSec;
      ensureClipLoaded(clipId);
      if (clipCache.has(clipId)) {
        switchMixerAction(
          clipId,
          overrideLoop,
          overrideFadeSec ?? def?.fadeInSec ?? DEFAULT_CROSSFADE_SEC
        );
      }
      return true;
    },
    stopClip(fadeSec?: number): void {
      if (disposed || !overrideClipId) {
        return;
      }
      overrideClipId = null;
      overrideFadeSec = undefined;
      const fallbackId = BASE_ANIM_TO_VRMA[currentAnim];
      if (fallbackId && clipCache.has(fallbackId)) {
        const def = getVrmaClip(fallbackId);
        switchMixerAction(
          fallbackId,
          def?.loop ?? true,
          fadeSec ?? def?.fadeInSec ?? DEFAULT_CROSSFADE_SEC
        );
      }
    },
    invalidateClips(clipIds?: readonly string[]): void {
      if (disposed) {
        return;
      }
      const targets = clipIds
        ? new Set(clipIds)
        : new Set<string>([
            ...Array.from(clipCache.keys()).filter((id) => !BUILTIN_VRMA_IDS.has(id)),
            ...Array.from(failedClips).filter((id) => !BUILTIN_VRMA_IDS.has(id)),
            ...Array.from(loadingClips).filter((id) => !BUILTIN_VRMA_IDS.has(id)),
          ]);
      for (const id of targets) {
        if (BUILTIN_VRMA_IDS.has(id)) {
          continue;
        }
        loadingClips.delete(id);
        failedClips.delete(id);
        if (overrideClipId === id && !getVrmaClip(id)) {
          overrideClipId = null;
          overrideFadeSec = undefined;
        }
        if (activeClipId === id && activeAction) {
          activeAction.stop();
          activeAction = null;
          activeClipId = null;
        }
        const cached = clipCache.get(id);
        if (cached) {
          mixer.uncacheClip(cached);
          clipCache.delete(id);
        }
      }
    },
    getActiveClip(): string | null {
      return vrmaWeight > 0.1 ? activeClipId : null;
    },
    getWorldBounds(): THREE.Box3 {
      root.updateWorldMatrix(true, true);
      const bounds = new THREE.Box3().setFromObject(vrm.scene);
      chairAndMask.expandBounds(bounds);
      return bounds;
    },
    dispose(): void {
      if (disposed) {
        return;
      }
      disposed = true;
      mixer.removeEventListener('finished', onMixerFinished);
      mixer.stopAllAction();
      mixer.uncacheRoot(vrm.scene);
      clipCache.clear();
      loadingClips.clear();
      failedClips.clear();
      vrmaQuats.clear();
      idleRestQuats.clear();
      proceduralQuats.clear();
      finalBaseQuats.clear();
      smoothedOutputQuats.clear();
      expressions.reset();
      if (vrm.lookAt) {
        vrm.lookAt.target = null;
      }
      // Detach vrm.scene before disposing extras on root so VRM meshes are never double-disposed.
      root.remove(vrm.scene);
      VRMUtils.deepDispose(vrm.scene);
      disposeObject3DTree(root);
      humanoidRestQuats.clear();
      extraRestQuats.clear();
      extraBaseQuats.clear();
      sprungExtraBones.clear();
    },
  };
}

/**
 * Loads a VRM 0.x / 1.0 ArrayBuffer into a normalized, MToon-preserving PetRigAdapter
 * with layered VRMA motion capture mixing, safe `Blink`/`Aa` expression driving,
 * paired `eye.L`/`eye.R` gaze tracking, procedural humanoid overlays, and SpringBone updates.
 * Rejects cleanly on invalid or empty VRM buffers so appearance switching can recover.
 */
export async function loadVrmRig(
  buffer: ArrayBuffer,
  variant: HumanoidVariant,
  options?: LoadVrmRigOptions
): Promise<PetRigAdapter> {
  const targetHeight =
    options?.targetHeight !== undefined &&
    Number.isFinite(options.targetHeight) &&
    options.targetHeight > 0
      ? options.targetHeight
      : DEFAULT_VRM_TARGET_HEIGHT;

  const vrm = await parseVrmBuffer(buffer);
  applyAnimeLook(vrm.scene, animeLookFor(variant));
  const chair = await parseChairGroup(options?.chairBuffer);

  const preloadedVrmas = new Map<string, VRMAnimation>();
  if (options?.vrmaBuffers) {
    await Promise.all(
      Object.entries(options.vrmaBuffers).map(async ([clipId, vrmaBuf]) => {
        try {
          const anim = await parseVrmaBuffer(vrmaBuf);
          preloadedVrmas.set(clipId, anim);
        } catch {
          // 忽略损坏的预加载片段，交由程序化回退兜底
        }
      })
    );
  }

  return createVrmRigAdapter(vrm, variant, targetHeight, chair, {
    preloadedVrmas,
    loadVrma: options?.loadVrma,
  });
}
