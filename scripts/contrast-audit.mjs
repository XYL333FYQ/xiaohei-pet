/**
 * 深浅色对比度检查，只用 Node 自带功能：node scripts/contrast-audit.mjs [--all]
 *
 * 1. 从 apple-ui.css 读浅色、深色两套颜色变量；
 * 2. 从 tsx 里找出真实写着的「color」和「background + color」，半透明底先叠到所在窗口的真实底色上；
 * 3. 再加上几处要跨元素才看得出来的嵌套（NESTED，每条都带着源码证据，代码改掉了就会报“证据过期”）；
 * 4. 桌宠窗口上的菜单、胶囊、气泡背后是用户的壁纸，按最亮和最暗两种极端都算。
 * 标准：文字 4.5，图标 3。禁用状态不算。
 */
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
// Windows 上签出的文件是 \r\n 换行，统一成 \n 再匹配
const read = (rel) => readFileSync(join(ROOT, rel), 'utf8').replace(/\r\n/g, '\n');

/* ---------- 颜色计算 ---------- */

export function parseColor(text) {
  const s = text.trim();
  if (s === 'transparent') return [0, 0, 0, 0];
  if (s.startsWith('#')) {
    const hex = s.length === 4 ? [...s.slice(1)].map((c) => c + c).join('') : s.slice(1);
    return [0, 2, 4].map((i) => parseInt(hex.slice(i, i + 2), 16)).concat(1);
  }
  const m = /^rgba?\(([^)]+)\)$/.exec(s);
  if (!m) throw new Error(`看不懂的颜色：${text}`);
  const n = m[1].split(',').map(Number);
  return [n[0], n[1], n[2], n[3] ?? 1];
}

/** 把半透明的 top 叠到不透明的 base 上 */
export function over(top, base) {
  const a = top[3];
  return [0, 1, 2].map((i) => top[i] * a + base[i] * (1 - a)).concat(1);
}

function luminance(c) {
  const [r, g, b] = c.slice(0, 3).map((v) => {
    const x = v / 255;
    return x <= 0.04045 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

/** stack 从最底下的不透明底色开始，一层层往上叠；fg 是最上面的字 */
export function contrastOn(fg, stack) {
  const bg = stack.slice(1).reduce((base, layer) => over(layer, base), stack[0]);
  const [hi, lo] = [luminance(over(fg, bg)), luminance(bg)].sort((a, b) => b - a);
  return (hi + 0.05) / (lo + 0.05);
}

/* ---------- 变量表 ---------- */

const varsIn = (block) =>
  Object.fromEntries([...block.matchAll(/(--[\w-]+):\s*(#[0-9a-fA-F]{3,6}|rgba?\([^)]*\))\s*;/g)].map((m) => [m[1], m[2]]));

/** 一段样式里，@media 深色之前的是浅色，深色块里的覆盖它 */
export function themesOf(css) {
  const at = css.indexOf('@media (prefers-color-scheme: dark)');
  let depth = 0;
  let end = css.indexOf('{', at);
  do {
    if (css[end] === '{') depth += 1;
    if (css[end] === '}') depth -= 1;
    end += 1;
  } while (depth > 0);
  const light = varsIn(css.slice(0, at));
  return { light, dark: { ...light, ...varsIn(css.slice(at, end)) } };
}

export function resolve(value, theme) {
  const m = /^var\((--[\w-]+)\)$/.exec(value.trim());
  if (!m) return parseColor(value);
  if (!theme[m[1]]) throw new Error(`没有定义的颜色变量：${m[1]}`);
  return parseColor(theme[m[1]]);
}

/* ---------- 从 tsx 里找真实写着的组合 ---------- */

const COLOR = /'(var\(--[\w-]+\)|#[0-9a-fA-F]{3,6}|rgba?\([^)]*\)|transparent)'/g;

/** 取 style 对象里某个属性的所有可能取值（三元的每个分支各一个，保持顺序） */
function valuesOf(body, prop) {
  const m = new RegExp(`(?<![\\w-])${prop}:`).exec(body);
  if (!m) return [];
  let depth = 0;
  let i = m.index + m[0].length;
  const from = i;
  for (; i < body.length; i += 1) {
    if (body[i] === '(') depth += 1;
    else if (body[i] === ')') depth -= 1;
    else if ((body[i] === ',' || body[i] === '}') && depth === 0) break;
  }
  return [...body.slice(from, i).matchAll(COLOR)].map((x) => x[1]);
}

/** 三元分支数相同就一一对应（本项目里都是同一个条件写两遍），否则所有组合都算 */
function pair(fgs, bgs) {
  if (fgs.length === bgs.length) return fgs.map((fg, i) => [fg, bgs[i]]);
  return fgs.flatMap((fg) => bgs.map((bg) => [fg, bg]));
}

export function discover(source) {
  const found = [];
  const styleAt = /style=\{/g;
  for (let m = styleAt.exec(source); m; m = styleAt.exec(source)) {
    let depth = 0;
    let i = m.index + 6;
    do {
      if (source[i] === '{') depth += 1;
      if (source[i] === '}') depth -= 1;
      i += 1;
    } while (depth > 0);
    const expr = source.slice(m.index + 7, i - 1);
    const line = source.slice(0, m.index).split('\n').length;
    // 大写开头的是 lucide 图标组件，按图形算；小写的是带字的标签
    const tag = [...source.slice(0, m.index).matchAll(/<([A-Za-z][\w.]*)(?=[\s>])/g)].pop()?.[1] ?? '';
    const icon = /^[A-Z]/.test(tag);
    for (const [body] of expr.matchAll(/\{[^{}]*\}/g)) {
      const fgs = valuesOf(body, 'color');
      if (!fgs.length) continue;
      const bgs = valuesOf(body, 'background');
      for (const [fg, bg] of bgs.length ? pair(fgs, bgs) : fgs.map((f) => [f, 'transparent'])) {
        found.push({ line, icon, fg, bg });
      }
    }
  }
  return found;
}

/** 每个文件里的字会直接落在哪些不透明底色上（照着各窗口的实际结构列的） */
const SURFACES = {
  'src/ui/ChatWindow.tsx': ['--chat-bg', '--bg-surface', '--bg-canvas', '--assistant-bubble'],
  'src/ui/OfficeWindow.tsx': ['--bg-canvas', '--bg-surface'],
  'src/ui/office/QuickToolsPanel.tsx': ['--bg-surface', '--bg-card'],
  'src/ui/components/MarkdownView.tsx': ['--code-header'],
  'src/ui/components/ApplePrimitives.tsx': ['--bg-grouped', '--bg-card', '--bg-canvas', '--bg-surface'],
  'src/ui/panels/SettingsSheet.tsx': ['--bg-grouped', '--bg-card'],
  'src/ui/panels/WatchSheet.tsx': ['--bg-grouped', '--bg-card'],
  'src/ui/panels/HistoryDrawer.tsx': ['--bg-grouped'],
  'src/ui/panels/ReminderSheet.tsx': ['--bg-grouped', '--bg-card'],
  'src/ui/panels/OnboardingSheet.tsx': ['--bg-grouped'],
};

/** 字和底不在同一个元素上的组合：[文件, 证据, 字, 底（由下往上）, 标准] */
const NESTED = [
  ['src/ui/ChatWindow.tsx', 'data-ui="undo"', '--accent-text', ['--chat-bg', '--accent-soft'], 4.5],
  ['src/ui/ChatWindow.tsx', 'xchat-thinking', '--text-secondary', ['--assistant-bubble', '--bg-subtle'], 4.5],
  ['src/ui/ChatWindow.tsx', 'data-ui="turn-error"', '--danger', ['--chat-bg', '--danger-soft'], 4.5],
  ['src/ui/ChatWindow.tsx', 'data-ui="error-raw-detail"', '--text-tertiary', ['--chat-bg', '--danger-soft'], 4.5],
  ['src/ui/ChatWindow.tsx', 'hover:bg-[var(--bg-subtle)]', '--text-primary', ['--bg-surface', '--bg-subtle'], 4.5],
  ['src/ui/OfficeWindow.tsx', 'collapsible-tool-output', '--text-tertiary', ['--bg-canvas', '--bg-subtle'], 4.5],
  ['src/ui/OfficeWindow.tsx', 'collapsible-tool-output', '--accent-text', ['--bg-canvas', '--bg-subtle'], 3],
  ['src/ui/OfficeWindow.tsx', 'collapsible-tool-output', '--text-secondary', ['--bg-canvas', '--bg-subtle'], 4.5],
  ['src/ui/panels/HistoryDrawer.tsx', "current ? 'var(--accent-soft)'", '--accent-text', ['--bg-grouped', '--accent-soft'], 4.5],
  ['src/ui/panels/HistoryDrawer.tsx', 'hover:bg-[var(--danger-soft)]', '--text-secondary', ['--bg-grouped', '--accent-soft', '--danger-soft'], 3],
  ['src/ui/panels/WatchSheet.tsx', 'data-field="watch-comment"', '--accent-text', ['--bg-grouped', '--accent-soft'], 4.5],
  ['src/ui/panels/SettingsSheet.tsx', 'data-section="behavior-freedom"', '--accent-text', ['--bg-surface', '--accent-soft'], 4.5],
  ['src/ui/panels/SettingsSheet.tsx', 'data-section="behavior-freedom"', '--accent-text', ['--bg-card', '--accent-soft'], 4.5],
  ['src/ui/panels/SettingsSheet.tsx', 'data-section="behavior-freedom"', '--text-secondary', ['--bg-card', '--accent-soft'], 4.5],
  ['src/ui/panels/SettingsSheet.tsx', 'data-field="anim-counts"', '--text-secondary', ['--bg-card', '--bg-subtle', '--bg-subtle'], 4.5],
  ['src/ui/components/MarkdownView.tsx', 'apple-inline-code', '--text-primary', ['--assistant-bubble', '--bg-subtle'], 4.5],
  ['src/ui/components/MarkdownView.tsx', '<code>{code}</code>', '--text-primary', ['--code-bg'], 4.5],
  ['src/ui/styles/apple-ui.css', '.apple-prose blockquote', '--text-secondary', ['--assistant-bubble'], 4.5],
  ['src/ui/styles/apple-ui.css', '.apple-prose a {', '--accent-text', ['--assistant-bubble'], 4.5],
  ['src/ui/styles/apple-ui.css', '.apple-window ::placeholder', '--text-tertiary', ['--bg-surface'], 4.5],
  ['src/ui/styles/apple-ui.css', '.apple-btn-primary {', '#ffffff', ['--accent-fill'], 4.5],
  ['src/ui/styles/apple-ui.css', '.apple-btn-primary:hover', '#ffffff', ['--accent-hover'], 4.5],
  ['src/ui/styles/apple-ui.css', '.apple-btn-secondary:hover', '--text-primary', ['--bg-card', '--bg-hover'], 4.5],
];

const themeEntries = (css) => Object.entries(themesOf(css));
const asValue = (v) => (v.startsWith('--') ? `var(${v})` : v);

export function auditWindows() {
  const themes = themeEntries(read('src/ui/styles/apple-ui.css'));
  const rows = [];
  const add = (theme, colors, where, fg, stack, need) => {
    const ratio = contrastOn(resolve(asValue(fg), colors), stack.map((s) => resolve(asValue(s), colors)));
    rows.push({ theme, where, fg, on: stack.filter((s) => s !== 'transparent').join(' + '), need, ratio });
  };
  for (const [theme, colors] of themes) {
    for (const [file, surfaces] of Object.entries(SURFACES)) {
      for (const { line, icon, fg, bg } of discover(read(file))) {
        // 写死的白字只会出现在蓝底上（菜单选中项、你的消息气泡），不会直接落在窗口底色上
        const bases = /^#f{3,6}$/i.test(fg) ? ['--accent-fill', '--user-bubble'] : surfaces;
        for (const base of bases) {
          add(theme, colors, `${file}:${line}`, fg, [base, bg], icon ? 3 : 4.5);
          if (resolve(asValue(bg), colors)[3] === 1) break; // 底是实色，下面垫什么都一样
        }
      }
    }
    for (const [file, , fg, stack, need] of NESTED) add(theme, colors, file, fg, stack, need);
  }
  return rows;
}

/** 嵌套清单里对不上源码的条目（代码删了或改名了，清单要跟着改） */
export function staleEvidence() {
  return NESTED.filter(([file, proof]) => !read(file).includes(proof)).map(([file, proof]) => `${file}：${proof}`);
}

/* ---------- 桌宠窗口上的小部件 ---------- */

const WALLPAPERS = { 白壁纸: '#ffffff', 黑壁纸: '#000000' };

export function auditOverlays() {
  const rows = [];
  const add = (theme, where, fg, bg, need = 4.5) => {
    for (const [name, wall] of Object.entries(WALLPAPERS)) {
      rows.push({ theme, where, fg, on: `${name} + ${bg}`, need, ratio: contrastOn(parseColor(fg), [parseColor(wall), parseColor(bg)]) });
    }
  };
  for (const [theme, c] of themeEntries(read('src/ui/petContextMenu.ts'))) {
    for (const v of ['text', 'muted', 'danger']) add(theme, `右键菜单 ${v}`, c[`--xh-menu-${v}`], c['--xh-menu-bg']);
    add(theme, '右键菜单 选中项', c['--xh-menu-hover-text'], c['--xh-menu-hover']);
    add(theme, '右键菜单 退出选中', '#ffffff', c['--xh-menu-danger-hover']);
  }
  for (const [theme, c] of themeEntries(read('src/scene/petDirector.ts'))) {
    add(theme, '头顶气泡 正文', c['--xh-bubble-text'], c['--xh-bubble-bg']);
    add(theme, '头顶气泡 小字', c['--xh-bubble-muted'], c['--xh-bubble-bg']);
    add(theme, '拖文件提示 蓝按钮', '#ffffff', c['--xh-bubble-accent']);
  }
  const capsule = read('src/ui/petStatusCapsule.ts');
  const boxes = [...capsule.matchAll(/\.xh-status-capsule \{[^}]*?[^-]color: ([^;]+);\s*background: ([^;]+);/g)];
  ['light', 'dark'].forEach((theme, i) => add(theme, '状态胶囊', boxes[i][1], boxes[i][2]));
  return rows;
}

export const failures = (rows) => rows.filter((r) => r.ratio < r.need);
export const describeRow = (r) =>
  `${r.theme === 'dark' ? '深色' : '浅色'} ${r.ratio.toFixed(2)}（要 ${r.need}） ${r.where}  ${r.fg} 在 ${r.on}`;

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const rows = [...auditWindows(), ...auditOverlays()];
  const bad = failures(rows);
  const shown = process.argv.includes('--all') ? rows : bad;
  [...new Set(shown.map(describeRow))].forEach((line) => console.log(line));
  staleEvidence().forEach((line) => console.log(`证据过期 ${line}`));
  console.log(`一共 ${rows.length} 组，不达标 ${bad.length} 组`);
  process.exitCode = bad.length || staleEvidence().length ? 1 : 0;
}
