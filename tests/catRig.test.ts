import { describe, it, expect, vi } from 'vitest';
import * as THREE from 'three';
import { loadCatRig } from '../src/scene/catRig';
import { CatFaceOverlay } from '../src/scene/faceOverlay';
import type { EyeStyleType, ResolvedPose } from '../src/types/protocol';

function readRealCatGlb(): ArrayBuffer {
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
  const bytes = fs.readFileSync(`${nodeProcess.cwd()}/public/models/xiaohei-cat.glb`);
  return new Uint8Array(bytes).slice().buffer;
}

const ALL_EYE_STYLES: EyeStyleType[] = [
  'normal',
  'happy_squint',
  'star',
  'half_lidded',
  'shock',
  'dizzy',
  'sleepy',
];

function createPose(overrides: Partial<ResolvedPose> = {}): ResolvedPose {
  return {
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

describe('CatFaceOverlay', () => {
  it('supports all 7 EyeStyleType states and toggles visible face layers', () => {
    const overlay = new CatFaceOverlay();
    expect(overlay.group).toBeInstanceOf(THREE.Group);

    const visibleMeshSignatures = new Set<string>();
    for (const style of ALL_EYE_STYLES) {
      overlay.setEyeStyle(style);
      expect(overlay.getEyeStyle()).toBe(style);

      const visibleNames: string[] = [];
      overlay.group.traverse((obj) => {
        if (obj instanceof THREE.Mesh && obj.visible) {
          // Verify all ancestor groups are visible as well
          let cur: THREE.Object3D | null = obj;
          let allVisible = true;
          while (cur) {
            if (!cur.visible) {
              allVisible = false;
              break;
            }
            cur = cur.parent;
          }
          if (allVisible) {
            visibleNames.push(obj.name);
          }
        }
      });

      expect(visibleNames.length).toBeGreaterThan(0);
      visibleMeshSignatures.add(visibleNames.sort().join('|'));
    }

    // Each of the 7 eye styles renders a distinct visible state and includes the #505050 mouth
    expect(visibleMeshSignatures.size).toBe(ALL_EYE_STYLES.length);
    const mouthMesh = overlay.group.getObjectByName('cat-mouth-fill') as THREE.Mesh;
    expect(mouthMesh).toBeDefined();
    expect((mouthMesh.material as THREE.MeshBasicMaterial).color.getHex()).toBe(0x505050);

    // Speech modulation animates mouth scale, and half_lidded keeps pupils below lid bar at max up gaze
    overlay.setEyeStyle('half_lidded');
    overlay.setGaze(0, 1);
    const halfPupil = overlay.group.getObjectByName('half-pupil-L')!;
    const halfLid = overlay.group.getObjectByName('half-lid-L')!;
    expect(halfPupil.position.y).toBeLessThan(halfLid.position.y);

    overlay.setEyeStyle('normal');
    overlay.setSpeechActive(true);
    overlay.update(0.08);
    const mouthPivot = overlay.group.getObjectByName('cat-mouth')!;
    expect(mouthPivot.scale.y).not.toBe(1);
    overlay.setSpeechActive(false);
    expect(mouthPivot.scale.y).toBe(1);
    overlay.dispose();
  });

  it('clamps gaze offsets safely and updates animations without NaN', () => {
    const overlay = new CatFaceOverlay();
    overlay.setEyeStyle('normal');
    overlay.setGaze(0, 0);
    const center = overlay.getGaze();
    expect(center).toEqual({ x: 0, y: 0 });

    overlay.setGaze(10, -10);
    const clamped = overlay.getGaze();
    expect(clamped.x).toBe(1);
    expect(clamped.y).toBe(-1);

    overlay.setGaze(Number.NaN, Number.POSITIVE_INFINITY);
    const safeGaze = overlay.getGaze();
    expect(Number.isFinite(safeGaze.x)).toBe(true);
    expect(Number.isFinite(safeGaze.y)).toBe(true);

    overlay.setEyeStyle('dizzy');
    overlay.update(0.25);
    overlay.update(Number.NaN);
    overlay.update(-1);

    overlay.group.traverse((obj) => {
      expect(Number.isFinite(obj.position.x)).toBe(true);
      expect(Number.isFinite(obj.position.y)).toBe(true);
      expect(Number.isFinite(obj.rotation.z)).toBe(true);
      expect(Number.isFinite(obj.scale.y)).toBe(true);
    });

    overlay.dispose();
  });

  it('disposes all geometries and materials cleanly', () => {
    const overlay = new CatFaceOverlay();
    const geomSpies: Array<ReturnType<typeof vi.spyOn>> = [];
    const matSpies: Array<ReturnType<typeof vi.spyOn>> = [];
    const seenGeoms = new Set<THREE.BufferGeometry>();
    const seenMats = new Set<THREE.Material>();

    overlay.group.traverse((obj) => {
      if (obj instanceof THREE.Mesh) {
        if (!seenGeoms.has(obj.geometry)) {
          seenGeoms.add(obj.geometry);
          geomSpies.push(vi.spyOn(obj.geometry, 'dispose'));
        }
        const mats = Array.isArray(obj.material) ? obj.material : [obj.material];
        for (const mat of mats) {
          if (!seenMats.has(mat)) {
            seenMats.add(mat);
            matSpies.push(vi.spyOn(mat, 'dispose'));
          }
        }
      }
    });

    expect(geomSpies.length).toBeGreaterThan(0);
    expect(matSpies.length).toBeGreaterThan(0);

    overlay.dispose();

    for (const spy of geomSpies) {
      expect(spy).toHaveBeenCalledTimes(1);
    }
    for (const spy of matSpies) {
      expect(spy).toHaveBeenCalledTimes(1);
    }
  });
});

function createMinimalWalkGlbWithUnkeyedEar(): ArrayBuffer {
  // Minimal valid GLB with root -> spine_02 -> head -> ear.L and a Walking clip
  // that ONLY animates spine_02, leaving head and ear.L un-keyed.
  const times = new Float32Array([0, 0.5]);
  const rots = new Float32Array([0, 0, 0, 1, 0, 0.1, 0, Math.sqrt(1 - 0.01)]);
  const bin = new Uint8Array(times.byteLength + rots.byteLength);
  bin.set(new Uint8Array(times.buffer), 0);
  bin.set(new Uint8Array(rots.buffer), times.byteLength);
  const binPad = (4 - (bin.byteLength % 4)) % 4;
  const binPaddedLen = bin.byteLength + binPad;

  const gltf = {
    asset: { version: '2.0' },
    scene: 0,
    scenes: [{ nodes: [0] }],
    nodes: [
      { name: 'spine_02', children: [1] },
      { name: 'head', children: [2], translation: [0, 0.2, 0] },
      { name: 'ear.L', translation: [0.1, 0.1, 0] },
    ],
    buffers: [{ byteLength: binPaddedLen }],
    bufferViews: [
      { buffer: 0, byteOffset: 0, byteLength: times.byteLength },
      { buffer: 0, byteOffset: times.byteLength, byteLength: rots.byteLength },
    ],
    accessors: [
      {
        bufferView: 0,
        componentType: 5126,
        count: 2,
        type: 'SCALAR',
        min: [0],
        max: [0.5],
      },
      { bufferView: 1, componentType: 5126, count: 2, type: 'VEC4' },
    ],
    animations: [
      {
        name: 'Walking',
        channels: [{ sampler: 0, target: { node: 0, path: 'rotation' } }],
        samplers: [{ input: 0, interpolation: 'LINEAR', output: 1 }],
      },
    ],
  };

  const jsonRaw = new TextEncoder().encode(JSON.stringify(gltf));
  const jsonPad = (4 - (jsonRaw.byteLength % 4)) % 4;
  const jsonLen = jsonRaw.byteLength + jsonPad;
  const totalLen = 12 + 8 + jsonLen + 8 + binPaddedLen;
  const out = new Uint8Array(totalLen);
  const view = new DataView(out.buffer);
  view.setUint32(0, 0x46546c67, true); // glTF
  view.setUint32(4, 2, true);
  view.setUint32(8, totalLen, true);
  view.setUint32(12, jsonLen, true);
  view.setUint32(16, 0x4e4f534a, true); // JSON
  out.set(jsonRaw, 20);
  out.fill(0x20, 20 + jsonRaw.byteLength, 20 + jsonLen);
  const binHeader = 20 + jsonLen;
  view.setUint32(binHeader, binPaddedLen, true);
  view.setUint32(binHeader + 4, 0x004e4942, true); // BIN
  out.set(bin, binHeader + 8);
  return out.buffer;
}

describe('loadCatRig', () => {
  it('builds procedural fallback cat rig when buffer is undefined, grounded at y=0 with targetHeight', async () => {
    const adapter = await loadCatRig(undefined, { targetHeight: 0.45 });
    expect(adapter.kind).toBe('cat');
    expect(adapter.root).toBeInstanceOf(THREE.Group);

    const bounds = adapter.getWorldBounds();
    const size = new THREE.Vector3();
    bounds.getSize(size);

    expect(Math.abs(bounds.min.y)).toBeLessThan(1e-3);
    expect(Math.abs(size.y - 0.45)).toBeLessThan(1e-3);

    // Confirm 4-segment tail and ear bones exist in fallback hierarchy
    expect(adapter.root.getObjectByName('ear.L')).toBeDefined();
    expect(adapter.root.getObjectByName('ear.R')).toBeDefined();
    expect(adapter.root.getObjectByName('tail1')).toBeDefined();
    expect(adapter.root.getObjectByName('tail4')).toBeDefined();

    adapter.dispose();
  });

  it('catches corrupt ArrayBuffer cleanly and falls back to procedural cat rig without throwing', async () => {
    const corrupt = new ArrayBuffer(16);
    const adapter = await loadCatRig(corrupt, { targetHeight: 0.6 });

    expect(adapter.kind).toBe('cat');
    const bounds = adapter.getWorldBounds();
    const size = new THREE.Vector3();
    bounds.getSize(size);

    expect(Math.abs(bounds.min.y)).toBeLessThan(1e-3);
    expect(Math.abs(size.y - 0.6)).toBeLessThan(1e-3);

    adapter.dispose();
  });

  it('drives ear, head, and tail bones on applyPose/update and disposes all geometry/material resources', async () => {
    const adapter = await loadCatRig(undefined);
    const earL = adapter.root.getObjectByName('ear.L')!;
    const earR = adapter.root.getObjectByName('ear.R')!;
    const tail1 = adapter.root.getObjectByName('tail1')!;
    const head = adapter.root.getObjectByName('head')!;

    const restEarL = earL.quaternion.clone();
    const restEarR = earR.quaternion.clone();
    const restTail1 = tail1.quaternion.clone();

    adapter.applyPose(
      createPose({
        head_yaw: 25,
        head_pitch: -15,
        ears: 'airplane_angry',
        eye: 'star',
        tail_speed: 2.5,
      })
    );
    adapter.setGazeTarget(0.8, -0.4);
    adapter.update(0.2);

    expect(earL.quaternion.angleTo(restEarL)).toBeGreaterThan(0.1);
    expect(earR.quaternion.angleTo(restEarR)).toBeGreaterThan(0.1);
    expect(tail1.quaternion.angleTo(restTail1)).toBeGreaterThan(0.01);
    expect(head.quaternion.angleTo(new THREE.Quaternion())).toBeGreaterThan(0.1);

    // Ensure repeated updates with neutral pose return cleanly without drift
    adapter.applyPose(createPose());
    adapter.setBaseAnim('sit');
    adapter.update(0.1);
    adapter.setBaseAnim('sleep');
    adapter.update(0.1);
    adapter.setBaseAnim('stretch');
    adapter.update(0.1);
    adapter.setBaseAnim('peek_edge');
    adapter.update(0.1);
    adapter.setSpeechActive(true);
    adapter.update(0.1);

    const geomSpies: Array<ReturnType<typeof vi.spyOn>> = [];
    const matSpies: Array<ReturnType<typeof vi.spyOn>> = [];
    const seenGeoms = new Set<THREE.BufferGeometry>();
    const seenMats = new Set<THREE.Material>();

    adapter.root.traverse((obj) => {
      if (obj instanceof THREE.Mesh) {
        if (!seenGeoms.has(obj.geometry)) {
          seenGeoms.add(obj.geometry);
          geomSpies.push(vi.spyOn(obj.geometry, 'dispose'));
        }
        const mats = Array.isArray(obj.material) ? obj.material : [obj.material];
        for (const mat of mats) {
          if (!seenMats.has(mat)) {
            seenMats.add(mat);
            matSpies.push(vi.spyOn(mat, 'dispose'));
          }
        }
      }
    });

    expect(geomSpies.length).toBeGreaterThan(0);
    expect(matSpies.length).toBeGreaterThan(0);

    adapter.dispose();

    for (const spy of geomSpies) {
      expect(spy).toHaveBeenCalledTimes(1);
    }
    for (const spy of matSpies) {
      expect(spy).toHaveBeenCalledTimes(1);
    }
  });

  it('loads real public/models/xiaohei-cat.glb, drives Walking animation, and applies poses without drift', async () => {
    const arrayBuffer = readRealCatGlb();

    const adapter = await loadCatRig(arrayBuffer, { targetHeight: 0.45 });
    expect(adapter.kind).toBe('cat');

    const bounds = adapter.getWorldBounds();
    const size = new THREE.Vector3();
    bounds.getSize(size);
    expect(Math.abs(bounds.min.y)).toBeLessThan(1e-2);
    expect(Math.abs(size.y - 0.45)).toBeLessThan(1e-2);

    const earL =
      adapter.root.getObjectByName('earL_01') ??
      adapter.root.getObjectByName('earL');
    const tail1 = adapter.root.getObjectByName('tail1');
    expect(earL).toBeDefined();
    expect(tail1).toBeDefined();

    const restEarL = earL!.quaternion.clone();

    adapter.setBaseAnim('walk');
    adapter.applyPose(
      createPose({
        ears: 'airplane_angry',
        eye: 'star',
        head_yaw: 20,
        head_pitch: -15,
        spine_arch: 0.5,
        tail_speed: 2.0,
      })
    );

    const earAngles: number[] = [];
    for (let i = 0; i < 30; i++) {
      adapter.update(1 / 60);
      earAngles.push(earL!.quaternion.angleTo(restEarL));
    }
    expect(earAngles[0]).toBeGreaterThan(0.1);
    // Ear angle must remain bounded across 30 walk ticks (no unbounded accumulation)
    for (const angle of earAngles) {
      expect(angle).toBeLessThan(1.4);
    }

    // Switching back to idle + neutral pose restores rest ear orientation
    adapter.setBaseAnim('idle');
    adapter.applyPose(createPose());
    adapter.update(0.016);
    expect(earL!.quaternion.angleTo(restEarL)).toBeLessThan(1e-3);

    adapter.dispose();
  });

  it('does not accumulate pose offsets on un-keyed tracked bones across multi-frame walk updates', async () => {
    const glbBuffer = createMinimalWalkGlbWithUnkeyedEar();
    const adapter = await loadCatRig(glbBuffer);

    const earL = adapter.root.getObjectByName('earL')!;
    const head = adapter.root.getObjectByName('head')!;
    expect(earL).toBeDefined();
    expect(head).toBeDefined();

    const restEarL = earL.quaternion.clone();
    const restHead = head.quaternion.clone();

    adapter.setBaseAnim('walk');
    adapter.applyPose(
      createPose({
        ears: 'airplane_angry',
        head_yaw: 25,
        head_pitch: -15,
        head_roll: 10,
      })
    );

    adapter.update(1 / 60);
    const earAngleTick1 = earL.quaternion.angleTo(restEarL);
    const headAngleTick1 = head.quaternion.angleTo(restHead);
    expect(earAngleTick1).toBeGreaterThan(0.1);
    expect(headAngleTick1).toBeGreaterThan(0.1);

    for (let i = 0; i < 29; i++) {
      adapter.update(1 / 60);
    }

    // Un-keyed ear.L and head must hold the exact same offset after 30 walk frames
    expect(earL.quaternion.angleTo(restEarL)).toBeCloseTo(earAngleTick1, 5);
    expect(head.quaternion.angleTo(restHead)).toBeCloseTo(headAngleTick1, 5);

    adapter.dispose();
  });
});
