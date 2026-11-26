import * as THREE from 'three';
import { collectMaterialTextures } from './rigAdapter';

export interface CatToonShadingOptions {
  bodyColor?: number;
  outlineColor?: number;
  outlineScale?: number;
  preserveMap?: boolean;
}

const DEFAULT_BODY_COLOR = 0x0b0b0b;
const DEFAULT_OUTLINE_COLOR = 0x231815;
const DEFAULT_OUTLINE_SCALE = 0.02;

function extractMaterialTexture(material: THREE.Material): THREE.Texture | null {
  if ('map' in material) {
    const candidate = (material as { map?: unknown }).map;
    if (candidate instanceof THREE.Texture) {
      return candidate;
    }
  }
  return null;
}

function createToonBodyMaterial(
  origMat: THREE.Material,
  bodyColor: number | undefined,
  preserveMap: boolean
): THREE.MeshBasicMaterial {
  const map = preserveMap ? extractMaterialTexture(origMat) : null;
  const resolvedColor =
    bodyColor !== undefined ? bodyColor : map ? 0xffffff : DEFAULT_BODY_COLOR;

  return new THREE.MeshBasicMaterial({
    color: resolvedColor,
    map,
    transparent: origMat.transparent,
    opacity: origMat.opacity,
    alphaTest: origMat.alphaTest,
    side: origMat.side,
  });
}

function createOutlineMaterial(
  outlineColor: number,
  outlineScale: number
): THREE.MeshBasicMaterial {
  const outlineMat = new THREE.MeshBasicMaterial({
    color: outlineColor,
    side: THREE.BackSide,
  });

  // Separate shader program cache key from standard MeshBasicMaterial
  outlineMat.customProgramCacheKey = () => 'xiaohei-toon-outline';
  outlineMat.onBeforeCompile = (shader) => {
    shader.uniforms.uOutlineScale = { value: outlineScale };
    shader.vertexShader = shader.vertexShader
      .replace(
        'void main() {',
        'uniform float uOutlineScale;\nvoid main() {'
      )
      .replace(
        '#include <project_vertex>',
        `vec3 outlineDir =
#if defined ( USE_ENVMAP ) || defined ( USE_SKINNING )
  objectNormal;
#else
  normal;
#endif
float outlineLen = length( outlineDir );
if ( outlineLen > 1e-5 ) {
  transformed += ( outlineDir / outlineLen ) * uOutlineScale;
}
#include <project_vertex>`
      );
  };

  return outlineMat;
}

/**
 * Replaces source mesh materials with unlit flat MeshBasicMaterial (#0b0b0b by default)
 * and attaches BackSide inverted-hull outline meshes (#231815 by default).
 *
 * For SkinnedMesh instances, the outline is created as a SkinnedMesh sharing the exact
 * geometry and bound via `outline.bind(orig.skeleton, orig.bindMatrix)` so bone animation
 * drives both the body and its outline together.
 */
export function applyCatToonShading(
  root: THREE.Object3D,
  options?: CatToonShadingOptions
): void {
  const outlineColor = options?.outlineColor ?? DEFAULT_OUTLINE_COLOR;
  const outlineScale = options?.outlineScale ?? DEFAULT_OUTLINE_SCALE;
  const preserveMap = options?.preserveMap ?? false;

  // Collect target meshes before mutating the scene graph so traverse never visits newly added outlines.
  const sourceMeshes: THREE.Mesh[] = [];
  root.traverse((obj) => {
    if (obj instanceof THREE.Mesh && obj.userData?.isToonOutline !== true) {
      sourceMeshes.push(obj);
    }
  });

  const convertedMaterials = new Map<THREE.Material, THREE.MeshBasicMaterial>();

  const convertMaterial = (origMat: THREE.Material): THREE.MeshBasicMaterial => {
    const cached = convertedMaterials.get(origMat);
    if (cached) {
      return cached;
    }
    const replacement = createToonBodyMaterial(
      origMat,
      options?.bodyColor,
      preserveMap
    );
    convertedMaterials.set(origMat, replacement);
    return replacement;
  };

  for (const mesh of sourceMeshes) {
    if (Array.isArray(mesh.material)) {
      mesh.material = mesh.material.map(convertMaterial);
    } else if (mesh.material) {
      mesh.material = convertMaterial(mesh.material);
    } else {
      mesh.material = new THREE.MeshBasicMaterial({
        color: options?.bodyColor ?? DEFAULT_BODY_COLOR,
      });
    }

    if (mesh.userData?.hasToonOutline === true) {
      continue;
    }

    const outlineMat = createOutlineMaterial(outlineColor, outlineScale);
    let outlineMesh: THREE.Mesh;

    if (mesh instanceof THREE.SkinnedMesh) {
      // SkinnedMesh outlines must share skeleton + bindMatrix so animated bones deform the outline.
      const skinnedOutline = new THREE.SkinnedMesh(mesh.geometry, outlineMat);
      skinnedOutline.bind(mesh.skeleton, mesh.bindMatrix);
      outlineMesh = skinnedOutline;
    } else {
      outlineMesh = new THREE.Mesh(mesh.geometry, outlineMat);
    }

    outlineMesh.name = mesh.name ? `${mesh.name}_outline` : 'toon_outline';
    outlineMesh.userData.isToonOutline = true;
    outlineMesh.castShadow = false;
    outlineMesh.receiveShadow = false;
    outlineMesh.frustumCulled = mesh.frustumCulled;
    outlineMesh.renderOrder = mesh.renderOrder;

    mesh.userData.hasToonOutline = true;
    // Attach directly as a child of `mesh` with identity local transform so visibility,
    // transforms, SkinnedMesh world matrix, and tree disposal stay scoped to `mesh`.
    mesh.add(outlineMesh);
  }

  const retainedTextures = new Set<THREE.Texture>();
  root.traverse((obj) => {
    if ('material' in obj) {
      const mat = (obj as { material?: unknown }).material;
      if (Array.isArray(mat)) {
        for (const item of mat) {
          if (item instanceof THREE.Material) {
            collectMaterialTextures(item, retainedTextures);
          }
        }
      } else if (mat instanceof THREE.Material) {
        collectMaterialTextures(mat, retainedTextures);
      }
    }
  });

  const replacedTextures = new Set<THREE.Texture>();
  for (const [oldMat, newMat] of convertedMaterials) {
    if (oldMat !== newMat) {
      collectMaterialTextures(oldMat, replacedTextures);
      oldMat.dispose();
    }
  }

  for (const texture of replacedTextures) {
    if (!retainedTextures.has(texture)) {
      texture.dispose();
    }
  }
}

/**
 * Creates a neutral flat lighting rig for scenes mixing unlit Toon meshes and standard accessories.
 */
export function createFlatSceneLights(): THREE.Group {
  const group = new THREE.Group();
  group.name = 'flat-scene-lights';

  const ambient = new THREE.AmbientLight(0xffffff, 1.0);
  const keyLight = new THREE.DirectionalLight(0xffffff, 0.35);
  keyLight.position.set(2, 4, 3);
  keyLight.castShadow = false;

  group.add(ambient, keyLight);
  return group;
}
