import { describe, expect, it } from 'vitest';

const nodeProcess = (
  globalThis as unknown as {
    process: {
      cwd(): string;
      getBuiltinModule(name: 'node:fs'): { readFileSync(path: string, encoding: 'utf8'): string };
    };
  }
).process;
const fs = nodeProcess.getBuiltinModule('node:fs');
const read = (rel: string): string => fs.readFileSync(`${nodeProcess.cwd()}/${rel}`, 'utf8');

const css = read('src/ui/styles/apple-ui.css');
const lightBlock = css.slice(css.indexOf(':root {'), css.indexOf('@media (prefers-color-scheme: dark)'));
const darkStart = css.indexOf('@media (prefers-color-scheme: dark)');
const darkBlock = css.slice(darkStart, css.indexOf('.apple-window {', darkStart));
const varsOf = (block: string): string[] => [...block.matchAll(/(--[a-z0-9-]+):/g)].map((m) => m[1]).sort();

describe('苹果风界面（深浅色）', () => {
  it('浅色和深色定义的颜色变量一一对应，深色不会漏掉某个颜色', () => {
    const light = varsOf(lightBlock).filter((v) => v !== '--ease-out');
    expect(light.length).toBeGreaterThan(30);
    expect(varsOf(darkBlock)).toEqual(light);
  });

  it('设置等面板是分组底色 + 白色卡片，开关行本身就是卡片', () => {
    expect(css).toContain('.apple-card {');
    const primitives = read('src/ui/components/ApplePrimitives.tsx');
    expect(primitives).toContain("background: 'var(--bg-grouped)'");
    expect(primitives).toContain('apple-card flex min-h-[44px]');
    const settings = read('src/ui/panels/SettingsSheet.tsx');
    expect(settings).not.toContain("background: 'var(--bg-canvas)'");
    expect((settings.match(/apple-card/g) ?? []).length).toBeGreaterThanOrEqual(8);
  });

  it('滑块、复选框用系统强调色，不再是 Windows 自带样子', () => {
    expect(css).toContain('input[type="range"]::-webkit-slider-thumb');
    expect(css).toContain('accent-color: var(--accent)');
  });

  it('聊天气泡是 iMessage 风格：不加边框和阴影；顶栏按钮平时透明', () => {
    const chat = read('src/ui/ChatWindow.tsx');
    expect(chat).not.toContain("border: isUser ? 'none' : '1px solid var(--border-subtle)'");
    expect(chat).toContain("style={{ background: 'var(--chat-bg)' }}");
    for (const ui of ['history', 'reminder', 'settings']) {
      const at = chat.indexOf(`data-ui="${ui}"`);
      const cls = chat.indexOf('className="', at);
      expect(chat.slice(cls, chat.indexOf('"', cls + 11))).toContain('apple-btn-plain');
    }
  });

  it('右键菜单和下拉菜单：鼠标所在那一项整块变蓝、白字（macOS 菜单）', () => {
    const menu = read('src/ui/petContextMenu.ts');
    expect(menu).toContain('--xh-menu-hover: #0071e3;');
    expect(menu).toContain('--xh-menu-hover-text: #ffffff;');
    const primitives = read('src/ui/components/ApplePrimitives.tsx');
    expect(primitives).toContain("background: highlighted ? 'var(--accent-fill)' : 'transparent'");
  });
});
