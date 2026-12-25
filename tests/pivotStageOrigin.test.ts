import * as THREE from 'three';
import { describe, expect, it } from 'vitest';
import { pivotStageOrigin } from '../src/scene/petFSM';

describe('pivotStageOrigin', () => {
  it('keeps the grabbed point fixed while the stage rotates about its own origin', () => {
    const origin = { x: 0.3, y: -0.4 };
    const grab = { x: 0.35, y: 0.55 };
    const theta = 0.3;
    const moved = pivotStageOrigin(origin, grab, theta);
    // 抓点在舞台里的局部偏移，转过 theta 后再加上新原点，应该回到抓点本身
    const local = new THREE.Vector3(grab.x - origin.x, grab.y - origin.y, 0).applyAxisAngle(
      new THREE.Vector3(0, 0, 1),
      theta
    );
    expect(moved.x + local.x).toBeCloseTo(grab.x, 10);
    expect(moved.y + local.y).toBeCloseTo(grab.y, 10);
  });

  it('swings the feet the opposite way of a clockwise tilt when held above them', () => {
    const moved = pivotStageOrigin({ x: 0, y: 0 }, { x: 0, y: 1 }, -0.2);
    expect(moved.x).toBeLessThan(0);
    expect(moved.y).toBeGreaterThan(0);
  });

  it('is a no-op without tilt', () => {
    const moved = pivotStageOrigin({ x: 1, y: 2 }, { x: 5, y: 7 }, 0);
    expect(moved.x).toBe(1);
    expect(moved.y).toBe(2);
  });
});
