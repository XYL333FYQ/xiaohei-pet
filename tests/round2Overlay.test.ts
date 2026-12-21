import { afterEach, describe, expect, it, vi } from 'vitest';
import { PetStatusCapsule } from '../src/ui/petStatusCapsule';

afterEach(() => {
  vi.restoreAllMocks();
  document.body.innerHTML = '';
});

describe('第 2 轮：桌宠浮层找茬', () => {
  it('状态胶囊：长文字在文字格上加省略号，不被硬切', () => {
    const root = document.body.appendChild(document.createElement('div'));
    const capsule = new PetStatusCapsule(root);
    capsule.setText('陪看中 · 一个名字特别特别长的浏览器标签页标题会把胶囊撑得很宽很宽很宽');
    const label = root.querySelector('.xh-status-capsule > span:not(.xh-status-capsule-dot)');
    expect(label?.className).toBe('xh-status-capsule-label');
    const css = document.getElementById('xiaohei-status-capsule-styles')?.textContent ?? '';
    expect(css).toMatch(/\.xh-status-capsule-label\s*\{[^}]*min-width: 0;[^}]*text-overflow: ellipsis/);
    capsule.dispose();
  });

  it('状态胶囊：靠窗口边时按实际宽度夹紧，整条留在窗口里', () => {
    vi.spyOn(window, 'innerWidth', 'get').mockReturnValue(360);
    vi.spyOn(window, 'innerHeight', 'get').mockReturnValue(440);
    const root = document.body.appendChild(document.createElement('div'));
    const capsule = new PetStatusCapsule(root);
    capsule.setText('一条比较长的状态提示文字');
    const el = root.querySelector<HTMLElement>('.xh-status-capsule')!;
    vi.spyOn(el, 'getBoundingClientRect').mockReturnValue({ width: 240, height: 26 } as DOMRect);

    // 小黑站在最左边：中心点 40px，宽 240 的胶囊左边会出界 80px
    capsule.updatePosition({ id: 'pet', x: 0, y: 160, w: 80, h: 200 }, null);
    const leftX = Number(/translate3d\((\d+)px/.exec(el.style.transform)?.[1]);
    expect(leftX - 120).toBeGreaterThanOrEqual(8);

    // 最右边同理
    capsule.updatePosition({ id: 'pet', x: 300, y: 160, w: 60, h: 200 }, null);
    const rightX = Number(/translate3d\((\d+)px/.exec(el.style.transform)?.[1]);
    expect(rightX + 120).toBeLessThanOrEqual(352);
    capsule.dispose();
  });
});

describe('第 2 轮：头顶气泡读屏', () => {
  it('气泡是能点的按钮，读屏名字就是气泡里的话，不被固定说明盖掉', () => {
    const fs = (
      globalThis as unknown as {
        process: { getBuiltinModule(name: 'node:fs'): { readFileSync(p: string, e: 'utf8'): string }; cwd(): string };
      }
    ).process;
    const src = fs.getBuiltinModule('node:fs').readFileSync(`${fs.cwd()}/src/scene/petDirector.ts`, 'utf8');
    expect(src).not.toContain("this.bubble.setAttribute('role', 'status')");
    expect(src).not.toContain("this.bubble.setAttribute('aria-label'");
    expect(src).toContain("this.bubble.setAttribute('aria-live', 'polite')");
  });
});
