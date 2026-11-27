import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  getSettings,
  onBossToggle,
  onVariantChanged,
  onOpenSettings,
  saveSettings,
  setVariant,
} from '../src/bridge/tauriBridge';
import {
  DesktopVisibilityController,
  SettingsModal,
  SettingsSyncCoordinator,
  areHitboxesEqual,
  buildHitboxes,
  computeEffectiveHidden,
  computeEffectivePetScale,
} from '../src/ui/SettingsModal';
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

describe('SettingsModal lifecycle, controls, and hitbox reporting', () => {
  it('reports null hitbox when closed, non-zero HitboxRect when open, and null again when closed', () => {
    const onSettingsChange = vi.fn();
    const onOpenChange = vi.fn();
    const onHitboxChange = vi.fn();

    const modal = new SettingsModal({
      container: document.body,
      initialSettings: BASE_SETTINGS,
      onSettingsChange,
      onOpenChange,
      onHitboxChange,
    });

    const dialog = document.body.querySelector('[role="dialog"]') as HTMLElement | null;
    expect(dialog).not.toBeNull();
    vi.spyOn(dialog!, 'getBoundingClientRect').mockImplementation(() => {
      if (dialog!.style.display === 'none') {
        return {
          x: 0,
          y: 0,
          left: 0,
          top: 0,
          right: 0,
          bottom: 0,
          width: 0,
          height: 0,
          toJSON: () => ({}),
        } as DOMRect;
      }
      return {
        x: 910,
        y: 220,
        left: 910,
        top: 220,
        right: 1230,
        bottom: 640,
        width: 320,
        height: 420,
        toJSON: () => ({}),
      } as DOMRect;
    });

    expect(modal.isOpen()).toBe(false);
    expect(modal.getHitboxRect()).toBeNull();

    modal.open();
    expect(modal.isOpen()).toBe(true);
    expect(modal.getHitboxRect()).toEqual({
      id: 'settings-modal',
      x: 910,
      y: 220,
      w: 320,
      h: 420,
    });
    expect(onOpenChange).toHaveBeenCalledWith(true);
    expect(onHitboxChange).toHaveBeenCalledTimes(1);

    const closeBtn = dialog!.querySelector(
      '[data-action="close"]'
    ) as HTMLButtonElement | null;
    expect(closeBtn).not.toBeNull();
    closeBtn!.click();

    expect(modal.isOpen()).toBe(false);
    expect(modal.getHitboxRect()).toBeNull();
    expect(onOpenChange).toHaveBeenCalledWith(false);
    expect(onHitboxChange).toHaveBeenCalledTimes(2);

    // Escape closes when open
    modal.open();
    expect(modal.isOpen()).toBe(true);
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
    expect(modal.isOpen()).toBe(false);
    expect(modal.getHitboxRect()).toBeNull();

    modal.dispose();
    expect(document.body.querySelector('[role="dialog"]')).toBeNull();
  });

  it('updates appearance, fullscreen policy and scale, and dispatches a selected motion', () => {
    const changes: AppSettings[] = [];
    const onPlayAnimation = vi.fn();

    const modal = new SettingsModal({
      container: document.body,
      initialSettings: BASE_SETTINGS,
      onSettingsChange: (next) => {
        changes.push({ ...next });
      },
      onPlayAnimation,
    });
    modal.open();

    const clickOption = (setting: string, value: string) => {
      const btn = document.body.querySelector(
        `[data-setting="${setting}"][data-value="${value}"]`
      ) as HTMLButtonElement | null;
      expect(btn).not.toBeNull();
      btn!.click();
      return btn!;
    };

    const whiteBtn = clickOption('humanoid_variant', 'white');
    expect(whiteBtn.getAttribute('aria-pressed')).toBe('true');
    expect(modal.getSettings().humanoid_variant).toBe('white');

    const cornerMiniBtn = clickOption('fullscreen_mode', 'corner_mini');
    expect(cornerMiniBtn.getAttribute('aria-pressed')).toBe('true');
    expect(modal.getSettings().fullscreen_mode).toBe('corner_mini');

    const slider = document.body.querySelector(
      'input[type="range"][data-setting="pet_scale"]'
    ) as HTMLInputElement | null;
    expect(slider).not.toBeNull();
    expect(slider!.min).toBe('0.6');
    expect(slider!.max).toBe('1.6');
    expect(slider!.step).toBe('0.05');

    slider!.value = '1.35';
    slider!.dispatchEvent(new Event('input', { bubbles: true }));
    expect(modal.getSettings().pet_scale).toBeCloseTo(1.35, 5);
    const scaleReadout = document.body.querySelector(
      '[data-testid="pet-scale-value"]'
    );
    expect(scaleReadout?.textContent).toContain('1.35');

    // Alt+H boss-key hint is shown
    expect(document.body.textContent).toContain('Alt+H');

    // External updateSettings syncs controls without emitting onSettingsChange
    const countBeforeExternal = changes.length;
    modal.updateSettings({
      humanoid_variant: 'black',
      fullscreen_mode: 'keep',
      pet_scale: 0.85,
    });
    expect(changes.length).toBe(countBeforeExternal);
    expect(
      document.body
        .querySelector('[data-setting="humanoid_variant"][data-value="black"]')
        ?.getAttribute('aria-pressed')
    ).toBe('true');
    expect(slider!.value).toBe('0.85');

    // Right-click inside modal suppresses WebView2 default contextmenu
    const dialog = document.body.querySelector('[role="dialog"]') as HTMLElement;
    const ctxEvt = new MouseEvent('contextmenu', { bubbles: true, cancelable: true });
    dialog.dispatchEvent(ctxEvt);
    expect(ctxEvt.defaultPrevented).toBe(true);

    const childCtxEvt = new MouseEvent('contextmenu', { bubbles: true, cancelable: true });
    whiteBtn.dispatchEvent(childCtxEvt);
    expect(childCtxEvt.defaultPrevented).toBe(true);

    (dialog.querySelector('[data-animation="stretch"]') as HTMLButtonElement).click();
    expect(onPlayAnimation).toHaveBeenCalledWith('stretch');
    expect(modal.isOpen()).toBe(false);
    modal.dispose();
  });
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
  });
});

describe('tauriBridge', () => {
  it('uses field patches and receives tray and visibility events', async () => {
    const tauri = createFakeTauriRuntime({ ...BASE_SETTINGS, humanoid_variant: 'white' });
    vi.stubGlobal('__TAURI_INTERNALS__', tauri);
    vi.stubGlobal('__TAURI_EVENT_PLUGIN_INTERNALS__', { unregisterListener: tauri.unregisterListener });
    const variant = vi.fn();
    const settings = vi.fn();
    const boss = vi.fn();
    const unlisten = await Promise.all([onVariantChanged(variant), onOpenSettings(settings), onBossToggle(boss)]);
    try {
      expect((await getSettings()).humanoid_variant).toBe('white');
      expect((await saveSettings({ pet_scale: 1.3 })).humanoid_variant).toBe('white');
      expect(tauri.invoke).toHaveBeenCalledWith('cmd_save_settings', { settings: { pet_scale: 1.3 } }, undefined);
      await setVariant('black');
      expect(tauri.getPersisted()).toEqual({ ...BASE_SETTINGS, pet_scale: 1.3 });
      tauri.emit('evt_variant_changed', { humanoid_variant: 'white' });
      tauri.emit('evt_open_settings', undefined);
      tauri.emit('evt_boss_toggle', { hidden: true });
      expect(variant).toHaveBeenCalledWith({ humanoid_variant: 'white' });
      expect(settings).toHaveBeenCalledOnce();
      expect(boss).toHaveBeenCalledWith({ hidden: true });
    } finally {
      unlisten.forEach(stop => stop());
      vi.unstubAllGlobals();
    }
  });
});

describe('DesktopVisibilityController', () => {
  it('keeps documentHidden, bossHidden, and fullscreen-hide independent across onOpenSettings and onBossToggle', () => {
    const vis = new DesktopVisibilityController({
      documentHidden: false,
      bossHidden: true,
      fullscreenActive: true,
      fullscreenMode: 'hide',
    });

    // While fullscreen-hide blocks opening settings, bossHidden must remain untouched
    expect(vis.handleOpenSettings(true)).toBe(false);
    expect(vis.getState().bossHidden).toBe(true);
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

    // When not fullscreen-hidden, handleOpenSettings allows opening and clears stale bossHidden
    vis.setBossHidden(true);
    expect(vis.handleOpenSettings(true)).toBe(true);
    expect(vis.getState().bossHidden).toBe(false);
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
