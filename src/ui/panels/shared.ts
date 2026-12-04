import type { CompanionSignal } from '../../scene/companion';

export const REMEMBER_PREFS_KEY = 'xiaohei.remember-preferences';

export const SIGNAL_FIELDS: ReadonlyArray<{ key: CompanionSignal; label: string }> = [
  { key: 'focus', label: '前台应用与标题' },
  { key: 'music', label: '音乐' },
  { key: 'power', label: '电源' },
  { key: 'idle', label: '空闲时长' },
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
