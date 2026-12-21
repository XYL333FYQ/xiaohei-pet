import { describe, expect, it } from 'vitest';
import { CHAIR_LEAD_SEC, chairLeadAt, SLEEP_SIT_AFTER_SEC, WALK_CYCLE_PX } from '../src/scene/vrmRig';

const nodeProcess = (
  globalThis as unknown as {
    process: { cwd(): string; getBuiltinModule(name: 'node:fs'): { readFileSync(p: string, e: 'utf8'): string } };
  }
).process;
const rigSource = nodeProcess.getBuiltinModule('node:fs').readFileSync(`${nodeProcess.cwd()}/src/scene/vrmRig.ts`, 'utf8');

describe('第 2 轮动作', () => {
  it('拍手、打招呼：手停在胸口，不贴着下巴（护脸线在头骨根下 0.08 以上）', () => {
    const m = rigSource.match(/const CHIN_MARGIN = ([\d.]+) \* targetHeight;/);
    expect(m).not.toBeNull();
    expect(Number(m![1])).toBeGreaterThanOrEqual(0.08);
    expect(Number(m![1])).toBeLessThan(0.14);
  });

  it('睡觉坐下：椅子比屁股早约 0.3 秒开始长出来，开始坐时已经到齐', () => {
    expect(CHAIR_LEAD_SEC).toBeGreaterThanOrEqual(0.2);
    expect(CHAIR_LEAD_SEC).toBeLessThan(SLEEP_SIT_AFTER_SEC);
    expect(chairLeadAt(1)).toBe(0); // 还早，没有椅子
    expect(chairLeadAt(CHAIR_LEAD_SEC / 2)).toBeCloseTo(0.5, 5);
    expect(chairLeadAt(0)).toBe(1); // 开始弯腿那一刻已经长齐
    expect(chairLeadAt(-2)).toBe(1);
    expect(chairLeadAt(Infinity)).toBe(0);
  });

  it('椅子的淡入接上提前量，直接坐下（sit）时也在弯腿头几帧就到齐', () => {
    const chairSrc = nodeProcess.getBuiltinModule('node:fs').readFileSync(`${nodeProcess.cwd()}/src/scene/vrmChairAndMask.ts`, 'utf8');
    expect(chairSrc).toContain('Math.max(easeMotion(seatBlend / 0.25), easeMotion(lead))');
    expect(rigSource).toContain('chairAndMask.update(seatBlend, motion, leaving, chairLead);');
  });

  it('走路：一遍步态对应的桌面位移等于 walk.vrma 着地脚一遍往后挪的距离，脚底不打滑', () => {
    // 主窗口 440 高、相机距离 3.0、竖直视角 36° → 模型 1 单位多少逻辑像素
    const pxPerUnit = 440 / (2 * 3.0 * Math.tan((18 * Math.PI) / 180));
    // 渲染实测（180 px/s、旧值 80 像素一遍）：着地那只脚相对身体往后挪的中位速度 1.10 单位/秒
    const stancePerCycle = 1.1 / (180 / 80);
    // 走路时侧身约 80°（petDirector 的 1.4 弧度），屏幕上只看得到前后方向的 sin 分量
    const groundPxPerCycle = stancePerCycle * pxPerUnit * Math.sin(1.4);
    expect(Math.abs(WALK_CYCLE_PX - groundPxPerCycle) / groundPxPerCycle).toBeLessThan(0.05);
    expect(WALK_CYCLE_PX).not.toBe(80);
  });
});
