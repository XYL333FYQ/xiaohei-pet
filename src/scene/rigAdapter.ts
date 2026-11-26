import * as THREE from 'three';

export type { PetRigAdapter, ResolvedPose } from '../types/protocol';

export interface DisposalCounts {
  geometries: number;
  materials: number;
  textures: number;
}

/**
 * Uniformly scales `root` so its world-space bounding box height matches `targetHeight`,
 * centers X/Z around the origin, and grounds `min.y` at 0.
 * Returns the applied uniform scale factor (or 1 if bounds/targetHeight are invalid).
 */
export function normalizeAndGroundObject(
  root: THREE.Object3D,
  targetHeight: number
): number {
  if (!Number.isFinite(targetHeight) || targetHeight <= 0) {
    return 1;
  }

  root.updateWorldMatrix(true, true);
  const box = new THREE.Box3().setFromObject(root);
  if (box.isEmpty()) {
    return 1;
  }

  const size = new THREE.Vector3();
  box.getSize(size);
  if (!Number.isFinite(size.y) || size.y <= 0) {
    return 1;
  }

  const scale = targetHeight / size.y;
  root.scale.multiplyScalar(scale);
  root.updateWorldMatrix(true, true);

  box.setFromObject(root);
  const center = new THREE.Vector3();
  box.getCenter(center);

  const worldDelta = new THREE.Vector3(-center.x, -box.min.y, -center.z);
  if (root.parent) {
    const worldPos = new THREE.Vector3();
    root.getWorldPosition(worldPos);
    worldPos.add(worldDelta);
    root.parent.worldToLocal(worldPos);
    root.position.copy(worldPos);
  } else {
    root.position.add(worldDelta);
  }

  root.updateWorldMatrix(true, true);
  return scale;
}

/**
 * Collects all THREE.Texture instances referenced by a material's properties or ShaderMaterial uniforms.
 */
export function collectMaterialTextures(
  material: THREE.Material,
  textures: Set<THREE.Texture>
): void {
  for (const value of Object.values(material)) {
    if (value instanceof THREE.Texture) {
      textures.add(value);
    }
  }

  if ('uniforms' in material) {
    const uniforms = (material as { uniforms?: unknown }).uniforms;
    if (uniforms && typeof uniforms === 'object') {
      for (const uniform of Object.values(uniforms as Record<string, unknown>)) {
        if (!uniform || typeof uniform !== 'object' || !('value' in uniform)) {
          continue;
        }
        const uniformValue = (uniform as { value: unknown }).value;
        if (uniformValue instanceof THREE.Texture) {
          textures.add(uniformValue);
        } else if (Array.isArray(uniformValue)) {
          for (const item of uniformValue) {
            if (item instanceof THREE.Texture) {
              textures.add(item);
            }
          }
        }
      }
    }
  }
}

/**
 * Traverses `root` and disposes all unique BufferGeometries, Materials, Textures
 * (including ShaderMaterial uniform textures), and Skeleton bone textures exactly once each.
 */
export function disposeObject3DTree(root: THREE.Object3D): DisposalCounts {
  const geometries = new Set<THREE.BufferGeometry>();
  const materials = new Set<THREE.Material>();
  const textures = new Set<THREE.Texture>();
  const skeletons = new Set<THREE.Skeleton>();

  root.traverse((obj) => {
    if (obj instanceof THREE.SkinnedMesh && obj.skeleton) {
      skeletons.add(obj.skeleton);
    }

    if ('geometry' in obj) {
      const geom = (obj as { geometry?: unknown }).geometry;
      if (geom instanceof THREE.BufferGeometry) {
        geometries.add(geom);
      }
    }

    if ('material' in obj) {
      const mat = (obj as { material?: unknown }).material;
      if (Array.isArray(mat)) {
        for (const item of mat) {
          if (item instanceof THREE.Material) {
            materials.add(item);
          }
        }
      } else if (mat instanceof THREE.Material) {
        materials.add(mat);
      }
    }
  });

  for (const material of materials) {
    collectMaterialTextures(material, textures);
  }

  for (const skeleton of skeletons) {
    skeleton.dispose();
  }
  for (const texture of textures) {
    texture.dispose();
  }
  for (const material of materials) {
    material.dispose();
  }
  for (const geometry of geometries) {
    geometry.dispose();
  }

  return {
    geometries: geometries.size,
    materials: materials.size,
    textures: textures.size,
  };
}
