import * as THREE from 'three';
import { GLTFLoader, type GLTF } from 'three/examples/jsm/loaders/GLTFLoader.js';
import {
  VRM,
  VRMExpressionPresetName,
  VRMHumanBoneName,
  VRMLoaderPlugin,
  VRMUtils,
} from '@pixiv/three-vrm';
import type {
  BaseAnimType,
  EarPresetType,
  EyeStyleType,
  HumanoidVariant,
  PetRigAdapter,
  ResolvedPose,
} from '../types/protocol';
import { disposeObject3DTree, normalizeAndGroundObject } from './rigAdapter';

export interface LoadVrmRigOptions {
  targetHeight?: number;
}

const DEFAULT_VRM_TARGET_HEIGHT = 0.45 * 2.2;
const MAX_FRAME_DT = 0.1;
const MAX_SPEECH_MOUTH_WEIGHT = 0.85;

const MAX_EYE_YAW_RAD = THREE.MathUtils.degToRad(14);
const MAX_EYE_PITCH_RAD = THREE.MathUtils.degToRad(10);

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

/**
 * Maps EyeStyleType to the only reliable eyelid expression (`blink`) on our VRM assets.
 * Never touches empty or miswired presets (Joy/Angry/Sorrow/Fun/I/U/E/O/Blink_L/Blink_R).
 */
export function mapEyeStyleToVrmBlink(style: EyeStyleType): number {
  switch (style) {
    case 'happy_squint':
      return 0.9;
    case 'sleepy':
      return 0.75;
    case 'half_lidded':
      return 0.45;
    case 'normal':
    case 'star':
    case 'shock':
    case 'dizzy':
    default:
      return 0;
  }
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

function resolveMouthExpressionName(vrm: VRM): string | null {
  const manager = vrm.expressionManager;
  if (!manager) {
    return null;
  }
  // @pixiv/three-vrm v3 maps VRM 0.x preset `a` -> `VRMExpressionPresetName.Aa` ('aa').
  if (typeof manager.getExpression === 'function') {
    if (manager.getExpression(VRMExpressionPresetName.Aa)) {
      return VRMExpressionPresetName.Aa;
    }
    if (manager.getExpression('a')) {
      return 'a';
    }
    return null;
  }
  return VRMExpressionPresetName.Aa;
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
          resolve(vrm);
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
  time: number
): THREE.Euler {
  const s = side === 'left' ? 1 : -1;
  switch (preset) {
    case 'alert':
      return new THREE.Euler(-0.14, 0, -s * 0.16);
    case 'droop':
      return new THREE.Euler(0.18, 0, s * 0.38);
    case 'airplane_angry':
      return new THREE.Euler(0.28, -s * 0.22, s * 0.72);
    case 'twitch': {
      const wave =
        side === 'right' ? Math.sin(time * 14) : Math.cos(time * 7) * 0.3;
      return new THREE.Euler(-0.06, 0, s * (0.1 + 0.22 * Math.abs(wave)));
    }
    case 'neutral':
    default:
      return new THREE.Euler(0, 0, 0);
  }
}

function createVrmRigAdapter(
  vrm: VRM,
  variant: HumanoidVariant,
  targetHeight: number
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
  const mouthExpressionName = resolveMouthExpressionName(vrm);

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

  const humanoidRestQuats = new Map<THREE.Object3D, THREE.Quaternion>();
  const humanoidBaseQuats = new Map<THREE.Object3D, THREE.Quaternion>();
  for (const bone of trackedHumanoidBones) {
    humanoidRestQuats.set(bone, bone.quaternion.clone());
    humanoidBaseQuats.set(bone, bone.quaternion.clone());
  }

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
  const restSceneQuat = vrm.scene.quaternion.clone();

  let currentAnim: BaseAnimType = 'idle';
  let currentPose: ResolvedPose = {
    head_yaw: 0,
    head_pitch: 0,
    head_roll: 0,
    ears: 'neutral',
    spine_arch: 0,
    tail_speed: 1,
    eye: 'normal',
  };

  let animTime = 0;
  let tailPhase = 0;
  let blinkTimer = 0;
  let speechActive = false;
  let speechTime = 0;
  let mouthWeight = 0;
  let gazeX = 0;
  let gazeY = 0;
  let disposed = false;

  const tmpEuler = new THREE.Euler();
  const tmpQuat = new THREE.Quaternion();
  const tmpDeltaQuat = new THREE.Quaternion();

  const multiplyHumanoidBase = (
    bone: THREE.Object3D | null,
    x: number,
    y: number,
    z: number
  ): void => {
    if (!bone) {
      return;
    }
    const base = humanoidBaseQuats.get(bone);
    if (!base) {
      return;
    }
    tmpEuler.set(x, y, z, 'YXZ');
    tmpQuat.setFromEuler(tmpEuler);
    base.multiply(tmpQuat);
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
    const base = humanoidBaseQuats.get(bone);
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

  const updateBasePose = (): void => {
    vrm.scene.position.copy(restScenePos);
    vrm.scene.quaternion.copy(restSceneQuat);

    for (const bone of trackedHumanoidBones) {
      const rest = humanoidRestQuats.get(bone);
      const base = humanoidBaseQuats.get(bone);
      if (rest && base) {
        base.copy(rest);
      }
    }

    const breathe = Math.sin(animTime * 2.1);
    const sway = Math.sin(animTime * 1.15);

    switch (currentAnim) {
      case 'sit': {
        vrm.scene.position.y -= targetHeight * 0.14;
        const legSwingL = Math.sin(animTime * 2.4) * 0.05;
        const legSwingR = Math.sin(animTime * 2.4 + Math.PI * 0.6) * 0.05;
        multiplyHumanoidBase(bones.leftUpperLeg, 1.42, 0.04, -0.04);
        multiplyHumanoidBase(bones.rightUpperLeg, 1.42, -0.04, 0.04);
        multiplyHumanoidBase(bones.leftLowerLeg, -1.48 + legSwingL, 0, 0);
        multiplyHumanoidBase(bones.rightLowerLeg, -1.48 + legSwingR, 0, 0);
        multiplyHumanoidBase(bones.leftUpperArm, -0.18, -0.14, 1.08);
        multiplyHumanoidBase(bones.rightUpperArm, -0.18, 0.14, -1.08);
        multiplyHumanoidBase(bones.leftLowerArm, 0, -0.35, 0);
        multiplyHumanoidBase(bones.rightLowerArm, 0, 0.35, 0);
        multiplyHumanoidBase(bones.spine, 0.04, 0, 0);
        multiplyHumanoidBase(bones.chest, breathe * 0.025, 0, 0);
        break;
      }
      case 'sleep': {
        vrm.scene.position.y -= targetHeight * 0.04;
        multiplyHumanoidBase(bones.spine, -0.14, 0, 0);
        multiplyHumanoidBase(bones.chest, -0.16 + breathe * 0.02, 0, 0);
        multiplyHumanoidBase(bones.neck, -0.24, 0, 0);
        multiplyHumanoidBase(bones.head, -0.28, 0.08, 0.12);
        multiplyHumanoidBase(bones.leftUpperArm, -0.22, -0.35, 1.12);
        multiplyHumanoidBase(bones.rightUpperArm, -0.22, 0.35, -1.12);
        multiplyHumanoidBase(bones.leftLowerArm, 0, -0.78, 0);
        multiplyHumanoidBase(bones.rightLowerArm, 0, 0.78, 0);
        multiplyHumanoidBase(bones.leftUpperLeg, 0.18, 0, 0);
        multiplyHumanoidBase(bones.rightUpperLeg, 0.18, 0, 0);
        multiplyHumanoidBase(bones.leftLowerLeg, -0.25, 0, 0);
        multiplyHumanoidBase(bones.rightLowerLeg, -0.25, 0, 0);
        break;
      }
      case 'walk': {
        // Portal teleport handles locomotion in M1; keep clean grounded upright posture.
        vrm.scene.position.y +=
          Math.abs(Math.sin(animTime * 4.5)) * targetHeight * 0.008;
        multiplyHumanoidBase(bones.chest, -0.05 + breathe * 0.02, 0, 0);
        multiplyHumanoidBase(bones.leftUpperArm, -0.1, -0.15, 1.12);
        multiplyHumanoidBase(bones.rightUpperArm, -0.1, 0.15, -1.12);
        multiplyHumanoidBase(bones.leftLowerArm, 0, -0.32, 0);
        multiplyHumanoidBase(bones.rightLowerArm, 0, 0.32, 0);
        break;
      }
      case 'stretch': {
        multiplyHumanoidBase(bones.spine, 0.1, 0, 0);
        multiplyHumanoidBase(bones.chest, 0.14, 0, 0);
        multiplyHumanoidBase(bones.head, 0.15, 0, 0);
        multiplyHumanoidBase(bones.leftUpperArm, 0.28, -0.18, 0.55);
        multiplyHumanoidBase(bones.rightUpperArm, 0.28, 0.18, -0.55);
        multiplyHumanoidBase(bones.leftLowerArm, 0, -0.25, 0);
        multiplyHumanoidBase(bones.rightLowerArm, 0, 0.25, 0);
        break;
      }
      case 'peek_edge': {
        multiplyHumanoidBase(bones.spine, -0.08, 0, 0);
        multiplyHumanoidBase(bones.chest, -0.08, 0, 0);
        multiplyHumanoidBase(bones.head, -0.1, 0, 0.14);
        multiplyHumanoidBase(bones.leftUpperArm, -0.12, -0.12, 1.05);
        multiplyHumanoidBase(bones.rightUpperArm, -0.12, 0.12, -1.05);
        multiplyHumanoidBase(bones.leftLowerArm, 0, -0.45, 0);
        multiplyHumanoidBase(bones.rightLowerArm, 0, 0.45, 0);
        break;
      }
      case 'idle':
      default: {
        multiplyHumanoidBase(bones.hips, 0, sway * 0.02, sway * 0.015);
        multiplyHumanoidBase(bones.spine, breathe * 0.02, 0, sway * 0.01);
        multiplyHumanoidBase(bones.chest, breathe * 0.03, 0, 0);
        multiplyHumanoidBase(bones.neck, -breathe * 0.015, 0, 0);
        multiplyHumanoidBase(bones.leftUpperArm, 0.04, -0.06, 1.18);
        multiplyHumanoidBase(bones.rightUpperArm, 0.04, 0.06, -1.18);
        multiplyHumanoidBase(bones.leftLowerArm, 0, -0.22, 0);
        multiplyHumanoidBase(bones.rightLowerArm, 0, 0.22, 0);
        break;
      }
    }

    // Apply unchanged base quaternions to legs/arms/hips not touched by pose offsets
    for (const bone of trackedHumanoidBones) {
      const base = humanoidBaseQuats.get(bone);
      if (base) {
        bone.quaternion.copy(base);
      }
    }
  };

  const applyHumanoidPoseOffsets = (): void => {
    const yawRad = THREE.MathUtils.degToRad(currentPose.head_yaw);
    const pitchRad = THREE.MathUtils.degToRad(currentPose.head_pitch);
    const rollRad = THREE.MathUtils.degToRad(currentPose.head_roll);

    // VRMUtils.rotateVRM0(vrm) rotates vrm.scene by Math.PI around Y, leaving normalized bones
    // in VRM 0.x local space (-Z forward, -X viewer's right), so X/Z angles are negated while Y stays +yawRad.
    applyHumanoidWithOffset(bones.head, -pitchRad, yawRad, -rollRad);
    applyHumanoidWithOffset(bones.neck, -pitchRad * 0.25, yawRad * 0.25, 0);

    const spineOffset = currentPose.spine_arch * 0.16;
    applyHumanoidWithOffset(bones.spine, -spineOffset, 0, 0);
    applyHumanoidWithOffset(bones.chest, -spineOffset, 0, 0);
  };

  const applyExtraBoneOffsets = (): void => {
    const earLEuler = getVrmEarPresetEuler(currentPose.ears, 'left', animTime);
    const earREuler = getVrmEarPresetEuler(currentPose.ears, 'right', animTime);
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

    const tailAmp = currentPose.tail_speed <= 0.01 ? 0.03 : 0.18;
    for (let i = 0; i < bones.tail.length; i++) {
      const phase = tailPhase - i * 0.55;
      const yaw = Math.sin(phase) * tailAmp * (1 + i * 0.15);
      const pitch = Math.cos(phase * 0.5) * tailAmp * 0.3;
      applyExtraWithOffset(bones.tail[i], pitch, yaw, 0);
    }
  };

  const syncEyeBones = (syncHumanoidImmediate: boolean): void => {
    const pitchRad = gazeY * MAX_EYE_PITCH_RAD;
    const yawRad = gazeX * MAX_EYE_YAW_RAD;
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

  const applyExpressions = (safeDt: number): void => {
    const manager = vrm.expressionManager;
    if (!manager) {
      return;
    }

    const styleBlink = mapEyeStyleToVrmBlink(currentPose.eye);
    let autoBlink = 0;
    if (currentAnim !== 'sleep' && styleBlink < 0.8) {
      const cyclePos = blinkTimer % 3.4;
      if (cyclePos >= 3.24) {
        const t = (cyclePos - 3.24) / 0.16;
        autoBlink = Math.sin(Math.min(Math.max(t, 0), 1) * Math.PI);
      }
    }
    const blinkWeight =
      currentAnim === 'sleep'
        ? 1.0
        : THREE.MathUtils.clamp(Math.max(styleBlink, autoBlink), 0, 1);

    manager.setValue(VRMExpressionPresetName.Blink, blinkWeight);

    if (mouthExpressionName) {
      if (safeDt > 0) {
        if (speechActive) {
          speechTime += safeDt;
          const syllableWave = 0.5 - 0.5 * Math.cos(speechTime * 11.5);
          const envelope = 0.62 + 0.23 * Math.sin(speechTime * 5.3 + 0.8);
          const targetMouth = THREE.MathUtils.clamp(
            syllableWave * envelope,
            0,
            MAX_SPEECH_MOUTH_WEIGHT
          );
          const alpha = 1 - Math.exp(-18 * safeDt);
          mouthWeight += (targetMouth - mouthWeight) * alpha;
        } else if (mouthWeight > 0) {
          const alpha = 1 - Math.exp(-14 * safeDt);
          mouthWeight += (0 - mouthWeight) * alpha;
          if (mouthWeight < 0.001) {
            mouthWeight = 0;
          }
        }
        mouthWeight = THREE.MathUtils.clamp(
          mouthWeight,
          0,
          MAX_SPEECH_MOUTH_WEIGHT
        );
      }
      manager.setValue(mouthExpressionName, mouthWeight);
    }
  };

  // Initialize into relaxed idle posture immediately so no T-pose frame renders.
  updateBasePose();
  applyHumanoidPoseOffsets();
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
      blinkTimer += safeDt;
      tailPhase += safeDt * (1.1 + currentPose.tail_speed * 2.5);

      updateBasePose();
      applyHumanoidPoseOffsets();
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
          extraBaseQuats.set(bone, bone.quaternion.clone());
        }
      }
      applyExtraBoneOffsets();
      // Pair raw eye.R after vrm.update() has synchronized raw eye.L.
      syncEyeBones(false);
      root.updateWorldMatrix(true, true);
    },
    setBaseAnim(anim: BaseAnimType): void {
      if (disposed) {
        return;
      }
      currentAnim = anim;
      updateBasePose();
      applyHumanoidPoseOffsets();
      syncEyeBones(true);
      applyExpressions(0);
      vrm.expressionManager?.update();
      applyExtraBoneOffsets();
      root.updateWorldMatrix(true, true);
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
      gazeX = Number.isFinite(ndcX) ? THREE.MathUtils.clamp(ndcX, -1, 1) : 0;
      gazeY = Number.isFinite(ndcY) ? THREE.MathUtils.clamp(ndcY, -1, 1) : 0;
      syncEyeBones(true);
      root.updateWorldMatrix(true, true);
    },
    setSpeechActive(speaking: boolean): void {
      if (disposed) {
        return;
      }
      if (speaking && !speechActive) {
        speechTime = 0;
      }
      speechActive = speaking;
    },
    getWorldBounds(): THREE.Box3 {
      root.updateWorldMatrix(true, true);
      return new THREE.Box3().setFromObject(root);
    },
    dispose(): void {
      if (disposed) {
        return;
      }
      disposed = true;
      vrm.expressionManager?.resetValues();
      if (vrm.lookAt) {
        vrm.lookAt.target = null;
      }
      // Detach vrm.scene before disposing extras on root so VRM meshes are never double-disposed.
      root.remove(vrm.scene);
      VRMUtils.deepDispose(vrm.scene);
      disposeObject3DTree(root);
      humanoidRestQuats.clear();
      humanoidBaseQuats.clear();
      extraRestQuats.clear();
      extraBaseQuats.clear();
      sprungExtraBones.clear();
    },
  };
}

/**
 * Loads a VRM 0.x / 1.0 ArrayBuffer into a normalized, MToon-preserving PetRigAdapter
 * with safe `Blink`/`Aa` expression driving, paired `eye.L`/`eye.R` gaze tracking,
 * procedural humanoid poses, and SpringBone updates.
 * Rejects cleanly on invalid or empty VRM buffers so FormCoordinator can fall back to cat form.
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
  return createVrmRigAdapter(vrm, variant, targetHeight);
}
