import { describe, expect, it } from 'vitest';
import { clampPoseInput } from '../src/scene/boneController';
import { LAND_ARM_CARRY_SEC, sampleHumanoidMotion } from '../src/scene/humanoidMotion';
import { SEAT_SETTLE_SEC, seatSettleCurve } from '../src/scene/vrmRig';
import type { BaseAnimType } from '../src/types/protocol';

const nodeProcess = (
  globalThis as unknown as {
    process: { cwd(): string; getBuiltinModule(name: 'node:fs'): { readFileSync(p: string, e: 'utf8'): string } };
  }
).process;
const rigSource = nodeProcess.getBuiltinModule('node:fs').readFileSync(`${nodeProcess.cwd()}/src/scene/vrmRig.ts`, 'utf8');

function arm(anim: BaseAnimType, elapsed: number): number[] {
  let out: number[] = [];
  sampleHumanoidMotion(anim, 0.25, clampPoseInput(undefined), (name, ...angles) => {
    if (name === 'leftUpperArm') out = angles;
  }, elapsed, undefined, { progress: 0, seatSupport: null, airSpeed: 0.7, impact: 0.8, facing: 1 });
  return out;
}
const dist = (a: number[], b: number[]) => a.reduce((sum, v, i) => sum + Math.abs(v - (b[i] ?? 0)), 0);

describe('小毛病里的动作细节（体验找茬 小17–小19）', () => {
  it('小19 落地踉跄：刚落地时手还接近空中的姿势，约 0.4 秒放下来', () => {
    const air = arm('fall', 0.6);
    const landed = arm('stumble', 0);
    const later = arm('stumble', LAND_ARM_CARRY_SEC + 0.05);
    // 刚落地那一帧离空中姿势明显比放下后近，不再一帧切过去
    expect(dist(landed, air)).toBeLessThan(dist(later, air) * 0.6);
    expect(dist(landed, air)).toBeLessThan(1.0);
    // 中途是一条连续的路：每 1/30 秒变化都不大（以前第一帧就跳了 2.5 以上）
    let prev = arm('stumble', 0);
    for (let t = 1 / 30; t <= LAND_ARM_CARRY_SEC + 0.1; t += 1 / 30) {
      const cur = arm('stumble', t);
      expect(dist(cur, prev)).toBeLessThan(0.75);
      prev = cur;
    }
  });

  it('小18 坐上窗沿：落座后有一次先沉后回的小起伏，结束回到 0', () => {
    expect(seatSettleCurve(0)).toBe(0);
    expect(seatSettleCurve(1)).toBe(0);
    expect(seatSettleCurve(-0.2)).toBe(0);
    const peak = Math.max(...Array.from({ length: 21 }, (_, i) => seatSettleCurve(i / 20)));
    expect(peak).toBeGreaterThan(0.6);
    expect(SEAT_SETTLE_SEC).toBeGreaterThan(0.25);
    expect(SEAT_SETTLE_SEC).toBeLessThan(0.5);
    // 起伏真的接到了身体下沉和点头上
    expect(rigSource).toContain('SEAT_SETTLE_SINK * targetHeight * seatSettle');
    expect(rigSource).toContain('SEAT_SETTLE_NOD * seatSettle');
  });

  it('小17 甩手：所有动作里护裙摆的角度都按当帧算，要收就收，不再“只攒不收”', () => {
    const body = rigSource.slice(rigSource.indexOf('const keepHandsOutOfSkirt'), rigSource.indexOf('const keepHandsOffFace'));
    // 片段内外走同一套：没有单独的 inClip 分支
    expect(body).not.toContain('inClip');
    expect(body).toContain('const need = skip[side] ? 0 : skirtOutAngle(side);');
    expect(body).toContain('const rate = need > skirtGuard[side] ? alpha : alpha * 0.35;');
    // 平滑没跟上时当帧补齐，手不会插进裙摆
    expect(body).toContain('if (rest > 0.01) rotateUpperArmOut(side, rest);');
  });

  it('开心小跳：裙摆范围跟着胯一起升降，跳起来时不会把手越推越开', () => {
    const fn = rigSource.slice(rigSource.indexOf('const skirtOutAngle'), rigSource.indexOf('const rotateUpperArmOut'));
    // 裙摆的高度一律按“指尖比胯高多少”量，胯跳起来裙摆跟着一起升
    expect(fn).toContain('const dy = (tip.y - hips.y) / SKIRT_SCALE;');
    expect(fn).toContain('skirtRadiusAt(dy, front)');
  });

  it('坐着时手放在腿上，不再被护裙摆往外撑开', () => {
    expect(rigSource).toContain('keepHandsOutOfSkirt(dt, { left: leftOverride || seated > 0.5, right: rightOverride || seated > 0.5 });');
  });
});
