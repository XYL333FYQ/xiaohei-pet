import { afterEach, describe, it, expect, vi } from 'vitest';
import * as THREE from 'three';
import { HeixiuEffect } from '../src/scene/heixiuEffect';
import { FormCoordinator } from '../src/scene/formCoordinator';
import type { HumanoidVariant, PetRigAdapter } from '../src/types/protocol';

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T | PromiseLike<T>) => void;
  reject: (reason?: unknown) => void;
}

function createDeferred<T>(): Deferred<T> {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function flushMicrotasks(rounds = 6): Promise<void> {
  for (let i = 0; i < rounds; i++) {
    await Promise.resolve();
  }
}

function createFakeAdapter(
  form: HumanoidVariant,
  log: string[]
): PetRigAdapter & { disposed: boolean } {
  const root = new THREE.Group();
  root.name = `fake-${form}`;
  let disposed = false;

  return {
    kind: 'humanoid',
    root,
    get disposed() {
      return disposed;
    },
    update: vi.fn(),
    setBaseAnim: vi.fn(),
    applyPose: vi.fn(),
    setGazeTarget: vi.fn(),
    setSpeechActive: vi.fn(),
    getWorldBounds: () => new THREE.Box3().setFromCenterAndSize(new THREE.Vector3(), new THREE.Vector3(0.4, 0.5, 0.4)),
    dispose: vi.fn(() => {
      if (!disposed) {
        disposed = true;
        log.push(`dispose:${form}`);
      }
    }),
  };
}

describe('HeixiuEffect', () => {
  it('drives portal transition closing -> peak midCallback -> opening via update(dt)', async () => {
    const effect = new HeixiuEffect({ transitionDurationSec: 0.4 });
    expect(effect.group).toBeInstanceOf(THREE.Group);

    const events: string[] = [];
    const midGate = createDeferred<void>();

    const transitionPromise = effect.playPortalTransition(async () => {
      events.push('mid:start');
      await midGate.promise;
      events.push('mid:end');
    });

    // Closing phase (half duration = 0.2s): not at peak yet after 0.1s
    effect.update(0.1);
    await flushMicrotasks();
    expect(events).toEqual([]);

    // dt is clamped to <= 0.1s per update call, so another 0.1s reaches 0.2s peak
    effect.update(0.25);
    await flushMicrotasks();
    expect(events).toEqual(['mid:start']);

    // While midCallback is awaiting, further updates do not finish opening yet
    let settled = false;
    void transitionPromise.then(() => {
      settled = true;
    });
    effect.update(0.1);
    await flushMicrotasks();
    expect(settled).toBe(false);

    // Resolve midCallback -> enters opening phase (0.2s)
    midGate.resolve();
    await flushMicrotasks();
    expect(events).toEqual(['mid:start', 'mid:end']);
    expect(settled).toBe(false);

    effect.update(0.1);
    await flushMicrotasks();
    expect(settled).toBe(false);

    effect.update(0.1);
    await transitionPromise;
    expect(settled).toBe(true);

    effect.dispose();
  });

  it('supports zero-duration portal transitions without waiting for update(dt)', async () => {
    const effect = new HeixiuEffect({ transitionDurationSec: 0 });
    let called = 0;

    await effect.playPortalTransition(async () => {
      called += 1;
    });

    expect(called).toBe(1);
    effect.dispose();
  });

  it('drives 3-stage transform transition with spirit rings, sparks, scaling curve, and full disposal', async () => {
    const effect = new HeixiuEffect();
    const scaleCalls: Array<{ scale: number; spin: number }> = [];
    let switched = 0;

    const done = effect.playTransformTransition(
      () => {
        switched += 1;
      },
      {
        durationSec: 0.4,
        toVariant: 'white',
        onScale: (scale, spin) => scaleCalls.push({ scale, spin }),
      },
    );

    expect(effect.isTransitionActive()).toBe(true);
    // closing duration = 0.4 * 0.45 = 0.18s
    effect.update(0.08);
    await flushMicrotasks();
    expect(switched).toBe(0);
    expect(scaleCalls.at(-1)!.scale).toBeLessThan(1);

    effect.update(0.1);
    effect.update(0.05);
    await flushMicrotasks();
    expect(switched).toBe(1);

    // opening duration = 0.22s
    effect.update(0.1);
    effect.update(0.1);
    effect.update(0.1);
    await done;

    expect(effect.isTransitionActive()).toBe(false);
    expect(scaleCalls.at(-1)).toEqual({ scale: 1, spin: 0 });
    expect(effect.group.getObjectByName('heixiu-transform-inner')).toBeDefined();
    effect.dispose();
  });

  it('clamps companion count (0..3), drops ugly signboard mesh, forwards sign text to callback, and disposes resources', () => {
    const onSignTextChange = vi.fn();
    const effect = new HeixiuEffect({ onSignTextChange });

    expect(effect.group.getObjectByName('heixiu-signboard')).toBeUndefined();
    expect(effect.group.getObjectByName('heixiu-bud-l-0')).toBeDefined();
    expect(effect.group.getObjectByName('heixiu-glint-l-0')).toBeDefined();

    effect.setCount(-2);
    expect(effect.getCount()).toBe(0);

    effect.setCount(2);
    expect(effect.getCount()).toBe(2);

    effect.setCount(99);
    expect(effect.getCount()).toBe(3);

    effect.setCount(Number.NaN);
    expect(effect.getCount()).toBe(0);

    effect.setCount(2);
    effect.setSignText('整理桌面中...');
    expect(effect.getSignText()).toBe('整理桌面中...');
    expect(onSignTextChange).toHaveBeenCalledWith('整理桌面中...');
    effect.setSignText(undefined);
    expect(effect.getSignText()).toBeUndefined();
    expect(onSignTextChange).toHaveBeenCalledWith(undefined);

    effect.update(0.05);
    effect.update(Number.NaN);
    effect.update(-1);

    effect.group.traverse((obj) => {
      expect(Number.isFinite(obj.position.x)).toBe(true);
      expect(Number.isFinite(obj.position.y)).toBe(true);
      expect(Number.isFinite(obj.position.z)).toBe(true);
      expect(Number.isFinite(obj.scale.x)).toBe(true);
    });

    const geomSpies: Array<ReturnType<typeof vi.spyOn>> = [];
    const matSpies: Array<ReturnType<typeof vi.spyOn>> = [];
    const seenGeoms = new Set<THREE.BufferGeometry>();
    const seenMats = new Set<THREE.Material>();

    effect.group.traverse((obj) => {
      if (obj instanceof THREE.Mesh) {
        if (!seenGeoms.has(obj.geometry)) {
          seenGeoms.add(obj.geometry);
          geomSpies.push(vi.spyOn(obj.geometry, 'dispose'));
        }
        const mats = Array.isArray(obj.material) ? obj.material : [obj.material];
        for (const mat of mats) {
          if (!seenMats.has(mat)) {
            seenMats.add(mat);
            matSpies.push(vi.spyOn(mat, 'dispose'));
          }
        }
      }
    });

    expect(geomSpies.length).toBeGreaterThan(0);
    expect(matSpies.length).toBeGreaterThan(0);

    effect.dispose();
    effect.dispose();

    for (const spy of geomSpies) {
      expect(spy).toHaveBeenCalledTimes(1);
    }
    for (const spy of matSpies) {
      expect(spy).toHaveBeenCalledTimes(1);
    }
  });
});

describe('FormCoordinator', () => {
  it('pre-decodes the target variant before swapping rigs seamlessly at transform peak', async () => {
    const scene = new THREE.Scene();
    const log: string[] = [];
    const onVariantChanged = vi.fn();
    const coordinator = new FormCoordinator({
      scene, onVariantChanged, fetchBuffer: async () => new ArrayBuffer(8),
      loadAdapter: async (variant) => {
        log.push(`decode:${variant}`);
        if (variant === 'white') {
          // 后台预解码白发模型期间，旧黑发模型仍留在舞台中不闪空
          expect(scene.children).toHaveLength(1);
        }
        return createFakeAdapter(variant, log);
      },
    });
    await coordinator.setVariant('black');
    await coordinator.setVariant('white');
    expect(coordinator.getVariant()).toBe('white');
    expect(log).toEqual(['decode:black', 'decode:white', 'dispose:black']);
    expect(onVariantChanged.mock.calls).toEqual([['black'], ['white']]);
    expect(scene.children).toHaveLength(1);
    coordinator.dispose();
    expect(scene.children).toHaveLength(0);
  });

  it('aborts superseded fetches and keeps the active model', async () => {
    const delayed = createDeferred<ArrayBuffer>();
    let whiteSignal: AbortSignal | undefined;
    const loadAdapter = vi.fn(async (variant: HumanoidVariant) => createFakeAdapter(variant, []));
    const coordinator = new FormCoordinator({
      loadAdapter,
      fetchBuffer: async (variant, signal) => {
        if (variant === 'black') return new ArrayBuffer(8);
        whiteSignal = signal;
        return delayed.promise;
      },
    });
    await coordinator.setVariant('black');
    const switching = coordinator.setVariant('white');
    await coordinator.setVariant('black');
    expect(whiteSignal?.aborted).toBe(true);
    delayed.resolve(new ArrayBuffer(8));
    await switching;
    expect(loadAdapter).toHaveBeenCalledTimes(1);
    expect(coordinator.getVariant()).toBe('black');
    coordinator.dispose();
  });

  it('disposes stale decoded models without mounting them', async () => {
    const delayed = createDeferred<PetRigAdapter>();
    const first = createFakeAdapter('white', []);
    const scene = new THREE.Scene();
    const coordinator = new FormCoordinator({
      scene, fetchBuffer: async () => new ArrayBuffer(8),
      loadAdapter: async variant => variant === 'white' ? delayed.promise : createFakeAdapter('black', []),
    });
    const white = coordinator.setVariant('white');
    await flushMicrotasks();
    const black = coordinator.setVariant('black');
    delayed.resolve(first);
    await Promise.all([white, black]);
    expect(first.dispose).toHaveBeenCalledOnce();
    expect(first.root.parent).toBeNull();
    expect(scene.children).toHaveLength(1);
    expect(coordinator.getVariant()).toBe('black');
    coordinator.dispose();
  });

  it('uses a matching humanoid placeholder on failure and retries the same variant', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const load = vi.fn(async (variant: HumanoidVariant) => createFakeAdapter(variant, []));
    load.mockRejectedValueOnce(new Error('corrupt'));
    const fetch = vi.fn().mockResolvedValue({ ok: true, arrayBuffer: async () => new ArrayBuffer(8) });
    vi.stubGlobal('fetch', fetch);
    const coordinator = new FormCoordinator({ loadAdapter: load });
    await coordinator.setVariant('white');
    expect(coordinator.getAdapter()?.root.name).toBe('humanoid-placeholder');
    expect(fetch).toHaveBeenCalledWith('/models/xiaohei-white.vrm', expect.objectContaining({ signal: expect.anything() }));
    await coordinator.setVariant('white');
    expect(coordinator.getAdapter()?.root.name).toBe('fake-white');
    coordinator.dispose();
  });

  it('changes variant while the renderer and portal are paused', async () => {
    const effect = new HeixiuEffect();
    const transition = vi.spyOn(effect, 'playPortalTransition');
    const coordinator = new FormCoordinator({
      heixiu: effect, isRenderingPaused: () => true,
      fetchBuffer: async () => new ArrayBuffer(8),
      loadAdapter: async variant => createFakeAdapter(variant, []),
    });
    await coordinator.setVariant('black');
    await coordinator.setVariant('white');
    expect(transition).not.toHaveBeenCalled();
    expect(coordinator.getVariant()).toBe('white');
    coordinator.dispose();
    effect.dispose();
  });
});
