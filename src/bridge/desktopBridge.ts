import { invoke } from '@tauri-apps/api/core';
import { listen, type UnlistenFn } from '@tauri-apps/api/event';
import type { DesktopMovement, MotionResult, SeatSupport } from '../types/protocol';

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

export type DesktopPhase = 'observe' | 'sit' | 'rise' | 'idle' | 'walk' | 'climb' | 'jump' | 'fall' | 'stumble' | 'drag' | 'portal';

interface Result {
  id: number;
  ok: boolean;
  outcome: MotionResult;
}

export interface DesktopMotion {
  phase: DesktopPhase;
  facing: number;
  progress: number;
  seat_support: SeatSupport;
  air_speed: number;
  /** 水平速度，±100 ≈ ±900px/s；旧版后端没有这个字段 */
  drift?: number;
  impact: number;
  active_id: number | null;
  result: Result | null;
}

export const getDesktopScene = () => invoke<DesktopScene | null>('cmd_desktop_scene');

interface Waiter {
  finish(outcome: MotionResult): void;
}

/** Correlates accepted desktop actions with native motion completion. */
export class DesktopMotionBridge {
  private readonly results = new Map<number, MotionResult>();
  private readonly waiters = new Map<number, Waiter>();
  private unlisten?: UnlistenFn;
  private disposed = false;

  async start(onMotion: (motion: DesktopMotion) => void): Promise<void> {
    const unlisten = await listen<DesktopMotion>('evt_desktop_motion', ({ payload }) => {
      if (payload.result) {
        const { id, outcome } = payload.result;
        this.results.set(id, outcome);
        if (this.results.size > 24) {
          const oldest = this.results.keys().next().value;
          if (oldest !== undefined) this.results.delete(oldest);
        }
        this.waiters.get(id)?.finish(outcome);
      }
      onMotion(payload);
    });
    if (this.disposed) unlisten();
    else this.unlisten = unlisten;
  }

  async move(kind: Exclude<DesktopMovement, 'look'>, targetId: string, signal: AbortSignal, x?: number): Promise<MotionResult> {
    if (this.disposed || signal.aborted) return 'cancelled';
    let id: number;
    try {
      id = await invoke<number>('cmd_desktop_action', { request: { kind, target_id: targetId, x } });
    } catch {
      if (signal.aborted) return 'cancelled';
      const scene = await getDesktopScene();
      return scene?.targets.some(target => target.id === targetId) ? 'blocked' : 'target_lost';
    }
    const cancel = () => { void invoke('cmd_desktop_cancel', { id }).catch(() => undefined); };
    if (this.disposed || signal.aborted) { cancel(); return 'cancelled'; }
    const existing = this.results.get(id);
    if (existing !== undefined) return existing;

    return new Promise(resolve => {
      const finish = (outcome: MotionResult) => {
        clearTimeout(timeout);
        signal.removeEventListener('abort', abort);
        this.waiters.delete(id);
        resolve(outcome);
      };
      const abort = () => { cancel(); finish('cancelled'); };
      const timeout = window.setTimeout(abort, 9_000);
      this.waiters.set(id, { finish });
      signal.addEventListener('abort', abort, { once: true });
    });
  }

  dispose(): void {
    this.disposed = true;
    this.unlisten?.();
    for (const waiter of this.waiters.values()) waiter.finish('cancelled');
    this.results.clear();
  }
}
