import type { HitboxRect } from '../types/protocol';

const CAPSULE_STYLE_ID = 'xiaohei-status-capsule-styles';

function ensureCapsuleStyles(): void {
  if (typeof document === 'undefined' || document.getElementById(CAPSULE_STYLE_ID)) {
    return;
  }
  const style = document.createElement('style');
  style.id = CAPSULE_STYLE_ID;
  style.textContent = `
    .xh-status-capsule {
      position: fixed;
      top: 0;
      left: 0;
      z-index: 23;
      pointer-events: none;
      display: none;
      align-items: center;
      gap: 6px;
      padding: 5px 11px;
      max-width: min(300px, calc(100vw - 24px));
      border-radius: 999px;
      font: 500 12px/1.25 -apple-system, BlinkMacSystemFont, "SF Pro Text", "Segoe UI", "PingFang SC", sans-serif;
      color: #1d1d1f;
      background: rgba(252, 252, 254, 0.88);
      border: 1px solid rgba(15, 23, 42, 0.11);
      box-shadow: 0 8px 22px rgba(15, 23, 42, 0.14);
      backdrop-filter: blur(16px) saturate(180%);
      -webkit-backdrop-filter: blur(16px) saturate(180%);
      transform-origin: center bottom;
      animation: xhCapsuleBounce 210ms cubic-bezier(0.22, 1.25, 0.36, 1);
      white-space: nowrap;
      overflow: hidden;
    }
    /* 胶囊是 flex 容器，省略号要加在文字这一格上，否则长文字被硬切、没有“…” */
    .xh-status-capsule-label {
      min-width: 0;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }
    .xh-status-capsule-dot {
      width: 6px;
      height: 6px;
      border-radius: 999px;
      background: #0071e3;
      flex-shrink: 0;
    }
    @media (prefers-color-scheme: dark) {
      .xh-status-capsule {
        color: #f5f5f7;
        background: rgba(34, 34, 38, 0.88);
        border-color: rgba(255, 255, 255, 0.14);
        box-shadow: 0 10px 26px rgba(0, 0, 0, 0.48);
      }
      .xh-status-capsule-dot {
        background: #0a84ff;
      }
    }
    @media (prefers-reduced-motion: reduce) {
      .xh-status-capsule {
        animation: none;
      }
    }
    @keyframes xhCapsuleBounce {
      from {
        opacity: 0;
        filter: blur(2px);
      }
      to {
        opacity: 1;
        filter: blur(0);
      }
    }
  `;
  document.head.appendChild(style);
}

function prefersReducedMotion(): boolean {
  return typeof window !== 'undefined'
    && typeof window.matchMedia === 'function'
    && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
}

/**
 * 承接“你好呀 / 好舒服 / 思考中…”等短状态提示的 Apple 磨砂圆角小胶囊，
 * 取代原本硬直角的 3D 黄底黑字木牌。
 */
export class PetStatusCapsule {
  private readonly el: HTMLDivElement;
  private readonly labelEl: HTMLSpanElement;
  private text: string | undefined;
  private lastX = Number.NaN;
  private lastY = Number.NaN;
  /** 胶囊宽度只随文字和窗口宽度变；缓存起来，免得每帧 getBoundingClientRect 强制重排 */
  private measuredWidth = 0;
  private measuredForVw = 0;
  private disposed = false;

  constructor(root: HTMLElement) {
    ensureCapsuleStyles();
    this.el = document.createElement('div');
    this.el.className = 'xh-status-capsule';
    this.el.style.display = 'none';
    this.el.setAttribute('role', 'status');
    this.el.setAttribute('aria-live', 'polite');

    const dot = document.createElement('span');
    dot.className = 'xh-status-capsule-dot';
    dot.setAttribute('aria-hidden', 'true');

    this.labelEl = document.createElement('span');
    this.labelEl.className = 'xh-status-capsule-label';
    this.el.append(dot, this.labelEl);
    root.appendChild(this.el);
  }

  setText(text?: string): void {
    if (this.disposed) return;
    const normalized = text?.trim() || undefined;
    if (this.text === normalized) return;
    this.text = normalized;
    this.measuredWidth = 0;
    if (!normalized) {
      this.el.style.display = 'none';
      this.labelEl.textContent = '';
      this.lastX = Number.NaN;
      this.lastY = Number.NaN;
      return;
    }
    this.labelEl.textContent = normalized;
    this.el.style.display = 'inline-flex';
    // 重播入场动效；系统设置了“减少动画”时不播
    if (prefersReducedMotion()) return;
    this.el.style.animation = 'none';
    void this.el.offsetWidth;
    this.el.style.animation = '';
  }

  getText(): string | undefined {
    return this.text;
  }

  updatePosition(petHitbox: HitboxRect, bubbleHitbox: HitboxRect | null): void {
    if (this.disposed || !this.text) return;
    const vw = window.innerWidth || 360;
    const vh = window.innerHeight || 440;
    const anchorX = petHitbox.w > 0 ? petHitbox.x + petHitbox.w * 0.5 : vw * 0.5;
    let anchorY = petHitbox.w > 0 ? Math.max(14, petHitbox.y - 34) : 48;

    // 当头顶正在显示长回复气泡时，避让到长气泡下方贴近头部位置
    if (bubbleHitbox && bubbleHitbox.h > 0) {
      const bubbleBottom = bubbleHitbox.y + bubbleHitbox.h + 8;
      if (anchorY < bubbleBottom) {
        anchorY = Math.min(vh - 36, bubbleBottom);
      }
    }

    // 胶囊以 anchorX 为中心；按它实际宽度的一半夹在窗口里，长文字靠边时也不会被窗口切掉一截
    if (this.measuredWidth <= 0 || this.measuredForVw !== vw) {
      this.measuredWidth = this.el.getBoundingClientRect().width;
      this.measuredForVw = vw;
    }
    const measured = this.measuredWidth;
    const halfW = measured > 0 ? Math.min(measured, vw - 16) / 2 : 76;
    const minX = 8 + halfW;
    const maxX = Math.max(minX, vw - 8 - halfW);
    const clampedX = Math.round(Math.min(Math.max(minX, anchorX), maxX));
    const clampedY = Math.round(Math.min(Math.max(10, anchorY), vh - 36));
    if (clampedX === this.lastX && clampedY === this.lastY) return;
    this.lastX = clampedX;
    this.lastY = clampedY;
    this.el.style.transform = `translate3d(${clampedX}px, ${clampedY}px, 0) translateX(-50%)`;
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.el.remove();
  }
}
