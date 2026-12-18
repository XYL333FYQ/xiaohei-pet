import type { HitboxRect, HumanoidVariant } from '../types/protocol';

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
  | 'tray_quit';

export interface PetContextMenuState {
  variant: HumanoidVariant;
  resting: boolean;
  quiet: boolean;
  watch: 'off' | 'active' | 'paused';
  bossHidden: boolean;
  pomodoroMinutesLeft?: number | null;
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
      --xh-menu-bg: rgba(252, 252, 254, 0.88);
      --xh-menu-border: rgba(15, 23, 42, 0.12);
      --xh-menu-text: #1d1d1f;
      --xh-menu-muted: #6e6e73;
      --xh-menu-sep: rgba(60, 60, 67, 0.11);
      --xh-menu-hover: rgba(0, 113, 227, 0.12);
      --xh-menu-hover-text: #0071e3;
      --xh-menu-danger: #d70015;
      --xh-menu-danger-hover: rgba(255, 59, 48, 0.12);
      --xh-menu-shadow: 0 18px 42px rgba(15, 23, 42, 0.18), 0 4px 12px rgba(15, 23, 42, 0.08);
      position: fixed;
      z-index: 60;
      width: 204px;
      max-width: calc(100vw - 16px);
      max-height: calc(100vh - 16px);
      overflow-y: auto;
      padding: 5px;
      box-sizing: border-box;
      border-radius: 14px;
      background: var(--xh-menu-bg);
      backdrop-filter: blur(22px) saturate(180%);
      -webkit-backdrop-filter: blur(22px) saturate(180%);
      border: 1px solid var(--xh-menu-border);
      box-shadow: var(--xh-menu-shadow);
      color: var(--xh-menu-text);
      font: 12px/1.3 -apple-system, BlinkMacSystemFont, "SF Pro Text", "Segoe UI", "PingFang SC", sans-serif;
      display: none;
      flex-direction: column;
      gap: 2px;
      pointer-events: auto;
      user-select: none;
      transform-origin: top left;
      animation: xhMenuPop 160ms cubic-bezier(0.2, 0.8, 0.2, 1);
    }
    @media (prefers-color-scheme: dark) {
      .xh-apple-menu {
        --xh-menu-bg: rgba(34, 34, 38, 0.88);
        --xh-menu-border: rgba(255, 255, 255, 0.14);
        --xh-menu-text: #f5f5f7;
        --xh-menu-muted: #98989d;
        --xh-menu-sep: rgba(255, 255, 255, 0.11);
        --xh-menu-hover: rgba(10, 132, 255, 0.22);
        --xh-menu-hover-text: #3399ff;
        --xh-menu-danger: #ff453a;
        --xh-menu-danger-hover: rgba(255, 69, 58, 0.18);
        --xh-menu-shadow: 0 22px 48px rgba(0, 0, 0, 0.55);
      }
    }
    .xh-apple-menu-quick {
      display: grid;
      grid-template-columns: repeat(2, minmax(0, 1fr));
      gap: 4px;
      margin-bottom: 1px;
    }
    .xh-apple-menu-quick-btn {
      display: flex;
      align-items: center;
      justify-content: center;
      gap: 5px;
      padding: 6px 6px;
      border: none;
      border-radius: 9px;
      background: rgba(120, 120, 128, 0.11);
      color: var(--xh-menu-text);
      font: inherit;
      font-weight: 500;
      cursor: pointer;
      transition: background-color 120ms ease, color 120ms ease;
    }
    .xh-apple-menu-quick-btn:hover,
    .xh-apple-menu-quick-btn:focus-visible {
      outline: none;
      background: var(--xh-menu-hover);
      color: var(--xh-menu-hover-text);
    }
    .xh-apple-menu-quick-btn .xh-apple-menu-label {
      flex: 0 1 auto;
    }
    .xh-apple-menu-item {
      display: flex;
      align-items: center;
      gap: 7px;
      width: 100%;
      padding: 4.5px 8px;
      border: none;
      border-radius: 8px;
      background: transparent;
      color: var(--xh-menu-text);
      font: inherit;
      text-align: left;
      cursor: pointer;
      transition: background-color 120ms ease, color 120ms ease;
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
      color: var(--xh-menu-danger);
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
      flex: 1;
      min-width: 0;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }
    .xh-apple-menu-kbd {
      font-size: 11px;
      color: var(--xh-menu-muted);
      font-family: ui-monospace, "SF Mono", Consolas, monospace;
      flex-shrink: 0;
    }
    .xh-apple-menu-sep {
      height: 1px;
      margin: 2px 6px;
      background: var(--xh-menu-sep);
      flex-shrink: 0;
    }
    @keyframes xhMenuPop {
      from { opacity: 0; transform: scale(0.95); }
      to { opacity: 1; transform: scale(1); }
    }
    @media (prefers-reduced-motion: reduce) {
      .xh-apple-menu {
        animation: none;
      }
    }
  `;
  document.head.appendChild(style);
}

const ICONS = {
  bell: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M6 8a6 6 0 0 1 12 0c0 7 3 9 3 9H3s3-2 3-9"/><path d="M10.3 21a1.94 1.94 0 0 0 3.4 0"/></svg>',
  chat: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z"/></svg>',
  office: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="2" y="7" width="20" height="14" rx="2"/><path d="M16 7V5a2 2 0 0 0-2-2h-4a2 2 0 0 0-2 2v2"/></svg>',
  variant: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="m12 3-1.9 5.8a2 2 0 0 1-1.3 1.3L3 12l5.8 1.9a2 2 0 0 1 1.3 1.3L12 21l1.9-5.8a2 2 0 0 1 1.3-1.3L21 12l-5.8-1.9a2 2 0 0 1-1.3-1.3Z"/></svg>',
  seat: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M6 19v-7a2 2 0 0 1 2-2h8a2 2 0 0 1 2 2v7"/><path d="M4 15h16"/><path d="M6 15V7a2 2 0 0 1 2-2h8a2 2 0 0 1 2 2v8"/></svg>',
  focus: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3a6 6 0 0 0 9 9 9 9 0 1 1-9-9Z"/></svg>',
  watch: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M2 12s3-7 10-7 10 7 10 7-3 7-10 7-10-7-10-7Z"/><circle cx="12" cy="12" r="3"/></svg>',
  timer: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="13" r="8"/><path d="M12 9v4l2 2"/><path d="M9 2h6"/></svg>',
  settings: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 0 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 0 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 0 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 0 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 0 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 0 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 0 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9c.26.6.79 1 1.51 1H21a2 2 0 0 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1Z"/></svg>',
  hide: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M9.88 9.88a3 3 0 1 0 4.24 4.24"/><path d="M10.73 5.08A10.43 10.43 0 0 1 12 5c7 0 10 7 10 7a13.16 13.16 0 0 1-1.67 2.68"/><path d="M6.61 6.61A13.526 13.526 0 0 0 2 12s3 7 10 7a9.74 9.74 0 0 0 5.39-1.61"/><line x1="2" x2="22" y1="2" y2="22"/></svg>',
  quit: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4"/><polyline points="16 17 21 12 16 7"/><line x1="21" x2="9" y1="12" y2="12"/></svg>',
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

function buildGroups(state: PetContextMenuState): MenuEntrySpec[][] {
  const switchVariantId: PetMenuActionId =
    state.variant === 'white' ? 'tray_black' : 'tray_white';
  const switchVariantLabel = state.variant === 'white' ? '切换黑发小黑' : '切换白发小黑';
  const watchLabel =
    state.watch === 'active'
      ? '暂停陪看'
      : state.watch === 'paused'
        ? '恢复陪看'
        : '陪看设置';

  return [
    [
      {
        id: 'tray_chat',
        label: '和小黑聊天',
        shortcut: shortcutHint(state.shortcuts, 'chat'),
        iconSvg: ICONS.chat,
      },
      {
        id: 'tray_office',
        label: '打开办公',
        shortcut: shortcutHint(state.shortcuts, 'office'),
        iconSvg: ICONS.office,
      },
    ],
    [
      { id: switchVariantId, label: switchVariantLabel, iconSvg: ICONS.variant },
      {
        id: 'tray_rest',
        label: state.resting ? '起身活动' : '坐下休息',
        iconSvg: ICONS.seat,
      },
      {
        id: 'tray_focus',
        label: state.quiet ? '退出专注' : '专注模式',
        shortcut: shortcutHint(state.shortcuts, 'focus'),
        iconSvg: ICONS.focus,
      },
      {
        id: 'tray_watch',
        label: watchLabel,
        shortcut: shortcutHint(state.shortcuts, 'watch'),
        iconSvg: ICONS.watch,
      },
      {
        id: 'tray_pomodoro',
        label:
          state.pomodoroMinutesLeft && state.pomodoroMinutesLeft > 0
            ? `停止番茄 (${state.pomodoroMinutesLeft}分)`
            : '番茄专注 (25分)',
        iconSvg: ICONS.timer,
      },
      { id: 'tray_reminder', label: '定个提醒…', iconSvg: ICONS.bell },
    ],
    [
      { id: 'tray_open_settings', label: '打开设置', iconSvg: ICONS.settings },
      {
        id: 'tray_boss_toggle',
        label: state.bossHidden ? '老板键显示' : '老板键隐藏',
        shortcut: shortcutHint(state.shortcuts, 'boss'),
        iconSvg: ICONS.hide,
      },
    ],
    [{ id: 'tray_quit', label: '退出', danger: true, iconSvg: ICONS.quit }],
  ];
}

/**
 * 在 main 透明桌宠窗口内部弹出的 Apple 磨砂悬浮快捷菜单，替代 Win32 原生灰菜单。
 */
export class PetContextMenu {
  private readonly menuEl: HTMLDivElement;
  private readonly ac = new AbortController();
  private visible = false;
  private disposed = false;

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
    const items = Array.from(this.menuEl.querySelectorAll<HTMLButtonElement>('[role="menuitem"]'));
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

  isOpen(): boolean {
    return this.visible;
  }

  open(x: number, y: number, state: PetContextMenuState): void {
    if (this.disposed) return;

    this.menuEl.replaceChildren();
    const groups = buildGroups(state);
    groups.forEach((group, groupIndex) => {
      if (groupIndex > 0) {
        const sep = document.createElement('div');
        sep.className = 'xh-apple-menu-sep';
        sep.setAttribute('role', 'separator');
        this.menuEl.appendChild(sep);
      }
      if (groupIndex === 0) {
        // 顶部快捷操作改为紧凑双列按钮，显著降低整体高度防贴底截断
        const quickRow = document.createElement('div');
        quickRow.className = 'xh-apple-menu-quick';
        for (const item of group) {
          const btn = document.createElement('button');
          btn.type = 'button';
          btn.className = 'xh-apple-menu-quick-btn';
          btn.setAttribute('role', 'menuitem');
          btn.dataset.action = item.id;
          if (item.shortcut) {
            btn.title = `${item.label} (${item.shortcut})`;
          }
          const icon = document.createElement('span');
          icon.className = 'xh-apple-menu-icon';
          icon.setAttribute('aria-hidden', 'true');
          const svgEl = parseStaticIconSvg(item.iconSvg);
          if (svgEl) icon.appendChild(svgEl);
          const label = document.createElement('span');
          label.className = 'xh-apple-menu-label';
          label.textContent = item.id === 'tray_chat' ? '聊天' : item.id === 'tray_office' ? '办公' : item.label;
          btn.append(icon, label);
          btn.addEventListener('click', (evt) => {
            evt.stopPropagation();
            this.close();
            this.options.onAction(item.id);
          });
          quickRow.appendChild(btn);
        }
        this.menuEl.appendChild(quickRow);
        return;
      }
      for (const item of group) {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'xh-apple-menu-item';
        btn.setAttribute('role', 'menuitem');
        btn.dataset.action = item.id;
        if (item.danger) {
          btn.dataset.danger = 'true';
        }

        const icon = document.createElement('span');
        icon.className = 'xh-apple-menu-icon';
        icon.setAttribute('aria-hidden', 'true');
        const svgEl = parseStaticIconSvg(item.iconSvg);
        if (svgEl) {
          icon.appendChild(svgEl);
        }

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
        this.menuEl.appendChild(btn);
      }
    });

    this.visible = true;
    this.menuEl.style.display = 'flex';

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
