import { expect, it } from 'vitest';
import { opaqueHitboxes } from '../src/scene/silhouette';

it('keeps transparent gaps click-through and uses top-left logical coordinates', () => {
  const rgba = new Uint8Array(5 * 3 * 4);
  const alphaRows = [[0, 255, 2, 0, 0], [16, 20, 0, 127, 0], [255, 255, 0, 127, 0]];
  alphaRows.flat().forEach((alpha, i) => { rgba[i * 4 + 3] = alpha; });
  expect(opaqueHitboxes(rgba, 5, 3)).toEqual([
    { id: 'pet', x: 0, y: 0, w: 2, h: 2 },
    { id: 'pet', x: 3, y: 0, w: 1, h: 2 },
    { id: 'pet', x: 1, y: 2, w: 1, h: 1 },
  ]);
});
