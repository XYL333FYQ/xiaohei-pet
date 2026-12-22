import * as THREE from 'three';
import type { HumanoidVariant, PetRigAdapter } from '../types/protocol';
import { getVrmaClip } from './animationRegistry';
import type { HeixiuEffect } from './heixiuEffect';
import { disposeObject3DTree } from './rigAdapter';
import { loadVrmRig } from './vrmRig';
import {
  clearCustomVrmaCache,
  loadCustomVrmaAnimation,
  loadVrmaAnimation,
} from './vrmaLoader';

let chairBytes: Promise<ArrayBuffer | undefined> | undefined;
function fetchChair(): Promise<ArrayBuffer | undefined> {
  chairBytes ??= fetch('/models/xiaohei-chair.glb')
    .then(response => response.ok ? response.arrayBuffer() : undefined)
    .catch(() => undefined);
  return chairBytes;
}

const MODEL_URLS: Record<HumanoidVariant, string> = {
  black: '/models/xiaohei-black.vrm',
  white: '/models/xiaohei-white.vrm',
};

async function fetchModel(variant: HumanoidVariant, signal: AbortSignal): Promise<ArrayBuffer> {
  const response = await fetch(MODEL_URLS[variant], { signal });
  if (!response.ok) throw new Error(`Model request failed (HTTP ${response.status})`);
  return response.arrayBuffer();
}

interface FormCoordinatorDeps {
  scene?: THREE.Object3D;
  heixiu?: Pick<HeixiuEffect, 'playPortalTransition' | 'isTransitionActive'> &
    Partial<Pick<HeixiuEffect, 'playTransformTransition'>>;
  isRenderingPaused?: () => boolean;
  fetchBuffer?: typeof fetchModel;
  loadAdapter?: (variant: HumanoidVariant, buffer: ArrayBuffer) => Promise<PetRigAdapter>;
  onVariantChanged?: (variant: HumanoidVariant) => void;
}

/** A small standing figure keeps the pet clickable while its VRM is unavailable. */
function makePlaceholder(variant: HumanoidVariant): PetRigAdapter {
  const root = new THREE.Group();
  root.name = 'humanoid-placeholder';
  const sphere = new THREE.SphereGeometry(1, 12, 10);
  const hair = new THREE.MeshBasicMaterial({ color: variant === 'black' ? 0x282632 : 0xe7e6f0 });
  const skin = new THREE.MeshBasicMaterial({ color: 0xffdcc9 });
  const clothes = new THREE.MeshBasicMaterial({ color: 0x53736c });
  function part(mat: THREE.Material, x: number, y: number, w: number, h: number, z = 0) {
    const mesh = new THREE.Mesh(sphere, mat);
    mesh.position.set(x, y, z);
    mesh.scale.set(w, h, w * 0.8);
    root.add(mesh);
  }
  part(clothes, 0, 0.50, 0.14, 0.20);
  part(skin, 0, 0.77, 0.16, 0.16, 0.02);
  part(hair, 0, 0.86, 0.17, 0.12);
  for (const side of [-1, 1]) {
    part(clothes, side * 0.15, 0.49, 0.046, 0.13);
    part(hair, side * 0.07, 0.19, 0.06, 0.19);
    part(hair, side * 0.06, 0.77, 0.018, 0.022, 0.14);
  }
  return {
    kind: 'humanoid', root,
    update() {}, setBaseAnim() {}, applyPose() {}, setGazeTarget() {}, setSpeechActive() {},
    getWorldBounds: () => new THREE.Box3().setFromObject(root),
    dispose: () => { disposeObject3DTree(root); },
  };
}

/** Fetches can overlap. Decoding and mounting run serially to limit VRM memory use. */
export class FormCoordinator {
  private active: { variant: HumanoidVariant; adapter: PetRigAdapter; placeholder: boolean } | null = null;
  private pending: { variant: HumanoidVariant; abort: AbortController; done: Promise<void> } | null = null;
  private decoding: Promise<void> = Promise.resolve();
  private disposed = false;

  constructor(private readonly deps: FormCoordinatorDeps = {}) {}

  getVariant(): HumanoidVariant | null {
    return this.active?.variant ?? null;
  }

  getAdapter(): PetRigAdapter | null {
    return this.active?.adapter ?? null;
  }

  /** 热更新自定义动作列表后清理底层二进制与 AnimationClip 缓存，确保立即重加载生效。 */
  invalidateCustomClips(clipIds?: readonly string[]): void {
    clearCustomVrmaCache(clipIds);
    this.active?.adapter.invalidateClips?.(clipIds);
  }

  private detach(): void {
    const previous = this.active;
    this.active = null;
    if (previous) {
      previous.adapter.root.removeFromParent();
      previous.adapter.dispose();
    }
  }

  setVariant(variant: HumanoidVariant): Promise<void> {
    if (this.disposed) return Promise.resolve();
    if (this.pending?.variant === variant) return this.pending.done;
    this.pending?.abort.abort();
    this.pending = null;
    if (this.active?.variant === variant && !this.active.placeholder) return Promise.resolve();

    const abort = new AbortController();
    const done = this.switchTo(variant, abort.signal).finally(() => {
      if (this.pending?.abort === abort) this.pending = null;
    });
    this.pending = { variant, abort, done };
    return done;
  }

  private async switchTo(variant: HumanoidVariant, signal: AbortSignal): Promise<void> {
    let buffer: ArrayBuffer | undefined;
    try {
      buffer = await (this.deps.fetchBuffer ?? fetchModel)(variant, signal);
    } catch (error) {
      if (!signal.aborted) console.warn(`Could not fetch ${variant} VRM`, error);
    }
    if (signal.aborted) return;

    const mount = this.decoding.then(async () => {
      if (signal.aborted) return;
      let adapter: PetRigAdapter | undefined;
      if (buffer) {
        try {
          if (this.deps.loadAdapter) {
            adapter = await this.deps.loadAdapter(variant, buffer);
          } else {
            adapter = await loadVrmRig(buffer, variant, {
              chairBuffer: await fetchChair(),
              loadVrma: (clipId) => {
                const def = getVrmaClip(clipId);
                if (!def) return Promise.resolve(null);
                return def.sourceKind === 'custom'
                  ? loadCustomVrmaAnimation(clipId)
                  : loadVrmaAnimation(def.url);
              },
            });
          }
        } catch (error) {
          if (!signal.aborted) console.warn(`Could not decode ${variant} VRM`, error);
        } finally {
          buffer = undefined;
        }
      }
      if (signal.aborted || this.disposed) {
        adapter?.dispose();
        return;
      }

      const mountResolved = () => {
        // 变身特效演到一半时用户又切回去了（或窗口关了）：刚解码的这个不再上场
        if (signal.aborted || this.disposed) {
          adapter?.dispose();
          return;
        }
        this.detach();
        this.active = {
          variant,
          adapter: adapter ?? makePlaceholder(variant),
          placeholder: !adapter,
        };
        this.deps.scene?.add(this.active.adapter.root);
        this.deps.onVariantChanged?.(variant);
      };

      const { heixiu } = this.deps;
      if (
        this.active &&
        heixiu &&
        !heixiu.isTransitionActive() &&
        !this.deps.isRenderingPaused?.()
      ) {
        if (typeof heixiu.playTransformTransition === 'function') {
          await heixiu.playTransformTransition(mountResolved, {
            toVariant: variant,
            onScale: (scale, spinY) => {
              const root = this.active?.adapter.root;
              if (!root) return;
              root.scale.setScalar(scale);
              root.rotation.y = spinY;
            },
          });
          if (this.active?.adapter.root) {
            this.active.adapter.root.scale.setScalar(1);
            this.active.adapter.root.rotation.y = 0;
          }
        } else {
          await heixiu.playPortalTransition(mountResolved);
        }
      } else {
        mountResolved();
      }
    });
    this.decoding = mount.catch(() => {});
    await mount;
  }

  dispose(): void {
    this.disposed = true;
    this.pending?.abort.abort();
    this.pending = null;
    this.detach();
  }
}
