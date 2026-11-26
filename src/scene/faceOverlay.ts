import * as THREE from 'three';
import type { EyeStyleType } from '../types/protocol';

export interface CatFaceOverlayOptions {
  eyeSpacing?: number;
  eyeRadius?: number;
}

const SCLERA_COLOR = 0xfffde6;
const PUPIL_COLOR = 0x0b0b0b;
const STAR_COLOR = 0xffd84d;
const HIGHLIGHT_COLOR = 0xffffff;

const DEFAULT_EYE_SPACING = 0.30;
const DEFAULT_EYE_RADIUS = 0.11;
const BLINK_PERIOD_SEC = 3.8;
const BLINK_DURATION_SEC = 0.14;

function clampGaze(value: number, fallback: number): number {
  if (!Number.isFinite(value)) {
    return fallback;
  }
  return Math.min(Math.max(value, -1), 1);
}

function createStarGeometry(
  outerRadius: number,
  innerRadius: number,
  points = 4
): THREE.ShapeGeometry {
  const shape = new THREE.Shape();
  const step = Math.PI / points;
  for (let i = 0; i < points * 2; i++) {
    const r = i % 2 === 0 ? outerRadius : innerRadius;
    const angle = i * step - Math.PI / 2;
    const x = Math.cos(angle) * r;
    const y = Math.sin(angle) * r;
    if (i === 0) {
      shape.moveTo(x, y);
    } else {
      shape.lineTo(x, y);
    }
  }
  shape.closePath();
  return new THREE.ShapeGeometry(shape);
}

function markOverlayMesh(mesh: THREE.Mesh, name: string, renderOrder = 2): THREE.Mesh {
  mesh.name = name;
  mesh.userData.isFaceOverlay = true;
  mesh.renderOrder = renderOrder;
  mesh.castShadow = false;
  mesh.receiveShadow = false;
  return mesh;
}

interface EyeLayerSet {
  normal: THREE.Group;
  happySquint: THREE.Group;
  star: THREE.Group;
  halfLidded: THREE.Group;
  shock: THREE.Group;
  dizzy: THREE.Group;
  sleepy: THREE.Group;
  trackedPupils: THREE.Object3D[];
  dizzySpinners: THREE.Object3D[];
  starPulses: THREE.Object3D[];
  sleepyPulses: THREE.Object3D[];
}

/**
 * Pure Three.js 2D vector eye overlay placed in front of the cat's head.
 * Uses unlit MeshBasicMaterial shapes (#FFFDE6 sclera, #0B0B0B pupils/accents)
 * with zero Canvas2D dependency so it renders identically in WebGL and jsdom tests.
 */
export class CatFaceOverlay {
  readonly group: THREE.Group;

  private readonly eyeRadius: number;
  private readonly maxPupilOffset: number;
  private readonly materials: THREE.Material[] = [];
  private readonly geometries: THREE.BufferGeometry[] = [];
  private readonly layers: EyeLayerSet;

  private eyeStyle: EyeStyleType = 'normal';
  private gazeX = 0;
  private gazeY = 0;
  private elapsed = 0;
  private disposed = false;

  constructor(options?: CatFaceOverlayOptions) {
    const eyeSpacing = options?.eyeSpacing ?? DEFAULT_EYE_SPACING;
    this.eyeRadius = options?.eyeRadius ?? DEFAULT_EYE_RADIUS;
    this.maxPupilOffset = this.eyeRadius * 0.32;

    this.group = new THREE.Group();
    this.group.name = 'cat-face-overlay';
    this.group.userData.isFaceOverlay = true;

    const scleraMat = this.trackMat(
      new THREE.MeshBasicMaterial({
        color: SCLERA_COLOR,
        side: THREE.DoubleSide,
      })
    );
    const pupilMat = this.trackMat(
      new THREE.MeshBasicMaterial({
        color: PUPIL_COLOR,
        side: THREE.DoubleSide,
      })
    );
    const starMat = this.trackMat(
      new THREE.MeshBasicMaterial({
        color: STAR_COLOR,
        side: THREE.DoubleSide,
      })
    );
    const highlightMat = this.trackMat(
      new THREE.MeshBasicMaterial({
        color: HIGHLIGHT_COLOR,
        side: THREE.DoubleSide,
      })
    );

    const r = this.eyeRadius;
    const scleraGeom = this.trackGeom(new THREE.CircleGeometry(r, 24));
    const pupilGeom = this.trackGeom(new THREE.CircleGeometry(r * 0.56, 20));
    const shockScleraGeom = this.trackGeom(new THREE.CircleGeometry(r * 1.22, 24));
    const shockPupilGeom = this.trackGeom(new THREE.CircleGeometry(r * 0.24, 16));
    const catchlightGeom = this.trackGeom(new THREE.CircleGeometry(r * 0.16, 12));
    const halfScleraGeom = this.trackGeom(
      new THREE.CircleGeometry(r, 24, Math.PI, Math.PI)
    );
    const halfPupilGeom = this.trackGeom(
      new THREE.CircleGeometry(r * 0.48, 20, Math.PI, Math.PI)
    );
    const halfLidGeom = this.trackGeom(new THREE.PlaneGeometry(r * 2.15, r * 0.2));
    const squintArcGeom = this.trackGeom(
      new THREE.RingGeometry(r * 0.62, r * 0.96, 20, 1, Math.PI * 0.12, Math.PI * 0.76)
    );
    const sleepyArcGeom = this.trackGeom(
      new THREE.RingGeometry(r * 0.66, r * 0.94, 20, 1, Math.PI * 1.14, Math.PI * 0.72)
    );
    const starGeom = this.trackGeom(createStarGeometry(r * 0.78, r * 0.3, 4));
    const dizzyBarGeom = this.trackGeom(new THREE.PlaneGeometry(r * 1.15, r * 0.2));
    const dizzyRingGeom = this.trackGeom(
      new THREE.RingGeometry(r * 0.52, r * 0.68, 20, 1, 0, Math.PI * 1.55)
    );

    const normal = new THREE.Group();
    normal.name = 'eye-style-normal';
    const happySquint = new THREE.Group();
    happySquint.name = 'eye-style-happy_squint';
    const star = new THREE.Group();
    star.name = 'eye-style-star';
    const halfLidded = new THREE.Group();
    halfLidded.name = 'eye-style-half_lidded';
    const shock = new THREE.Group();
    shock.name = 'eye-style-shock';
    const dizzy = new THREE.Group();
    dizzy.name = 'eye-style-dizzy';
    const sleepy = new THREE.Group();
    sleepy.name = 'eye-style-sleepy';

    const trackedPupils: THREE.Object3D[] = [];
    const dizzySpinners: THREE.Object3D[] = [];
    const starPulses: THREE.Object3D[] = [];
    const sleepyPulses: THREE.Object3D[] = [];

    const sideConfigs = [
      { tag: 'L', x: eyeSpacing * 0.5 },
      { tag: 'R', x: -eyeSpacing * 0.5 },
    ] as const;

    for (const side of sideConfigs) {
      // 1. normal
      const normalAnchor = new THREE.Group();
      normalAnchor.name = `normal-${side.tag}`;
      normalAnchor.position.set(side.x, 0, 0);
      normalAnchor.add(
        markOverlayMesh(new THREE.Mesh(scleraGeom, scleraMat), `normal-sclera-${side.tag}`, 2)
      );
      const normalPupilPivot = new THREE.Group();
      normalPupilPivot.name = `normal-pupil-${side.tag}`;
      normalPupilPivot.position.set(0, 0, 0.004);
      const normalPupil = markOverlayMesh(
        new THREE.Mesh(pupilGeom, pupilMat),
        `normal-pupil-mesh-${side.tag}`,
        3
      );
      const normalHighlight = markOverlayMesh(
        new THREE.Mesh(catchlightGeom, highlightMat),
        `normal-catchlight-${side.tag}`,
        4
      );
      normalHighlight.position.set(r * 0.18, r * 0.18, 0.003);
      normalPupilPivot.add(normalPupil, normalHighlight);
      normalAnchor.add(normalPupilPivot);
      normal.add(normalAnchor);
      trackedPupils.push(normalPupilPivot);

      // 2. happy_squint (^ ^)
      const squintAnchor = new THREE.Group();
      squintAnchor.name = `happy_squint-${side.tag}`;
      squintAnchor.position.set(side.x, -r * 0.15, 0.002);
      squintAnchor.add(
        markOverlayMesh(new THREE.Mesh(squintArcGeom, scleraMat), `squint-arc-${side.tag}`, 2)
      );
      happySquint.add(squintAnchor);

      // 3. star
      const starAnchor = new THREE.Group();
      starAnchor.name = `star-${side.tag}`;
      starAnchor.position.set(side.x, 0, 0);
      starAnchor.add(
        markOverlayMesh(new THREE.Mesh(scleraGeom, scleraMat), `star-sclera-${side.tag}`, 2)
      );
      const starPivot = new THREE.Group();
      starPivot.name = `star-pupil-${side.tag}`;
      starPivot.position.set(0, 0, 0.004);
      const starMesh = markOverlayMesh(
        new THREE.Mesh(starGeom, starMat),
        `star-shape-${side.tag}`,
        3
      );
      const starCore = markOverlayMesh(
        new THREE.Mesh(catchlightGeom, highlightMat),
        `star-core-${side.tag}`,
        4
      );
      starCore.position.set(0, 0, 0.003);
      starPivot.add(starMesh, starCore);
      starAnchor.add(starPivot);
      star.add(starAnchor);
      trackedPupils.push(starPivot);
      starPulses.push(starPivot);

      // 4. half_lidded
      const halfAnchor = new THREE.Group();
      halfAnchor.name = `half_lidded-${side.tag}`;
      halfAnchor.position.set(side.x, 0, 0);
      halfAnchor.add(
        markOverlayMesh(new THREE.Mesh(halfScleraGeom, scleraMat), `half-sclera-${side.tag}`, 2)
      );
      const halfPupil = markOverlayMesh(
        new THREE.Mesh(halfPupilGeom, pupilMat),
        `half-pupil-${side.tag}`,
        3
      );
      halfPupil.position.set(0, 0, 0.004);
      const halfLid = markOverlayMesh(
        new THREE.Mesh(halfLidGeom, pupilMat),
        `half-lid-${side.tag}`,
        4
      );
      halfLid.position.set(0, r * 0.08, 0.006);
      halfAnchor.add(halfPupil, halfLid);
      halfLidded.add(halfAnchor);
      trackedPupils.push(halfPupil);

      // 5. shock
      const shockAnchor = new THREE.Group();
      shockAnchor.name = `shock-${side.tag}`;
      shockAnchor.position.set(side.x, 0, 0);
      shockAnchor.add(
        markOverlayMesh(new THREE.Mesh(shockScleraGeom, scleraMat), `shock-sclera-${side.tag}`, 2)
      );
      const shockPupil = markOverlayMesh(
        new THREE.Mesh(shockPupilGeom, pupilMat),
        `shock-pupil-${side.tag}`,
        3
      );
      shockPupil.position.set(0, 0, 0.004);
      shockAnchor.add(shockPupil);
      shock.add(shockAnchor);
      trackedPupils.push(shockPupil);

      // 6. dizzy
      const dizzyAnchor = new THREE.Group();
      dizzyAnchor.name = `dizzy-${side.tag}`;
      dizzyAnchor.position.set(side.x, 0, 0);
      dizzyAnchor.add(
        markOverlayMesh(new THREE.Mesh(scleraGeom, scleraMat), `dizzy-sclera-${side.tag}`, 2)
      );
      const spinner = new THREE.Group();
      spinner.name = `dizzy-spinner-${side.tag}`;
      spinner.position.set(0, 0, 0.004);
      const barA = markOverlayMesh(
        new THREE.Mesh(dizzyBarGeom, pupilMat),
        `dizzy-bar-a-${side.tag}`,
        3
      );
      barA.rotation.z = Math.PI / 4;
      const barB = markOverlayMesh(
        new THREE.Mesh(dizzyBarGeom, pupilMat),
        `dizzy-bar-b-${side.tag}`,
        3
      );
      barB.rotation.z = -Math.PI / 4;
      const spiralRing = markOverlayMesh(
        new THREE.Mesh(dizzyRingGeom, pupilMat),
        `dizzy-ring-${side.tag}`,
        3
      );
      spiralRing.position.z = 0.001;
      spinner.add(barA, barB, spiralRing);
      dizzyAnchor.add(spinner);
      dizzy.add(dizzyAnchor);
      dizzySpinners.push(spinner);

      // 7. sleepy
      const sleepyAnchor = new THREE.Group();
      sleepyAnchor.name = `sleepy-${side.tag}`;
      sleepyAnchor.position.set(side.x, r * 0.12, 0.002);
      sleepyAnchor.add(
        markOverlayMesh(new THREE.Mesh(sleepyArcGeom, scleraMat), `sleepy-arc-${side.tag}`, 2)
      );
      sleepy.add(sleepyAnchor);
      sleepyPulses.push(sleepyAnchor);
    }

    this.group.add(normal, happySquint, star, halfLidded, shock, dizzy, sleepy);
    this.layers = {
      normal,
      happySquint,
      star,
      halfLidded,
      shock,
      dizzy,
      sleepy,
      trackedPupils,
      dizzySpinners,
      starPulses,
      sleepyPulses,
    };

    this.setEyeStyle('normal');
  }

  private trackMat<T extends THREE.Material>(mat: T): T {
    this.materials.push(mat);
    return mat;
  }

  private trackGeom<T extends THREE.BufferGeometry>(geom: T): T {
    this.geometries.push(geom);
    return geom;
  }

  getEyeStyle(): EyeStyleType {
    return this.eyeStyle;
  }

  getGaze(): { x: number; y: number } {
    return { x: this.gazeX, y: this.gazeY };
  }

  setEyeStyle(style: EyeStyleType): void {
    this.eyeStyle = style;
    this.layers.normal.visible = style === 'normal';
    this.layers.happySquint.visible = style === 'happy_squint';
    this.layers.star.visible = style === 'star';
    this.layers.halfLidded.visible = style === 'half_lidded';
    this.layers.shock.visible = style === 'shock';
    this.layers.dizzy.visible = style === 'dizzy';
    this.layers.sleepy.visible = style === 'sleepy';
  }

  setGaze(nx: number, ny: number): void {
    this.gazeX = clampGaze(nx, this.gazeX);
    this.gazeY = clampGaze(ny, this.gazeY);

    const offsetX = this.gazeX * this.maxPupilOffset;
    const offsetY = this.gazeY * this.maxPupilOffset * 0.75;

    for (const pupil of this.layers.trackedPupils) {
      pupil.position.x = offsetX;
      pupil.position.y = offsetY;
    }
  }

  update(dt: number): void {
    if (this.disposed || !Number.isFinite(dt) || dt <= 0) {
      return;
    }

    const safeDt = Math.min(dt, 0.1);
    this.elapsed += safeDt;

    if (this.eyeStyle === 'normal') {
      const phase = this.elapsed % BLINK_PERIOD_SEC;
      let blinkScaleY = 1;
      if (phase < BLINK_DURATION_SEC) {
        const t = phase / BLINK_DURATION_SEC;
        blinkScaleY = Math.max(0.12, 1 - Math.sin(t * Math.PI) * 0.88);
      }
      this.layers.normal.scale.y = blinkScaleY;
    } else {
      this.layers.normal.scale.y = 1;
    }

    if (this.eyeStyle === 'star') {
      const pulse = 1 + 0.08 * Math.sin(this.elapsed * 6.0);
      for (const starPivot of this.layers.starPulses) {
        starPivot.scale.set(pulse, pulse, 1);
      }
    }

    if (this.eyeStyle === 'dizzy') {
      for (let i = 0; i < this.layers.dizzySpinners.length; i++) {
        const dir = i % 2 === 0 ? -1 : 1;
        this.layers.dizzySpinners[i].rotation.z += dir * safeDt * 4.5;
      }
    }

    if (this.eyeStyle === 'sleepy') {
      const breathe = 1 + 0.05 * Math.sin(this.elapsed * 2.2);
      for (const sleepyAnchor of this.layers.sleepyPulses) {
        sleepyAnchor.scale.set(1, breathe, 1);
      }
    }
  }

  dispose(): void {
    if (this.disposed) {
      return;
    }
    this.disposed = true;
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
