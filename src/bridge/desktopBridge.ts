import { invoke } from '@tauri-apps/api/core';
import { listen, type UnlistenFn } from '@tauri-apps/api/event';
import type { DesktopMovement } from '../types/protocol';

export interface DesktopRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface DesktopCapture extends DesktopRect {
  image: string;
}

export interface DesktopTarget {
  id: string;
  kind: 'floor' | 'window' | 'icon';
  title: string;
  left: number;
  right: number;
  y: number;
}

export interface DesktopScene {
  targets: DesktopTarget[];
  x: number;
  y: number;
  phase: DesktopPhase;
  support_id: string | null;
}

export type DesktopPhase = 'idle' | 'walk' | 'climb' | 'jump' | 'fall' | 'stumble' | 'drag' | 'portal';

interface Result {
  id: number;
  ok: boolean;
}

export interface DesktopMotion {
  phase: DesktopPhase;
  facing: number;
  active_id: number | null;
  result: Result | null;
}

export const getDesktopScene = () => invoke<DesktopScene | null>('cmd_desktop_scene');

interface Waiter {
  finish(ok: boolean): void;
}

/** Correlates accepted desktop actions with native motion completion. */
export class DesktopMotionBridge {
  private readonly results = new Map<number, boolean>();
  private readonly waiters = new Map<number, Waiter>();
  private unlisten?: UnlistenFn;
  private disposed = false;

  async start(onMotion: (motion: DesktopMotion) => void): Promise<void> {
    const unlisten = await listen<DesktopMotion>('evt_desktop_motion', ({ payload }) => {
      if (payload.result) {
        const { id, ok } = payload.result;
        this.results.set(id, ok);
        if (this.results.size > 24) {
          const oldest = this.results.keys().next().value;
          if (oldest !== undefined) this.results.delete(oldest);
        }
        this.waiters.get(id)?.finish(ok);
      }
      onMotion(payload);
    });
    if (this.disposed) unlisten();
    else this.unlisten = unlisten;
  }

  async move(kind: Exclude<DesktopMovement, 'look'>, targetId: string, signal: AbortSignal, x?: number): Promise<boolean> {
    if (this.disposed || signal.aborted) return false;
    const id = await invoke<number>('cmd_desktop_action', { request: { kind, target_id: targetId, x } });
    const cancel = () => { void invoke('cmd_desktop_cancel', { id }).catch(() => undefined); };
    if (this.disposed || signal.aborted) { cancel(); return false; }
    const existing = this.results.get(id);
    if (existing !== undefined) return existing;

    return new Promise(resolve => {
      const finish = (ok: boolean) => {
        clearTimeout(timeout);
        signal.removeEventListener('abort', abort);
        this.waiters.delete(id);
        resolve(ok);
      };
      const abort = () => { cancel(); finish(false); };
      const timeout = window.setTimeout(abort, 9_000);
      this.waiters.set(id, { finish });
      signal.addEventListener('abort', abort, { once: true });
    });
  }

  dispose(): void {
    this.disposed = true;
    this.unlisten?.();
    for (const waiter of this.waiters.values()) waiter.finish(false);
    this.results.clear();
  }
}
