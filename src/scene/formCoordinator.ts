import type * as THREE from 'three';
import type {
  ActiveForm,
  FormMode,
  HumanoidVariant,
  PetRigAdapter,
} from '../types/protocol';
import { loadCatRig } from './catRig';
import { loadVrmRig } from './vrmRig';
import type { HeixiuEffect } from './heixiuEffect';

export const FORM_MODEL_URLS: Record<ActiveForm, string> = {
  cat: '/models/xiaohei-cat.glb',
  humanoid_black: '/models/xiaohei-black.vrm',
  humanoid_white: '/models/xiaohei-white.vrm',
};

const DEFAULT_COOLDOWN_SEC = 45;

export interface FormCoordinatorDeps {
  scene?: THREE.Object3D;
  heixiu?: Pick<HeixiuEffect, 'playPortalTransition'>;
  fetchBuffer?: (form: ActiveForm) => Promise<ArrayBuffer | undefined>;
  loadAdapter?: (form: ActiveForm, buffer?: ArrayBuffer) => Promise<PetRigAdapter>;
  onFormChanged?: (form: ActiveForm) => void;
  isRenderingPaused?: () => boolean;
}

async function defaultFetchBuffer(form: ActiveForm): Promise<ArrayBuffer | undefined> {
  const url = FORM_MODEL_URLS[form];
  try {
    const response = await fetch(url);
    if (!response.ok) {
      if (form === 'cat') {
        return undefined;
      }
      throw new Error(`Failed to fetch model "${url}": HTTP ${response.status}`);
    }
    return await response.arrayBuffer();
  } catch (err) {
    if (form === 'cat') {
      return undefined;
    }
    throw err;
  }
}

async function defaultLoadAdapter(
  form: ActiveForm,
  buffer?: ArrayBuffer
): Promise<PetRigAdapter> {
  if (form === 'cat') {
    return loadCatRig(buffer);
  }
  if (!buffer || buffer.byteLength === 0) {
    throw new Error(`Missing model buffer for humanoid form "${form}"`);
  }
  const variant: HumanoidVariant = form === 'humanoid_white' ? 'white' : 'black';
  return loadVrmRig(buffer, variant);
}

/**
 * Coordinates single-active dual-form transitions (cat <-> humanoid_black / humanoid_white)
 * with raw ArrayBuffer prefetching, switchToken race cancellation, strict dispose-before-mount,
 * auto-mode cooldown hysteresis, and safe fallback to cat on corrupt VRM assets.
 */
export class FormCoordinator {
  private readonly scene?: THREE.Object3D;
  private readonly heixiu: Pick<HeixiuEffect, 'playPortalTransition'>;
  private readonly fetchBuffer: (form: ActiveForm) => Promise<ArrayBuffer | undefined>;
  private readonly loadAdapter: (
    form: ActiveForm,
    buffer?: ArrayBuffer
  ) => Promise<PetRigAdapter>;
  private readonly onFormChanged?: (form: ActiveForm) => void;
  private readonly isRenderingPaused?: () => boolean;

  private activeForm: ActiveForm = 'cat';
  private activeAdapter: PetRigAdapter | null = null;
  private mode: FormMode = 'auto';
  private variant: HumanoidVariant = 'black';
  private cooldownSec = DEFAULT_COOLDOWN_SEC;

  private readonly activeSources = new Set<string>();
  private cooldownElapsed = 0;
  private switchToken = 0;
  private pendingTarget: ActiveForm | null = null;
  private returningToCat = false;
  private mountQueue: Promise<void> = Promise.resolve();
  private disposed = false;

  constructor(deps?: FormCoordinatorDeps) {
    this.scene = deps?.scene;
    this.heixiu = deps?.heixiu ?? {
      playPortalTransition: async (midCallback) => {
        await midCallback();
      },
    };
    this.fetchBuffer = deps?.fetchBuffer ?? defaultFetchBuffer;
    this.loadAdapter = deps?.loadAdapter ?? defaultLoadAdapter;
    this.onFormChanged = deps?.onFormChanged;
    this.isRenderingPaused = deps?.isRenderingPaused;
  }

  private runPortalTransition(midCallback: () => Promise<void>): Promise<void> {
    if (this.isRenderingPaused?.()) {
      return this.heixiu.playPortalTransition(midCallback, {
        transitionDurationSec: 0,
      });
    }
    return this.heixiu.playPortalTransition(midCallback);
  }

  private getHumanoidTarget(): ActiveForm {
    return this.variant === 'white' ? 'humanoid_white' : 'humanoid_black';
  }

  private isStale(token: number): boolean {
    return this.disposed || token !== this.switchToken;
  }

  private detachAndDisposeCurrent(): void {
    const prev = this.activeAdapter;
    if (!prev) {
      return;
    }
    this.activeAdapter = null;
    prev.root.removeFromParent();
    prev.dispose();
  }

  private mountAdapter(form: ActiveForm, adapter: PetRigAdapter): void {
    if (this.scene) {
      this.scene.add(adapter.root);
    }
    this.activeAdapter = adapter;
    this.activeForm = form;
    this.onFormChanged?.(form);
  }

  private async runSerializedMount(fn: () => Promise<void>): Promise<void> {
    const prev = this.mountQueue;
    let release!: () => void;
    this.mountQueue = new Promise<void>((res) => {
      release = res;
    });
    await prev;
    try {
      await fn();
    } finally {
      release();
    }
  }

  private async mountCatFallback(token: number): Promise<void> {
    if (this.isStale(token)) {
      return;
    }

    let catBuffer: ArrayBuffer | undefined;
    try {
      catBuffer = await this.fetchBuffer('cat');
    } catch {
      catBuffer = undefined;
    }

    if (this.isStale(token)) {
      return;
    }

    let catAdapter: PetRigAdapter;
    try {
      catAdapter = await this.loadAdapter('cat', catBuffer);
    } catch {
      try {
        catAdapter = await this.loadAdapter('cat', undefined);
      } catch {
        catAdapter = await loadCatRig(undefined);
      }
    }

    if (this.isStale(token)) {
      catAdapter.dispose();
      return;
    }

    this.mountAdapter('cat', catAdapter);
  }

  private async recoverCatInsidePortal(token: number): Promise<void> {
    if (this.isStale(token)) {
      return;
    }
    await this.runPortalTransition(async () => {
      await this.runSerializedMount(async () => {
        if (this.isStale(token)) {
          return;
        }
        this.detachAndDisposeCurrent();
        await this.mountCatFallback(token);
      });
    });
  }

  private async performSwitch(target: ActiveForm, token: number): Promise<void> {
    let buffer: ArrayBuffer | undefined;
    try {
      buffer = await this.fetchBuffer(target);
    } catch {
      if (this.isStale(token)) {
        return;
      }
      if (target !== 'cat' && this.activeForm === 'cat' && this.activeAdapter !== null) {
        return;
      }
      await this.recoverCatInsidePortal(token);
      return;
    }

    if (this.isStale(token)) {
      return;
    }

    await this.runPortalTransition(async () => {
      await this.runSerializedMount(async () => {
        if (this.isStale(token)) {
          return;
        }

        // Strict single-active invariant: detach and dispose previous model before loading next.
        this.detachAndDisposeCurrent();

        let nextAdapter: PetRigAdapter;
        try {
          nextAdapter = await this.loadAdapter(target, buffer);
        } catch {
          if (this.isStale(token)) {
            return;
          }
          await this.mountCatFallback(token);
          return;
        }

        if (this.isStale(token)) {
          nextAdapter.dispose();
          return;
        }

        this.mountAdapter(target, nextAdapter);
      });
    });
  }

  getActiveForm(): ActiveForm {
    return this.activeForm;
  }

  getAdapter(): PetRigAdapter | null {
    return this.activeAdapter;
  }

  async setSettings(
    mode: FormMode,
    variant: HumanoidVariant,
    cooldownSec: number
  ): Promise<void> {
    if (this.disposed) {
      return;
    }

    const prevMode = this.mode;
    this.mode = mode;
    this.variant = variant;
    if (Number.isFinite(cooldownSec) && cooldownSec >= 0) {
      this.cooldownSec = cooldownSec;
    }

    if (mode === 'cat_only') {
      this.cooldownElapsed = 0;
      this.returningToCat = false;
      await this.forceSwitch('cat');
      return;
    }

    const humanoidTarget = this.getHumanoidTarget();
    if (mode === 'humanoid_only') {
      this.cooldownElapsed = 0;
      this.returningToCat = false;
      await this.forceSwitch(humanoidTarget);
      return;
    }

    // mode === 'auto'
    if (this.activeSources.size > 0) {
      this.cooldownElapsed = 0;
      this.returningToCat = false;
      await this.forceSwitch(humanoidTarget);
      return;
    }

    if (this.activeAdapter === null || prevMode === 'humanoid_only') {
      this.cooldownElapsed = 0;
      this.returningToCat = false;
      await this.forceSwitch('cat');
      return;
    }

    if (this.activeForm !== 'cat' && this.activeForm !== humanoidTarget) {
      await this.forceSwitch(humanoidTarget);
      return;
    }

    if (this.pendingTarget !== null && this.pendingTarget !== 'cat') {
      await this.forceSwitch('cat');
    }
  }

  notifyInteractionActive(source: string, active: boolean): void {
    if (this.disposed) {
      return;
    }

    if (active) {
      this.activeSources.add(source);
      this.cooldownElapsed = 0;
      this.returningToCat = false;

      if (this.mode === 'auto') {
        const target = this.getHumanoidTarget();
        const needsSwitch =
          this.activeAdapter === null ||
          (this.pendingTarget !== null
            ? this.pendingTarget !== target
            : this.activeForm !== target);
        if (needsSwitch) {
          void this.forceSwitch(target);
        }
      }
      return;
    }

    const removed = this.activeSources.delete(source);
    if (removed && this.activeSources.size === 0) {
      this.cooldownElapsed = 0;
    }
  }

  tick(dt: number): void {
    if (
      this.disposed ||
      !Number.isFinite(dt) ||
      dt <= 0 ||
      this.mode !== 'auto' ||
      this.activeSources.size > 0 ||
      this.activeForm === 'cat' ||
      this.pendingTarget !== null ||
      this.returningToCat
    ) {
      return;
    }

    this.cooldownElapsed += dt;
    if (this.cooldownElapsed + 1e-9 >= this.cooldownSec) {
      this.returningToCat = true;
      this.cooldownElapsed = 0;
      void this.forceSwitch('cat');
    }
  }

  async forceSwitch(target: ActiveForm): Promise<void> {
    if (this.disposed) {
      return;
    }

    // Unconditionally invalidate any earlier in-flight switch even when returning to mounted activeForm.
    const myToken = ++this.switchToken;

    if (this.activeForm === target && this.activeAdapter !== null) {
      this.pendingTarget = null;
      this.returningToCat = false;
      return;
    }

    this.pendingTarget = target;
    try {
      await this.performSwitch(target, myToken);
    } finally {
      if (myToken === this.switchToken) {
        this.pendingTarget = null;
        this.returningToCat = false;
      }
    }
  }

  dispose(): void {
    if (this.disposed) {
      return;
    }
    this.disposed = true;
    this.switchToken += 1;
    this.pendingTarget = null;
    this.returningToCat = false;
    this.cooldownElapsed = 0;
    this.activeSources.clear();
    this.detachAndDisposeCurrent();
  }
}
