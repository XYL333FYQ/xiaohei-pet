import { describe, expect, it } from 'vitest';
import * as THREE from 'three';
import { VRMHumanBoneName } from '@pixiv/three-vrm';
import { DEFAULT_SWING_LIMITS, limitSwing } from '../src/scene/vrmaLoader';

const MAX = 0.2;
const toQuat = (v: Float32Array, i = 0) => new THREE.Quaternion(v[i], v[i + 1], v[i + 2], v[i + 3]);
const swingOf = (q: THREE.Quaternion) => {
  const up = new THREE.Vector3(0, 1, 0).applyQuaternion(q);
  return Math.acos(THREE.MathUtils.clamp(up.y, -1, 1));
};
const yawOf = (q: THREE.Quaternion) => {
  // twist about Y
  const t = new THREE.Quaternion(0, q.y, 0, q.w).normalize();
  return 2 * Math.atan2(t.y, t.w);
};

describe('limitSwing', () => {
  it('keeps a pure turn untouched', () => {
    const q = new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 1, 0), 0.4);
    const out = toQuat(limitSwing([q.x, q.y, q.z, q.w], MAX));
    expect(out.angleTo(q)).toBeLessThan(1e-5);
  });

  it('barely changes a small lean', () => {
    const q = new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(1, 0, 0), 0.05);
    const out = toQuat(limitSwing([q.x, q.y, q.z, q.w], MAX));
    expect(Math.abs(swingOf(out) - 0.05)).toBeLessThan(0.002);
  });

  it('stops a big lean from tipping the body over', () => {
    for (const axis of [new THREE.Vector3(1, 0, 0), new THREE.Vector3(0, 0, 1), new THREE.Vector3(1, 0, -1).normalize()]) {
      for (const angle of [0.6, 0.8, 1.4, -1.2]) {
        const q = new THREE.Quaternion().setFromAxisAngle(axis, angle);
        const out = toQuat(limitSwing([q.x, q.y, q.z, q.w], MAX));
        expect(swingOf(out)).toBeLessThanOrEqual(MAX + 1e-4);
        expect(swingOf(out)).toBeGreaterThan(MAX * 0.9);
        // still leans the same way
        const dirOut = new THREE.Vector3(0, 1, 0).applyQuaternion(out).setY(0).normalize();
        const dirIn = new THREE.Vector3(0, 1, 0).applyQuaternion(q).setY(0).normalize();
        expect(dirOut.dot(dirIn)).toBeGreaterThan(0.999);
      }
    }
  });

  it('keeps the turn while it limits the lean', () => {
    const q = new THREE.Quaternion().setFromEuler(new THREE.Euler(0.9, 0.3, 0, 'YXZ'));
    const out = toQuat(limitSwing([q.x, q.y, q.z, q.w], MAX));
    expect(Math.abs(yawOf(out) - yawOf(q))).toBeLessThan(1e-4);
    expect(out.length()).toBeCloseTo(1, 5);
  });

  it('only limits the spine-to-head chain, so arms and legs keep their full motion', () => {
    expect(DEFAULT_SWING_LIMITS[VRMHumanBoneName.LeftUpperArm]).toBeUndefined();
    expect(DEFAULT_SWING_LIMITS[VRMHumanBoneName.LeftUpperLeg]).toBeUndefined();
    expect(DEFAULT_SWING_LIMITS[VRMHumanBoneName.Hips]).toBeGreaterThan(0);
    expect(DEFAULT_SWING_LIMITS[VRMHumanBoneName.Head]).toBeGreaterThan(0);
  });
});

describe('per-clip swing limits', () => {
  it('keeps the stretch from tipping the head so far back that the face is hidden', async () => {
    const { getVrmaClip } = await import('../src/scene/animationRegistry');
    const relax = getVrmaClip('relax');
    expect(relax?.swingLimits?.head).toBeLessThan(DEFAULT_SWING_LIMITS[VRMHumanBoneName.Head]!);
  });
});
