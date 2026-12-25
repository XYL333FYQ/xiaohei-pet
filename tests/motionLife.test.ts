import * as THREE from 'three';
import { VRMExpressionPresetName, type VRM } from '@pixiv/three-vrm';
import { describe, expect, it } from 'vitest';
import {
  BLINK_SEC,
  createBlinkScheduler,
  createMicroSaccades,
  createSpeechMouth,
  idleDrift,
  MICRO_SACCADE_RADIUS,
  seededRng,
} from '../src/scene/idleLife';
import { createVrmExpressionDriver } from '../src/scene/vrmExpressions';
import { dropFrozenTracks } from '../src/scene/vrmaLoader';

const DT = 1 / 60;

/** 只记录 setValue 的假 VRM：看眼皮 / 嘴型每帧的权重 */
function fakeVrm() {
  const values = new Map<string, number>();
  const vrm = {
    expressionManager: {
      getExpression: (name: string) => (name === VRMExpressionPresetName.Aa ? {} : null),
      setValue: (name: string, v: number) => values.set(name, v),
      resetValues: () => values.clear(),
    },
  } as unknown as VRM;
  return { vrm, values };
}

describe('第 5 轮：眨眼插队', () => {
  it('trigger() blinks after the delay, and never cuts a blink in progress short', () => {
    const blink = createBlinkScheduler(seededRng(3));
    // 先跑到第一次自然眨眼的正中间
    let t = 0;
    while (blink.update(DT) < 0.99) t += DT;
    blink.trigger(0); // 正在眨：不打断、不拉长
    let closedFrames = 0;
    for (let i = 0; i < 30; i++) if (blink.update(DT) > 0.5) closedFrames++;
    expect(closedFrames).toBeLessThanOrEqual(Math.ceil(BLINK_SEC / DT));

    // 睁着眼时插一下：0.3 秒后开始眨
    for (let i = 0; i < 30; i++) blink.update(DT);
    blink.trigger(0.3, true);
    const w: number[] = [];
    for (let i = 0; i < 60; i++) w.push(blink.update(DT));
    expect(Math.max(...w.slice(0, 17))).toBe(0);
    expect(Math.max(...w.slice(17, 32))).toBeGreaterThan(0.95);
    // 连眨两下：中间睁开过，又闭上一次
    const peaks = w.filter((v, i) => i > 0 && v > 0.95 && w[i - 1] <= 0.95).length;
    expect(peaks).toBe(2);
  });
});

describe('第 5 轮：说话嘴型', () => {
  it('opens in syllables of varying length and size, with closed pauses, and closes at once when silent', () => {
    const mouth = createSpeechMouth(seededRng(11));
    const w: number[] = [];
    for (let i = 0; i < 60 * 6; i++) w.push(mouth.update(DT, true));
    expect(Math.min(...w)).toBeGreaterThanOrEqual(0);
    expect(Math.max(...w)).toBeLessThanOrEqual(1);
    // 音节峰值大小不一
    const peaks = w.filter((v, i) => i > 0 && i < w.length - 1 && v > w[i - 1] && v >= w[i + 1] && v > 0.05);
    expect(peaks.length).toBeGreaterThan(18); // 6 秒里约 4～6 个音节/秒
    expect(Math.max(...peaks) - Math.min(...peaks)).toBeGreaterThan(0.3);
    // 有停顿：连续 0.12 秒以上嘴是合上的
    let run = 0;
    let longestClosed = 0;
    for (const v of w) {
      run = v === 0 ? run + 1 : 0;
      longestClosed = Math.max(longestClosed, run);
    }
    expect(longestClosed * DT).toBeGreaterThanOrEqual(0.1);
    // 不是固定节拍：相邻两个峰之间的间隔有长有短
    const gaps: number[] = [];
    let last = -1;
    w.forEach((v, i) => {
      if (i > 0 && i < w.length - 1 && v > w[i - 1] && v >= w[i + 1] && v > 0.05) {
        if (last >= 0) gaps.push(i - last);
        last = i;
      }
    });
    expect(Math.max(...gaps) - Math.min(...gaps)).toBeGreaterThan(6);
    expect(mouth.update(DT, false)).toBe(0);
  });

  it('the driver closes the mouth smoothly after speech and never leaves it open', () => {
    const { vrm, values } = fakeVrm();
    const driver = createVrmExpressionDriver(vrm, seededRng(5));
    driver.setSpeechActive(true);
    let maxOpen = 0;
    for (let i = 0; i < 120; i++) {
      driver.apply(DT, 'idle', 'normal');
      maxOpen = Math.max(maxOpen, values.get('aa') ?? 0);
    }
    expect(maxOpen).toBeGreaterThan(0.3);
    expect(maxOpen).toBeLessThanOrEqual(0.85 + 1e-9);
    driver.setSpeechActive(false);
    for (let i = 0; i < 30; i++) driver.apply(DT, 'idle', 'normal');
    expect(values.get('aa')).toBe(0);
  });
});

describe('第 5 轮：眼皮不再一帧之内开合', () => {
  it('falls asleep drowsily (half-closed, then shut) and wakes over ~0.4 s with a blink after', () => {
    const { vrm, values } = fakeVrm();
    const driver = createVrmExpressionDriver(vrm, seededRng(9));
    for (let i = 0; i < 10; i++) driver.apply(DT, 'idle', 'normal');
    const blink = () => values.get(VRMExpressionPresetName.Blink) ?? 0;

    driver.apply(DT, 'sleep', 'normal');
    expect(blink()).toBeLessThan(0.3); // 没有啪地闭上
    for (let i = 0; i < 30; i++) driver.apply(DT, 'sleep', 'normal');
    expect(blink()).toBeGreaterThan(0.45);
    expect(blink()).toBeLessThan(0.7); // 迷糊半睁
    for (let i = 0; i < 150; i++) driver.apply(DT, 'sleep', 'normal');
    expect(blink()).toBe(1);

    // 醒来：第一帧还是几乎闭着，约 0.5 秒内睁开
    driver.apply(DT, 'idle', 'normal');
    expect(blink()).toBeGreaterThan(0.85);
    const opening: number[] = [];
    for (let i = 0; i < 30; i++) {
      driver.apply(DT, 'idle', 'normal');
      opening.push(blink());
    }
    expect(opening[opening.length - 1]).toBeLessThan(0.15);
    // 刚醒连眨两下
    const after: number[] = [];
    for (let i = 0; i < 60; i++) {
      driver.apply(DT, 'idle', 'normal');
      after.push(blink());
    }
    expect(Math.max(...after)).toBeGreaterThan(0.9);
  });

  it('eases into and out of emotional eye styles instead of snapping', () => {
    const { vrm, values } = fakeVrm();
    const driver = createVrmExpressionDriver(vrm, seededRng(2));
    driver.apply(DT, 'idle', 'normal');
    driver.apply(DT, 'idle', 'happy_squint');
    const first = values.get(VRMExpressionPresetName.Blink)!;
    expect(first).toBeGreaterThan(0);
    expect(first).toBeLessThan(0.4);
    for (let i = 0; i < 20; i++) driver.apply(DT, 'idle', 'happy_squint');
    expect(values.get(VRMExpressionPresetName.Blink)).toBeGreaterThan(0.85);
  });
});

describe('第 5 轮：待机发呆漂移', () => {
  it('is small (≤ 3°), smooth and never repeats on a short loop', () => {
    let maxRoll = 0;
    let maxStep = 0;
    let prev = idleDrift(0);
    for (let t = DT; t < 120; t += DT) {
      const d = idleDrift(t);
      maxRoll = Math.max(maxRoll, Math.abs(d.headRoll), Math.abs(d.headYaw));
      maxStep = Math.max(maxStep, Math.abs(d.headRoll - prev.headRoll), Math.abs(d.headYaw - prev.headYaw));
      prev = d;
    }
    expect(maxRoll).toBeLessThan(THREE.MathUtils.degToRad(3.2));
    expect(maxRoll).toBeGreaterThan(THREE.MathUtils.degToRad(1.5));
    expect(maxStep).toBeLessThan(THREE.MathUtils.degToRad(0.05)); // 每帧变化极小：不抽动
    // idle.vrma 6 秒一循环：漂移在 6 / 12 秒后不会回到同一处
    for (const period of [6, 12]) {
      let diff = 0;
      for (let t = 0; t < 6; t += 0.1) {
        const a = idleDrift(t);
        const b = idleDrift(t + period);
        diff = Math.max(diff, Math.abs(a.headRoll - b.headRoll), Math.abs(a.headYaw - b.headYaw));
      }
      expect(diff).toBeGreaterThan(0.01);
    }
  });
});

describe('第 5 轮：去掉动捕里一动不动的轨道', () => {
  it('drops constant tracks of re-posed bones only, keeping moving ones and other bones', () => {
    const q = [0, 0, 0.03, 0.9995];
    const clip = new THREE.AnimationClip('c', 2, [
      new THREE.QuaternionKeyframeTrack('Leg.quaternion', [0, 1, 2], [...q, ...q, ...q.map(v => -v)]),
      new THREE.QuaternionKeyframeTrack('Arm.quaternion', [0, 1, 2], [...q, 0, 0, 0.2, 0.98, ...q]),
      new THREE.VectorKeyframeTrack('Hips.position', [0, 2], [0, 0.37, 0, 0, 0.37, 0]),
      new THREE.QuaternionKeyframeTrack('Finger.quaternion', [0, 2], [...q, ...q]),
    ]);
    dropFrozenTracks(clip, new Set(['Leg', 'Arm', 'Hips']));
    expect(clip.tracks.map(t => t.name)).toEqual(['Arm.quaternion', 'Finger.quaternion']);
  });
});

describe('第 5 轮：眼睛小跳视', () => {
  it('jumps to a nearby point now and then and holds still in between (no drifting, no jitter)', () => {
    const micro = createMicroSaccades(seededRng(4));
    const xs: number[] = [];
    let changes = 0;
    let prev = { ...micro.update(0) };
    for (let i = 0; i < 60 * 20; i++) {
      const o = micro.update(DT);
      expect(Math.hypot(o.x, o.y)).toBeLessThanOrEqual(MICRO_SACCADE_RADIUS + 1e-9);
      if (o.x !== prev.x || o.y !== prev.y) changes++;
      prev = { ...o };
      xs.push(o.x);
    }
    // 20 秒里跳 9～28 次：平均每 0.7～2.3 秒一次
    expect(changes).toBeGreaterThanOrEqual(9);
    expect(changes).toBeLessThanOrEqual(28);
    // 两次跳之间是静止的：绝大多数帧和上一帧相同
    const still = xs.filter((x, i) => i > 0 && x === xs[i - 1]).length;
    expect(still / xs.length).toBeGreaterThan(0.95);
  });
});
