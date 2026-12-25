/**
 * 界面预览用的假后台：只在 vite.preview.config.ts 里替换 @tauri-apps/api/core 和 /event。
 * 正式程序不会用到这个文件。返回的都是写死的示例数据，什么都不会真的发出去。
 */
import type { ChatHistory, PendingChatInput } from '../ui/chatTypes';

const params = new URLSearchParams(location.hash.slice(1));
const view = params.get('v') ?? 'chat';

const SAMPLE: ChatHistory = {
  conversation_id: 1,
  messages: [
    { id: 1, role: 'user', text: '下午有点困，帮我想想今晚复习软件工程先看哪几章？' },
    {
      id: 2,
      role: 'assistant',
      reasoning: '考试在下周，先抓分值高、容易丢分的部分，再留时间做题。',
      text:
        '先别急着从第一章往后翻，按**分值和易错程度**排一下：\n\n' +
        '1. **需求分析**：用例图、数据流图，几乎每年必考\n' +
        '2. **软件测试**：白盒的语句/判定覆盖，算题容易丢分\n' +
        '3. **设计模式**：挑 3 个常考的记住类图\n\n' +
        '| 时间 | 做什么 |\n| --- | --- |\n| 19:00 | 需求分析 + 画一张数据流图 |\n| 20:30 | 测试覆盖做 5 道题 |\n\n' +
        '要我帮你出几道覆盖率的练习题吗？',
    },
    { id: 3, role: 'user', text: '好，顺便给我一段判断闰年的代码，我拿来练白盒测试' },
    {
      id: 4,
      role: 'assistant',
      text:
        '给你一段分支比较多、适合练判定覆盖的：\n\n```python\ndef is_leap(year: int) -> bool:\n    if year % 400 == 0:\n        return True\n    if year % 100 == 0:\n        return False\n    return year % 4 == 0\n```\n\n试试用 `2000`、`1900`、`2024`、`2023` 四个输入，看能不能把每个判定的真假都走到。',
    },
  ],
};

const PANEL_INPUT: Record<string, PendingChatInput[]> = {
  settings: [{ kind: 'settings' }],
  'settings-cloud': [{ kind: 'settings' }],
  'settings-companion': [{ kind: 'settings' }],
  'settings-memory': [{ kind: 'settings' }],
  watch: [{ kind: 'watch' }],
  reminder: [{ kind: 'reminder' }],
  onboarding: [{ kind: 'onboarding' }],
};

/** 「第一次打开」那两个预览：还没连模型、没选文件夹，看新用户第一眼看到什么 */
const firstRun = view.startsWith('first-');

let previewOfficeTrust: 'plan' | 'ask' | 'full' = 'ask';
let previewOfficeRevision = 1;

const PREVIEW_MOVES = [
  {
    fromRel: '界面截图.png',
    toRel: '整理归档-图片/界面截图.png',
    category: '图片',
    warning:
      '这个文件夹看着像一个代码项目。项目自己的文件不会动，但图片、文档它可能也在用，挪了可能会出错。拿不准就先别归类。',
  },
  { fromRel: '需求说明.docx', toRel: '整理归档-文档/需求说明.docx', category: '文档' },
];
let previewOrganized: { count: number; atEpoch: number } | null = null;

function officeSample() {
  return {
    path: 'D:\\作业\\软件工程',
    connected: true,
    sessions: [{ id: 's1', title: '整理复习资料' }],
    session: 's1',
    messages: [
      { id: 'm1', role: 'user', text: '把这个文件夹里的 PDF 按章节归类' },
      { id: 'm2', role: 'assistant', text: '好的，我先看看有哪些文件，归类前会先给你看计划。' },
    ],
    permissions: [],
    questions: [],
    trust: previewOfficeTrust,
    ambientAllowed: false,
    busy: false,
    problem: null,
    revision: previewOfficeRevision,
  };
}

const handlers: Record<string, (args?: Record<string, unknown>) => unknown> = {
  cmd_cloud_status: () => ({ chat_configured: !firstRun, model: 'deepseek-flash', base_url: 'https://api.deepseek.com' }),
  cmd_chat_conversations: () =>
    firstRun
      ? []
      : [
          { id: 1, title: '今晚复习软件工程' },
          { id: 2, title: '数据库 SQL 练习' },
          { id: 3, title: '周末去哪儿玩' },
        ],
  cmd_chat_history: () => (view === 'chat' || view === 'history' ? SAMPLE : { conversation_id: null, messages: [] }),
  cmd_take_chat_input: () => PANEL_INPUT[view] ?? [],
  cmd_presence_status: () => ({
    focus: 'auto',
    quiet: false,
    watch: view === 'watch' ? 'off' : 'active',
    scope: 'window',
    target: 'Visual Studio Code',
    reason: '',
    epoch: 1,
  }),
  cmd_shortcut_status: () => ({
    chat: 'Ctrl+Alt+Shift+C',
    boss: 'Ctrl+Alt+Shift+H',
    clipboard: 'Ctrl+Alt+Shift+X',
    capture: 'Ctrl+Alt+Shift+A',
    watch: 'Ctrl+Alt+Shift+P',
    office: null,
    focus: null,
  }),
  cmd_watch_targets: () => [
    { id: 'w1', title: 'Visual Studio Code', app: 'Code.exe' },
    { id: 'w2', title: '软件工程期末复习.pdf', app: 'msedge.exe' },
  ],
  cmd_chat_memories: () => [
    { id: 1, text: '在准备软件工程和数据库的期末考试', category: 'fact', importance: 3 },
    { id: 2, text: '喜欢先看图和例子再看文字', category: 'preference', importance: 2 },
  ],
  cmd_list_custom_animations: () => [],
  cmd_get_autostart: () => false,
  office_status: () =>
    firstRun
      ? {
          path: null,
          connected: false,
          sessions: [],
          session: null,
          messages: [],
          permissions: [],
          questions: [],
          trust: previewOfficeTrust,
          ambientAllowed: false,
          busy: false,
          problem: null,
          revision: previewOfficeRevision,
        }
      : officeSample(),
  // 预览里也能点信任档位（含「不用问我」的确认），不至于点了报错
  office_set_trust: (args) => {
    const next = args?.trust;
    if (next === 'plan' || next === 'ask' || next === 'full') previewOfficeTrust = next;
    previewOfficeRevision += 1;
    return handlers.office_status();
  },
  office_get_provider: () => ({ shared: true, baseUrl: 'https://api.deepseek.com', model: 'deepseek-flash', hasKey: !firstRun }),
  office_check_binary_status: () => ({ ok: true }),
  // 离线小工具的归类和撤销：能完整点一遍，看提醒和撤销按钮长什么样
  office_local_organize_preview: () => (previewOrganized ? [] : PREVIEW_MOVES),
  office_local_organize_apply: (args) => {
    const moves = (args?.moves ?? []) as unknown[];
    previewOrganized = { count: moves.length, atEpoch: Math.floor(Date.now() / 1000) };
    return { moved: moves.length, skipped: [], undo: previewOrganized };
  },
  office_local_organize_undo_info: () => previewOrganized,
  office_local_organize_undo: () => {
    const restored = previewOrganized?.count ?? 0;
    previewOrganized = null;
    return { restored, skipped: [] };
  },
};

export async function invoke<T = unknown>(cmd: string, args?: Record<string, unknown>): Promise<T> {
  const h = handlers[cmd];
  if (h) return h(args) as T;
  return null as T;
}

export async function listen(): Promise<() => void> {
  return () => undefined;
}

export async function emit(): Promise<void> {}

export function convertFileSrc(path: string): string {
  return path;
}
