import type { EyeStyleType, HitboxRect } from '../types/protocol';

const EMOTE_STYLE_ID = 'xiaohei-emote-overlay-styles';

function ensureEmoteStyles(): void {
  if (typeof document === 'undefined' || document.getElementById(EMOTE_STYLE_ID)) {
    return;
  }
  const style = document.createElement('style');
  style.id = EMOTE_STYLE_ID;
  style.textContent = `
    .xh-emote-overlay {
      position: fixed;
      top: 0;
      left: 0;
      width: 64px;
      height: 56px;
      z-index: 22;
      pointer-events: none;
      display: none;
      filter: drop-shadow(0 2px 6px rgba(15, 23, 42, 0.25));
    }
    .xh-emote-pop {
      animation: xhEmotePop 280ms cubic-bezier(0.22, 1.35, 0.36, 1) forwards;
    }
    .xh-emote-twinkle {
      transform-box: fill-box;
      transform-origin: center;
      animation: xhTwinkle 1.3s ease-in-out infinite;
    }
    .xh-emote-float {
      animation: xhFloatUp 1.8s ease-in-out infinite;
    }
    .xh-emote-spin {
      transform-box: fill-box;
      transform-origin: center;
      animation: xhSpinSlow 1.6s linear infinite;
    }
    .xh-emote-zzz-1 {
      animation: xhZzzDrift 2.2s ease-out infinite;
    }
    .xh-emote-zzz-2 {
      animation: xhZzzDrift 2.2s ease-out 0.7s infinite;
    }
    .xh-emote-zzz-3 {
      animation: xhZzzDrift 2.2s ease-out 1.4s infinite;
    }
    .xh-emote-sweat {
      transform-box: fill-box;
      transform-origin: top center;
      animation: xhSweatDrop 1.7s ease-in-out infinite;
    }
    @keyframes xhEmotePop {
      0% { opacity: 0; transform: scale(0.55) translateY(6px); }
      100% { opacity: 1; transform: scale(1) translateY(0); }
    }
    @keyframes xhTwinkle {
      0%, 100% { transform: scale(0.86) rotate(0deg); opacity: 0.85; }
      50% { transform: scale(1.16) rotate(12deg); opacity: 1; }
    }
    @keyframes xhFloatUp {
      0%, 100% { transform: translateY(2px) scale(0.95); opacity: 0.88; }
      50% { transform: translateY(-5px) scale(1.08); opacity: 1; }
    }
    @keyframes xhSpinSlow {
      from { transform: rotate(0deg); }
      to { transform: rotate(360deg); }
    }
    @keyframes xhZzzDrift {
      0% { opacity: 0; transform: translate(0, 6px) scale(0.75); }
      35% { opacity: 1; }
      100% { opacity: 0; transform: translate(8px, -12px) scale(1.1); }
    }
    @keyframes xhSweatDrop {
      0%, 100% { transform: translateY(0); opacity: 0.9; }
      50% { transform: translateY(5px); opacity: 1; }
    }
    /* 系统开了“减少动画”：漫符只淡入，不再循环闪烁、漂浮、旋转 */
    @media (prefers-reduced-motion: reduce) {
      .xh-emote-pop {
        animation: xhEmoteFade 160ms ease-out forwards;
      }
      .xh-emote-twinkle,
      .xh-emote-float,
      .xh-emote-spin,
      .xh-emote-sweat {
        animation: none;
      }
      .xh-emote-zzz-1,
      .xh-emote-zzz-2,
      .xh-emote-zzz-3 {
        animation: none;
        opacity: 1;
      }
    }
    @keyframes xhEmoteFade {
      from { opacity: 0; }
      to { opacity: 1; }
    }
  `;
  document.head.appendChild(style);
}

const EMOTE_SVGS: Record<Exclude<EyeStyleType, 'normal'>, string> = {
  star: `<svg class="xh-emote-pop" viewBox="0 0 64 56" width="64" height="56" fill="none">
    <path class="xh-emote-twinkle" d="M26 10 L29.5 19.5 L39 23 L29.5 26.5 L26 36 L22.5 26.5 L13 23 L22.5 19.5 Z" fill="#FBBF24" stroke="#FFFFFF" stroke-width="2.2" stroke-linejoin="round"/>
    <path class="xh-emote-twinkle" style="animation-delay:0.4s" d="M48 6 L50 12 L56 14 L50 16 L48 22 L46 16 L40 14 L46 12 Z" fill="#FDE047" stroke="#FFFFFF" stroke-width="1.8" stroke-linejoin="round"/>
    <circle cx="44" cy="36" r="3" fill="#FEF08A" stroke="#FFFFFF" stroke-width="1.4"/>
  </svg>`,
  happy_squint: `<svg class="xh-emote-pop" viewBox="0 0 64 56" width="64" height="56" fill="none">
    <path class="xh-emote-float" d="M26 33 C26 33 14 25.5 14 18.2 C14 14.3 17.1 11.5 20.6 11.5 C23.1 11.5 25 12.9 26 14.8 C27 12.9 28.9 11.5 31.4 11.5 C34.9 11.5 38 14.3 38 18.2 C38 25.5 26 33 26 33 Z" fill="#FB7185" stroke="#FFFFFF" stroke-width="2" stroke-linejoin="round"/>
    <path class="xh-emote-float" style="animation-delay:0.45s" d="M47 22 C47 22 40 17.5 40 13.5 C40 11.2 41.8 9.5 43.9 9.5 C45.3 9.5 46.4 10.3 47 11.4 C47.6 10.3 48.7 9.5 50.1 9.5 C52.2 9.5 54 11.2 54 13.5 C54 17.5 47 22 47 22 Z" fill="#FDA4AF" stroke="#FFFFFF" stroke-width="1.6" stroke-linejoin="round"/>
  </svg>`,
  shock: `<svg class="xh-emote-pop" viewBox="0 0 64 56" width="64" height="56" fill="none">
    <g stroke="#FFFFFF" stroke-width="4.5" stroke-linejoin="round" stroke-linecap="round">
      <path d="M18 11 L21 31" />
      <circle cx="21.5" cy="40" r="2.2" />
      <path d="M34 15 C34 10.5 46 10 46 16.5 C46 21.5 38.5 22.5 38.5 28.5" />
      <circle cx="38.5" cy="38" r="2.2" />
    </g>
    <g stroke="#F97316" stroke-width="2.8" stroke-linejoin="round" stroke-linecap="round">
      <path d="M18 11 L21 31" />
      <circle cx="21.5" cy="40" r="2.2" fill="#EF4444" stroke="#EF4444" />
      <path d="M34 15 C34 10.5 46 10 46 16.5 C46 21.5 38.5 22.5 38.5 28.5" stroke="#EF4444" />
      <circle cx="38.5" cy="38" r="2.2" fill="#EF4444" stroke="#EF4444" />
    </g>
  </svg>`,
  dizzy: `<svg class="xh-emote-pop" viewBox="0 0 64 56" width="64" height="56" fill="none">
    <g transform="rotate(-10 32 30)">
      <ellipse cx="32" cy="30" rx="21" ry="7.5" stroke="#FFFFFF" stroke-width="3.4" stroke-dasharray="4 4" opacity="0.9"/>
      <ellipse cx="32" cy="30" rx="21" ry="7.5" stroke="#F59E0B" stroke-width="2" stroke-dasharray="4 4"/>
      <g transform="translate(53.00 30.00)"><path d="M0 -6.2 L1.8 -1.8 L6.2 0 L1.8 1.8 L0 6.2 L-1.8 1.8 L-6.2 0 L-1.8 -1.8 Z" fill="#FACC15" stroke="#FFFFFF" stroke-width="1.6" stroke-linejoin="round"/><animateMotion dur="1.1s" repeatCount="indefinite" path="M0 0 A21 7.5 0 1 1 -42.00 0.00 A21 7.5 0 1 1 0 0"/></g>
      <g transform="translate(21.50 36.50)"><path d="M0 -6.2 L1.8 -1.8 L6.2 0 L1.8 1.8 L0 6.2 L-1.8 1.8 L-6.2 0 L-1.8 -1.8 Z" fill="#F59E0B" stroke="#FFFFFF" stroke-width="1.6" stroke-linejoin="round"/><animateMotion dur="1.1s" repeatCount="indefinite" path="M0 0 A21 7.5 0 1 1 21.00 -12.99 A21 7.5 0 1 1 0 0"/></g>
      <g transform="translate(21.50 23.50)"><path d="M0 -6.2 L1.8 -1.8 L6.2 0 L1.8 1.8 L0 6.2 L-1.8 1.8 L-6.2 0 L-1.8 -1.8 Z" fill="#FDE047" stroke="#FFFFFF" stroke-width="1.6" stroke-linejoin="round"/><animateMotion dur="1.1s" repeatCount="indefinite" path="M0 0 A21 7.5 0 1 1 21.00 12.99 A21 7.5 0 1 1 0 0"/></g>
    </g>
  </svg>`,
  sleepy: `<svg viewBox="0 0 64 56" width="64" height="56" fill="none">
    <g class="xh-emote-zzz-1">
      <path d="M14 34 H24 L14 44 H24" stroke="#FFFFFF" stroke-width="4.2" stroke-linecap="round" stroke-linejoin="round"/>
      <path d="M14 34 H24 L14 44 H24" stroke="#60A5FA" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"/>
    </g>
    <g class="xh-emote-zzz-2">
      <path d="M29 22 H40 L29 33 H40" stroke="#FFFFFF" stroke-width="4.4" stroke-linecap="round" stroke-linejoin="round"/>
      <path d="M29 22 H40 L29 33 H40" stroke="#38BDF8" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"/>
    </g>
    <g class="xh-emote-zzz-3">
      <path d="M44 10 H56 L44 21 H56" stroke="#FFFFFF" stroke-width="4.6" stroke-linecap="round" stroke-linejoin="round"/>
      <path d="M44 10 H56 L44 21 H56" stroke="#93C5FD" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round"/>
    </g>
  </svg>`,
  half_lidded: `<svg class="xh-emote-pop" viewBox="0 0 64 56" width="64" height="56" fill="none">
    <g class="xh-emote-sweat">
      <path d="M36 12 C36 12 45 24 45 31 C45 36.2 41 40 36 40 C31 40 27 36.2 27 31 C27 24 36 12 36 12 Z" fill="#60A5FA" stroke="#FFFFFF" stroke-width="2.2" stroke-linejoin="round"/>
      <path d="M33 27 C32.2 29 32.2 31.8 33.4 33.5" stroke="#EFF6FF" stroke-width="2" stroke-linecap="round"/>
    </g>
  </svg>`,
};

const SVG_NS = 'http://www.w3.org/2000/svg';

function parseStaticSvgNode(svgMarkup: string): Node | null {
  if (typeof DOMParser === 'undefined') return null;
  try {
    // 按 XML 解析时必须带 SVG 命名空间，否则得到的是“无命名空间的 svg 元素”，浏览器根本不画
    const markup = svgMarkup.includes('xmlns=') ? svgMarkup : svgMarkup.replace('<svg ', `<svg xmlns="${SVG_NS}" `);
    const doc = new DOMParser().parseFromString(markup, 'image/svg+xml');
    if (doc.documentElement && doc.documentElement.nodeName.toLowerCase() === 'svg') {
      return document.importNode(doc.documentElement, true);
    }
  } catch {
    return null;
  }
  return null;
}

function prefersReducedMotion(): boolean {
  return typeof window !== 'undefined' && typeof window.matchMedia === 'function'
    ? window.matchMedia('(prefers-reduced-motion: reduce)').matches
    : false;
}

/**
 * 面向 VRM 有限面部形态的二次元漫符情绪特效覆盖层（star / happy_squint / shock / dizzy / sleepy / half_lidded）。
 */
export class PetEmoteOverlay {
  private readonly el: HTMLDivElement;
  private emotion: EyeStyleType = 'normal';
  private lastX = Number.NaN;
  private lastY = Number.NaN;
  private disposed = false;

  constructor(root: HTMLElement) {
    ensureEmoteStyles();
    this.el = document.createElement('div');
    this.el.className = 'xh-emote-overlay';
    this.el.style.display = 'none';
    this.el.setAttribute('aria-hidden', 'true');
    root.appendChild(this.el);
  }

  getEmotion(): EyeStyleType {
    return this.emotion;
  }

  setEmotion(next: EyeStyleType): void {
    if (this.disposed || this.emotion === next) return;
    this.emotion = next;
    this.lastX = Number.NaN;
    this.lastY = Number.NaN;
    if (next === 'normal') {
      this.el.style.display = 'none';
      this.el.replaceChildren();
      return;
    }
    const svgNode = parseStaticSvgNode(EMOTE_SVGS[next]);
    if (svgNode && prefersReducedMotion()) {
      // SVG 自带的公转动画不受 CSS 控制，减少动画时直接拿掉，星星停在轨道上
      (svgNode as Element).querySelectorAll('animateMotion').forEach((el) => el.remove());
    }
    if (svgNode) {
      this.el.replaceChildren(svgNode);
    }
    this.el.style.display = 'block';
  }

  updateAnchor(petHitbox: HitboxRect): void {
    if (this.disposed || this.emotion === 'normal') return;
    const vw = window.innerWidth || 360;
    const vh = window.innerHeight || 440;
    const targetX =
      petHitbox.w > 0
        ? petHitbox.x + petHitbox.w * (this.emotion === 'dizzy' ? 0.34 : 0.68)
        : vw * 0.56;
    const targetY =
      petHitbox.h > 0
        ? Math.max(8, petHitbox.y + (this.emotion === 'dizzy' ? -16 : 6))
        : 60;

    const clampedX = Math.round(Math.min(Math.max(8, targetX), vw - 70));
    const clampedY = Math.round(Math.min(Math.max(6, targetY), vh - 64));
    if (clampedX === this.lastX && clampedY === this.lastY) return;
    this.lastX = clampedX;
    this.lastY = clampedY;
    this.el.style.transform = `translate3d(${clampedX}px, ${clampedY}px, 0)`;
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.el.remove();
  }
}
