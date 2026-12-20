import { describe, expect, it, vi } from 'vitest';
import MENU_LABELS from '../src/menuLabels.json';
import { PetContextMenu, pomodoroMenuLabel, type PetContextMenuState } from '../src/ui/petContextMenu';

function readProjectText(relPath: string): string {
  const nodeProcess = (
    globalThis as unknown as {
      process: { cwd(): string; getBuiltinModule(name: 'node:fs'): { readFileSync(path: string, enc: 'utf8'): string } };
    }
  ).process;
  return nodeProcess.getBuiltinModule('node:fs').readFileSync(`${nodeProcess.cwd()}/${relPath}`, 'utf8');
}

const trayRs = readProjectText('src-tauri/src/tray.rs');
const menuTs = readProjectText('src/ui/petContextMenu.ts');

const baseState: PetContextMenuState = {
  variant: 'black',
  resting: false,
  quiet: false,
  watch: 'off',
  bossHidden: false,
};

function openMenu(state: Partial<PetContextMenuState> = {}) {
  const root = document.createElement('div');
  document.body.appendChild(root);
  const onAction = vi.fn();
  const menu = new PetContextMenu({ root, onAction });
  menu.open(20, 20, { ...baseState, ...state });
  const labels = () =>
    Array.from(root.querySelectorAll<HTMLElement>('[role="menuitem"]'))
      .filter((el) => !el.closest('[hidden]'))
      .map((el) => el.querySelector('.xh-apple-menu-label')?.textContent ?? '');
  return { root, menu, onAction, labels };
}

describe('托盘和右键菜单用同一张功能名表（体验找茬 大13、大16、中1–5）', () => {
  it('Rust 托盘从 menuLabels.json 取名字，表里每个键 Rust 都认识', () => {
    expect(trayRs).toContain('include_str!("../../src/menuLabels.json")');
    for (const key of Object.keys(MENU_LABELS)) {
      expect(trayRs, key).toMatch(new RegExp(`pub ${key}: String`));
    }
  });

  it('两边源码里都不再手写菜单文字，也没有英文提示 Project Xiaohei', () => {
    const chinese = /"[^"\n]*[\u4e00-\u9fa5][^"\n]*"/g;
    const trayMenuCode = trayRs.slice(trayRs.indexOf('pub fn setup_tray'), trayRs.indexOf('fn handle_menu'));
    expect(trayMenuCode.match(chinese) ?? []).toEqual([]);
    expect(trayRs).not.toContain('Project Xiaohei');
    const buildGroups = menuTs.slice(menuTs.indexOf('function buildGroups'), menuTs.indexOf('export class PetContextMenu'));
    expect(buildGroups.match(/'[^'\n]*[\u4e00-\u9fa5][^'\n]*'/g) ?? []).toEqual([]);
    expect(MENU_LABELS.tooltip).toBe('小黑');
  });

  it('主菜单只放常用的几项，“更多”里是提醒、整理文件、换发色、入门引导、设置', () => {
    const { root, labels } = openMenu();
    expect(labels()).toEqual([
      '和小黑聊天',
      '坐下休息',
      '专注模式',
      '开始番茄钟',
      '开始陪看',
      '隐藏小黑',
      '更多',
      '退出',
    ]);
    root.querySelector<HTMLButtonElement>('[data-action="more"]')!.click();
    expect(labels()).toEqual([
      '和小黑聊天',
      '坐下休息',
      '专注模式',
      '开始番茄钟',
      '开始陪看',
      '隐藏小黑',
      '更多',
      '定个提醒',
      '让小黑整理文件',
      '换成白发小黑',
      '入门引导',
      '设置',
      '退出',
    ]);
    expect(root.querySelector('[data-action="more"]')!.getAttribute('aria-expanded')).toBe('true');
  });

  it('陪看开着时能直接停止；番茄钟显示还剩几分钟，和托盘写法一样', () => {
    const { labels, root, onAction } = openMenu({
      watch: 'active',
      pomodoroPhase: 'focus',
      pomodoroMinutesLeft: 12,
      resting: true,
      quiet: true,
      bossHidden: true,
    });
    expect(labels()).toContain('暂停陪看');
    expect(labels()).toContain('停止陪看');
    expect(labels()).toContain('停止番茄钟（专注还剩 12 分钟）');
    expect(labels()).toContain('起来走走');
    expect(labels()).toContain('退出专注');
    expect(labels()).toContain('显示小黑');
    root.querySelector<HTMLButtonElement>('[data-action="tray_watch_stop"]')!.click();
    expect(onAction).toHaveBeenCalledWith('tray_watch_stop');
    expect(pomodoroMenuLabel('break', 0)).toBe('停止番茄钟（休息还剩 1 分钟）');
  });

  it('名字里没有省略号、半角括号和半角波浪号', () => {
    for (const text of Object.values(MENU_LABELS)) {
      expect(text).not.toMatch(/[…()~]|\.\.\./);
    }
  });
});

describe('入门引导（体验找茬 大11、大12、中18）', () => {
  it('第一次见面按 v2 规格不自动弹引导窗，只用气泡说「右键 → 更多 → 入门引导」', () => {
    const uiRs = readProjectText('src-tauri/src/ui_windows.rs');
    const shown = uiRs.slice(uiRs.indexOf('pub fn cmd_welcome_shown'), uiRs.indexOf('#[cfg(test)]'));
    expect(shown).not.toContain('open_onboarding');
    const boot = readProjectText('src/petBootstrap.ts');
    expect(boot).toMatch(/speakLocalNotice\(welcomeMessage\(liveShortcuts\), 12,/);
    expect(trayRs).toContain('MENU_GUIDE');
    expect(MENU_LABELS.guide).toBe('入门引导');
  });
});
