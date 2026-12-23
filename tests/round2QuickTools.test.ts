import React from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { QuickToolsPanel } from '../src/ui/office/QuickToolsPanel';

const tauri = vi.hoisted(() => ({ invoke: vi.fn() }));
vi.mock('@tauri-apps/api/core', () => ({ invoke: tauri.invoke }));

let root: Root | null = null;

function render(path: string | null): void {
  React.act(() => root!.render(React.createElement(QuickToolsPanel, { workspacePath: path, binaryStatus: null })));
}

afterEach(() => {
  React.act(() => root?.unmount());
  root = null;
  vi.clearAllMocks();
  document.body.innerHTML = '';
});

const click = (host: HTMLElement, sel: string) =>
  React.act(() => host.querySelector<HTMLButtonElement>(sel)!.click());

describe('第 2 轮：离线小工具换文件夹', () => {
  it('换了文件夹后，旧文件夹的归类方案不能再点“确认归类”用到新文件夹上', async () => {
    tauri.invoke.mockResolvedValue([{ fromRel: 'a.pdf', toRel: '文档/a.pdf', category: '文档' }]);
    const host = document.body.appendChild(document.createElement('div'));
    root = createRoot(host);
    render('D:/A');
    click(host, '[data-action="toggle-quick-tools"]');
    click(host, '[data-tool-tab="organize"]');
    click(host, '[data-action="local-organize-preview"]');
    await vi.waitFor(() => expect(host.querySelector('[data-action="local-organize-apply"]')).not.toBeNull());

    render('D:/B');
    expect(host.querySelector('[data-action="local-organize-apply"]')).toBeNull();
    expect(host.textContent).not.toContain('a.pdf');
    expect(tauri.invoke).not.toHaveBeenCalledWith('office_local_organize_apply', expect.anything());
  });

  it('请求还在路上时换了文件夹，回来的旧结果直接丢掉', async () => {
    let resolve: (v: unknown) => void = () => {};
    tauri.invoke.mockReturnValue(new Promise((r) => (resolve = r)));
    const host = document.body.appendChild(document.createElement('div'));
    root = createRoot(host);
    render('D:/A');
    click(host, '[data-action="toggle-quick-tools"]');
    click(host, '[data-tool-tab="organize"]');
    click(host, '[data-action="local-organize-preview"]');
    render('D:/B');
    await React.act(async () => {
      resolve([{ fromRel: 'old.txt', toRel: '文本/old.txt', category: '文本' }]);
    });
    expect(host.querySelector('[data-action="local-organize-apply"]')).toBeNull();
    expect(host.textContent).not.toContain('old.txt');
  });

  it('出错用红字提醒，普通说明（没找到）还是灰字', async () => {
    tauri.invoke.mockRejectedValueOnce(new Error('这个文件夹打不开了'));
    const host = document.body.appendChild(document.createElement('div'));
    root = createRoot(host);
    render('D:/A');
    click(host, '[data-action="toggle-quick-tools"]');
    click(host, '[data-action="local-overview"]');
    const msg = () => host.querySelector<HTMLElement>('[data-field="quick-tools-msg"]');
    await vi.waitFor(() => expect(msg()?.textContent).toBe('这个文件夹打不开了'));
    expect(msg()!.getAttribute('role')).toBe('alert');
    expect(msg()!.style.color).toBe('var(--danger)');

    click(host, '[data-tool-tab="organize"]');
    // 切到这页时会先查一次有没有能撤销的归类，所以假结果放在切页之后
    tauri.invoke.mockResolvedValueOnce([]);
    click(host, '[data-action="local-organize-preview"]');
    await vi.waitFor(() => expect(msg()?.textContent).toContain('已经很整齐'));
    expect(msg()!.getAttribute('role')).toBe('status');
    expect(msg()!.style.color).toBe('var(--text-secondary)');
  });

  it('折叠按钮和分页按钮告诉读屏现在是开还是关、选的是哪页', () => {
    const host = document.body.appendChild(document.createElement('div'));
    root = createRoot(host);
    render('D:/A');
    const toggle = host.querySelector('[data-action="toggle-quick-tools"]')!;
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
    click(host, '[data-action="toggle-quick-tools"]');
    expect(toggle.getAttribute('aria-expanded')).toBe('true');
    expect(host.querySelector('[data-tool-tab="overview"]')!.getAttribute('aria-pressed')).toBe('true');
    click(host, '[data-tool-tab="search"]');
    expect(host.querySelector('[data-tool-tab="overview"]')!.getAttribute('aria-pressed')).toBe('false');
    expect(host.querySelector('[data-tool-tab="search"]')!.getAttribute('aria-pressed')).toBe('true');
  });

  it('查找页的两个输入框都有名字，不只靠灰色提示字', () => {
    const host = document.body.appendChild(document.createElement('div'));
    root = createRoot(host);
    render('D:/A');
    click(host, '[data-action="toggle-quick-tools"]');
    click(host, '[data-tool-tab="search"]');
    expect(host.querySelector('[data-field="local-search-query"]')!.getAttribute('aria-label')).toBe('要找的文字');
    expect(host.querySelector('[data-field="local-search-ext"]')!.getAttribute('aria-label')).toContain('扩展名');
  });
});
