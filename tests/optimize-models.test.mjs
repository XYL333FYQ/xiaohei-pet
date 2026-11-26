import { describe, expect, it } from 'vitest';
import sharp from 'sharp';
import {
  parseGlb,
  rebuildGlb,
  optimizeCatGlb,
  optimizeVrmGlb,
} from '../scripts/optimize-models.mjs';

const GLB_MAGIC = 0x46546c67;
const GLB_VERSION = 2;
const CHUNK_JSON = 0x4e4f534a;
const CHUNK_BIN = 0x004e4942;

const COMPONENT_BYTE_SIZE = {
  5120: 1,
  5121: 1,
  5122: 2,
  5123: 2,
  5125: 4,
  5126: 4,
};

const TYPE_COMPONENT_COUNT = {
  SCALAR: 1,
  VEC2: 2,
  VEC3: 3,
  VEC4: 4,
  MAT2: 4,
  MAT3: 9,
  MAT4: 16,
};

function align4(n) {
  return (n + 3) & ~3;
}

function buildTestGlb(json, viewDataList) {
  const nextJson = structuredClone(json);
  let binOffset = 0;
  const packedChunks = [];
  for (let i = 0; i < viewDataList.length; i++) {
    const data = viewDataList[i];
    const pad = align4(binOffset) - binOffset;
    if (pad > 0) {
      packedChunks.push(new Uint8Array(pad));
      binOffset += pad;
    }
    nextJson.bufferViews[i].byteOffset = binOffset;
    nextJson.bufferViews[i].byteLength = data.byteLength;
    packedChunks.push(data);
    binOffset += data.byteLength;
  }
  const binTailPad = align4(binOffset) - binOffset;
  if (binTailPad > 0) {
    packedChunks.push(new Uint8Array(binTailPad));
    binOffset += binTailPad;
  }
  nextJson.buffers = [{ byteLength: binOffset }];

  const jsonBytesRaw = new TextEncoder().encode(JSON.stringify(nextJson));
  const jsonPaddedLen = align4(jsonBytesRaw.byteLength);
  const jsonBytes = new Uint8Array(jsonPaddedLen);
  jsonBytes.set(jsonBytesRaw, 0);
  jsonBytes.fill(0x20, jsonBytesRaw.byteLength);

  const totalLength = 12 + 8 + jsonPaddedLen + 8 + binOffset;
  const out = new Uint8Array(totalLength);
  const view = new DataView(out.buffer);
  view.setUint32(0, GLB_MAGIC, true);
  view.setUint32(4, GLB_VERSION, true);
  view.setUint32(8, totalLength, true);

  view.setUint32(12, jsonPaddedLen, true);
  view.setUint32(16, CHUNK_JSON, true);
  out.set(jsonBytes, 20);

  const binHeaderOffset = 20 + jsonPaddedLen;
  view.setUint32(binHeaderOffset, binOffset, true);
  view.setUint32(binHeaderOffset + 4, CHUNK_BIN, true);

  let cursor = binHeaderOffset + 8;
  for (const chunk of packedChunks) {
    out.set(chunk, cursor);
    cursor += chunk.byteLength;
  }
  return out;
}

function hasOutOfBoundsAccessors(json, bin) {
  const bufferLength = json.buffers?.[0]?.byteLength ?? 0;
  if (bufferLength > bin.byteLength) return true;
  for (const bv of json.bufferViews ?? []) {
    const start = bv.byteOffset ?? 0;
    if (start + bv.byteLength > bufferLength) return true;
  }
  for (const acc of json.accessors ?? []) {
    if (acc.bufferView === undefined) continue;
    const bv = json.bufferViews[acc.bufferView];
    if (!bv) return true;
    const compSize = COMPONENT_BYTE_SIZE[acc.componentType];
    const compCount = TYPE_COMPONENT_COUNT[acc.type];
    const elemBytes = compSize * compCount;
    const stride = bv.byteStride ?? elemBytes;
    const accOffset = acc.byteOffset ?? 0;
    const requiredBytes =
      acc.count > 0 ? accOffset + (acc.count - 1) * stride + elemBytes : accOffset;
    if (requiredBytes > bv.byteLength) return true;
    if ((bv.byteOffset ?? 0) + bv.byteLength > bin.byteLength) return true;
  }
  return false;
}

describe('optimize-models GLB/VRM binary tools', () => {
  it('parseGlb parses JSON and BIN chunks and rejects invalid headers', () => {
    const pos = new Uint8Array(new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0]).buffer);
    const idx = new Uint8Array(new Uint16Array([0, 1, 2]).buffer); // 6 bytes
    const glb = buildTestGlb(
      {
        asset: { version: '2.0' },
        buffers: [{ byteLength: 0 }],
        bufferViews: [
          { buffer: 0, byteOffset: 0, byteLength: 0, target: 34962 },
          { buffer: 0, byteOffset: 0, byteLength: 0, target: 34963 },
        ],
        accessors: [
          { bufferView: 0, componentType: 5126, count: 3, type: 'VEC3' },
          { bufferView: 1, componentType: 5123, count: 3, type: 'SCALAR' },
        ],
      },
      [pos, idx]
    );

    const parsed = parseGlb(glb);
    expect(parsed.json.asset.version).toBe('2.0');
    expect(parsed.bin).toBeInstanceOf(Uint8Array);
    expect(parsed.bin.byteLength % 4).toBe(0);
    expect(hasOutOfBoundsAccessors(parsed.json, parsed.bin)).toBe(false);

    const bad = new Uint8Array(glb);
    bad[0] = 0x00;
    expect(() => parseGlb(bad)).toThrow();
  });

  it('rebuildGlb repacks bufferViews with 4-byte alignment, updates offsets, shrinks size, and preserves VRM extensions', () => {
    const posBytes = new Uint8Array(new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0]).buffer);
    const idxBytes = new Uint8Array(new Uint16Array([0, 1, 2]).buffer); // 6 bytes
    const img0Bytes = new Uint8Array(256).fill(0xaa);
    const animBytes = new Uint8Array(new Float32Array([0, 0.25, 0.5, 1, 2, 3]).buffer);
    const img1Bytes = new Uint8Array(95).fill(0xbb);

    const vrmExtension = {
      exporterVersion: 'UniVRM-0.66',
      blendShapeMaster: {
        blendShapeGroups: [
          { name: 'Blink', presetName: 'blink', binds: [{ mesh: 0, index: 0, weight: 100 }] },
          { name: 'A', presetName: 'a', binds: [{ mesh: 0, index: 1, weight: 100 }] },
        ],
      },
    };

    const originalJson = {
      asset: { version: '2.0' },
      extensionsUsed: ['KHR_materials_unlit', 'VRM'],
      extensions: { VRM: vrmExtension },
      skins: [{ joints: [0, 1, 2] }],
      animations: [{ name: 'Walking', channels: [], samplers: [] }],
      buffers: [{ byteLength: 0 }],
      bufferViews: [
        { buffer: 0, byteOffset: 0, byteLength: 0, target: 34962 },
        { buffer: 0, byteOffset: 0, byteLength: 0, target: 34963 },
        { buffer: 0, byteOffset: 0, byteLength: 0 }, // image 0
        { buffer: 0, byteOffset: 0, byteLength: 0 }, // anim after image 0
        { buffer: 0, byteOffset: 0, byteLength: 0 }, // image 1
      ],
      accessors: [
        { bufferView: 0, componentType: 5126, count: 3, type: 'VEC3' },
        { bufferView: 1, componentType: 5123, count: 3, type: 'SCALAR' },
        { bufferView: 3, byteOffset: 8, componentType: 5126, count: 4, type: 'SCALAR' },
      ],
      images: [
        { name: 'tex0', mimeType: 'image/png', bufferView: 2 },
        { name: 'tex1', mimeType: 'image/png', bufferView: 4 },
      ],
    };

    const originalGlb = buildTestGlb(originalJson, [
      posBytes,
      idxBytes,
      img0Bytes,
      animBytes,
      img1Bytes,
    ]);
    const parsed = parseGlb(originalGlb);
    const originalSnapshot = structuredClone(parsed.json);

    const replacement0 = new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13]); // 13 bytes
    const rebuilt = rebuildGlb(
      parsed.json,
      parsed.bin,
      new Map([[0, { data: replacement0, mimeType: 'image/webp' }]])
    );

    // Caller's parsed.json must not be mutated
    expect(parsed.json).toEqual(originalSnapshot);

    // Byte size shrunk and 4-byte aligned GLB structure
    expect(rebuilt.byteLength).toBeLessThan(originalGlb.byteLength);
    expect(rebuilt.byteLength % 4).toBe(0);

    const dv = new DataView(rebuilt.buffer, rebuilt.byteOffset, rebuilt.byteLength);
    expect(dv.getUint32(0, true)).toBe(GLB_MAGIC);
    expect(dv.getUint32(4, true)).toBe(GLB_VERSION);
    expect(dv.getUint32(8, true)).toBe(rebuilt.byteLength);

    const jsonLen = dv.getUint32(12, true);
    expect(jsonLen % 4).toBe(0);
    expect(dv.getUint32(16, true)).toBe(CHUNK_JSON);
    const binHdr = 20 + jsonLen;
    const binLen = dv.getUint32(binHdr, true);
    expect(binLen % 4).toBe(0);
    expect(dv.getUint32(binHdr + 4, true)).toBe(CHUNK_BIN);
    // Check BIN trailing padding for 13-byte image at end or intermediate padding is 0x00
    const afterRebuilt = parseGlb(rebuilt);
    expect(afterRebuilt.json.images[0].mimeType).toBe('image/webp');
    expect(afterRebuilt.json.images[1].mimeType).toBe('image/png');

    for (const bv of afterRebuilt.json.bufferViews) {
      expect(bv.byteOffset % 4).toBe(0);
    }

    const bvImg0 = afterRebuilt.json.bufferViews[2];
    expect(bvImg0.byteLength).toBe(13);
    expect(
      afterRebuilt.bin.subarray(bvImg0.byteOffset, bvImg0.byteOffset + bvImg0.byteLength)
    ).toEqual(replacement0);

    // Verify padding bytes after non-4-aligned bufferView are 0x00
    expect(afterRebuilt.bin[bvImg0.byteOffset + 13]).toBe(0x00);
    expect(afterRebuilt.bin[bvImg0.byteOffset + 14]).toBe(0x00);
    expect(afterRebuilt.bin[bvImg0.byteOffset + 15]).toBe(0x00);

    // Non-image bufferView AFTER replaced image must shift cleanly and keep exact bytes
    const bvAnim = afterRebuilt.json.bufferViews[3];
    expect(bvAnim.byteOffset).toBeLessThan(parsed.json.bufferViews[3].byteOffset);
    expect(
      afterRebuilt.bin.subarray(bvAnim.byteOffset, bvAnim.byteOffset + bvAnim.byteLength)
    ).toEqual(animBytes);

    // Unreplaced image 1 kept exact bytes
    const bvImg1 = afterRebuilt.json.bufferViews[4];
    expect(
      afterRebuilt.bin.subarray(bvImg1.byteOffset, bvImg1.byteOffset + bvImg1.byteLength)
    ).toEqual(img1Bytes);

    expect(hasOutOfBoundsAccessors(afterRebuilt.json, afterRebuilt.bin)).toBe(false);
    expect(afterRebuilt.json.extensions.VRM).toEqual(vrmExtension);
    expect(afterRebuilt.json.skins).toEqual([{ joints: [0, 1, 2] }]);
    expect(afterRebuilt.json.animations).toEqual([{ name: 'Walking', channels: [], samplers: [] }]);
  });

  it('rebuildGlb also accepts parsed { json, bin } object form', () => {
    const posBytes = new Uint8Array(12).fill(1);
    const imgBytes = new Uint8Array(64).fill(2);
    const glb = buildTestGlb(
      {
        asset: { version: '2.0' },
        buffers: [{ byteLength: 0 }],
        bufferViews: [
          { buffer: 0, byteOffset: 0, byteLength: 0 },
          { buffer: 0, byteOffset: 0, byteLength: 0 },
        ],
        images: [{ name: 'tex', mimeType: 'image/png', bufferView: 1 }],
      },
      [posBytes, imgBytes]
    );
    const parsed = parseGlb(glb);
    const replacement = new Uint8Array([9, 8, 7, 6]);
    const rebuilt = rebuildGlb(parsed, new Map([[0, { data: replacement, mimeType: 'image/png' }]]));
    const reparsed = parseGlb(rebuilt);
    expect(reparsed.json.bufferViews[1].byteLength).toBe(4);
    expect(reparsed.bin.subarray(12, 16)).toEqual(replacement);
  });

  it('optimizeVrmGlb downscales >1024px PNGs while preserving RGBA alpha, VRM extensions, and <=1024px textures', async () => {
    // Construct a 1200x1200 RGBA PNG with explicit transparent + opaque pixels
    const wBig = 1200;
    const hBig = 1200;
    const rawBig = Buffer.alloc(wBig * hBig * 4);
    for (let y = 0; y < hBig; y++) {
      for (let x = 0; x < wBig; x++) {
        const idx = (y * wBig + x) * 4;
        rawBig[idx] = 240;
        rawBig[idx + 1] = 240;
        rawBig[idx + 2] = 245;
        rawBig[idx + 3] = x < wBig / 2 ? 0 : 255;
      }
    }
    const bigPng = await sharp(rawBig, { raw: { width: wBig, height: hBig, channels: 4 } })
      .png({ compressionLevel: 0 })
      .toBuffer();

    const smallPng = await sharp({
      create: { width: 128, height: 128, channels: 3, background: { r: 20, g: 20, b: 20 } },
    })
      .png()
      .toBuffer();

    const posBytes = new Uint8Array(new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0]).buffer);
    const vrmJson = {
      asset: { version: '2.0' },
      extensionsUsed: ['KHR_materials_unlit', 'VRM'],
      extensions: {
        VRM: {
          blendShapeMaster: {
            blendShapeGroups: [
              { name: 'Blink', presetName: 'blink', binds: [{ mesh: 0, index: 0, weight: 100 }] },
              { name: 'A', presetName: 'a', binds: [{ mesh: 0, index: 1, weight: 100 }] },
            ],
          },
        },
      },
      materials: [{ name: '白发', alphaMode: 'MASK', alphaCutoff: 0.5 }],
      skins: [{ joints: [0, 1, 2] }],
      buffers: [{ byteLength: 0 }],
      bufferViews: [
        { buffer: 0, byteOffset: 0, byteLength: 0, target: 34962 },
        { buffer: 0, byteOffset: 0, byteLength: 0 },
        { buffer: 0, byteOffset: 0, byteLength: 0 },
      ],
      accessors: [{ bufferView: 0, componentType: 5126, count: 3, type: 'VEC3' }],
      images: [
        { name: 'hair_mask', mimeType: 'image/png', bufferView: 1 },
        { name: 'thumb', mimeType: 'image/png', bufferView: 2 },
      ],
    };
    const inputVrm = buildTestGlb(vrmJson, [posBytes, bigPng, smallPng]);
    const optimized = await optimizeVrmGlb(inputVrm);
    expect(optimized.byteLength).toBeLessThan(inputVrm.byteLength);

    const parsed = parseGlb(optimized);
    expect(hasOutOfBoundsAccessors(parsed.json, parsed.bin)).toBe(false);
    expect(parsed.json.extensions.VRM.blendShapeMaster.blendShapeGroups).toHaveLength(2);
    expect(parsed.json.images[0].mimeType).toBe('image/png');
    expect(parsed.json.images[1].mimeType).toBe('image/png');

    const bv0 = parsed.json.bufferViews[1];
    const outBigPng = parsed.bin.subarray(bv0.byteOffset, bv0.byteOffset + bv0.byteLength);
    const meta0 = await sharp(outBigPng).metadata();
    expect(meta0.width).toBeLessThanOrEqual(1024);
    expect(meta0.height).toBeLessThanOrEqual(1024);
    expect(meta0.hasAlpha).toBe(true);

    const bv1 = parsed.json.bufferViews[2];
    const outSmallPng = parsed.bin.subarray(bv1.byteOffset, bv1.byteOffset + bv1.byteLength);
    expect(Buffer.from(outSmallPng)).toEqual(smallPng);
  });

  it('optimizeCatGlb resizes baseColor <=512px, replaces normal/metallicRoughness, and preserves skins & Walking animation', async () => {
    const bigColor = await sharp({
      create: { width: 1024, height: 1024, channels: 3, background: { r: 20, g: 20, b: 25 } },
    })
      .png({ compressionLevel: 0 })
      .toBuffer();
    const bigNormal = await sharp({
      create: { width: 1024, height: 1024, channels: 3, background: { r: 128, g: 128, b: 255 } },
    })
      .png({ compressionLevel: 0 })
      .toBuffer();
    const bigMr = await sharp({
      create: { width: 1024, height: 1024, channels: 3, background: { r: 0, g: 200, b: 0 } },
    })
      .png({ compressionLevel: 0 })
      .toBuffer();

    const posBytes = new Uint8Array(new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0]).buffer);
    const catJson = {
      asset: { version: '2.0' },
      skins: [{ joints: [0, 1] }],
      animations: [{ name: 'Walking', channels: [], samplers: [] }],
      materials: [
        {
          name: 'BakedMaterial',
          pbrMetallicRoughness: {
            baseColorTexture: { index: 1 },
            metallicRoughnessTexture: { index: 2 },
          },
          normalTexture: { index: 0 },
        },
      ],
      textures: [{ source: 0 }, { source: 1 }, { source: 2 }],
      buffers: [{ byteLength: 0 }],
      bufferViews: [
        { buffer: 0, byteOffset: 0, byteLength: 0, target: 34962 },
        { buffer: 0, byteOffset: 0, byteLength: 0 },
        { buffer: 0, byteOffset: 0, byteLength: 0 },
        { buffer: 0, byteOffset: 0, byteLength: 0 },
      ],
      accessors: [{ bufferView: 0, componentType: 5126, count: 3, type: 'VEC3' }],
      images: [
        { name: 'normal', mimeType: 'image/png', bufferView: 1 },
        { name: 'texture_0', mimeType: 'image/png', bufferView: 2 },
        { name: 'texture_0_metallic_roughness', mimeType: 'image/png', bufferView: 3 },
      ],
    };

    const inputCat = buildTestGlb(catJson, [posBytes, bigNormal, bigColor, bigMr]);
    const optimized = await optimizeCatGlb(inputCat);
    expect(optimized.byteLength).toBeLessThan(inputCat.byteLength);

    const parsed = parseGlb(optimized);
    expect(hasOutOfBoundsAccessors(parsed.json, parsed.bin)).toBe(false);
    expect(parsed.json.skins).toEqual([{ joints: [0, 1] }]);
    expect(parsed.json.animations[0].name).toBe('Walking');
    expect(parsed.json.materials[0].normalTexture).toBeUndefined();
    expect(parsed.json.materials[0].pbrMetallicRoughness.metallicRoughnessTexture).toBeUndefined();

    const bvColor = parsed.json.bufferViews[parsed.json.images[1].bufferView];
    const colorMeta = await sharp(
      parsed.bin.subarray(bvColor.byteOffset, bvColor.byteOffset + bvColor.byteLength)
    ).metadata();
    expect(colorMeta.width).toBeLessThanOrEqual(512);
    expect(colorMeta.height).toBeLessThanOrEqual(512);

    const bvNorm = parsed.json.bufferViews[parsed.json.images[0].bufferView];
    const normMeta = await sharp(
      parsed.bin.subarray(bvNorm.byteOffset, bvNorm.byteOffset + bvNorm.byteLength)
    ).metadata();
    expect(normMeta.width).toBe(1);
    expect(normMeta.height).toBe(1);
  });
});
