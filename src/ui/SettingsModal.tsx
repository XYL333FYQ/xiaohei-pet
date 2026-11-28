import type {
  AppSettings,
  BaseAnimType,
  FullscreenMode,
  HitboxRect,
  HumanoidVariant,
} from '../types/protocol';

export const PET_SCALE_MIN = 0.6;
export const PET_SCALE_MAX = 1.6;
export const PET_SCALE_STEP = 0.05;

export interface EffectiveHiddenState {
  documentHidden: boolean;
  bossHidden: boolean;
  fullscreenActive: boolean;
  fullscreenMode: FullscreenMode;
}

export interface SettingsModalOptions {
  container?: HTMLElement;
  initialSettings: AppSettings;
  bossShortcut?: string | null;
  onSettingsChange: (next: AppSettings) => void;
  onPlayAnimation?: (anim: BaseAnimType) => void;
  launchActions?: ReadonlyArray<{ label: string; run: () => Promise<unknown> }>;
  onOpenChange?: (isOpen: boolean) => void;
  onHitboxChange?: () => void;
}

interface OptionDescriptor<T extends string | number> {
  value: T;
  label: string;
}

const VARIANT_OPTIONS: readonly OptionDescriptor<AppSettings['humanoid_variant']>[] = [
  { value: 'black', label: '黑发小黑' },
  { value: 'white', label: '白发小黑' },
];

const FULLSCREEN_MODE_OPTIONS: readonly OptionDescriptor<FullscreenMode>[] = [
  { value: 'hide', label: '自动隐藏' },
  { value: 'corner_mini', label: '缩到角落' },
  { value: 'keep', label: '保持显示' },
];

function isValidHitbox(box: HitboxRect | null | undefined): box is HitboxRect {
  return (
    box != null &&
    Number.isFinite(box.x) &&
    Number.isFinite(box.y) &&
    Number.isFinite(box.w) &&
    Number.isFinite(box.h) &&
    box.w > 0 &&
    box.h > 0
  );
}

/**
 * Combines the projected 3D pet hitbox and optional open modal hitbox,
 * or expands to a full-viewport drag capture hitbox while actively dragging so
 * fast pointer moves never trigger Win32 WS_EX_TRANSPARENT mid-drag.
 */
export function buildHitboxes(
  petHitbox: HitboxRect | null | undefined,
  modalHitbox: HitboxRect | null | undefined,
  dragViewport?: { w: number; h: number } | null
): HitboxRect[] {
  if (
    dragViewport &&
    Number.isFinite(dragViewport.w) &&
    Number.isFinite(dragViewport.h) &&
    dragViewport.w > 0 &&
    dragViewport.h > 0
  ) {
    return [
      {
        id: 'drag_capture',
        x: 0,
        y: 0,
        w: dragViewport.w,
        h: dragViewport.h,
      },
    ];
  }
  const result: HitboxRect[] = [];
  if (isValidHitbox(petHitbox)) {
    result.push(petHitbox);
  }
  if (isValidHitbox(modalHitbox)) {
    result.push(modalHitbox);
  }
  return result;
}

/**
 * Checks whether two hitbox arrays match within a sub-pixel epsilon to avoid IPC spam.
 */
export function areHitboxesEqual(
  prev: readonly HitboxRect[] | null,
  next: readonly HitboxRect[],
  epsilon = 0.5
): boolean {
  if (!prev || prev.length !== next.length) {
    return false;
  }
  for (let i = 0; i < prev.length; i++) {
    const a = prev[i];
    const b = next[i];
    if (
      a.id !== b.id ||
      Math.abs(a.x - b.x) > epsilon ||
      Math.abs(a.y - b.y) > epsilon ||
      Math.abs(a.w - b.w) > epsilon ||
      Math.abs(a.h - b.h) > epsilon
    ) {
      return false;
    }
  }
  return true;
}

/**
 * Computes effective render/interaction hidden state from independent visibility sources.
 */
export function computeEffectiveHidden(state: EffectiveHiddenState): boolean {
  return (
    state.documentHidden ||
    state.bossHidden ||
    (state.fullscreenActive && state.fullscreenMode === 'hide')
  );
}

/**
 * Computes effective world stage scale factor accounting for fullscreen `corner_mini`.
 */
export function computeEffectivePetScale(
  baseScale: number,
  fullscreenActive: boolean,
  fullscreenMode: FullscreenMode
): number {
  const safeBase = Number.isFinite(baseScale)
    ? Math.min(Math.max(baseScale, 0.5), 2.5)
    : 1.0;
  if (fullscreenActive && fullscreenMode === 'corner_mini') {
    return Math.max(0.35, Number((safeBase * 0.55).toFixed(4)));
  }
  return safeBase;
}

/**
 * Tracks independent desktop visibility flags (`documentHidden`, `bossHidden`, `fullscreenActive`)
 * so `visibilitychange`, boss key toggles, and tray open-settings events never clobber one another.
 */
export class DesktopVisibilityController {
  private state: EffectiveHiddenState;

  constructor(initial: EffectiveHiddenState) {
    this.state = { ...initial };
  }

  getState(): EffectiveHiddenState {
    return { ...this.state };
  }

  isHidden(): boolean {
    return computeEffectiveHidden(this.state);
  }

  setDocumentHidden(hidden: boolean): void {
    this.state.documentHidden = Boolean(hidden);
  }

  setBossHidden(hidden: boolean): void {
    this.state.bossHidden = Boolean(hidden);
  }

  setFullscreenActive(active: boolean): void {
    this.state.fullscreenActive = Boolean(active);
  }

  setFullscreenMode(mode: FullscreenMode): void {
    this.state.fullscreenMode = mode;
  }

  /**
   * Checks fullscreen-hide guard before clearing `bossHidden`; never mutates `documentHidden`.
   */
  handleOpenSettings(inTauri: boolean): boolean {
    if (this.state.fullscreenActive && this.state.fullscreenMode === 'hide') {
      return false;
    }
    if (inTauri) {
      this.state.bossHidden = false;
    }
    return true;
  }

  handleBossToggle(hidden: boolean): { wasBossHidden: boolean; isHidden: boolean } {
    const wasBossHidden = this.state.bossHidden;
    this.state.bossHidden = Boolean(hidden);
    return {
      wasBossHidden,
      isHidden: this.isHidden(),
    };
  }
}

export interface SettingsSyncMeta {
  variantChanged: boolean;
  fullscreenChanged: boolean;
  scaleChanged: boolean;
  isRollback: boolean;
}

interface SettingsSyncCoordinatorOptions {
  initialSettings: AppSettings;
  setVariant: (variant: HumanoidVariant) => Promise<AppSettings>;
  saveSettings: (patch: Partial<AppSettings>) => Promise<AppSettings>;
  getSettings: () => Promise<AppSettings>;
  onApplyRuntime: (settings: AppSettings, meta: SettingsSyncMeta) => void;
  debounceMs?: number;
}

function changes(prev: AppSettings, next: AppSettings, isRollback: boolean): SettingsSyncMeta {
  return {
    variantChanged: prev.humanoid_variant !== next.humanoid_variant,
    fullscreenChanged: prev.fullscreen_mode !== next.fullscreen_mode,
    scaleChanged: prev.pet_scale !== next.pet_scale,
    isRollback,
  };
}

/** Serialize local writes. A failed field can roll back only its own latest edit. */
export class SettingsSyncCoordinator {
  private current: AppSettings;
  private persisted: AppSettings;
  private revisions = { humanoid_variant: 0, fullscreen_mode: 0, pet_scale: 0 };
  private queue: Promise<void> = Promise.resolve();
  private scaleTimer?: ReturnType<typeof setTimeout>;
  private disposed = false;

  constructor(private readonly options: SettingsSyncCoordinatorOptions) {
    this.current = { ...options.initialSettings };
    this.persisted = { ...options.initialSettings };
  }

  getCurrentSettings(): AppSettings {
    return { ...this.current };
  }

  private enqueue<K extends keyof AppSettings>(key: K): void {
    const value = this.current[key];
    const revision = ++this.revisions[key];
    this.queue = this.queue.then(async () => {
      if (revision !== this.revisions[key]) return;
      try {
        const saved = key === 'humanoid_variant'
          ? await this.options.setVariant(value as HumanoidVariant)
          : await this.options.saveSettings({ [key]: value });
        if (revision === this.revisions[key]) this.persisted[key] = saved[key];
      } catch (error) {
        if (this.disposed || revision !== this.revisions[key]) return;
        console.error('Failed to persist settings', error);
        const restored = await this.options.getSettings().catch(() => this.persisted);
        if (this.disposed || revision !== this.revisions[key]) return;
        const before = this.current;
        this.persisted[key] = restored[key];
        this.current = { ...before, [key]: restored[key] };
        this.options.onApplyRuntime({ ...this.current }, changes(before, this.current, true));
      }
    });
  }

  applyChange(next: AppSettings): void {
    if (this.disposed) return;
    const meta = changes(this.current, next, false);
    if (!meta.variantChanged && !meta.fullscreenChanged && !meta.scaleChanged) return;
    this.current = { ...next };
    this.options.onApplyRuntime({ ...this.current }, meta);

    if (meta.scaleChanged) {
      ++this.revisions.pet_scale;
      clearTimeout(this.scaleTimer);
      this.scaleTimer = setTimeout(() => this.flushPendingSave(), this.options.debounceMs ?? 120);
    }
    if (meta.variantChanged) this.enqueue('humanoid_variant');
    if (meta.fullscreenChanged) this.enqueue('fullscreen_mode');
    if (meta.variantChanged || meta.fullscreenChanged) this.flushPendingSave();
  }

  flushPendingSave(): void {
    if (this.scaleTimer === undefined) return;
    clearTimeout(this.scaleTimer);
    this.scaleTimer = undefined;
    this.enqueue('pet_scale');
  }

  applyPersistedSnapshot(settings: AppSettings): void {
    if (this.disposed) return;
    const before = this.current;
    clearTimeout(this.scaleTimer);
    this.scaleTimer = undefined;
    for (const key of ['humanoid_variant', 'pet_scale', 'fullscreen_mode'] as const) ++this.revisions[key];
    this.current = { ...settings };
    this.persisted = { ...settings };
    this.options.onApplyRuntime({ ...settings }, changes(before, settings, false));
  }

  applyExternalVariantChange(variant: HumanoidVariant): boolean {
    if (this.disposed) return false;
    ++this.revisions.humanoid_variant;
    this.persisted.humanoid_variant = variant;
    const changed = this.current.humanoid_variant !== variant;
    this.current.humanoid_variant = variant;
    return changed;
  }

  dispose(): void {
    this.flushPendingSave();
    this.disposed = true;
  }
}

function clampSliderScale(value: number): number {
  if (!Number.isFinite(value)) {
    return 1.0;
  }
  const clamped = Math.min(Math.max(value, PET_SCALE_MIN), PET_SCALE_MAX);
  return Math.round(clamped * 100) / 100;
}

function createSectionTitle(text: string): HTMLDivElement {
  const title = document.createElement('div');
  title.textContent = text;
  title.style.cssText =
    'font-size:11px;font-weight:600;letter-spacing:0.03em;color:#9aa7bd;margin-bottom:6px;';
  return title;
}

function applyOptionButtonStyle(btn: HTMLButtonElement, active: boolean): void {
  btn.setAttribute('aria-pressed', active ? 'true' : 'false');
  btn.style.background = active ? '#2b5ae8' : '#232834';
  btn.style.borderColor = active ? '#8cf5d8' : 'rgba(255, 255, 255, 0.14)';
  btn.style.color = active ? '#ffffff' : '#d5dce8';
  btn.style.fontWeight = active ? '600' : '400';
}

/**
 * Lightweight pure-DOM settings modal designed for transparent desktop overlays.
 * Reports its tight DOM bounding box only while open so exterior space stays click-through.
 */
export class SettingsModal {
  private readonly root: HTMLDivElement;
  private readonly ac = new AbortController();
  private readonly onSettingsChange: (next: AppSettings) => void;
  private readonly onOpenChange?: (isOpen: boolean) => void;
  private readonly onHitboxChange?: () => void;

  private readonly optionButtons: Array<{
    key: keyof AppSettings;
    value: string;
    button: HTMLButtonElement;
  }> = [];
  private readonly scaleInput: HTMLInputElement;
  private readonly scaleValueEl: HTMLSpanElement;

  private resizeObserver: ResizeObserver | null = null;
  private settings: AppSettings;
  private opened = false;
  private disposed = false;

  constructor(options: SettingsModalOptions) {
    this.settings = { ...options.initialSettings };
    this.onSettingsChange = options.onSettingsChange;
    this.onOpenChange = options.onOpenChange;
    this.onHitboxChange = options.onHitboxChange;

    const container = options.container ?? document.body;

    this.root = document.createElement('div');
    this.root.id = 'xiaohei-settings-modal';
    this.root.setAttribute('role', 'dialog');
    this.root.setAttribute('aria-modal', 'false');
    this.root.setAttribute('aria-label', '小黑设置');
    this.root.style.cssText = [
      'position: fixed',
      'right: 12px',
      'bottom: 12px',
      'width: 320px',
      'max-width: calc(100vw - 24px)',
      'max-height: calc(100vh - 24px)',
      'overflow-y: auto',
      'display: none',
      'flex-direction: column',
      'gap: 12px',
      'padding: 14px 16px',
      'border-radius: 16px',
      'background: rgba(18, 20, 27, 0.94)',
      'border: 1px solid rgba(140, 245, 216, 0.28)',
      'box-shadow: 0 14px 36px rgba(0, 0, 0, 0.55)',
      'backdrop-filter: blur(12px)',
      'color: #eef3fb',
      'font: 13px/1.4 system-ui, -apple-system, "Segoe UI", sans-serif',
      'box-sizing: border-box',
      'pointer-events: auto',
      'user-select: none',
      'z-index: 40',
    ].join(';');

    // Header
    const header = document.createElement('div');
    header.style.cssText =
      'display:flex;align-items:center;justify-content:space-between;gap:8px;padding-bottom:6px;border-bottom:1px solid rgba(255,255,255,0.08);';

    const titleWrap = document.createElement('div');
    titleWrap.style.cssText = 'display:flex;align-items:center;gap:8px;';

    const titleEl = document.createElement('span');
    titleEl.textContent = '小黑设置';
    titleEl.style.cssText = 'font-size:14px;font-weight:700;color:#ffffff;';

    const bossBadge = document.createElement('span');
    const bossShortcut = options.bossShortcut === undefined ? 'Alt+H' : options.bossShortcut;
    bossBadge.textContent = bossShortcut ?? '';
    bossBadge.hidden = !bossShortcut;
    bossBadge.style.cssText =
      'font-size:11px;padding:2px 6px;border-radius:6px;background:rgba(140,245,216,0.14);color:#8cf5d8;border:1px solid rgba(140,245,216,0.28);';

    titleWrap.append(titleEl, bossBadge);

    const closeBtn = document.createElement('button');
    closeBtn.type = 'button';
    closeBtn.textContent = '×';
    closeBtn.setAttribute('data-action', 'close');
    closeBtn.setAttribute('aria-label', '关闭设置');
    closeBtn.style.cssText = [
      'width: 26px',
      'height: 26px',
      'display: inline-flex',
      'align-items: center',
      'justify-content: center',
      'border-radius: 8px',
      'border: 1px solid rgba(255,255,255,0.14)',
      'background: #232834',
      'color: #d5dce8',
      'font-size: 16px',
      'line-height: 1',
      'cursor: pointer',
    ].join(';');
    closeBtn.addEventListener(
      'click',
      () => {
        this.close();
      },
      { signal: this.ac.signal }
    );

    header.append(titleWrap, closeBtn);
    this.root.appendChild(header);

    this.root.appendChild(
      this.createOptionSection(
        '发色',
        'humanoid_variant',
        VARIANT_OPTIONS,
        (val) => {
          this.commitSettingChange({ humanoid_variant: val });
        }
      )
    );

    this.root.appendChild(
      this.createOptionSection(
        '全屏防打扰策略',
        'fullscreen_mode',
        FULLSCREEN_MODE_OPTIONS,
        (val) => {
          this.commitSettingChange({ fullscreen_mode: val });
        }
      )
    );

    // Scale range slider
    const scaleSection = document.createElement('div');
    const scaleHeader = document.createElement('div');
    scaleHeader.style.cssText =
      'display:flex;align-items:center;justify-content:space-between;margin-bottom:6px;';
    const scaleTitle = createSectionTitle('整体缩放');
    scaleTitle.style.marginBottom = '0';

    this.scaleValueEl = document.createElement('span');
    this.scaleValueEl.setAttribute('data-testid', 'pet-scale-value');
    this.scaleValueEl.style.cssText =
      'font-size:12px;font-variant-numeric:tabular-nums;color:#8cf5d8;font-weight:600;';
    scaleHeader.append(scaleTitle, this.scaleValueEl);

    this.scaleInput = document.createElement('input');
    this.scaleInput.type = 'range';
    this.scaleInput.min = String(PET_SCALE_MIN);
    this.scaleInput.max = String(PET_SCALE_MAX);
    this.scaleInput.step = String(PET_SCALE_STEP);
    this.scaleInput.setAttribute('data-setting', 'pet_scale');
    this.scaleInput.setAttribute('aria-label', '整体缩放');
    this.scaleInput.style.cssText = 'width:100%;cursor:pointer;accent-color:#8cf5d8;';

    const handleScaleInput = (): void => {
      const nextScale = clampSliderScale(Number.parseFloat(this.scaleInput.value));
      this.commitSettingChange({ pet_scale: nextScale });
    };
    this.scaleInput.addEventListener('input', handleScaleInput, {
      signal: this.ac.signal,
    });
    this.scaleInput.addEventListener('change', handleScaleInput, {
      signal: this.ac.signal,
    });

    scaleSection.append(scaleHeader, this.scaleInput);
    this.root.appendChild(scaleSection);

    // Quick tools + shortcut hint
    const quickSection = document.createElement('div');
    quickSection.style.cssText =
      'display:flex;flex-direction:column;gap:8px;padding-top:4px;border-top:1px solid rgba(255,255,255,0.08);';

    if (options.onPlayAnimation) {
      quickSection.appendChild(createSectionTitle('动作'));
      const actions = document.createElement('div');
      actions.style.cssText = 'display:flex;gap:4px;flex-wrap:wrap;';
      const motions: readonly OptionDescriptor<BaseAnimType>[] = [
        { value: 'idle', label: '站立' }, { value: 'walk', label: '踱步' },
        { value: 'sit', label: '坐下' }, { value: 'stretch', label: '伸懒腰' },
        { value: 'sleep', label: '小憩' },
      ];
      for (const { value, label } of motions) {
        const button = document.createElement('button');
        button.type = 'button';
        button.textContent = label;
        button.dataset.animation = value;
        button.style.cssText = 'flex:1;padding:5px 3px;border-radius:6px;border:1px solid #485461;background:#232834;color:#eef3fb;cursor:pointer;';
        button.addEventListener('click', () => {
          this.close();
          options.onPlayAnimation?.(value);
        }, { signal: this.ac.signal });
        actions.appendChild(button);
      }
      quickSection.appendChild(actions);
    }

    if (options.launchActions?.length) {
      const shortcuts = document.createElement('div');
      shortcuts.style.cssText = 'display:flex;gap:6px;';
      const status = document.createElement('small');
      status.setAttribute('role', 'status');
      for (const action of options.launchActions) {
        const button = document.createElement('button');
        button.type = 'button';
        button.textContent = action.label;
        button.style.cssText = 'flex:1;padding:6px;border-radius:7px;border:1px solid #485461;background:#232834;color:#eef3fb;cursor:pointer;';
        button.addEventListener('click', () => {
          this.close();
          void action.run().catch(error => {
            status.textContent = String(error);
            this.open();
          });
        }, { signal: this.ac.signal });
        shortcuts.append(button);
      }
      quickSection.append(shortcuts, status);
    }

    const hintEl = document.createElement('div');
    hintEl.textContent =
      '轻点打招呼 · 右键快捷菜单 · Shift 加滚轮调音量' + (bossShortcut ? ' · ' + bossShortcut + ' 隐藏或恢复' : '');
    hintEl.style.cssText = 'font-size:11px;line-height:1.45;color:#8e9ab0;';

    quickSection.append(hintEl);
    this.root.appendChild(quickSection);

    // Prevent pointer/wheel/contextmenu events inside modal from triggering stage drag/volume/browser menu
    this.root.addEventListener(
      'pointerdown',
      (evt) => {
        evt.stopPropagation();
      },
      { signal: this.ac.signal }
    );
    this.root.addEventListener(
      'wheel',
      (evt) => {
        evt.stopPropagation();
      },
      { passive: true, signal: this.ac.signal }
    );
    this.root.addEventListener(
      'contextmenu',
      (evt) => {
        evt.preventDefault();
        evt.stopPropagation();
      },
      { signal: this.ac.signal }
    );

    window.addEventListener(
      'keydown',
      (evt) => {
        if (evt.key === 'Escape' && this.opened && !this.disposed) {
          evt.preventDefault();
          this.close();
        }
      },
      { signal: this.ac.signal }
    );

    window.addEventListener(
      'resize',
      () => {
        if (this.opened && !this.disposed) {
          this.onHitboxChange?.();
        }
      },
      { signal: this.ac.signal }
    );

    if (typeof ResizeObserver !== 'undefined') {
      this.resizeObserver = new ResizeObserver(() => {
        if (this.opened && !this.disposed) {
          this.onHitboxChange?.();
        }
      });
      this.resizeObserver.observe(this.root);
    }

    container.appendChild(this.root);
    this.syncControls();
  }

  private createOptionSection<T extends string | number>(
    title: string,
    key: keyof AppSettings,
    options: readonly OptionDescriptor<T>[],
    onSelect: (value: T) => void
  ): HTMLDivElement {
    const section = document.createElement('div');
    section.appendChild(createSectionTitle(title));

    const row = document.createElement('div');
    row.style.cssText = 'display:grid;gap:6px;';
    row.style.gridTemplateColumns = `repeat(${options.length}, minmax(0, 1fr))`;

    for (const opt of options) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.textContent = opt.label;
      btn.setAttribute('data-setting', String(key));
      btn.setAttribute('data-value', String(opt.value));
      btn.style.cssText = [
        'padding: 6px 6px',
        'border-radius: 8px',
        'border: 1px solid rgba(255,255,255,0.14)',
        'cursor: pointer',
        'font: inherit',
        'font-size: 12px',
        'text-align: center',
        'transition: background 120ms ease, border-color 120ms ease',
      ].join(';');
      btn.addEventListener(
        'click',
        () => {
          if (this.disposed) {
            return;
          }
          onSelect(opt.value);
        },
        { signal: this.ac.signal }
      );
      this.optionButtons.push({
        key,
        value: String(opt.value),
        button: btn,
      });
      row.appendChild(btn);
    }

    section.appendChild(row);
    return section;
  }

  private commitSettingChange(patch: Partial<AppSettings>): void {
    this.settings = {
      ...this.settings,
      ...patch,
    };
    this.syncControls();
    this.onSettingsChange({ ...this.settings });
  }

  private syncControls(): void {
    for (const item of this.optionButtons) {
      const currentVal = String(this.settings[item.key]);
      applyOptionButtonStyle(item.button, currentVal === item.value);
    }

    const scaleVal = Number.isFinite(this.settings.pet_scale)
      ? this.settings.pet_scale
      : 1.0;
    this.scaleInput.value = String(clampSliderScale(scaleVal));
    this.scaleValueEl.textContent = `${scaleVal.toFixed(2)}x`;

  }

  open(): void {
    if (this.disposed || this.opened) {
      return;
    }
    this.opened = true;
    this.root.style.display = 'flex';
    this.root.querySelector<HTMLButtonElement>('[data-action="close"]')?.focus({ preventScroll: true });
    this.onOpenChange?.(true);
    this.onHitboxChange?.();
  }

  close(): void {
    if (this.disposed || !this.opened) {
      return;
    }
    this.opened = false;
    this.root.style.display = 'none';
    this.onOpenChange?.(false);
    this.onHitboxChange?.();
  }

  toggle(): void {
    if (this.opened) {
      this.close();
    } else {
      this.open();
    }
  }

  isOpen(): boolean {
    return this.opened;
  }

  getSettings(): AppSettings {
    return { ...this.settings };
  }

  updateSettings(next: AppSettings): void {
    if (this.disposed) {
      return;
    }
    this.settings = { ...next };
    this.syncControls();
  }

  getHitboxRect(): HitboxRect | null {
    if (this.disposed || !this.opened) {
      return null;
    }
    const rect = this.root.getBoundingClientRect();
    if (
      !Number.isFinite(rect.left) ||
      !Number.isFinite(rect.top) ||
      !Number.isFinite(rect.width) ||
      !Number.isFinite(rect.height) ||
      rect.width <= 0 ||
      rect.height <= 0
    ) {
      return null;
    }
    return {
      id: 'settings-modal',
      x: rect.left,
      y: rect.top,
      w: rect.width,
      h: rect.height,
    };
  }

  dispose(): void {
    if (this.disposed) {
      return;
    }
    this.disposed = true;
    this.opened = false;
    this.ac.abort();
    this.resizeObserver?.disconnect();
    this.resizeObserver = null;
    this.root.remove();
  }
}
