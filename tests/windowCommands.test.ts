import { describe, expect, it } from 'vitest';

/**
 * Tauri 自己的说明：在 Windows 上，同步命令或事件回调里新建窗口会整个卡死，要放进异步里做。
 * 这里顺着 Rust 源码的调用关系找出所有会走到新建窗口的函数，谁再写成同步的就报出来。
 */
const nodeProcess = (
  globalThis as unknown as {
    process: {
      cwd(): string;
      getBuiltinModule(name: 'node:fs'): {
        readFileSync(path: string, enc: 'utf8'): string;
        readdirSync(path: string, opts: { recursive: true }): string[];
      };
    };
  }
).process;
const fs = nodeProcess.getBuiltinModule('node:fs');
const srcDir = `${nodeProcess.cwd()}/src-tauri/src`;

/** 去掉 `async_runtime::spawn(…)` 里的内容：那里面已经是异步的，新建窗口没问题 */
function withoutSpawned(body: string): string {
  let out = body;
  for (let at = out.indexOf('async_runtime::spawn('); at >= 0; at = out.indexOf('async_runtime::spawn(')) {
    let end = out.indexOf('(', at);
    for (let depth = 0; end < out.length; end++) {
      if (out[end] === '(') depth++;
      if (out[end] === ')' && --depth === 0) break;
    }
    out = out.slice(0, at) + out.slice(end + 1);
  }
  return out;
}

interface RustFn {
  name: string;
  file: string;
  command: boolean;
  isAsync: boolean;
  body: string;
}

function rustFunctions(file: string, source: string): RustFn[] {
  const code = source.replace(/\r\n/g, '\n').replace(/\/\/.*$/gm, '');
  return [...code.matchAll(/^((?:#\[[^\n]*\]\n)*)(?:pub(?:\([^)]*\))? )?(async )?fn (\w+)[\s\S]*?^\}/gm)].map((m) => ({
    name: m[3],
    file,
    command: m[1].includes('#[tauri::command'),
    isAsync: Boolean(m[2]),
    body: withoutSpawned(m[0].slice(m[0].indexOf('{'))),
  }));
}

/** 直接或绕几层会新建窗口的函数 */
function opensWindow(all: RustFn[]): RustFn[] {
  const found = new Set(all.filter((f) => f.body.includes('WebviewWindowBuilder::new')));
  for (let before = -1; before !== found.size; ) {
    before = found.size;
    const names = [...found].map((f) => f.name).join('|');
    if (!names) break;
    for (const f of all) if (new RegExp(`\\b(?:${names})\\(`).test(f.body)) found.add(f);
  }
  return [...found];
}

describe('新建窗口的命令必须是异步的，否则 Windows 上会卡死', () => {
  const all = fs
    .readdirSync(srcDir, { recursive: true })
    .filter((name) => name.endsWith('.rs'))
    .flatMap((name) => rustFunctions(name, fs.readFileSync(`${srcDir}/${name}`, 'utf8')));
  const openers = opensWindow(all);

  it('找得到已知会开窗口的命令（免得哪天正则失灵，检查变成空的）', () => {
    expect(openers.map((f) => f.name)).toEqual(
      expect.arrayContaining(['open_chat', 'cmd_open_chat', 'cmd_open_capture', 'cmd_open_preferences', 'cmd_finish_capture', 'office_open']),
    );
  });

  it('会开窗口的 tauri 命令都是 async', () => {
    expect(openers.filter((f) => f.command && !f.isAsync).map((f) => `${f.file}: ${f.name}`)).toEqual([]);
  });

  it('main() 里的回调（重复启动时唤出聊天窗口）也不直接开窗口', () => {
    expect(openers.filter((f) => f.name === 'main').map((f) => f.file)).toEqual([]);
  });
});
