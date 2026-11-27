import { describe, it, expect, vi } from 'vitest';
import * as THREE from 'three';
import {
  POSE_LIMITS,
  clampPoseInput,
  SpringScalar,
  BoneController,
} from '../src/scene/boneController';
import type { PetRigAdapter, ResolvedPose } from '../src/types/protocol';

function createMockAdapter(): {
  adapter: PetRigAdapter;
  applyPose: ReturnType<typeof vi.fn<(pose: ResolvedPose) => void>>;
} {
  const applyPose = vi.fn<(pose: ResolvedPose) => void>();
  const adapter: PetRigAdapter = {
    kind: 'humanoid',
    root: new THREE.Group(),
    update: vi.fn(),
    setBaseAnim: vi.fn(),
    applyPose,
    setGazeTarget: vi.fn(),
    setSpeechActive: vi.fn(),
    getWorldBounds: () => new THREE.Box3(),
    dispose: vi.fn(),
  };
  return { adapter, applyPose };
}

describe('POSE_LIMITS & clampPoseInput', () => {
  it('exposes exact SPEC hard limits', () => {
    expect(POSE_LIMITS).toEqual({
      head_yaw: [-45, 45],
      head_pitch: [-30, 35],
      head_roll: [-30, 30],
      spine_arch: [-1.0, 1.0],
      tail_speed: [0.0, 3.0],
      body_yaw: [-65, 65],
      body_lean: [-18, 18],
      nod: [0, 20],
    });
  });

  it('clamps extreme out-of-range pose inputs to hard bounds', () => {
    expect(
      clampPoseInput({
        head_yaw: 999,
        head_pitch: -200,
        head_roll: 120,
        spine_arch: 5,
        tail_speed: -2,
      })
    ).toEqual({
      head_yaw: 45,
      head_pitch: -30,
      head_roll: 30,
      left_arm: 'relaxed',
      right_arm: 'relaxed',
      body_yaw: 0,
      body_lean: 0,
      nod: 0,
      ears: 'neutral',
      spine_arch: 1.0,
      tail_speed: 0,
      eye: 'normal',
    });

    expect(
      clampPoseInput({
        head_yaw: -999,
        head_pitch: 200,
        head_roll: -120,
        spine_arch: -5,
        tail_speed: 10,
        ears: 'airplane_angry',
        eye: 'star',
      })
    ).toEqual({
      left_arm: 'relaxed',
      right_arm: 'relaxed',
      body_yaw: 0,
      body_lean: 0,
      nod: 0,
      head_yaw: -45,
      head_pitch: 35,
      head_roll: -30,
      ears: 'airplane_angry',
      spine_arch: -1.0,
      tail_speed: 3.0,
      eye: 'star',
    });
  });

  it('validates arm presets and limits body controls before damping', () => {
    const { adapter, applyPose } = createMockAdapter();
    const controller = new BoneController();
    controller.setTargetPose({ left_arm: 'wave', right_arm: 'unknown' as never, body_yaw: -1000, body_lean: 90, nod: 60 });
    controller.update(1 / 60, adapter);
    const first = applyPose.mock.lastCall![0];
    expect(first.left_arm).toBe('wave');
    expect(first.right_arm).toBe('relaxed');
    expect(first.body_yaw).toBeLessThan(0);
    expect(first.body_yaw).toBeGreaterThan(-30);
    for (let i = 0; i < 120; i++) controller.update(1 / 60, adapter);
    const settled = applyPose.mock.lastCall![0];
    expect(settled.body_yaw).toBeCloseTo(-65);
    expect(settled.body_lean).toBeCloseTo(18);
    expect(settled.nod).toBeCloseTo(20);
  });

  it('handles undefined, NaN, and Infinity safely with defaults', () => {
    expect(clampPoseInput(undefined)).toEqual({
      head_yaw: 0,
      head_pitch: 0,
      head_roll: 0,
      left_arm: 'relaxed',
      right_arm: 'relaxed',
      body_yaw: 0,
      body_lean: 0,
      nod: 0,
      ears: 'neutral',
      spine_arch: 0,
      tail_speed: 1,
      eye: 'normal',
    });

    expect(
      clampPoseInput({
        head_yaw: Number.NaN,
        head_pitch: Number.POSITIVE_INFINITY,
        head_roll: Number.NEGATIVE_INFINITY,
        spine_arch: Number.NaN,
        tail_speed: Number.NaN,
      })
    ).toEqual({
      head_yaw: 0,
      head_pitch: 0,
      head_roll: 0,
      left_arm: 'relaxed',
      right_arm: 'relaxed',
      body_yaw: 0,
      body_lean: 0,
      nod: 0,
      ears: 'neutral',
      spine_arch: 0,
      tail_speed: 1,
      eye: 'normal',
    });
  });
});

describe('SpringScalar', () => {
  it('clamps huge dt (1.5s) to <= 0.1s without divergence, overshoot, or NaN', () => {
    const springSpike = new SpringScalar();
    const springCap = new SpringScalar();

    const valSpike = springSpike.step(30, 1.5);
    const valCap = springCap.step(30, 0.1);

    expect(Number.isFinite(valSpike)).toBe(true);
    expect(valSpike).toBeCloseTo(valCap, 10);
    expect(valSpike).toBeGreaterThan(0);
    expect(valSpike).toBeLessThanOrEqual(30);
  });

  it('converges smoothly and stably toward target across continuous steps', () => {
    const spring = new SpringScalar();
    let current = 0;

    for (let i = 0; i < 120; i++) {
      current = spring.step(30, 1 / 60);
      expect(Number.isFinite(current)).toBe(true);
      expect(current).toBeGreaterThanOrEqual(0);
      expect(current).toBeLessThanOrEqual(30.05);
    }

    expect(current).toBeCloseTo(30, 2);
  });

  it('handles non-positive dt, non-finite inputs, and reset safely', () => {
    const spring = new SpringScalar();
    spring.reset(10);

    expect(spring.step(30, 0)).toBe(10);
    expect(spring.step(30, -0.5)).toBe(10);
    expect(spring.step(30, Number.NaN)).toBe(10);
    expect(spring.step(Number.NaN, 0.016)).toBe(10);

    spring.reset();
    expect(spring.step(0, 0.016)).toBe(0);
  });
});

describe('BoneController', () => {
  it('interpolates toward clamped targets and invokes adapter.applyPose', () => {
    const { adapter, applyPose } = createMockAdapter();
    const controller = new BoneController();

    controller.setTargetPose({
      head_yaw: 999,
      head_pitch: -200,
      head_roll: 120,
      spine_arch: 5,
      tail_speed: -2,
      ears: 'alert',
      eye: 'happy_squint',
    });

    controller.update(1.5, adapter);
    expect(applyPose).toHaveBeenCalledTimes(1);
    const firstPose = applyPose.mock.calls[0][0];
    expect(firstPose.ears).toBe('alert');
    expect(firstPose.eye).toBe('happy_squint');
    expect(firstPose.head_yaw).toBeGreaterThan(0);
    expect(firstPose.head_yaw).toBeLessThanOrEqual(45);
    expect(firstPose.head_pitch).toBeGreaterThanOrEqual(-30);
    expect(firstPose.head_roll).toBeLessThanOrEqual(30);
    expect(firstPose.spine_arch).toBeLessThanOrEqual(1.0);
    expect(firstPose.tail_speed).toBeGreaterThanOrEqual(0);
    expect(firstPose.tail_speed).toBeLessThan(1);

    for (let i = 0; i < 180; i++) {
      controller.update(1 / 60, adapter);
    }

    const finalPose = applyPose.mock.calls[applyPose.mock.calls.length - 1][0];
    expect(finalPose.head_yaw).toBeCloseTo(45, 2);
    expect(finalPose.head_pitch).toBeCloseTo(-30, 2);
    expect(finalPose.head_roll).toBeCloseTo(30, 2);
    expect(finalPose.spine_arch).toBeCloseTo(1.0, 2);
    expect(finalPose.tail_speed).toBeCloseTo(0, 2);
    expect(finalPose.ears).toBe('alert');
    expect(finalPose.eye).toBe('happy_squint');
  });
});
