import * as THREE from 'three';

export interface HeixiuEffectOptions {
  transitionDurationSec?: number;
  orbitRadius?: number;
  onPortalStart?: () => void;
  onSignTextChange?: (text: string | undefined) => void;
}

export interface PortalTransitionOptions {
  transitionDurationSec?: number;
}

export interface TransformTransitionOptions {
  durationSec?: number;
  toVariant?: 'black' | 'white';
  onScale?: (scale: number, spinY: number) => void;
}

const MAX_HEIXIU_COUNT = 3;
const DEFAULT_TRANSITION_DURATION_SEC = 0.45;
const DEFAULT_TRANSFORM_DURATION_SEC = 0.86;
const DEFAULT_ORBIT_RADIUS = 0.42;
const MAX_FRAME_DT = 0.1;
const SPARK_COUNT = 16;

const BODY_COLOR = 0x101116;
const OUTLINE_COLOR = 0x262024;
const EYE_COLOR = 0xfffce0;
const HIGHLIGHT_COLOR = 0xffffff;
const PORTAL_VOID_COLOR = 0x0b0b0b;
const PORTAL_RING_COLOR = 0x8cf5d8;

interface PortalTransitionState {
  mode: 'portal' | 'transform';
  phase: 'closing' | 'mid' | 'opening';
  elapsed: number;
  closingDuration: number;
  openingDuration: number;
  midCallback: () => Promise<void> | void;
  onScale?: (scale: number, spinY: number) => void;
  resolve: () => void;
  reject: (err: unknown) => void;
  settled: boolean;
}

/**
 * Pure Three.js Heixiu companion orbs and space portal transition effect.
 * Short status cues are forwarded via `onSignTextChange` to the DOM frosted capsule.
 */
export class HeixiuEffect {
  readonly group: THREE.Group;

  private readonly defaultTransitionDurationSec: number;
  private readonly orbitRadius: number;
  private readonly onPortalStart?: () => void;
  private onSignTextChange?: (text: string | undefined) => void;
  private readonly geometries: THREE.BufferGeometry[] = [];
  private readonly materials: THREE.Material[] = [];

  private readonly companions: THREE.Group[] = [];
  private readonly portalGroup: THREE.Group;
  private readonly portalVoidMat: THREE.MeshBasicMaterial;
  private readonly portalRingMat: THREE.MeshBasicMaterial;
  private readonly portalOuterMat: THREE.MeshBasicMaterial;
  private readonly portalRingMesh: THREE.Mesh;
  private readonly portalOuterMesh: THREE.Mesh;

  private readonly transformGroup: THREE.Group;
  private readonly transformGlowMat: THREE.MeshBasicMaterial;
  private readonly transformInnerMat: THREE.MeshBasicMaterial;
  private readonly transformOuterMat: THREE.MeshBasicMaterial;
  private readonly transformSparkMat: THREE.MeshBasicMaterial;
  private readonly transformInnerRing: THREE.Mesh;
  private readonly transformOuterRing: THREE.Mesh;
  private readonly transformSparks: Array<{ mesh: THREE.Mesh; angle: number; heightOffset: number; speed: number }> = [];
  private transformSpin = 0;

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
    this.onPortalStart = options?.onPortalStart;
    this.onSignTextChange = options?.onSignTextChange;

    this.group = new THREE.Group();
    this.group.name = 'heixiu-effect';

    const bodyMat = this.trackMat(new THREE.MeshBasicMaterial({ color: BODY_COLOR }));
    const outlineMat = this.trackMat(
      new THREE.MeshBasicMaterial({ color: OUTLINE_COLOR, side: THREE.BackSide })
    );
    const eyeMat = this.trackMat(
      new THREE.MeshBasicMaterial({ color: EYE_COLOR, side: THREE.DoubleSide })
    );
    const glintMat = this.trackMat(
      new THREE.MeshBasicMaterial({ color: HIGHLIGHT_COLOR, side: THREE.DoubleSide })
    );

    const bodyGeom = this.trackGeom(new THREE.SphereGeometry(0.056, 28, 20));
    const outlineGeom = this.trackGeom(new THREE.SphereGeometry(0.0625, 28, 20));
    const eyeGeom = this.trackGeom(new THREE.CircleGeometry(0.012, 20));
    const glintGeom = this.trackGeom(new THREE.CircleGeometry(0.0042, 14));
    const budGeom = this.trackGeom(new THREE.SphereGeometry(0.0135, 16, 12));

    for (let i = 0; i < MAX_HEIXIU_COUNT; i++) {
      const companion = new THREE.Group();
      companion.name = `heixiu-orb-${i}`;
      companion.visible = false;

      const body = new THREE.Mesh(bodyGeom, bodyMat);
      body.name = `heixiu-body-${i}`;
      const outline = new THREE.Mesh(outlineGeom, outlineMat);
      outline.name = `heixiu-outline-${i}`;

      // 柔和的竖椭圆双眼 + 灵动高光点
      const eyeL = new THREE.Mesh(eyeGeom, eyeMat);
      eyeL.name = `heixiu-eye-l-${i}`;
      eyeL.scale.set(0.84, 1.24, 1);
      eyeL.position.set(-0.019, 0.006, 0.0545);

      const eyeR = new THREE.Mesh(eyeGeom, eyeMat);
      eyeR.name = `heixiu-eye-r-${i}`;
      eyeR.scale.set(0.84, 1.24, 1);
      eyeR.position.set(0.019, 0.006, 0.0545);

      const glintL = new THREE.Mesh(glintGeom, glintMat);
      glintL.name = `heixiu-glint-l-${i}`;
      glintL.position.set(-0.022, 0.012, 0.0558);

      const glintR = new THREE.Mesh(glintGeom, glintMat);
      glintR.name = `heixiu-glint-r-${i}`;
      glintR.position.set(0.016, 0.012, 0.0558);

      // 圆润对称小耳芽替代尖锐棱锥
      const budL = new THREE.Mesh(budGeom, bodyMat);
      budL.name = `heixiu-bud-l-${i}`;
      budL.scale.set(0.75, 1.32, 0.75);
      budL.position.set(-0.02, 0.054, -0.002);
      budL.rotation.z = 0.28;

      const budR = new THREE.Mesh(budGeom, bodyMat);
      budR.name = `heixiu-bud-r-${i}`;
      budR.scale.set(0.75, 1.32, 0.75);
      budR.position.set(0.02, 0.054, -0.002);
      budR.rotation.z = -0.28;

      companion.add(body, outline, eyeL, eyeR, glintL, glintR, budL, budR);
      this.companions.push(companion);
      this.group.add(companion);
    }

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
    const ringGeom = this.trackGeom(new THREE.RingGeometry(0.5, 0.58, 32));
    const outerGeom = this.trackGeom(new THREE.RingGeometry(0.6, 0.64, 32));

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

    // 「灵质化形」切模型专属三段式特效组（双层光环 + 柔光辉芒 + 16 颗星尘微粒）
    this.transformGlowMat = this.trackMat(
      new THREE.MeshBasicMaterial({
        color: 0x6ee7b7,
        transparent: true,
        opacity: 0,
        side: THREE.DoubleSide,
        depthWrite: false,
      })
    );
    this.transformInnerMat = this.trackMat(
      new THREE.MeshBasicMaterial({
        color: 0xa7f3d0,
        transparent: true,
        opacity: 0,
        side: THREE.DoubleSide,
        depthWrite: false,
      })
    );
    this.transformOuterMat = this.trackMat(
      new THREE.MeshBasicMaterial({
        color: 0x5eead4,
        transparent: true,
        opacity: 0,
        side: THREE.DoubleSide,
        depthWrite: false,
      })
    );
    this.transformSparkMat = this.trackMat(
      new THREE.MeshBasicMaterial({
        color: 0xfef9c3,
        transparent: true,
        opacity: 0,
        depthWrite: false,
      })
    );

    const glowGeom = this.trackGeom(new THREE.CircleGeometry(0.46, 36));
    const innerRingGeom = this.trackGeom(new THREE.RingGeometry(0.24, 0.30, 40));
    const outerRingGeom = this.trackGeom(new THREE.RingGeometry(0.42, 0.48, 48));
    const sparkGeom = this.trackGeom(new THREE.OctahedronGeometry(0.022, 0));

    const glowMesh = new THREE.Mesh(glowGeom, this.transformGlowMat);
    glowMesh.name = 'heixiu-transform-glow';
    glowMesh.renderOrder = 11;

    this.transformInnerRing = new THREE.Mesh(innerRingGeom, this.transformInnerMat);
    this.transformInnerRing.name = 'heixiu-transform-inner';
    this.transformInnerRing.position.z = 0.01;
    this.transformInnerRing.renderOrder = 12;

    this.transformOuterRing = new THREE.Mesh(outerRingGeom, this.transformOuterMat);
    this.transformOuterRing.name = 'heixiu-transform-outer';
    this.transformOuterRing.position.z = 0.015;
    this.transformOuterRing.renderOrder = 12;

    this.transformGroup = new THREE.Group();
    this.transformGroup.name = 'heixiu-transform';
    this.transformGroup.position.set(0, 0.48, 0.16);
    this.transformGroup.visible = false;
    this.transformGroup.add(glowMesh, this.transformInnerRing, this.transformOuterRing);

    for (let i = 0; i < SPARK_COUNT; i++) {
      const spark = new THREE.Mesh(sparkGeom, this.transformSparkMat);
      spark.name = `heixiu-transform-spark-${i}`;
      spark.renderOrder = 13;
      this.transformGroup.add(spark);
      this.transformSparks.push({
        mesh: spark,
        angle: (i / SPARK_COUNT) * Math.PI * 2,
        heightOffset: ((i % 4) - 1.5) * 0.16,
        speed: 0.9 + (i % 3) * 0.35,
      });
    }
    this.group.add(this.transformGroup);

    this.layoutCompanions();
  }

  setOnSignTextChange(listener?: (text: string | undefined) => void): void {
    this.onSignTextChange = listener;
    listener?.(this.signText);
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
    const transform = this.activeTransition?.mode === 'transform' ? this.activeTransition : null;
    let activeCount = this.count;
    let radius = this.orbitRadius;
    let speedMul = 1;
    let verticalBoost = 0;

    if (transform) {
      activeCount = MAX_HEIXIU_COUNT;
      if (transform.phase === 'closing') {
        const t = Math.min(1, transform.elapsed / Math.max(0.01, transform.closingDuration));
        const ease = t * t;
        radius = THREE.MathUtils.lerp(this.orbitRadius * 1.18, 0.15, ease);
        speedMul = 1 + ease * 2.8;
        verticalBoost = ease * 0.1;
      } else if (transform.phase === 'mid') {
        radius = 0.15;
        speedMul = 3.8;
        verticalBoost = 0.1;
      } else {
        const t = Math.min(1, transform.elapsed / Math.max(0.01, transform.openingDuration));
        const easeOut = 1 - (1 - t) * (1 - t);
        radius = THREE.MathUtils.lerp(0.15, this.orbitRadius, easeOut);
        speedMul = THREE.MathUtils.lerp(3.2, 1, easeOut);
        verticalBoost = (1 - easeOut) * 0.08;
      }
    }

    for (let i = 0; i < this.companions.length; i++) {
      const companion = this.companions[i];
      if (i < activeCount) {
        companion.visible = true;
        const angle =
          this.orbitTime * 1.45 * speedMul +
          this.transformSpin * 0.4 +
          (i * Math.PI * 2) / Math.max(1, activeCount);
        const x = Math.cos(angle) * radius;
        const z = Math.sin(angle) * radius * (transform ? 0.82 : 0.55);
        const y =
          0.48 +
          verticalBoost +
          Math.sin(this.orbitTime * 2.6 + i * 2.1) * 0.055 +
          Math.cos(this.orbitTime * 1.3 + i) * 0.015;
        companion.position.set(x, y, z);
        companion.rotation.y = Math.sin(this.orbitTime * 1.5 + i) * 0.18;
        companion.rotation.z = Math.cos(this.orbitTime * 2.1 + i * 1.4) * 0.07;

        // 果冻保体积呼吸微弹效果
        const squash = 1 + Math.sin(this.orbitTime * 4.2 + i * 1.9) * 0.055;
        const inv = 1 / Math.sqrt(squash);
        companion.scale.set(inv, squash, inv);
      } else {
        companion.visible = false;
      }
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

  private applyTransformVisual(phase: 'closing' | 'mid' | 'opening', tRaw: number): void {
    const t = Math.min(Math.max(tRaw, 0), 1);
    this.transformGroup.visible = true;

    if (phase === 'closing' || phase === 'mid') {
      const ease = phase === 'mid' ? 1 : t * t;
      const ringScale = 1.25 - 0.72 * ease;
      this.transformGroup.scale.setScalar(ringScale);
      this.transformGlowMat.opacity = 0.16 + 0.58 * ease;
      this.transformInnerMat.opacity = 0.25 + 0.65 * ease;
      this.transformOuterMat.opacity = 0.18 + 0.6 * ease;
      this.transformSparkMat.opacity = 0.3 + 0.7 * ease;
      this.transformInnerRing.rotation.z = this.transformSpin * 2.2;
      this.transformOuterRing.rotation.z = -this.transformSpin * 1.6;

      for (const sp of this.transformSparks) {
        const theta = sp.angle + this.transformSpin * sp.speed;
        const r = 0.56 - 0.38 * ease;
        sp.mesh.position.set(
          Math.cos(theta) * r,
          sp.heightOffset * (1 - 0.5 * ease) + ease * 0.12,
          Math.sin(theta) * r * 0.5
        );
        sp.mesh.scale.setScalar(0.55 + 0.65 * ease);
        sp.mesh.rotation.z = theta;
      }
      return;
    }

    // opening 阶段：灵光爆散淡出 + 星芒放射
    const easeOut = 1 - (1 - t) * (1 - t);
    const fade = Math.max(0, 1 - easeOut);
    this.transformGroup.scale.setScalar(0.65 + easeOut * 1.05);
    this.transformGlowMat.opacity = 0.72 * fade * fade;
    this.transformInnerMat.opacity = 0.88 * fade;
    this.transformOuterMat.opacity = 0.78 * fade;
    this.transformSparkMat.opacity = 0.95 * fade;
    this.transformInnerRing.rotation.z = this.transformSpin * 2.6;
    this.transformOuterRing.rotation.z = -this.transformSpin * 2.0;

    for (const sp of this.transformSparks) {
      const theta = sp.angle + this.transformSpin * sp.speed * 1.2;
      const r = 0.18 + easeOut * 0.68;
      sp.mesh.position.set(
        Math.cos(theta) * r,
        sp.heightOffset + easeOut * 0.22,
        Math.sin(theta) * r * 0.55
      );
      sp.mesh.scale.setScalar(Math.max(0.05, 1.25 * fade));
      sp.mesh.rotation.z = theta;
    }
  }

  private resetPortalVisual(): void {
    this.portalGroup.visible = false;
    this.portalGroup.scale.setScalar(0.001);
    this.portalVoidMat.opacity = 0;
    this.portalRingMat.opacity = 0;
    this.portalOuterMat.opacity = 0;
    this.transformGroup.visible = false;
    this.transformGroup.scale.setScalar(1);
    this.transformGlowMat.opacity = 0;
    this.transformInnerMat.opacity = 0;
    this.transformOuterMat.opacity = 0;
    this.transformSparkMat.opacity = 0;
    this.transformSpin = 0;
  }

  private cancelActivePortalState(): void {
    this.portalRunId += 1;
    const prev = this.activeTransition;
    if (!prev) {
      return;
    }
    this.activeTransition = null;
    prev.onScale?.(1, 0);
    this.resetPortalVisual();
    this.layoutCompanions();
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
    const label = typeof text === 'string' ? Array.from(text.trim()).slice(0, 16).join('') : '';
    const next = label || undefined;
    if (this.signText === next) return;
    this.signText = next;
    this.onSignTextChange?.(next);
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
      this.onPortalStart?.();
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

    this.onPortalStart?.();
    return new Promise<void>((resolve, reject) => {
      const state: PortalTransitionState = {
        mode: 'portal',
        phase: 'closing',
        elapsed: 0,
        closingDuration: durationSec * 0.5,
        openingDuration: durationSec * 0.5,
        midCallback,
        resolve,
        reject,
        settled: false,
      };
      this.activeTransition = state;
      this.applyPortalVisual(0.05);
    });
  }

  /**
   * 专为黑发/白发形态切换设计的「灵质化形」三段式变身特效。
   */
  async playTransformTransition(
    midCallback: () => Promise<void> | void,
    options?: TransformTransitionOptions
  ): Promise<void> {
    if (this.disposed) {
      return;
    }

    this.cancelActivePortalState();
    const myRunId = ++this.portalRunId;
    const durationSec =
      options?.durationSec !== undefined
        ? options.durationSec
        : this.defaultTransitionDurationSec <= 0
          ? 0
          : DEFAULT_TRANSFORM_DURATION_SEC;

    if (options?.toVariant === 'white') {
      this.transformGlowMat.color.setHex(0xfef3c7);
      this.transformInnerMat.color.setHex(0xfde68a);
      this.transformOuterMat.color.setHex(0x99f6e4);
      this.transformSparkMat.color.setHex(0xffffff);
    } else {
      this.transformGlowMat.color.setHex(0x6ee7b7);
      this.transformInnerMat.color.setHex(0xa7f3d0);
      this.transformOuterMat.color.setHex(0x5eead4);
      this.transformSparkMat.color.setHex(0xfef9c3);
    }

    if (!Number.isFinite(durationSec) || durationSec <= 0) {
      this.onPortalStart?.();
      try {
        await midCallback();
      } finally {
        options?.onScale?.(1, 0);
        if (!this.disposed && myRunId === this.portalRunId) {
          this.resetPortalVisual();
          this.layoutCompanions();
        }
      }
      return;
    }

    this.onPortalStart?.();
    return new Promise<void>((resolve, reject) => {
      const state: PortalTransitionState = {
        mode: 'transform',
        phase: 'closing',
        elapsed: 0,
        closingDuration: durationSec * 0.45,
        openingDuration: durationSec * 0.55,
        midCallback,
        onScale: options?.onScale,
        resolve,
        reject,
        settled: false,
      };
      this.activeTransition = state;
      this.transformSpin = 0;
      this.applyTransformVisual('closing', 0.04);
      this.layoutCompanions();
    });
  }

  update(dt: number): void {
    if (this.disposed || !Number.isFinite(dt) || dt <= 0) {
      return;
    }

    const safeDt = Math.min(dt, MAX_FRAME_DT);
    this.orbitTime += safeDt;

    const state = this.activeTransition;
    if (!state) {
      this.layoutCompanions();
      return;
    }

    if (state.mode === 'transform') {
      this.transformSpin += safeDt * 3.8;
      this.layoutCompanions();
      if (state.phase === 'closing') {
        state.elapsed += safeDt;
        const t = Math.min(1, state.elapsed / Math.max(0.01, state.closingDuration));
        const ease = t * t;
        this.applyTransformVisual('closing', t);
        state.onScale?.(1 - 0.24 * ease, 0.65 * ease);

        if (state.elapsed + 1e-6 >= state.closingDuration) {
          state.phase = 'mid';
          state.elapsed = 0;
          this.applyTransformVisual('mid', 1);
          void this.runMidCallback(state);
        }
        return;
      }

      if (state.phase === 'opening') {
        state.elapsed += safeDt;
        const t = Math.min(1, state.elapsed / Math.max(0.01, state.openingDuration));
        this.applyTransformVisual('opening', t);
        // 弹入曲线：先轻度过冲到 1.055 再平顺落回 1.0
        const scale =
          t < 0.6
            ? THREE.MathUtils.lerp(0.78, 1.055, 1 - Math.pow(1 - t / 0.6, 2))
            : THREE.MathUtils.lerp(1.055, 1.0, (t - 0.6) / 0.4);
        const spin = THREE.MathUtils.lerp(-0.45, 0, 1 - (1 - t) * (1 - t));
        state.onScale?.(scale, spin);

        if (state.elapsed + 1e-6 >= state.openingDuration) {
          state.onScale?.(1, 0);
          if (this.activeTransition === state) {
            this.activeTransition = null;
            this.resetPortalVisual();
            this.layoutCompanions();
          }
          if (!state.settled) {
            state.settled = true;
            state.resolve();
          }
        }
      }
      return;
    }

    this.layoutCompanions();
    this.portalRingMesh.rotation.z += safeDt * 3.2;
    this.portalOuterMesh.rotation.z -= safeDt * 2.1;

    if (state.phase === 'closing') {
      state.elapsed += safeDt;
      const progress = Math.min(1, state.elapsed / Math.max(0.01, state.closingDuration));
      this.applyPortalVisual(progress);

      if (state.elapsed + 1e-6 >= state.closingDuration) {
        state.phase = 'mid';
        state.elapsed = 0;
        this.applyPortalVisual(1);
        void this.runMidCallback(state);
      }
      return;
    }

    if (state.phase === 'opening') {
      state.elapsed += safeDt;
      const progress = Math.max(0, 1 - state.elapsed / Math.max(0.01, state.openingDuration));
      this.applyPortalVisual(progress);

      if (state.elapsed + 1e-6 >= state.openingDuration) {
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
