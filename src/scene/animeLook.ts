import * as THREE from 'three';

/**
 * 让模型更像动画里的小黑：动画是平涂上色 + 细深色描边，头发是哑光黑、只有一条柔和的高光。
 * 原模型头发和耳朵带了很亮的 matcap（看着像塑料），描边是橙棕色（边缘发橙光）。
 * 这里在加载后统一调一遍 MToon 参数，不改模型文件。
 */
export interface AnimeLookOptions {
  /** 头发/耳朵 matcap 亮度（0 = 关掉，1 = 原样） */
  hairGloss: number;
  /** 头发/耳朵描边颜色 */
  hairOutline: number;
  /** 描边宽度倍数 */
  outlineScale: number;
  /** 明暗分界的硬度（越接近 1 越像赛璐璐） */
  toony: number;
}

export const DEFAULT_ANIME_LOOK: AnimeLookOptions = {
  hairGloss: 0.32,
  hairOutline: 0x1c1517,
  outlineScale: 1.35,
  toony: 0.95,
};

/** 白发形态用浅暖灰描边：深色粗线压在白发上会显得脏、显得重。 */
export const WHITE_ANIME_LOOK: AnimeLookOptions = {
  ...DEFAULT_ANIME_LOOK,
  hairOutline: 0xa0928e,
};

export function animeLookFor(variant: string): AnimeLookOptions {
  return variant === 'white' ? WHITE_ANIME_LOOK : DEFAULT_ANIME_LOOK;
}

type MToonLike = THREE.Material & {
  isOutline?: boolean;
  matcapFactor?: THREE.Color;
  matcapTexture?: THREE.Texture | null;
  outlineColorFactor?: THREE.Color;
  outlineWidthFactor?: number;
  shadingToonyFactor?: number;
};

const HAIR_LIKE = /发|耳朵|hair|ear/i;

function isMToon(material: THREE.Material): material is MToonLike {
  return 'shadingToonyFactor' in material && 'outlineWidthFactor' in material;
}

export function applyAnimeLook(root: THREE.Object3D, options: AnimeLookOptions = DEFAULT_ANIME_LOOK): number {
  const done = new Set<THREE.Material>();
  root.traverse(object => {
    const mesh = object as THREE.Mesh;
    if (!mesh.material) return;
    const list = Array.isArray(mesh.material) ? mesh.material : [mesh.material];
    for (const material of list) {
      if (done.has(material) || !isMToon(material)) continue;
      done.add(material);
      // 只调一次：重复调用不会把描边越调越粗
      if (material.userData.animeLook) continue;
      material.userData.animeLook = true;
      const hairLike = HAIR_LIKE.test(material.name);
      if (typeof material.shadingToonyFactor === 'number') {
        material.shadingToonyFactor = Math.max(material.shadingToonyFactor, options.toony);
      }
      if (typeof material.outlineWidthFactor === 'number' && material.outlineWidthFactor > 0) {
        material.outlineWidthFactor *= options.outlineScale;
      }
      if (hairLike) {
        if (material.matcapTexture && material.matcapFactor) {
          material.matcapFactor.setScalar(options.hairGloss);
        }
        material.outlineColorFactor?.setHex(options.hairOutline);
      }
      material.needsUpdate = true;
    }
  });
  return done.size;
}
