import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  getSettings,
  onBossToggle,
  onFormChanged,
  onOpenSettings,
  saveSettings,
  setForm,
} from '../src/bridge/tauriBridge';
import {
  SettingsModal,
  areHitboxesEqual,
  buildHitboxes,
  computeEffectiveHidden,
  computeEffectivePetScale,
} from '../src/ui/SettingsModal';
import type { AppSettings, HitboxRect } from '../src/types/protocol';

const BASE_SETTINGS: AppSettings = {
  form_mode: 'auto',
  humanoid_variant: 'black',
  auto_return_delay_sec: 45,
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
      persisted = { ...(args?.settings as AppSettings) };
      return undefined;
    }
    if (cmd === 'cmd_set_form') {
      persisted = {
        ...persisted,
        form_mode: args?.form_mode as AppSettings['form_mode'],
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

  it('updates form_mode, humanoid_variant, auto_return_delay_sec, fullscreen_mode, pet_scale, and red-dot toggle', () => {
    const changes: AppSettings[] = [];
    const onToggleRedDot = vi.fn();

    const modal = new SettingsModal({
      container: document.body,
      initialSettings: BASE_SETTINGS,
      onSettingsChange: (next) => {
        changes.push({ ...next });
      },
      onToggleRedDot,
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

    const humanoidBtn = clickOption('form_mode', 'humanoid_only');
    expect(humanoidBtn.getAttribute('aria-pressed')).toBe('true');
    expect(modal.getSettings().form_mode).toBe('humanoid_only');

    const whiteBtn = clickOption('humanoid_variant', 'white');
    expect(whiteBtn.getAttribute('aria-pressed')).toBe('true');
    expect(modal.getSettings().humanoid_variant).toBe('white');

    const delay15Btn = clickOption('auto_return_delay_sec', '15');
    expect(delay15Btn.getAttribute('aria-pressed')).toBe('true');
    expect(modal.getSettings().auto_return_delay_sec).toBe(15);

    const delay120Btn = clickOption('auto_return_delay_sec', '120');
    expect(delay120Btn.getAttribute('aria-pressed')).toBe('true');
    expect(modal.getSettings().auto_return_delay_sec).toBe(120);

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

    const redDotBtn = document.body.querySelector(
      '[data-action="toggle-red-dot"]'
    ) as HTMLButtonElement | null;
    expect(redDotBtn).not.toBeNull();
    redDotBtn!.click();
    expect(onToggleRedDot).toHaveBeenCalledWith(true);

    modal.setRedDotActive(true);
    expect(redDotBtn!.getAttribute('aria-pressed')).toBe('true');
    redDotBtn!.click();
    expect(onToggleRedDot).toHaveBeenCalledWith(false);

    // Alt+H boss-key hint is shown
    expect(document.body.textContent).toContain('Alt+H');

    // External updateSettings syncs controls without emitting onSettingsChange
    const countBeforeExternal = changes.length;
    modal.updateSettings({
      form_mode: 'cat_only',
      humanoid_variant: 'black',
      auto_return_delay_sec: 45,
      fullscreen_mode: 'keep',
      pet_scale: 0.85,
    });
    expect(changes.length).toBe(countBeforeExternal);
    expect(
      document.body
        .querySelector('[data-setting="form_mode"][data-value="cat_only"]')
        ?.getAttribute('aria-pressed')
    ).toBe('true');
    expect(slider!.value).toBe('0.85');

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

describe('tauriBridge new IPC events & form cache coherence', () => {
  it('wires evt_open_settings, evt_boss_toggle, and keeps saveSettings coherent after evt_form_changed', async () => {
    const fake = createFakeTauriRuntime({
      form_mode: 'auto',
      humanoid_variant: 'black',
      auto_return_delay_sec: 45,
      fullscreen_mode: 'hide',
      pet_scale: 1.0,
    });

    const win = window as unknown as {
      __TAURI_INTERNALS__?: unknown;
      __TAURI_EVENT_PLUGIN_INTERNALS__?: unknown;
    };
    const origInternals = win.__TAURI_INTERNALS__;
    const origEventInternals = win.__TAURI_EVENT_PLUGIN_INTERNALS__;

    win.__TAURI_INTERNALS__ = {
      invoke: fake.invoke,
      transformCallback: fake.transformCallback,
    };
    win.__TAURI_EVENT_PLUGIN_INTERNALS__ = {
      unregisterListener: fake.unregisterListener,
    };

    try {
      await getSettings();

      const openHandler = vi.fn();
      const unlistenOpen = await onOpenSettings(openHandler);
      fake.emit('evt_open_settings', null);
      expect(openHandler).toHaveBeenCalledTimes(1);
      await unlistenOpen();
      fake.emit('evt_open_settings', null);
      expect(openHandler).toHaveBeenCalledTimes(1);

      const bossEvents: Array<{ hidden: boolean }> = [];
      const unlistenBoss = await onBossToggle((evt) => {
        bossEvents.push(evt);
      });
      fake.emit('evt_boss_toggle', { hidden: true });
      fake.emit('evt_boss_toggle', { hidden: false });
      expect(bossEvents).toEqual([{ hidden: true }, { hidden: false }]);
      await unlistenBoss();

      const formEvents: Array<{ form_mode: string; humanoid_variant: string }> = [];
      const unlistenForm = await onFormChanged((evt) => {
        formEvents.push(evt);
      });
      fake.emit('evt_form_changed', {
        form_mode: 'humanoid_only',
        humanoid_variant: 'white',
      });
      expect(formEvents).toEqual([
        { form_mode: 'humanoid_only', humanoid_variant: 'white' },
      ]);

      // Saving unrelated settings after tray evt_form_changed must not revert form_mode/variant
      const saved = await saveSettings({ pet_scale: 1.4 });
      expect(saved).toEqual({
        form_mode: 'humanoid_only',
        humanoid_variant: 'white',
        auto_return_delay_sec: 45,
        fullscreen_mode: 'hide',
        pet_scale: 1.4,
      });

      const updatedForm = await setForm('cat_only');
      expect(updatedForm.form_mode).toBe('cat_only');
      expect(updatedForm.humanoid_variant).toBe('white');
      await unlistenForm();
    } finally {
      if (origInternals === undefined) {
        delete win.__TAURI_INTERNALS__;
      } else {
        win.__TAURI_INTERNALS__ = origInternals;
      }
      if (origEventInternals === undefined) {
        delete win.__TAURI_EVENT_PLUGIN_INTERNALS__;
      } else {
        win.__TAURI_EVENT_PLUGIN_INTERNALS__ = origEventInternals;
      }
    }
  });
});
