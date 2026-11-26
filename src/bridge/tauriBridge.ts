import { invoke } from '@tauri-apps/api/core';
import { listen, type UnlistenFn } from '@tauri-apps/api/event';
import type {
  AppSettings,
  BossToggleEvent,
  CursorGlobalEvent,
  FormChangedEvent,
  FormMode,
  HitboxRect,
  HumanoidVariant,
  SystemStateEvent,
} from '../types/protocol';

export type { UnlistenFn };

export const DEFAULT_APP_SETTINGS: AppSettings = {
  form_mode: 'auto',
  humanoid_variant: 'black',
  auto_return_delay_sec: 45,
  fullscreen_mode: 'hide',
  pet_scale: 1.0,
};

let browserSettings: AppSettings = { ...DEFAULT_APP_SETTINGS };
let tauriSettingsHydrated = false;
const browserFormListeners = new Set<(event: FormChangedEvent) => void>();

/**
 * Detects whether the frontend is hosted inside the Tauri v2 WebView runtime.
 */
export function isTauriRuntime(): boolean {
  if (typeof window === 'undefined') {
    return false;
  }
  const win = window as unknown as { __TAURI_INTERNALS__?: unknown };
  return win.__TAURI_INTERNALS__ !== undefined && win.__TAURI_INTERNALS__ !== null;
}

export async function getSettings(): Promise<AppSettings> {
  if (!isTauriRuntime()) {
    return { ...browserSettings };
  }
  const loaded = await invoke<AppSettings>('cmd_get_settings');
  browserSettings = { ...DEFAULT_APP_SETTINGS, ...loaded };
  tauriSettingsHydrated = true;
  return { ...browserSettings };
}

export async function saveSettings(
  settings: Partial<AppSettings>
): Promise<AppSettings> {
  const inTauri = isTauriRuntime();
  if (inTauri && !tauriSettingsHydrated) {
    await getSettings().catch(() => undefined);
  }

  const prev = browserSettings;
  const merged: AppSettings = {
    ...browserSettings,
    ...settings,
  };
  browserSettings = merged;

  if (!inTauri) {
    console.info('[tauriBridge:browser] saveSettings', merged);
    return { ...merged };
  }

  try {
    await invoke<void>('cmd_save_settings', { settings: merged });
  } catch (err) {
    browserSettings = prev;
    throw err;
  }
  tauriSettingsHydrated = true;
  return { ...merged };
}

export async function setForm(
  formMode: FormMode,
  humanoidVariant?: HumanoidVariant
): Promise<AppSettings> {
  const inTauri = isTauriRuntime();
  if (inTauri && !tauriSettingsHydrated) {
    await getSettings().catch(() => undefined);
  }

  const prev = browserSettings;
  const resolvedVariant = humanoidVariant ?? browserSettings.humanoid_variant;
  browserSettings = {
    ...browserSettings,
    form_mode: formMode,
    humanoid_variant: resolvedVariant,
  };

  if (!inTauri) {
    console.info('[tauriBridge:browser] setForm', {
      form_mode: formMode,
      humanoid_variant: resolvedVariant,
    });
    const event: FormChangedEvent = {
      form_mode: formMode,
      humanoid_variant: resolvedVariant,
    };
    for (const listener of browserFormListeners) {
      listener(event);
    }
    return { ...browserSettings };
  }

  let updated: AppSettings;
  try {
    updated = await invoke<AppSettings>('cmd_set_form', {
      form_mode: formMode,
      humanoid_variant: resolvedVariant,
    });
  } catch (err) {
    browserSettings = prev;
    throw err;
  }
  browserSettings = { ...DEFAULT_APP_SETTINGS, ...updated };
  tauriSettingsHydrated = true;
  return { ...browserSettings };
}

export async function updateHitboxes(boxes: HitboxRect[]): Promise<void> {
  if (!isTauriRuntime()) {
    return;
  }
  await invoke<void>('cmd_update_hitboxes', { boxes });
}

export async function adjustSystemVolume(deltaSteps: number): Promise<void> {
  const safeSteps = Number.isFinite(deltaSteps) ? Math.trunc(deltaSteps) : 0;
  if (safeSteps === 0) {
    return;
  }
  if (!isTauriRuntime()) {
    console.info('[tauriBridge:browser] adjustSystemVolume', {
      delta_steps: safeSteps,
    });
    return;
  }
  await invoke<void>('cmd_adjust_system_volume', { delta_steps: safeSteps });
}

export async function onCursorGlobal(
  handler: (event: CursorGlobalEvent) => void
): Promise<UnlistenFn> {
  if (!isTauriRuntime()) {
    return () => {};
  }
  return listen<CursorGlobalEvent>('evt_cursor_global', (evt) => {
    handler(evt.payload);
  });
}

export async function onSystemState(
  handler: (event: SystemStateEvent) => void
): Promise<UnlistenFn> {
  if (!isTauriRuntime()) {
    return () => {};
  }
  return listen<SystemStateEvent>('evt_system_state', (evt) => {
    handler(evt.payload);
  });
}

export async function onFormChanged(
  handler: (event: FormChangedEvent) => void
): Promise<UnlistenFn> {
  if (!isTauriRuntime()) {
    browserFormListeners.add(handler);
    return () => {
      browserFormListeners.delete(handler);
    };
  }
  return listen<FormChangedEvent>('evt_form_changed', (evt) => {
    browserSettings = {
      ...browserSettings,
      form_mode: evt.payload.form_mode,
      humanoid_variant: evt.payload.humanoid_variant,
    };
    handler(evt.payload);
  });
}

export async function onOpenSettings(
  handler: () => void
): Promise<UnlistenFn> {
  if (!isTauriRuntime()) {
    return () => {};
  }
  return listen<void>('evt_open_settings', () => {
    handler();
  });
}

export async function onBossToggle(
  handler: (event: BossToggleEvent) => void
): Promise<UnlistenFn> {
  if (!isTauriRuntime()) {
    return () => {};
  }
  return listen<BossToggleEvent>('evt_boss_toggle', (evt) => {
    handler(evt.payload);
  });
}
