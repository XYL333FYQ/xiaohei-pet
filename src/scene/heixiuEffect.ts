import * as THREE from 'three';

export interface HeixiuEffectOptions {
  transitionDurationSec?: number;
  orbitRadius?: number;
}

export interface PortalTransitionOptions {
  transitionDurationSec?: number;
}

const MAX_HEIXIU_COUNT = 3;
const DEFAULT_TRANSITION_DURATION_SEC = 0.45;
const DEFAULT_ORBIT_RADIUS = 0.42;
const MAX_FRAME_DT = 0.1;

const BODY_COLOR = 0x0b0b0b;
const OUTLINE_COLOR = 0x231815;
const EYE_COLOR = 0xfffde6;
const PORTAL_VOID_COLOR = 0x0b0b0b;
const PORTAL_RING_COLOR = 0x8cf5d8;
const SIGN_CARD_COLOR = 0xfffde6;
const SIGN_BORDER_COLOR = 0x231815;

interface PortalTransitionState {
  phase: 'closing' | 'mid' | 'opening';
  elapsed: number;
  halfDuration: number;
  midCallback: () => Promise<void> | void;
  resolve: () => void;
  reject: (err: unknown) => void;
  settled: boolean;
}

/**
 * Pure Three.js Heixiu companion orbs, overhead signboard, and space portal transition effect.
 */
export class HeixiuEffect {
  readonly group: THREE.Group;

  private readonly defaultTransitionDurationSec: number;
  private readonly orbitRadius: number;
  private readonly geometries: THREE.BufferGeometry[] = [];
  private readonly materials: THREE.Material[] = [];

  private readonly companions: THREE.Group[] = [];
  private readonly signGroup: THREE.Group;
  private readonly signCardMat: THREE.MeshBasicMaterial;
  private signTexture?: THREE.CanvasTexture;
  private readonly portalGroup: THREE.Group;
  private readonly portalVoidMat: THREE.MeshBasicMaterial;
  private readonly portalRingMat: THREE.MeshBasicMaterial;
  private readonly portalOuterMat: THREE.MeshBasicMaterial;
  private readonly portalRingMesh: THREE.Mesh;
  private readonly portalOuterMesh: THREE.Mesh;

  private count = 0;
  private signText: string | undefined;
  private orbitTime = 0;
  private portalRunId = 0;
  private activeTransition: PortalTransitionState | null = null;
  private disposed = false;

  constructor(options?: HeixiuEffectOptions) {
    this.defaultTransitionDurationSec =
      options?.transitionDurationSec !== undefined &&
      Number.isFinite(options.transitionDurationSec)
        ? Math.max(0, options.transitionDurationSec)
        : DEFAULT_TRANSITION_DURATION_SEC;

    this.orbitRadius =
      options?.orbitRadius !== undefined &&
      Number.isFinite(options.orbitRadius) &&
      options.orbitRadius > 0
        ? options.orbitRadius
        : DEFAULT_ORBIT_RADIUS;

    this.group = new THREE.Group();
    this.group.name = 'heixiu-effect';

    const bodyMat = this.trackMat(
      new THREE.MeshBasicMaterial({ color: BODY_COLOR })
    );
    const outlineMat = this.trackMat(
      new THREE.MeshBasicMaterial({ color: OUTLINE_COLOR, side: THREE.BackSide })
    );
    const eyeMat = this.trackMat(
      new THREE.MeshBasicMaterial({ color: EYE_COLOR, side: THREE.DoubleSide })
    );

    const bodyGeom = this.trackGeom(new THREE.SphereGeometry(0.055, 14, 12));
    const outlineGeom = this.trackGeom(new THREE.SphereGeometry(0.062, 14, 12));
    const eyeGeom = this.trackGeom(new THREE.CircleGeometry(0.013, 12));
    const nubGeom = this.trackGeom(new THREE.ConeGeometry(0.014, 0.032, 6));

    for (let i = 0; i < MAX_HEIXIU_COUNT; i++) {
      const companion = new THREE.Group();
      companion.name = `heixiu-orb-${i}`;
      companion.visible = false;

      const body = new THREE.Mesh(bodyGeom, bodyMat);
      body.name = `heixiu-body-${i}`;
      const outline = new THREE.Mesh(outlineGeom, outlineMat);
      outline.name = `heixiu-outline-${i}`;

      const eyeL = new THREE.Mesh(eyeGeom, eyeMat);
      eyeL.name = `heixiu-eye-l-${i}`;
      eyeL.position.set(-0.02, 0.008, 0.053);

      const eyeR = new THREE.Mesh(eyeGeom, eyeMat);
      eyeR.name = `heixiu-eye-r-${i}`;
      eyeR.position.set(0.02, 0.008, 0.053);

      const nub = new THREE.Mesh(nubGeom, bodyMat);
      nub.name = `heixiu-nub-${i}`;
      nub.position.set(0, 0.058, 0);

      companion.add(body, outline, eyeL, eyeR, nub);
      this.companions.push(companion);
      this.group.add(companion);
    }

    // Text is drawn only when the placard changes.
    this.signCardMat = this.trackMat(
      new THREE.MeshBasicMaterial({ color: SIGN_CARD_COLOR, side: THREE.DoubleSide })
    );
    const signBorderMat = this.trackMat(
      new THREE.MeshBasicMaterial({ color: SIGN_BORDER_COLOR, side: THREE.DoubleSide })
    );

    this.signGroup = new THREE.Group();
    this.signGroup.name = 'heixiu-signboard';
    this.signGroup.visible = false;

    const borderMesh = new THREE.Mesh(
      this.trackGeom(new THREE.PlaneGeometry(0.49, 0.14)),
      signBorderMat
    );
    const cardMesh = new THREE.Mesh(
      this.trackGeom(new THREE.PlaneGeometry(0.47, 0.12)),
      this.signCardMat
    );
    cardMesh.position.z = 0.002;

    const stick = new THREE.Mesh(
      this.trackGeom(new THREE.PlaneGeometry(0.016, 0.075)),
      signBorderMat
    );
    stick.position.set(0, -0.105, 0);

    this.signGroup.add(borderMesh, cardMesh, stick);
    this.group.add(this.signGroup);

    // Space portal mask + concentric animated rings
    this.portalVoidMat = this.trackMat(
      new THREE.MeshBasicMaterial({
        color: PORTAL_VOID_COLOR,
        transparent: true,
        opacity: 0,
        side: THREE.DoubleSide,
        depthWrite: false,
      })
    );
    this.portalRingMat = this.trackMat(
      new THREE.MeshBasicMaterial({
        color: PORTAL_RING_COLOR,
        transparent: true,
        opacity: 0,
        side: THREE.DoubleSide,
        depthWrite: false,
      })
    );
    this.portalOuterMat = this.trackMat(
      new THREE.MeshBasicMaterial({
        color: PORTAL_VOID_COLOR,
        transparent: true,
        opacity: 0,
        side: THREE.DoubleSide,
        depthWrite: false,
      })
    );

    const voidGeom = this.trackGeom(new THREE.CircleGeometry(0.54, 32));
    const ringGeom = this.trackGeom(new THREE.RingGeometry(0.50, 0.58, 32));
    const outerGeom = this.trackGeom(new THREE.RingGeometry(0.60, 0.64, 32));

    const voidMesh = new THREE.Mesh(voidGeom, this.portalVoidMat);
    voidMesh.name = 'heixiu-portal-void';
    voidMesh.renderOrder = 8;

    this.portalRingMesh = new THREE.Mesh(ringGeom, this.portalRingMat);
    this.portalRingMesh.name = 'heixiu-portal-ring';
    this.portalRingMesh.position.z = 0.005;
    this.portalRingMesh.renderOrder = 9;

    this.portalOuterMesh = new THREE.Mesh(outerGeom, this.portalOuterMat);
    this.portalOuterMesh.name = 'heixiu-portal-outer';
    this.portalOuterMesh.position.z = 0.01;
    this.portalOuterMesh.renderOrder = 10;

    this.portalGroup = new THREE.Group();
    this.portalGroup.name = 'heixiu-portal';
    this.portalGroup.position.set(0, 0.48, 0.18);
    this.portalGroup.visible = false;
    this.portalGroup.scale.setScalar(0.001);
    this.portalGroup.add(voidMesh, this.portalRingMesh, this.portalOuterMesh);
    this.group.add(this.portalGroup);

    this.layoutCompanions();
  }

  private trackGeom<T extends THREE.BufferGeometry>(geom: T): T {
    this.geometries.push(geom);
    return geom;
  }

  private trackMat<T extends THREE.Material>(mat: T): T {
    this.materials.push(mat);
    return mat;
  }

  private layoutCompanions(): void {
    const activeCount = this.count;
    for (let i = 0; i < this.companions.length; i++) {
      const companion = this.companions[i];
      if (i < activeCount) {
        companion.visible = true;
        const angle = this.orbitTime * 1.45 + (i * Math.PI * 2) / Math.max(1, activeCount);
        const x = Math.cos(angle) * this.orbitRadius;
        const z = Math.sin(angle) * this.orbitRadius * 0.55;
        const y = 0.45 + Math.sin(this.orbitTime * 2.8 + i * 2.1) * 0.05;
        companion.position.set(x, y, z);
        companion.rotation.y = Math.sin(this.orbitTime * 1.2 + i) * 0.15;
      } else {
        companion.visible = false;
      }
    }

    if (this.signText !== undefined) {
      this.signGroup.visible = true;
      if (activeCount > 0) {
        const anchor = this.companions[0].position;
        this.signGroup.position.set(anchor.x, anchor.y + 0.19, anchor.z + 0.02);
      } else {
        this.signGroup.position.set(0, 1.1, 0.12);
      }
    } else {
      this.signGroup.visible = false;
    }
  }

  private applyPortalVisual(progress: number): void {
    const clamped = Math.min(Math.max(progress, 0), 1);
    const scale = 0.04 + clamped * 1.06;
    this.portalGroup.visible = clamped > 0;
    this.portalGroup.scale.setScalar(scale);
    this.portalVoidMat.opacity = clamped * 0.96;
    this.portalRingMat.opacity = clamped * 0.92;
    this.portalOuterMat.opacity = clamped * 0.85;
  }

  private resetPortalVisual(): void {
    this.portalGroup.visible = false;
    this.portalGroup.scale.setScalar(0.001);
    this.portalVoidMat.opacity = 0;
    this.portalRingMat.opacity = 0;
    this.portalOuterMat.opacity = 0;
  }

  private cancelActivePortalState(): void {
    this.portalRunId += 1;
    const prev = this.activeTransition;
    if (!prev) {
      return;
    }
    this.activeTransition = null;
    this.resetPortalVisual();
    if (!prev.settled) {
      prev.settled = true;
      prev.resolve();
    }
  }

  private async runMidCallback(state: PortalTransitionState): Promise<void> {
    try {
      await state.midCallback();
      if (this.disposed || this.activeTransition !== state || state.settled) {
        return;
      }
      state.phase = 'opening';
      state.elapsed = 0;
    } catch (err) {
      if (this.activeTransition === state) {
        this.activeTransition = null;
        this.resetPortalVisual();
      }
      if (!state.settled) {
        state.settled = true;
        state.reject(err);
      }
    }
  }

  setCount(n: number): void {
    if (this.disposed) {
      return;
    }
    const safe = Number.isFinite(n) ? Math.round(n) : 0;
    this.count = Math.min(Math.max(safe, 0), MAX_HEIXIU_COUNT);
    this.layoutCompanions();
  }

  getCount(): number {
    return this.count;
  }

  setSignText(text?: string): void {
    if (this.disposed) {
      return;
    }
    const label = typeof text === 'string' ? Array.from(text.trim()).slice(0, 12).join('') : '';
    if (this.signText === (label || undefined)) return;
    this.signText = label || undefined;
    if (label && typeof CanvasRenderingContext2D !== 'undefined') {
      const canvas = this.signTexture?.image ?? document.createElement('canvas');
      canvas.width = 512;
      canvas.height = 128;
      const ctx = canvas.getContext('2d');
      if (ctx) {
        ctx.fillStyle = '#fffde6';
        ctx.fillRect(0, 0, canvas.width, canvas.height);
        ctx.fillStyle = '#231815';
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        ctx.font = 'bold 78px "Microsoft YaHei", system-ui, sans-serif';
        ctx.fillText(label, 256, 66, 488);
        if (!this.signTexture) {
          this.signTexture = new THREE.CanvasTexture(canvas);
          this.signTexture.colorSpace = THREE.SRGBColorSpace;
          this.signCardMat.color.set(0xffffff);
          this.signCardMat.map = this.signTexture;
          this.signCardMat.needsUpdate = true;
        }
        this.signTexture.needsUpdate = true;
      }
    }
    this.layoutCompanions();
  }

  getSignText(): string | undefined {
    return this.signText;
  }

  isTransitionActive(): boolean {
    return this.activeTransition !== null;
  }

  async playPortalTransition(
    midCallback: () => Promise<void> | void,
    options?: PortalTransitionOptions
  ): Promise<void> {
    if (this.disposed) {
      return;
    }

    this.cancelActivePortalState();
    const myRunId = ++this.portalRunId;

    const durationSec =
      options?.transitionDurationSec !== undefined
        ? options.transitionDurationSec
        : this.defaultTransitionDurationSec;

    if (!Number.isFinite(durationSec) || durationSec <= 0) {
      this.applyPortalVisual(1);
      try {
        await midCallback();
      } finally {
        if (!this.disposed && myRunId === this.portalRunId) {
          this.resetPortalVisual();
        }
      }
      return;
    }

    return new Promise<void>((resolve, reject) => {
      const state: PortalTransitionState = {
        phase: 'closing',
        elapsed: 0,
        halfDuration: durationSec * 0.5,
        midCallback,
        resolve,
        reject,
        settled: false,
      };
      this.activeTransition = state;
      this.applyPortalVisual(0.05);
    });
  }

  update(dt: number): void {
    if (this.disposed || !Number.isFinite(dt) || dt <= 0) {
      return;
    }

    const safeDt = Math.min(dt, MAX_FRAME_DT);
    this.orbitTime += safeDt;
    this.layoutCompanions();

    const state = this.activeTransition;
    if (!state) {
      return;
    }

    this.portalRingMesh.rotation.z += safeDt * 3.2;
    this.portalOuterMesh.rotation.z -= safeDt * 2.1;

    if (state.phase === 'closing') {
      state.elapsed += safeDt;
      const progress = Math.min(1, state.elapsed / state.halfDuration);
      this.applyPortalVisual(progress);

      if (state.elapsed + 1e-6 >= state.halfDuration) {
        state.phase = 'mid';
        state.elapsed = 0;
        this.applyPortalVisual(1);
        void this.runMidCallback(state);
      }
      return;
    }

    if (state.phase === 'opening') {
      state.elapsed += safeDt;
      const progress = Math.max(0, 1 - state.elapsed / state.halfDuration);
      this.applyPortalVisual(progress);

      if (state.elapsed + 1e-6 >= state.halfDuration) {
        if (this.activeTransition === state) {
          this.activeTransition = null;
          this.resetPortalVisual();
        }
        if (!state.settled) {
          state.settled = true;
          state.resolve();
        }
      }
    }
  }

  dispose(): void {
    if (this.disposed) {
      return;
    }
    this.disposed = true;
    this.cancelActivePortalState();
    this.group.removeFromParent();

    this.signTexture?.dispose();
    for (const material of this.materials) {
      material.dispose();
    }
    for (const geometry of this.geometries) {
      geometry.dispose();
    }
    this.materials.length = 0;
    this.geometries.length = 0;
  }
}
