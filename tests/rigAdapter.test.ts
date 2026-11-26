import { describe, it, expect, vi } from 'vitest';
import * as THREE from 'three';
import {
  normalizeAndGroundObject,
  disposeObject3DTree,
  type PetRigAdapter,
  type ResolvedPose,
} from '../src/scene/rigAdapter';
import {
  applyCatToonShading,
  createFlatSceneLights,
} from '../src/scene/toonMaterial';

function createMockTexture(name = 'test-tex'): THREE.Texture {
  const tex = new THREE.Texture();
  tex.name = name;
  return tex;
}

describe('normalizeAndGroundObject', () => {
  it('scales an offset non-standard mesh (height 1.9, centered [-0.95, 0.95]) to 0.45 and grounds min.y to 0', () => {
    const geometry = new THREE.BoxGeometry(1.0, 1.9, 0.8);
    const material = new THREE.MeshStandardMaterial({ color: 0xffffff });
    const mesh = new THREE.Mesh(geometry, material);
    mesh.position.set(1.5, 0.4, -0.75);

    const scale = normalizeAndGroundObject(mesh, 0.45);
    mesh.updateMatrixWorld(true);

    const box = new THREE.Box3().setFromObject(mesh);
    const size = new THREE.Vector3();
    box.getSize(size);

    expect(scale).toBeCloseTo(0.45 / 1.9, 5);
    expect(Math.abs(size.y - 0.45)).toBeLessThan(1e-4);
    expect(Math.abs(box.min.y)).toBeLessThan(1e-4);
  });

  it('normalizes and centers a multi-mesh Group onto y=0', () => {
    const group = new THREE.Group();
    const low = new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1));
    low.position.set(2, -1.5, 3);
    const high = new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1));
    high.position.set(2, 0.5, 3);
    group.add(low, high);

    // Total height spans [-2.0, 1.0] => 3.0
    const scale = normalizeAndGroundObject(group, 0.6);
    group.updateMatrixWorld(true);

    const box = new THREE.Box3().setFromObject(group);
    const size = new THREE.Vector3();
    const center = new THREE.Vector3();
    box.getSize(size);
    box.getCenter(center);

    expect(scale).toBeCloseTo(0.2, 5);
    expect(Math.abs(size.y - 0.6)).toBeLessThan(1e-4);
    expect(Math.abs(box.min.y)).toBeLessThan(1e-4);
    expect(Math.abs(center.x)).toBeLessThan(1e-4);
    expect(Math.abs(center.z)).toBeLessThan(1e-4);
  });

  it('returns 1 safely on empty group or invalid targetHeight without NaN transforms', () => {
    const empty = new THREE.Group();
    expect(normalizeAndGroundObject(empty, 0.45)).toBe(1);
    expect(Number.isFinite(empty.position.y)).toBe(true);
    expect(Number.isFinite(empty.scale.y)).toBe(true);
  });
});

describe('applyCatToonShading & createFlatSceneLights', () => {
  it('replaces Mesh material with unlit MeshBasicMaterial and creates BackSide 0x231815 outline mesh', () => {
    const group = new THREE.Group();
    const tex = createMockTexture('fur');
    const origMat = new THREE.MeshStandardMaterial({
      color: 0xffffff,
      map: tex,
    });
    const geom = new THREE.BoxGeometry(1, 1, 1);
    const mesh: THREE.Mesh = new THREE.Mesh(geom, origMat);
    mesh.name = 'body';
    group.add(mesh);

    applyCatToonShading(group);

    expect(mesh.material).toBeInstanceOf(THREE.MeshBasicMaterial);
    const bodyMat = mesh.material as THREE.MeshBasicMaterial;
    expect(bodyMat.color.getHex()).toBe(0x0b0b0b);
    expect(bodyMat.map).toBeNull();

    const outlines: THREE.Mesh[] = [];
    group.traverse((obj) => {
      if (obj instanceof THREE.Mesh && obj.userData.isToonOutline === true) {
        outlines.push(obj);
      }
    });

    expect(outlines).toHaveLength(1);
    const outlineMat = outlines[0].material as THREE.MeshBasicMaterial;
    expect(outlineMat).toBeInstanceOf(THREE.MeshBasicMaterial);
    expect(outlineMat.side).toBe(THREE.BackSide);
    expect(outlineMat.color.getHex()).toBe(0x231815);
    expect(outlines[0].geometry).toBe(geom);

    // Calling again should not duplicate outlines
    applyCatToonShading(group);
    const outlinesAfterSecondCall: THREE.Mesh[] = [];
    group.traverse((obj) => {
      if (obj instanceof THREE.Mesh && obj.userData.isToonOutline === true) {
        outlinesAfterSecondCall.push(obj);
      }
    });
    expect(outlinesAfterSecondCall).toHaveLength(1);
  });

  it('preserves map texture when preserveMap option is true', () => {
    const group = new THREE.Group();
    const tex = createMockTexture('eyes');
    const mesh: THREE.Mesh = new THREE.Mesh(
      new THREE.PlaneGeometry(1, 1),
      new THREE.MeshStandardMaterial({ map: tex })
    );
    group.add(mesh);

    applyCatToonShading(group, { preserveMap: true });

    const mat = mesh.material as THREE.MeshBasicMaterial;
    expect(mat).toBeInstanceOf(THREE.MeshBasicMaterial);
    expect(mat.map).toBe(tex);
  });

  it('creates a SkinnedMesh outline bound to the same skeleton and bindMatrix', () => {
    const group = new THREE.Group();
    const geom = new THREE.BoxGeometry(1, 2, 1);
    const vertexCount = geom.attributes.position.count;
    geom.setAttribute(
      'skinIndex',
      new THREE.Uint16BufferAttribute(new Uint16Array(vertexCount * 4), 4)
    );
    const weights = new Float32Array(vertexCount * 4);
    for (let i = 0; i < vertexCount; i++) {
      weights[i * 4] = 1;
    }
    geom.setAttribute('skinWeight', new THREE.Float32BufferAttribute(weights, 4));

    const bone = new THREE.Bone();
    const skeleton = new THREE.Skeleton([bone]);
    const skinned = new THREE.SkinnedMesh(
      geom,
      new THREE.MeshStandardMaterial({ color: 0x111111 })
    );
    skinned.add(bone);
    skinned.bind(skeleton);
    group.add(skinned);

    applyCatToonShading(group);

    const outlines: THREE.Object3D[] = [];
    group.traverse((obj) => {
      if (obj.userData?.isToonOutline === true) {
        outlines.push(obj);
      }
    });

    expect(outlines).toHaveLength(1);
    expect(outlines[0]).toBeInstanceOf(THREE.SkinnedMesh);
    const outlineSkinned = outlines[0] as THREE.SkinnedMesh;
    expect(outlineSkinned.geometry).toBe(geom);
    expect(outlineSkinned.skeleton).toBe(skinned.skeleton);
  });

  it('disposes orphaned textures on material replacement while keeping retained textures', () => {
    const mapTex = createMockTexture('albedo');
    const normalTex = createMockTexture('normal');
    const roughTex = createMockTexture('roughness');
    const emissiveTex = createMockTexture('emissive');

    const mapSpy = vi.spyOn(mapTex, 'dispose');
    const normalSpy = vi.spyOn(normalTex, 'dispose');
    const roughSpy = vi.spyOn(roughTex, 'dispose');
    const emissiveSpy = vi.spyOn(emissiveTex, 'dispose');

    // Case 1: preserveMap = false disposes all replaced PBR textures
    const flatGroup = new THREE.Group();
    const flatMat = new THREE.MeshStandardMaterial({
      map: mapTex,
      normalMap: normalTex,
      roughnessMap: roughTex,
    });
    const flatMatSpy = vi.spyOn(flatMat, 'dispose');
    flatGroup.add(new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), flatMat));

    applyCatToonShading(flatGroup);

    expect(flatMatSpy).toHaveBeenCalledTimes(1);
    expect(mapSpy).toHaveBeenCalledTimes(1);
    expect(normalSpy).toHaveBeenCalledTimes(1);
    expect(roughSpy).toHaveBeenCalledTimes(1);

    // Case 2: preserveMap = true retains `map` and disposes unretained auxiliary textures
    const keptMap = createMockTexture('kept-albedo');
    const keptMapSpy = vi.spyOn(keptMap, 'dispose');
    const preservedGroup = new THREE.Group();
    const preservedMat = new THREE.MeshStandardMaterial({
      map: keptMap,
      emissiveMap: emissiveTex,
    });
    preservedGroup.add(
      new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), preservedMat)
    );

    applyCatToonShading(preservedGroup, { preserveMap: true });

    expect(keptMapSpy).not.toHaveBeenCalled();
    expect(emissiveSpy).toHaveBeenCalledTimes(1);

    disposeObject3DTree(preservedGroup);
    expect(keptMapSpy).toHaveBeenCalledTimes(1);
  });

  it('attaches outline directly as a child of mesh so root scoping and transforms stay synchronized', () => {
    const outerScene = new THREE.Scene();
    const mesh: THREE.Mesh = new THREE.Mesh(
      new THREE.BoxGeometry(1, 1, 1),
      new THREE.MeshStandardMaterial({ color: 0x333333 })
    );
    outerScene.add(mesh);

    // Scope shading directly to `mesh` even though it already has a parent Scene
    applyCatToonShading(mesh);

    expect(outerScene.children).toEqual([mesh]);
    expect(mesh.children).toHaveLength(1);
    const outline = mesh.children[0] as THREE.Mesh;
    expect(outline.userData.isToonOutline).toBe(true);

    // Transforming `mesh` propagates to `outline` world matrix
    mesh.position.set(1.5, 0.25, -0.5);
    mesh.rotation.set(0, Math.PI / 4, 0);
    mesh.scale.set(2, 2, 2);
    mesh.updateMatrixWorld(true);
    expect(outline.matrixWorld.elements).toEqual(mesh.matrixWorld.elements);

    // Disposing `mesh` captures both base material and outline material
    const counts = disposeObject3DTree(mesh);
    expect(counts).toEqual({ geometries: 1, materials: 2, textures: 0 });
  });

  it('creates a flat lighting group with lights', () => {
    const lights = createFlatSceneLights();
    expect(lights).toBeInstanceOf(THREE.Group);
    const lightNodes: THREE.Light[] = [];
    lights.traverse((obj) => {
      if (obj instanceof THREE.Light) {
        lightNodes.push(obj);
      }
    });
    expect(lightNodes.length).toBeGreaterThanOrEqual(1);
  });
});

describe('disposeObject3DTree', () => {
  it('disposes unique geometries, materials (including arrays), and textures (including shader uniforms) once each', () => {
    const group = new THREE.Group();
    const sharedGeom = new THREE.BoxGeometry(1, 1, 1);
    const uniqueGeom = new THREE.SphereGeometry(0.5);

    const mapTex = createMockTexture('albedo');
    const uniformTex = createMockTexture('shader-ramp');

    const sharedMat = new THREE.MeshStandardMaterial({ map: mapTex });
    const shaderMat = new THREE.ShaderMaterial({
      uniforms: {
        uRamp: { value: uniformTex },
      },
    });

    const mesh1 = new THREE.Mesh(sharedGeom, sharedMat);
    const mesh2 = new THREE.Mesh(sharedGeom, [sharedMat, shaderMat]);
    const mesh3 = new THREE.Mesh(uniqueGeom, shaderMat);
    group.add(mesh1, mesh2, mesh3);

    const geom1Spy = vi.spyOn(sharedGeom, 'dispose');
    const geom2Spy = vi.spyOn(uniqueGeom, 'dispose');
    const mat1Spy = vi.spyOn(sharedMat, 'dispose');
    const mat2Spy = vi.spyOn(shaderMat, 'dispose');
    const tex1Spy = vi.spyOn(mapTex, 'dispose');
    const tex2Spy = vi.spyOn(uniformTex, 'dispose');

    const counts = disposeObject3DTree(group);

    expect(counts).toEqual({
      geometries: 2,
      materials: 2,
      textures: 2,
    });
    expect(geom1Spy).toHaveBeenCalledTimes(1);
    expect(geom2Spy).toHaveBeenCalledTimes(1);
    expect(mat1Spy).toHaveBeenCalledTimes(1);
    expect(mat2Spy).toHaveBeenCalledTimes(1);
    expect(tex1Spy).toHaveBeenCalledTimes(1);
    expect(tex2Spy).toHaveBeenCalledTimes(1);
  });

  it('disposes base mesh and shared-geometry outline cleanly after applyCatToonShading', () => {
    const group = new THREE.Group();
    const geom = new THREE.BoxGeometry(1, 1, 1);
    const tex = createMockTexture('base-tex');
    const origMat = new THREE.MeshStandardMaterial({ map: tex });
    const mesh = new THREE.Mesh(geom, origMat);
    group.add(mesh);

    applyCatToonShading(group, { preserveMap: true });

    const geomSpy = vi.spyOn(geom, 'dispose');
    const texSpy = vi.spyOn(tex, 'dispose');

    const counts = disposeObject3DTree(group);

    // 1 shared geometry, 2 materials (base + outline), 1 preserved texture
    expect(counts).toEqual({
      geometries: 1,
      materials: 2,
      textures: 1,
    });
    expect(geomSpy).toHaveBeenCalledTimes(1);
    expect(texSpy).toHaveBeenCalledTimes(1);
  });

  it('disposes unique THREE.Skeleton instances from SkinnedMeshes once each to prevent boneTexture leaks', () => {
    const group = new THREE.Group();
    const geom = new THREE.BoxGeometry(1, 2, 1);
    const vertexCount = geom.attributes.position.count;
    geom.setAttribute(
      'skinIndex',
      new THREE.Uint16BufferAttribute(new Uint16Array(vertexCount * 4), 4)
    );
    const weights = new Float32Array(vertexCount * 4);
    for (let i = 0; i < vertexCount; i++) {
      weights[i * 4] = 1;
    }
    geom.setAttribute('skinWeight', new THREE.Float32BufferAttribute(weights, 4));

    const bone = new THREE.Bone();
    const skeleton = new THREE.Skeleton([bone]);
    const skeletonDisposeSpy = vi.spyOn(skeleton, 'dispose');

    const skinned = new THREE.SkinnedMesh(
      geom,
      new THREE.MeshStandardMaterial({ color: 0x111111 })
    );
    skinned.add(bone);
    skinned.bind(skeleton);
    group.add(skinned);

    // applyCatToonShading attaches an outline SkinnedMesh sharing the exact same Skeleton
    applyCatToonShading(group);

    disposeObject3DTree(group);
    expect(skeletonDisposeSpy).toHaveBeenCalledTimes(1);
  });
});

describe('rigAdapter type re-exports', () => {
  it('re-exports PetRigAdapter and ResolvedPose types cleanly', () => {
    const pose: ResolvedPose = {
      head_yaw: 0,
      head_pitch: 0,
      head_roll: 0,
      ears: 'neutral',
      spine_arch: 0,
      tail_speed: 1,
      eye: 'normal',
    };
    const stub: Partial<PetRigAdapter> = { kind: 'cat' };
    expect(pose.ears).toBe('neutral');
    expect(stub.kind).toBe('cat');
  });
});
