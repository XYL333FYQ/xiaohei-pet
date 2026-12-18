import React from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { MarkdownView } from '../src/ui/components/MarkdownView';

const tauri = vi.hoisted(() => ({
  invoke: vi.fn().mockResolvedValue(undefined),
}));
vi.mock('@tauri-apps/api/core', () => ({ invoke: tauri.invoke }));

let root: Root | null = null;
let container: HTMLDivElement | null = null;

function renderMarkdown(content: string): HTMLDivElement {
  container = document.body.appendChild(document.createElement('div'));
  root = createRoot(container);
  React.act(() => {
    root!.render(React.createElement(MarkdownView, { content }));
  });
  return container;
}

afterEach(() => {
  if (root) {
    React.act(() => {
      root!.unmount();
    });
    root = null;
  }
  container?.remove();
  container = null;
  delete (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__;
  vi.unstubAllGlobals();
  vi.clearAllMocks();
  document.body.innerHTML = '';
});

describe('MarkdownView', () => {
  it('intercepts external https links via cmd_open_external_url in Tauri runtime', () => {
    (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__ = {};
    const host = renderMarkdown('请查看 [Rust 官网](https://www.rust-lang.org/) 文档。');
    const anchor = host.querySelector<HTMLAnchorElement>('a')!;
    expect(anchor).not.toBeNull();
    expect(anchor.href).toBe('https://www.rust-lang.org/');

    let prevented = false;
    React.act(() => {
      const evt = new MouseEvent('click', { bubbles: true, cancelable: true });
      prevented = !anchor.dispatchEvent(evt);
    });
    expect(prevented).toBe(true);
    expect(tauri.invoke).toHaveBeenCalledWith('cmd_open_external_url', {
      url: 'https://www.rust-lang.org/',
    });
  });

  it('blocks unsafe link protocols and renders raw HTML tags as plain escaped text', () => {
    const md = [
      '[恶意链接](javascript:alert(1))',
      '[本地文件](file:///C:/Windows/win.ini)',
      '<script>window.__xss=1</script>',
      '<img src="x" onerror="alert(2)">',
    ].join('\n\n');

    const host = renderMarkdown(md);
    expect(host.querySelectorAll('a')).toHaveLength(0);
    expect(host.querySelector('script')).toBeNull();
    expect(host.querySelector('img')).toBeNull();
    expect(host.textContent).toContain('<script>window.__xss=1</script>');
    expect(host.textContent).toContain('恶意链接');
    expect((window as unknown as Record<string, unknown>).__xss).toBeUndefined();
  });

  it('copies code block content via clipboard button', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText },
    });

    const host = renderMarkdown('```ts\nconst x = 42;\n```');
    const btn = host.querySelector<HTMLButtonElement>('button[aria-label="复制代码"]')!;
    expect(btn).not.toBeNull();

    await React.act(async () => {
      btn.click();
      await Promise.resolve();
    });

    expect(writeText).toHaveBeenCalledWith('const x = 42;');
    expect(btn.textContent).toContain('已复制');
  });

  it('keeps the asterisks of kaomoji instead of turning them into italics', () => {
    const host = renderMarkdown('好耶 (*^▽^*) 记得*按时*喝水\n\n`a*(b)*c`');
    expect(host.textContent).toContain('(*^▽^*)');
    expect(host.querySelectorAll('em')).toHaveLength(1);
    expect(host.querySelector('em')?.textContent).toBe('按时');
    expect(host.querySelector('code')?.textContent).toBe('a*(b)*c');
  });
});
