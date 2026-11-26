import * as THREE from 'three';
import { GLTFLoader, type GLTF } from 'three/examples/jsm/loaders/GLTFLoader.js';
import type {
  BaseAnimType,
  EarPresetType,
  PetRigAdapter,
  ResolvedPose,
} from '../types/protocol';
import { CatFaceOverlay } from './faceOverlay';
import { disposeObject3DTree, normalizeAndGroundObject } from './rigAdapter';
import { applyCatToonShading } from './toonMaterial';

export interface LoadCatRigOptions {
  targetHeight?: number;
}

const DEFAULT_TARGET_HEIGHT = 0.45;

interface CatBoneSet {
  head: THREE.Object3D | null;
  neck: THREE.Object3D | null;
  spineLower: THREE.Object3D | null;
  spineUpper: THREE.Object3D | null;
  earLeft: THREE.Object3D | null;
  earLeftTip: THREE.Object3D | null;
  earRight: THREE.Object3D | null;
  earRightTip: THREE.Object3D | null;
  tail: THREE.Object3D[];
}

interface BuiltCatModel {
  modelRoot: THREE.Group;
  animations: THREE.AnimationClip[];
  faceAttachOffset: THREE.Vector3;
  faceAttachScale: number;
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

function resolveCatBones(root: THREE.Object3D): CatBoneSet {
  const earLeft = findFirstObject(root, ['earL_01', 'ear.L_01', 'earL', 'ear.L']);
  const earLeftTipCandidate = findFirstObject(root, ['earL', 'ear.L']);
  const earRight = findFirstObject(root, ['earR_01', 'ear.R_01', 'earR', 'ear.R']);
  const earRightTipCandidate = findFirstObject(root, ['earR', 'ear.R']);

  const tail: THREE.Object3D[] = [];
  for (const name of ['tail1', 'tail2', 'tail3', 'tail4']) {
    const seg = root.getObjectByName(name);
    if (seg) {
      tail.push(seg);
    }
  }

  return {
    head: findFirstObject(root, ['head']),
    neck: findFirstObject(root, ['neck1', 'neck_01', 'neck']),
    spineLower: findFirstObject(root, ['spine_02', 'spine2']),
    spineUpper: findFirstObject(root, ['spine_04', 'chest']),
    earLeft,
    earLeftTip: earLeftTipCandidate !== earLeft ? earLeftTipCandidate : null,
    earRight,
    earRightTip: earRightTipCandidate !== earRight ? earRightTipCandidate : null,
    tail,
  };
}

function parseGlbBuffer(buffer: ArrayBuffer): Promise<GLTF> {
  // Ensure cross-realm ArrayBuffers (e.g. Node Buffer.buffer inside jsdom/VM)
  // satisfy GLTFLoader's `data instanceof ArrayBuffer` check.
  const localBuffer =
    buffer instanceof ArrayBuffer
      ? buffer
      : new Uint8Array(buffer).slice().buffer;

  const isHeadlessJsdom =
    typeof navigator !== 'undefined' && /jsdom/i.test(navigator.userAgent);

  return new Promise((resolve, reject) => {
    const manager = new THREE.LoadingManager();
    const loader = new GLTFLoader(manager);
    // In headless jsdom tests where Blob URL image decoding is unavailable, skip texture
    // decoding cleanly; in live WebGL browsers/Tauri keep embedded textures (green inner ears).
    if (isHeadlessJsdom || typeof URL === 'undefined' || typeof URL.createObjectURL !== 'function') {
      loader.register(() => ({
        name: 'XIAOHEI_SKIP_HEADLESS_TEXTURES',
        loadTexture: () => Promise.resolve(null as unknown as THREE.Texture),
      }));
    }
    try {
      loader.parse(
        localBuffer,
        '',
        (gltf) => resolve(gltf),
        (err) => reject(err)
      );
    } catch (err) {
      reject(err);
    }
  });
}

function buildProceduralCatModel(): BuiltCatModel {
  const modelRoot = new THREE.Group();
  modelRoot.name = 'procedural-cat-model';

  const placeholderMat = new THREE.MeshStandardMaterial({ color: 0x0b0b0b });

  const hips = new THREE.Bone();
  hips.name = 'hips';
  hips.position.set(0, 0.34, 0);
  modelRoot.add(hips);

  const spine02 = new THREE.Bone();
  spine02.name = 'spine_02';
  spine02.position.set(0, 0.02, 0);
  hips.add(spine02);

  const torsoMesh = new THREE.Mesh(
    new THREE.CapsuleGeometry(0.16, 0.34, 6, 12),
    placeholderMat
  );
  torsoMesh.name = 'body';
  torsoMesh.rotation.x = Math.PI / 2;
  spine02.add(torsoMesh);

  const spine04 = new THREE.Bone();
  spine04.name = 'spine_04';
  spine04.position.set(0, 0.04, 0.16);
  spine02.add(spine04);

  const neck = new THREE.Bone();
  neck.name = 'neck_01';
  neck.position.set(0, 0.09, 0.08);
  spine04.add(neck);

  const head = new THREE.Bone();
  head.name = 'head';
  head.position.set(0, 0.14, 0.06);
  neck.add(head);

  const headMesh = new THREE.Mesh(
    new THREE.SphereGeometry(0.21, 16, 12),
    placeholderMat
  );
  headMesh.name = 'head_mesh';
  head.add(headMesh);

  const earGeom = new THREE.ConeGeometry(0.065, 0.17, 6);
  earGeom.translate(0, 0.085, 0);

  const earL = new THREE.Bone();
  earL.name = 'ear.L';
  earL.position.set(0.11, 0.14, -0.02);
  earL.rotation.z = -0.22;
  earL.add(new THREE.Mesh(earGeom, placeholderMat));
  head.add(earL);

  const earR = new THREE.Bone();
  earR.name = 'ear.R';
  earR.position.set(-0.11, 0.14, -0.02);
  earR.rotation.z = 0.22;
  earR.add(new THREE.Mesh(earGeom, placeholderMat));
  head.add(earR);

  // 4-segment articulated tail
  const tailSegGeom = new THREE.CapsuleGeometry(0.032, 0.09, 4, 8);
  tailSegGeom.translate(0, 0.055, 0);

  let tailParent: THREE.Object3D = hips;
  const tailOffsets: Array<[number, number, number, number]> = [
    [0, 0.04, -0.24, -0.55],
    [0, 0.11, 0, -0.25],
    [0, 0.11, 0, 0.25],
    [0, 0.11, 0, 0.3],
  ];
  for (let i = 0; i < 4; i++) {
    const [tx, ty, tz, rx] = tailOffsets[i];
    const seg = new THREE.Bone();
    seg.name = `tail${i + 1}`;
    seg.position.set(tx, ty, tz);
    seg.rotation.x = rx;
    seg.add(new THREE.Mesh(tailSegGeom, placeholderMat));
    tailParent.add(seg);
    tailParent = seg;
  }

  // Grounding legs
  const legGeom = new THREE.CapsuleGeometry(0.048, 0.18, 4, 8);
  const legCoords: Array<[string, number, number, number]> = [
    ['leg_fl', 0.09, -0.2, 0.14],
    ['leg_fr', -0.09, -0.2, 0.14],
    ['leg_rl', 0.09, -0.2, -0.14],
    ['leg_rr', -0.09, -0.2, -0.14],
  ];
  for (const [name, lx, ly, lz] of legCoords) {
    const leg = new THREE.Mesh(legGeom, placeholderMat);
    leg.name = name;
    leg.position.set(lx, ly, lz);
    hips.add(leg);
  }

  return {
    modelRoot,
    animations: [],
    faceAttachOffset: new THREE.Vector3(0, 0.02, 0.215),
    faceAttachScale: 0.45,
  };
}

function getEarPresetEuler(
  preset: EarPresetType,
  side: 'left' | 'right',
  time: number
): THREE.Euler {
  const s = side === 'left' ? 1 : -1;
  switch (preset) {
    case 'alert':
      return new THREE.Euler(0.18, s * 0.05, s * 0.08);
    case 'droop':
      return new THREE.Euler(-0.22, 0, -s * 0.38);
    case 'airplane_angry':
      return new THREE.Euler(-0.34, s * 0.24, -s * 0.78);
    case 'twitch': {
      const twitchWave = side === 'right' ? Math.sin(time * 14) : Math.cos(time * 7) * 0.3;
      return new THREE.Euler(0.08, 0, -s * (0.14 + 0.24 * Math.abs(twitchWave)));
    }
    case 'neutral':
    default:
      return new THREE.Euler(0, 0, 0);
  }
}

function createCatRigAdapter(built: BuiltCatModel, targetHeight: number): PetRigAdapter {
  const root = new THREE.Group();
  root.name = 'cat-rig-root';

  const { modelRoot, animations, faceAttachOffset, faceAttachScale } = built;

  // Apply Toon shading BEFORE attaching CatFaceOverlay so the eye/mouth overlay
  // keeps its exact colors while preserving the GLB's original texture_0 (#8EF14B green inner ears).
  applyCatToonShading(modelRoot, { preserveMap: true, outlineScale: 0.014 });

  const bones = resolveCatBones(modelRoot);
  const faceOverlay = new CatFaceOverlay();
  faceOverlay.group.position.copy(faceAttachOffset);
  faceOverlay.group.scale.setScalar(faceAttachScale);
  if (bones.head) {
    bones.head.add(faceOverlay.group);
  } else {
    modelRoot.add(faceOverlay.group);
  }

  root.add(modelRoot);
  normalizeAndGroundObject(modelRoot, targetHeight);

  const trackedBones: THREE.Object3D[] = [];
  for (const candidate of [
    bones.head,
    bones.neck,
    bones.spineLower,
    bones.spineUpper,
    bones.earLeft,
    bones.earLeftTip,
    bones.earRight,
    bones.earRightTip,
    ...bones.tail,
  ]) {
    if (candidate && !trackedBones.includes(candidate)) {
      trackedBones.push(candidate);
    }
  }

  const restQuaternions = new Map<THREE.Object3D, THREE.Quaternion>();
  const baseQuaternions = new Map<THREE.Object3D, THREE.Quaternion>();
  for (const bone of trackedBones) {
    restQuaternions.set(bone, bone.quaternion.clone());
    baseQuaternions.set(bone, bone.quaternion.clone());
  }
  const restModelPos = modelRoot.position.clone();
  const restModelQuat = modelRoot.quaternion.clone();

  let mixer: THREE.AnimationMixer | null = null;
  let walkAction: THREE.AnimationAction | null = null;
  if (animations.length > 0) {
    mixer = new THREE.AnimationMixer(modelRoot);
    const walkClip =
      THREE.AnimationClip.findByName(animations, 'Walking') ?? animations[0];
    if (walkClip) {
      walkAction = mixer.clipAction(walkClip);
    }
  }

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
  let speechActive = false;
  let disposed = false;

  const tmpQuat = new THREE.Quaternion();
  const tmpEuler = new THREE.Euler();

  const multiplyBase = (bone: THREE.Object3D | null, x: number, y: number, z: number): void => {
    if (!bone) {
      return;
    }
    const q = baseQuaternions.get(bone);
    if (!q) {
      return;
    }
    tmpEuler.set(x, y, z, 'YXZ');
    tmpQuat.setFromEuler(tmpEuler);
    q.multiply(tmpQuat);
  };

  const applyBoneWithOffset = (
    bone: THREE.Object3D | null,
    x: number,
    y: number,
    z: number
  ): void => {
    if (!bone) {
      return;
    }
    const base = baseQuaternions.get(bone);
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

  const updateBasePose = (safeDt: number): void => {
    modelRoot.position.copy(restModelPos);
    modelRoot.quaternion.copy(restModelQuat);

    if (currentAnim === 'walk' && mixer && walkAction) {
      for (const bone of trackedBones) {
        const rest = restQuaternions.get(bone);
        if (rest) {
          bone.quaternion.copy(rest);
        }
      }
      walkAction.enabled = true;
      walkAction.play();
      mixer.update(safeDt);
      for (const bone of trackedBones) {
        const base = baseQuaternions.get(bone);
        if (base) {
          base.copy(bone.quaternion);
        }
      }
      return;
    }

    if (walkAction) {
      walkAction.stop();
    }

    for (const bone of trackedBones) {
      const rest = restQuaternions.get(bone);
      const base = baseQuaternions.get(bone);
      if (rest && base) {
        base.copy(rest);
      }
    }

    const breathe = Math.sin(animTime * 2.2);
    switch (currentAnim) {
      case 'walk': {
        // Procedural walk stride when no embedded GLB clip is present
        modelRoot.position.y += Math.abs(Math.sin(animTime * 9.0)) * 0.015;
        multiplyBase(bones.spineUpper, 0.04 * Math.sin(animTime * 9.0), 0, 0);
        break;
      }
      case 'sit': {
        multiplyBase(bones.spineLower, -0.22, 0, 0);
        multiplyBase(bones.spineUpper, -0.24 + breathe * 0.02, 0, 0);
        multiplyBase(bones.neck, 0.25, 0, 0);
        break;
      }
      case 'sleep': {
        modelRoot.position.y -= targetHeight * 0.14;
        multiplyBase(bones.spineLower, 0.24, 0, 0);
        multiplyBase(bones.spineUpper, 0.26 + breathe * 0.025, 0, 0);
        multiplyBase(bones.head, 0.28, 0.12, 0.18);
        break;
      }
      case 'stretch': {
        multiplyBase(bones.spineLower, -0.18, 0, 0);
        multiplyBase(bones.spineUpper, 0.34, 0, 0);
        multiplyBase(bones.neck, -0.22, 0, 0);
        break;
      }
      case 'peek_edge': {
        multiplyBase(bones.spineUpper, 0.14, 0, 0);
        multiplyBase(bones.head, -0.12, 0, 0.14);
        break;
      }
      case 'idle':
      default: {
        multiplyBase(bones.spineUpper, breathe * 0.025, 0, 0);
        multiplyBase(bones.neck, -breathe * 0.02, 0, 0);
        break;
      }
    }
  };

  const applyPoseOffsets = (): void => {
    const yawRad = THREE.MathUtils.degToRad(currentPose.head_yaw);
    const pitchRad = THREE.MathUtils.degToRad(currentPose.head_pitch);
    const rollRad = THREE.MathUtils.degToRad(currentPose.head_roll);
    const speechBob = speechActive ? Math.sin(animTime * 15.0) * 0.05 : 0;

    applyBoneWithOffset(bones.head, pitchRad + speechBob, yawRad, rollRad);
    applyBoneWithOffset(bones.neck, pitchRad * 0.25, yawRad * 0.25, 0);

    const spineOffset = currentPose.spine_arch * 0.25;
    applyBoneWithOffset(bones.spineLower, spineOffset, 0, 0);
    applyBoneWithOffset(bones.spineUpper, spineOffset, 0, 0);

    const earLEuler = getEarPresetEuler(currentPose.ears, 'left', animTime);
    const earREuler = getEarPresetEuler(currentPose.ears, 'right', animTime);
    applyBoneWithOffset(bones.earLeft, earLEuler.x, earLEuler.y, earLEuler.z);
    applyBoneWithOffset(bones.earLeftTip, earLEuler.x * 0.35, 0, earLEuler.z * 0.35);
    applyBoneWithOffset(bones.earRight, earREuler.x, earREuler.y, earREuler.z);
    applyBoneWithOffset(bones.earRightTip, earREuler.x * 0.35, 0, earREuler.z * 0.35);

    const tailAmp = currentPose.tail_speed <= 0.01 ? 0.04 : 0.22;
    for (let i = 0; i < bones.tail.length; i++) {
      const phase = tailPhase - i * 0.55;
      const wagZ = Math.sin(phase) * tailAmp * (1 + i * 0.18);
      const curlX = Math.cos(phase * 0.5) * tailAmp * 0.35;
      applyBoneWithOffset(bones.tail[i], curlX, 0, wagZ);
    }
  };

  return {
    kind: 'cat',
    root,
    update(dt: number): void {
      if (disposed || !Number.isFinite(dt) || dt <= 0) {
        return;
      }
      const safeDt = Math.min(dt, 0.1);
      animTime += safeDt;
      tailPhase += safeDt * (1.2 + currentPose.tail_speed * 2.6);

      updateBasePose(safeDt);
      applyPoseOffsets();
      faceOverlay.update(safeDt);
    },
    setBaseAnim(anim: BaseAnimType): void {
      if (disposed) {
        return;
      }
      currentAnim = anim;
    },
    applyPose(pose: ResolvedPose): void {
      if (disposed) {
        return;
      }
      currentPose = { ...pose };
      faceOverlay.setEyeStyle(pose.eye);
      applyPoseOffsets();
    },
    setGazeTarget(ndcX: number, ndcY: number): void {
      if (disposed) {
        return;
      }
      faceOverlay.setGaze(ndcX, ndcY);
    },
    setSpeechActive(speaking: boolean): void {
      if (disposed) {
        return;
      }
      speechActive = speaking;
      faceOverlay.setSpeechActive(speaking);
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
      if (mixer) {
        mixer.stopAllAction();
        mixer.uncacheRoot(modelRoot);
        mixer = null;
        walkAction = null;
      }
      faceOverlay.dispose();
      disposeObject3DTree(root);
    },
  };
}

/**
 * Loads the cat `.glb` buffer into a normalized, Toon-shaded PetRigAdapter with
 * 2D eye overlay and Walking animation mixer, falling back to a procedural Toon
 * capsule+ears+4-tail cat skeleton if `buffer` is missing or invalid.
 */
export async function loadCatRig(
  buffer?: ArrayBuffer,
  options?: LoadCatRigOptions
): Promise<PetRigAdapter> {
  const targetHeight =
    options?.targetHeight !== undefined &&
    Number.isFinite(options.targetHeight) &&
    options.targetHeight > 0
      ? options.targetHeight
      : DEFAULT_TARGET_HEIGHT;

  if (buffer && buffer.byteLength > 0) {
    try {
      const gltf = await parseGlbBuffer(buffer);
      const modelRoot = new THREE.Group();
      modelRoot.name = 'xiaohei-cat-glb';
      modelRoot.add(gltf.scene);

      return createCatRigAdapter(
        {
          modelRoot,
          animations: gltf.animations ?? [],
          faceAttachOffset: new THREE.Vector3(0, 0.068, 0.525),
          faceAttachScale: 1.0,
        },
        targetHeight
      );
    } catch {
      // Corrupt or unparseable GLB cleanly falls back to procedural cat skeleton.
    }
  }

  return createCatRigAdapter(buildProceduralCatModel(), targetHeight);
}
