import { describe, expect, it } from 'vitest';
import { clampPoseInput } from '../src/scene/boneController';
import { sampleHumanoidMotion } from '../src/scene/humanoidMotion';
import type { BaseAnimType, PetPoseInput } from '../src/types/protocol';

function sample(anim: BaseAnimType, pose?: PetPoseInput, elapsed = 0.25) {
  const rotations = new Map<string, number[]>();
  const height = sampleHumanoidMotion(anim, 0.25, clampPoseInput(pose), (name, ...angles) => {
    rotations.set(name, angles);
  }, elapsed);
  return { height, rotations };
}

describe('humanoid choreography rig', () => {
  it('changes each controlled arm joint without changing the other arm', () => {
    const baseline = sample('idle').rotations;
    const posed = sample('idle', {
      right_shoulder: { roll: -19 },
      right_elbow: { pitch: 52 },
      right_wrist: { yaw: 16 },
    }).rotations;
    expect(posed.get('rightUpperArm')).not.toEqual(baseline.get('rightUpperArm'));
    expect(posed.get('rightLowerArm')).not.toEqual(baseline.get('rightLowerArm'));
    expect(posed.get('rightHand')).not.toEqual(baseline.get('rightHand'));
    expect(posed.get('leftUpperArm')).toEqual(baseline.get('leftUpperArm'));
    expect(posed.get('leftLowerArm')).toEqual(baseline.get('leftLowerArm'));
    expect(posed.get('leftHand')).toEqual(baseline.get('leftHand'));
  });

  it('uses a climbing reach, falling extension and recovering landing pose', () => {
    const idle = sample('idle').rotations;
    expect(sample('jump', undefined, 0.5).rotations.get('leftLowerLeg')?.[0]).toBeLessThan(-0.3);
    expect(sample('climb').rotations.get('leftUpperArm')).not.toEqual(idle.get('leftUpperArm'));
    expect(sample('fall').rotations.get('rightUpperArm')).not.toEqual(idle.get('rightUpperArm'));
    expect(sample('stumble', undefined, 0.22).height).toBeLessThan(-0.18);
    expect(sample('stumble', undefined, 0.8).height).toBeCloseTo(0);
  });

  it('uses a calm suspended drag pose distinct from falling struggle', () => {
    const idle = sample('idle').rotations;
    const fall = sample('fall').rotations;
    const drag = sample('drag');

    expect(drag.height).toBeGreaterThan(0);
    expect(drag.rotations.get('leftUpperArm')).not.toEqual(fall.get('leftUpperArm'));
    expect(drag.rotations.get('leftUpperArm')).not.toEqual(idle.get('leftUpperArm'));
    expect(drag.rotations.get('leftLowerLeg')?.[0]).toBeLessThan(-0.2);
  });

  it('uses an asymmetrical hand-on-chin fallback pose when thinking', () => {
    const idle = sample('idle').rotations;
    const thinking = sample('thinking').rotations;

    expect(thinking.get('rightUpperArm')).not.toEqual(idle.get('rightUpperArm'));
    expect(thinking.get('rightLowerArm')).not.toEqual(thinking.get('leftLowerArm'));
    expect(thinking.get('head')).not.toEqual(idle.get('head'));
  });

  it('crouches before a jump instead of leaving the ground with straight legs', () => {
    const crouch = sample('jump', undefined, 0.1);
    expect(crouch.rotations.get('leftLowerLeg')?.[0]).toBeLessThan(-0.7);
    expect(crouch.height).toBeLessThan(-0.08);
    // 弹起来以后腿伸开、身体回到原高度
    const takeoff = sample('jump', undefined, 0.32);
    expect(takeoff.height).toBeCloseTo(0, 2);
  });

  it('raises the arms in front (not sideways through a T) when stretching', () => {
    const early = sampleAt('stretch', 0.4).get('leftUpperArm')!;
    const top = sampleAt('stretch', 1.6).get('leftUpperArm')!;
    // pitch 往前抬：抬到一半时手臂在身前，roll 还接近垂手的角度，不会是 0（水平）
    expect(early[0]).toBeGreaterThan(1.0);
    expect(Math.abs(early[2])).toBeGreaterThan(1.0);
    // 举到头顶
    expect(top[0]).toBeGreaterThan(3.0);
    // 放下后回到垂手
    const after = sampleAt('stretch', 3.3).get('leftUpperArm')!;
    expect(after[0]).toBeLessThan(0.1);
  });

  it('keeps moving while falling instead of freezing in one pose', () => {
    const a = sampleAt('fall', 0.6, { airSpeed: 1 }).get('leftUpperArm')!;
    const b = sampleAt('fall', 0.75, { airSpeed: 1 }).get('leftUpperArm')!;
    const legA = sampleAt('fall', 0.6, { airSpeed: 1 }).get('leftUpperLeg')!;
    const legB = sampleAt('fall', 0.75, { airSpeed: 1 }).get('leftUpperLeg')!;
    expect(Math.abs(a[0] - b[0])).toBeGreaterThan(0.1);
    expect(Math.abs(legA[0] - legB[0])).toBeGreaterThan(0.1);
  });

  it('climbs with alternating forward reaches rather than both arms up like a surrender', () => {
    const left = sampleAt('climb', 0.2, undefined, 10).get('leftUpperArm')!;
    const right = sampleAt('climb', 0.2, undefined, 10).get('rightUpperArm')!;
    expect(left[0]).toBeGreaterThan(1.5);
    expect(Math.abs(left[0] - right[0])).toBeGreaterThan(0.3);
  });

  it('dozes seated with a lowered head when sleep is on a seat', () => {
    const rotations = new Map<string, number[]>();
    const height = sampleHumanoidMotion('sleep', 1, clampPoseInput(), (name, ...angles) => {
      rotations.set(name, angles);
    }, 4, undefined, { seatSupport: 'floor', progress: 0, airSpeed: 0, impact: 0, facing: 1 }, 1);
    expect(height).toBeLessThan(-0.15);
    expect(rotations.get('leftUpperLeg')![0]).toBeGreaterThan(1.3);
    expect(rotations.get('head')![0]).toBeLessThan(-0.04);
  });

  it('puts the thinking hand up at the chin', () => {
    const right = sample('thinking').rotations.get('rightUpperArm')!;
    const elbow = sample('thinking').rotations.get('rightLowerArm')!;
    expect(right[0]).toBeGreaterThan(0.9);
    expect(Math.abs(elbow[1])).toBeGreaterThan(2);
  });
});

function sampleAt(anim: BaseAnimType, elapsed: number, motion?: { airSpeed: number }, progress?: number) {
  const rotations = new Map<string, number[]>();
  sampleHumanoidMotion(anim, elapsed, clampPoseInput(), (name, ...angles) => {
    rotations.set(name, angles);
  }, elapsed, progress, motion ? { seatSupport: null, progress: 0, airSpeed: motion.airSpeed, impact: 0, facing: 1 } : undefined);
  return rotations;
}
