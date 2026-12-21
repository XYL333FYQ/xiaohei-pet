import { describe, expect, it } from 'vitest';

/**
 * 第 4 轮文字统一：用户能看到的字（前端字符串 + Rust 返回给前端的错误、托盘、窗口标题）
 * 统一叫法、不露技术词、标点用全角、语气不堆「啦/哦/咯」。
 * 词表见 /mnt/project-files/xiaohei-pet-shots/第4轮文字/文字统一表.md
 */

const nodeProcess = (
  globalThis as unknown as {
    process: {
      cwd(): string;
      getBuiltinModule(name: 'node:fs'): {
        readFileSync(path: string, encoding: 'utf8'): string;
        readdirSync(path: string, opts: { recursive: true }): string[];
      };
    };
  }
).process;
const fs = nodeProcess.getBuiltinModule('node:fs');
const ROOT = nodeProcess.cwd();
const read = (rel: string): string => fs.readFileSync(`${ROOT}/${rel}`, 'utf8');
const list = (dir: string, ext: RegExp) =>
  fs
    .readdirSync(`${ROOT}/${dir}`, { recursive: true })
    .filter((f) => ext.test(f))
    .map((f) => `${dir}/${f.replace(/\\/g, '/')}`);

const HAS_CJK = /[\u4e00-\u9fff]/;
const dropComments = (text: string) =>
  text
    .split('\n')
    .filter((line) => !/^\s*(\/\/|\*|\/\*|\{\/\*)/.test(line))
    .join('\n');

/** 前端：引号/模板字符串里、以及 JSX 标签之间带中文的字。开发用的界面预览不算。 */
function frontendStrings(): Array<{ file: string; s: string }> {
  const out: Array<{ file: string; s: string }> = [];
  for (const file of list('src', /\.(tsx?|json)$/)) {
    if (file.startsWith('src/preview/')) continue;
    const body = dropComments(read(file));
    const re = /'(?:[^'\\\n]|\\.)*'|"(?:[^"\\\n]|\\.)*"|`(?:[^`\\]|\\.)*`|>([^<>{}\n]*)</g;
    for (const m of body.matchAll(re)) {
      const s = m[1] ?? m[0];
      if (HAS_CJK.test(s)) out.push({ file, s });
    }
  }
  return out;
}

/**
 * Rust：返回给前端的字符串字面量。跳过单元测试（tests.rs、*_tests.rs、#[cfg(test)] 之后），
 * 也跳过只给模型看的提示词（prompt.rs）、聊天意图里用来“认出”用户说法的关键词表（intent.rs）、
 * 记忆检索的停用词（memory.rs）和识别隐私窗口用的标题清单（privacy.rs）。
 */
const RUST_SKIP = /(?:^|\/)(?:tests\.rs|[a-z_]+_tests\.rs|prompt\.rs|intent\.rs|memory\.rs|privacy\.rs)$/;
function rustStrings(): Array<{ file: string; s: string }> {
  const out: Array<{ file: string; s: string }> = [];
  for (const file of list('src-tauri/src', /\.rs$/)) {
    if (RUST_SKIP.test(file)) continue;
    const body = dropComments(read(file).split('#[cfg(test)]')[0]);
    for (const m of body.matchAll(/"(?:[^"\\\n]|\\.)*"/g)) {
      if (HAS_CJK.test(m[0])) out.push({ file, s: m[0] });
    }
  }
  return out;
}

const ALL = () => [...frontendStrings(), ...rustStrings()];

function offenders(items: Array<{ file: string; s: string }>, test: (s: string) => boolean): string[] {
  return items.filter(({ s }) => test(s)).map(({ file, s }) => `${file}: ${s}`);
}

describe('第 4 轮：用户看到的字统一成大白话', () => {
  it('扫描范围够大（确实扫到了前端和 Rust 的文字）', () => {
    expect(frontendStrings().length).toBeGreaterThan(300);
    expect(rustStrings().length).toBeGreaterThan(200);
  });

  it('不出现技术词和旧叫法（专有名词 DeepSeek、API Key、Windows、Markdown 除外）', () => {
    const banned = [
      '工作区',
      '工作目录',
      '办公',
      '模型服务',
      '模型 ID',
      '云端回复',
      '云端生成',
      '云端流式',
      'JSON',
      'SSE',
      'HTTP ',
      'HTTP）',
      'idecar',
      '侧车',
      '管道',
      'Crush',
      'glTF',
      'GLB',
      'Token',
      'token',
      '句柄',
      '无法初始化',
      '安全拦截',
      '越界',
      '符号链接',
    ];
    const bad = offenders(ALL(), (s) => banned.some((w) => s.includes(w)));
    expect(bad).toEqual([]);
  });

  it('中文旁边不用半角括号、冒号、逗号、问号、感叹号', () => {
    const bad = offenders(ALL(), (s) => /[\u4e00-\u9fff][(),:;!?]|[(),:;!?][\u4e00-\u9fff]/.test(s));
    expect(bad).toEqual([]);
  });

  it('语气温和但不撒娇：不用“啦 / 咯 / 哦”和半角波浪号', () => {
    const bad = offenders(ALL(), (s) => /[啦咯哦]|~/.test(s));
    expect(bad).toEqual([]);
  });

  it('叫 API Key，不叫密钥、Key 单独出现或 DeepSeek 的 Key', () => {
    const items = ALL().filter(({ file, s }) => !(file === 'src/ui/ChatWindow.tsx' && s === "'密钥无效'"));
    expect(offenders(items, (s) => s.includes('密钥'))).toEqual([]);
    expect(offenders(items, (s) => /DeepSeek 的 Key|填好 Key/.test(s))).toEqual([]);
  });

  it('去设置的路径统一写成「设置 → 模型」，不写“去设置里看看”这种找不到地方的话', () => {
    const bad = offenders(ALL(), (s) => /去设置里|在设置中配置|在设置里填写/.test(s));
    expect(bad).toEqual([]);
  });

  it('选的东西叫“文件夹”，不叫“目录”', () => {
    // “当前窗口无权…”这类是程序内部的权限保护，正常用不会看到，不在这里管
    const bad = offenders(ALL(), (s) => s.includes('目录') && !s.includes('无权'));
    expect(bad).toEqual([]);
  });

  it('整理文件这项功能，菜单、窗口标题、快捷键、头顶提示用同一个名字', () => {
    const menu = JSON.parse(read('src/menuLabels.json')) as Record<string, string>;
    expect(Object.values(menu).some((v) => v.startsWith('让小黑整理文件'))).toBe(true);
    expect(read('src-tauri/src/office.rs')).toContain('"小黑 · 整理文件"');
    expect(read('src-tauri/src/desktop_runtime.rs')).toContain('"小黑 · 整理文件"');
    expect(read('src-tauri/src/shortcuts.rs')).toContain('"office" => "整理文件"');
    expect(read('src/ui/panels/shared.ts')).toContain("office: '整理文件'");
    expect(read('src/scene/petDirector.ts')).toContain("'打开整理文件窗口'");
    expect(read('src/ui/OfficeWindow.tsx')).toContain('>整理文件<');
  });

  it('后端出错时会说下一步怎么做（举几个代表）', () => {
    const office = read('src-tauri/src/office.rs');
    expect(office).toContain('点「重新连接」可以接着之前的对话');
    const cloud = read('src-tauri/src/cloud.rs');
    expect(cloud).toContain('"请先在「设置 → 模型」填好 API Key"');
    expect(read('src-tauri/src/office/local_tools.rs')).toContain('请重新选一个');
    // 聊天窗口按关键词给出提示：后端的超时/连不上仍然会落到“网络”这一类
    expect(read('src-tauri/src/cloud.rs')).toContain('"模型回复超时了，请重试"');
  });
});
