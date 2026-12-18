import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  getSettings,
  onBossToggle,
  onVariantChanged,
  saveSettings,
  setVariant,
} from '../src/bridge/tauriBridge';
import {
  DesktopVisibilityController,
  SettingsSyncCoordinator,
  areHitboxesEqual,
  buildHitboxes,
  computeEffectiveHidden,
  computeEffectivePetScale,
  MAX_PET_SCALE,
  formatVolumeLabel,
  wheelVolumeSteps,
  watchDevicePixelRatio,
} from '../src/ui/desktopOverlayUtils';
import type { AppSettings, HitboxRect } from '../src/types/protocol';

const BASE_SETTINGS: AppSettings = {
  humanoid_variant: 'black',
  fullscreen_mode: 'hide',
  pet_scale: 1.0,
};

function createFakeTauriRuntime(initialPersisted: AppSettings) {
  let persisted = { ...initialPersisted };
  let nextCallbackId = 1;
  let nextListenerId = 1;
  const callbacks = new Map<number, (payload: unknown) => void>();
  const listenersByEvent = new Map<string, Map<number, number>>();

  const invoke = vi.fn(async (cmd: string, args?: Record<string, unknown>) => {
    if (cmd === 'cmd_get_settings') {
      return { ...persisted };
    }
    if (cmd === 'cmd_save_settings') {
      persisted = { ...persisted, ...(args?.settings as Partial<AppSettings>) };
      return { ...persisted };
    }
    if (cmd === 'cmd_set_variant') {
      persisted = {
        ...persisted,
        humanoid_variant: args?.humanoid_variant as AppSettings['humanoid_variant'],
      };
      return { ...persisted };
    }
    if (cmd === 'plugin:event|listen') {
      const eventName = args?.event as string;
      const callbackId = args?.handler as number;
      const eventId = nextListenerId++;
      if (!listenersByEvent.has(eventName)) {
        listenersByEvent.set(eventName, new Map());
      }
      listenersByEvent.get(eventName)!.set(eventId, callbackId);
      return eventId;
    }
    if (cmd === 'plugin:event|unlisten') {
      const eventName = args?.event as string;
      const eventId = args?.eventId as number;
      listenersByEvent.get(eventName)?.delete(eventId);
      return undefined;
    }
    return undefined;
  });

  const transformCallback = (callback: (payload: unknown) => void) => {
    const id = nextCallbackId++;
    callbacks.set(id, callback);
    return id;
  };

  const unregisterListener = (eventName: string, eventId: number) => {
    const cbId = listenersByEvent.get(eventName)?.get(eventId);
    if (cbId !== undefined) {
      callbacks.delete(cbId);
      listenersByEvent.get(eventName)?.delete(eventId);
    }
  };

  const emit = (eventName: string, payload: unknown) => {
    const eventListeners = listenersByEvent.get(eventName);
    if (!eventListeners) {
      return;
    }
    for (const [id, cbId] of eventListeners.entries()) {
      const cb = callbacks.get(cbId);
      cb?.({ event: eventName, id, payload });
    }
  };

  return {
    invoke,
    transformCallback,
    unregisterListener,
    emit,
    getPersisted: () => ({ ...persisted }),
  };
}

afterEach(() => {
  document.body.innerHTML = '';
  vi.restoreAllMocks();
});

describe('buildHitboxes, computeEffectiveHidden, and computeEffectivePetScale', () => {
  it('combines pet and modal hitboxes cleanly and omits null or zero-sized rects', () => {
    const pet: HitboxRect = { id: 'pet', x: 500, y: 400, w: 120, h: 160 };
    const modal: HitboxRect = { id: 'settings-modal', x: 900, y: 200, w: 320, h: 400 };
    const empty: HitboxRect = { id: 'empty', x: 10, y: 10, w: 0, h: 100 };

    expect(buildHitboxes(pet, null)).toEqual([pet]);
    expect(buildHitboxes(pet, modal)).toEqual([pet, modal]);
    expect(buildHitboxes(empty, modal)).toEqual([modal]);
    expect(buildHitboxes(null, empty)).toEqual([]);
    expect(buildHitboxes(pet, modal, { w: 1280, h: 720 })).toEqual([
      { id: 'drag_capture', x: 0, y: 0, w: 1280, h: 720 },
    ]);
    expect(buildHitboxes(pet, modal, { w: 0, h: 720 })).toEqual([pet, modal]);

    expect(areHitboxesEqual(null, [])).toBe(false);
    expect(areHitboxesEqual([], [])).toBe(true);
    expect(areHitboxesEqual([pet], [{ ...pet, x: 500.3 }])).toBe(true);
    expect(areHitboxesEqual([pet], [{ ...pet, x: 501.2 }])).toBe(false);
    expect(areHitboxesEqual([pet], [pet, modal])).toBe(false);
  });

  it('separates documentHidden, bossHidden, and fullscreenMode hide/corner_mini/keep cleanly', () => {
    expect(
      computeEffectiveHidden({
        documentHidden: false,
        bossHidden: false,
        fullscreenActive: false,
        fullscreenMode: 'hide',
      })
    ).toBe(false);

    expect(
      computeEffectiveHidden({
        documentHidden: false,
        bossHidden: false,
        fullscreenActive: true,
        fullscreenMode: 'hide',
      })
    ).toBe(true);

    expect(
      computeEffectiveHidden({
        documentHidden: false,
        bossHidden: false,
        fullscreenActive: true,
        fullscreenMode: 'corner_mini',
      })
    ).toBe(false);

    expect(
      computeEffectiveHidden({
        documentHidden: false,
        bossHidden: false,
        fullscreenActive: true,
        fullscreenMode: 'keep',
      })
    ).toBe(false);

    // documentHidden=false must never unhide bossHidden or fullscreen hide
    expect(
      computeEffectiveHidden({
        documentHidden: false,
        bossHidden: true,
        fullscreenActive: false,
        fullscreenMode: 'keep',
      })
    ).toBe(true);

    // corner_mini scales down pet while keep preserves full pet_scale
    expect(computeEffectivePetScale(1.0, true, 'corner_mini')).toBeLessThan(1.0);
    expect(computeEffectivePetScale(1.0, true, 'corner_mini')).toBeGreaterThanOrEqual(0.35);
    expect(computeEffectivePetScale(1.2, true, 'keep')).toBeCloseTo(1.2, 5);
    expect(computeEffectivePetScale(1.2, false, 'corner_mini')).toBeCloseTo(1.2, 5);
    // 145% 以上窗口装不下：旧设置里存的 250% 按 145% 显示，滑块上限也是 145%
    expect(computeEffectivePetScale(2.5, false, 'keep')).toBeCloseTo(MAX_PET_SCALE, 5);
    expect(MAX_PET_SCALE).toBe(1.45);
  });
});

describe('tauriBridge', () => {
  it('uses field patches and receives tray and visibility events', async () => {
    const tauri = createFakeTauriRuntime({ ...BASE_SETTINGS, humanoid_variant: 'white' });
    vi.stubGlobal('__TAURI_INTERNALS__', tauri);
    vi.stubGlobal('__TAURI_EVENT_PLUGIN_INTERNALS__', { unregisterListener: tauri.unregisterListener });
    const variant = vi.fn();
    const boss = vi.fn();
    const unlisten = await Promise.all([onVariantChanged(variant), onBossToggle(boss)]);
    try {
      expect((await getSettings()).humanoid_variant).toBe('white');
      expect((await saveSettings({ pet_scale: 1.3 })).humanoid_variant).toBe('white');
      expect(tauri.invoke).toHaveBeenCalledWith('cmd_save_settings', { settings: { pet_scale: 1.3 } }, undefined);
      await setVariant('black');
      expect(tauri.getPersisted()).toEqual({ ...BASE_SETTINGS, pet_scale: 1.3 });
      tauri.emit('evt_variant_changed', { humanoid_variant: 'white' });
      tauri.emit('evt_boss_toggle', { hidden: true });
      expect(variant).toHaveBeenCalledWith({ humanoid_variant: 'white' });
      expect(boss).toHaveBeenCalledWith({ hidden: true });
    } finally {
      unlisten.forEach(stop => stop());
      vi.unstubAllGlobals();
    }
  });
});

describe('DesktopVisibilityController', () => {
  it('keeps documentHidden, bossHidden, and fullscreen-hide independent across handleBossToggle', () => {
    const vis = new DesktopVisibilityController({
      documentHidden: false,
      bossHidden: true,
      fullscreenActive: true,
      fullscreenMode: 'hide',
    });

    expect(vis.isHidden()).toBe(true);

    // Unhiding boss key while document is hidden must NOT clear documentHidden
    vis.setFullscreenActive(false);
    vis.setDocumentHidden(true);
    const bossRes = vis.handleBossToggle(false);
    expect(bossRes.wasBossHidden).toBe(true);
    expect(vis.getState().documentHidden).toBe(true);
    expect(vis.isHidden()).toBe(true);

    // Only visibilitychange (setDocumentHidden(false)) lifts documentHidden
    vis.setDocumentHidden(false);
    expect(vis.isHidden()).toBe(false);
  });
});

describe('SettingsSyncCoordinator', () => {
  it('rolls back only the failing field and preserves the pending scale when appearance changes', async () => {
    vi.useFakeTimers();
    vi.spyOn(console, 'error').mockImplementation(() => {});
    let persisted = { ...BASE_SETTINGS };
    const setVariant = vi.fn().mockRejectedValue(new Error('failed write'));
    const saveSettings = vi.fn(async (patch: Partial<AppSettings>) => {
      persisted = { ...persisted, ...patch };
      return persisted;
    });
    const onApplyRuntime = vi.fn();
    const sync = new SettingsSyncCoordinator({
      initialSettings: BASE_SETTINGS, setVariant, saveSettings,
      getSettings: async () => persisted, onApplyRuntime,
    });
    try {
      sync.applyChange({ ...BASE_SETTINGS, pet_scale: 1.4 });
      sync.applyChange({ ...sync.getCurrentSettings(), humanoid_variant: 'white' });
      await vi.runAllTimersAsync();
      expect(setVariant).toHaveBeenCalledWith('white');
      expect(saveSettings).toHaveBeenCalledWith({ pet_scale: 1.4 });
      expect(sync.getCurrentSettings()).toEqual({ ...BASE_SETTINGS, pet_scale: 1.4 });
      expect(onApplyRuntime).toHaveBeenCalledWith(
        expect.objectContaining({ humanoid_variant: 'black', pet_scale: 1.4 }),
        expect.objectContaining({ variantChanged: true, isRollback: true }),
      );
    } finally {
      sync.dispose();
      vi.useRealTimers();
    }
  });

  it('preserves tray appearance while a scale write fails', async () => {
    vi.useFakeTimers();
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const persisted = { ...BASE_SETTINGS, humanoid_variant: 'white' as const };
    const sync = new SettingsSyncCoordinator({
      initialSettings: BASE_SETTINGS,
      setVariant: vi.fn(),
      saveSettings: vi.fn().mockRejectedValue(new Error('failed write')),
      getSettings: async () => persisted,
      onApplyRuntime: vi.fn(),
    });
    try {
      sync.applyChange({ ...BASE_SETTINGS, pet_scale: 1.4 });
      sync.applyExternalVariantChange('white');
      await vi.runAllTimersAsync();
      expect(sync.getCurrentSettings()).toEqual(persisted);
    } finally {
      sync.dispose();
      vi.useRealTimers();
    }
  });
});

describe('wheel volume over Xiaohei', () => {
  const wheel = (over: Partial<{ deltaX: number; deltaY: number; shiftKey: boolean; altKey: boolean; ctrlKey: boolean }>) => ({
    deltaX: 0, deltaY: 0, shiftKey: false, altKey: false, ctrlKey: false, ...over,
  });

  it('turns volume with Alt+wheel as well as Shift+wheel, only over the pet', () => {
    expect(wheelVolumeSteps(wheel({ altKey: true, deltaY: -100 }), true)).toBe(1);
    expect(wheelVolumeSteps(wheel({ altKey: true, deltaY: 100 }), true)).toBe(-1);
    expect(wheelVolumeSteps(wheel({ shiftKey: true, deltaY: -100 }), true)).toBe(1);
    // 不在小黑身上、没按修饰键、或者按着 Ctrl（留给后面窗口缩放）都不调音量
    expect(wheelVolumeSteps(wheel({ altKey: true, deltaY: -100 }), false)).toBe(0);
    expect(wheelVolumeSteps(wheel({ deltaY: -100 }), true)).toBe(0);
    expect(wheelVolumeSteps(wheel({ altKey: true, ctrlKey: true, deltaY: -100 }), true)).toBe(0);
  });

  it('still works when the system turns Shift+wheel into a sideways scroll', () => {
    expect(wheelVolumeSteps(wheel({ shiftKey: true, deltaX: -120 }), true)).toBe(1);
    expect(wheelVolumeSteps(wheel({ shiftKey: true, deltaX: 120 }), true)).toBe(-1);
    expect(wheelVolumeSteps(wheel({ shiftKey: true }), true)).toBe(0);
  });

  it('shows the new volume as a whole percent', () => {
    expect(formatVolumeLabel(46.4)).toBe('音量 46%');
    expect(formatVolumeLabel(130)).toBe('音量 100%');
    expect(formatVolumeLabel(Number.NaN)).toBe('音量 0%');
  });
});

describe('watchDevicePixelRatio', () => {
  it('re-arms on every DPR change and stops after abort', () => {
    const queries: string[] = [];
    const lists: Array<{ fire: () => void; removed: boolean }> = [];
    const win = {
      devicePixelRatio: 1,
      matchMedia(query: string) {
        queries.push(query);
        let handler: (() => void) | null = null;
        const entry = { fire: () => handler?.(), removed: false };
        lists.push(entry);
        return {
          addEventListener: (_: string, h: () => void) => {
            handler = h;
          },
          removeEventListener: () => {
            entry.removed = true;
          },
        } as unknown as MediaQueryList;
      },
    };
    const seen: number[] = [];
    const ac = new AbortController();
    watchDevicePixelRatio((dpr) => seen.push(dpr), ac.signal, win);
    expect(queries).toEqual(['(resolution: 1dppx)']);

    win.devicePixelRatio = 1.5;
    lists[0].fire();
    expect(seen).toEqual([1.5]);
    expect(queries[1]).toBe('(resolution: 1.5dppx)');
    expect(lists[0].removed).toBe(true);

    ac.abort();
    expect(lists[1].removed).toBe(true);
    lists[1].fire();
    expect(seen).toEqual([1.5]);
  });
});
