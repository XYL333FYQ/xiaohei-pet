import { describe, expect, it } from 'vitest';
import { skirtRadiusAt } from '../src/scene/vrmRig';

const nodeProcess = (
  globalThis as unknown as {
    process: { cwd(): string; getBuiltinModule(name: 'node:fs'): { readFileSync(p: string, e: 'utf8'): string } };
  }
).process;
const rigSource = nodeProcess.getBuiltinModule('node:fs').readFileSync(`${nodeProcess.cwd()}/src/scene/vrmRig.ts`, 'utf8');

describe('第 1 轮动作：裙摆按实测的形状护手', () => {
  it('裙摆下摆以下、腰以上的高处都不算裙摆', () => {
    expect(skirtRadiusAt(-0.2, 0)).toBe(0);
    expect(skirtRadiusAt(-0.1, 1)).toBe(0);
    expect(skirtRadiusAt(0.15, 0)).toBe(0);
  });

  it('裙摆两侧宽、正前方窄，往上收到腰', () => {
    expect(skirtRadiusAt(-0.05, 0)).toBeGreaterThan(0.19);
    expect(skirtRadiusAt(-0.05, 1)).toBeLessThan(0.18);
    expect(skirtRadiusAt(-0.05, 1)).toBeGreaterThan(0.15);
    expect(skirtRadiusAt(0.03, 0)).toBeLessThan(skirtRadiusAt(-0.03, 0));
    expect(skirtRadiusAt(0.05, 0)).toBeLessThan(0.13);
  });

  it('拍手结束手从胸前放下：手在肚子正前方约 0.18 处时不算插进裙摆（以前会一帧被甩到两边）', () => {
    for (const dy of [0.06, 0.03, 0.0]) {
      expect(skirtRadiusAt(dy, 1) + 0.012).toBeLessThan(0.18);
    }
  });

  it('护裙摆沿“胯 → 指尖”的水平方向推手，不再一律往两侧推', () => {
    const body = rigSource.slice(rigSource.indexOf('const skirtOutAngle'), rigSource.indexOf('const keepHandsOutOfSkirt'));
    expect(body).toContain('skirtDir[side].set(dx / r, 0, dz / r)');
    expect(body).toContain('axis.copy(skirtDir[side])');
    expect(rigSource).not.toContain('SKIRT_EDGE');
  });
});
