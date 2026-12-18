import { describe, expect, it } from 'vitest';
import { SCOPE_NOTES } from '../src/ui/panels/WatchSheet';
import { officeEmptyHint } from '../src/ui/OfficeWindow';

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

const UI_FILES = [
  'src/ui/ChatWindow.tsx',
  'src/ui/OfficeWindow.tsx',
  'src/ui/panels/SettingsSheet.tsx',
  'src/ui/panels/WatchSheet.tsx',
  'src/ui/office/QuickToolsPanel.tsx',
];

/** 只看用户能读到的中文/英文字面量：引号或 JSX 文本里的，不看注释 */
function visibleText(src: string): string {
  return src
    .split('\n')
    .filter((line) => !/^\s*(\/\/|\*|\/\*)/.test(line))
    .join('\n');
}

describe('中等问题：界面文案改成大白话（体验找茬 中1–中16）', () => {
  it('界面上不再出现术语和旧名字', () => {
    const banned = ['设置与记忆', '模型 ID', 'Base URL', 'MiB', '本轮深思', '组织语言', 'DeepSeek Flash', 'Crush 引擎', '轻量工具箱', 'API 地址'];
    for (const file of UI_FILES) {
      const text = visibleText(read(file));
      for (const word of banned) {
        expect(`${file}: ${text.includes(word) ? word : ''}`).toBe(`${file}: `);
      }
    }
  });

  it('陪看范围三个选项都有一句说明', () => {
    expect(Object.keys(SCOPE_NOTES).sort()).toEqual(['app', 'foreground', 'window']);
    for (const note of Object.values(SCOPE_NOTES)) expect(note.length).toBeGreaterThan(8);
    expect(read('src/ui/panels/WatchSheet.tsx')).toContain('data-field="scope-note"');
  });

  it('办公权限三档用日常说法，选「不用问我」会提醒会直接改文件', () => {
    const src = read('src/ui/OfficeWindow.tsx');
    for (const label of ['只出主意', '先问我', '不用问我']) expect(src).toContain(`label: '${label}'`);
    expect(src).toContain('小黑会直接改这个文件夹里的文件');
  });

  it('第一次打开办公窗口就说明它是做什么的', () => {
    expect(officeEmptyHint(false, false)).toContain('只会动这个文件夹里的东西');
    expect(officeEmptyHint(false, true)).toContain('设置 → 模型');
    expect(officeEmptyHint(true, true)).toContain('Enter');
  });

  it('专注、朗读、模型页的叫法', () => {
    const src = read('src/ui/panels/SettingsSheet.tsx');
    for (const s of ["label: '一直专注'", "label: '不专注'", '读出回复（试用）', '高级（换别家模型时才用）', '恢复 DeepSeek 默认', '清除 API Key']) {
      expect(src).toContain(s);
    }
  });
});
