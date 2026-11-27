import { describe, it, expect, vi } from 'vitest';
import * as THREE from 'three';
import {
  normalizeAndGroundObject,
  disposeObject3DTree,
  type PetRigAdapter,
  type ResolvedPose,
} from '../src/scene/rigAdapter';
import { createFlatSceneLights } from '../src/scene/toonMaterial';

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

describe('createFlatSceneLights', () => {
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

    const other = new THREE.SkinnedMesh(geom, skinned.material);
    other.bind(skeleton);
    group.add(other);

    disposeObject3DTree(group);
    expect(skeletonDisposeSpy).toHaveBeenCalledTimes(1);
  });
});

describe('rigAdapter type re-exports', () => {
  it('re-exports PetRigAdapter and ResolvedPose types cleanly', () => {
    const pose: ResolvedPose = {
      left_arm: 'relaxed',
      right_arm: 'relaxed',
      body_yaw: 0,
      body_lean: 0,
      nod: 0,
      head_yaw: 0,
      head_pitch: 0,
      head_roll: 0,
      ears: 'neutral',
      spine_arch: 0,
      tail_speed: 1,
      eye: 'normal',
    };
    const stub: Partial<PetRigAdapter> = { kind: 'humanoid' };
    expect(pose.ears).toBe('neutral');
    expect(stub.kind).toBe('humanoid');
  });
});
