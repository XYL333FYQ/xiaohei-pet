import React from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AppleSelect, AppleSwitch } from '../src/ui/components/ApplePrimitives';

const nodeProcess = (
  globalThis as unknown as {
    process: {
      cwd(): string;
      getBuiltinModule(name: 'node:fs'): { readFileSync(path: string, encoding: 'utf8'): string };
    };
  }
).process;
const read = (rel: string): string =>
  nodeProcess.getBuiltinModule('node:fs').readFileSync(`${nodeProcess.cwd()}/${rel}`, 'utf8').replace(/\r\n/g, '\n');

const css = read('src/ui/styles/apple-ui.css');
const TSX = [
  'src/ui/ChatWindow.tsx',
  'src/ui/OfficeWindow.tsx',
  'src/ui/office/QuickToolsPanel.tsx',
  'src/ui/components/ApplePrimitives.tsx',
  'src/ui/components/MarkdownView.tsx',
  'src/ui/panels/SettingsSheet.tsx',
  'src/ui/panels/HistoryDrawer.tsx',
  'src/ui/panels/ReminderSheet.tsx',
  'src/ui/panels/WatchSheet.tsx',
  'src/ui/panels/OnboardingSheet.tsx',
];

describe('深色模式跟着系统走', () => {
  it('原生滚动条、数字框、复选框也跟深浅色：声明了 color-scheme', () => {
    expect(css).toContain('color-scheme: light dark;');
  });

  it('界面里不再写死颜色，只留压在蓝底上的白字和阴影', () => {
    for (const file of TSX) {
      const src = read(file).replace(/boxShadow:[^\n]*/g, '');
      const hard = [...src.matchAll(/'(#[0-9a-fA-F]{3,8}|rgba?\([^)]*\))'/g)].map((m) => m[1]);
      expect(hard.filter((c) => !/^#f{3,6}$/i.test(c) && c !== 'rgba(0,0,0,0.18)'), file).toEqual([]);
    }
  });

  it('深浅色只靠 CSS 切换，没有在脚本里只读一次系统主题', () => {
    for (const file of [...TSX, 'src/petBootstrap.ts', 'src/scene/petDirector.ts', 'src/ui/petContextMenu.ts', 'src/ui/petStatusCapsule.ts']) {
      expect(read(file), file).not.toMatch(/matchMedia[^\n]*prefers-color-scheme/);
    }
  });

  it('打开窗口先铺对应底色：普通窗口才标记，透明的桌宠和截图窗口不标；CSP 不许内联脚本', () => {
    const html = read('index.html');
    expect(html).toContain('<script src="/window-theme.js"></script>');
    expect(html).toContain('html[data-window]');
    expect(html).not.toMatch(/<script(?![^>]*src=)[^>]*>/);
    const run = (search: string): string | null => {
      const attrs: Record<string, string> = {};
      new Function('location', 'document', read('public/window-theme.js'))(
        { search },
        { documentElement: { setAttribute: (k: string, v: string) => { attrs[k] = v; } } }
      );
      return attrs['data-window'] ?? null;
    };
    expect(run('?window=chat')).toBe('chat');
    expect(run('?window=office')).toBe('office');
    expect(run('?window=capture')).toBeNull();
    expect(run('')).toBeNull();
  });

  it('首屏底色、系统窗口底色和界面底色三处一致', () => {
    const canvas = [...css.matchAll(/--bg-canvas: (#[0-9a-f]{6});/g)].map((m) => m[1]);
    const html = [...read('index.html').matchAll(/background: (#[0-9a-f]{6});/g)].map((m) => m[1]);
    const rust = [...read('src-tauri/src/ui_windows.rs').matchAll(/Color\(0x(\w\w), 0x(\w\w), 0x(\w\w), 0xff\)/g)]
      .map((m) => `#${m[1]}${m[2]}${m[3]}`)
      .reverse();
    expect(canvas).toHaveLength(2);
    expect(html).toEqual(canvas);
    expect(rust).toEqual(canvas);
  });
});

describe('Windows 高对比度和减少动画', () => {
  const forced = css.slice(css.indexOf('@media (forced-colors: active)'));

  it('选中的页签、按下的按钮、下拉高亮、开关和焦点都用系统色重画', () => {
    for (const part of [
      ':focus-visible {\n    outline: 2px solid Highlight',
      '[role="tab"][aria-selected="true"]',
      'button[aria-pressed="true"]',
      '[role="option"][data-highlighted="true"]',
      'input:checked ~ .apple-switch-track',
      '::-webkit-slider-thumb',
    ]) {
      expect(forced).toContain(part);
    }
    expect(read('src/ui/petContextMenu.ts')).toContain('@media (forced-colors: active)');
  });

  it('减少动画时转圈、呼吸点和过渡也停下', () => {
    const reduced = css.slice(css.indexOf('@media (prefers-reduced-motion: reduce)'), css.indexOf('/* Markdown'));
    expect(reduced).toContain('animation-iteration-count: 1 !important');
    expect(reduced).toContain('transition-duration: 0.01ms !important');
  });
});

describe('窄窗口和长内容', () => {
  it('整理文件窗口缩到最小宽度时仍是左右两栏（断点要比窗口最小宽度小）', () => {
    const min = Number(/\.min_inner_size\((\d+)\.?/.exec(read('src-tauri/src/office.rs'))![1]);
    const office = read('src/ui/OfficeWindow.tsx');
    const bp = /flex-1 flex-col overflow-hidden (sm|md|lg):flex-row/.exec(office)![1] as 'sm' | 'md' | 'lg';
    expect({ sm: 640, md: 768, lg: 1024 }[bp]).toBeLessThanOrEqual(min);
    // 文字放大后上下排时，左栏不能把对话区挤没
    expect(office).toContain('xoffice-sidebar flex max-h-[42%]');
  });

  it('宽表格留住列宽、横向滚动；长网址折行；搜索框只有一个清空叉', () => {
    expect(css).toMatch(/\.apple-prose td \{[^}]*min-width: 5\.5em/);
    expect(read('src/ui/components/MarkdownView.tsx')).toContain('my-2 overflow-x-auto');
    expect(css).toMatch(/\.apple-window \{[^}]*overflow-wrap: break-word/);
    expect(css).toMatch(/search-cancel-button \{\s*display: none/);
  });

  it('拖文件到小黑身上的提示卡写明宽度，按钮的字不折行', () => {
    const src = read('src/petBootstrap.ts');
    const card = src.slice(src.indexOf("dataset.ui = 'drop-prompt'"), src.indexOf('container.appendChild(dropPromptEl)'));
    expect(card).toContain('width:min(264px,calc(100vw - 16px))');
    expect(card.match(/order:2;flex:1 0 auto;white-space:nowrap/g)).toHaveLength(2);
  });
});

describe('下拉菜单的滚动', () => {
  let host: HTMLDivElement;
  let root: ReturnType<typeof createRoot>;
  const scrolled: string[] = [];
  const original = Element.prototype.scrollIntoView;

  beforeEach(() => {
    (globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    scrolled.length = 0;
    Element.prototype.scrollIntoView = function (this: Element) {
      scrolled.push(this.getAttribute('role') === 'listbox' ? '菜单' : (this.textContent ?? ''));
    };
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
  });

  afterEach(() => {
    React.act(() => root.unmount());
    host.remove();
    Element.prototype.scrollIntoView = original;
  });

  it('打开时把菜单滚进来；方向键选到哪项就滚到哪项；鼠标移过不滚', () => {
    const options = Array.from({ length: 12 }, (_, i) => ({ value: String(i), label: `窗口${i}` }));
    React.act(() =>
      root.render(
        React.createElement(AppleSelect, { ariaLabel: '选择目标', dataField: 'target', options, value: '3', onChange: vi.fn() })
      )
    );
    React.act(() => host.querySelector<HTMLButtonElement>('[data-field="target"]')!.click());
    expect(scrolled).toEqual(['菜单', '窗口3']);

    React.act(() => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'End', bubbles: true }));
    });
    expect(scrolled.at(-1)).toBe('窗口11');
    expect(host.querySelector('[data-highlighted="true"]')!.textContent).toBe('窗口11');

    const before = scrolled.length;
    React.act(() => {
      host.querySelectorAll('li')[5].dispatchEvent(new MouseEvent('mousemove', { bubbles: true }));
    });
    expect(host.querySelector('[data-highlighted="true"]')!.textContent).toBe('窗口5');
    expect(scrolled).toHaveLength(before);
  });

  it('开关的轨道和圆钮带着高对比度样式要用的类名', () => {
    React.act(() =>
      root.render(React.createElement(AppleSwitch, { label: '测试', checked: true, onChange: vi.fn() }))
    );
    expect(host.querySelector('input:checked ~ .apple-switch-track')).not.toBeNull();
    expect(host.querySelector('input:checked ~ .apple-switch-thumb')).not.toBeNull();
  });
});
