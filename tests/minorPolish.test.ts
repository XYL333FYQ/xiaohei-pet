import { describe, expect, it } from 'vitest';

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
const SOURCES = fs
  .readdirSync(`${ROOT}/src`, { recursive: true })
  .filter((f) => /\.(tsx?|css|json)$/.test(f))
  .map((f) => ({ file: `src/${f}`, text: read(`src/${f}`) }));
/** 去掉注释行，只留用户可能看到的内容 */
const code = (text: string) =>
  text
    .split('\n')
    .filter((line) => !/^\s*(\/\/|\*|\/\*|\{\/\*)/.test(line))
    .join('\n');

describe('小毛病：视觉统一（体验找茬 小1–小3）', () => {
  it('圆角只用 8 / 12 / 16 三档', () => {
    const radii = new Set<string>();
    for (const { text } of SOURCES) {
      for (const m of text.matchAll(/rounded-\[(\d+(?:\.\d+)?)px\]/g)) radii.add(m[1]);
    }
    expect([...radii].sort()).toEqual(['12', '16', '8']);
  });

  it('字号没有半像素', () => {
    for (const { file, text } of SOURCES) {
      const half = text.match(/text-\[\d+\.\d+px\]|font-size:\s*\d+\.\d+px|font:\s*(?:\d{3}\s+)?\d+\.\d+px/);
      expect(`${file} ${half?.[0] ?? ''}`).toBe(`${file} `);
    }
  });

  it('右键菜单用 lucide 图标，和面板同一套', () => {
    const menu = read('src/ui/petContextMenu.ts');
    expect(menu).toContain('lucide');
  });
});

describe('小毛病：标点和语气（体验找茬 小4–小16）', () => {
  it('界面文字里没有半角波浪号', () => {
    for (const { file, text } of SOURCES) {
      const strings = code(text).match(/(['"`])(?:(?!\1).)*[\u4e00-\u9fff](?:(?!\1).)*\1/g) ?? [];
      for (const s of strings) expect(`${file} ${s.includes('~') ? s : ''}`).toBe(`${file} `);
    }
  });

  it('中文文案旁不用半角括号', () => {
    const quick = read('src/ui/office/QuickToolsPanel.tsx');
    expect(quick).toContain('扩展名（如 md）');
    expect(quick).toContain('确认归类（{organizePlan.length} 个文件）');
    expect(quick).not.toMatch(/确认执行 \(/);
  });

  it('生硬的说法都换掉了', () => {
    const banned = [
      '办公过程遇到了一点状况',
      '过程执行记录',
      '交给小黑办公',
      '轻量工具箱',
      '无需引擎',
      '离线工具可用\'',
      '小黑办公已就绪',
      '顶层归档',
      '顶层目录',
      '10,000',
      '本会话自动放行',
      '本会话允许',
      '段记录',
      '复制内容',
      '点右上方徽章',
    ];
    for (const { file, text } of SOURCES) {
      const body = code(text);
      for (const word of banned) expect(`${file} ${body.includes(word) ? word : ''}`).toBe(`${file} `);
    }
  });

  it('数字用“1 万”，状态写成人话', () => {
    expect(read('src/ui/office/QuickToolsPanel.tsx')).toContain('只数了前 1 万个');
    const office = read('src/ui/OfficeWindow.tsx');
    expect(office).toContain("'可以开始了'");
    expect(office).toContain('这一步有风险，每次都要你单独确认');
    expect(read('src/ui/panels/HistoryDrawer.tsx')).toContain('条聊天记录');
  });
});
