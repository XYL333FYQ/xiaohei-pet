import type { CompanionSignal } from '../../scene/companion';
import type { RoamFrequency, RoamRange } from '../../types/protocol';

export const REMEMBER_PREFS_KEY = 'xiaohei.remember-preferences';

export const SIGNAL_FIELDS: ReadonlyArray<{ key: CompanionSignal; label: string }> = [
  { key: 'focus', label: '你在用的软件' },
  { key: 'music', label: '音乐' },
  { key: 'power', label: '电量和充电' },
  { key: 'idle', label: '你离开了一会儿' },
];

export type BehaviorPresetId = 'quiet_buddy' | 'daily' | 'lively';

/** 走动节奏三档。只管小黑自己走动，不再顺带改“陪伴”页的说话节奏。 */
export const BEHAVIOR_PRESETS: ReadonlyArray<{
  id: BehaviorPresetId;
  title: string;
  hint: string;
  range: RoamRange;
  frequency: RoamFrequency;
  windows: boolean;
}> = [
  { id: 'quiet_buddy', title: '安静伴读', hint: '2–4 分钟动一次，不爬窗', range: 'compact', frequency: 'low', windows: false },
  { id: 'daily', title: '日常陪伴', hint: '一分钟左右动一次，会爬窗', range: 'normal', frequency: 'medium', windows: true },
  { id: 'lively', title: '活泼探索', hint: '经常走动，满屏乱逛', range: 'wide', frequency: 'high', windows: true },
];

export function behaviorPresetOf(
  range: RoamRange,
  frequency: RoamFrequency,
  windows: boolean,
): BehaviorPresetId | 'custom' {
  return BEHAVIOR_PRESETS.find((p) => p.range === range && p.frequency === frequency && p.windows === windows)?.id ?? 'custom';
}

export const ROAM_RANGE_OPTIONS: ReadonlyArray<{ value: RoamRange; label: string }> = [
  { value: 'compact', label: '只在附近' },
  { value: 'normal', label: '半个屏幕' },
  { value: 'wide', label: '整个屏幕' },
];

export const ROAM_FREQUENCY_OPTIONS: ReadonlyArray<{ value: RoamFrequency; label: string }> = [
  { value: 'low', label: '很少动' },
  { value: 'medium', label: '适中' },
  { value: 'high', label: '经常动' },
];

export const SHORTCUT_NAMES: Readonly<Record<string, string>> = {
  boss: '隐藏 / 显示',
  clipboard: '剪贴板',
  capture: '框选截图',
  watch: '暂停陪看',
  chat: '聊天',
  office: '整理文件',
  focus: '专注',
};

/** 和 src-tauri/src/shortcuts.rs 的 DEFAULTS 一致；没写的项默认不绑。 */
export const DEFAULT_SHORTCUTS: Readonly<Record<string, string>> = {
  boss: 'Ctrl+Alt+Shift+H',
  clipboard: 'Ctrl+Alt+Shift+X',
  capture: 'Ctrl+Alt+Shift+A',
  watch: 'Ctrl+Alt+Shift+P',
  chat: 'Ctrl+Alt+Shift+C',
};

/** 默认键注册失败（多半是被别的软件先占了）时，在设置里说清楚。 */
export function shortcutTakenNote(action: string, shortcuts: Record<string, string | null>): string {
  const fallback = DEFAULT_SHORTCUTS[action];
  if (!fallback || !(action in shortcuts) || shortcuts[action]) return '';
  return `默认的 ${fallback} 被别的软件占用了，换一个组合试试。`;
}

export interface GuideStep {
  title: string;
  text: string;
  icon: 'hand' | 'move' | 'chat' | 'menu';
}

/**
 * 入门引导：每一步只讲一两件事，用大白话；聊天快捷键按设置里真正生效的那个写。
 * 说法和鼠标悬停时的手势提示保持一致（“在头上来回晃鼠标就是摸头”）。
 */
export function guideSteps(
  shortcuts: Record<string, string | null | undefined> = {},
  cloudReady = false,
): GuideStep[] {
  const chatKey = typeof shortcuts.chat === 'string' ? shortcuts.chat.trim() : '';
  // 已经连好模型的人重看引导时，不再说“第一次聊之前要填 API Key”
  const keyNote = cloudReady
    ? '模型已经连好了，直接聊就行。'
    : '第一次聊之前，要在「设置 → 模型」里填好 DeepSeek 的 API Key。';
  return [
    {
      icon: 'hand',
      title: '打个招呼',
      text: '点一下小黑，她会跟你打招呼。鼠标在她头上来回晃，就是摸头。',
    },
    {
      icon: 'move',
      title: '换个地方',
      text: '按住小黑拖到别处再松手。拖的时候轻轻一甩，还能把她扔出去。',
    },
    {
      icon: 'chat',
      title: '和她聊天',
      text: chatKey ? `双击小黑，或者按 ${chatKey}，就能聊天。${keyNote}` : `双击小黑就能聊天。${keyNote}`,
    },
    {
      icon: 'menu',
      title: '更多功能在右键',
      text: '右键小黑，能让她坐下、开专注、开番茄钟，或者陪你看屏幕。想再看这份引导：右键 → 更多 → 入门引导。',
    },
  ];
}
