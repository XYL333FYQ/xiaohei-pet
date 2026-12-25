import { afterEach, describe, expect, it, vi } from 'vitest';
import { PetContextMenu } from '../src/ui/petContextMenu';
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

  it('状态胶囊：跟着小黑每帧挪位置时不反复量宽度（不每帧强制重排），换字或窗口变宽才重量', () => {
    const vw = vi.spyOn(window, 'innerWidth', 'get').mockReturnValue(360);
    vi.spyOn(window, 'innerHeight', 'get').mockReturnValue(440);
    const root = document.body.appendChild(document.createElement('div'));
    const capsule = new PetStatusCapsule(root);
    const el = root.querySelector<HTMLElement>('.xh-status-capsule')!;
    const rect = vi.spyOn(el, 'getBoundingClientRect').mockReturnValue({ width: 120, height: 26 } as DOMRect);
    capsule.setText('音量 40%');
    for (let i = 0; i < 60; i++) capsule.updatePosition({ id: 'pet', x: 100 + i, y: 160, w: 80, h: 200 }, null);
    expect(rect).toHaveBeenCalledTimes(1);
    capsule.setText('音量 45%');
    capsule.updatePosition({ id: 'pet', x: 100, y: 160, w: 80, h: 200 }, null);
    expect(rect).toHaveBeenCalledTimes(2);
    vw.mockReturnValue(300);
    capsule.updatePosition({ id: 'pet', x: 100, y: 160, w: 80, h: 200 }, null);
    expect(rect).toHaveBeenCalledTimes(3);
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

describe('第 2 轮：右键菜单', () => {
  const state = { variant: 'black', resting: false, quiet: false, watch: 'off', bossHidden: false } as const;

  it('按 Tab 收起菜单，焦点不会跑出去而菜单还挂着', () => {
    const root = document.body.appendChild(document.createElement('div'));
    const menu = new PetContextMenu({ root, onAction: vi.fn() });
    menu.open(20, 20, state);
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown' }));
    expect(root.contains(document.activeElement)).toBe(true);
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab' }));
    expect(menu.isOpen()).toBe(false);
    expect(root.contains(document.activeElement)).toBe(false);
    menu.dispose();
  });

  it('长菜单名折行显示，不用省略号切掉番茄钟剩余分钟', () => {
    const root = document.body.appendChild(document.createElement('div'));
    const menu = new PetContextMenu({ root, onAction: vi.fn() });
    menu.open(20, 20, { ...state, pomodoroPhase: 'focus', pomodoroMinutesLeft: 25 });
    const css = document.getElementById('xiaohei-apple-menu-styles')?.textContent ?? '';
    const rule = /\.xh-apple-menu-label\s*\{([^}]*)\}/.exec(css)?.[1] ?? '';
    expect(rule).toContain('white-space: normal');
    expect(rule).not.toContain('text-overflow: ellipsis');
    expect(root.textContent).toContain('专注还剩 25 分钟');
    menu.dispose();
  });
});
