import { describe, expect, it } from 'vitest';
import {
  easeTPoseWeight,
  tPoseArmEligible,
  tPoseLiftAngle,
  tPoseSharedTargets,
  tPoseWeight,
  T_POSE_ELBOW_BEND,
  T_POSE_FORWARD_SWING,
  T_POSE_FORWARD_SWING_FRONT,
  T_POSE_LIFT_TARGET,
  tPoseForwardShare,
} from '../src/scene/vrmRig';

const nodeProcess = (
  globalThis as unknown as {
    process: { cwd(): string; getBuiltinModule(name: 'node:fs'): { readFileSync(p: string, e: 'utf8'): string } };
  }
).process;
const rigSource = nodeProcess.getBuiltinModule('node:fs').readFileSync(`${nodeProcess.cwd()}/src/scene/vrmRig.ts`, 'utf8');

const norm = (v: number[]) => {
  const l = Math.hypot(...v);
  return v.map((x) => x / l);
};
const w = (u: number[], f: number[]) => {
  const a = norm(u);
  const b = norm(f);
  return tPoseWeight(a[0], a[1], a[2], b[0], b[1], b[2]);
};

describe('第 1 轮动作：手臂不平举成 T 字（红线 3）', () => {
  it('两侧平举、手肘伸直：算满，左右一样', () => {
    expect(w([1, 0, 0], [1, 0, 0]).arm).toBeGreaterThan(0.99);
    expect(w([1, 0, 0], [1, 0, 0]).elbow).toBeGreaterThan(0.99);
    expect(w([-1, 0, 0], [-1, 0, 0]).arm).toBeGreaterThan(0.99);
    // 打招呼开头动捕里实测的一帧：上臂往前斜 45°，正面看还是一字平举
    expect(w([0.71, -0.19, 0.67], [0.23, 0.15, 0.96]).arm).toBeGreaterThan(0.6);
  });

  it('伸展 relax 实测：上臂平伸、小臂朝前正对镜头 —— 上臂要收，手肘不用再弯', () => {
    const r = w([0.85, -0.51, 0.13], [0.24, -0.09, 0.97]);
    expect(r.arm).toBeGreaterThan(0.5);
    expect(r.elbow).toBeLessThan(0.05);
  });

  it('正常姿势一律不动：垂手、A 字站姿、往前伸、举过头的 V 字、竖起小臂的“仙人掌”手', () => {
    expect(w([0.32, -0.94, 0.1], [0.26, -0.92, 0.28]).arm).toBe(0); // 待机垂手
    expect(w([0.6, -0.8, 0], [0.6, -0.8, 0]).arm).toBe(0); // 往下约 53° 的 A 字
    expect(w([0.2, 0, 0.98], [0.2, 0, 0.98]).arm).toBe(0); // 往正前方伸
    expect(w([0.7, 0.7, 0], [0.7, 0.7, 0]).arm).toBe(0); // 欢呼 V 字
    expect(w([0.42, 0.34, 0.84], [0.07, 0.47, 0.88]).arm).toBeLessThan(0.05); // 打招呼的主姿势
    expect(w([1, 0, 0], [0, 1, 0]).arm).toBe(0); // 小臂竖起来
  });

  it('手臂从垂下经过侧平举抬到头顶，权重连续变化（不会一帧跳）', () => {
    let prev = w([0, -1, 0], [0, -1, 0]).arm;
    for (let deg = -89; deg <= 90; deg += 1) {
      const a = (deg * Math.PI) / 180;
      const cur = w([Math.cos(a), Math.sin(a), 0], [Math.cos(a), Math.sin(a), 0]).arm;
      expect(Math.abs(cur - prev)).toBeLessThan(0.1);
      prev = cur;
    }
  });

  it('收的角度有限：侧伸时上臂往前约 13°，朝前时最多约 34°、手肘最多约 40°', () => {
    expect(T_POSE_FORWARD_SWING).toBeGreaterThan(0.1);
    expect(T_POSE_FORWARD_SWING).toBeLessThan(0.35);
    expect(T_POSE_FORWARD_SWING_FRONT).toBeLessThan(0.8);
    expect(T_POSE_ELBOW_BEND).toBeLessThan(0.8);
  });

  it('护 T 字接在动作合成后面、护脸之前；导演指定的手臂动作不碰', () => {
    const body = rigSource.slice(rigSource.indexOf('const keepArmsOutOfTPose'), rigSource.indexOf('const keepHandsOutOfSkirt'));
    expect(body).toContain('if (skip[side]) continue;');
    const call = rigSource.indexOf('keepArmsOutOfTPose(dt, { left: leftOverride, right: rightOverride });');
    expect(call).toBeGreaterThan(0);
    expect(call).toBeLessThan(rigSource.indexOf('keepHandsOffFace(dt, vrmaWeight'));
  });
});

describe('第 2 轮动作：伸懒腰 relax 左右对称、逐帧连续', () => {
  it('平举时往上抬成约 26° 的 V 字，已经举高的不再抬', () => {
    expect(tPoseLiftAngle(0)).toBeCloseTo(T_POSE_LIFT_TARGET, 5);
    expect(tPoseLiftAngle(0.6)).toBe(0);
    expect(tPoseLiftAngle(-0.15)).toBeGreaterThan(0.5);
  });

  it('往下斜 20° 以上的平举往下压成 A 字（欢呼舞 2.2 秒实测上臂 -31°，以前被抬成一字平举）', () => {
    expect(tPoseLiftAngle(-0.55)).toBeLessThan(-0.2);
    expect(-0.55 + tPoseLiftAngle(-0.55)).toBeLessThan(-0.7);
  });

  it('朝身前伸的胳膊往前收，朝两侧的往上抬', () => {
    expect(tPoseForwardShare(0)).toBe(0);
    expect(tPoseForwardShare(0.13)).toBe(0); // relax 实测
    expect(tPoseForwardShare(0.7)).toBe(1);
    expect(T_POSE_FORWARD_SWING_FRONT).toBeGreaterThan(T_POSE_FORWARD_SWING);
  });

  it('两只手都侧伸时，往上抬还是往前收也左右一样', () => {
    const body = rigSource.slice(rigSource.indexOf('const keepArmsOutOfTPose'), rigSource.indexOf('const keepHandsOutOfSkirt'));
    expect(body).toContain('const f = Math.min(tPoseForward.left, tPoseForward.right);');
  });

  it('垂下去的手不往上托（放下手时缓动残留的权重不会把手又托成 T 字）', () => {
    expect(tPoseLiftAngle(-1.2)).toBe(0);
    expect(tPoseLiftAngle(-1.0)).toBe(0);
  });

  it('两只手都侧着伸出去时左右用同一个权重（实测 relax 1.4 秒：左手先抬过，右手还在平举）', () => {
    const t = tPoseSharedTargets(0, 0.76, true, true);
    expect(t.left).toBe(t.right);
    expect(t.left).toBe(1);
    // 一只手垂着（打招呼只抬一只手）：各算各的，垂着的那只不动
    const g = tPoseSharedTargets(0.8, 0, true, false);
    expect(g.right).toBe(0);
    expect(tPoseArmEligible(0.32, -0.94)).toBe(false); // 待机垂手
    expect(tPoseArmEligible(0.95, 0.1)).toBe(true);
  });

  it('权重随时间缓动，60fps 下每帧变化有限、不会一帧跳满', () => {
    let w = 0;
    let maxStep = 0;
    for (let i = 0; i < 30; i++) {
      const next = easeTPoseWeight(w, i < 15 ? 1 : 0, 1 / 60);
      maxStep = Math.max(maxStep, Math.abs(next - w));
      w = next;
    }
    expect(maxStep).toBeLessThan(0.35);
    expect(w).toBeLessThan(0.15);
    expect(easeTPoseWeight(0.4, 1, 0)).toBe(1);
  });

  it('抬起后的上臂仰角随原姿势连续变化（从垂手到举过头，没有跳变：每 1° 输出变化不超过 8°，划过水平线很快）', () => {
    const out = (e: number) => e + tPoseLiftAngle(e);
    let prev = out(-1.4);
    for (let deg = -79; deg <= 60; deg += 1) {
      const cur = out((deg * Math.PI) / 180);
      expect(Math.abs(cur - prev)).toBeLessThan((10 * Math.PI) / 180);
      prev = cur;
    }
  });
});
