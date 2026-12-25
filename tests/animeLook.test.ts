import { describe, expect, it } from 'vitest';
import * as THREE from 'three';
import { applyAnimeLook, animeLookFor, DEFAULT_ANIME_LOOK, WHITE_ANIME_LOOK } from '../src/scene/animeLook';

function fakeMToon(name: string, withMatcap: boolean) {
  const m = new THREE.ShaderMaterial() as THREE.ShaderMaterial & Record<string, unknown>;
  m.name = name;
  Object.assign(m, {
    shadingToonyFactor: 0.9,
    outlineWidthFactor: 0.002,
    outlineColorFactor: new THREE.Color(0x8d5a34),
    matcapFactor: new THREE.Color(1, 1, 1),
    matcapTexture: withMatcap ? new THREE.Texture() : null,
  });
  return m;
}

describe('applyAnimeLook', () => {
  it('tones down the plastic hair gloss and darkens the hair outline', () => {
    const hair = fakeMToon('头发', true);
    const root = new THREE.Mesh(new THREE.BufferGeometry(), hair);
    expect(applyAnimeLook(root)).toBe(1);
    expect((hair.matcapFactor as THREE.Color).r).toBeCloseTo(DEFAULT_ANIME_LOOK.hairGloss, 5);
    expect((hair.outlineColorFactor as THREE.Color).getHex()).toBe(DEFAULT_ANIME_LOOK.hairOutline);
    expect(hair.outlineWidthFactor).toBeCloseTo(0.002 * DEFAULT_ANIME_LOOK.outlineScale, 6);
    expect(hair.shadingToonyFactor).toBe(DEFAULT_ANIME_LOOK.toony);
  });

  it('leaves clothes colours alone and only thickens their line', () => {
    const cloth = fakeMToon('衣服', false);
    applyAnimeLook(new THREE.Mesh(new THREE.BufferGeometry(), cloth));
    expect((cloth.outlineColorFactor as THREE.Color).getHex()).toBe(0x8d5a34);
    expect((cloth.matcapFactor as THREE.Color).r).toBe(1);
  });

  it('is safe to run twice (outline does not keep growing)', () => {
    const hair = fakeMToon('头发', true);
    const root = new THREE.Mesh(new THREE.BufferGeometry(), hair);
    applyAnimeLook(root);
    applyAnimeLook(root);
    expect(hair.outlineWidthFactor).toBeCloseTo(0.002 * DEFAULT_ANIME_LOOK.outlineScale, 6);
  });

  it('ignores ordinary materials such as the chair', () => {
    const wood = new THREE.MeshStandardMaterial({ color: 0x655045 });
    expect(applyAnimeLook(new THREE.Mesh(new THREE.BufferGeometry(), wood))).toBe(0);
    expect(wood.color.getHex()).toBe(0x655045);
  });

  it('uses a soft grey line for white hair', () => {
    expect(animeLookFor('white')).toBe(WHITE_ANIME_LOOK);
    expect(animeLookFor('black')).toBe(DEFAULT_ANIME_LOOK);
    expect(WHITE_ANIME_LOOK.hairOutline).not.toBe(DEFAULT_ANIME_LOOK.hairOutline);
  });
});
