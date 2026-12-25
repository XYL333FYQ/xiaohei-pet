/**
 * 界面预览页：不带参数时是一张总览（每个界面一个框，可切浅色/深色）；
 * 带 ?view=xxx 时在框里装真实的界面代码，后台换成 fakeTauri.ts 的示例数据。
 */
import '../ui/styles/apple-ui.css';

type Theme = 'light' | 'dark' | 'system';

interface ViewSpec {
  id: string;
  title: string;
  w: number;
  h: number;
}

const VIEWS: ViewSpec[] = [
  { id: 'chat', title: '聊天窗口', w: 550, h: 740 },
  { id: 'settings', title: '设置 · 桌面', w: 550, h: 740 },
  { id: 'settings-cloud', title: '设置 · 模型', w: 550, h: 740 },
  { id: 'settings-companion', title: '设置 · 陪伴', w: 550, h: 740 },
  { id: 'settings-memory', title: '设置 · 记忆', w: 550, h: 740 },
  { id: 'watch', title: '陪看', w: 550, h: 740 },
  { id: 'reminder', title: '定个提醒', w: 550, h: 740 },
  { id: 'history', title: '对话历史', w: 550, h: 740 },
  { id: 'onboarding', title: '入门引导', w: 550, h: 740 },
  { id: 'menu', title: '右键菜单（点“更多”能展开）', w: 360, h: 440 },
  { id: 'office', title: '让小黑整理文件', w: 1020, h: 710 },
  { id: 'first-chat', title: '第一次打开聊天（还没连模型）', w: 550, h: 740 },
  { id: 'first-office', title: '第一次打开整理文件（没选文件夹、没连模型）', w: 1020, h: 710 },
];

// 框里的页面用 #v=界面&t=主题 区分（不用 ?参数，网页地址本身可能带别的参数）
const params = new URLSearchParams(location.hash.slice(1));
const view = params.get('v');
const theme = (params.get('t') as Theme | null) ?? 'system';
const selfUrl = location.href.split('#')[0];

/**
 * 界面的深色是靠 @media (prefers-color-scheme: dark) 切的，预览页要能手动切，
 * 就把这些规则各抄一份挂到 html.force-dark / html.force-light 下面。
 */
function forceTheme(t: Theme): void {
  document.documentElement.classList.toggle('force-dark', t === 'dark');
  document.documentElement.classList.toggle('force-light', t === 'light');
  document.documentElement.style.colorScheme = t === 'system' ? 'light dark' : t;
  const prefix = (sel: string, cls: string): string =>
    sel
      .split(',')
      .map((part) => {
        const p = part.trim();
        return p === ':root' || p === 'html' ? `html.${cls}` : `html.${cls} ${p}`;
      })
      .join(', ');
  let css = '';
  const lightSelectors = new Set<string>();
  for (const sheet of Array.from(document.styleSheets)) {
    let rules: CSSRuleList;
    try {
      rules = sheet.cssRules;
    } catch {
      continue;
    }
    const walk = (list: CSSRuleList): void => {
      for (const rule of Array.from(list)) {
        if (rule instanceof CSSMediaRule && /prefers-color-scheme:\s*dark/.test(rule.conditionText)) {
          for (const inner of Array.from(rule.cssRules)) {
            if (inner instanceof CSSStyleRule) {
              css += `${prefix(inner.selectorText, 'force-dark')} { ${inner.style.cssText} }\n`;
              lightSelectors.add(inner.selectorText);
            }
          }
        } else if (
          (typeof CSSLayerBlockRule !== 'undefined' && rule instanceof CSSLayerBlockRule) ||
          (rule instanceof CSSMediaRule && !/prefers-color-scheme/.test(rule.conditionText))
        ) {
          walk(rule.cssRules);
        }
      }
    };
    walk(rules);
  }
  // 浅色：把同一批选择器在媒体查询外的写法抄到 force-light 下面，系统是深色时也能看浅色
  for (const sheet of Array.from(document.styleSheets)) {
    let rules: CSSRuleList;
    try {
      rules = sheet.cssRules;
    } catch {
      continue;
    }
    for (const rule of Array.from(rules)) {
      if (rule instanceof CSSStyleRule && lightSelectors.has(rule.selectorText)) {
        const vars = Array.from(rule.style)
          .filter((name) => name.startsWith('--'))
          .map((name) => `${name}: ${rule.style.getPropertyValue(name)};`)
          .join(' ');
        if (vars) css += `${prefix(rule.selectorText, 'force-light')} { ${vars} }\n`;
      }
    }
  }
  let el = document.getElementById('preview-force-theme') as HTMLStyleElement | null;
  if (!el) {
    el = document.createElement('style');
    el.id = 'preview-force-theme';
    document.head.appendChild(el);
  }
  el.textContent = css;
}

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function waitFor<T>(get: () => T | null | undefined, timeout = 4000): Promise<T | null> {
  const start = performance.now();
  while (performance.now() - start < timeout) {
    const v = get();
    if (v) return v;
    await wait(50);
  }
  return null;
}

async function mountView(id: string): Promise<void> {
  const root = document.getElementById('app')!;
  document.body.style.margin = '0';
  if (id === 'office' || id === 'first-office') {
    const { mountOfficeWindow } = await import('../ui/OfficeWindow');
    mountOfficeWindow(root);
  } else if (id === 'menu') {
    const { PetContextMenu } = await import('../ui/petContextMenu');
    // 一张很淡的“桌面”底，菜单浮在上面
    document.body.style.cssText =
      'margin:0;height:100vh;background:linear-gradient(135deg,#9fb8d6,#d6c3e6 55%,#f2d2c4);';
    root.style.cssText = 'position:relative;height:100vh';
    const menu = new PetContextMenu({ root, onAction: () => undefined });
    const open = () =>
      menu.open(28, 24, {
        variant: 'black',
        resting: false,
        quiet: false,
        watch: 'active',
        bossHidden: false,
        pomodoroPhase: 'focus',
        pomodoroMinutesLeft: 18,
        shortcuts: { chat: 'Ctrl+Alt+Shift+C', boss: 'Ctrl+Alt+Shift+H', watch: 'Ctrl+Alt+Shift+P' },
      });
    open();
    // 预览里点菜单项不会做任何事；菜单关了就再打开
    window.addEventListener('pointerup', () => setTimeout(open, 60));
  } else {
    const { mountChatWindow } = await import('../ui/ChatWindow');
    mountChatWindow(root, { getScene: async () => null, selectRegion: async () => undefined });
    if (id === 'history') {
      const btn = await waitFor(() => root.querySelector<HTMLButtonElement>('[data-ui="history"]'));
      btn?.click();
    }
    const tab = id.startsWith('settings-') ? id.slice('settings-'.length) : null;
    if (tab) {
      const t = await waitFor(() => document.querySelector<HTMLButtonElement>(`[data-tab="${tab}"]`));
      t?.click();
    }
  }
  // 右键菜单的样式是打开时才插进页面的，等一下再抄深色规则
  await wait(300);
  forceTheme(theme);
}

function renderGallery(): void {
  const root = document.getElementById('app')!;
  let current: Theme = 'light';
  try {
    current = (localStorage.getItem('xh-preview-theme') as Theme | null) ?? 'light';
  } catch {
    /* 网页框里不让用本地存储时就从浅色开始 */
  }
  const css = `
    body{margin:0;font:14px/1.5 -apple-system,"Segoe UI Variable Text","Segoe UI","PingFang SC","Microsoft YaHei UI",sans-serif;background:#e9e9ee;color:#1d1d1f}
    body.dark{background:#111113;color:#f5f5f7}
    header{position:sticky;top:0;z-index:2;display:flex;flex-wrap:wrap;gap:12px;align-items:center;justify-content:space-between;padding:14px 20px;background:rgba(233,233,238,.82);backdrop-filter:blur(20px);border-bottom:1px solid rgba(0,0,0,.08)}
    body.dark header{background:rgba(17,17,19,.82);border-color:rgba(255,255,255,.1)}
    h1{margin:0;font-size:20px;font-weight:600}
    p.note{margin:2px 0 0;font-size:13px;opacity:.7}
    .seg{display:inline-grid;grid-auto-flow:column;gap:2px;padding:3px;border-radius:12px;background:rgba(118,118,128,.14)}
    .seg button{border:0;border-radius:8px;padding:6px 14px;font:inherit;font-size:13px;background:transparent;color:inherit;cursor:pointer}
    .seg button[aria-pressed=true]{background:#fff;color:#1d1d1f;font-weight:600;box-shadow:0 1px 3px rgba(0,0,0,.12)}
    body.dark .seg button[aria-pressed=true]{background:#636366;color:#fff}
    main{display:flex;flex-wrap:wrap;gap:28px;padding:24px 20px 60px;align-items:flex-start;overflow-x:auto}
    figure{margin:0}
    .pair{display:flex;flex-wrap:wrap;gap:16px;padding:14px;border-radius:16px;background:rgba(118,118,128,.1)}
    figcaption{margin:0 0 8px 2px;font-size:13px;font-weight:600;opacity:.75}
    .frame{border-radius:12px;overflow:hidden;box-shadow:0 20px 50px rgba(0,0,0,.18),0 0 0 .5px rgba(0,0,0,.12);transform-origin:top left}
    iframe{display:block;border:0;background:transparent}
  `;
  const style = document.createElement('style');
  style.textContent = css;
  document.head.appendChild(style);
  // 改前 = 这次改界面之前的版本（4a767bc），放在同一个网页的 before/ 目录里
  type Version = 'after' | 'before' | 'both';
  let version: Version = 'both';
  const beforeUrl = new URL('before/index.html', selfUrl).href;
  const frame = (v: ViewSpec, base: string, label?: string): string => `
    <figure><figcaption>${v.title}${label ? ` · ${label}` : ''}</figcaption><div class="frame" style="width:${v.w}px;height:${v.h}px">
    <iframe title="${v.title}${label ?? ''}" loading="lazy" width="${v.w}" height="${v.h}" src="${base}#v=${v.id}&t=${current}"></iframe></div></figure>`;
  const draw = (): void => {
    document.body.classList.toggle('dark', current === 'dark');
    const seg = <T extends string>(name: string, items: [T, string][], value: T) =>
      `<div class="seg" role="group" aria-label="${name}">${items
        .map(([k, l]) => `<button data-${name}="${k}" aria-pressed="${value === k}">${l}</button>`)
        .join('')}</div>`;
    root.innerHTML = `
      <header>
        <div><h1>小黑界面预览</h1><p class="note">真实的界面代码，后台换成了示例数据：点按钮不会真的发消息或改设置。托盘菜单是 Windows 系统菜单，这里画不出来。</p></div>
        <div style="display:flex;gap:10px;flex-wrap:wrap">
          ${seg<Version>('ver', [['both', '改前改后对比'], ['after', '只看改后'], ['before', '只看改前']], version)}
          ${seg<Theme>('t', [['light', '浅色'], ['dark', '深色']], current)}
        </div>
      </header>
      <main>${VIEWS.map((v) =>
        version === 'both'
          ? `<section class="pair">${frame(v, beforeUrl, '改前')}${frame(v, selfUrl, '改后')}</section>`
          : frame(v, version === 'before' ? beforeUrl : selfUrl)
      ).join('')}</main>`;
    root.querySelectorAll<HTMLButtonElement>('[data-t]').forEach((b) =>
      b.addEventListener('click', () => {
        current = b.dataset.t as Theme;
        try {
          localStorage.setItem('xh-preview-theme', current);
        } catch {
          /* 没有本地存储也能用 */
        }
        draw();
      })
    );
    root.querySelectorAll<HTMLButtonElement>('[data-ver]').forEach((b) =>
      b.addEventListener('click', () => {
        version = b.dataset.ver as Version;
        draw();
      })
    );
  };
  draw();
}

if (view) void mountView(view);
else renderGallery();
