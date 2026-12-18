// 第四轮“体验找茬”修掉的问题，各自的回归测试（默认值、快捷键、菜单名字、文案等）。
import { describe, expect, it } from 'vitest';
import { DEFAULT_APP_SETTINGS } from '../src/bridge/tauriBridge';
import {
  BEHAVIOR_PRESETS,
  behaviorPresetOf,
  DEFAULT_SHORTCUTS,
  shortcutTakenNote,
} from '../src/ui/panels/shared';

const nodeProcess = (
  globalThis as unknown as {
    process: {
      cwd(): string;
      getBuiltinModule(name: 'node:fs'): {
        readFileSync(path: string, encoding: 'utf8'): string;
      };
    };
  }
).process;
const fs = nodeProcess.getBuiltinModule('node:fs');
const ROOT = nodeProcess.cwd();
const readSource = (rel: string): string => fs.readFileSync(`${ROOT}/${rel}`, 'utf8');

describe('默认不打扰', () => {
  it('第一次打开就是“安静伴读”：只在附近、很少动、不爬窗', () => {
    expect(DEFAULT_APP_SETTINGS).toMatchObject({
      roam_range: 'compact',
      roam_frequency: 'low',
      window_interaction: false,
    });
    expect(
      behaviorPresetOf(
        DEFAULT_APP_SETTINGS.roam_range!,
        DEFAULT_APP_SETTINGS.roam_frequency!,
        DEFAULT_APP_SETTINGS.window_interaction!,
      ),
    ).toBe('quiet_buddy');
    // 后端默认值也一样
    const storage = readSource('src-tauri/src/storage.rs');
    expect(storage).toMatch(/roam_range: RoamRange::Compact,\s*roam_frequency: RoamFrequency::Low,\s*window_interaction: false/);
  });

  it('三档预设互不相同，自定义组合识别为 custom', () => {
    const keys = BEHAVIOR_PRESETS.map((p) => `${p.range}/${p.frequency}/${p.windows}`);
    expect(new Set(keys).size).toBe(3);
    expect(behaviorPresetOf('wide', 'low', false)).toBe('custom');
  });
});

describe('快捷键不撞车', () => {
  it('前端记录的默认键和 Rust 的 DEFAULTS 一致，且全是 Ctrl+Alt+Shift 组合', () => {
    const rust = readSource('src-tauri/src/shortcuts.rs');
    for (const [action, key] of Object.entries(DEFAULT_SHORTCUTS)) {
      expect(rust).toContain(`("${action}", &["${key}"])`);
      expect(key.startsWith('Ctrl+Alt+Shift+')).toBe(true);
    }
  });

  it('默认键没注册上时，设置里说明被占用；还没读到状态时不乱报', () => {
    expect(shortcutTakenNote('chat', {})).toBe('');
    expect(shortcutTakenNote('chat', { chat: 'Ctrl+Alt+Shift+C' })).toBe('');
    expect(shortcutTakenNote('office', { office: null })).toBe('');
    expect(shortcutTakenNote('chat', { chat: null })).toContain('Ctrl+Alt+Shift+C');
    expect(shortcutTakenNote('chat', { chat: null })).toContain('被别的软件占用');
  });
});

describe('陪看的隐私说明不过度承诺', () => {
  it('说“尽量跳过”，并提醒无痕窗口不一定认得出来', () => {
    const watch = readSource('src/ui/panels/WatchSheet.tsx');
    expect(watch).toContain('尽量跳过');
    expect(watch).toContain('无痕窗口不一定认得出来');
    expect(watch).not.toContain('会自动跳过不截');
  });
});
