import { afterEach, describe, it, expect, vi } from 'vitest';
import * as THREE from 'three';
import { HeixiuEffect } from '../src/scene/heixiuEffect';
import { FORM_MODEL_URLS, FormCoordinator } from '../src/scene/formCoordinator';
import { loadCatRig } from '../src/scene/catRig';
import { loadVrmRig } from '../src/scene/vrmRig';
import type { ActiveForm, PetRigAdapter } from '../src/types/protocol';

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
  form: ActiveForm,
  log: string[]
): PetRigAdapter & { disposed: boolean } {
  const root = new THREE.Group();
  root.name = `fake-${form}`;
  let disposed = false;

  return {
    kind: form === 'cat' ? 'cat' : 'humanoid',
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

  it('clamps companion count (0..3), manages sign text without Canvas2D, clamps dt, and disposes resources', () => {
    const effect = new HeixiuEffect();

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
    effect.setSignText(undefined);
    expect(effect.getSignText()).toBeUndefined();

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
  it('exposes exact runtime model URLs matching public/models/', () => {
    expect(FORM_MODEL_URLS).toEqual({
      cat: '/models/xiaohei-cat.glb',
      humanoid_black: '/models/xiaohei-black.vrm',
      humanoid_white: '/models/xiaohei-white.vrm',
    });
  });

  it('enforces strict dispose-before-mount ordering on cat -> humanoid_black -> humanoid_white switches', async () => {
    const scene = new THREE.Scene();
    const log: string[] = [];
    const adapters = new Map<ActiveForm, ReturnType<typeof createFakeAdapter>>();
    const onFormChanged = vi.fn();

    const coordinator = new FormCoordinator({
      scene,
      fetchBuffer: async (form) => {
        log.push(`fetch:${form}`);
        return new ArrayBuffer(8);
      },
      loadAdapter: async (form) => {
        // Confirm no previous adapter remains attached or un-disposed when loadAdapter starts
        for (const [prevForm, prevAdapter] of adapters) {
          if (prevForm !== form) {
            expect(prevAdapter.disposed).toBe(true);
            expect(prevAdapter.root.parent).toBeNull();
          }
        }
        log.push(`mount:${form}`);
        const adapter = createFakeAdapter(form, log);
        adapters.set(form, adapter);
        return adapter;
      },
      onFormChanged,
    });

    await coordinator.forceSwitch('cat');
    expect(coordinator.getActiveForm()).toBe('cat');
    expect(scene.children).toContain(adapters.get('cat')!.root);

    log.length = 0;

    await coordinator.forceSwitch('humanoid_black');
    expect(log).toEqual([
      'fetch:humanoid_black',
      'dispose:cat',
      'mount:humanoid_black',
    ]);
    expect(coordinator.getActiveForm()).toBe('humanoid_black');
    expect(coordinator.getAdapter()).toBe(adapters.get('humanoid_black'));
    expect(scene.children).not.toContain(adapters.get('cat')!.root);
    expect(scene.children).toContain(adapters.get('humanoid_black')!.root);
    expect(onFormChanged).toHaveBeenLastCalledWith('humanoid_black');

    log.length = 0;

    await coordinator.forceSwitch('humanoid_white');
    expect(log).toEqual([
      'fetch:humanoid_white',
      'dispose:humanoid_black',
      'mount:humanoid_white',
    ]);
    expect(coordinator.getActiveForm()).toBe('humanoid_white');
    expect(scene.children).not.toContain(adapters.get('humanoid_black')!.root);
    expect(scene.children).toContain(adapters.get('humanoid_white')!.root);

    coordinator.dispose();
    expect(adapters.get('humanoid_white')!.disposed).toBe(true);
    expect(coordinator.getAdapter()).toBeNull();
  });

  it('cancels in-flight fetch via switchToken when switching back to cat so stale humanoid neither mounts nor disposes cat', async () => {
    const scene = new THREE.Scene();
    const log: string[] = [];
    const humanoidFetch = createDeferred<ArrayBuffer>();
    let catAdapter!: ReturnType<typeof createFakeAdapter>;
    let humanoidLoadCalls = 0;

    const coordinator = new FormCoordinator({
      scene,
      fetchBuffer: async (form) => {
        log.push(`fetch:${form}`);
        if (form === 'humanoid_black') {
          return humanoidFetch.promise;
        }
        return new ArrayBuffer(8);
      },
      loadAdapter: async (form) => {
        log.push(`mount:${form}`);
        if (form === 'cat') {
          catAdapter = createFakeAdapter('cat', log);
          return catAdapter;
        }
        humanoidLoadCalls += 1;
        return createFakeAdapter(form, log);
      },
    });

    await coordinator.forceSwitch('cat');
    log.length = 0;

    // Start slow fetch for humanoid_black
    const switchToHumanoid = coordinator.forceSwitch('humanoid_black');
    await flushMicrotasks();
    expect(log).toEqual(['fetch:humanoid_black']);

    // Cancel back to currently mounted cat before fetch resolves
    await coordinator.forceSwitch('cat');

    // Now resolve the stale humanoid_black fetch
    humanoidFetch.resolve(new ArrayBuffer(16));
    await switchToHumanoid;

    expect(humanoidLoadCalls).toBe(0);
    expect(catAdapter.disposed).toBe(false);
    expect(coordinator.getActiveForm()).toBe('cat');
    expect(coordinator.getAdapter()).toBe(catAdapter);
    expect(scene.children).toContain(catAdapter.root);
    expect(log).toEqual(['fetch:humanoid_black']);

    coordinator.dispose();
  });

  it('disposes stale adapter immediately if superseded while loadAdapter is in flight', async () => {
    const scene = new THREE.Scene();
    const log: string[] = [];
    const blackLoad = createDeferred<PetRigAdapter>();
    let staleBlackAdapter!: ReturnType<typeof createFakeAdapter>;
    let whiteAdapter!: ReturnType<typeof createFakeAdapter>;

    const coordinator = new FormCoordinator({
      scene,
      fetchBuffer: async (form) => {
        log.push(`fetch:${form}`);
        return new ArrayBuffer(8);
      },
      loadAdapter: async (form) => {
        log.push(`mount:${form}`);
        if (form === 'humanoid_black') {
          staleBlackAdapter = createFakeAdapter('humanoid_black', log);
          await blackLoad.promise;
          return staleBlackAdapter;
        }
        if (form === 'humanoid_white') {
          whiteAdapter = createFakeAdapter('humanoid_white', log);
          return whiteAdapter;
        }
        return createFakeAdapter('cat', log);
      },
    });

    await coordinator.forceSwitch('cat');
    log.length = 0;

    const pBlack = coordinator.forceSwitch('humanoid_black');
    await flushMicrotasks();

    // Supersede with humanoid_white while humanoid_black is still inside loadAdapter
    const pWhite = coordinator.forceSwitch('humanoid_white');
    await flushMicrotasks();

    blackLoad.resolve(staleBlackAdapter);
    await Promise.all([pBlack, pWhite]);

    expect(staleBlackAdapter.disposed).toBe(true);
    expect(staleBlackAdapter.root.parent).toBeNull();
    expect(coordinator.getActiveForm()).toBe('humanoid_white');
    expect(coordinator.getAdapter()).toBe(whiteAdapter);
    expect(scene.children).toEqual([whiteAdapter.root]);

    coordinator.dispose();
  });

  it('enforces auto-mode 45s cooldown hysteresis, resets on re-activation, and fires return once', async () => {
    const log: string[] = [];
    const adapters = new Map<ActiveForm, ReturnType<typeof createFakeAdapter>>();
    const fetchSpy = vi.fn(async (form: ActiveForm) => {
      log.push(`fetch:${form}`);
      return new ArrayBuffer(8);
    });

    const coordinator = new FormCoordinator({
      fetchBuffer: fetchSpy,
      loadAdapter: async (form) => {
        log.push(`mount:${form}`);
        const adapter = createFakeAdapter(form, log);
        adapters.set(form, adapter);
        return adapter;
      },
    });

    await coordinator.setSettings('auto', 'black', 45);
    expect(coordinator.getActiveForm()).toBe('cat');

    // Activate 'chat' -> enters humanoid_black
    coordinator.notifyInteractionActive('chat', true);
    await flushMicrotasks();
    expect(coordinator.getActiveForm()).toBe('humanoid_black');
    const vrmAdapter = adapters.get('humanoid_black')!;

    // Deactivate 'chat' -> 44s keeps humanoid_black
    coordinator.notifyInteractionActive('chat', false);
    coordinator.tick(44);
    await flushMicrotasks();
    expect(coordinator.getActiveForm()).toBe('humanoid_black');
    expect(vrmAdapter.disposed).toBe(false);

    // Re-activating 'chat' resets the cooldown timer
    coordinator.notifyInteractionActive('chat', true);
    coordinator.tick(10);
    await flushMicrotasks();
    expect(coordinator.getActiveForm()).toBe('humanoid_black');

    coordinator.notifyInteractionActive('chat', false);
    coordinator.tick(44);
    await flushMicrotasks();
    expect(coordinator.getActiveForm()).toBe('humanoid_black');
    expect(vrmAdapter.disposed).toBe(false);

    // Reaching 45s triggers switch back to cat once and disposes VRM
    const fetchCountBeforeReturn = fetchSpy.mock.calls.length;
    coordinator.tick(1);
    // Repeated ticks while/after returning must not re-trigger every frame
    coordinator.tick(1);
    coordinator.tick(5);
    await flushMicrotasks();

    expect(coordinator.getActiveForm()).toBe('cat');
    expect(vrmAdapter.disposed).toBe(true);
    expect(fetchSpy.mock.calls.length).toBe(fetchCountBeforeReturn + 1);

    coordinator.dispose();
  });

  it('respects cat_only and humanoid_only modes regardless of interactions or cooldown ticks', async () => {
    const log: string[] = [];
    const coordinator = new FormCoordinator({
      fetchBuffer: async (form) => {
        log.push(`fetch:${form}`);
        return new ArrayBuffer(8);
      },
      loadAdapter: async (form) => {
        log.push(`mount:${form}`);
        return createFakeAdapter(form, log);
      },
    });

    await coordinator.setSettings('cat_only', 'white', 15);
    coordinator.notifyInteractionActive('chat', true);
    await flushMicrotasks();
    expect(coordinator.getActiveForm()).toBe('cat');

    await coordinator.setSettings('humanoid_only', 'white', 15);
    expect(coordinator.getActiveForm()).toBe('humanoid_white');

    coordinator.notifyInteractionActive('chat', false);
    coordinator.tick(120);
    await flushMicrotasks();
    expect(coordinator.getActiveForm()).toBe('humanoid_white');

    coordinator.dispose();
  });

  it('falls back safely to cat without unhandled rejection when loading a corrupt VRM throws', async () => {
    const scene = new THREE.Scene();

    const coordinator = new FormCoordinator({
      scene,
      fetchBuffer: async (form) => {
        if (form === 'cat') {
          return undefined; // triggers procedural cat rig
        }
        return new ArrayBuffer(16); // corrupt VRM bytes
      },
      loadAdapter: async (form, buffer) => {
        if (form === 'cat') {
          return loadCatRig(buffer);
        }
        const variant = form === 'humanoid_white' ? 'white' : 'black';
        return loadVrmRig(buffer!, variant);
      },
    });

    await coordinator.forceSwitch('cat');
    expect(coordinator.getActiveForm()).toBe('cat');

    // Attempting to load corrupt VRM must not reject and must leave valid cat rig mounted
    await expect(coordinator.forceSwitch('humanoid_black')).resolves.toBeUndefined();

    expect(coordinator.getActiveForm()).toBe('cat');
    const adapter = coordinator.getAdapter();
    expect(adapter).not.toBeNull();
    expect(adapter!.kind).toBe('cat');
    expect(scene.children).toContain(adapter!.root);

    coordinator.dispose();
  });

  it('integrates frame-driven HeixiuEffect portal peak with strict dispose-before-mount and multi-source auto lock', async () => {
    const scene = new THREE.Scene();
    const heixiu = new HeixiuEffect({ transitionDurationSec: 0.4 });
    scene.add(heixiu.group);

    const log: string[] = [];
    const coordinator = new FormCoordinator({
      scene,
      heixiu,
      fetchBuffer: async (form) => {
        log.push(`fetch:${form}`);
        return new ArrayBuffer(8);
      },
      loadAdapter: async (form) => {
        log.push(`mount:${form}`);
        return createFakeAdapter(form, log);
      },
    });

    // Initial cat mount via portal
    const initPromise = coordinator.forceSwitch('cat');
    await flushMicrotasks();
    heixiu.update(0.1);
    heixiu.update(0.1);
    await flushMicrotasks();
    heixiu.update(0.1);
    heixiu.update(0.1);
    await initPromise;
    expect(coordinator.getActiveForm()).toBe('cat');
    log.length = 0;

    // Multiple active sources lock humanoid form until ALL sources clear
    coordinator.notifyInteractionActive('chat', true);
    coordinator.notifyInteractionActive('crush', true);
    await flushMicrotasks();

    // Closing phase: half duration = 0.2s -> at 0.1s old cat must STILL be mounted
    heixiu.update(0.1);
    await flushMicrotasks();
    expect(log).toEqual(['fetch:humanoid_black']);
    expect(coordinator.getActiveForm()).toBe('cat');

    // Reach portal peak at 0.2s -> disposes cat then mounts humanoid_black
    heixiu.update(0.1);
    await flushMicrotasks();
    expect(log).toEqual([
      'fetch:humanoid_black',
      'dispose:cat',
      'mount:humanoid_black',
    ]);
    expect(coordinator.getActiveForm()).toBe('humanoid_black');

    // Finish portal opening
    heixiu.update(0.1);
    heixiu.update(0.1);
    await flushMicrotasks();
    expect(heixiu.isTransitionActive()).toBe(false);

    // Clearing only 'chat' leaves 'crush' active, so 60s ticks do NOT start cooldown
    coordinator.notifyInteractionActive('chat', false);
    coordinator.tick(60);
    await flushMicrotasks();
    expect(coordinator.getActiveForm()).toBe('humanoid_black');

    // Clearing final source 'crush' starts 45s cooldown cleanly
    coordinator.notifyInteractionActive('crush', false);
    coordinator.tick(44);
    await flushMicrotasks();
    expect(coordinator.getActiveForm()).toBe('humanoid_black');

    coordinator.tick(1);
    await flushMicrotasks();
    heixiu.update(0.1);
    heixiu.update(0.1);
    await flushMicrotasks();
    heixiu.update(0.1);
    heixiu.update(0.1);
    await flushMicrotasks();
    expect(coordinator.getActiveForm()).toBe('cat');

    coordinator.dispose();
    heixiu.dispose();
  });

  it('uses default fetch + loadCatRig/loadVrmRig routes and falls back cleanly on 404/corrupt HTTP responses', async () => {
    const fetchSpy = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === '/models/xiaohei-black.vrm') {
        return {
          ok: true,
          status: 200,
          arrayBuffer: async () => new ArrayBuffer(16), // corrupt VRM bytes
        } as unknown as Response;
      }
      return {
        ok: false,
        status: 404,
        arrayBuffer: async () => new ArrayBuffer(0),
      } as unknown as Response;
    });
    vi.stubGlobal('fetch', fetchSpy);

    const scene = new THREE.Scene();
    const coordinator = new FormCoordinator({ scene });

    // 404 on /models/xiaohei-cat.glb falls back cleanly to procedural cat rig
    await coordinator.forceSwitch('cat');
    expect(fetchSpy).toHaveBeenCalledWith('/models/xiaohei-cat.glb');
    expect(coordinator.getActiveForm()).toBe('cat');
    expect(coordinator.getAdapter()?.kind).toBe('cat');

    // Corrupt /models/xiaohei-black.vrm falls back cleanly to cat without rejection
    await expect(coordinator.forceSwitch('humanoid_black')).resolves.toBeUndefined();
    expect(fetchSpy).toHaveBeenCalledWith('/models/xiaohei-black.vrm');
    expect(coordinator.getActiveForm()).toBe('cat');
    expect(coordinator.getAdapter()?.kind).toBe('cat');

    // 404 on /models/xiaohei-white.vrm keeps cat intact
    await expect(coordinator.forceSwitch('humanoid_white')).resolves.toBeUndefined();
    expect(fetchSpy).toHaveBeenCalledWith('/models/xiaohei-white.vrm');
    expect(coordinator.getActiveForm()).toBe('cat');
    expect(coordinator.getAdapter()?.kind).toBe('cat');

    coordinator.dispose();
  });

  it('resolves forceSwitch immediately without calling heixiu.update when isRenderingPaused returns true', async () => {
    const scene = new THREE.Scene();
    const heixiu = new HeixiuEffect({ transitionDurationSec: 0.42 });
    const updateSpy = vi.spyOn(heixiu, 'update');
    scene.add(heixiu.group);

    const log: string[] = [];
    let paused = false;
    const coordinator = new FormCoordinator({
      scene,
      heixiu,
      isRenderingPaused: () => paused,
      fetchBuffer: async () => new ArrayBuffer(8),
      loadAdapter: async (form) => createFakeAdapter(form, log),
    });

    // Initial cat mount when paused: must resolve immediately without any heixiu.update(dt)
    paused = true;
    await coordinator.forceSwitch('cat');
    expect(coordinator.getActiveForm()).toBe('cat');
    expect(updateSpy).not.toHaveBeenCalled();

    // Switching cat -> humanoid_black while paused (e.g. Tray switch while hidden) must not hang
    await coordinator.forceSwitch('humanoid_black');
    expect(coordinator.getActiveForm()).toBe('humanoid_black');
    expect(log).toContain('dispose:cat');
    expect(updateSpy).not.toHaveBeenCalled();
    expect(heixiu.isTransitionActive()).toBe(false);

    coordinator.dispose();
    heixiu.dispose();
  }, 500);
});
