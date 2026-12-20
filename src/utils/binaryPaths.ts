import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);

/**
 * Resolves FFmpeg and FFprobe binary paths from env overrides or static packages.
 */
export function resolveMediaBinaries(env: { FFMPEG_PATH?: string; FFPROBE_PATH?: string }): {
  ffmpegPath: string;
  ffprobePath: string;
} {
  let ffmpegPath = env.FFMPEG_PATH?.trim() || '';
  if (!ffmpegPath) {
    const staticFfmpeg = require('ffmpeg-static') as string | null;
    ffmpegPath = staticFfmpeg ?? 'ffmpeg';
  }

  let ffprobePath = env.FFPROBE_PATH?.trim() || '';
  if (!ffprobePath) {
    const staticFfprobe = require('ffprobe-static') as { path?: string } | undefined;
    ffprobePath = staticFfprobe?.path ?? 'ffprobe';
  }

  if (ffmpegPath !== 'ffmpeg' && !existsSync(ffmpegPath)) {
    throw new Error(`FFmpeg binary not found at: ${ffmpegPath}`);
  }
  if (ffprobePath !== 'ffprobe' && !existsSync(ffprobePath)) {
    throw new Error(`FFprobe binary not found at: ${ffprobePath}`);
  }

  return { ffmpegPath, ffprobePath };
}
