import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import ffmpegStatic from 'ffmpeg-static';
import { runBinary } from '../../utils/processRunner.js';

export const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

/**
 * Extracts actual width & height directly from PNG IHDR or JPEG SOF headers.
 */
export function parseImageBufferDimensions(
  buf: Buffer
): { width: number; height: number; isPng: boolean } | null {
  if (buf.length >= 24 && buf.subarray(0, 8).equals(PNG_MAGIC)) {
    return {
      width: buf.readUInt32BE(16),
      height: buf.readUInt32BE(20),
      isPng: true,
    };
  }
  if (buf.length >= 4 && buf[0] === 0xff && buf[1] === 0xd8) {
    let offset = 2;
    while (offset + 9 < buf.length) {
      if (buf[offset] !== 0xff) break;
      const marker = buf[offset + 1]!;
      const len = buf.readUInt16BE(offset + 2);
      if (marker === 0xc0 || marker === 0xc2) {
        return {
          height: buf.readUInt16BE(offset + 5),
          width: buf.readUInt16BE(offset + 7),
          isPng: false,
        };
      }
      if (len < 2) break;
      offset += 2 + len;
    }
  }
  return null;
}

/**
 * Normalizes a validated PNG or JPEG buffer into a lossless PNG buffer via FFmpeg if needed.
 */
export async function ensurePngBuffer(rawBuf: Buffer, ffmpegPath?: string): Promise<Buffer> {
  if (rawBuf.length >= 24 && rawBuf.subarray(0, 8).equals(PNG_MAGIC)) {
    return rawBuf;
  }
  const dims = parseImageBufferDimensions(rawBuf);
  if (!dims) {
    throw new Error('Invalid image buffer: unrecognized PNG/JPEG header.');
  }
  const bin = ffmpegPath || (typeof ffmpegStatic === 'string' ? ffmpegStatic : undefined);
  if (!bin) {
    return rawBuf;
  }
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'img-png-norm-'));
  try {
    const inPath = path.join(tmp, 'in.img');
    const outPath = path.join(tmp, 'out.png');
    await writeFile(inPath, rawBuf);
    const res = await runBinary(bin, ['-y', '-i', inPath, outPath], 30_000);
    if (res.exitCode !== 0) {
      throw new Error(`FFmpeg PNG normalization failed: ${res.stderr.slice(-200)}`);
    }
    return await readFile(outPath);
  } finally {
    await rm(tmp, { recursive: true, force: true }).catch(() => undefined);
  }
}
