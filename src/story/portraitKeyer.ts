import { createHash } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { inflateSync, deflateSync } from 'node:zlib';
import { PNG_MAGIC } from '../adapters/image/imageUtils.js';

function crc32(buf: Buffer): number {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c ^= buf[i]!;
    for (let k = 0; k < 8; k++) {
      c = (c >>> 1) ^ (c & 1 ? 0xedb88320 : 0);
    }
  }
  return (c ^ 0xffffffff) >>> 0;
}

function makeChunk(type: string, data: Buffer): Buffer {
  const typeBuf = Buffer.from(type, 'ascii');
  const lenBuf = Buffer.alloc(4);
  lenBuf.writeUInt32BE(data.length, 0);
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([lenBuf, typeBuf, data, crcBuf]);
}

export function decodePngRgba(pngBuf: Buffer): { width: number; height: number; rgba: Uint8Array } {
  if (!pngBuf.subarray(0, 8).equals(PNG_MAGIC)) {
    throw new Error('Not a valid PNG buffer');
  }
  let offset = 8;
  let width = 0;
  let height = 0;
  let bitDepth = 8;
  let colorType = 6;
  const idatChunks: Buffer[] = [];

  while (offset + 8 <= pngBuf.length) {
    const len = pngBuf.readUInt32BE(offset);
    const type = pngBuf.subarray(offset + 4, offset + 8).toString('ascii');
    const data = pngBuf.subarray(offset + 8, offset + 8 + len);
    if (type === 'IHDR') {
      width = data.readUInt32BE(0);
      height = data.readUInt32BE(4);
      bitDepth = data[8]!;
      colorType = data[9]!;
    } else if (type === 'IDAT') {
      idatChunks.push(data);
    } else if (type === 'IEND') {
      break;
    }
    offset += 12 + len;
  }

  if (bitDepth !== 8 || (colorType !== 6 && colorType !== 2)) {
    throw new Error(`Unsupported PNG format (bitDepth=${bitDepth}, colorType=${colorType})`);
  }

  const bpp = colorType === 6 ? 4 : 3;
  const raw = inflateSync(Buffer.concat(idatChunks));
  const stride = width * bpp;
  const reconstructed = new Uint8Array(height * stride);

  const paeth = (a: number, b: number, c: number): number => {
    const p = a + b - c;
    const pa = Math.abs(p - a);
    const pb = Math.abs(p - b);
    const pc = Math.abs(p - c);
    return pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
  };

  for (let y = 0; y < height; y++) {
    const rowStart = y * (stride + 1);
    const filterType = raw[rowStart]!;
    const outRow = y * stride;
    for (let x = 0; x < stride; x++) {
      const val = raw[rowStart + 1 + x]!;
      const a = x >= bpp ? reconstructed[outRow + x - bpp]! : 0;
      const b = y > 0 ? reconstructed[outRow - stride + x]! : 0;
      const c = y > 0 && x >= bpp ? reconstructed[outRow - stride + x - bpp]! : 0;
      let recon = val;
      if (filterType === 1) recon = (val + a) & 0xff;
      else if (filterType === 2) recon = (val + b) & 0xff;
      else if (filterType === 3) recon = (val + ((a + b) >> 1)) & 0xff;
      else if (filterType === 4) recon = (val + paeth(a, b, c)) & 0xff;
      reconstructed[outRow + x] = recon;
    }
  }

  if (colorType === 6) {
    return { width, height, rgba: reconstructed };
  }
  const rgba = new Uint8Array(width * height * 4);
  for (let i = 0, j = 0; i < reconstructed.length; i += 3, j += 4) {
    rgba[j] = reconstructed[i]!;
    rgba[j + 1] = reconstructed[i + 1]!;
    rgba[j + 2] = reconstructed[i + 2]!;
    rgba[j + 3] = 255;
  }
  return { width, height, rgba };
}

export function encodeRgbaToPng(width: number, height: number, rgba: Uint8Array): Buffer {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  const stride = width * 4;
  const raw = Buffer.alloc(height * (stride + 1));
  for (let y = 0; y < height; y++) {
    raw[y * (stride + 1)] = 0; // filter None
    raw.set(rgba.subarray(y * stride, (y + 1) * stride), y * (stride + 1) + 1);
  }
  const compressed = deflateSync(raw, { level: 6 });
  return Buffer.concat([
    PNG_MAGIC,
    makeChunk('IHDR', ihdr),
    makeChunk('IDAT', compressed),
    makeChunk('IEND', Buffer.alloc(0)),
  ]);
}

/**
 * Flood-fills neutral studio backdrop pixels starting from image borders (preserving inked character outlines
 * and interior clothing/skin) and applies soft 2px border feathering for clean 2.5D portrait compositing.
 */
export async function keyOutStudioPortraitBackdrop(
  inputPngPath: string,
  outputPngPath: string
): Promise<{ width: number; height: number; sha256: string }> {
  const pngBuf = await readFile(inputPngPath);
  const { width, height, rgba } = decodePngRgba(pngBuf);

  const isBg = new Uint8Array(width * height);
  const visited = new Uint8Array(width * height);

  // Sample average border backdrop color cleanly from upper corners
  const cornerIdx = (x: number, y: number) => (y * width + x) * 4;
  const c0 = cornerIdx(Math.floor(width * 0.48), 8);
  const refR = rgba[c0]!;
  const refG = rgba[c0 + 1]!;
  const refB = rgba[c0 + 2]!;

  const isBackdropPixel = (idx: number): boolean => {
    const p = idx * 4;
    const r = rgba[p]!;
    const g = rgba[p + 1]!;
    const b = rgba[p + 2]!;
    const maxC = Math.max(r, g, b);
    const minC = Math.min(r, g, b);
    const sat = maxC - minC;
    const lum = (r + g + b) / 3;
    const distRef = Math.abs(r - refR) + Math.abs(g - refG) + Math.abs(b - refB);
    // Studio neutral backdrop OR rain lines painted in pale neutral grey; allow slight lantern tint on corners
    return (sat <= 26 && lum >= 135) || (distRef <= 58 && sat <= 35 && lum >= 120);
  };

  // BFS from top, left, right edges (stopping at inked character outline)
  const queue = new Int32Array(width * height);
  let head = 0;
  let tail = 0;
  const trySeed = (x: number, y: number) => {
    const idx = y * width + x;
    if (visited[idx]) return;
    visited[idx] = 1;
    if (isBackdropPixel(idx)) {
      isBg[idx] = 1;
      queue[tail++] = idx;
    }
  };

  for (let x = 0; x < width; x++) {
    trySeed(x, 0);
    trySeed(x, 1);
  }
  for (let y = 0; y < Math.floor(height * 0.85); y++) {
    trySeed(0, y);
    trySeed(width - 1, y);
  }

  while (head < tail) {
    const cur = queue[head++]!;
    const cx = cur % width;
    const cy = (cur - cx) / width;
    const neighbors = [
      cx > 0 ? cur - 1 : -1,
      cx + 1 < width ? cur + 1 : -1,
      cy > 0 ? cur - width : -1,
      cy + 1 < height ? cur + width : -1,
    ];
    for (const n of neighbors) {
      if (n < 0 || visited[n]) continue;
      visited[n] = 1;
      if (isBackdropPixel(n)) {
        isBg[n] = 1;
        queue[tail++] = n;
      }
    }
  }

  // Retain only foreground pixels connected to the main centered character torso so stray corner artifacts disappear
  const fgVisited = new Uint8Array(width * height);
  const fgQueue = new Int32Array(width * height);
  let fgHead = 0;
  let fgTail = 0;
  const seedXMin = Math.floor(width * 0.35);
  const seedXMax = Math.floor(width * 0.65);
  const seedYMin = Math.floor(height * 0.45);
  const seedYMax = Math.floor(height * 0.85);
  for (let sy = seedYMin; sy <= seedYMax; sy += 8) {
    for (let sx = seedXMin; sx <= seedXMax; sx += 8) {
      const sIdx = sy * width + sx;
      if (!isBg[sIdx] && !fgVisited[sIdx]) {
        fgVisited[sIdx] = 1;
        fgQueue[fgTail++] = sIdx;
      }
    }
  }
  while (fgHead < fgTail) {
    const cur = fgQueue[fgHead++]!;
    const cx = cur % width;
    const cy = (cur - cx) / width;
    const neighbors = [
      cx > 0 ? cur - 1 : -1,
      cx + 1 < width ? cur + 1 : -1,
      cy > 0 ? cur - width : -1,
      cy + 1 < height ? cur + width : -1,
    ];
    for (const n of neighbors) {
      if (n < 0 || fgVisited[n] || isBg[n]) continue;
      fgVisited[n] = 1;
      fgQueue[fgTail++] = n;
    }
  }
  if (fgTail > width * height * 0.05) {
    for (let idx = 0; idx < width * height; idx++) {
      if (!isBg[idx] && !fgVisited[idx]) {
        isBg[idx] = 1;
      }
    }
  }

  // Apply clean alpha: 0 for background, feathered transition for 2px edge & subtle bottom fade
  for (let y = 0; y < height; y++) {
    const bottomFade = y > height * 0.88 ? Math.max(0, 1 - (y - height * 0.88) / (height * 0.12)) : 1;
    for (let x = 0; x < width; x++) {
      const idx = y * width + x;
      const p = idx * 4;
      if (isBg[idx]) {
        rgba[p + 3] = 0;
        continue;
      }
      // Check immediate 4-neighbors to feather jagged 1px edge halos cleanly
      let bgNeighbors = 0;
      if (x > 0 && isBg[idx - 1]) bgNeighbors++;
      if (x + 1 < width && isBg[idx + 1]) bgNeighbors++;
      if (y > 0 && isBg[idx - width]) bgNeighbors++;
      if (y + 1 < height && isBg[idx + width]) bgNeighbors++;
      const edgeFactor = bgNeighbors >= 2 ? 0.35 : bgNeighbors === 1 ? 0.72 : 1.0;
      rgba[p + 3] = Math.round(rgba[p + 3]! * edgeFactor * bottomFade);
    }
  }

  const outBuf = encodeRgbaToPng(width, height, rgba);
  await writeFile(outputPngPath, outBuf);
  return {
    width,
    height,
    sha256: createHash('sha256').update(outBuf).digest('hex'),
  };
}
