import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import sharp from 'sharp';

const GLB_MAGIC = 0x46546c67;
const GLB_VERSION = 2;
const CHUNK_JSON = 0x4e4f534a;
const CHUNK_BIN = 0x004e4942;

const CAT_MAX_TEX_DIM = 512;
const VRM_MAX_TEX_DIM = 1024;

function align4(n) {
  return (n + 3) & ~3;
}

function toUint8Array(input) {
  if (input instanceof Uint8Array) return input;
  if (input instanceof ArrayBuffer) return new Uint8Array(input);
  throw new TypeError('Expected Uint8Array or ArrayBuffer');
}

/**
 * Parses a glTF 2.0 / VRM 0.x GLB binary container into JSON metadata and BIN buffer.
 * @param {Uint8Array | ArrayBuffer} buffer
 * @returns {{ json: Record<string, any>; bin: Uint8Array }}
 */
export function parseGlb(buffer) {
  const bytes = toUint8Array(buffer);
  if (bytes.byteLength < 12) {
    throw new Error(`Invalid GLB: expected at least 12 bytes, got ${bytes.byteLength}`);
  }

  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const magic = view.getUint32(0, true);
  const version = view.getUint32(4, true);
  const totalLength = view.getUint32(8, true);

  if (magic !== GLB_MAGIC) {
    throw new Error(`Invalid GLB magic: 0x${magic.toString(16)}`);
  }
  if (version !== GLB_VERSION) {
    throw new Error(`Unsupported GLB version: ${version}`);
  }
  if (totalLength < 12 || totalLength > bytes.byteLength) {
    throw new Error(`Invalid GLB length: ${totalLength} (buffer has ${bytes.byteLength} bytes)`);
  }

  let offset = 12;
  let json = null;
  let bin = null;

  while (offset < totalLength) {
    if (offset + 8 > totalLength) {
      throw new Error(`Truncated GLB chunk header at offset ${offset}`);
    }
    const chunkLength = view.getUint32(offset, true);
    const chunkType = view.getUint32(offset + 4, true);
    const dataStart = offset + 8;
    const dataEnd = dataStart + chunkLength;
    if (dataEnd > totalLength) {
      throw new Error(`Truncated GLB chunk payload at offset ${offset}`);
    }

    const chunkSlice = bytes.subarray(dataStart, dataEnd);
    if (chunkType === CHUNK_JSON) {
      const text = new TextDecoder().decode(chunkSlice);
      json = JSON.parse(text);
    } else if (chunkType === CHUNK_BIN) {
      bin = bytes.slice(dataStart, dataEnd);
    }

    offset = dataEnd;
  }

  if (!json) {
    throw new Error('Invalid GLB: missing JSON chunk');
  }

  return {
    json,
    bin: bin ?? new Uint8Array(0),
  };
}

function normalizeReplacedImages(replacedImages) {
  if (!replacedImages) return new Map();
  if (replacedImages instanceof Map) return replacedImages;
  if (typeof replacedImages === 'object') {
    const map = new Map();
    for (const [k, v] of Object.entries(replacedImages)) {
      map.set(Number(k), v);
    }
    return map;
  }
  throw new TypeError('replacedImages must be a Map or plain object');
}

/**
 * Rebuilds a GLB container after replacing image payloads, repacking all bufferViews
 * cleanly with 4-byte alignment and updating offsets/lengths without mutating inputs.
 * Supports both `rebuildGlb(json, bin, replacedImages)` and `rebuildGlb({ json, bin }, replacedImages)`.
 */
export function rebuildGlb(jsonOrParsed, binOrReplaced, maybeReplaced) {
  let json;
  let bin;
  let rawReplaced;

  if (
    jsonOrParsed &&
    typeof jsonOrParsed === 'object' &&
    'json' in jsonOrParsed &&
    'bin' in jsonOrParsed &&
    !(binOrReplaced instanceof Uint8Array) &&
    !(binOrReplaced instanceof ArrayBuffer)
  ) {
    json = jsonOrParsed.json;
    bin = jsonOrParsed.bin;
    rawReplaced = binOrReplaced;
  } else {
    json = jsonOrParsed;
    bin = binOrReplaced;
    rawReplaced = maybeReplaced;
  }

  const binBytes = bin ? toUint8Array(bin) : new Uint8Array(0);
  const replacements = normalizeReplacedImages(rawReplaced);
  const nextJson = structuredClone(json);

  if (!Array.isArray(nextJson.bufferViews)) {
    nextJson.bufferViews = [];
  }

  const bvReplacements = new Map();
  for (const [imageIndex, entry] of replacements.entries()) {
    const img = nextJson.images?.[imageIndex];
    if (!img) {
      throw new RangeError(`Image index ${imageIndex} out of bounds`);
    }
    const replacementData = toUint8Array(entry.data);
    if (entry.mimeType) {
      img.mimeType = entry.mimeType;
    }

    if (img.bufferView === undefined) {
      nextJson.bufferViews.push({
        buffer: 0,
        byteOffset: 0,
        byteLength: replacementData.byteLength,
      });
      img.bufferView = nextJson.bufferViews.length - 1;
    }

    const bvIdx = img.bufferView;
    if (bvIdx < 0 || bvIdx >= nextJson.bufferViews.length) {
      throw new RangeError(`bufferView index ${bvIdx} out of bounds for image ${imageIndex}`);
    }
    bvReplacements.set(bvIdx, replacementData);
  }

  const packedChunks = [];
  let binCursor = 0;

  for (let i = 0; i < nextJson.bufferViews.length; i++) {
    const bv = nextJson.bufferViews[i];
    const alignPad = align4(binCursor) - binCursor;
    if (alignPad > 0) {
      packedChunks.push(new Uint8Array(alignPad));
      binCursor += alignPad;
    }

    let slice;
    if (bvReplacements.has(i)) {
      slice = bvReplacements.get(i);
    } else {
      const start = bv.byteOffset ?? 0;
      const end = start + bv.byteLength;
      if (end > binBytes.byteLength) {
        throw new RangeError(
          `bufferView ${i} [${start}, ${end}) exceeds BIN chunk size ${binBytes.byteLength}`
        );
      }
      slice = binBytes.subarray(start, end);
    }

    bv.byteOffset = binCursor;
    bv.byteLength = slice.byteLength;
    packedChunks.push(slice);
    binCursor += slice.byteLength;
  }

  const binTailPad = align4(binCursor) - binCursor;
  if (binTailPad > 0) {
    packedChunks.push(new Uint8Array(binTailPad));
    binCursor += binTailPad;
  }

  if (Array.isArray(nextJson.buffers) && nextJson.buffers.length > 0) {
    nextJson.buffers[0].byteLength = binCursor;
  } else if (binCursor > 0) {
    nextJson.buffers = [{ byteLength: binCursor }];
  }

  const jsonRaw = new TextEncoder().encode(JSON.stringify(nextJson));
  const jsonPaddedLen = align4(jsonRaw.byteLength);
  const jsonChunk = new Uint8Array(jsonPaddedLen);
  jsonChunk.set(jsonRaw, 0);
  jsonChunk.fill(0x20, jsonRaw.byteLength);

  const hasBinChunk = binCursor > 0;
  const totalLength = 12 + 8 + jsonPaddedLen + (hasBinChunk ? 8 + binCursor : 0);
  const out = new Uint8Array(totalLength);
  const outView = new DataView(out.buffer);

  outView.setUint32(0, GLB_MAGIC, true);
  outView.setUint32(4, GLB_VERSION, true);
  outView.setUint32(8, totalLength, true);

  outView.setUint32(12, jsonPaddedLen, true);
  outView.setUint32(16, CHUNK_JSON, true);
  out.set(jsonChunk, 20);

  if (hasBinChunk) {
    const binHeaderOffset = 20 + jsonPaddedLen;
    outView.setUint32(binHeaderOffset, binCursor, true);
    outView.setUint32(binHeaderOffset + 4, CHUNK_BIN, true);

    let writePos = binHeaderOffset + 8;
    for (const chunk of packedChunks) {
      out.set(chunk, writePos);
      writePos += chunk.byteLength;
    }
  }

  return out;
}

function getImageSlice(json, bin, imageIndex) {
  const img = json.images[imageIndex];
  const bv = json.bufferViews[img.bufferView];
  const start = bv.byteOffset ?? 0;
  return bin.subarray(start, start + bv.byteLength);
}

async function compressPng(inputBytes, maxDimension, preserveMaskAlpha = true) {
  const meta = await sharp(inputBytes).metadata();
  const pipeline = sharp(inputBytes).resize(maxDimension, maxDimension, {
    fit: 'inside',
    withoutEnlargement: true,
  });

  const paletteOut = await pipeline
    .clone()
    .png({ compressionLevel: 9, palette: true, effort: 10 })
    .toBuffer();

  if (preserveMaskAlpha && meta.hasAlpha) {
    // Verify palette quantization did not strip alpha when the source actually used transparency
    const origRaw = await sharp(inputBytes).ensureAlpha().raw().toBuffer();
    let hadTransparency = false;
    for (let p = 3; p < origRaw.length; p += 4) {
      if (origRaw[p] < 255) {
        hadTransparency = true;
        break;
      }
    }
    if (hadTransparency) {
      const outMeta = await sharp(paletteOut).metadata();
      if (!outMeta.hasAlpha) {
        const rgbaOut = await pipeline.clone().png({ compressionLevel: 9 }).toBuffer();
        return new Uint8Array(rgbaOut);
      }
    }
  }

  return new Uint8Array(paletteOut);
}

/**
 * Optimizes the cat GLB: keeps skeleton and Walking animation intact, strips redundant
 * PBR normal/metallicRoughness material references and replaces them with 1x1 PNGs,
 * and scales base-color textures down to <= 512px palette PNG.
 */
export async function optimizeCatGlb(buffer) {
  const { json, bin } = parseGlb(buffer);
  const nextJson = structuredClone(json);
  const replacedImages = new Map();

  const baseColorImages = new Set();
  const redundantImages = new Set();

  for (const mat of nextJson.materials ?? []) {
    const baseTexIdx = mat.pbrMetallicRoughness?.baseColorTexture?.index;
    if (baseTexIdx !== undefined && nextJson.textures?.[baseTexIdx]?.source !== undefined) {
      baseColorImages.add(nextJson.textures[baseTexIdx].source);
    }

    const mrTexIdx = mat.pbrMetallicRoughness?.metallicRoughnessTexture?.index;
    if (mrTexIdx !== undefined && nextJson.textures?.[mrTexIdx]?.source !== undefined) {
      redundantImages.add(nextJson.textures[mrTexIdx].source);
    }
    if (mat.pbrMetallicRoughness?.metallicRoughnessTexture) {
      delete mat.pbrMetallicRoughness.metallicRoughnessTexture;
    }

    const normTexIdx = mat.normalTexture?.index;
    if (normTexIdx !== undefined && nextJson.textures?.[normTexIdx]?.source !== undefined) {
      redundantImages.add(nextJson.textures[normTexIdx].source);
    }
    if (mat.normalTexture) {
      delete mat.normalTexture;
    }
  }

  const placeholderPng = new Uint8Array(
    await sharp({
      create: { width: 1, height: 1, channels: 3, background: { r: 128, g: 128, b: 255 } },
    })
      .png({ compressionLevel: 9 })
      .toBuffer()
  );

  for (let i = 0; i < (nextJson.images?.length ?? 0); i++) {
    const img = nextJson.images[i];
    if (img.bufferView === undefined) continue;

    const nameLower = (img.name ?? '').toLowerCase();
    const isRedundant =
      !baseColorImages.has(i) &&
      (redundantImages.has(i) ||
        nameLower.includes('normal') ||
        nameLower.includes('metallic') ||
        nameLower.includes('roughness'));

    if (isRedundant) {
      replacedImages.set(i, { data: placeholderPng, mimeType: 'image/png' });
      continue;
    }

    const slice = getImageSlice(nextJson, bin, i);
    const compressed = await compressPng(slice, CAT_MAX_TEX_DIM, true);
    replacedImages.set(i, { data: compressed, mimeType: 'image/png' });
  }

  return rebuildGlb(nextJson, bin, replacedImages);
}

/**
 * Optimizes a VRM 0.x file by downscaling PNG textures larger than 1024px to max 1024px
 * while preserving RGBA alpha masks, mimeType='image/png', geometry, skins, morphTargets,
 * and extensions.VRM intact.
 */
export async function optimizeVrmGlb(buffer) {
  const { json, bin } = parseGlb(buffer);
  const replacedImages = new Map();

  for (let i = 0; i < (json.images?.length ?? 0); i++) {
    const img = json.images[i];
    if (img.bufferView === undefined || img.mimeType !== 'image/png') {
      continue;
    }

    const slice = getImageSlice(json, bin, i);
    const meta = await sharp(slice).metadata();
    if ((meta.width ?? 0) > VRM_MAX_TEX_DIM || (meta.height ?? 0) > VRM_MAX_TEX_DIM) {
      const compressed = await compressPng(slice, VRM_MAX_TEX_DIM, true);
      replacedImages.set(i, { data: compressed, mimeType: 'image/png' });
    }
  }

  return rebuildGlb(json, bin, replacedImages);
}

function formatMiB(bytes) {
  return `${(bytes / (1024 * 1024)).toFixed(2)} MiB`;
}

async function main() {
  const __dirname = path.dirname(fileURLToPath(import.meta.url));
  const rootDir = path.resolve(__dirname, '..');
  const outDir = path.join(rootDir, 'public', 'models');
  fs.mkdirSync(outDir, { recursive: true });

  const jobs = [
    {
      label: 'cat',
      input: path.join(rootDir, 'assets', 'models', 'cat-glb', 'xiaohei-cat-walk-rigged-meshy.glb'),
      output: path.join(outDir, 'xiaohei-cat.glb'),
      optimize: optimizeCatGlb,
    },
    {
      label: 'vrm-black',
      input: path.join(rootDir, 'assets', 'models', 'humanoid-vrm', '黑发小黑.vrm'),
      output: path.join(outDir, 'xiaohei-black.vrm'),
      optimize: optimizeVrmGlb,
    },
    {
      label: 'vrm-white',
      input: path.join(rootDir, 'assets', 'models', 'humanoid-vrm', '白发小黑.vrm'),
      output: path.join(outDir, 'xiaohei-white.vrm'),
      optimize: optimizeVrmGlb,
    },
  ];

  for (const job of jobs) {
    const inputBytes = fs.readFileSync(job.input);
    const outputBytes = await job.optimize(inputBytes);
    fs.writeFileSync(job.output, outputBytes);
    const ratio = (((inputBytes.byteLength - outputBytes.byteLength) / inputBytes.byteLength) * 100).toFixed(1);
    console.log(
      `[${job.label}] ${path.relative(rootDir, job.output)}: ${inputBytes.byteLength} B (${formatMiB(inputBytes.byteLength)}) -> ${outputBytes.byteLength} B (${formatMiB(outputBytes.byteLength)}) [-${ratio}%]`
    );
  }
}

const isMain =
  Boolean(process.argv[1]) &&
  import.meta.url.toLowerCase() === pathToFileURL(path.resolve(process.argv[1])).href.toLowerCase();

if (isMain) {
  main().catch((err) => {
    console.error(err);
    process.exitCode = 1;
  });
}
