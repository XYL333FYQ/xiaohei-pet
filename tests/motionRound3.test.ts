import { describe, expect, it } from 'vitest';
import { clampPoseInput } from '../src/scene/boneController';
import { sampleHumanoidMotion, WALK_CYCLE_PX as MOTION_WALK_CYCLE_PX } from '../src/scene/humanoidMotion';
import type { BaseAnimType } from '../src/types/protocol';
import {
  WALK_CYCLE_PX,
  easeTPoseSplit,
  tPoseLiftAngle,
  tPoseSplitTarget,
  tPoseTransitShare,
} from '../src/scene/vrmRig';

/** 模拟一次交叉过渡里上臂仰角从 from 匀速划到 to（60fps），返回修正后每帧最大的仰角跳变（弧度） */
function maxStep(from: number, to: number, sec: number, useVelocity: boolean): number {
  const dt = 1 / 60;
  const n = Math.round(sec / dt);
  let prevOut = NaN;
  let split = tPoseSplitTarget(from, 0);
  let vel = 0;
  let prevElev = from;
  let worst = 0;
  for (let i = 0; i <= n + 20; i++) {
    const e = from + (to - from) * Math.min(1, i / n);
    vel += ((e - prevElev) / dt - vel) * (1 - Math.exp(-20 * dt));
    prevElev = e;
    split = useVelocity ? easeTPoseSplit(split, tPoseSplitTarget(e, vel), dt) : tPoseSplitTarget(e, 0);
    const out = e + tPoseLiftAngle(e, split);
    if (Number.isFinite(prevOut)) worst = Math.max(worst, Math.abs(out - prevOut));
    prevOut = out;
  }
  return worst;
}

describe('第 3 轮动作：几层修正叠在一起时不跳帧', () => {
  it('静止的胳膊照旧：平举抬成 V 字、偏下压成 A 字（和第 2 轮一样）', () => {
    expect(tPoseLiftAngle(0)).toBeGreaterThan(0.4);
    expect(tPoseLiftAngle(-0.55)).toBeLessThan(-0.2);
    expect(tPoseSplitTarget(0, 0)).toBe(1);
    expect(tPoseSplitTarget(-0.6, 0)).toBe(0);
  });

  it('胳膊正在往下放时提前选“往下压”，正在往上抬时提前选“往上抬”', () => {
    expect(tPoseSplitTarget(0.1, -4)).toBe(0);
    expect(tPoseSplitTarget(-0.45, 4)).toBe(1);
  });

  it('伸懒腰 relax 结束：手从 V 字放下来，0.32 秒过渡里每帧不再一下掉 30° 以上', () => {
    const before = maxStep(0.5, -1.2, 0.32, false);
    const after = maxStep(0.5, -1.2, 0.32, true);
    expect(before).toBeGreaterThan(0.5); // 第 2 轮：60fps 一帧跳 ~34°（托在 V 字，过了 -17° 才猛地压下去）
    expect(after).toBeLessThan(0.3);
    expect(after).toBeLessThan(before / 2);
  });

  it('从垂手往上抬过水平线（伸懒腰、打招呼开头）也一样连续', () => {
    expect(maxStep(-1.2, 0.6, 0.32, true)).toBeLessThan(0.3);
  });

  it('“往上抬还是往下压”随时间缓动，60fps 一帧最多走 25%', () => {
    expect(easeTPoseSplit(1, 0, 1 / 60)).toBeGreaterThan(0.75);
    expect(easeTPoseSplit(1, 0, 0)).toBe(0);
  });

  it('快速抬起 / 放下的胳膊不往身前折（伸懒腰时两只手不再先并到下巴前）', () => {
    expect(tPoseTransitShare(0)).toBe(0);
    expect(tPoseTransitShare(0.8)).toBe(0); // 跳舞时慢慢动的平举照旧往前收
    expect(tPoseTransitShare(3.5)).toBe(1);
    expect(tPoseTransitShare(-3.5)).toBe(1);
  });
});

function armAndLeg(anim: BaseAnimType, time: number, progress?: number) {
  const out = new Map<string, number[]>();
  sampleHumanoidMotion(anim, time, clampPoseInput(), (name, ...a) => { out.set(name, a); }, time, progress);
  return out;
}

describe('第 3 轮动作：遗留的两处', () => {
  it('程序化备用走路和主走路用同一个步频（110 像素一个来回，以前写死 80，脚底打滑）', () => {
    expect(MOTION_WALK_CYCLE_PX).toBe(WALK_CYCLE_PX);
    expect(WALK_CYCLE_PX).toBe(110);
    const leg = (p: number) => armAndLeg('walk', 1, p).get('leftUpperLeg')![0];
    for (const p of [7, 23, 41]) {
      expect(leg(p + WALK_CYCLE_PX)).toBeCloseTo(leg(p), 6);
    }
    // 走 80 像素还没到一个来回
    expect(Math.abs(leg(30 + 80) - leg(30))).toBeGreaterThan(0.01);
  });

  it('被拎起来时上臂往外张开一点（手不再搭在裙摆边上），左右对称、整段都是', () => {
    for (let t = 0; t < 2.1; t += 0.1) {
      const r = armAndLeg('drag', t);
      const left = r.get('leftUpperArm')!;
      const right = r.get('rightUpperArm')!;
      // 上臂贴身程度（绕前后轴的角）比第 2 轮的 1.12±0.07 小，最多 1.05
      expect(Math.abs(left[2])).toBeLessThanOrEqual(1.05 + 1e-9);
      expect(Math.abs(right[2])).toBeLessThanOrEqual(1.05 + 1e-9);
      expect(Math.abs(left[2])).toBeGreaterThan(0.85); // 也不张成平举
      // 往前一点：手在裙摆外侧斜前方
      expect(left[0]).toBeGreaterThan(0.2);
    }
  });
});

describe('第 3 轮动作：伸懒腰抬手', () => {
  it('程序化伸懒腰划过水平线时只往上抬成 V 字，不往身前折（两只手不再先并到下巴前）', () => {
    const proc = (globalThis as unknown as {
      process: { cwd(): string; getBuiltinModule(name: 'node:fs'): { readFileSync(p: string, e: 'utf8'): string } };
    }).process;
    const src = proc.getBuiltinModule('node:fs').readFileSync(`${proc.cwd()}/src/scene/vrmRig.ts`, 'utf8');
    const body = src.slice(src.indexOf('const keepArmsOutOfTPose'), src.indexOf('const keepHandsOutOfSkirt'));
    expect(body).toMatch(/currentAnim === 'stretch' && !overrideClipId\) \{\s*tPoseForward\.left = 0;\s*tPoseForward\.right = 0;/);
    // 快速划过时不往里弯手肘
    expect(body).toMatch(/tPoseStraight\.left \*= 1 - transitL/);
    expect(body).toMatch(/tPoseLiftAngle\(tPoseElev\[side\], tPoseSplit\[side\]\)/);
  });
});
