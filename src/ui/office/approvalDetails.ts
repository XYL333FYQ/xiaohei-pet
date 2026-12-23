/** 把审批卡要给用户看的东西从原始参数里挑出来：要运行的命令、要改的文件、改了哪几行。 */

export interface ApprovalDetails {
  /** 一句话说这是哪类操作，比如“运行命令” */
  kind: string | null;
  /** 小黑自己写的说明；组件自动生成的英文（“Create file …”）不要 */
  note: string | null;
  command: string | null;
  url: string | null;
  /** 要动的文件（完整路径） */
  file: string | null;
  diff: DiffLine[] | null;
  /** 太长没显示出来的行数 */
  hiddenLines: number;
  /** 内容太长，后台只给了一部分（大文件只留改动附近的几行） */
  shortened: boolean;
}

export interface DiffLine {
  sign: '+' | '-' | ' ';
  text: string;
}

const MAX_LINES = 200;
const MAX_LINE_CHARS = 400;
const CONTEXT = 2;

const KINDS: Record<string, string> = {
  bash: '运行命令',
  write: '新建或改写文件',
  edit: '修改文件',
  multiedit: '修改文件',
  download: '从网上下载文件',
  fetch: '打开网页',
  agentic_fetch: '打开网页',
  view: '查看文件',
  ls: '查看文件夹',
};

/** 把会让文字倒着显示或看不见的控制字符换成可见符号，免得命令看起来是另一个样子。 */
export function visibleText(text: string): string {
  return text.replace(/[\u200b-\u200f\u202a-\u202e\u2060-\u2069\ufeff]/g, '\ufffd');
}

function lines(text: string): string[] {
  if (!text) return [];
  const all = text.split(/\r?\n/);
  if (all[all.length - 1] === '') all.pop();
  return all;
}

/** 掐掉前后相同的部分，中间的旧行标 -，新行标 +，前后各留两行方便认位置。 */
export function lineDiff(before: string, after: string): { diff: DiffLine[]; hiddenLines: number } {
  const a = lines(before);
  const b = lines(after);
  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start += 1;
  let endA = a.length;
  let endB = b.length;
  while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) {
    endA -= 1;
    endB -= 1;
  }
  const clip = (text: string) => (text.length > MAX_LINE_CHARS ? `${text.slice(0, MAX_LINE_CHARS)}…` : text);
  const mark = (sign: DiffLine['sign']) => (text: string): DiffLine => ({ sign, text: visibleText(clip(text)) });
  const removed = a.slice(start, endA);
  const added = b.slice(start, endB);
  // 旧的新的各占一半，免得删得多时新内容一行都看不到
  const half = MAX_LINES / 2;
  const keepRemoved = Math.max(half, MAX_LINES - added.length);
  const shownRemoved = removed.slice(0, keepRemoved);
  const shownAdded = added.slice(0, Math.max(half, MAX_LINES - shownRemoved.length));
  return {
    diff: [
      ...a.slice(Math.max(0, start - CONTEXT), start).map(mark(' ')),
      ...shownRemoved.map(mark('-')),
      ...shownAdded.map(mark('+')),
      ...a.slice(endA, endA + CONTEXT).map(mark(' ')),
    ],
    hiddenLines: removed.length + added.length - shownRemoved.length - shownAdded.length,
  };
}

export function approvalDetails(request: { tool_name?: string; description?: string; params?: unknown }): ApprovalDetails {
  const params = (request.params && typeof request.params === 'object' ? request.params : {}) as Record<string, unknown>;
  const str = (key: string) => (typeof params[key] === 'string' && params[key] ? (params[key] as string) : null);
  const command = str('command');
  const url = str('url');
  const after = typeof params.new_content === 'string' ? params.new_content : null;
  const compared = after === null ? null : lineDiff(str('old_content') ?? '', after);
  const file = str('file_path');
  const kind = KINDS[(request.tool_name ?? '').toLowerCase()] ?? null;
  // 认不出是哪类操作时，卡片标题直接用 description，这里不重复
  const note = kind && [str('description'), request.description].find((d) => d && /^[\u3400-\u9fff]/.test(d));
  return {
    kind,
    note: note ? visibleText(note) : null,
    command: command && visibleText(command),
    url: url && visibleText(url),
    file: file && visibleText(file),
    diff: compared && compared.diff.length ? compared.diff : null,
    hiddenLines: compared?.hiddenLines ?? 0,
    shortened: params.shortened === true,
  };
}

/** 完整路径是不是在选好的文件夹外面。相对路径按在里面算；带 .. 的一律当成外面。 */
export function isOutsideFolder(target: string | null | undefined, folder: string | null): boolean {
  if (!target || !folder) return false;
  const norm = (p: string) =>
    p.replace(/\\/g, '/').replace(/^\/\/\?\/(UNC\/)?/i, (_, unc) => (unc ? '//' : '')).replace(/\/+$/, '').toLowerCase();
  const path = norm(target);
  if (/(^|\/)\.\.(\/|$)/.test(path)) return true;
  if (!/^([a-z]:|\/)/.test(path)) return false;
  const root = norm(folder);
  return path !== root && !path.startsWith(`${root}/`);
}
