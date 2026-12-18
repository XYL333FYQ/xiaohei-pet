import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  GESTURE_HINT_SEEN_KEY,
  PET_GESTURE_HINT_MORE,
  PET_GESTURE_HINT_TEXT,
  PetGestureHintController,
} from '../src/ui/petGestureHint';

function createStorageMock(): Storage {
  const map = new Map<string, string>();
  return {
    get length() {
      return map.size;
    },
    clear() {
      map.clear();
    },
    getItem(key: string) {
      return map.get(key) ?? null;
    },
    key(index: number) {
      return [...map.keys()][index] ?? null;
    },
    removeItem(key: string) {
      map.delete(key);
    },
    setItem(key: string, value: string) {
      map.set(key, value);
    },
  };
}

describe('PetGestureHintController', () => {
  let storage: Storage;

  beforeEach(() => {
    vi.useFakeTimers();
    storage = createStorageMock();
    vi.stubGlobal('localStorage', storage);
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('shows the gesture hint after 700ms hover, auto-hides after 5.5s and only then marks it seen', () => {
    const changes: Array<string | undefined> = [];
    const controller = new PetGestureHintController({
      canShow: () => true,
      onHintChange: (text) => changes.push(text),
    });

    controller.onPointerOverPet(true);
    vi.advanceTimersByTime(699);
    expect(changes).toEqual([]);

    vi.advanceTimersByTime(1);
    expect(changes).toEqual([PET_GESTURE_HINT_TEXT]);
    expect(storage.getItem(GESTURE_HINT_SEEN_KEY)).toBeNull();

    vi.advanceTimersByTime(5499);
    expect(changes).toEqual([PET_GESTURE_HINT_TEXT]);

    // 第二页只讲摸头（调音量太偏门，不放进第一次看到的提示）
    vi.advanceTimersByTime(1);
    expect(changes).toEqual([PET_GESTURE_HINT_TEXT, PET_GESTURE_HINT_MORE]);
    expect(PET_GESTURE_HINT_MORE).toContain('摸头');
    expect(PET_GESTURE_HINT_MORE).not.toContain('音量');
    expect(storage.getItem(GESTURE_HINT_SEEN_KEY)).toBeNull();

    vi.advanceTimersByTime(5500);
    expect(changes).toEqual([PET_GESTURE_HINT_TEXT, PET_GESTURE_HINT_MORE, undefined]);
    expect(storage.getItem(GESTURE_HINT_SEEN_KEY)).toBe('1');

    // 已经看过的用户再次悬停不再打扰
    controller.onPointerOverPet(false);
    controller.onPointerOverPet(true);
    vi.advanceTimersByTime(5000);
    expect(changes).toEqual([PET_GESTURE_HINT_TEXT, PET_GESTURE_HINT_MORE, undefined]);

    controller.dispose();
  });

  it('does not mark the hint seen when the pointer leaves early, so it shows again later', () => {
    const changes: Array<string | undefined> = [];
    const controller = new PetGestureHintController({
      canShow: () => true,
      onHintChange: (text) => changes.push(text),
    });

    controller.onPointerOverPet(true);
    vi.advanceTimersByTime(700);
    expect(changes).toEqual([PET_GESTURE_HINT_TEXT]);

    controller.onPointerOverPet(false);
    expect(changes).toEqual([PET_GESTURE_HINT_TEXT, undefined]);
    expect(storage.getItem(GESTURE_HINT_SEEN_KEY)).toBeNull();

    controller.onPointerOverPet(true);
    vi.advanceTimersByTime(700);
    expect(changes).toEqual([PET_GESTURE_HINT_TEXT, undefined, PET_GESTURE_HINT_TEXT]);

    controller.dispose();
  });

  it('cancels pending hover when leaving quickly before 700ms and remains available later', () => {
    const changes: Array<string | undefined> = [];
    const controller = new PetGestureHintController({
      canShow: () => true,
      onHintChange: (text) => changes.push(text),
    });

    controller.onPointerOverPet(true);
    vi.advanceTimersByTime(350);
    controller.onPointerOverPet(false);
    vi.advanceTimersByTime(1000);
    expect(changes).toEqual([]);
    expect(storage.getItem(GESTURE_HINT_SEEN_KEY)).toBeNull();

    controller.onPointerOverPet(true);
    vi.advanceTimersByTime(700);
    expect(changes).toEqual([PET_GESTURE_HINT_TEXT]);

    controller.dispose();
  });

  it('a first drag before the hint appears does not hide the hint for good', () => {
    const changes: Array<string | undefined> = [];
    const controller = new PetGestureHintController({
      canShow: () => true,
      onHintChange: (text) => changes.push(text),
    });

    controller.onPointerOverPet(true);
    vi.advanceTimersByTime(400);
    controller.markInteracted();
    vi.advanceTimersByTime(2000);
    expect(changes).toEqual([]);
    expect(storage.getItem(GESTURE_HINT_SEEN_KEY)).toBeNull();

    // 下次悬停照样会提示
    controller.onPointerOverPet(false);
    controller.onPointerOverPet(true);
    vi.advanceTimersByTime(700);
    expect(changes).toEqual([PET_GESTURE_HINT_TEXT]);
    controller.dispose();
  });

  it('dismisses and marks seen when user interacts while the hint is showing', () => {
    const changes: Array<string | undefined> = [];
    const controller = new PetGestureHintController({
      canShow: () => true,
      onHintChange: (text) => changes.push(text),
    });

    controller.onPointerOverPet(true);
    vi.advanceTimersByTime(700);
    controller.markInteracted();
    vi.advanceTimersByTime(2000);
    expect(changes).toEqual([PET_GESTURE_HINT_TEXT, undefined]);
    expect(storage.getItem(GESTURE_HINT_SEEN_KEY)).toBe('1');
    changes.length = 0;

    // 即使重新构造，从 localStorage 读取后也不再展示
    const next = new PetGestureHintController({
      canShow: () => true,
      onHintChange: (text) => changes.push(text),
    });
    next.onPointerOverPet(true);
    vi.advanceTimersByTime(2000);
    expect(changes).toEqual([]);

    controller.dispose();
    next.dispose();
  });

  it('suppresses hint while canShow returns false and clears active timers on dispose', () => {
    let allowed = false;
    const changes: Array<string | undefined> = [];
    const controller = new PetGestureHintController({
      canShow: () => allowed,
      onHintChange: (text) => changes.push(text),
    });

    controller.onPointerOverPet(true);
    vi.advanceTimersByTime(1000);
    expect(changes).toEqual([]);

    allowed = true;
    controller.onPointerOverPet(true);
    vi.advanceTimersByTime(700);
    expect(changes).toEqual([PET_GESTURE_HINT_TEXT]);

    controller.dispose();
    expect(changes).toEqual([PET_GESTURE_HINT_TEXT, undefined]);
    vi.advanceTimersByTime(5000);
    expect(changes).toEqual([PET_GESTURE_HINT_TEXT, undefined]);
  });
});
