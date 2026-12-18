import { readLocal, writeLocal } from './localPreferences';

export const GESTURE_HINT_SEEN_KEY = 'xiaohei.pet.gesture-hint-seen';
export const PET_GESTURE_HINT_TEXT = '双击聊天 · 右键菜单 · 拖动或甩出去';
export const PET_GESTURE_HINT_MORE = '在头上来回晃鼠标是摸头 · Alt+滚轮调音量';
/** 提示分两页轮流显示，每页 displayMs；两页都看完才算看过。 */
export const PET_GESTURE_HINT_PAGES = [PET_GESTURE_HINT_TEXT, PET_GESTURE_HINT_MORE] as const;
const DEFAULT_DISPLAY_MS = 5500;

export interface PetGestureHintOptions {
  delayMs?: number;
  displayMs?: number;
  storageKey?: string;
  canShow: () => boolean;
  onHintChange: (text: string | undefined) => void;
}

/**
 * 桌宠首次悬停手势提示控制器：
 * 在用户尚未熟悉基础手势前，悬停角色超过 delayMs（默认 700ms）后温和展示提示。
 * 只有“两页提示完整展示完毕”，或提示正在显示时用户点击、双击、右键、拖拽，才永久记录已看；
 * 提示还没出来时就直接拖动或点击，不记已看（否则新用户第一下是拖动，就永远看不到提示了）；
 * 鼠标中途移开导致提示被提前收起时不记已看，下次悬停会再次提示，避免新用户错过后再也看不到。
 */
export class PetGestureHintController {
  private readonly delayMs: number;
  private readonly displayMs: number;
  private readonly storageKey: string;
  private readonly canShow: () => boolean;
  private readonly onHintChange: (text: string | undefined) => void;

  private seen: boolean;
  private disposed = false;
  private showing = false;
  private delayTimer: number | null = null;
  private hideTimer: number | null = null;

  constructor(options: PetGestureHintOptions) {
    this.delayMs = options.delayMs ?? 700;
    this.displayMs = options.displayMs ?? DEFAULT_DISPLAY_MS;
    this.storageKey = options.storageKey ?? GESTURE_HINT_SEEN_KEY;
    this.canShow = options.canShow;
    this.onHintChange = options.onHintChange;
    this.seen = readLocal(this.storageKey) === '1';
  }

  onPointerOverPet(overPet: boolean): void {
    if (this.disposed) return;
    if (!overPet) {
      this.clearDelayTimer();
      if (this.showing) {
        // 鼠标提前移开：收起提示但不记已看
        this.dismiss(false);
      }
      return;
    }
    if (this.seen || this.showing || this.delayTimer !== null || !this.canShow()) {
      return;
    }
    this.delayTimer = window.setTimeout(() => {
      this.delayTimer = null;
      if (this.disposed || this.seen || !this.canShow()) {
        return;
      }
      this.showing = true;
      this.showPage(0);
    }, this.delayMs);
  }

  onPointerLeaveElement(): void {
    this.clearDelayTimer();
    if (this.showing) {
      this.dismiss(false);
    }
  }

  markInteracted(): void {
    if (this.disposed) return;
    this.clearDelayTimer();
    // 只有提示正在显示时的操作才说明用户看到了
    if (this.showing) this.dismiss(true);
  }

  private showPage(index: number): void {
    this.onHintChange(PET_GESTURE_HINT_PAGES[index]);
    this.hideTimer = window.setTimeout(() => {
      this.hideTimer = null;
      if (index + 1 < PET_GESTURE_HINT_PAGES.length) {
        this.showPage(index + 1);
      } else {
        // 两页都完整展示完才算“已看”
        this.dismiss(true);
      }
    }, this.displayMs);
  }

  onHostHidden(): void {
    this.clearDelayTimer();
    if (this.showing) {
      this.dismiss(false);
    }
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.clearDelayTimer();
    this.clearHideTimer();
    if (this.showing) {
      this.showing = false;
      this.onHintChange(undefined);
    }
  }

  private markSeen(): void {
    if (this.seen) return;
    this.seen = true;
    writeLocal(this.storageKey, '1');
  }

  private dismiss(persistSeen: boolean): void {
    this.clearHideTimer();
    if (persistSeen) {
      this.markSeen();
    }
    if (this.showing) {
      this.showing = false;
      this.onHintChange(undefined);
    }
  }

  private clearDelayTimer(): void {
    if (this.delayTimer !== null) {
      window.clearTimeout(this.delayTimer);
      this.delayTimer = null;
    }
  }

  private clearHideTimer(): void {
    if (this.hideTimer !== null) {
      window.clearTimeout(this.hideTimer);
      this.hideTimer = null;
    }
  }
}
