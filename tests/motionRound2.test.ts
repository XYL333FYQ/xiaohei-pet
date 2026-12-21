import { describe, expect, it } from 'vitest';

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
});
