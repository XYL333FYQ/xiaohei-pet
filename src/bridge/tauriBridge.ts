import { invoke } from '@tauri-apps/api/core';
import { listen, type UnlistenFn } from '@tauri-apps/api/event';
import type {
  AppSettings, BossToggleEvent, CursorGlobalEvent, HitboxRect,
  HumanoidVariant, SystemStateEvent, VariantChangedEvent,
} from '../types/protocol';

export type { UnlistenFn };

export const DEFAULT_APP_SETTINGS: AppSettings = {
  humanoid_variant: 'black',
  fullscreen_mode: 'hide',
  pet_scale: 1,
};

let browserSettings = { ...DEFAULT_APP_SETTINGS };

export function isTauriRuntime(): boolean {
  return typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window
    && window.__TAURI_INTERNALS__ != null;
}

export async function getSettings(): Promise<AppSettings> {
  return isTauriRuntime() ? invoke('cmd_get_settings') : { ...browserSettings };
}

export async function saveSettings(settings: Partial<AppSettings>): Promise<AppSettings> {
  if (isTauriRuntime()) return invoke('cmd_save_settings', { settings });
  browserSettings = { ...browserSettings, ...settings };
  return { ...browserSettings };
}

export async function setVariant(humanoid_variant: HumanoidVariant): Promise<AppSettings> {
  if (isTauriRuntime()) return invoke('cmd_set_variant', { humanoid_variant });
  return saveSettings({ humanoid_variant });
}

export function overlayReady(): Promise<BossToggleEvent & SystemStateEvent & {settings: AppSettings}> {
  return invoke('cmd_overlay_ready');
}

export async function dragWindow(x: number, y: number): Promise<void> {
  if (isTauriRuntime()) await invoke('cmd_begin_window_drag', { x, y });
}

export async function updateHitboxes(boxes: HitboxRect[]): Promise<void> {
  if (isTauriRuntime()) await invoke('cmd_update_hitboxes', { boxes });
}

export async function adjustSystemVolume(deltaSteps: number): Promise<void> {
  if (!isTauriRuntime() || !Number.isFinite(deltaSteps) || !Math.trunc(deltaSteps)) return;
  await invoke('cmd_adjust_system_volume', { delta_steps: Math.trunc(deltaSteps) });
}

function onEvent<T>(name: string, handler: (event: T) => void): Promise<UnlistenFn> {
  if (!isTauriRuntime()) return Promise.resolve(() => {});
  return listen<T>(name, event => handler(event.payload));
}

export const onCursorGlobal = (handler: (event: CursorGlobalEvent) => void) =>
  onEvent('evt_cursor_global', handler);
export const onSystemState = (handler: (event: SystemStateEvent) => void) =>
  onEvent('evt_system_state', handler);
export const onVariantChanged = (handler: (event: VariantChangedEvent) => void) =>
  onEvent('evt_variant_changed', handler);
export const onOpenSettings = (handler: () => void) => onEvent('evt_open_settings', handler);
export const onBossToggle = (handler: (event: BossToggleEvent) => void) =>
  onEvent('evt_boss_toggle', handler);
