import React from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { QuickToolsPanel } from '../src/ui/office/QuickToolsPanel';

const tauri = vi.hoisted(() => ({ invoke: vi.fn() }));
vi.mock('@tauri-apps/api/core', () => ({ invoke: tauri.invoke }));

const nodeProcess = (
  globalThis as unknown as {
    process: {
      cwd(): string;
      getBuiltinModule(name: 'node:fs'): { readFileSync(path: string, encoding: 'utf8'): string };
    };
  }
).process;
const fs = nodeProcess.getBuiltinModule('node:fs');
const ROOT = nodeProcess.cwd();
const read = (rel: string): string => fs.readFileSync(`${ROOT}/${rel}`, 'utf8');

type Args = Record<string, unknown>;
/** 按命令名给结果的假后台；没写的命令返回 null */
let backend: Record<string, (args: Args) => unknown>;
let root: Root;
let host: HTMLElement;

const render = (workspacePath: string | null) =>
  React.act(async () => root.render(React.createElement(QuickToolsPanel, { workspacePath, binaryStatus: null })));
const click = (sel: string) => React.act(async () => host.querySelector<HTMLButtonElement>(sel)!.click());
const msg = () => host.querySelector('[data-field="quick-tools-msg"]')?.textContent ?? '';
const undoButton = () => host.querySelector<HTMLButtonElement>('[data-action="local-organize-undo"]');
const calls = (cmd: string) => tauri.invoke.mock.calls.filter((c) => c[0] === cmd).map((c) => c[1] as Args);
const plan = (n: number) =>
  Array.from({ length: n }, (_, i) => ({ fromRel: `${i}.txt`, toRel: `整理归档-文档/${i}.txt`, category: '文档' }));

beforeEach(async () => {
  backend = {};
  tauri.invoke.mockImplementation(async (cmd: string, args: Args) => backend[cmd]?.(args) ?? null);
  host = document.body.appendChild(document.createElement('div'));
  root = createRoot(host);
  await render('D:/下载');
  await click('[data-action="toggle-quick-tools"]');
  await click('[data-tool-tab="organize"]');
});
afterEach(() => {
  React.act(() => root.unmount());
  vi.resetAllMocks();
  document.body.innerHTML = '';
});

describe('按类型归类：提醒和撤销', () => {
  it('像代码项目时，方案上面先提醒一句；普通文件夹没有', async () => {
    backend.office_local_organize_preview = () => [{ ...plan(1)[0], warning: '这个文件夹看着像一个代码项目。' }];
    await click('[data-action="local-organize-preview"]');
    const warning = host.querySelector('[data-ui="organize-warning"]')!;
    expect(warning.textContent).toBe('这个文件夹看着像一个代码项目。');
    const confirm = host.querySelector('[data-action="local-organize-apply"]')!;
    expect(warning.compareDocumentPosition(confirm) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();

    backend.office_local_organize_preview = () => plan(2);
    await click('[data-action="local-organize-preview"]');
    expect(host.querySelector('[data-ui="organize-warning"]')).toBeNull();
  });

  it('归类完出现「撤销这次归类」；几批算同一次，下一次归类是新的一次', async () => {
    expect(undoButton()).toBeNull();
    let total = 0;
    backend.office_local_organize_preview = () => plan(450);
    backend.office_local_organize_apply = (a) => {
      const n = (a.moves as unknown[]).length;
      total += n;
      return { moved: n, skipped: [], undo: { count: total, atEpoch: 1 } };
    };
    await click('[data-action="local-organize-preview"]');
    await click('[data-action="local-organize-apply"]');
    expect(undoButton()!.textContent).toBe('撤销这次归类（450 个文件）');
    const runs = calls('office_local_organize_apply').map((a) => a.runId);
    expect(runs).toHaveLength(3);
    expect(runs[0]).toBeTruthy();
    expect(new Set(runs).size).toBe(1);

    backend.office_local_organize_undo = () => ({ restored: 450, skipped: [] });
    await click('[data-action="local-organize-undo"]');
    expect(calls('office_local_organize_undo')).toEqual([{ workspacePath: 'D:/下载' }]);
    expect(msg()).toBe('已把 450 个文件放回原处。');
    expect(undoButton()).toBeNull();

    await click('[data-action="local-organize-preview"]');
    await click('[data-action="local-organize-apply"]');
    expect(calls('office_local_organize_apply').at(-1)!.runId).not.toBe(runs[0]);
  });

  it('搬到一半出错，已经搬走的也能撤销', async () => {
    let batch = 0;
    backend.office_local_organize_preview = () => plan(300);
    backend.office_local_organize_apply = () => {
      if (batch++) throw new Error('这个文件夹找不到了');
      return { moved: 200, skipped: [], undo: { count: 200, atEpoch: 1 } };
    };
    await click('[data-action="local-organize-preview"]');
    await click('[data-action="local-organize-apply"]');
    expect(msg()).toContain('只归类了 200 个文件就停了');
    expect(undoButton()!.textContent).toBe('撤销这次归类（200 个文件）');
  });

  it('有的放不回去：说清是哪个、为什么；还能再试的留着按钮', async () => {
    backend.office_local_organize_undo_info = () => ({ count: 3, atEpoch: 1_766_000_000 });
    await render('D:/别处');
    backend.office_local_organize_undo = () => ({
      restored: 2,
      skipped: ['a.txt（原来的位置已经有同名文件了，没有覆盖它）'],
      undo: { count: 1, atEpoch: 1_766_000_000 },
    });
    await click('[data-action="local-organize-undo"]');
    expect(msg()).toBe('已把 2 个文件放回原处，有 1 个没放回去：');
    expect(host.querySelector('[data-ui="organize-skipped"]')!.textContent).toContain('a.txt（原来的位置已经有同名文件了');
    expect(undoButton()!.textContent).toContain('1 个文件');
  });

  it('换文件夹、重启以后按那个文件夹的记录来，按钮上写明是哪天的', async () => {
    backend.office_local_organize_undo_info = (a) =>
      a.workspacePath === 'D:/照片' ? { count: 7, atEpoch: 1_766_000_000 } : null;
    await render('D:/照片');
    expect(undoButton()!.textContent).toMatch(/^撤销\d+月\d+日.*的归类（7 个文件）$/);
    await render('D:/下载');
    expect(undoButton()).toBeNull();
  });

  it('换了文件夹以后，上一个文件夹慢吞吞回来的记录不能显示出来', async () => {
    let answer: (v: unknown) => void = () => {};
    backend.office_local_organize_undo_info = (a) =>
      a.workspacePath === 'D:/慢' ? new Promise((r) => (answer = r)) : null;
    await render('D:/慢');
    await render('D:/下载');
    await React.act(async () => answer({ count: 9, atEpoch: 1 }));
    expect(undoButton()).toBeNull();
  });

  it('查不到记录时不吓人：不显示按钮，也不报错', async () => {
    backend.office_local_organize_undo_info = () => {
      throw new Error('坏了');
    };
    await render('D:/坏');
    expect(undoButton()).toBeNull();
    expect(msg()).toBe('');
  });

  it('新命令在后台登记了，而且只让整理文件窗口用', () => {
    const main = read('src-tauri/src/main.rs');
    const tools = read('src-tauri/src/office/local_tools.rs');
    for (const cmd of ['office_local_organize_undo_info', 'office_local_organize_undo']) {
      expect(main).toContain(`office::local_tools::${cmd},`);
      const body = tools.slice(tools.indexOf(`pub fn ${cmd}(`));
      expect(body.slice(0, body.indexOf('\n}\n'))).toContain('office_only(&window)?;');
    }
  });

  it('界面预览的假后台也能走完归类和撤销', async () => {
    const fake = await import('../src/preview/fakeTauri');
    tauri.invoke.mockImplementation(fake.invoke as never);
    await click('[data-action="local-organize-preview"]');
    expect(host.querySelector('[data-ui="organize-warning"]')).not.toBeNull();
    await click('[data-action="local-organize-apply"]');
    await click('[data-action="local-organize-undo"]');
    expect(msg()).toBe('已把 2 个文件放回原处。');
  });
});
