import type { DesktopScene, DesktopTarget } from '../bridge/desktopBridge';
import type { DesktopMovement, MotionResult } from '../types/protocol';

type Travel = Exclude<DesktopMovement, 'look'>;
interface TravelOptions {
  scene(): Promise<DesktopScene | null>;
  move(kind: Travel, id: string, signal: AbortSignal, x?: number): Promise<MotionResult>;
}

export function stable(phase: DesktopScene['phase']): boolean {
  return !['drag', 'fall', 'jump', 'climb', 'stumble', 'portal'].includes(phase);
}

const reached = (value: MotionResult) => value === 'arrived' || value === 'replanned';

function takeoff(scene: DesktopScene, support: DesktopTarget, target: DesktopTarget) {
  // Match the native surface inset before choosing a side so clamping cannot
  // turn an apparent drop point back into a landing on the departure ledge.
  const inset = Math.min(Math.floor((target.right - target.left) / 4), target.kind === 'floor' ? 112 : 24);
  const edges = [support.left - 64, support.right + 64]
    .map(x => Math.max(target.left + inset, Math.min(target.right - inset - 1, x)))
    .filter(x => x < support.left - 12 || x > support.right + 12)
    .sort((a, b) => Math.abs(a - scene.x) - Math.abs(b - scene.x));
  const x = edges[0];
  return x === undefined ? undefined : {
    approach: x < support.left ? support.left + 26 : support.right - 27,
    landing: x,
  };
}

async function ground(options: TravelOptions, signal: AbortSignal) {
  for (let attempt = 0; !signal.aborted && attempt < 28; attempt++) {
    const scene = await options.scene();
    if (!scene || stable(scene.phase) || scene.phase === 'drag') return scene;
    await new Promise(resolve => setTimeout(resolve, 70));
  }
  return null;
}

/** Resolve a fresh support before each retry. Dependent cues wait for the landing to finish. */
export async function moveToTarget(
  options: TravelOptions, kind: Travel, id: string, signal: AbortSignal, direct: boolean
): Promise<MotionResult> {
  let outcome: MotionResult = 'blocked';
  for (let attempt = 0; attempt < 2; attempt++) {
    const scene = await ground(options, signal);
    if (signal.aborted || scene?.phase === 'drag') return 'cancelled';
    const target = scene?.targets.find(t => t.id === id);
    if (!scene || !target) return 'target_lost';
    const support = scene.targets.find(t => t.id === scene.support_id);
    let action = kind;
    if ((!direct && kind === 'portal') || attempt) {
      action = scene.support_id === id || target.kind === 'icon' ? 'walk' :
        target.y < scene.y - 35 ? 'climb' : 'jump';
    }
    let x: number | undefined;
    if (action === 'jump' && target.y > scene.y + 35 && support?.kind === 'window') {
      const edge = takeoff(scene, support, target);
      if (!edge) { outcome = 'blocked'; break; }
      if (Math.abs(edge.approach - scene.x) > 45) {
        outcome = await options.move('walk', support.id, signal, edge.approach);
        if (!reached(outcome)) continue;
      }
      x = edge.landing;
    } else if (attempt && action === 'climb' && support) {
      const nearest = Math.max(target.left + 25, Math.min(scene.x, target.right - 26));
      if (Math.abs(nearest - scene.x) > 45) {
        outcome = await options.move('walk', support.id, signal, nearest);
        if (!reached(outcome)) continue;
      }
    }
    outcome = await options.move(action, id, signal, x);
    if (reached(outcome)) {
      const settled = await ground(options, signal);
      if (signal.aborted || !settled || !stable(settled.phase)) return 'cancelled';
      if (target.kind !== 'icon' && settled.support_id !== id) return 'target_lost';
      return attempt ? 'replanned' : outcome;
    }
    if (outcome === 'cancelled' || outcome === 'target_lost') break;
  }
  if (direct && kind !== 'portal' && outcome === 'blocked' && !signal.aborted) {
    const scene = await ground(options, signal);
    if (signal.aborted || !scene || !stable(scene.phase)) return 'cancelled';
    if (!scene.targets.some(target => target.id === id)) return 'target_lost';
    outcome = await options.move('portal', id, signal);
    if (reached(outcome)) return 'replanned';
  }
  return outcome;
}
