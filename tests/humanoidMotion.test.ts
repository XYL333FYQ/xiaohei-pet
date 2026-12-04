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
    expect(sample('jump').rotations.get('leftLowerLeg')?.[0]).toBeLessThan(-0.3);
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
});
