import type { CompanionSignal } from '../../scene/companion';
import type { RoamFrequency, RoamRange } from '../../types/protocol';

export const REMEMBER_PREFS_KEY = 'xiaohei.remember-preferences';

export const SIGNAL_FIELDS: ReadonlyArray<{ key: CompanionSignal; label: string }> = [
  { key: 'focus', label: '前台应用与标题' },
  { key: 'music', label: '音乐' },
  { key: 'power', label: '电源' },
  { key: 'idle', label: '空闲时长' },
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
  office: '办公',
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

export const GUIDE_STEPS: ReadonlyArray<{ title: string; text: string }> = [
  {
    title: '和小黑互动',
    text: '轻点小黑打招呼、连点触发趣味动作，在头顶轻轻滑过抚摸，按住任意部位即可拎起换位置；双击小黑、点击气泡或按 Alt+C 打开聊天，右键可打开更多功能。',
  },
  {
    title: '一起看屏幕',
    text: '点击顶栏的陪看胶囊，选定想陪伴的窗口后开始。系统托盘可随时暂停，锁屏或进入专注后会温柔静默。',
  },
  {
    title: '连接你的模型',
    text: '支持 DeepSeek 官方或任意兼容 OpenAI 接口的模型地址与模型 ID。填好即可开始对话与表演编舞。',
  },
];
