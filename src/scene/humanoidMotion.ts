import { balance as balanceCurve, compression } from './landingCurves';
import type { ArmGesture, BaseAnimType, ResolvedPose, RigMotion } from '../types/protocol';

type Side = 'left' | 'right';
type Limb = 'Shoulder' | 'UpperArm' | 'LowerArm' | 'Hand' | 'UpperLeg' | 'LowerLeg' | 'Foot';
type MotionBone = 'hips' | 'spine' | 'chest' | 'neck' | 'head' | `${Side}${Limb}`;
type Rotate = (bone: MotionBone, pitch: number, yaw: number, roll: number) => void;
const SIDES = ['left', 'right'] as const;
const RADIANS_PER_DEGREE = Math.PI / 180;
/** 起跳前下蹲蓄力的时长，和桌面物理（desktop_world.rs 的 JUMP_WINDUP_SEC）一致 */
export const JUMP_WINDUP_SEC = 0.16;
/** 落地踉跄时，手从空中放下来的时长 */
export const LAND_ARM_CARRY_SEC = 0.42;
/** 伸懒腰：抬手 0.8 秒、举过头顶伸展、2.3 秒后放下 */
const STRETCH_RAISE_SEC = 0.8;
const STRETCH_LOWER_AT = 2.3;

const unit = (n: number) => Math.max(0, Math.min(n, 1));
export const easeMotion = (n: number) => {
  const x = unit(n);
  return x * x * (3 - 2 * x);
};
const mix = (from: number, to: number, weight: number) => from + (to - from) * weight;
function sampleCurve(curve: readonly number[], time: number): number {
  const position = unit(time) * (curve.length - 1);
  const left = Math.floor(position);
  return mix(curve[left], curve[Math.min(left + 1, curve.length - 1)], position - left);
}

/**
 * 桌面上每走多少像素（角色大小 100% 时的逻辑像素）放完一遍 walk.vrma（左右各一步）。
 * 主窗口 360×440、相机在 3.0 处、视角 36°：模型 1 单位 ≈ 225.7 像素。
 * 地面相对身体的速度 = 走路速度 / 225.7 / sin(80°)（走路时侧身约 80°）。实测取 80 时着地那只脚往后挪的中位速度
 * 是地面的 1.36 倍，脚底在打滑（像原地踩着跑步机）；取 110 时着地那段刚好跟地面一起走。
 * 第 3 轮：程序化备用走路（walk.vrma 没加载出来时）以前单独写死 80，脚底照样打滑，现在共用这一个数。
 */
export const WALK_CYCLE_PX = 110;

/** Sample local rotations relative to the normalized T-pose. Return the hip height
 * adjustment as a fraction of standing height so both appearances use the same clips. */
export function sampleHumanoidMotion(
  anim: BaseAnimType, time: number, pose: ResolvedPose, rotate: Rotate, elapsed = time, progress?: number, motion?: RigMotion, seatBlend = anim === 'sit' ? 1 : 0
): number {
  const breath = Math.sin(time * 1.9);
  const shift = Math.sin(time * 0.92);
  // Native travel distance drives the gait through acceleration and braking.
  const phase = anim === 'walk' && progress !== undefined ? progress * 2 * Math.PI / WALK_CYCLE_PX : time * 4.8;
  const stride = Math.sin(phase);
  const walking = anim === 'walk';
  const sitting = seatBlend > 0;
  const chair = motion?.seatSupport === 'floor';
  const asleep = anim === 'sleep';
  const stretching = anim === 'stretch';
  const thinking = anim === 'thinking';
  const jumping = anim === 'jump';
  const climbing = anim === 'climb';
  const falling = anim === 'fall';
  const dragged = anim === 'drag';
  const landing = anim === 'stumble';
  const severity = landing ? (motion?.impact || 0.62) : 0;
  const recovery = unit(elapsed / (0.35 + 0.68 * severity));
  const contact = landing ? sampleCurve(compression, recovery) * (0.38 + 0.62 * severity) : 0;
  const balance = landing ? sampleCurve(balanceCurve, recovery) * severity : 0;
  const sideLoad = (motion?.facing ?? 1) * balance;
  const descent = unit(motion?.airSpeed ?? elapsed * 2.0);
  // 起跳：先原地下蹲蓄力，再弹起来；之后的动作都从离地那一刻算
  const airborne = jumping ? Math.max(0, elapsed - JUMP_WINDUP_SEC) : elapsed;
  const crouch = jumping
    ? easeMotion(elapsed / (JUMP_WINDUP_SEC * 0.75)) * (1 - easeMotion((elapsed - JUMP_WINDUP_SEC) / 0.09))
    : 0;
  const wind = easeMotion(airborne / 0.19);
  // 只有跳跃的下降段才收手准备落地；长距离下落一直保持挣扎，不定格
  const brace = jumping && airborne > 0 ? easeMotion((descent - 0.18) / 0.57) : 0;
  const tuck = jumping ? Math.sin(Math.PI * unit(airborne / 0.71)) * (1 - 0.58 * brace) : 0;
  const stretchHold = stretching
    ? easeMotion(elapsed / STRETCH_RAISE_SEC) * (1 - easeMotion((elapsed - STRETCH_LOWER_AT) / 0.8))
    : 0;
  const dozing = asleep && seatBlend > 0;
  const sitLean = Math.sin(Math.PI * seatBlend);
  const climbTime = climbing && progress !== undefined ? progress * 0.018 : time;
  const reachPhase = Math.sin(climbTime * 7.8);
  const extension = 0.5 - 0.5 * Math.cos(time * 1.7);
  const dragSway = dragged ? Math.sin(time * 3.1) : 0;

  rotate('hips', -0.14 * contact - 0.10 * sitLean - 0.16 * crouch + (dragged ? 0.04 : 0),
    walking ? 0.10 * stride : dragged ? 0.03 * dragSway : thinking ? -0.05 : 0.025 * shift + 0.09 * sideLoad,
    walking ? 0.065 * Math.cos(phase) : dragged ? 0.045 * dragSway : thinking ? 0.02 : 0.023 * shift + 0.16 * sideLoad);
  rotate('spine',
    (asleep ? (dozing ? -0.06 + 0.02 * Math.sin(time * 1.1) : -0.15) : dragged ? 0.04 : thinking ? -0.04 + 0.015 * breath
      : climbing ? -0.12 : 0.02 + 0.13 * stretchHold + 0.018 * breath)
    - 0.32 * contact - 0.16 * balance - 0.10 * tuck - 0.22 * brace - 0.27 * sitLean - 0.30 * crouch,
    -0.09 * sideLoad,
    (dragged ? -0.035 * dragSway : thinking ? -0.03 : -0.014 * shift) - 0.12 * sideLoad
      + 0.11 * stretchHold * Math.sin(Math.max(0, elapsed - STRETCH_RAISE_SEC) * 2.6));
  rotate('chest', asleep ? -0.14 : dragged ? 0.035 + 0.015 * breath : thinking ? -0.03 + 0.02 * breath
      : 0.027 * breath - 0.17 * contact + 0.03 * wind * Number(falling) + 0.08 * stretchHold - 0.12 * crouch,
    walking ? -0.16 * stride : thinking ? 0.04 * shift : 0.017 * shift - 0.07 * sideLoad, 0);
  rotate('neck', asleep ? (dozing ? -0.05 : -0.20) : dragged ? 0.05 : thinking ? -0.06 + 0.015 * breath : -0.014 * breath + 0.10 * contact + 0.10 * sitLean, 0, 0);
  rotate('head', asleep ? (dozing ? -0.10 + 0.04 * Math.sin(time * 1.1) : -0.24) : dragged ? 0.08 : thinking ? -0.08 + 0.04 * Math.sin(time * 1.4)
      : 0.20 * stretchHold - 0.21 * brace + 0.13 * contact + 0.10 * crouch + (falling ? 0.12 * wind : 0),
    asleep ? 0.09 : thinking ? -0.08 + 0.06 * shift : 0, asleep ? (dozing ? 0.26 : 0.12) : dragged ? 0.07 + 0.03 * dragSway : thinking ? 0.11 : -0.09 * sideLoad);

  for (const side of SIDES) {
    const mirror = side === 'left' ? 1 : -1;
    const step = stride * mirror;
    const swing = Math.max(0, Math.cos(phase) * mirror);
    let thigh = 0.015 + 0.018 * shift * mirror;
    let knee = -0.035;
    let ankle = 0;
    if (walking) {
      thigh = 0.05 + 0.45 * step;
      knee = -0.06 - 0.72 * swing;
      ankle = 0.15 * step + 0.25 * swing;
    } else if (asleep) {
      thigh = 0.68;
      knee = -0.97;
    } else if (jumping) {
      thigh = 0.13 + tuck * (0.49 + 0.17 * mirror) + 0.62 * crouch;
      knee = -0.15 - tuck * (0.66 - 0.16 * mirror) - 1.05 * crouch;
      ankle = 0.20 * tuck + 0.45 * crouch;
    } else if (climbing) {
      const reach = (reachPhase * mirror + 1) * 0.5;
      thigh = 0.35 + 0.49 * reach;
      knee = -0.46 - 0.66 * reach;
      ankle = 0.28 * reach;
    } else if (dragged) {
      const legWave = Math.sin(time * 3.1 + mirror * 0.55);
      thigh = 0.14 + 0.08 * legWave;
      knee = -0.34 - 0.06 * Math.cos(time * 3.1 + mirror * 0.55);
      ankle = -0.18 + 0.05 * legWave;
    } else if (falling) {
      // 下落时两腿交替蹬空（像踩单车），不会定格成一个姿势
      const kick = Math.sin(elapsed * 8.4 + (mirror > 0 ? 0 : Math.PI)) * wind;
      thigh = 0.10 + 0.30 * wind + 0.30 * kick;
      knee = -0.12 - 0.52 * wind - 0.38 * Math.max(0, -kick);
      ankle = -0.06 * wind + 0.18 * kick;
    } else if (landing) {
      const catchStep = Math.sin(recovery * Math.PI * 2) * mirror;
      thigh = 0.045 + (0.72 + 0.31 * catchStep) * contact + 0.15 * balance * mirror;
      knee = -0.075 - (1.08 - 0.24 * catchStep) * contact;
      ankle = 0.17 * contact - 0.11 * catchStep * balance;
    }
    if (sitting) {
      const swingPhase = time * 2.4 + (side === 'left' ? 0 : Math.PI * 0.78);
      const swingAmount = dozing ? 0.01 : chair ? 0.035 : 0.17;
      thigh = mix(thigh, 1.48 + 0.035 * Math.sin(swingPhase - 0.45), seatBlend);
      knee = mix(knee, -1.53 + swingAmount * Math.sin(swingPhase), seatBlend);
      ankle = mix(ankle, swingAmount * 0.30 * Math.sin(swingPhase + 0.35), seatBlend);
    }
    rotate(`${side}UpperLeg`, thigh, 0, -0.04 * mirror * seatBlend);
    rotate(`${side}LowerLeg`, knee, 0, 0);
    rotate(`${side}Foot`, ankle, 0, 0);

    const gesture = side === 'left' ? pose.left_arm : pose.right_arm;
    sampleArm(side, mirror, gesture, anim, climbing ? climbTime : time, step, breath, extension, contact, pose, rotate, seatBlend, wind, brace, balance,
      { crouch, stretchHold, elapsed });
  }

  if (sitting) return -0.21 * seatBlend;
  if (dragged) return 0.04;
  if (asleep) return -0.065;
  if (walking) return -0.012 + 0.008 * Math.cos(phase * 2);
  if (landing) return -0.28 * contact;
  if (jumping) return -0.15 * crouch;
  return 0;
}

function sampleArm(
  side: Side, mirror: number, gesture: ArmGesture, anim: BaseAnimType,
  time: number, step: number, breath: number, extension: number, contact: number,
  pose: ResolvedPose, rotate: Rotate, seatBlend: number, wind: number, brace: number, balance: number,
  extra: { crouch: number; stretchHold: number; elapsed: number } = { crouch: 0, stretchHold: 0, elapsed: 0 }
): void {
  let shoulderLift = 0.015 * breath;
  let shoulderYaw = 0;
  let upperPitch = 0.035;
  let upperYaw = -0.06;
  let upperRoll = 1.22 + 0.025 * breath;
  let elbowFlex = -0.23;
  let elbowRoll = 0;
  let wristRoll = 0.035;
  let wristYaw = 0;

  if (gesture === 'wave') {
    const beat = Math.sin(time * 7.6);
    shoulderLift = -0.13;
    upperYaw = -0.19;
    upperRoll = -0.54;
    elbowFlex = -0.27;
    elbowRoll = -0.93 + 0.17 * beat;
    wristRoll = 0.32 * Math.sin(time * 7.6 + 0.35);
    wristYaw = -0.26;
  } else if (gesture === 'reach') {
    shoulderYaw = -0.13;
    upperYaw = -1.19;
    upperRoll = 0.27;
    elbowFlex = -0.17;
    wristRoll = -0.14;
  } else if (gesture === 'hand_on_hip') {
    upperRoll = 0.79;
    upperYaw = -0.25;
    elbowFlex = -0.46;
    elbowRoll = 1.29;
    wristRoll = -0.39;
  } else if (gesture === 'salute') {
    shoulderLift = -0.10;
    upperPitch = -0.12;
    upperYaw = -0.34;
    upperRoll = 0.19;
    elbowFlex = -0.69;
    elbowRoll = -1.68;
    wristRoll = 0.10;
  } else if (anim === 'climb') {
    // 侧身对着窗边往上爬：双手从身前往上交替够（一只伸直抓高处、另一只弯肘往下拉），
    // 手臂走身前这条路，不再从两侧举起来摆成“投降”或经过 T 字
    const reach = (Math.sin(time * 7.8) * mirror + 1) * 0.5;
    shoulderLift = -0.16 * reach;
    upperRoll = 1.38;
    upperYaw = -0.10;
    upperPitch = 1.75 + 0.85 * reach;
    elbowFlex = -0.18 - 0.95 * (1 - reach);
    elbowRoll = 0;
    wristRoll = -0.20;
  } else if (anim === 'drag') {
    // 被拎住后颈：手臂完全放松、自然下垂，像钟摆一样慢半拍跟着身体晃，手腕软软地耷拉
    const sway = Math.sin(time * 3.1 - 0.7 + 0.25 * mirror);
    const lag = Math.sin(time * 3.1 - 1.3 + 0.25 * mirror);
    shoulderLift = -0.10;
    // 第 3 轮：手离裙摆边留一点空。以前上臂贴着身子垂（1.12），手指正好搭在金色裙摆边上，
    // 正面看像手插进裙子里；现在上臂往外张一点、往前一点，手在裙摆外侧斜前方晃
    upperPitch = 0.34 + 0.10 * sway;
    upperYaw = -0.08;
    upperRoll = 0.98 + 0.07 * sway * mirror;
    elbowFlex = -0.62 - 0.14 * lag;
    elbowRoll = 0.10;
    wristRoll = 0.30 + 0.10 * lag;
    wristYaw = 0.12;
  } else if (anim === 'jump') {
    // 下蹲时双臂往后摆蓄力；起跳时从身前往上甩到头顶斜上方（开心的 V 字），
    // 快落地时收回到身前下方准备缓冲。全程走身前，不经过水平的 T 字
    const up = wind * (1 - brace);
    shoulderLift = -0.14 * up;
    upperRoll = mix(1.30, 0.86, up);
    upperPitch = -0.55 * extra.crouch + 2.95 * up + 0.55 * brace;
    upperYaw = -0.10 * brace;
    elbowFlex = -0.22 - 0.10 * up - 0.35 * brace;
    elbowRoll = 0;
    wristRoll = -0.10 * up + 0.12 * brace;
  } else if (anim === 'fall') {
    // 腾空下落：双手举过头顶、弯着手肘慌张地上下扑腾（两只手错开节拍），整段都在动，
    // 不会定格；从身前抬起，不经过水平的 T 字
    const flail = Math.sin(extra.elapsed * 10.5 + (mirror > 0 ? 0 : 2.3));
    shoulderLift = -0.16 * wind;
    upperRoll = mix(1.22, 0.85 + 0.15 * flail, wind);
    upperPitch = (2.85 + 0.30 * flail) * wind;
    upperYaw = 0.10 * wind;
    elbowFlex = -0.25 - (0.55 + 0.30 * flail) * wind;
    elbowRoll = 0;
    wristRoll = 0.25 * flail * wind;
  } else if (anim === 'stumble') {
    // 刚落地那一下手还举在空中，约 0.4 秒里从头顶往身前放下来稳住身子，
    // 不再一帧之内从空中的姿势切到踉跄（以前像换了一个片段）
    const carry = 1 - easeMotion(extra.elapsed / LAND_ARM_CARRY_SEC);
    upperPitch += 2.4 * carry;
    elbowFlex -= 0.3 * carry * (1 - carry);
    upperPitch -= 0.44 * contact - 0.18 * balance * mirror;
    upperYaw -= 0.53 * contact;
    upperRoll -= 0.79 * contact + 0.39 * balance * mirror;
    elbowFlex -= 0.34 * contact;
    wristRoll += 0.12 * balance;
  } else if (anim === 'stretch') {
    // 伸懒腰：双手从身前举过头顶、两手靠拢往上伸直，身体后仰左右轻晃，然后从身前放下。
    // 以前直接从两侧平举，正面看就是一个 T 字
    const hold = extra.stretchHold;
    const reachUp = 0.06 * Math.sin(Math.max(0, extra.elapsed - STRETCH_RAISE_SEC) * 2.6) * mirror;
    shoulderLift = -0.18 * hold;
    // 先往前抬、再翻到头顶两侧张开成 45° 的 V：Q 版手臂短，直着举过头顶会正好挡住脸
    upperRoll = mix(1.22, 0.80, hold);
    upperPitch = Math.PI * hold + reachUp * hold;
    upperYaw = -0.05 * hold;
    elbowFlex = mix(-0.23, -0.10, hold);
    elbowRoll = 0;
    wristRoll = mix(0.035, -0.35, hold);
    void extension;
  } else if (anim === 'walk') {
    shoulderYaw = 0.05 * step;
    upperPitch = -0.45 * step;
    elbowFlex = -0.39 + 0.16 * step;
    wristRoll = 0.055 * step;
  } else if (anim === 'sleep') {
    upperPitch = 0.56;
    upperYaw = -0.23;
    upperRoll = 1.14;
    elbowFlex = -0.85;
    wristRoll = -0.08;
  } else if (anim === 'thinking') {
    if (side === 'right') {
      // 右手屈肘把手背送到下巴底下托着，手肘在胸前；以前手停在肩膀旁边，看着像在打招呼
      shoulderLift = -0.04;
      upperPitch = 1.0 + 0.03 * breath;
      upperYaw = -0.30;
      upperRoll = 1.30;
      elbowFlex = -2.30;
      elbowRoll = 0.20;
      wristRoll = 0.30;
      wristYaw = 0.20;
    } else {
      // 左手横在肚子前，托住右手肘
      upperPitch = 0.22;
      upperYaw = -0.40;
      upperRoll = 1.32;
      elbowFlex = -1.45;
      elbowRoll = 0.10;
      wristRoll = -0.10;
    }
  }
  if (gesture === 'relaxed' && seatBlend > 0) {
    // 坐着时手自然搭在腿上：上臂基本下垂、小臂弯向前；原来手臂往前伸、手悬在膝盖上方，像僵尸
    upperPitch = mix(upperPitch, 0.15 + 0.06 * breath, seatBlend);
    upperYaw = mix(upperYaw, -0.22, seatBlend);
    upperRoll = mix(upperRoll, 1.06, seatBlend);
    elbowFlex = mix(elbowFlex, -1.15, seatBlend);
    wristRoll = mix(wristRoll, -0.10, seatBlend);
  }
  // These are local offsets from the picked pose. The rig slerps to the final
  // joint rotation, including when a later step returns to neutral.
  const shoulder = pose[`${side}_shoulder`];
  const elbow = pose[`${side}_elbow`];
  const wrist = pose[`${side}_wrist`];
  rotate(`${side}Shoulder`, 0, shoulderYaw * mirror, shoulderLift * mirror);
  rotate(`${side}UpperArm`,
    upperPitch + (shoulder?.pitch ?? 0) * RADIANS_PER_DEGREE,
    upperYaw * mirror + (shoulder?.yaw ?? 0) * RADIANS_PER_DEGREE,
    upperRoll * mirror + (shoulder?.roll ?? 0) * RADIANS_PER_DEGREE);
  rotate(`${side}LowerArm`,
    (elbow?.pitch ?? 0) * RADIANS_PER_DEGREE,
    elbowFlex * mirror + (elbow?.yaw ?? 0) * RADIANS_PER_DEGREE,
    elbowRoll * mirror + (elbow?.roll ?? 0) * RADIANS_PER_DEGREE);
  rotate(`${side}Hand`,
    (wrist?.pitch ?? 0) * RADIANS_PER_DEGREE,
    wristYaw * mirror + (wrist?.yaw ?? 0) * RADIANS_PER_DEGREE,
    wristRoll * mirror + (wrist?.roll ?? 0) * RADIANS_PER_DEGREE);
}
