import React from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { QuickToolsPanel } from '../src/ui/office/QuickToolsPanel';

const tauri = vi.hoisted(() => ({ invoke: vi.fn() }));
vi.mock('@tauri-apps/api/core', () => ({ invoke: tauri.invoke }));

let root: Root;
let host: HTMLElement;
const click = (sel: string) => React.act(async () => host.querySelector<HTMLButtonElement>(sel)!.click());
const msg = () => host.querySelector('[data-field="quick-tools-msg"]')?.textContent ?? '';
const plan = (n: number) =>
  Array.from({ length: n }, (_, i) => ({ fromRel: `${i}.txt`, toRel: `整理归档-文档/${i}.txt`, category: '文档' }));

async function preview(n: number): Promise<void> {
  await click('[data-tool-tab="organize"]');
  tauri.invoke.mockResolvedValueOnce(plan(n));
  await click('[data-action="local-organize-preview"]');
  tauri.invoke.mockClear();
}

beforeEach(async () => {
  host = document.body.appendChild(document.createElement('div'));
  root = createRoot(host);
  React.act(() => root.render(React.createElement(QuickToolsPanel, { workspacePath: 'D:/下载', binaryStatus: null })));
  await click('[data-action="toggle-quick-tools"]');
});
afterEach(() => {
  React.act(() => root.unmount());
  vi.resetAllMocks();
  document.body.innerHTML = '';
});

describe('离线小工具：文件很多、中途出错', () => {
  it('超过 200 个文件也能一次确认归类完；没动的列出是哪个、为什么', async () => {
    await preview(450);
    expect(host.textContent).toContain('确认归类（450 个文件）');
    expect(host.textContent).toContain('后面还有 250 个');
    expect(tauri.invoke).not.toHaveBeenCalled();
    tauri.invoke
      .mockResolvedValueOnce({ moved: 200, skipped: [] })
      .mockResolvedValueOnce({ moved: 199, skipped: ['3.txt（正被别的程序打开着，关掉它再试）'] })
      .mockResolvedValueOnce({ moved: 50, skipped: [] });
    await click('[data-action="local-organize-apply"]');
    expect(tauri.invoke.mock.calls.map((c) => c[1].moves.length)).toEqual([200, 200, 50]);
    expect(msg()).toBe('已归类 449 个文件，有 1 个没动，还在原处：');
    expect(host.querySelector('[data-ui="organize-skipped"]')!.textContent).toContain('3.txt（正被别的程序打开着');
  });

  it('搬到一半出错：说清已经搬了几个、剩下的在哪', async () => {
    await preview(300);
    tauri.invoke.mockResolvedValueOnce({ moved: 200, skipped: [] }).mockRejectedValueOnce('这个文件夹找不到了');
    await click('[data-action="local-organize-apply"]');
    expect(msg()).toBe('只归类了 200 个文件就停了，剩下的都还在原处。这个文件夹找不到了');
    expect(host.querySelector('[data-action="local-organize-apply"]')).toBeNull();
  });

  it('查找：没填字按 Enter 不去找；没找到时说清哪些文件不翻；结果太多时说只列了一部分', async () => {
    await click('[data-tool-tab="search"]');
    const form = host.querySelector('form')!;
    const submit = () => React.act(async () => void form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })));
    await submit();
    expect(tauri.invoke).not.toHaveBeenCalled();
    const field = host.querySelector<HTMLInputElement>('[data-field="local-search-query"]')!;
    React.act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(field, '合同');
      field.dispatchEvent(new Event('input', { bubbles: true }));
    });
    tauri.invoke.mockResolvedValueOnce(Array.from({ length: 100 }, (_, i) => ({ relPath: 'a.txt', line: i, snippet: '合同' })));
    await submit();
    expect(msg()).toContain('只列出前 100 处');
    tauri.invoke.mockResolvedValueOnce([]);
    await submit();
    expect(msg()).toContain('Word、Excel、PDF');
    expect(host.textContent).not.toContain('a.txt');
  });
});
