import { describe, expect, it } from 'vitest';
import { dragTilt } from '../src/scene/petDirector';

describe('dragTilt', () => {
  it('keeps the old gentle lean when the pointer is still', () => {
    expect(dragTilt('drag', 0)).toBeCloseTo(0.08);
  });

  it('lets the feet trail behind the pointer while dragging', () => {
    // 往右拖（drift>0）→ 顺时针（负角度），脚落在左后方；往左拖相反
    expect(dragTilt('drag', 0.6)).toBeLessThan(0);
    expect(dragTilt('drag', -0.6)).toBeGreaterThan(0.2);
  });

  it('stays within a believable swing for very fast drags', () => {
    expect(Math.abs(dragTilt('drag', 1))).toBeLessThan(0.2);
    expect(dragTilt('drag', -1)).toBeLessThan(0.35);
  });

  it('only leans slightly while flying after a throw and not at all otherwise', () => {
    expect(dragTilt('fall', 0.8)).toBeLessThan(0);
    expect(Math.abs(dragTilt('fall', 1))).toBeLessThan(0.13);
    expect(dragTilt('jump', -0.8)).toBeGreaterThan(0);
    expect(dragTilt('walk', 1)).toBe(0);
    expect(dragTilt('idle', -1)).toBe(0);
  });
});
