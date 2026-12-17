import { balance as balanceCurve, compression } from './landingCurves';
import type { ArmGesture, BaseAnimType, ResolvedPose, RigMotion } from '../types/protocol';

type Side = 'left' | 'right';
type Limb = 'Shoulder' | 'UpperArm' | 'LowerArm' | 'Hand' | 'UpperLeg' | 'LowerLeg' | 'Foot';
type MotionBone = 'hips' | 'spine' | 'chest' | 'neck' | 'head' | `${Side}${Limb}`;
type Rotate = (bone: MotionBone, pitch: number, yaw: number, roll: number) => void;
const SIDES = ['left', 'right'] as const;
const RADIANS_PER_DEGREE = Math.PI / 180;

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

/** Sample local rotations relative to the normalized T-pose. Return the hip height
 * adjustment as a fraction of standing height so both appearances use the same clips. */
export function sampleHumanoidMotion(
  anim: BaseAnimType, time: number, pose: ResolvedPose, rotate: Rotate, elapsed = time, progress?: number, motion?: RigMotion, seatBlend = anim === 'sit' ? 1 : 0
): number {
  const breath = Math.sin(time * 1.9);
  const shift = Math.sin(time * 0.92);
  // Native travel distance drives the gait through acceleration and braking.
  const phase = anim === 'walk' && progress !== undefined ? progress * 2 * Math.PI / 80 : time * 4.8;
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
  const wind = easeMotion(elapsed / 0.19);
  const brace = falling || jumping ? easeMotion((descent - 0.18) / 0.57) : 0;
  const tuck = jumping ? Math.sin(Math.PI * unit(elapsed / 0.71)) * (1 - 0.58 * brace) : 0;
  const sitLean = Math.sin(Math.PI * seatBlend);
  const climbTime = climbing && progress !== undefined ? progress * 0.018 : time;
  const reachPhase = Math.sin(climbTime * 7.8);
  const extension = 0.5 - 0.5 * Math.cos(time * 1.7);
  const dragSway = dragged ? Math.sin(time * 3.1) : 0;

  rotate('hips', -0.14 * contact - 0.10 * sitLean + (dragged ? 0.04 : 0),
    walking ? 0.10 * stride : dragged ? 0.03 * dragSway : thinking ? -0.05 : 0.025 * shift + 0.09 * sideLoad,
    walking ? 0.065 * Math.cos(phase) : dragged ? 0.045 * dragSway : thinking ? 0.02 : 0.023 * shift + 0.16 * sideLoad);
  rotate('spine',
    (asleep ? -0.15 : dragged ? 0.04 : thinking ? -0.04 + 0.015 * breath : (stretching ? 0.13 : 0.02) + 0.018 * breath)
    - 0.32 * contact - 0.16 * balance - 0.10 * tuck - 0.22 * brace - 0.27 * sitLean,
    -0.09 * sideLoad, (dragged ? -0.035 * dragSway : thinking ? -0.03 : -0.014 * shift) - 0.12 * sideLoad);
  rotate('chest', asleep ? -0.14 : dragged ? 0.035 + 0.015 * breath : thinking ? -0.03 + 0.02 * breath : 0.027 * breath - 0.17 * contact + 0.03 * wind * Number(falling),
    walking ? -0.16 * stride : thinking ? 0.04 * shift : 0.017 * shift - 0.07 * sideLoad, stretching ? 0.07 * shift : 0);
  rotate('neck', asleep ? -0.20 : dragged ? 0.05 : thinking ? -0.06 + 0.015 * breath : -0.014 * breath + 0.10 * contact + 0.10 * sitLean, 0, 0);
  rotate('head', asleep ? -0.24 : dragged ? 0.08 : thinking ? -0.08 + 0.04 * Math.sin(time * 1.4) : stretching ? 0.12 : -0.21 * brace + 0.13 * contact,
    asleep ? 0.09 : thinking ? -0.08 + 0.06 * shift : 0, asleep ? 0.12 : dragged ? 0.07 + 0.03 * dragSway : thinking ? 0.11 : -0.09 * sideLoad);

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
      thigh = 0.13 + tuck * (0.49 + 0.17 * mirror);
      knee = -0.15 - tuck * (0.66 - 0.16 * mirror);
      ankle = 0.20 * tuck;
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
      const offset = Math.sin(elapsed * 6.2 + mirror * 0.65) * wind;
      thigh = 0.02 + 0.24 * wind + 0.18 * brace + 0.16 * offset * (1 - brace);
      knee = -0.04 - 0.36 * wind - 0.32 * brace - 0.13 * offset;
      ankle = -0.10 * wind + 0.20 * brace;
    } else if (landing) {
      const catchStep = Math.sin(recovery * Math.PI * 2) * mirror;
      thigh = 0.045 + (0.72 + 0.31 * catchStep) * contact + 0.15 * balance * mirror;
      knee = -0.075 - (1.08 - 0.24 * catchStep) * contact;
      ankle = 0.17 * contact - 0.11 * catchStep * balance;
    }
    if (sitting) {
      const swingPhase = time * 2.4 + (side === 'left' ? 0 : Math.PI * 0.78);
      const swingAmount = chair ? 0.035 : 0.17;
      thigh = mix(thigh, 1.48 + 0.035 * Math.sin(swingPhase - 0.45), seatBlend);
      knee = mix(knee, -1.53 + swingAmount * Math.sin(swingPhase), seatBlend);
      ankle = mix(ankle, swingAmount * 0.30 * Math.sin(swingPhase + 0.35), seatBlend);
    }
    rotate(`${side}UpperLeg`, thigh, 0, -0.04 * mirror * seatBlend);
    rotate(`${side}LowerLeg`, knee, 0, 0);
    rotate(`${side}Foot`, ankle, 0, 0);

    const gesture = side === 'left' ? pose.left_arm : pose.right_arm;
    sampleArm(side, mirror, gesture, anim, climbing ? climbTime : time, step, breath, extension, contact, pose, rotate, seatBlend, wind, brace, balance);
  }

  if (sitting) return -0.21 * seatBlend;
  if (dragged) return 0.04;
  if (asleep) return -0.065;
  if (walking) return -0.012 + 0.008 * Math.cos(phase * 2);
  if (landing) return -0.28 * contact;
  return 0;
}

function sampleArm(
  side: Side, mirror: number, gesture: ArmGesture, anim: BaseAnimType,
  time: number, step: number, breath: number, extension: number, contact: number,
  pose: ResolvedPose, rotate: Rotate, seatBlend: number, wind: number, brace: number, balance: number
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
    const reach = (Math.sin(time * 7.8) * mirror + 1) * 0.5;
    shoulderLift = -0.12 * reach;
    upperRoll = -0.7 - 0.51 * reach;
    upperYaw = -0.48;
    // 手臂往前上方抬高，双手交替够到头顶上方；不抬的话双手正好停在脸前，正面看像捂脸
    upperPitch = 0.95;
    elbowFlex = -0.39 - 0.58 * (1 - reach);
    elbowRoll = -0.29;
    wristRoll = -0.28;
  } else if (anim === 'drag') {
    // 被拎住后颈：手臂完全放松、自然下垂，像钟摆一样慢半拍跟着身体晃，手腕软软地耷拉
    const sway = Math.sin(time * 3.1 - 0.7 + 0.25 * mirror);
    const lag = Math.sin(time * 3.1 - 1.3 + 0.25 * mirror);
    shoulderLift = -0.10;
    upperPitch = 0.26 + 0.10 * sway;
    upperYaw = -0.08;
    upperRoll = 1.12 + 0.07 * sway * mirror;
    elbowFlex = -0.62 - 0.14 * lag;
    elbowRoll = 0.10;
    wristRoll = 0.30 + 0.10 * lag;
    wristYaw = 0.12;
  } else if (anim === 'jump') {
    // 起跳时双臂向两侧上方甩开（开心的 V 字），快落地时收回前方准备缓冲
    const up = wind * (1 - brace);
    shoulderLift = -0.14 * up;
    upperPitch = 0.16 * up + 0.32 * brace;
    upperYaw = 0.06 * up - 0.32 * brace;
    upperRoll = mix(mix(1.20, -0.30, wind), 0.70, brace);
    elbowFlex = -0.22 - 0.15 * up - 0.35 * brace;
    elbowRoll = -0.40 * up;
    wristRoll = -0.10 * up + 0.12 * brace;
  } else if (anim === 'fall') {
    // 腾空下落：双臂向两侧上方张开、弯着手肘慌张乱挥（略向后，避开脸和头发）；
    // 快落地时伸向前下方准备撑住
    const flail = Math.sin(time * 9.5 + (mirror > 0 ? 0 : 2.1));
    const air = wind * (1 - brace);
    shoulderLift = -0.16 * wind;
    upperPitch = 0.06 * air + 0.36 * brace;
    upperYaw = 0.16 * air - 0.38 * brace;
    upperRoll = mix(mix(1.20, -0.08 + 0.22 * flail, wind), 0.62, brace);
    elbowFlex = -0.30 - 0.20 * air - 0.20 * brace;
    elbowRoll = (-0.55 + 0.25 * flail) * air;
    wristRoll = 0.22 * flail * air + 0.10 * brace;
  } else if (anim === 'stumble') {
    upperPitch -= 0.44 * contact - 0.18 * balance * mirror;
    upperYaw -= 0.53 * contact;
    upperRoll -= 0.79 * contact + 0.39 * balance * mirror;
    elbowFlex -= 0.34 * contact;
    wristRoll += 0.12 * balance;
  } else if (anim === 'stretch') {
    shoulderLift = -0.14;
    upperRoll = -0.80 - 0.44 * extension;
    upperYaw = -0.13;
    elbowFlex = -0.17;
    elbowRoll = -0.29 + 0.10 * extension;
    wristRoll = -0.20;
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
      // 右手屈肘抬至下巴旁轻托思索
      shoulderLift = -0.08;
      upperPitch = 0.42 + 0.03 * breath;
      upperYaw = -0.28;
      upperRoll = 0.54;
      elbowFlex = -1.36;
      elbowRoll = -1.12;
      wristRoll = 0.16;
    } else {
      // 左臂自然环抱或轻扶身侧
      upperPitch = 0.34;
      upperYaw = -0.34;
      upperRoll = 0.82;
      elbowFlex = -0.92;
      elbowRoll = 0.48;
      wristRoll = -0.14;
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
