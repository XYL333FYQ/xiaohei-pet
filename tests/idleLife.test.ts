import { describe, expect, it } from 'vitest';
import {
  BLINK_SEC,
  blinkShape,
  createBlinkScheduler,
  createEarFlickScheduler,
  earFlickShape,
  seededRng,
} from '../src/scene/idleLife';

const DT = 1 / 60;

function blinkStarts(seconds: number, seed: number): number[] {
  const scheduler = createBlinkScheduler(seededRng(seed));
  const starts: number[] = [];
  let prev = 0;
  for (let t = 0; t < seconds; t += DT) {
    const w = scheduler.update(DT);
    if (w > 0 && prev === 0) starts.push(t);
    prev = w;
  }
  return starts;
}

describe('blink scheduler', () => {
  it('has a quick, fully closing blink shape', () => {
    expect(blinkShape(0)).toBe(0);
    expect(blinkShape(0.07)).toBe(1);
    expect(blinkShape(BLINK_SEC)).toBe(0);
  });

  it('blinks at irregular intervals and sometimes twice in a row', () => {
    const starts = blinkStarts(120, 7);
    const gaps = starts.slice(1).map((t, i) => t - starts[i]);
    expect(starts.length).toBeGreaterThan(20);
    expect(starts.length).toBeLessThan(60);
    expect(gaps.some((gap) => gap < 0.5)).toBe(true); // double blink
    const long = gaps.filter((gap) => gap > 1);
    expect(Math.max(...long) - Math.min(...long)).toBeGreaterThan(1.5); // not a fixed beat
  });
});

describe('ear flick scheduler', () => {
  it('has a snappy flick that settles back', () => {
    expect(earFlickShape(0)).toBe(0);
    expect(earFlickShape(0.07)).toBeCloseTo(1, 3);
    expect(earFlickShape(0.6)).toBe(0);
  });

  it('flicks both ears now and then, but stays still most of the time', () => {
    const scheduler = createEarFlickScheduler(seededRng(3));
    let left = 0;
    let right = 0;
    let still = 0;
    const frames = 120 / DT;
    for (let i = 0; i < frames; i++) {
      const s = scheduler.update(DT);
      if (s.left > 0.5) left++;
      if (s.right > 0.5) right++;
      if (s.left === 0 && s.right === 0) still++;
    }
    expect(left).toBeGreaterThan(0);
    expect(right).toBeGreaterThan(0);
    expect(still / frames).toBeGreaterThan(0.85);
  });
});
