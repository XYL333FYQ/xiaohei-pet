import type {
  AppSettings,
  FormMode,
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
  initialRedDotActive?: boolean;
  onSettingsChange: (next: AppSettings) => void;
  onToggleRedDot?: (nextActive: boolean) => void;
  onOpenChange?: (isOpen: boolean) => void;
  onHitboxChange?: () => void;
}

interface OptionDescriptor<T extends string | number> {
  value: T;
  label: string;
}

const FORM_MODE_OPTIONS: readonly OptionDescriptor<AppSettings['form_mode']>[] = [
  { value: 'auto', label: '智能联动' },
  { value: 'cat_only', label: '仅猫形态' },
  { value: 'humanoid_only', label: '仅长大小黑' },
];

const VARIANT_OPTIONS: readonly OptionDescriptor<AppSettings['humanoid_variant']>[] = [
  { value: 'black', label: '黑发小黑' },
  { value: 'white', label: '白发小黑' },
];

const RETURN_DELAY_OPTIONS: readonly OptionDescriptor<number>[] = [
  { value: 15, label: '15s' },
  { value: 45, label: '45s' },
  { value: 120, label: '120s' },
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
  formOrDelayChanged: boolean;
  fullscreenChanged: boolean;
  scaleChanged: boolean;
  isRollback: boolean;
}

export interface SettingsSyncCoordinatorOptions {
  initialSettings: AppSettings;
  setForm: (mode: FormMode, variant: HumanoidVariant) => Promise<AppSettings>;
  saveSettings: (patch: Partial<AppSettings>) => Promise<AppSettings>;
  getSettings: () => Promise<AppSettings>;
  onApplyRuntime: (settings: AppSettings, meta: SettingsSyncMeta) => void;
  debounceMs?: number;
}

/**
 * Coordinates optimistic settings updates with debounced scale writes and full state rollback
 * across modal UI, FormCoordinator, visibility, and scale if backend persistence rejects.
 */
export class SettingsSyncCoordinator {
  private readonly setFormFn: SettingsSyncCoordinatorOptions['setForm'];
  private readonly saveSettingsFn: SettingsSyncCoordinatorOptions['saveSettings'];
  private readonly getSettingsFn: SettingsSyncCoordinatorOptions['getSettings'];
  private readonly onApplyRuntime: SettingsSyncCoordinatorOptions['onApplyRuntime'];
  private readonly debounceMs: number;

  private currentSettings: AppSettings;
  private lastPersisted: AppSettings;
  private formSeq = 0;
  private settingsSeq = 0;
  private debounceTimer: ReturnType<typeof setTimeout> | null = null;
  private pendingScalePatch: { patch: Partial<AppSettings>; seq: number } | null = null;
  private pendingScaleDirty = false;
  private disposed = false;

  constructor(options: SettingsSyncCoordinatorOptions) {
    this.currentSettings = { ...options.initialSettings };
    this.lastPersisted = { ...options.initialSettings };
    this.setFormFn = options.setForm;
    this.saveSettingsFn = options.saveSettings;
    this.getSettingsFn = options.getSettings;
    this.onApplyRuntime = options.onApplyRuntime;
    this.debounceMs = options.debounceMs ?? 120;
  }

  getCurrentSettings(): AppSettings {
    return { ...this.currentSettings };
  }

  private clearPendingTimer(): void {
    if (this.debounceTimer !== null) {
      clearTimeout(this.debounceTimer);
      this.debounceTimer = null;
    }
  }

  private async rollback(
    scopes: { formSeq?: number; settingsSeq?: number },
    err: unknown
  ): Promise<void> {
    console.error('Failed to persist settings, rolling back:', err);
    if (this.disposed) {
      return;
    }
    const formStillCurrent =
      scopes.formSeq !== undefined && scopes.formSeq === this.formSeq;
    const settingsStillCurrent =
      scopes.settingsSeq !== undefined && scopes.settingsSeq === this.settingsSeq;
    if (!formStillCurrent && !settingsStillCurrent) {
      return;
    }

    const restored = await this.getSettingsFn().catch(() => ({ ...this.lastPersisted }));
    if (this.disposed) {
      return;
    }

    const canRollbackForm =
      scopes.formSeq !== undefined && scopes.formSeq === this.formSeq;
    const canRollbackSettings =
      scopes.settingsSeq !== undefined && scopes.settingsSeq === this.settingsSeq;
    if (!canRollbackForm && !canRollbackSettings) {
      return;
    }

    const prev = this.currentSettings;
    const nextCurrent: AppSettings = { ...this.currentSettings };
    const nextPersisted: AppSettings = { ...this.lastPersisted };

    if (canRollbackForm) {
      nextCurrent.form_mode = restored.form_mode;
      nextCurrent.humanoid_variant = restored.humanoid_variant;
      nextPersisted.form_mode = restored.form_mode;
      nextPersisted.humanoid_variant = restored.humanoid_variant;
    }

    if (canRollbackSettings) {
      nextCurrent.auto_return_delay_sec = restored.auto_return_delay_sec;
      nextCurrent.fullscreen_mode = restored.fullscreen_mode;
      nextCurrent.pet_scale = restored.pet_scale;
      nextPersisted.auto_return_delay_sec = restored.auto_return_delay_sec;
      nextPersisted.fullscreen_mode = restored.fullscreen_mode;
      nextPersisted.pet_scale = restored.pet_scale;
      this.pendingScaleDirty = false;
    }

    this.currentSettings = nextCurrent;
    this.lastPersisted = nextPersisted;

    this.onApplyRuntime(
      { ...this.currentSettings },
      {
        formOrDelayChanged:
          prev.form_mode !== this.currentSettings.form_mode ||
          prev.humanoid_variant !== this.currentSettings.humanoid_variant ||
          prev.auto_return_delay_sec !== this.currentSettings.auto_return_delay_sec,
        fullscreenChanged: prev.fullscreen_mode !== this.currentSettings.fullscreen_mode,
        scaleChanged: Math.abs(prev.pet_scale - this.currentSettings.pet_scale) > 1e-4,
        isRollback: true,
      }
    );
  }

  private async persistImmediate(
    next: AppSettings,
    seqs: { formSeq?: number; settingsSeq?: number },
    flags: {
      formChanged: boolean;
      needsSettingsSave: boolean;
    }
  ): Promise<void> {
    try {
      if (flags.formChanged) {
        const formSnapshot = await this.setFormFn(
          next.form_mode,
          next.humanoid_variant
        );
        if (
          formSnapshot &&
          !this.disposed &&
          seqs.formSeq !== undefined &&
          seqs.formSeq === this.formSeq
        ) {
          this.lastPersisted = {
            ...this.lastPersisted,
            form_mode: formSnapshot.form_mode,
            humanoid_variant: formSnapshot.humanoid_variant,
          };
        }
      }
      if (flags.needsSettingsSave) {
        const savedSnapshot = await this.saveSettingsFn({
          auto_return_delay_sec: next.auto_return_delay_sec,
          fullscreen_mode: next.fullscreen_mode,
          pet_scale: next.pet_scale,
        });
        if (
          savedSnapshot &&
          !this.disposed &&
          seqs.settingsSeq !== undefined &&
          seqs.settingsSeq === this.settingsSeq
        ) {
          this.lastPersisted = {
            ...this.lastPersisted,
            auto_return_delay_sec: savedSnapshot.auto_return_delay_sec,
            fullscreen_mode: savedSnapshot.fullscreen_mode,
            pet_scale: savedSnapshot.pet_scale,
          };
          this.pendingScaleDirty = false;
        }
      }
    } catch (err) {
      await this.rollback(seqs, err);
    }
  }

  applyChange(next: AppSettings): void {
    if (this.disposed) {
      return;
    }

    const prev = this.currentSettings;
    const formChanged =
      prev.form_mode !== next.form_mode ||
      prev.humanoid_variant !== next.humanoid_variant;
    const delayChanged = prev.auto_return_delay_sec !== next.auto_return_delay_sec;
    const fullscreenChanged = prev.fullscreen_mode !== next.fullscreen_mode;
    const scaleChanged = Math.abs(prev.pet_scale - next.pet_scale) > 1e-4;

    if (!formChanged && !delayChanged && !fullscreenChanged && !scaleChanged) {
      return;
    }

    this.currentSettings = { ...next };

    this.onApplyRuntime(
      { ...this.currentSettings },
      {
        formOrDelayChanged: formChanged || delayChanged,
        fullscreenChanged,
        scaleChanged,
        isRollback: false,
      }
    );

    if (formChanged || delayChanged || fullscreenChanged) {
      const hasUnpersistedScale =
        this.pendingScaleDirty ||
        this.pendingScalePatch !== null ||
        Math.abs(next.pet_scale - this.lastPersisted.pet_scale) > 1e-4;
      const needsSettingsSave =
        delayChanged || fullscreenChanged || hasUnpersistedScale;

      this.clearPendingTimer();
      this.pendingScalePatch = null;

      const seqs: { formSeq?: number; settingsSeq?: number } = {};
      if (formChanged) {
        seqs.formSeq = ++this.formSeq;
      }
      if (needsSettingsSave) {
        seqs.settingsSeq = ++this.settingsSeq;
      }

      void this.persistImmediate({ ...this.currentSettings }, seqs, {
        formChanged,
        needsSettingsSave,
      });
      return;
    }

    const seq = ++this.settingsSeq;
    this.pendingScaleDirty = true;
    this.pendingScalePatch = {
      patch: { pet_scale: next.pet_scale },
      seq,
    };
    this.clearPendingTimer();
    this.debounceTimer = setTimeout(() => {
      this.flushPendingSave();
    }, this.debounceMs);
  }

  flushPendingSave(): void {
    this.clearPendingTimer();
    if (this.disposed || !this.pendingScalePatch) {
      return;
    }
    const { patch, seq } = this.pendingScalePatch;
    this.pendingScalePatch = null;
    void this.saveSettingsFn(patch)
      .then((saved) => {
        if (!this.disposed && seq === this.settingsSeq) {
          this.lastPersisted = {
            ...this.lastPersisted,
            auto_return_delay_sec: saved.auto_return_delay_sec,
            fullscreen_mode: saved.fullscreen_mode,
            pet_scale: saved.pet_scale,
          };
          this.pendingScaleDirty = false;
        }
      })
      .catch((err) => {
        void this.rollback({ settingsSeq: seq }, err);
      });
  }

  applyExternalFormChange(
    formMode: FormMode,
    humanoidVariant: HumanoidVariant
  ): boolean {
    if (this.disposed) {
      return false;
    }
    this.lastPersisted = {
      ...this.lastPersisted,
      form_mode: formMode,
      humanoid_variant: humanoidVariant,
    };
    const changed =
      this.currentSettings.form_mode !== formMode ||
      this.currentSettings.humanoid_variant !== humanoidVariant;
    if (changed) {
      this.formSeq += 1;
      this.currentSettings = {
        ...this.currentSettings,
        form_mode: formMode,
        humanoid_variant: humanoidVariant,
      };
    }
    return changed;
  }

  dispose(): void {
    if (this.disposed) {
      return;
    }
    this.disposed = true;
    this.clearPendingTimer();
    this.pendingScalePatch = null;
    this.pendingScaleDirty = false;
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
  private readonly onToggleRedDot?: (nextActive: boolean) => void;
  private readonly onOpenChange?: (isOpen: boolean) => void;
  private readonly onHitboxChange?: () => void;

  private readonly optionButtons: Array<{
    key: keyof AppSettings;
    value: string;
    button: HTMLButtonElement;
  }> = [];
  private readonly scaleInput: HTMLInputElement;
  private readonly scaleValueEl: HTMLSpanElement;
  private readonly redDotBtn: HTMLButtonElement;

  private resizeObserver: ResizeObserver | null = null;
  private settings: AppSettings;
  private redDotActive: boolean;
  private opened = false;
  private disposed = false;

  constructor(options: SettingsModalOptions) {
    this.settings = { ...options.initialSettings };
    this.redDotActive = Boolean(options.initialRedDotActive);
    this.onSettingsChange = options.onSettingsChange;
    this.onToggleRedDot = options.onToggleRedDot;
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
      'right: 24px',
      'bottom: 72px',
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
    bossBadge.textContent = 'Alt+H';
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

    // Segmented sections
    this.root.appendChild(
      this.createOptionSection('形态模式', 'form_mode', FORM_MODE_OPTIONS, (val) => {
        this.commitSettingChange({ form_mode: val });
      })
    );

    this.root.appendChild(
      this.createOptionSection(
        '长大小黑发色',
        'humanoid_variant',
        VARIANT_OPTIONS,
        (val) => {
          this.commitSettingChange({ humanoid_variant: val });
        }
      )
    );

    this.root.appendChild(
      this.createOptionSection(
        '自动回变猫冷却',
        'auto_return_delay_sec',
        RETURN_DELAY_OPTIONS,
        (val) => {
          this.commitSettingChange({ auto_return_delay_sec: val });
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

    this.redDotBtn = document.createElement('button');
    this.redDotBtn.type = 'button';
    this.redDotBtn.setAttribute('data-action', 'toggle-red-dot');
    this.redDotBtn.style.cssText = [
      'width: 100%',
      'padding: 7px 10px',
      'border-radius: 9px',
      'border: 1px solid rgba(255,255,255,0.14)',
      'cursor: pointer',
      'font: inherit',
      'transition: background 120ms ease, border-color 120ms ease',
    ].join(';');
    this.redDotBtn.addEventListener(
      'click',
      () => {
        if (this.disposed) {
          return;
        }
        this.onToggleRedDot?.(!this.redDotActive);
      },
      { signal: this.ac.signal }
    );

    const hintEl = document.createElement('div');
    hintEl.textContent =
      '快捷键：Alt+H 老板键隐身/恢复 · 右键小黑打开设置 · 滚轮调音量';
    hintEl.style.cssText = 'font-size:11px;line-height:1.45;color:#8e9ab0;';

    quickSection.append(this.redDotBtn, hintEl);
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

    this.redDotBtn.setAttribute('aria-pressed', this.redDotActive ? 'true' : 'false');
    this.redDotBtn.textContent = this.redDotActive ? '红点逗猫: 开' : '红点逗猫: 关';
    this.redDotBtn.style.background = this.redDotActive ? '#a83636' : '#232834';
    this.redDotBtn.style.borderColor = this.redDotActive
      ? '#ff8585'
      : 'rgba(255, 255, 255, 0.14)';
    this.redDotBtn.style.color = this.redDotActive ? '#ffffff' : '#d5dce8';
  }

  open(): void {
    if (this.disposed || this.opened) {
      return;
    }
    this.opened = true;
    this.root.style.display = 'flex';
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

  setRedDotActive(active: boolean): void {
    if (this.disposed) {
      return;
    }
    this.redDotActive = Boolean(active);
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
