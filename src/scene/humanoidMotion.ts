import type { ArmGesture, BaseAnimType, ResolvedPose } from '../types/protocol';

type Side = 'left' | 'right';
type Limb = 'Shoulder' | 'UpperArm' | 'LowerArm' | 'Hand' | 'UpperLeg' | 'LowerLeg' | 'Foot';
type MotionBone = 'hips' | 'spine' | 'chest' | 'neck' | 'head' | `${Side}${Limb}`;
type Rotate = (bone: MotionBone, pitch: number, yaw: number, roll: number) => void;
const SIDES = ['left', 'right'] as const;
const RADIANS_PER_DEGREE = Math.PI / 180;

/** Sample local rotations relative to the normalized T-pose. Return the hip height
 * adjustment as a fraction of standing height so both appearances use the same clips. */
export function sampleHumanoidMotion(
  anim: BaseAnimType, time: number, pose: ResolvedPose, rotate: Rotate, elapsed = time, progress?: number
): number {
  const breath = Math.sin(time * 1.9);
  const shift = Math.sin(time * 0.92);
  // Native travel distance drives the gait through acceleration and braking.
  const phase = anim === 'walk' && progress !== undefined ? progress * 2 * Math.PI / 80 : time * 4.8;
  const stride = Math.sin(phase);
  const walking = anim === 'walk';
  const sitting = anim === 'sit';
  const asleep = anim === 'sleep';
  const stretching = anim === 'stretch';
  const jumping = anim === 'jump';
  const climbing = anim === 'climb';
  const falling = anim === 'fall';
  const landing = anim === 'stumble';
  const contact = landing
    ? Math.min(1, Math.max(0, Math.min(elapsed / 0.16, (0.8 - elapsed) / 0.44)))
    : 0;
  const tuck = jumping ? Math.sin(Math.PI * Math.min(elapsed, 0.85) / 0.85) : 0;
  const climbTime = climbing && progress !== undefined ? progress * 0.018 : time;
  const reachPhase = Math.sin(climbTime * 7.8);
  const extension = 0.5 - 0.5 * Math.cos(time * 1.7);

  rotate('hips', -0.18 * contact, walking ? 0.10 * stride : 0.025 * shift,
    walking ? 0.065 * Math.cos(phase) : 0.025 * shift - 0.35 * contact);
  rotate('spine',
    (asleep ? -0.15 : (stretching ? 0.13 : 0.02) + 0.018 * breath)
    - 0.38 * contact - 0.1 * tuck + (falling ? 0.1 : 0),
    0, -0.014 * shift - 0.18 * contact);
  rotate('chest', asleep ? -0.14 : 0.027 * breath - 0.2 * contact,
    walking ? -0.16 * stride : 0.017 * shift, stretching ? 0.07 * shift : 0);
  rotate('neck', asleep ? -0.20 : -0.014 * breath, 0, 0);
  rotate('head', asleep ? -0.24 : stretching ? 0.12 : 0, asleep ? 0.09 : 0, asleep ? 0.12 : 0);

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
    } else if (sitting) {
      const swingPhase = time * 2.6 + (side === 'left' ? 0 : Math.PI * 0.78);
      thigh = 1.38 + 0.045 * Math.sin(swingPhase - 0.45);
      knee = -1.38 + 0.27 * Math.sin(swingPhase);
      ankle = 0.09 * Math.sin(swingPhase + 0.35);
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
    } else if (falling) {
      thigh = 0.12 + 0.10 * step;
      knee = -0.10 - 0.35 * swing;
    } else if (landing) {
      const catchStep = Math.sin(Math.min(elapsed / 0.80, 1) * Math.PI * 2) * mirror;
      thigh = (0.91 + 0.33 * catchStep) * contact;
      knee = (-1.32 - 0.24 * catchStep) * contact;
      ankle = 0.22 * contact;
    }
    rotate(`${side}UpperLeg`, thigh, 0, sitting ? -0.04 * mirror : 0);
    rotate(`${side}LowerLeg`, knee, 0, 0);
    rotate(`${side}Foot`, ankle, 0, 0);

    const gesture = side === 'left' ? pose.left_arm : pose.right_arm;
    sampleArm(side, mirror, gesture, anim, climbing ? climbTime : time, step, breath, extension, contact, pose, rotate);
  }

  if (sitting) return -0.17;
  if (asleep) return -0.065;
  if (walking) return -0.012 + 0.008 * Math.cos(phase * 2);
  if (landing) return -0.28 * contact;
  return 0;
}

function sampleArm(
  side: Side, mirror: number, gesture: ArmGesture, anim: BaseAnimType,
  time: number, step: number, breath: number, extension: number, contact: number,
  pose: ResolvedPose, rotate: Rotate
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
    elbowFlex = -0.39 - 0.58 * (1 - reach);
    elbowRoll = -0.29;
    wristRoll = -0.28;
  } else if (anim === 'jump' || anim === 'fall') {
    shoulderLift = -0.12;
    upperRoll = anim === 'jump' ? -0.24 : -0.49 + 0.21 * step;
    upperYaw = -0.13;
    elbowFlex = -0.51;
    elbowRoll = -0.27;
  } else if (anim === 'stumble') {
    upperPitch -= 0.45 * contact;
    upperYaw -= 0.51 * contact;
    upperRoll -= 0.86 * contact;
    elbowFlex -= 0.19 * contact;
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
  } else if (anim === 'sit' || anim === 'sleep') {
    upperPitch = anim === 'sit' ? 0.48 : 0.56;
    upperYaw = -0.23;
    upperRoll = 1.14;
    elbowFlex = anim === 'sit' ? -0.51 : -0.85;
    wristRoll = -0.08;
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
