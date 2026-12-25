import { afterEach, describe, expect, it, vi } from 'vitest';
import * as THREE from 'three';
import { VRMExpressionManager, VRMHumanBoneName, VRMUtils } from '@pixiv/three-vrm';
import { loadVrmRig, mapEyeStyleToVrmBlink } from '../src/scene/vrmRig';
import type { EyeStyleType, ResolvedPose } from '../src/types/protocol';

const ALL_EYE_STYLES: EyeStyleType[] = [
  'normal',
  'happy_squint',
  'star',
  'half_lidded',
  'shock',
  'dizzy',
  'sleepy',
];

const FORBIDDEN_VRM_EXPRESSION_NAMES = new Set([
  'joy',
  'happy',
  'angry',
  'sorrow',
  'sad',
  'fun',
  'relaxed',
  'i',
  'ih',
  'u',
  'ou',
  'e',
  'ee',
  'o',
  'oh',
  'blinkLeft',
  'blinkRight',
  'blink_l',
  'blink_r',
  'lookUp',
  'lookDown',
  'lookLeft',
  'lookRight',
  'lookup',
  'lookdown',
  'lookleft',
  'lookright',
  'neutral',
  'surprised',
]);

function createPose(overrides: Partial<ResolvedPose> = {}): ResolvedPose {
  return {
    left_arm: 'relaxed',
    right_arm: 'relaxed',
    body_yaw: 0,
    body_lean: 0,
    nod: 0,
    head_yaw: 0,
    head_pitch: 0,
    head_roll: 0,
    ears: 'neutral',
    spine_arch: 0,
    tail_speed: 1,
    eye: 'normal',
    ...overrides,
  };
}

function readRealVrm(filename: 'xiaohei-black.vrm' | 'xiaohei-white.vrm' | 'xiaohei-chair.glb'): ArrayBuffer {
  const nodeProcess = (
    globalThis as unknown as {
      process: {
        cwd(): string;
        getBuiltinModule(name: 'node:fs'): {
          readFileSync(path: string): Uint8Array;
        };
      };
    }
  ).process;
  const fs = nodeProcess.getBuiltinModule('node:fs');
  const bytes = fs.readFileSync(`${nodeProcess.cwd()}/public/models/${filename}`);
  return new Uint8Array(bytes).slice().buffer;
}

function readRealVrma(filename: string): ArrayBuffer {
  const nodeProcess = (
    globalThis as unknown as {
      process: {
        cwd(): string;
        getBuiltinModule(name: 'node:fs'): {
          readFileSync(path: string): Uint8Array;
        };
      };
    }
  ).process;
  const fs = nodeProcess.getBuiltinModule('node:fs');
  const bytes = fs.readFileSync(`${nodeProcess.cwd()}/public/animations/${filename}`);
  return new Uint8Array(bytes).slice().buffer;
}

const originalCreateObjectURL = URL.createObjectURL;
const originalRevokeObjectURL = URL.revokeObjectURL;

function stubImageLoaderForHeadlessJsdom(): void {
  if (typeof URL.createObjectURL !== 'function') {
    Object.defineProperty(URL, 'createObjectURL', {
      configurable: true,
      writable: true,
      value: () => 'blob:mock-vrm-texture',
    });
  } else {
    vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:mock-vrm-texture');
  }

  if (typeof URL.revokeObjectURL !== 'function') {
    Object.defineProperty(URL, 'revokeObjectURL', {
      configurable: true,
      writable: true,
      value: () => {},
    });
  } else {
    vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});
  }

  vi.spyOn(THREE.ImageLoader.prototype, 'load').mockImplementation(function (
    this: THREE.ImageLoader,
    _url: string,
    onLoad?: (img: HTMLImageElement) => void
  ) {
    const dummy = { width: 1, height: 1 } as unknown as HTMLImageElement;
    if (onLoad) {
      queueMicrotask(() => onLoad(dummy));
    }
    return dummy;
  });
}

/**
 * Builds a minimal valid VRM 0.x binary GLB mirroring the real Xiaohei VRM quirks:
 * - 17 blendShapeGroups where ONLY `A` (index 1) and `Blink` (index 0) have valid binds,
 *   `Blink_L` is miswired to mouth `A`, and the other 14 have `binds: []`.
 * - Required 15 VRM humanoid bones + `chest`, `neck`, `leftEye` (`eye.L`).
 * - Dotted non-humanoid nodes (`eye.R`, `耳朵.L`, `耳朵.R`, `wb`..`wb.005`) that
 *   GLTFLoader sanitizes (`eyeR`, `耳朵L`, `耳朵R`, `wb001`..`wb005`).
 * - SecondaryAnimation spring bone chains on `wb` and `耳朵.L`/`耳朵.R`.
 */
function createSyntheticVrm0Buffer(options?: {
  includeSecondaryAnimation?: boolean;
  includeTailSpring?: boolean;
}): ArrayBuffer {
  const includeSecondaryAnimation = options?.includeSecondaryAnimation ?? true;
  const includeTailSpring = options?.includeTailSpring ?? true;
  // 3 vertices for 1 triangle (height spans y=0.05..1.65 so raw height=1.60)
  // Plus 3 morph targets: [0]=Blink, [1]=MouthA, [2]=UnusedGuard
  const positions = new Float32Array([
    -0.4, 0.05, 0.0,
    0.4, 0.05, 0.0,
    0.0, 1.65, 0.0,
  ]);
  const morphBlink = new Float32Array([0, 0, 0, 0, 0, 0, 0, -0.05, 0]);
  const morphMouthA = new Float32Array([0, 0, 0, 0, 0, 0, 0, 0.05, 0]);
  const morphUnused = new Float32Array([0, 0, 0, 0, 0, 0, 0.05, 0, 0]);

  const chunks = [positions, morphBlink, morphMouthA, morphUnused];
  const byteLength = chunks.reduce((acc, c) => acc + c.byteLength, 0);
  const bin = new Uint8Array(byteLength);
  let cursor = 0;
  for (const chunk of chunks) {
    bin.set(new Uint8Array(chunk.buffer), cursor);
    cursor += chunk.byteLength;
  }

  const nodes: Array<Record<string, unknown>> = [
    // 0: root
    { name: 'root', children: [1, 27] },
    // 1: hips
    { name: 'hips', translation: [0, 0.6, 0], children: [2, 13, 16, 21] },
    // 2: spine
    { name: 'spine', translation: [0, 0.15, 0], children: [3] },
    // 3: chest
    { name: 'chest', translation: [0, 0.15, 0], children: [4, 7, 10] },
    // 4: neck
    { name: 'neck', translation: [0, 0.16, 0], children: [5] },
    // 5: head
    { name: 'head', translation: [0, 0.1, 0], children: [6, 19, 20, 28] },
    // 6: eye.L
    { name: 'eye.L', translation: [-0.08, 0.1, -0.06] },
    // 7: upper_arm.L
    { name: 'upper_arm.L', translation: [-0.15, 0.12, 0], children: [8] },
    // 8: lower_arm.L
    { name: 'lower_arm.L', translation: [-0.2, 0, 0], children: [9] },
    // 9: hand.L
    { name: 'hand.L', translation: [-0.18, 0, 0] },
    // 10: upper_arm.R
    { name: 'upper_arm.R', translation: [0.15, 0.12, 0], children: [11] },
    // 11: lower_arm.R
    { name: 'lower_arm.R', translation: [0.2, 0, 0], children: [12] },
    // 12: hand.R
    { name: 'hand.R', translation: [0.18, 0, 0] },
    // 13: upper_leg.L
    { name: 'upper_leg.L', translation: [-0.1, -0.02, 0], children: [14] },
    // 14: lower_leg.L
    { name: 'lower_leg.L', translation: [0, -0.25, 0], children: [15] },
    // 15: foot.L
    { name: 'foot.L', translation: [0, -0.25, 0] },
    // 16: upper_leg.R
    { name: 'upper_leg.R', translation: [0.1, -0.02, 0], children: [17] },
    // 17: lower_leg.R
    { name: 'lower_leg.R', translation: [0, -0.25, 0], children: [18] },
    // 18: foot.R
    { name: 'foot.R', translation: [0, -0.25, 0] },
    // 19: ear L (dotted)
    { name: '耳朵.L', translation: [-0.14, 0.22, 0.04], children: [29] },
    // 20: ear R (dotted)
    { name: '耳朵.R', translation: [0.14, 0.22, 0.04], children: [30] },
    // 21..26: tail wb..wb.005
    { name: 'wb', translation: [0, -0.04, 0.11], children: [22] },
    { name: 'wb.001', translation: [0, -0.08, 0.03], children: [23] },
    { name: 'wb.002', translation: [0, -0.08, 0.03], children: [24] },
    { name: 'wb.003', translation: [0, -0.06, 0.05], children: [25] },
    { name: 'wb.004', translation: [0, -0.04, 0.05], children: [26] },
    { name: 'wb.005', translation: [0, -0.01, 0.06] },
    // 27: face mesh
    { name: 'face_mesh', mesh: 0 },
    // 28: eye.R (not mapped in humanBones!)
    { name: 'eye.R', translation: [0.08, 0.1, -0.06] },
    // 29: ear L child
    { name: '耳朵.001.L', translation: [-0.06, 0.06, 0.02] },
    // 30: ear R child
    { name: '耳朵.001.R', translation: [0.06, 0.06, 0.02] },
  ];

  const gltf = {
    asset: { version: '2.0' },
    extensionsUsed: ['VRM'],
    scene: 0,
    scenes: [{ nodes: [0] }],
    nodes,
    meshes: [
      {
        name: 'face_mesh',
        primitives: [
          {
            attributes: { POSITION: 0 },
            targets: [{ POSITION: 1 }, { POSITION: 2 }, { POSITION: 3 }],
            material: 0,
          },
        ],
      },
    ],
    materials: [
      {
        name: 'BodyMat',
        pbrMetallicRoughness: { baseColorFactor: [0.1, 0.1, 0.1, 1] },
      },
    ],
    buffers: [{ byteLength }],
    bufferViews: [
      { buffer: 0, byteOffset: 0, byteLength: positions.byteLength },
      { buffer: 0, byteOffset: positions.byteLength, byteLength: morphBlink.byteLength },
      {
        buffer: 0,
        byteOffset: positions.byteLength + morphBlink.byteLength,
        byteLength: morphMouthA.byteLength,
      },
      {
        buffer: 0,
        byteOffset: positions.byteLength + morphBlink.byteLength + morphMouthA.byteLength,
        byteLength: morphUnused.byteLength,
      },
    ],
    accessors: [
      {
        bufferView: 0,
        componentType: 5126,
        count: 3,
        type: 'VEC3',
        min: [-0.4, 0.05, 0],
        max: [0.4, 1.65, 0],
      },
      {
        bufferView: 1,
        componentType: 5126,
        count: 3,
        type: 'VEC3',
        min: [0, -0.05, 0],
        max: [0, 0, 0],
      },
      {
        bufferView: 2,
        componentType: 5126,
        count: 3,
        type: 'VEC3',
        min: [0, 0, 0],
        max: [0, 0.05, 0],
      },
      {
        bufferView: 3,
        componentType: 5126,
        count: 3,
        type: 'VEC3',
        min: [0, 0, 0],
        max: [0.05, 0, 0],
      },
    ],
    extensions: {
      VRM: {
        specVersion: '0.0',
        meta: { title: 'SyntheticXiaoheiVRM', version: '1.0', author: 'Test' },
        humanoid: {
          humanBones: [
            { bone: 'hips', node: 1 },
            { bone: 'spine', node: 2 },
            { bone: 'chest', node: 3 },
            { bone: 'neck', node: 4 },
            { bone: 'head', node: 5 },
            { bone: 'leftEye', node: 6 },
            { bone: 'leftUpperArm', node: 7 },
            { bone: 'leftLowerArm', node: 8 },
            { bone: 'leftHand', node: 9 },
            { bone: 'rightUpperArm', node: 10 },
            { bone: 'rightLowerArm', node: 11 },
            { bone: 'rightHand', node: 12 },
            { bone: 'leftUpperLeg', node: 13 },
            { bone: 'leftLowerLeg', node: 14 },
            { bone: 'leftFoot', node: 15 },
            { bone: 'rightUpperLeg', node: 16 },
            { bone: 'rightLowerLeg', node: 17 },
            { bone: 'rightFoot', node: 18 },
          ],
        },
        firstPerson: {
          firstPersonBone: 5,
          lookAtTypeName: 'Bone',
          lookAtHorizontalInner: {
            curve: [0, 0, 0, 1, 1, 1, 1, 0],
            xRange: 90,
            yRange: 10,
          },
          lookAtHorizontalOuter: {
            curve: [0, 0, 0, 1, 1, 1, 1, 0],
            xRange: 90,
            yRange: 10,
          },
          lookAtVerticalDown: {
            curve: [0, 0, 0, 1, 1, 1, 1, 0],
            xRange: 90,
            yRange: 10,
          },
          lookAtVerticalUp: {
            curve: [0, 0, 0, 1, 1, 1, 1, 0],
            xRange: 90,
            yRange: 10,
          },
        },
        blendShapeMaster: {
          blendShapeGroups: [
            { name: 'Neutral', presetName: 'neutral', binds: [] },
            {
              name: 'A',
              presetName: 'a',
              binds: [{ mesh: 0, index: 1, weight: 100 }],
            },
            { name: 'I', presetName: 'i', binds: [] },
            { name: 'U', presetName: 'u', binds: [] },
            { name: 'E', presetName: 'e', binds: [] },
            { name: 'O', presetName: 'o', binds: [] },
            {
              name: 'Blink',
              presetName: 'blink',
              binds: [{ mesh: 0, index: 0, weight: 100 }],
            },
            { name: 'Joy', presetName: 'joy', binds: [] },
            { name: 'Angry', presetName: 'angry', binds: [] },
            { name: 'Sorrow', presetName: 'sorrow', binds: [] },
            { name: 'Fun', presetName: 'fun', binds: [] },
            { name: 'LookUp', presetName: 'lookup', binds: [] },
            { name: 'LookDown', presetName: 'lookdown', binds: [] },
            { name: 'LookLeft', presetName: 'lookleft', binds: [] },
            { name: 'LookRight', presetName: 'lookright', binds: [] },
            {
              name: 'Blink_L',
              presetName: 'blink_l',
              binds: [{ mesh: 0, index: 1, weight: 100 }],
            },
            { name: 'Blink_R', presetName: 'blink_r', binds: [] },
          ],
        },
        ...(includeSecondaryAnimation
          ? {
              secondaryAnimation: {
                boneGroups: [
                  ...(includeTailSpring
                    ? [
                        {
                          comment: 'tail',
                          stiffiness: 1.2,
                          gravityPower: 0,
                          dragForce: 0.5,
                          hitRadius: 0.02,
                          bones: [21],
                        },
                      ]
                    : []),
                  {
                    comment: 'ears',
                    stiffiness: 4.0,
                    gravityPower: 0,
                    dragForce: 0.8,
                    hitRadius: 0.02,
                    bones: [19, 20],
                  },
                ],
              },
            }
          : {}),
      },
    },
  };

  const jsonRaw = new TextEncoder().encode(JSON.stringify(gltf));
  const jsonPad = (4 - (jsonRaw.byteLength % 4)) % 4;
  const jsonLen = jsonRaw.byteLength + jsonPad;
  const binPad = (4 - (bin.byteLength % 4)) % 4;
  const binLen = bin.byteLength + binPad;
  const totalLen = 12 + 8 + jsonLen + 8 + binLen;

  const out = new Uint8Array(totalLen);
  const view = new DataView(out.buffer);
  view.setUint32(0, 0x46546c67, true);
  view.setUint32(4, 2, true);
  view.setUint32(8, totalLen, true);
  view.setUint32(12, jsonLen, true);
  view.setUint32(16, 0x4e4f534a, true);
  out.set(jsonRaw, 20);
  out.fill(0x20, 20 + jsonRaw.byteLength, 20 + jsonLen);

  const binHeader = 20 + jsonLen;
  view.setUint32(binHeader, binLen, true);
  view.setUint32(binHeader + 4, 0x004e4942, true);
  out.set(bin, binHeader + 8);
  return out.buffer;
}

afterEach(() => {
  vi.restoreAllMocks();
  if (originalCreateObjectURL === undefined) {
    delete (URL as unknown as { createObjectURL?: unknown }).createObjectURL;
  } else {
    Object.defineProperty(URL, 'createObjectURL', {
      configurable: true,
      writable: true,
      value: originalCreateObjectURL,
    });
  }
  if (originalRevokeObjectURL === undefined) {
    delete (URL as unknown as { revokeObjectURL?: unknown }).revokeObjectURL;
  } else {
    Object.defineProperty(URL, 'revokeObjectURL', {
      configurable: true,
      writable: true,
      value: originalRevokeObjectURL,
    });
  }
});

describe('mapEyeStyleToVrmBlink', () => {
  it('returns closed-eye blink weights for happy_squint, sleepy, and half_lidded, and 0 for open styles', () => {
    expect(mapEyeStyleToVrmBlink('happy_squint')).toBeGreaterThanOrEqual(0.8);
    expect(mapEyeStyleToVrmBlink('happy_squint')).toBeLessThanOrEqual(1);
    expect(mapEyeStyleToVrmBlink('sleepy')).toBeGreaterThanOrEqual(0.6);
    expect(mapEyeStyleToVrmBlink('sleepy')).toBeLessThanOrEqual(1);
    expect(mapEyeStyleToVrmBlink('half_lidded')).toBeGreaterThan(0.2);
    expect(mapEyeStyleToVrmBlink('half_lidded')).toBeLessThan(0.7);

    for (const openStyle of ['normal', 'star', 'shock', 'dizzy'] as const) {
      expect(mapEyeStyleToVrmBlink(openStyle)).toBe(0);
    }
  });
});

describe('loadVrmRig', () => {
  it('rejects cleanly when given an empty or corrupt VRM buffer', async () => {
    await expect(loadVrmRig(new ArrayBuffer(0), 'black')).rejects.toThrow();
    await expect(loadVrmRig(new ArrayBuffer(16), 'white')).rejects.toThrow();
  });

  it('normalizes height (0.99), grounds min.y=0, and drives ONLY blink and aa/a expressions', async () => {
    const setValueSpy = vi.spyOn(VRMExpressionManager.prototype, 'setValue');
    const adapter = await loadVrmRig(createSyntheticVrm0Buffer(), 'black');
    expect(adapter.kind).toBe('humanoid');
    expect(adapter.root).toBeInstanceOf(THREE.Group);

    const bounds = adapter.getWorldBounds();
    const size = new THREE.Vector3();
    bounds.getSize(size);
    expect(Math.abs(bounds.min.y)).toBeLessThan(1e-3);
    expect(Math.abs(size.y - 0.99)).toBeLessThan(1e-3);

    const mesh = adapter.root.getObjectByName('face_mesh') as THREE.Mesh;
    expect(mesh).toBeDefined();

    // Inspect all VRMExpression nodes created inside vrm.scene to confirm forbidden ones stay weight 0
    const expressions: Array<{ expressionName: string; weight: number }> = [];
    adapter.root.traverse((obj) => {
      if (obj.type === 'VRMExpression') {
        expressions.push(obj as unknown as { expressionName: string; weight: number });
      }
    });
    expect(expressions.length).toBeGreaterThan(0);

    for (const style of ALL_EYE_STYLES) {
      adapter.applyPose(createPose({ eye: style }));
      adapter.update(0.016);

      for (const expr of expressions) {
        if (FORBIDDEN_VRM_EXPRESSION_NAMES.has(expr.expressionName)) {
          expect(expr.weight).toBe(0);
        }
      }
      // Unused morph slot (index 2) must never be driven
      expect(mesh.morphTargetInfluences![2]).toBe(0);
    }

    // Verify setValue was NEVER called with any forbidden/empty preset
    const calledNames = new Set(setValueSpy.mock.calls.map(([name]) => String(name)));
    for (const called of calledNames) {
      expect(['blink', 'aa', 'a']).toContain(called);
      expect(FORBIDDEN_VRM_EXPRESSION_NAMES.has(called)).toBe(false);
    }

    // Verify happy_squint closes Blink morph target [0] without triggering mouth A [1]
    adapter.applyPose(createPose({ eye: 'happy_squint' }));
    // 眼皮约 0.2 秒眯上（不再一帧之内啪地闭上）
    adapter.update(0.016);
    expect(mesh.morphTargetInfluences![0]).toBeLessThan(0.8);
    for (let i = 0; i < 18; i++) adapter.update(1 / 60);
    expect(mesh.morphTargetInfluences![0]).toBeGreaterThanOrEqual(0.8);
    expect(mesh.morphTargetInfluences![1]).toBe(0);

    adapter.dispose();
  });

  it('modulates mouth A in [0, 0.85] during setSpeechActive(true) and decays smoothly to 0 when stopped', async () => {
    const adapter = await loadVrmRig(createSyntheticVrm0Buffer(), 'white');
    const mesh = adapter.root.getObjectByName('face_mesh') as THREE.Mesh;

    adapter.setSpeechActive(true);
    const activeWeights: number[] = [];
    for (let i = 0; i < 30; i++) {
      adapter.update(1 / 30);
      const mouthWeight = mesh.morphTargetInfluences![1];
      expect(mouthWeight).toBeGreaterThanOrEqual(0);
      expect(mouthWeight).toBeLessThanOrEqual(0.85 + 1e-6);
      activeWeights.push(mouthWeight);
    }

    const maxWeight = Math.max(...activeWeights);
    const minAfterRamp = Math.min(...activeWeights.slice(4));
    expect(maxWeight).toBeGreaterThan(0.3);
    expect(maxWeight - minAfterRamp).toBeGreaterThan(0.15);

    // Ensure non-zero before stopping so decay is meaningfully verified
    while (mesh.morphTargetInfluences![1] < 0.25) {
      adapter.update(1 / 30);
    }
    const weightBeforeStop = mesh.morphTargetInfluences![1];

    adapter.setSpeechActive(false);
    adapter.update(0.016);
    const weightAfterOneTick = mesh.morphTargetInfluences![1];
    expect(weightAfterOneTick).toBeLessThan(weightBeforeStop);
    expect(weightAfterOneTick).toBeGreaterThan(0.05);

    // Calling applyPose or setBaseAnim mid-decay must not snap mouth weight to 0
    adapter.applyPose(createPose({ head_yaw: 10 }));
    expect(mesh.morphTargetInfluences![1]).toBeCloseTo(weightAfterOneTick, 5);

    for (let i = 0; i < 40; i++) {
      adapter.update(0.03);
    }
    expect(mesh.morphTargetInfluences![1]).toBe(0);

    adapter.dispose();
  });

  it('pairs leftEye (eye.L) with sanitized eye.R (eyeR) for synchronized setGazeTarget', async () => {
    const adapter = await loadVrmRig(createSyntheticVrm0Buffer(), 'black');
    const eyeL = adapter.root.getObjectByName('eyeL')!;
    const eyeR = adapter.root.getObjectByName('eyeR')!;
    expect(eyeL).toBeDefined();
    expect(eyeR).toBeDefined();

    const restL = eyeL.quaternion.clone();
    const restR = eyeR.quaternion.clone();

    adapter.setGazeTarget(0.85, -0.5);
    const angleLImmediate = eyeL.quaternion.angleTo(restL);
    const angleRImmediate = eyeR.quaternion.angleTo(restR);
    expect(angleLImmediate).toBeGreaterThan(0.05);
    expect(angleRImmediate).toBeCloseTo(angleLImmediate, 4);

    // Must remain synchronized across update() without VRMLookAt overwriting leftEye
    adapter.update(0.016);
    const angleLAfterUpdate = eyeL.quaternion.angleTo(restL);
    const angleRAfterUpdate = eyeR.quaternion.angleTo(restR);
    expect(angleLAfterUpdate).toBeCloseTo(angleLImmediate, 4);
    expect(angleRAfterUpdate).toBeCloseTo(angleLAfterUpdate, 4);

    // NaN / out-of-range inputs are safely clamped
    adapter.setGazeTarget(Number.NaN, Number.POSITIVE_INFINITY);
    adapter.update(0.016);
    expect(Number.isFinite(eyeL.quaternion.x)).toBe(true);
    expect(Number.isFinite(eyeR.quaternion.x)).toBe(true);

    adapter.dispose();
  });

  it('applies natural non-T-pose idle arms, bent sit legs, sleep blink=1, and drift-free ear/tail poses', async () => {
    const adapter = await loadVrmRig(createSyntheticVrm0Buffer(), 'black');

    const upperArmL = adapter.root.getObjectByName('upper_armL')!;
    const upperArmR = adapter.root.getObjectByName('upper_armR')!;
    const upperLegL = adapter.root.getObjectByName('upper_legL')!;
    const lowerLegL = adapter.root.getObjectByName('lower_legL')!;
    const head = adapter.root.getObjectByName('head')!;
    const earL = adapter.root.getObjectByName('耳朵L')!;
    const earR = adapter.root.getObjectByName('耳朵R')!;
    const wb = adapter.root.getObjectByName('wb')!;
    const wb005 = adapter.root.getObjectByName('wb005')!;
    const mesh = adapter.root.getObjectByName('face_mesh') as THREE.Mesh;

    const identity = new THREE.Quaternion();

    // Idle must relax arms away from 0-degree T-pose
    adapter.setBaseAnim('idle');
    adapter.update(0.016);
    expect(upperArmL.quaternion.angleTo(identity)).toBeGreaterThan(0.7);
    expect(upperArmR.quaternion.angleTo(identity)).toBeGreaterThan(0.7);

    // Sit must bend thighs and knees (~80-90 deg)
    adapter.setBaseAnim('sit');
    adapter.update(0.016);
    expect(upperLegL.quaternion.angleTo(identity)).toBeLessThan(0.6);
    // 坐下放慢到约 0.8 秒，看得清弯腿落座
    for (let i = 0; i < 55; i++) adapter.update(1 / 60);
    expect(upperLegL.quaternion.angleTo(identity)).toBeGreaterThan(1.0);
    expect(lowerLegL.quaternion.angleTo(identity)).toBeGreaterThan(1.0);

    // Sleep must bow head and close the eyes: first drowsy half-closed, fully shut within ~2.5 s
    adapter.setBaseAnim('sleep');
    for (let i = 0; i < 30; i++) adapter.update(1 / 60);
    expect(head.quaternion.angleTo(identity)).toBeGreaterThan(0.15);
    expect(mesh.morphTargetInfluences![0]).toBeGreaterThan(0.4);
    expect(mesh.morphTargetInfluences![0]).toBeLessThan(0.75);
    for (let i = 0; i < 150; i++) adapter.update(1 / 60);
    expect(mesh.morphTargetInfluences![0]).toBe(1);

    // Walk / stretch stay finite and grounded
    for (const anim of ['walk', 'stretch'] as const) {
      adapter.setBaseAnim(anim);
      adapter.update(0.016);
      const b = adapter.getWorldBounds();
      expect(Number.isFinite(b.min.y)).toBe(true);
    }

    // Apply ear & tail pose repeatedly without drift
    adapter.setBaseAnim('idle');
    adapter.applyPose(
      createPose({
        ears: 'airplane_angry',
        head_yaw: 25,
        head_pitch: 15,
        spine_arch: 0.5,
        tail_speed: 2.5,
      })
    );
    adapter.update(0.016);
    const earLAngle1 = earL.quaternion.angleTo(identity);
    const earRAngle1 = earR.quaternion.angleTo(identity);
    expect(earLAngle1).toBeGreaterThan(0.2);
    expect(earRAngle1).toBeGreaterThan(0.2);

    for (let i = 0; i < 30; i++) {
      adapter.update(1 / 60);
    }
    expect(earL.quaternion.angleTo(identity)).toBeLessThan(1.5);
    expect(wb.quaternion.angleTo(identity)).toBeGreaterThan(0.005);
    expect(wb005.quaternion.angleTo(identity)).toBeGreaterThan(0.005);

    // Returning to neutral pose restores ears promptly
    adapter.applyPose(createPose({ ears: 'neutral', tail_speed: 1 }));
    for (let i = 0; i < 10; i++) {
      adapter.update(0.05);
    }
    // 待机时耳朵会随机抖一下（几百毫秒），所以看接下来一秒里最贴近原位的那一刻
    let restAngle = earL.quaternion.angleTo(identity);
    for (let i = 0; i < 20; i++) {
      adapter.update(0.05);
      restAngle = Math.min(restAngle, earL.quaternion.angleTo(identity));
    }
    expect(restAngle).toBeLessThan(0.25);

    // NaN/negative dt and post-dispose calls remain safe no-ops
    adapter.update(Number.NaN);
    adapter.update(-0.5);
    adapter.dispose();
    adapter.update(0.016);
    adapter.setBaseAnim('sit');
    adapter.applyPose(createPose());
    adapter.setGazeTarget(0.5, 0.5);
    adapter.setSpeechActive(true);
  });

  it('does not accumulate cross-frame drift on un-sprung extraBones (ears, ear tips, and tail segments)', async () => {
    // Case 1: Model has NO secondaryAnimation at all (all extraBones are un-sprung)
    const unsprungAdapter = await loadVrmRig(
      createSyntheticVrm0Buffer({ includeSecondaryAnimation: false }),
      'black'
    );

    const earL = unsprungAdapter.root.getObjectByName('耳朵L')!;
    const earLeftTip = unsprungAdapter.root.getObjectByName('耳朵001L')!;
    const earR = unsprungAdapter.root.getObjectByName('耳朵R')!;
    const earRightTip = unsprungAdapter.root.getObjectByName('耳朵001R')!;
    const wb = unsprungAdapter.root.getObjectByName('wb')!;
    const wb005 = unsprungAdapter.root.getObjectByName('wb005')!;
    const identity = new THREE.Quaternion();

    unsprungAdapter.applyPose(
      createPose({
        ears: 'airplane_angry',
        tail_speed: 2.0,
      })
    );
    unsprungAdapter.update(1 / 60);

    const earLAngleTick1 = earL.quaternion.angleTo(identity);
    const earLTipAngleTick1 = earLeftTip.quaternion.angleTo(identity);
    const earRAngleTick1 = earR.quaternion.angleTo(identity);
    const earRTipAngleTick1 = earRightTip.quaternion.angleTo(identity);

    expect(earLAngleTick1).toBeGreaterThan(0.2);
    expect(earLTipAngleTick1).toBeGreaterThan(0.05);
    expect(earRAngleTick1).toBeGreaterThan(0.2);
    expect(earRTipAngleTick1).toBeGreaterThan(0.05);

    for (let i = 0; i < 60; i++) {
      unsprungAdapter.update(1 / 60);
      // 尾巴根部固定往一侧弯约 0.8 弧度（正面也能看到尾巴尖），加上摆动也不会越转越多
      expect(wb.quaternion.angleTo(identity)).toBeLessThan(1.1);
      expect(wb005.quaternion.angleTo(identity)).toBeLessThan(0.75);
    }

    // Constant ear preset must hold exact same angle after 61 frames (zero accumulation)
    expect(earL.quaternion.angleTo(identity)).toBeCloseTo(earLAngleTick1, 5);
    expect(earLeftTip.quaternion.angleTo(identity)).toBeCloseTo(earLTipAngleTick1, 5);
    expect(earR.quaternion.angleTo(identity)).toBeCloseTo(earRAngleTick1, 5);
    expect(earRightTip.quaternion.angleTo(identity)).toBeCloseTo(earRTipAngleTick1, 5);

    // Switching back to neutral must cleanly return un-sprung ear & tip bones to rest
    unsprungAdapter.applyPose(createPose({ ears: 'neutral', tail_speed: 1 }));
    unsprungAdapter.update(1 / 60);
    expect(earL.quaternion.angleTo(identity)).toBeLessThan(1e-5);
    expect(earLeftTip.quaternion.angleTo(identity)).toBeLessThan(1e-5);
    expect(earR.quaternion.angleTo(identity)).toBeLessThan(1e-5);
    expect(earRightTip.quaternion.angleTo(identity)).toBeLessThan(1e-5);
    unsprungAdapter.dispose();

    // Case 2: Partial secondaryAnimation (ears sprung, tail wb..wb005 un-sprung)
    const partialAdapter = await loadVrmRig(
      createSyntheticVrm0Buffer({ includeSecondaryAnimation: true, includeTailSpring: false }),
      'white'
    );
    const partialWb = partialAdapter.root.getObjectByName('wb')!;
    const partialWb005 = partialAdapter.root.getObjectByName('wb005')!;

    partialAdapter.applyPose(createPose({ tail_speed: 3.0 }));
    for (let i = 0; i < 60; i++) {
      partialAdapter.update(1 / 60);
      expect(partialWb.quaternion.angleTo(identity)).toBeLessThan(1.1);
      expect(partialWb005.quaternion.angleTo(identity)).toBeLessThan(0.75);
    }
    partialAdapter.dispose();
  });

  it('alternates opposite thighs and knees through a complete walk cycle', async () => {
    const rig = await loadVrmRig(createSyntheticVrm0Buffer(), 'black');
    const left = rig.root.getObjectByName('upper_legL')!;
    const right = rig.root.getObjectByName('upper_legR')!;
    const knee = rig.root.getObjectByName('lower_legL')!;
    const ankle = rig.root.getObjectByName('footL')!;
    rig.setBaseAnim('walk');
    const values: number[][] = [[], [], [], []];
    for (let i = 0; i < 90; i++) {
      rig.update(1 / 30);
      [left, right, knee, ankle].forEach((bone, j) => values[j].push(bone.rotation.x));
    }
    for (const [a, b] of [[0, 1], [1, 0]]) {
      expect(values[a].some((v, i) => v > 0.25 && values[b][i] < -0.2)).toBe(true);
    }
    expect(Math.max(...values[2]) - Math.min(...values[2])).toBeGreaterThan(0.35);
    expect(Math.max(...values[3]) - Math.min(...values[3])).toBeGreaterThan(0.1);
    rig.dispose();
  });

  it('calls VRMUtils.deepDispose cleanly and makes dispose() idempotent', async () => {
    const deepDisposeSpy = vi.spyOn(VRMUtils, 'deepDispose');
    const adapter = await loadVrmRig(createSyntheticVrm0Buffer(), 'black');
    const mesh = adapter.root.getObjectByName('face_mesh') as THREE.Mesh;
    const geomSpy = vi.spyOn(mesh.geometry, 'dispose');
    const mat = mesh.material as THREE.Material;
    const matSpy = vi.spyOn(mat, 'dispose');

    adapter.dispose();
    adapter.dispose();

    expect(deepDisposeSpy).toHaveBeenCalledTimes(1);
    expect(geomSpy).toHaveBeenCalledTimes(1);
    expect(matSpy).toHaveBeenCalledTimes(1);
  });

  it('loads real public/models/xiaohei-black.vrm and xiaohei-white.vrm safely', async () => {
    stubImageLoaderForHeadlessJsdom();

    for (const [filename, variant] of [
      ['xiaohei-black.vrm', 'black'],
      ['xiaohei-white.vrm', 'white'],
    ] as const) {
      const adapter = await loadVrmRig(readRealVrm(filename), variant);
      expect(adapter.kind).toBe('humanoid');

      const bounds = adapter.getWorldBounds();
      const size = new THREE.Vector3();
      bounds.getSize(size);
      expect(Math.abs(bounds.min.y)).toBeLessThan(1e-2);
      expect(Math.abs(size.y - 0.99)).toBeLessThan(1e-2);

      const eyeL = adapter.root.getObjectByName('eyeL')!;
      const eyeR = adapter.root.getObjectByName('eyeR')!;
      const earL = adapter.root.getObjectByName('耳朵L')!;
      const wb = adapter.root.getObjectByName('wb')!;
      const upperArmL = adapter.root.getObjectByName('upper_armL')!;
      const upperLegL = adapter.root.getObjectByName('upper_legL')!;
      const lowerLegL = adapter.root.getObjectByName('lower_legL')!;
      const faceMesh = adapter.root.getObjectByName('平面036baked') as THREE.Mesh;

      expect(eyeL).toBeDefined();
      expect(eyeR).toBeDefined();
      expect(earL).toBeDefined();
      expect(wb).toBeDefined();
      expect(faceMesh).toBeDefined();

      // Gaze pairs eyeL and eyeR cleanly
      const restL = eyeL.quaternion.clone();
      const restR = eyeR.quaternion.clone();
      adapter.setGazeTarget(0.8, 0.4);
      adapter.update(0.016);
      expect(eyeL.quaternion.angleTo(restL)).toBeGreaterThan(0.05);
      expect(eyeR.quaternion.angleTo(restR)).toBeCloseTo(eyeL.quaternion.angleTo(restL), 4);

      // Idle relaxes upper arm
      const identity = new THREE.Quaternion();
      expect(upperArmL.quaternion.angleTo(identity)).toBeGreaterThan(0.7);

      // Speech modulates real mouth morph (index 2 on 平面036baked)
      adapter.setSpeechActive(true);
      let maxMouth = 0;
      for (let i = 0; i < 15; i++) {
        adapter.update(1 / 30);
        maxMouth = Math.max(maxMouth, faceMesh.morphTargetInfluences![2]);
        expect(faceMesh.morphTargetInfluences![2]).toBeLessThanOrEqual(0.85 + 1e-6);
      }
      expect(maxMouth).toBeGreaterThan(0.2);

      // The waved hand rises over its elbow while the other arm remains relaxed.
      const rightHand = adapter.root.getObjectByName('handR')!;
      const leftHand = adapter.root.getObjectByName('handL')!;
      const rightElbow = adapter.root.getObjectByName('lower_armR')!;
      const leftElbow = adapter.root.getObjectByName('lower_armL')!;
      const shoulder = adapter.root.getObjectByName('shoulderR')!;
      const shoulderRest = shoulder.quaternion.clone();
      const armRest = upperArmL.quaternion.clone();
      const rightArm = adapter.root.getObjectByName('upper_armR')!;
      const rightArmRest = rightArm.quaternion.clone();
      adapter.applyPose(createPose({ right_arm: 'wave' }));
      adapter.update(1 / 60);
      expect(rightArm.quaternion.angleTo(rightArmRest)).toBeLessThan(0.6);
      for (let i = 0; i < 30; i++) adapter.update(1 / 60);
      const worldY = (bone: THREE.Object3D) => bone.getWorldPosition(new THREE.Vector3()).y;
      expect(worldY(rightHand)).toBeGreaterThan(worldY(rightElbow) + 0.04);
      expect(worldY(leftHand)).toBeLessThan(worldY(leftElbow) - 0.04);
      expect(shoulder.quaternion.angleTo(shoulderRest)).toBeGreaterThan(0.05);
      expect(upperArmL.quaternion.angleTo(armRest)).toBeLessThan(0.15);
      const handPhase = rightHand.quaternion.clone();
      for (let i = 0; i < 10; i++) adapter.update(1 / 60);
      expect(rightHand.quaternion.angleTo(handPhase)).toBeGreaterThan(0.06);
      adapter.applyPose(createPose());

      // Sit bends legs, sleep closes eyes
      adapter.setBaseAnim('sit');
      for (let i = 0; i < 55; i++) adapter.update(1 / 60);
      expect(upperLegL.quaternion.angleTo(identity)).toBeGreaterThan(1.0);
      expect(lowerLegL.quaternion.angleTo(identity)).toBeGreaterThan(1.0);

      adapter.setBaseAnim('sleep');
      for (let i = 0; i < 180; i++) adapter.update(1 / 60);
      expect(faceMesh.morphTargetInfluences![0]).toBe(1);

      // Ears & tail update matrices even with matrixAutoUpdate=false on SpringBone joints
      adapter.setBaseAnim('idle');
      adapter.applyPose(createPose({ ears: 'airplane_angry', tail_speed: 2.0 }));
      adapter.update(0.016);
      expect(earL.quaternion.angleTo(identity)).toBeGreaterThan(0.2);
      expect(wb.quaternion.angleTo(identity)).toBeGreaterThan(0.001);

      adapter.dispose();
    }
  });

  it('seats both real VRMs onto the actual chair or window and cancels an unsupported sit', async () => {
    stubImageLoaderForHeadlessJsdom();
    const frame = { progress: 0, airSpeed: 0, impact: 0, facing: 1 };
    for (const variant of ['black', 'white'] as const) {
      const rig = await loadVrmRig(readRealVrm(`xiaohei-${variant}.vrm`), variant, {
        chairBuffer: readRealVrm('xiaohei-chair.glb'),
      });
      const chair = rig.root.getObjectByName('xiaohei-chair')!;
      const hips = rig.root.getObjectByName('hips')!;
      const thigh = rig.root.getObjectByName('upper_legL')!;
      const y = () => hips.getWorldPosition(new THREE.Vector3()).y;
      const frames = (count: number) => { for (let i=0; i<count; i++) rig.update(1 / 60); };
      rig.setDesktopMotion!({ ...frame, seatSupport: null });
      rig.setBaseAnim('sit');
      frames(60);
      expect(chair.visible).toBe(false);
      const standing = y();
      expect(thigh.quaternion.angleTo(new THREE.Quaternion())).toBeLessThan(0.18);

      rig.setDesktopMotion!({ ...frame, seatSupport: 'floor' });
      rig.update(1 / 60);
      expect(Math.abs(y() - standing)).toBeLessThan(0.015);
      frames(54);
      expect(chair.visible).toBe(true);
      const cushion = chair.children.find(part => part.name.includes('cushion'))!;
      const seatY = new THREE.Box3().setFromObject(cushion).max.y;
      const local = (name: string) => rig.root.worldToLocal(
        rig.root.getObjectByName(name)!.getWorldPosition(new THREE.Vector3())
      );
      const chairFront = chair.children.reduce((z, part) => {
        if (!(part instanceof THREE.Mesh)) return z;
        part.geometry.computeBoundingBox();
        return Math.max(z, part.position.z + (part.geometry?.boundingBox?.max.z ?? -Infinity));
      }, -Infinity) * chair.scale.z;
      expect(local('hips').z).toBeLessThan(chairFront - 0.040);
      function weightedMeshVertices(bones: Set<string>): THREE.Vector3[] {
        rig.root.updateMatrixWorld(true);
        const positions: THREE.Vector3[] = [];
        const indices = new THREE.Vector4();
        const weights = new THREE.Vector4();
        rig.root.traverse(mesh => {
          if (!(mesh instanceof THREE.SkinnedMesh)) return;
          const { skinIndex, skinWeight } = mesh.geometry.attributes;
          if (!skinIndex || !skinWeight) return;
          for (let i = 0; i < skinIndex.count; i++) {
            indices.fromBufferAttribute(skinIndex, i);
            weights.fromBufferAttribute(skinWeight, i);
            let weight = 0;
            for (let j = 0; j < 4; j++) {
              const bone = mesh.skeleton.bones[indices.getComponent(j)];
              if (bone && bones.has(bone.name)) weight += weights.getComponent(j);
            }
            if (weight < 0.8) continue;
            positions.push(rig.root.worldToLocal(mesh.localToWorld(mesh.getVertexPosition(i, new THREE.Vector3()))));
          }
        });
        return positions;
      }
      const feet = weightedMeshVertices(new Set(['footL', 'footR'])).filter(point => point.y < seatY - 0.02);
      expect(feet.length).toBeGreaterThan(50);
      expect(Math.min(...feet.map(point => point.z))).toBeGreaterThan(chairFront);
      for (const suffix of ['L', 'R']) {
        expect(local('lower_leg' + suffix).z).toBeGreaterThan(chairFront + 0.05);
        expect(local('foot' + suffix).z).toBeGreaterThan(chairFront + 0.025);
      }
      expect(y() - seatY).toBeCloseTo(0.031, 2);
      expect(new THREE.Box3().setFromObject(chair).min.y).toBeCloseTo(0, 5);
      expect(thigh.quaternion.angleTo(new THREE.Quaternion())).toBeGreaterThan(1.25);

      rig.setDesktopMotion!({ ...frame, seatSupport: 'window' });
      frames(54);
      expect(chair.visible).toBe(false);
      const screen = rig.root.getObjectByName('window-seat-occlusion')! as THREE.Mesh<THREE.PlaneGeometry, THREE.MeshBasicMaterial>;
      expect(screen.visible).toBe(true);
      expect(screen.material.colorWrite).toBe(false);
      expect(screen.material.depthWrite).toBe(true);
      expect(local('hips').z).toBeLessThan(-0.03);
      expect(local('footL').z).toBeGreaterThan(0.02);
      const tailNames = new Set(['wb', 'wb001', 'wb002', 'wb003', 'wb004', 'wb005']);
      for (const name of tailNames) {
        const point = local(name);
        expect(point.y).toBeLessThan(-0.02);
        expect(point.z).toBeLessThan(-0.04);
      }
      const tail = weightedMeshVertices(tailNames);
      expect(tail.length).toBeGreaterThan(50);
      expect(Math.max(...tail.map(point => point.y))).toBeLessThan(0);
      expect(Math.max(...tail.map(point => point.z))).toBeLessThan(0);
      expect(y()).toBeCloseTo(0.031, 2);

      const atEdge = y();
      rig.setDesktopMotion!({ ...frame, seatSupport: null, airSpeed: 0.2 });
      rig.setBaseAnim('fall');
      rig.update(1 / 60);
      expect(Math.abs(y() - atEdge)).toBeLessThan(0.025);
      expect(chair.visible).toBe(false);
      expect(screen.visible).toBe(false);
      rig.setDesktopMotion!({ ...frame, seatSupport: null, impact: 0.85 });
      rig.setBaseAnim('stumble');
      frames(62);
      expect(y()).toBeCloseTo(standing, 1);
      rig.dispose();
    }
  });

  it('aligns VRM 0.x world-space head_pitch, head_roll, head_yaw, and spine_arch directions with paired gaze', async () => {
    const getWorldVector = (
      obj: THREE.Object3D,
      localDir: THREE.Vector3
    ): THREE.Vector3 => {
      obj.updateWorldMatrix(true, false);
      const q = new THREE.Quaternion();
      obj.getWorldQuaternion(q);
      return localDir.clone().applyQuaternion(q).normalize();
    };

    const vrmAdapter = await loadVrmRig(createSyntheticVrm0Buffer(), 'black');

    const vrmHead = vrmAdapter.root.getObjectByName('head')!;
    const vrmSpine = vrmAdapter.root.getObjectByName('spine')!;
    const vrmChest = vrmAdapter.root.getObjectByName('chest')!;
    const vrmEyeL = vrmAdapter.root.getObjectByName('eyeL')!;

    // 1. Cursor UP (ny > 0 -> head_pitch < 0, gazeY > 0): eyeL & head both tilt upward (+Y in world)
    vrmAdapter.setGazeTarget(0, 1);
    const eyeUpWorldForward = getWorldVector(vrmEyeL, new THREE.Vector3(0, 0, -1));
    expect(eyeUpWorldForward.y).toBeGreaterThan(0.05);

    vrmAdapter.applyPose(createPose({ head_pitch: -16 }));
    const vrmHeadUpForward = getWorldVector(vrmHead, new THREE.Vector3(0, 0, -1));
    expect(vrmHeadUpForward.y).toBeGreaterThan(0.1);
    expect(Math.sign(vrmHeadUpForward.y)).toBe(Math.sign(eyeUpWorldForward.y));

    // 2. Cursor RIGHT (nx > 0 -> head_yaw > 0, gazeX > 0): eyeL & head both turn viewer-right (+X in world)
    vrmAdapter.setGazeTarget(1, 0);
    const eyeRightWorldForward = getWorldVector(vrmEyeL, new THREE.Vector3(0, 0, -1));
    expect(eyeRightWorldForward.x).toBeGreaterThan(0.05);

    vrmAdapter.applyPose(createPose({ head_yaw: 24 }));
    const vrmHeadRightForward = getWorldVector(vrmHead, new THREE.Vector3(0, 0, -1));
    expect(vrmHeadRightForward.x).toBeGreaterThan(0.1);
    expect(Math.sign(vrmHeadRightForward.x)).toBe(Math.sign(eyeRightWorldForward.x));

    // 3. Head roll (head_roll < 0 during rightward drag): top of head tilts viewer-right (+X in world)
    vrmAdapter.applyPose(createPose({ head_roll: -20 }));
    const vrmHeadRollUp = getWorldVector(vrmHead, new THREE.Vector3(0, 1, 0));
    expect(vrmHeadRollUp.x).toBeGreaterThan(0.1);

    // 4. Spine arch (spine_arch > 0): matches world X-rotation sign (up vector tilts +Z in world)
    vrmAdapter.applyPose(createPose({ spine_arch: 0.85 }));
    const vrmSpineUp = getWorldVector(vrmSpine, new THREE.Vector3(0, 1, 0));
    const vrmChestUp = getWorldVector(vrmChest, new THREE.Vector3(0, 1, 0));
    expect(vrmSpineUp.z).toBeGreaterThan(0.05);
    expect(vrmChestUp.z).toBeGreaterThan(0.1);

    vrmAdapter.dispose();
  });

  it('plays and cross-fades real public/animations VRMA clips on both VRM rigs without touching forbidden expressions', async () => {
    stubImageLoaderForHeadlessJsdom();
    const setValueSpy = vi.spyOn(VRMExpressionManager.prototype, 'setValue');

    const vrmaBuffers = {
      idle: readRealVrma('idle.vrma'),
      walk: readRealVrma('walk.vrma'),
      thinking: readRealVrma('thinking.vrma'),
      dance_step: readRealVrma('dance_step.vrma'),
      greet: readRealVrma('greet.vrma'),
    };
    const chairBuffer = readRealVrm('xiaohei-chair.glb');

    for (const [variant, modelFile] of [
      ['black', 'xiaohei-black.vrm'],
      ['white', 'xiaohei-white.vrm'],
    ] as const) {
      const rig = await loadVrmRig(readRealVrm(modelFile), variant, {
        chairBuffer,
        vrmaBuffers,
      });

      expect(rig.getActiveClip?.()).toBe('idle');

      // 触发未知片段应被安全拒绝
      expect(rig.playClip?.('nonexistent_clip')).toBe(false);

      // 点播舞蹈 VRMA 片段，并验证顶层眼神/姿态叠加与骨骼有限性
      expect(rig.playClip?.('dance_step', { loop: true })).toBe(true);
      rig.applyPose(createPose({ head_yaw: 18, ears: 'twitch', eye: 'happy_squint' }));
      rig.setGazeTarget(0.8, 0.35);
      for (let i = 0; i < 30; i++) {
        rig.update(1 / 60);
      }
      expect(rig.getActiveClip?.()).toBe('dance_step');

      const eyeL = rig.root.getObjectByName('eyeL')!;
      const eyeR = rig.root.getObjectByName('eyeR')!;
      expect(eyeR.quaternion.angleTo(eyeL.quaternion)).toBeLessThan(0.01);

      const bounds = rig.getWorldBounds();
      expect(Number.isFinite(bounds.min.y)).toBe(true);
      expect(Number.isFinite(bounds.max.y)).toBe(true);
      expect(bounds.min.y).toBeGreaterThan(-0.08);
      expect(bounds.min.y).toBeLessThan(0.08);

      // 切到 thinking 持续思考态
      rig.stopClip?.();
      rig.setBaseAnim('thinking');
      for (let i = 0; i < 20; i++) {
        rig.update(1 / 60);
      }
      // 思考改用程序化“托腮”姿势，不再播双手抱胸的 thinking 动捕
      expect(rig.getActiveClip?.()).toBeNull();

      // 切回行走态，验证原生步进进度驱动混合不报错且双脚接地
      rig.setBaseAnim('walk');
      rig.setDesktopMotion?.({
        progress: 10,
        seatSupport: null,
        airSpeed: 0,
        impact: 0,
        facing: 1,
      });
      rig.setDesktopMotion?.({
        progress: 50,
        seatSupport: null,
        airSpeed: 0,
        impact: 0,
        facing: 1,
      });
      for (let i = 0; i < 20; i++) {
        rig.update(1 / 60);
      }
      expect(rig.getActiveClip?.()).toBe('walk');

      // 切换到 sit 物理阶段时应退出 VRMA 并平滑启用椅子遮罩物理坐姿
      rig.setDesktopMotion?.({
        progress: 50,
        seatSupport: 'floor',
        airSpeed: 0,
        impact: 0,
        facing: 1,
      });
      rig.setBaseAnim('sit');
      for (let i = 0; i < 45; i++) {
        rig.update(1 / 60);
      }
      expect(rig.root.getObjectByName('xiaohei-chair')!.visible).toBe(true);
      expect(rig.getActiveClip?.()).toBeNull();

      // 严格校验全程只操作 safe 的 blink/aa/a，绝未触碰空绑定表情预设
      const writtenExprs = setValueSpy.mock.calls.map(([name]) => String(name).toLowerCase());
      for (const expr of writtenExprs) {
        expect(FORBIDDEN_VRM_EXPRESSION_NAMES.has(expr)).toBe(false);
      }

      rig.dispose();
    }
  });

  it('smoothly damps limb transitions without sudden frame-to-frame jerks across pose and clip switches', async () => {
    const vrmBuffer = createSyntheticVrm0Buffer();
    const rig = await loadVrmRig(vrmBuffer, 'black');
    const upperArm = rig.root.getObjectByName('leftUpperArm');
    const upperLeg = rig.root.getObjectByName('leftUpperLeg');

    rig.update(1 / 60);
    const prevArmQ = upperArm?.quaternion.clone();

    // 突变输入极限手势与姿态，单帧阻尼输出应循序渐进过渡而不产生瞬时极大阶跃跳变
    rig.setBaseAnim('walk');
    rig.applyPose({
      head_yaw: 0,
      head_pitch: 0,
      head_roll: 0,
      ears: 'neutral',
      spine_arch: 0,
      tail_speed: 1,
      eye: 'normal',
      left_arm: 'wave',
      right_arm: 'salute',
      body_yaw: 0,
      body_lean: 0,
      nod: 0,
    });
    rig.update(1 / 60);

    if (upperArm && prevArmQ) {
      const stepAngle = prevArmQ.angleTo(upperArm.quaternion);
      expect(Number.isFinite(stepAngle)).toBe(true);
      // 阻尼层限制单帧（16.6ms）内摆幅平稳收敛，杜绝全幅度硬切抽搐
      expect(stepAngle).toBeGreaterThan(0);
      expect(stepAngle).toBeLessThan(1.2);
    }
    if (upperLeg) {
      expect(Number.isFinite(upperLeg.quaternion.x)).toBe(true);
      expect(Number.isFinite(upperLeg.quaternion.w)).toBe(true);
    }

    rig.dispose();
  });
});

// Compile-time check for VRMHumanBoneName import usage
void VRMHumanBoneName;
