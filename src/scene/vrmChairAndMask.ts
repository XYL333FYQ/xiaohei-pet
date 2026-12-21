import * as THREE from 'three';
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';
import type { RigMotion } from '../types/protocol';
import { easeMotion } from './humanoidMotion';

export async function parseChairGroup(
  chairBuffer?: ArrayBuffer
): Promise<THREE.Group | undefined> {
  if (!chairBuffer) {
    return undefined;
  }
  const gltf = await new GLTFLoader()
    .parseAsync(chairBuffer, '')
    .catch(() => undefined);
  return gltf?.scene;
}

export interface ChairAndMaskController {
  readonly seatSurface: number;
  /** lead：坐下前提前把椅子长出来的程度（0~1），先有椅子再坐 */
  update(seatBlend: number, motion: RigMotion, leaving: boolean, lead?: number): void;
  expandBounds(bounds: THREE.Box3): void;
}

/** 挂载椅子道具与桌面窗口边缘遮挡深度平面，统一同步转向、透明淡入及包围盒。 */
export function createChairAndMask(
  root: THREE.Group,
  targetHeight: number,
  chair?: THREE.Group
): ChairAndMaskController {
  const chairMaterials = new Set<THREE.Material>();
  let seatSurface = 0;
  let chairOpacity = 0;
  let chairRestY = 0;

  if (chair) {
    chair.name = 'xiaohei-chair';
    chair.scale.setScalar(targetHeight);
    chair.visible = false;
    chairRestY = chair.position.y;
    chair.traverse((object) => {
      if (object.userData.seatSurface === true) {
        seatSurface = new THREE.Box3().setFromObject(object).max.y;
      }
      const mesh = object as THREE.Mesh;
      if (mesh.isMesh) {
        for (const material of Array.isArray(mesh.material)
          ? mesh.material
          : [mesh.material]) {
          chairMaterials.add(material);
        }
      }
    });
    root.add(chair);
  }

  // 仅写入深度缓冲区用于窗口边缘遮挡，颜色由下方真实的 Windows 桌面窗口透出
  const ledgeMask = new THREE.Mesh(
    new THREE.PlaneGeometry(targetHeight * 1.8, targetHeight * 3),
    new THREE.MeshBasicMaterial({
      colorWrite: false,
      depthWrite: true,
      side: THREE.DoubleSide,
    })
  );
  ledgeMask.name = 'window-seat-occlusion';
  ledgeMask.position.y = -targetHeight * 1.5;
  ledgeMask.renderOrder = -100;
  ledgeMask.visible = false;
  root.add(ledgeMask);

  let lastSeatBlend = 0;

  return {
    get seatSurface() {
      return seatSurface;
    },
    update(seatBlend: number, motion: RigMotion, leaving: boolean, lead = 0): void {
      root.rotation.y =
        seatBlend *
        (motion.seatSupport === 'floor' ? -0.3 : -0.17) *
        motion.facing;
      ledgeMask.visible = seatBlend > 0.01 && motion.seatSupport === 'window';
      ledgeMask.rotation.y = -root.rotation.y;

      if (chair) {
        // 坐下：椅子先从略小、略低处淡入长出来（lead，坐下前约 0.3 秒开始），小黑再弯腿坐上去；
        // 以前等弯腿到一半才开始淡入，睡觉坐下时屁股都快到了椅子才冒出来。
        // 起身：一离开椅面椅子就很快收掉，不再留下半透明的椅腿残影。
        const standingUp = seatBlend < lastSeatBlend - 1e-4;
        lastSeatBlend = seatBlend;
        const appear =
          motion.seatSupport === 'floor' && leaving
            ? standingUp
              ? easeMotion((seatBlend - 0.45) / 0.3)
              : Math.max(easeMotion(seatBlend / 0.25), easeMotion(lead))
            : 0;
        const opacity = appear;
        chair.visible = opacity > 0.001;
        chair.scale.setScalar(targetHeight * (0.86 + 0.14 * appear));
        chair.position.y = chairRestY + (1 - appear) * 0.05 * targetHeight;
        if (opacity !== chairOpacity) {
          chairOpacity = opacity;
          for (const material of chairMaterials) {
            material.opacity = opacity;
            material.transparent = opacity < 0.999;
            material.depthWrite = !material.transparent;
          }
        }
      }
    },
    expandBounds(bounds: THREE.Box3): void {
      if (chair?.visible) {
        bounds.expandByObject(chair);
      }
    },
  };
}
