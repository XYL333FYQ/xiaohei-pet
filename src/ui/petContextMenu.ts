import type { HitboxRect, HumanoidVariant } from '../types/protocol';
import MENU_LABELS from '../menuLabels.json';

/** 托盘和右键菜单共用的功能名表（Rust 托盘也读同一个文件） */
export { MENU_LABELS };

export function pomodoroMenuLabel(phase: 'idle' | 'focus' | 'break', minutesLeft: number): string {
  const n = String(Math.max(1, Math.round(minutesLeft)));
  if (phase === 'focus') return MENU_LABELS.pomodoro_stop_focus.replace('{n}', n);
  if (phase === 'break') return MENU_LABELS.pomodoro_stop_break.replace('{n}', n);
  return MENU_LABELS.pomodoro_start;
}

export type PetMenuActionId =
  | 'tray_chat'
  | 'tray_office'
  | 'tray_pomodoro'
  | 'tray_reminder'
  | 'tray_black'
  | 'tray_white'
  | 'tray_rest'
  | 'tray_focus'
  | 'tray_watch'
  | 'tray_open_settings'
  | 'tray_boss_toggle'
  | 'tray_watch_stop'
  | 'tray_guide'
  | 'tray_quit';

export interface PetContextMenuState {
  variant: HumanoidVariant;
  resting: boolean;
  quiet: boolean;
  watch: 'off' | 'active' | 'paused';
  bossHidden: boolean;
  pomodoroMinutesLeft?: number | null;
  pomodoroPhase?: 'idle' | 'focus' | 'break';
  shortcuts?: Record<string, string | null>;
}

export interface PetContextMenuOptions {
  root: HTMLElement;
  onAction: (action: PetMenuActionId) => void;
  onHitboxChange?: () => void;
}

interface MenuEntrySpec {
  id: PetMenuActionId;
  label: string;
  shortcut?: string;
  danger?: boolean;
  iconSvg: string;
}

const STYLE_ID = 'xiaohei-apple-menu-styles';
const FALLBACK_MENU_W = 204;
const FALLBACK_MENU_H = 280;

function ensureMenuStyles(): void {
  if (typeof document === 'undefined' || document.getElementById(STYLE_ID)) {
    return;
  }
  const style = document.createElement('style');
  style.id = STYLE_ID;
  style.textContent = `
    .xh-apple-menu {
      /* macOS 右键菜单：磨砂底、鼠标所在项整块变蓝、白字。
         桌宠窗口是透明的，网页里的模糊模糊不到后面的桌面，底色要够实，字才不受壁纸影响 */
      --xh-menu-bg: rgba(246, 246, 248, 0.94);
      --xh-menu-border: rgba(0, 0, 0, 0.1);
      --xh-menu-text: #1d1d1f;
      --xh-menu-muted: #606065;
      --xh-menu-sep: rgba(60, 60, 67, 0.14);
      --xh-menu-hover: #0071e3;
      --xh-menu-hover-text: #ffffff;
      --xh-menu-danger: #c00013;
      --xh-menu-danger-hover: #d70015;
      --xh-menu-shadow: 0 12px 32px rgba(0, 0, 0, 0.16), 0 2px 6px rgba(0, 0, 0, 0.08), 0 0 0 0.5px rgba(0, 0, 0, 0.06);
      position: fixed;
      z-index: 60;
      width: 212px;
      max-width: calc(100vw - 16px);
      max-height: calc(100vh - 16px);
      overflow-y: auto;
      padding: 5px;
      box-sizing: border-box;
      border-radius: 12px;
      background: var(--xh-menu-bg);
      backdrop-filter: blur(30px) saturate(190%);
      -webkit-backdrop-filter: blur(30px) saturate(190%);
      border: 1px solid var(--xh-menu-border);
      box-shadow: var(--xh-menu-shadow);
      color: var(--xh-menu-text);
      font: 13px/1.3 -apple-system, BlinkMacSystemFont, "SF Pro Text", "Segoe UI Variable Text", "Segoe UI", "PingFang SC", "Microsoft YaHei UI", sans-serif;
      display: none;
      flex-direction: column;
      gap: 1px;
      pointer-events: auto;
      user-select: none;
      transform-origin: top left;
      animation: xhMenuPop 160ms cubic-bezier(0.2, 0.8, 0.2, 1);
    }
    @media (prefers-color-scheme: dark) {
      .xh-apple-menu {
        --xh-menu-bg: rgba(40, 40, 42, 0.94);
        --xh-menu-border: rgba(255, 255, 255, 0.14);
        --xh-menu-text: #f5f5f7;
        --xh-menu-muted: #aeaeb2;
        --xh-menu-sep: rgba(255, 255, 255, 0.12);
        --xh-menu-hover: #0071e3;
        --xh-menu-hover-text: #ffffff;
        --xh-menu-danger: #ff7b74;
        --xh-menu-danger-hover: #d70015;
        --xh-menu-shadow: 0 16px 40px rgba(0, 0, 0, 0.5), 0 0 0 0.5px rgba(0, 0, 0, 0.6);
      }
    }
    .xh-apple-menu-item {
      display: flex;
      align-items: center;
      gap: 8px;
      width: 100%;
      min-height: 26px;
      padding: 3px 9px;
      border: none;
      border-radius: 8px;
      background: transparent;
      color: var(--xh-menu-text);
      font: inherit;
      text-align: left;
      cursor: pointer;
      transition: background-color 90ms ease, color 90ms ease;
    }
    .xh-apple-menu-item:hover,
    .xh-apple-menu-item:focus-visible {
      outline: none;
      background: var(--xh-menu-hover);
      color: var(--xh-menu-hover-text);
    }
    .xh-apple-menu-item[data-danger="true"] {
      color: var(--xh-menu-danger);
    }
    .xh-apple-menu-item[data-danger="true"]:hover,
    .xh-apple-menu-item[data-danger="true"]:focus-visible {
      background: var(--xh-menu-danger-hover);
      color: #ffffff;
    }
    .xh-apple-menu-item:hover .xh-apple-menu-kbd,
    .xh-apple-menu-item:focus-visible .xh-apple-menu-kbd,
    .xh-apple-menu-item:hover .xh-apple-menu-chevron,
    .xh-apple-menu-item:focus-visible .xh-apple-menu-chevron {
      color: #ffffff;
    }
    .xh-apple-menu-icon {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      width: 15px;
      height: 15px;
      flex-shrink: 0;
    }
    .xh-apple-menu-label {
      /* 长名字（如“停止番茄钟（专注还剩 25 分钟）”）折成两行，不把剩余分钟数切掉 */
      flex: 1;
      min-width: 0;
      white-space: normal;
      overflow-wrap: anywhere;
      padding: 2px 0;
    }
    .xh-apple-menu-kbd {
      font-size: 12px;
      color: var(--xh-menu-muted);
      font-family: inherit;
      flex-shrink: 0;
    }
    .xh-apple-menu-chevron {
      display: inline-flex;
      color: var(--xh-menu-muted);
      transition: transform 140ms ease;
    }
    .xh-apple-menu-item[aria-expanded="true"] .xh-apple-menu-chevron {
      transform: rotate(180deg);
    }
    .xh-apple-menu-more {
      display: flex;
      flex-direction: column;
      gap: 1px;
      padding-left: 10px;
    }
    .xh-apple-menu-more[hidden] {
      display: none;
    }
    .xh-apple-menu-sep {
      height: 1px;
      margin: 4px 9px;
      background: var(--xh-menu-sep);
      flex-shrink: 0;
    }
    @keyframes xhMenuPop {
      from { opacity: 0; transform: scale(0.95); }
      to { opacity: 1; transform: scale(1); }
    }
    /* Windows 高对比度会抹掉底色，鼠标或键盘停在哪一项要用系统高亮色重新画 */
    @media (forced-colors: active) {
      .xh-apple-menu-item:hover,
      .xh-apple-menu-item:focus-visible,
      .xh-apple-menu-item[data-danger="true"]:hover,
      .xh-apple-menu-item[data-danger="true"]:focus-visible {
        forced-color-adjust: none;
        background: Highlight;
        color: HighlightText;
      }
      .xh-apple-menu-item:hover .xh-apple-menu-kbd,
      .xh-apple-menu-item:focus-visible .xh-apple-menu-kbd,
      .xh-apple-menu-item:hover .xh-apple-menu-chevron,
      .xh-apple-menu-item:focus-visible .xh-apple-menu-chevron {
        color: HighlightText;
      }
      .xh-apple-menu-sep {
        forced-color-adjust: none;
        background: CanvasText;
      }
    }
    @media (prefers-reduced-motion: reduce) {
      .xh-apple-menu {
        animation: none;
      }
    }
  `;
  document.head.appendChild(style);
}

// 图标直接取自 lucide（和设置、聊天面板用的是同一套），线宽 2、14px
const ICONS = {
  chat: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M22 17a2 2 0 0 1-2 2H6.828a2 2 0 0 0-1.414.586l-2.202 2.202A.71.71 0 0 1 2 21.286V5a2 2 0 0 1 2-2h16a2 2 0 0 1 2 2z"/></svg>',
  seat: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M19 9V6a2 2 0 0 0-2-2H7a2 2 0 0 0-2 2v3"/><path d="M3 16a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-5a2 2 0 0 0-4 0v1.5a.5.5 0 0 1-.5.5h-9a.5.5 0 0 1-.5-.5V11a2 2 0 0 0-4 0z"/><path d="M5 18v2"/><path d="M19 18v2"/></svg>',
  focus: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M20.985 12.486a9 9 0 1 1-9.473-9.472c.405-.022.617.46.402.803a6 6 0 0 0 8.268 8.268c.344-.215.825-.004.803.401"/></svg>',
  timer: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><line x1="10" x2="14" y1="2" y2="2"/><line x1="12" x2="15" y1="14" y2="11"/><circle cx="12" cy="14" r="8"/></svg>',
  watch: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M2.062 12.348a1 1 0 0 1 0-.696 10.75 10.75 0 0 1 19.876 0 1 1 0 0 1 0 .696 10.75 10.75 0 0 1-19.876 0"/><circle cx="12" cy="12" r="3"/></svg>',
  stop: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect width="18" height="18" x="3" y="3" rx="2"/></svg>',
  hide: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M10.733 5.076a10.744 10.744 0 0 1 11.205 6.575 1 1 0 0 1 0 .696 10.747 10.747 0 0 1-1.444 2.49"/><path d="M14.084 14.158a3 3 0 0 1-4.242-4.242"/><path d="M17.479 17.499a10.75 10.75 0 0 1-15.417-5.151 1 1 0 0 1 0-.696 10.75 10.75 0 0 1 4.446-5.143"/><path d="m2 2 20 20"/></svg>',
  bell: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M10.268 21a2 2 0 0 0 3.464 0"/><path d="M22 8c0-2.3-.8-4.3-2-6"/><path d="M3.262 15.326A1 1 0 0 0 4 17h16a1 1 0 0 0 .74-1.673C19.41 13.956 18 12.499 18 8A6 6 0 0 0 6 8c0 4.499-1.411 5.956-2.738 7.326"/><path d="M4 2C2.8 3.7 2 5.7 2 8"/></svg>',
  office: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="m6 14 1.5-2.9A2 2 0 0 1 9.24 10H20a2 2 0 0 1 1.94 2.5l-1.54 6a2 2 0 0 1-1.95 1.5H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h3.9a2 2 0 0 1 1.69.9l.81 1.2a2 2 0 0 0 1.67.9H18a2 2 0 0 1 2 2v2"/></svg>',
  variant: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 22a1 1 0 0 1 0-20 10 9 0 0 1 10 9 5 5 0 0 1-5 5h-2.25a1.75 1.75 0 0 0-1.4 2.8l.3.4a1.75 1.75 0 0 1-1.4 2.8z"/><circle cx="13.5" cy="6.5" r=".5" fill="currentColor"/><circle cx="17.5" cy="10.5" r=".5" fill="currentColor"/><circle cx="6.5" cy="12.5" r=".5" fill="currentColor"/><circle cx="8.5" cy="7.5" r=".5" fill="currentColor"/></svg>',
  guide: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="10"/><path d="M9 9.5a3 2.5 0 016 0c0 2-2 2-3 3.5"/><path d="M12 17h.01"/></svg>',
  settings: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M9.671 4.136a2.34 2.34 0 0 1 4.659 0 2.34 2.34 0 0 0 3.319 1.915 2.34 2.34 0 0 1 2.33 4.033 2.34 2.34 0 0 0 0 3.831 2.34 2.34 0 0 1-2.33 4.033 2.34 2.34 0 0 0-3.319 1.915 2.34 2.34 0 0 1-4.659 0 2.34 2.34 0 0 0-3.32-1.915 2.34 2.34 0 0 1-2.33-4.033 2.34 2.34 0 0 0 0-3.831A2.34 2.34 0 0 1 6.35 6.051a2.34 2.34 0 0 0 3.319-1.915"/><circle cx="12" cy="12" r="3"/></svg>',
  quit: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="m16 17 5-5-5-5"/><path d="M21 12H9"/><path d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4"/></svg>',
  more: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="1"/><circle cx="19" cy="12" r="1"/><circle cx="5" cy="12" r="1"/></svg>',
  chevron: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="m6 9 6 6 6-6"/></svg>',
};

function parseStaticIconSvg(svgMarkup: string): SVGElement | null {
  if (typeof DOMParser === 'undefined') return null;
  const doc = new DOMParser().parseFromString(svgMarkup, 'image/svg+xml');
  const root = doc.documentElement;
  if (!root || root.tagName.toLowerCase() !== 'svg') return null;
  return document.importNode(root, true) as unknown as SVGElement;
}

function shortcutHint(
  shortcuts: Record<string, string | null> | undefined,
  key: string
): string | undefined {
  const value = shortcuts?.[key]?.trim();
  return value ? value : undefined;
}

interface MenuGroups {
  main: MenuEntrySpec[][];
  /** 收在“更多”里的不常用功能 */
  more: MenuEntrySpec[];
  quit: MenuEntrySpec;
}

function buildGroups(state: PetContextMenuState): MenuGroups {
  const L = MENU_LABELS;
  const watchLabel =
    state.watch === 'active' ? L.watch_pause : state.watch === 'paused' ? L.watch_resume : L.watch_start;
  const minutesLeft = state.pomodoroMinutesLeft ?? 0;
  const phase = state.pomodoroPhase ?? (minutesLeft > 0 ? 'focus' : 'idle');

  const watchGroup: MenuEntrySpec[] = [
    { id: 'tray_watch', label: watchLabel, shortcut: shortcutHint(state.shortcuts, 'watch'), iconSvg: ICONS.watch },
  ];
  if (state.watch !== 'off') {
    watchGroup.push({ id: 'tray_watch_stop', label: L.watch_stop, iconSvg: ICONS.stop });
  }
  watchGroup.push({
    id: 'tray_boss_toggle',
    label: state.bossHidden ? L.boss_show : L.boss_hide,
    shortcut: shortcutHint(state.shortcuts, 'boss'),
    iconSvg: ICONS.hide,
  });

  return {
    main: [
      [
        { id: 'tray_chat', label: L.chat, shortcut: shortcutHint(state.shortcuts, 'chat'), iconSvg: ICONS.chat },
        { id: 'tray_rest', label: state.resting ? L.rest_stand : L.rest_sit, iconSvg: ICONS.seat },
        {
          id: 'tray_focus',
          label: state.quiet ? L.focus_off : L.focus_on,
          shortcut: shortcutHint(state.shortcuts, 'focus'),
          iconSvg: ICONS.focus,
        },
        {
          id: 'tray_pomodoro',
          label: phase === 'idle' || minutesLeft <= 0 ? L.pomodoro_start : pomodoroMenuLabel(phase, minutesLeft),
          iconSvg: ICONS.timer,
        },
      ],
      watchGroup,
    ],
    more: [
      { id: 'tray_reminder', label: L.reminder, iconSvg: ICONS.bell },
      { id: 'tray_office', label: L.office, shortcut: shortcutHint(state.shortcuts, 'office'), iconSvg: ICONS.office },
      {
        id: state.variant === 'white' ? 'tray_black' : 'tray_white',
        label: state.variant === 'white' ? L.variant_to_black : L.variant_to_white,
        iconSvg: ICONS.variant,
      },
      { id: 'tray_guide', label: L.guide, iconSvg: ICONS.guide },
      { id: 'tray_open_settings', label: L.settings, iconSvg: ICONS.settings },
    ],
    quit: { id: 'tray_quit', label: L.quit, danger: true, iconSvg: ICONS.quit },
  };
}

/**
 * 在 main 透明桌宠窗口内部弹出的 Apple 磨砂悬浮快捷菜单，替代 Win32 原生灰菜单。
 */
export class PetContextMenu {
  private readonly menuEl: HTMLDivElement;
  private readonly ac = new AbortController();
  private visible = false;
  private disposed = false;
  private anchor = { x: 0, y: 0 };

  constructor(private readonly options: PetContextMenuOptions) {
    ensureMenuStyles();
    this.menuEl = document.createElement('div');
    this.menuEl.className = 'xh-apple-menu';
    this.menuEl.style.display = 'none';
    this.menuEl.setAttribute('role', 'menu');
    this.menuEl.setAttribute('aria-label', '小黑快捷菜单');
    this.menuEl.addEventListener('pointerdown', (evt) => evt.stopPropagation(), {
      signal: this.ac.signal,
    });
    this.menuEl.addEventListener(
      'contextmenu',
      (evt) => {
        evt.preventDefault();
        evt.stopPropagation();
      },
      { signal: this.ac.signal }
    );
    options.root.appendChild(this.menuEl);

    window.addEventListener(
      'pointerdown',
      (evt) => {
        if (!this.visible) return;
        const target = evt.target as Node | null;
        if (!target || !this.menuEl.contains(target)) {
          this.close();
        }
      },
      { capture: true, signal: this.ac.signal }
    );
    window.addEventListener(
      'keydown',
      (evt) => {
        if (!this.visible) return;
        if (evt.key === 'Escape') {
          evt.preventDefault();
          this.close();
          return;
        }
        // 菜单的约定：Tab 不在菜单项之间跳，而是收起菜单（否则焦点跑到菜单外，菜单还挂着）
        if (evt.key === 'Tab') {
          this.close();
          return;
        }
        if (this.moveFocus(evt.key)) evt.preventDefault();
      },
      { signal: this.ac.signal }
    );
    window.addEventListener(
      'blur',
      () => {
        if (this.visible) this.close();
      },
      { signal: this.ac.signal }
    );
  }

  /** 方向键 / Home / End 在菜单项之间移动焦点（首尾循环），符合 role="menu" 的键盘约定 */
  private moveFocus(key: string): boolean {
    // 收起的“更多”里的项不参与方向键
    const items = Array.from(
      this.menuEl.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')
    ).filter((el) => !el.closest('[hidden]'));
    if (items.length === 0) return false;
    const current = items.indexOf(document.activeElement as HTMLButtonElement);
    let next: number;
    switch (key) {
      case 'ArrowDown':
      case 'ArrowRight':
        next = current < 0 ? 0 : (current + 1) % items.length;
        break;
      case 'ArrowUp':
      case 'ArrowLeft':
        next = current < 0 ? items.length - 1 : (current - 1 + items.length) % items.length;
        break;
      case 'Home':
        next = 0;
        break;
      case 'End':
        next = items.length - 1;
        break;
      default:
        return false;
    }
    items[next].focus();
    return true;
  }

  private buildItem(item: MenuEntrySpec): HTMLButtonElement {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'xh-apple-menu-item';
    btn.setAttribute('role', 'menuitem');
    btn.dataset.action = item.id;
    if (item.danger) btn.dataset.danger = 'true';
    const icon = document.createElement('span');
    icon.className = 'xh-apple-menu-icon';
    icon.setAttribute('aria-hidden', 'true');
    const svgEl = parseStaticIconSvg(item.iconSvg);
    if (svgEl) icon.appendChild(svgEl);
    const label = document.createElement('span');
    label.className = 'xh-apple-menu-label';
    label.textContent = item.label;
    btn.append(icon, label);
    if (item.shortcut) {
      const kbd = document.createElement('span');
      kbd.className = 'xh-apple-menu-kbd';
      kbd.textContent = item.shortcut;
      btn.appendChild(kbd);
    }
    btn.addEventListener('click', (evt) => {
      evt.stopPropagation();
      this.close();
      this.options.onAction(item.id);
    });
    return btn;
  }

  isOpen(): boolean {
    return this.visible;
  }

  open(x: number, y: number, state: PetContextMenuState): void {
    if (this.disposed) return;

    this.menuEl.replaceChildren();
    const groups = buildGroups(state);
    const addSep = (): void => {
      const sep = document.createElement('div');
      sep.className = 'xh-apple-menu-sep';
      sep.setAttribute('role', 'separator');
      this.menuEl.appendChild(sep);
    };
    groups.main.forEach((group, groupIndex) => {
      if (groupIndex > 0) addSep();
      for (const item of group) this.menuEl.appendChild(this.buildItem(item));
    });
    addSep();

    // “更多”：点一下在原地展开，再点收起；不常用的功能都在这里
    const moreBtn = document.createElement('button');
    moreBtn.type = 'button';
    moreBtn.className = 'xh-apple-menu-item';
    moreBtn.setAttribute('role', 'menuitem');
    moreBtn.setAttribute('aria-haspopup', 'true');
    moreBtn.setAttribute('aria-expanded', 'false');
    moreBtn.dataset.action = 'more';
    const moreIcon = document.createElement('span');
    moreIcon.className = 'xh-apple-menu-icon';
    moreIcon.setAttribute('aria-hidden', 'true');
    const moreSvg = parseStaticIconSvg(ICONS.more);
    if (moreSvg) moreIcon.appendChild(moreSvg);
    const moreLabel = document.createElement('span');
    moreLabel.className = 'xh-apple-menu-label';
    moreLabel.textContent = MENU_LABELS.more;
    const chevron = document.createElement('span');
    chevron.className = 'xh-apple-menu-chevron';
    chevron.setAttribute('aria-hidden', 'true');
    const chevronSvg = parseStaticIconSvg(ICONS.chevron);
    if (chevronSvg) chevron.appendChild(chevronSvg);
    moreBtn.append(moreIcon, moreLabel, chevron);

    const moreGroup = document.createElement('div');
    moreGroup.className = 'xh-apple-menu-more';
    moreGroup.setAttribute('role', 'group');
    moreGroup.setAttribute('aria-label', MENU_LABELS.more);
    moreGroup.hidden = true;
    for (const item of groups.more) moreGroup.appendChild(this.buildItem(item));
    moreBtn.addEventListener('click', (evt) => {
      evt.stopPropagation();
      const expand = moreGroup.hidden;
      moreGroup.hidden = !expand;
      moreBtn.setAttribute('aria-expanded', String(expand));
      this.place();
      if (expand) moreGroup.querySelector<HTMLButtonElement>('[role="menuitem"]')?.focus();
    });
    this.menuEl.append(moreBtn, moreGroup);
    addSep();
    this.menuEl.appendChild(this.buildItem(groups.quit));

    this.visible = true;
    this.menuEl.style.display = 'flex';

    this.anchor = { x, y };
    this.place();
  }

  /** 根据视口宽高上下/左右翻转并夹紧在窗口里；展开“更多”后菜单变高，也重新放一次 */
  private place(): void {
    const { x, y } = this.anchor;
    // 根据视口宽高智能上下/左右翻转并严格夹紧在窗口可视界内，杜绝贴底或贴边被裁切
    const viewW = window.innerWidth > 0 ? window.innerWidth : 360;
    const viewH = window.innerHeight > 0 ? window.innerHeight : 440;
    this.menuEl.style.maxHeight = `${Math.max(120, viewH - 16)}px`;
    const rect = this.menuEl.getBoundingClientRect();
    const menuW = Math.min(rect.width > 0 ? rect.width : FALLBACK_MENU_W, Math.max(120, viewW - 16));
    const menuH = Math.min(rect.height > 0 ? rect.height : FALLBACK_MENU_H, Math.max(120, viewH - 16));
    const preferredX = x + menuW + 8 <= viewW ? x : Math.max(8, x - menuW);
    const preferredY = y + menuH + 8 <= viewH ? y : Math.max(8, y - menuH);
    const clampedX = Math.round(Math.min(Math.max(8, preferredX), Math.max(8, viewW - menuW - 8)));
    const clampedY = Math.round(Math.min(Math.max(8, preferredY), Math.max(8, viewH - menuH - 8)));

    this.menuEl.style.transformOrigin = `${preferredY < y ? 'bottom' : 'top'} ${preferredX < x ? 'right' : 'left'}`;
    this.menuEl.style.left = `${clampedX}px`;
    this.menuEl.style.top = `${clampedY}px`;
    this.options.onHitboxChange?.();
  }

  close(): void {
    if (!this.visible) return;
    this.visible = false;
    // 焦点留在隐藏的按钮上会让下一次按键落空，关菜单时一并放掉
    const focused = document.activeElement;
    if (focused instanceof HTMLElement && this.menuEl.contains(focused)) focused.blur();
    this.menuEl.style.display = 'none';
    this.options.onHitboxChange?.();
  }

  hitbox(): HitboxRect | null {
    if (!this.visible || this.menuEl.style.display === 'none') {
      return null;
    }
    const rect = this.menuEl.getBoundingClientRect();
    const x = Number.isFinite(rect.x) && rect.width > 0 ? rect.x : parseFloat(this.menuEl.style.left) || 0;
    const y = Number.isFinite(rect.y) && rect.height > 0 ? rect.y : parseFloat(this.menuEl.style.top) || 0;
    const w = rect.width > 0 ? rect.width : FALLBACK_MENU_W;
    const h = rect.height > 0 ? rect.height : FALLBACK_MENU_H;
    return { id: 'pet-context-menu', x, y, w, h };
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.close();
    this.ac.abort();
    this.menuEl.remove();
  }
}
