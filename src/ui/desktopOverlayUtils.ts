import type {
  AppSettings,
  FullscreenMode,
  HitboxRect,
  HumanoidVariant,
} from '../types/protocol';

export interface EffectiveHiddenState {
  documentHidden: boolean;
  bossHidden: boolean;
  fullscreenActive: boolean;
  fullscreenMode: FullscreenMode;
}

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
 * 合并 3D 桌宠碰撞盒与可选浮层碰撞盒；主动拖拽时扩展为全视口捕获区，
 * 避免鼠标快速移动期间误触发 Win32 穿透。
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
 * 在亚像素容差内比对两次碰撞盒集合，避免高频无效 IPC 同步。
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
 * 综合文档可见性、老板键与全屏策略计算桌宠实际隐藏状态。
 */
export function computeEffectiveHidden(state: EffectiveHiddenState): boolean {
  return (
    state.documentHidden ||
    state.bossHidden ||
    (state.fullscreenActive && state.fullscreenMode === 'hide')
  );
}

/**
 * 结合全屏“缩到角落”策略计算有效的舞台缩放比例。
 */
/** 角色大小范围。小黑窗口是 360×440，145% 已经顶满，再大会被窗口裁掉。 */
export interface WheelLike {
  deltaX: number;
  deltaY: number;
  shiftKey: boolean;
  altKey: boolean;
  ctrlKey: boolean;
}

/**
 * Alt+滚轮 / Shift+滚轮 悬停在小黑身上时调系统音量，返回要调几格（+1 调大，-1 调小，0 表示不调、照常把滚轮转给后面的窗口）。
 * 有的系统按住 Shift 时会把竖向滚动换成横向，所以 deltaY 为 0 时看 deltaX。Ctrl 组合留给后面的窗口缩放用。
 */
export function wheelVolumeSteps(evt: WheelLike, overPet: boolean): number {
  if (!overPet || evt.ctrlKey) return 0;
  if (!evt.shiftKey && !evt.altKey) return 0;
  const delta = evt.deltaY !== 0 ? evt.deltaY : evt.deltaX;
  if (delta === 0) return 0;
  return delta < 0 ? 1 : -1;
}

/** 小胶囊里显示的音量文字，例如“音量 46%”。 */
export function formatVolumeLabel(level: number): string {
  const pct = Number.isFinite(level) ? Math.round(Math.min(100, Math.max(0, level))) : 0;
  return `音量 ${pct}%`;
}

export const MIN_PET_SCALE = 0.5;
export const MAX_PET_SCALE = 1.45;

export function computeEffectivePetScale(
  baseScale: number,
  fullscreenActive: boolean,
  fullscreenMode: FullscreenMode
): number {
  const safeBase = Number.isFinite(baseScale)
    ? Math.min(Math.max(baseScale, MIN_PET_SCALE), MAX_PET_SCALE)
    : 1.0;
  if (fullscreenActive && fullscreenMode === 'corner_mini') {
    return Math.max(0.35, Number((safeBase * 0.55).toFixed(4)));
  }
  return safeBase;
}

/**
 * 独立维护桌面可见性标记，避免页面可见性、老板键与设置恢复之间相互覆盖。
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

/**
 * 串行持久化设置变更，单个字段写入失败时仅回滚该字段的最新值。
 */
export class SettingsSyncCoordinator {
  private current: AppSettings;
  private persisted: AppSettings;
  private revisions: Record<keyof AppSettings, number> = {
    humanoid_variant: 0,
    fullscreen_mode: 0,
    pet_scale: 0,
    roam_range: 0,
    roam_frequency: 0,
    window_interaction: 0,
  };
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
        const saved =
          key === 'humanoid_variant'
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
    for (const key of ['humanoid_variant', 'pet_scale', 'fullscreen_mode'] as const) {
      ++this.revisions[key];
    }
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

/**
 * 盯住 devicePixelRatio 的变化（例如把窗口拖到缩放比例不同的显示器）。
 * matchMedia 只能监听“当前这个 DPR 不再成立”，所以每次变化后要按新值重新挂一次。
 */
export function watchDevicePixelRatio(
  onChange: (dpr: number) => void,
  signal?: AbortSignal,
  win: Pick<Window, 'devicePixelRatio' | 'matchMedia'> = window,
): void {
  if (typeof win.matchMedia !== 'function') return;
  let current: MediaQueryList | null = null;
  const handler = () => {
    if (signal?.aborted) return;
    arm();
    onChange(win.devicePixelRatio || 1);
  };
  const arm = () => {
    current?.removeEventListener('change', handler);
    if (signal?.aborted) return;
    current = win.matchMedia(`(resolution: ${win.devicePixelRatio || 1}dppx)`);
    current.addEventListener('change', handler);
  };
  signal?.addEventListener('abort', () => current?.removeEventListener('change', handler), { once: true });
  arm();
}
