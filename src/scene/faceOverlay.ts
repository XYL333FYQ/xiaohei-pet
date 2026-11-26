import * as THREE from 'three';
import type { EyeStyleType } from '../types/protocol';

export interface CatFaceOverlayOptions {
  eyeSpacing?: number;
  eyeRadius?: number;
  faceCurvatureZ?: number;
  eyeYawAngle?: number;
}

// Colors matched directly to `罗小黑猫形态三维动画参考图.png`
const SCLERA_COLOR = 0xfffde6;
const PUPIL_COLOR = 0x0b0b0b;
const MOUTH_COLOR = 0x505050;
const STAR_COLOR = 0xffd84d;
const HIGHLIGHT_COLOR = 0xffffff;

const DEFAULT_EYE_SPACING = 0.385;
const DEFAULT_EYE_RADIUS = 0.195;
const DEFAULT_EYE_Y = 0.025;
const DEFAULT_EYE_Z = -0.022;
const DEFAULT_EYE_YAW = 0.30;
const DEFAULT_MOUTH_Y = -0.175;
const DEFAULT_MOUTH_Z = -0.022;
const BLINK_PERIOD_SEC = 3.8;
const BLINK_DURATION_SEC = 0.14;

function clampGaze(value: number, fallback: number): number {
  if (!Number.isFinite(value)) {
    return fallback;
  }
  return Math.min(Math.max(value, -1), 1);
}

function createOvalGeometry(rx: number, ry: number, segments = 32): THREE.ShapeGeometry {
  const shape = new THREE.Shape();
  shape.absellipse(0, 0, rx, ry, 0, Math.PI * 2, false, 0);
  return new THREE.ShapeGeometry(shape, segments);
}

function createHalfOvalGeometry(rx: number, ry: number, segments = 24): THREE.ShapeGeometry {
  const shape = new THREE.Shape();
  shape.absellipse(0, 0, rx, ry, Math.PI, Math.PI * 2, false, 0);
  shape.closePath();
  return new THREE.ShapeGeometry(shape, segments);
}

function createOvalRingArcGeometry(
  rxInner: number,
  ryInner: number,
  rxOuter: number,
  ryOuter: number,
  startAngle: number,
  endAngle: number,
  segments = 24
): THREE.ShapeGeometry {
  const shape = new THREE.Shape();
  for (let i = 0; i <= segments; i++) {
    const t = i / segments;
    const a = startAngle + (endAngle - startAngle) * t;
    const x = Math.cos(a) * rxOuter;
    const y = Math.sin(a) * ryOuter;
    if (i === 0) shape.moveTo(x, y);
    else shape.lineTo(x, y);
  }
  for (let i = segments; i >= 0; i--) {
    const t = i / segments;
    const a = startAngle + (endAngle - startAngle) * t;
    shape.lineTo(Math.cos(a) * rxInner, Math.sin(a) * ryInner);
  }
  shape.closePath();
  return new THREE.ShapeGeometry(shape);
}

/**
 * Creates the rounded inverted shield/triangle mouth matching `罗小黑猫形态三维动画参考图.png`.
 */
function createCatMouthGeometry(halfWidth: number, height: number): THREE.ShapeGeometry {
  const topY = height * 0.42;
  const bottomY = -height * 0.58;
  const shape = new THREE.Shape();
  shape.moveTo(-halfWidth, topY * 0.85);
  shape.quadraticCurveTo(0, topY * 1.18, halfWidth, topY * 0.85);
  shape.quadraticCurveTo(halfWidth * 0.92, -height * 0.15, 0, bottomY);
  shape.quadraticCurveTo(-halfWidth * 0.92, -height * 0.15, -halfWidth, topY * 0.85);
  shape.closePath();
  return new THREE.ShapeGeometry(shape, 16);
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
  halfLiddedPupils: THREE.Object3D[];
  dizzySpinners: THREE.Object3D[];
  starPulses: THREE.Object3D[];
  sleepyPulses: THREE.Object3D[];
}

/**
 * Pure Three.js 2D vector face overlay (eyes + mouth) contoured to the cat head surface.
 * Matches `罗小黑猫形态三维动画参考图.png` (#FFFDE6 big oval sclera, #0B0B0B vertical pupils,
 * #505050 rounded triangle mouth) with zero Canvas2D dependency for WebGL + jsdom parity.
 */
export class CatFaceOverlay {
  readonly group: THREE.Group;

  private readonly eyeRadius: number;
  private readonly maxPupilOffsetX: number;
  private readonly maxPupilOffsetY: number;
  private readonly materials: THREE.Material[] = [];
  private readonly geometries: THREE.BufferGeometry[] = [];
  private readonly layers: EyeLayerSet;
  private readonly mouthPivot: THREE.Group;

  private eyeStyle: EyeStyleType = 'normal';
  private gazeX = 0;
  private gazeY = 0;
  private speechActive = false;
  private elapsed = 0;
  private disposed = false;

  constructor(options?: CatFaceOverlayOptions) {
    const eyeSpacing = options?.eyeSpacing ?? DEFAULT_EYE_SPACING;
    this.eyeRadius = options?.eyeRadius ?? DEFAULT_EYE_RADIUS;
    const eyeZ = options?.faceCurvatureZ ?? DEFAULT_EYE_Z;
    const eyeYaw = options?.eyeYawAngle ?? DEFAULT_EYE_YAW;

    const r = this.eyeRadius;
    const scleraRx = r * 0.84;
    const scleraRy = r * 1.14;
    const pupilRx = r * 0.49;
    const pupilRy = r * 0.74;

    this.maxPupilOffsetX = scleraRx * 0.25;
    this.maxPupilOffsetY = scleraRy * 0.22;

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
    const mouthMat = this.trackMat(
      new THREE.MeshBasicMaterial({
        color: MOUTH_COLOR,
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

    const rimGeom = this.trackGeom(createOvalGeometry(scleraRx * 1.07, scleraRy * 1.06));
    const scleraGeom = this.trackGeom(createOvalGeometry(scleraRx, scleraRy));
    const pupilGeom = this.trackGeom(createOvalGeometry(pupilRx, pupilRy));

    const shockScleraGeom = this.trackGeom(
      createOvalGeometry(scleraRx * 1.12, scleraRy * 1.12)
    );
    const shockPupilGeom = this.trackGeom(createOvalGeometry(r * 0.22, r * 0.30));
    const catchlightGeom = this.trackGeom(new THREE.CircleGeometry(r * 0.14, 12));

    const halfScleraGeom = this.trackGeom(createHalfOvalGeometry(scleraRx, scleraRy));
    const halfPupilGeom = this.trackGeom(
      createHalfOvalGeometry(pupilRx * 0.92, pupilRy * 0.65)
    );
    const halfLidGeom = this.trackGeom(new THREE.PlaneGeometry(scleraRx * 2.15, r * 0.24));

    const squintArcGeom = this.trackGeom(
      createOvalRingArcGeometry(
        scleraRx * 0.56,
        scleraRy * 0.42,
        scleraRx * 0.92,
        scleraRy * 0.72,
        Math.PI * 0.12,
        Math.PI * 0.88
      )
    );
    const sleepyArcGeom = this.trackGeom(
      createOvalRingArcGeometry(
        scleraRx * 0.62,
        scleraRy * 0.42,
        scleraRx * 0.90,
        scleraRy * 0.68,
        Math.PI * 1.14,
        Math.PI * 1.86
      )
    );

    const starGeom = this.trackGeom(createStarGeometry(r * 0.72, r * 0.28, 4));
    const dizzyBarGeom = this.trackGeom(new THREE.PlaneGeometry(r * 1.02, r * 0.18));
    const dizzyRingGeom = this.trackGeom(
      new THREE.RingGeometry(r * 0.44, r * 0.60, 20, 1, 0, Math.PI * 1.55)
    );

    const mouthBorderGeom = this.trackGeom(createCatMouthGeometry(r * 0.48, r * 0.62));
    const mouthGeom = this.trackGeom(createCatMouthGeometry(r * 0.42, r * 0.54));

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
    const halfLiddedPupils: THREE.Object3D[] = [];
    const dizzySpinners: THREE.Object3D[] = [];
    const starPulses: THREE.Object3D[] = [];
    const sleepyPulses: THREE.Object3D[] = [];

    const sideConfigs = [
      { tag: 'L', x: eyeSpacing * 0.5, yaw: eyeYaw, tilt: -0.05 },
      { tag: 'R', x: -eyeSpacing * 0.5, yaw: -eyeYaw, tilt: 0.05 },
    ] as const;

    const createEyeAnchor = (name: string, x: number, y: number, yaw: number, tilt: number) => {
      const anchor = new THREE.Group();
      anchor.name = name;
      anchor.position.set(x, y, eyeZ);
      anchor.rotation.set(-0.08, yaw, tilt);
      return anchor;
    };

    for (const side of sideConfigs) {
      // 1. normal (big #FFFDE6 oval + clean #0B0B0B vertical-oval pupil per reference sheet)
      const normalAnchor = createEyeAnchor(
        `normal-${side.tag}`,
        side.x,
        DEFAULT_EYE_Y,
        side.yaw,
        side.tilt
      );
      const normalRim = markOverlayMesh(
        new THREE.Mesh(rimGeom, pupilMat),
        `normal-rim-${side.tag}`,
        1
      );
      normalRim.position.z = -0.002;
      normalAnchor.add(
        normalRim,
        markOverlayMesh(new THREE.Mesh(scleraGeom, scleraMat), `normal-sclera-${side.tag}`, 2)
      );
      const normalPupilPivot = new THREE.Group();
      normalPupilPivot.name = `normal-pupil-${side.tag}`;
      normalPupilPivot.position.set(0, 0, 0.005);
      const normalPupil = markOverlayMesh(
        new THREE.Mesh(pupilGeom, pupilMat),
        `normal-pupil-mesh-${side.tag}`,
        3
      );
      normalPupilPivot.add(normalPupil);
      normalAnchor.add(normalPupilPivot);
      normal.add(normalAnchor);
      trackedPupils.push(normalPupilPivot);

      // 2. happy_squint (^ ^)
      const squintAnchor = createEyeAnchor(
        `happy_squint-${side.tag}`,
        side.x,
        DEFAULT_EYE_Y - r * 0.14,
        side.yaw,
        side.tilt
      );
      squintAnchor.add(
        markOverlayMesh(new THREE.Mesh(squintArcGeom, scleraMat), `squint-arc-${side.tag}`, 2)
      );
      happySquint.add(squintAnchor);

      // 3. star
      const starAnchor = createEyeAnchor(
        `star-${side.tag}`,
        side.x,
        DEFAULT_EYE_Y,
        side.yaw,
        side.tilt
      );
      const starRim = markOverlayMesh(
        new THREE.Mesh(rimGeom, pupilMat),
        `star-rim-${side.tag}`,
        1
      );
      starRim.position.z = -0.002;
      starAnchor.add(
        starRim,
        markOverlayMesh(new THREE.Mesh(scleraGeom, scleraMat), `star-sclera-${side.tag}`, 2)
      );
      const starPivot = new THREE.Group();
      starPivot.name = `star-pupil-${side.tag}`;
      starPivot.position.set(0, 0, 0.005);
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

      // 4. half_lidded (drooping upper eyelid keeping pupil strictly beneath lid bar)
      const halfAnchor = createEyeAnchor(
        `half_lidded-${side.tag}`,
        side.x,
        DEFAULT_EYE_Y,
        side.yaw,
        side.tilt
      );
      halfAnchor.add(
        markOverlayMesh(new THREE.Mesh(halfScleraGeom, scleraMat), `half-sclera-${side.tag}`, 2)
      );
      const halfPupil = markOverlayMesh(
        new THREE.Mesh(halfPupilGeom, pupilMat),
        `half-pupil-${side.tag}`,
        3
      );
      halfPupil.position.set(0, -r * 0.06, 0.005);
      const halfLid = markOverlayMesh(
        new THREE.Mesh(halfLidGeom, pupilMat),
        `half-lid-${side.tag}`,
        4
      );
      halfLid.position.set(0, r * 0.06, 0.007);
      halfAnchor.add(halfPupil, halfLid);
      halfLidded.add(halfAnchor);
      halfLiddedPupils.push(halfPupil);

      // 5. shock
      const shockAnchor = createEyeAnchor(
        `shock-${side.tag}`,
        side.x,
        DEFAULT_EYE_Y,
        side.yaw,
        side.tilt
      );
      shockAnchor.add(
        markOverlayMesh(new THREE.Mesh(shockScleraGeom, scleraMat), `shock-sclera-${side.tag}`, 2)
      );
      const shockPupil = markOverlayMesh(
        new THREE.Mesh(shockPupilGeom, pupilMat),
        `shock-pupil-${side.tag}`,
        3
      );
      shockPupil.position.set(0, 0, 0.005);
      shockAnchor.add(shockPupil);
      shock.add(shockAnchor);
      trackedPupils.push(shockPupil);

      // 6. dizzy
      const dizzyAnchor = createEyeAnchor(
        `dizzy-${side.tag}`,
        side.x,
        DEFAULT_EYE_Y,
        side.yaw,
        side.tilt
      );
      dizzyAnchor.add(
        markOverlayMesh(new THREE.Mesh(scleraGeom, scleraMat), `dizzy-sclera-${side.tag}`, 2)
      );
      const spinner = new THREE.Group();
      spinner.name = `dizzy-spinner-${side.tag}`;
      spinner.position.set(0, 0, 0.005);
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
      const sleepyAnchor = createEyeAnchor(
        `sleepy-${side.tag}`,
        side.x,
        DEFAULT_EYE_Y + r * 0.12,
        side.yaw,
        side.tilt
      );
      sleepyAnchor.add(
        markOverlayMesh(new THREE.Mesh(sleepyArcGeom, scleraMat), `sleepy-arc-${side.tag}`, 2)
      );
      sleepy.add(sleepyAnchor);
      sleepyPulses.push(sleepyAnchor);
    }

    // Mouth (#505050 rounded triangle/shield centered below the eyes per reference sheet)
    this.mouthPivot = new THREE.Group();
    this.mouthPivot.name = 'cat-mouth';
    this.mouthPivot.position.set(0, DEFAULT_MOUTH_Y, DEFAULT_MOUTH_Z);
    this.mouthPivot.rotation.set(0.16, 0, 0);

    const mouthBorder = markOverlayMesh(
      new THREE.Mesh(mouthBorderGeom, pupilMat),
      'cat-mouth-border',
      2
    );
    mouthBorder.position.z = -0.002;
    const mouthFill = markOverlayMesh(
      new THREE.Mesh(mouthGeom, mouthMat),
      'cat-mouth-fill',
      3
    );
    this.mouthPivot.add(mouthBorder, mouthFill);

    this.group.add(normal, happySquint, star, halfLidded, shock, dizzy, sleepy, this.mouthPivot);
    this.layers = {
      normal,
      happySquint,
      star,
      halfLidded,
      shock,
      dizzy,
      sleepy,
      trackedPupils,
      halfLiddedPupils,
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

  setSpeechActive(speaking: boolean): void {
    this.speechActive = speaking;
    if (!speaking) {
      this.syncMouthPose();
    }
  }

  private syncMouthPose(): void {
    if (this.speechActive) {
      return;
    }
    switch (this.eyeStyle) {
      case 'shock':
        this.mouthPivot.scale.set(1.18, 1.35, 1);
        break;
      case 'sleepy':
        this.mouthPivot.scale.set(0.65, 0.55, 1);
        break;
      case 'happy_squint':
      case 'star':
        this.mouthPivot.scale.set(1.08, 1.15, 1);
        break;
      case 'half_lidded':
        this.mouthPivot.scale.set(0.95, 0.45, 1);
        break;
      default:
        this.mouthPivot.scale.set(1, 1, 1);
        break;
    }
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
    this.syncMouthPose();
  }

  setGaze(nx: number, ny: number): void {
    this.gazeX = clampGaze(nx, this.gazeX);
    this.gazeY = clampGaze(ny, this.gazeY);

    const offsetX = this.gazeX * this.maxPupilOffsetX;
    const offsetY = this.gazeY * this.maxPupilOffsetY;

    for (const pupil of this.layers.trackedPupils) {
      pupil.position.x = offsetX;
      pupil.position.y = offsetY;
    }

    // Clamp vertical shift in half_lidded so the flat pupil top stays hidden behind the lid bar.
    const halfOffsetY = Math.min(0, this.gazeY) * (this.maxPupilOffsetY * 0.45) - this.eyeRadius * 0.06;
    for (const halfPupil of this.layers.halfLiddedPupils) {
      halfPupil.position.x = offsetX * 0.8;
      halfPupil.position.y = halfOffsetY;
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

    if (this.speechActive) {
      const talk = 0.72 + 0.68 * Math.abs(Math.sin(this.elapsed * 13.5));
      this.mouthPivot.scale.set(1.06, talk, 1);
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
