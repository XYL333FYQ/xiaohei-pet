import { describe, expect, it } from 'vitest';
import { tPoseWeight, T_POSE_ELBOW_BEND, T_POSE_FORWARD_SWING } from '../src/scene/vrmRig';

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
      expect(Math.abs(cur - prev)).toBeLessThan(0.08);
      prev = cur;
    }
  });

  it('收的角度有限：上臂最多约 34°、手肘最多约 40°', () => {
    expect(T_POSE_FORWARD_SWING).toBeGreaterThan(0.4);
    expect(T_POSE_FORWARD_SWING).toBeLessThan(0.8);
    expect(T_POSE_ELBOW_BEND).toBeLessThan(0.8);
  });

  it('护 T 字接在动作合成后面、护脸之前，按当帧姿势算；导演指定的手臂动作不碰', () => {
    const body = rigSource.slice(rigSource.indexOf('const keepArmsOutOfTPose'), rigSource.indexOf('const keepHandsOutOfSkirt'));
    expect(body).toContain('if (skip[side]) continue;');
    expect(body).not.toMatch(/tPoseGuard\s*\[/); // 没有跨帧累计的状态
    const call = rigSource.indexOf('keepArmsOutOfTPose({ left: leftOverride, right: rightOverride });');
    expect(call).toBeGreaterThan(0);
    expect(call).toBeLessThan(rigSource.indexOf('keepHandsOffFace(dt, vrmaWeight'));
  });
});
