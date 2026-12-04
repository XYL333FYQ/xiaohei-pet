import fs from 'node:fs';
import path from 'node:path';
import sharp from 'sharp';

const ICONS_DIR = path.resolve(process.cwd(), 'src-tauri/icons');

/**
 * 构建极简圆润 macOS Squircle 风格小黑猫头图标 SVG。
 * compact = true 时适当放大瞳孔与耳部对比度，确保 16px/32px 系统托盘与任务栏清晰不糊。
 */
function buildXiaoheiSvg(compact = false) {
  const eyeRx = compact ? 32 : 27;
  const eyeRy = compact ? 40 : 35;
  const leftEyeX = compact ? 188 : 194;
  const rightEyeX = compact ? 324 : 318;
  const eyeY = compact ? 292 : 292;
  const glintR = compact ? 12 : 9.5;
  const miniGlintR = compact ? 0 : 4.5;

  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 512 512" width="1024" height="1024">
  <defs>
    <linearGradient id="badgeBg" x1="0" y1="0" x2="0.85" y2="1">
      <stop offset="0%" stop-color="#FFFFFF"/>
      <stop offset="100%" stop-color="#E7ECF2"/>
    </linearGradient>
    <radialGradient id="catFur" cx="0.46" cy="0.34" r="0.68">
      <stop offset="0%" stop-color="#32333D"/>
      <stop offset="55%" stop-color="#191A21"/>
      <stop offset="100%" stop-color="#0E0E13"/>
    </radialGradient>
    <linearGradient id="earInner" x1="0" y1="0" x2="0" y2="1">
      <stop offset="0%" stop-color="#FDA4AF"/>
      <stop offset="100%" stop-color="#FB7185"/>
    </linearGradient>
    <linearGradient id="eyeIris" x1="0" y1="0" x2="0" y2="1">
      <stop offset="0%" stop-color="#A7F3D0"/>
      <stop offset="48%" stop-color="#34D399"/>
      <stop offset="100%" stop-color="#059669"/>
    </linearGradient>
    <filter id="catShadow" x="-12%" y="-12%" width="124%" height="128%">
      <feDropShadow dx="0" dy="10" stdDeviation="12" flood-color="#0F172A" flood-opacity="0.16"/>
    </filter>
  </defs>

  <!-- macOS Squircle 温润浅底托，确保浅/深色 Windows 任务栏和系统托盘高对比度 -->
  <rect x="22" y="22" width="468" height="468" rx="112" fill="url(#badgeBg)" stroke="#CBD5E1" stroke-width="8"/>
  <rect x="30" y="30" width="452" height="452" rx="104" fill="none" stroke="#FFFFFF" stroke-opacity="0.8" stroke-width="4"/>

  <!-- 圆润极简小黑猫头（双耳 + 团子脸一体轮廓） -->
  <g filter="url(#catShadow)">
    <path d="
      M 108 250
      C 104 198 112 110 132 96
      C 150 84 196 128 214 152
      C 242 146 270 146 298 152
      C 316 128 362 84 380 96
      C 400 110 408 198 404 250
      C 424 276 426 328 402 362
      C 374 402 318 424 256 424
      C 194 424 138 402 110 362
      C 86 328 88 276 108 250 Z"
      fill="url(#catFur)"
    />
  </g>

  <!-- 柔和头顶轮廓微光 -->
  <path d="M 218 160 C 244 155 268 155 294 160" fill="none" stroke="#FFFFFF" stroke-opacity="0.14" stroke-width="7" stroke-linecap="round"/>

  <!-- 圆润双耳内衬 -->
  <path d="M 134 194 C 132 156 138 124 148 118 C 158 114 184 140 198 164 Z" fill="url(#earInner)" fill-opacity="0.92"/>
  <path d="M 378 194 C 380 156 374 124 364 118 C 354 114 328 140 314 164 Z" fill="url(#earInner)" fill-opacity="0.92"/>

  <!-- 翡翠薄荷渐变大眼睛 + 高光点 -->
  <ellipse cx="${leftEyeX}" cy="${eyeY}" rx="${eyeRx}" ry="${eyeRy}" fill="url(#eyeIris)"/>
  <ellipse cx="${rightEyeX}" cy="${eyeY}" rx="${eyeRx}" ry="${eyeRy}" fill="url(#eyeIris)"/>

  <!-- 内深瞳孔微核 -->
  <ellipse cx="${leftEyeX}" cy="${eyeY + 3}" rx="${eyeRx * 0.44}" ry="${eyeRy * 0.52}" fill="#064E3B"/>
  <ellipse cx="${rightEyeX}" cy="${eyeY + 3}" rx="${eyeRx * 0.44}" ry="${eyeRy * 0.52}" fill="#064E3B"/>

  <!-- 灵动纯白眼神高光 -->
  <circle cx="${leftEyeX - eyeRx * 0.3}" cy="${eyeY - eyeRy * 0.34}" r="${glintR}" fill="#FFFFFF"/>
  <circle cx="${rightEyeX - eyeRx * 0.3}" cy="${eyeY - eyeRy * 0.34}" r="${glintR}" fill="#FFFFFF"/>
  ${miniGlintR > 0 ? `<circle cx="${leftEyeX + eyeRx * 0.32}" cy="${eyeY + eyeRy * 0.34}" r="${miniGlintR}" fill="#FFFFFF" fill-opacity="0.88"/>
  <circle cx="${rightEyeX + eyeRx * 0.32}" cy="${eyeY + eyeRy * 0.34}" r="${miniGlintR}" fill="#FFFFFF" fill-opacity="0.88"/>` : ''}

  <!-- 极简柔和颊彩与 ω 小猫嘴 -->
  ${compact ? '' : `
  <ellipse cx="146" cy="336" rx="18" ry="10" fill="#FB7185" fill-opacity="0.3"/>
  <ellipse cx="366" cy="336" rx="18" ry="10" fill="#FB7185" fill-opacity="0.3"/>
  `}
  <ellipse cx="256" cy="328" rx="${compact ? 8 : 6.5}" ry="${compact ? 6 : 4.8}" fill="#FDA4AF"/>
  ${compact ? '' : `
  <path d="M 240 340 Q 248 350 256 341 Q 264 350 272 340" fill="none" stroke="#E2E8F0" stroke-width="5" stroke-linecap="round" stroke-linejoin="round"/>
  `}
</svg>`;
}

function buildIcoFromPngBuffers(entries) {
  const count = entries.length;
  const headerSize = 6;
  const dirEntrySize = 16;
  let offset = headerSize + count * dirEntrySize;

  const dirBuffers = [];
  for (const { size, buffer } of entries) {
    const entry = Buffer.alloc(dirEntrySize);
    entry.writeUInt8(size >= 256 ? 0 : size, 0); // width
    entry.writeUInt8(size >= 256 ? 0 : size, 1); // height
    entry.writeUInt8(0, 2); // color palette count
    entry.writeUInt8(0, 3); // reserved
    entry.writeUInt16LE(1, 4); // planes
    entry.writeUInt16LE(32, 6); // bpp
    entry.writeUInt32LE(buffer.length, 8); // bytes in res
    entry.writeUInt32LE(offset, 12); // image offset
    dirBuffers.push(entry);
    offset += buffer.length;
  }

  const header = Buffer.alloc(headerSize);
  header.writeUInt16LE(0, 0); // reserved
  header.writeUInt16LE(1, 2); // type 1 = ICO
  header.writeUInt16LE(count, 4);

  return Buffer.concat([header, ...dirBuffers, ...entries.map((e) => e.buffer)]);
}

async function renderSize(svgBuf, size) {
  return sharp(svgBuf, { density: 288 })
    .resize(size, size, { kernel: sharp.kernel.lanczos3 })
    .png({ compressionLevel: 9 })
    .toBuffer();
}

async function main() {
  fs.mkdirSync(ICONS_DIR, { recursive: true });
  const regularSvg = Buffer.from(buildXiaoheiSvg(false), 'utf8');
  const compactSvg = Buffer.from(buildXiaoheiSvg(true), 'utf8');

  const png32 = await renderSize(compactSvg, 32);
  const png128 = await renderSize(regularSvg, 128);
  const png256 = await renderSize(regularSvg, 256);
  const png512 = await renderSize(regularSvg, 512);

  fs.writeFileSync(path.join(ICONS_DIR, '32x32.png'), png32);
  fs.writeFileSync(path.join(ICONS_DIR, '128x128.png'), png128);
  fs.writeFileSync(path.join(ICONS_DIR, '128x128@2x.png'), png256);
  fs.writeFileSync(path.join(ICONS_DIR, 'icon.png'), png512);

  const icoEntries = [];
  for (const size of [16, 24, 32, 48, 64, 256]) {
    const src = size <= 32 ? compactSvg : regularSvg;
    icoEntries.push({ size, buffer: await renderSize(src, size) });
  }
  const icoBuffer = buildIcoFromPngBuffers(icoEntries);
  fs.writeFileSync(path.join(ICONS_DIR, 'icon.ico'), icoBuffer);

  console.log('Generated icons cleanly:', {
    '32x32.png': png32.length,
    '128x128.png': png128.length,
    '128x128@2x.png': png256.length,
    'icon.png': png512.length,
    'icon.ico': icoBuffer.length,
  });
}

await main();
