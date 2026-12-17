import { describe, expect, it } from 'vitest';
import * as THREE from 'three';
import { VRMHumanBoneName } from '@pixiv/three-vrm';
import { DEFAULT_YAW_LIMITS, limitYaw } from '../src/scene/vrmaLoader';

const MAX = 0.45;

const yawOf = (q: THREE.Quaternion) => 2 * Math.atan2(q.y, q.w);
const toQuat = (v: Float32Array, i = 0) => new THREE.Quaternion(v[i], v[i + 1], v[i + 2], v[i + 3]);

describe('limitYaw', () => {
  it('keeps a pure forward lean untouched', () => {
    const lean = new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(1, 0, 0), 0.3);
    const out = toQuat(limitYaw([lean.x, lean.y, lean.z, lean.w], MAX));
    expect(out.angleTo(lean)).toBeLessThan(1e-5);
  });

  it('barely changes small turns', () => {
    const q = new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 1, 0), 0.1);
    const out = toQuat(limitYaw([q.x, q.y, q.z, q.w], MAX));
    expect(Math.abs(yawOf(out) - 0.1)).toBeLessThan(0.01);
  });

  it('never lets the body turn its back to the user', () => {
    for (const angle of [Math.PI / 2, -Math.PI / 2, Math.PI * 0.95, -2.8]) {
      const q = new THREE.Quaternion().setFromEuler(new THREE.Euler(0.2, angle, 0.1, 'YXZ'));
      const out = toQuat(limitYaw([q.x, q.y, q.z, q.w], MAX));
      expect(Math.abs(yawOf(out))).toBeLessThanOrEqual(MAX + 1e-4);
      expect(Math.sign(yawOf(out))).toBe(Math.sign(Math.sin(angle)));
      // the tilt that is not a turn survives
      const up = new THREE.Vector3(0, 1, 0).applyQuaternion(out);
      const upBefore = new THREE.Vector3(0, 1, 0).applyQuaternion(q);
      expect(Math.abs(up.y - upBefore.y)).toBeLessThan(1e-4);
    }
  });

  it('processes every keyframe and returns unit quaternions', () => {
    const a = new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 1, 0), 2);
    const b = new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 0, 1), 0.2);
    const out = limitYaw([a.x, a.y, a.z, a.w, b.x, b.y, b.z, b.w], MAX);
    expect(out.length).toBe(8);
    for (const i of [0, 4]) expect(toQuat(out, i).length()).toBeCloseTo(1, 5);
    expect(toQuat(out, 4).angleTo(b)).toBeLessThan(1e-5);
  });

  it('keeps the whole spine-to-head chain from turning the face away', () => {
    const chain = [
      VRMHumanBoneName.Hips, VRMHumanBoneName.Spine, VRMHumanBoneName.Chest,
      VRMHumanBoneName.UpperChest, VRMHumanBoneName.Neck, VRMHumanBoneName.Head,
    ];
    const total = chain.reduce((sum, bone) => sum + (DEFAULT_YAW_LIMITS[bone] ?? 0), 0);
    expect(total).toBeGreaterThan(0.6); // still able to look around
    expect(total).toBeLessThanOrEqual(1.0); // never more than ~57°
  });
});
