import { existsSync } from 'node:fs';
import { mkdir, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { AssetRecord, Scene, SceneAssetBinding, SubtitleCue } from '../types/pipeline.js';
import { runBinary } from '../utils/processRunner.js';
import {
  buildVerticalVideoFilter,
  DEFAULT_SHORTS_SAFE_ZONE,
  ShortsSafeZoneConfig,
} from './safeZones.js';
import { formatAssDocument, SceneCalloutCue } from './subtitles.js';

export const INTRO_CARD_MS = 2000;
export const OUTRO_CARD_MS = 2000;

export interface RenderResult {
  masterPath: string;
  previewPath: string;
  assPath: string;
  masterSizeBytes: number;
  previewSizeBytes: number;
  expectedTotalDurationMs: number;
}

/**
 * Detects a leading black intro on a stock video so FFmpeg can seek past it cleanly.
 */
async function detectLeadingBlackSec(
  ffmpegPath: string,
  videoPath: string,
  assetDurationMs: number | undefined,
  neededDurationSec: number
): Promise<number> {
  const maxSafeSeek = assetDurationMs
    ? Math.max(0, assetDurationMs / 1000 - neededDurationSec - 0.5)
    : 2.0;
  if (maxSafeSeek < 0.3) return 0;

  const res = await runBinary(ffmpegPath, [
    '-t',
    Math.min(5, maxSafeSeek + 0.5).toFixed(2),
    '-i',
    videoPath,
    '-vf',
    'blackdetect=d=0.2:pix_th=0.10',
    '-an',
    '-f',
    'null',
    '-',
  ]);
  const m = /black_start:0(?:\.0+)?\s+black_end:(\d+(?:\.\d+)?)/.exec(res.stderr);
  if (!m) return 0;
  const blackEnd = Number(m[1]) + 0.15;
  return blackEnd <= maxSafeSeek ? Number(blackEnd.toFixed(2)) : 0;
}

/**
 * Escapes filesystem paths for FFmpeg libass filter arguments (especially Windows drive colons).
 */
function escapeFfmpegFilterPath(filePath: string): string {
  return filePath.replace(/\\/g, '/').replace(/:/g, '\\:').replace(/'/g, "\\'");
}

/**
 * Normalizes every scene into uniform 1080p 30fps MP4 clips with intro/outro cards,
 * narration audio, optional ducked BGM, and burned ASS subtitles.
 */
export async function renderVideoWithFfmpeg(params: {
  ffmpegPath: string;
  videoTitle: string;
  outroText: string;
  scenes: Scene[];
  assets: AssetRecord[];
  bindings: SceneAssetBinding[];
  subtitleCues: SubtitleCue[];
  totalNarrationDurationMs: number;
  masterPath: string;
  previewPath: string;
  assPath: string;
  scratchDir: string;
  bgmPath?: string;
  aspectRatio?: '9:16' | '16:9';
  fps?: number;
  safeZone?: ShortsSafeZoneConfig;
}): Promise<RenderResult> {
  const {
    ffmpegPath,
    videoTitle,
    outroText,
    scenes,
    assets,
    bindings,
    subtitleCues,
    totalNarrationDurationMs,
    masterPath,
    previewPath,
    assPath,
    scratchDir,
    bgmPath,
    aspectRatio = '16:9',
    fps = 30,
    safeZone = DEFAULT_SHORTS_SAFE_ZONE,
  } = params;

  const isVertical = aspectRatio === '9:16';
  const effectiveIntroMs = isVertical ? 0 : INTRO_CARD_MS;
  const effectiveOutroMs = isVertical ? 0 : OUTRO_CARD_MS;

  const segmentsDir = path.join(scratchDir, 'segments');
  await mkdir(segmentsDir, { recursive: true });
  await mkdir(path.dirname(masterPath), { recursive: true });
  await mkdir(path.dirname(previewPath), { recursive: true });
  await mkdir(path.dirname(assPath), { recursive: true });

  const assetMap = new Map(assets.map((a) => [a.id, a]));
  const outroStartMs = effectiveIntroMs + totalNarrationDurationMs;
  const expectedTotalDurationMs = outroStartMs + effectiveOutroMs;
  const sortedScenes = [...scenes].sort((a, b) => a.sceneIndex - b.sceneIndex);

  // Build top-banner callout overlays on stock/photo scenes cleanly (skip on Bang Motion clips that render native titles)
  const sceneCallouts: SceneCalloutCue[] = [];
  let calloutCursorMs = effectiveIntroMs;
  for (const scene of sortedScenes) {
    const voiceBinding = bindings.find((b) => b.sceneIndex === scene.sceneIndex && b.role === 'voiceover');
    const visBinding = bindings.find((b) => b.sceneIndex === scene.sceneIndex && b.role === 'primary_visual');
    const visAsset = visBinding ? assetMap.get(visBinding.assetId) : undefined;
    const sceneDurMs = voiceBinding?.clipDurationMs ?? scene.estimatedDurationMs;
    const text = scene.onScreenText?.trim();
    if (
      text &&
      sceneDurMs >= 1800 &&
      !/^part\s+\d+$/i.test(text) &&
      visAsset?.assetType !== 'motion_graphic'
    ) {
      sceneCallouts.push({
        startMs: calloutCursorMs + 200,
        endMs: Math.min(calloutCursorMs + sceneDurMs - 150, calloutCursorMs + 3200),
        text,
      });
    }
    calloutCursorMs += sceneDurMs;
  }

  await writeFile(
    assPath,
    formatAssDocument(subtitleCues, {
      ...(isVertical
        ? {}
        : {
            introTitle: videoTitle,
            introDurationMs: effectiveIntroMs,
            outroText,
            outroStartMs,
            outroDurationMs: effectiveOutroMs,
          }),
      sceneCallouts,
      aspectRatio,
      safeZone,
    }),
    'utf8'
  );

  try {
    const segmentPaths: string[] = [];
    const audioPaths: string[] = [];

    // 1. Legacy 16:9 Intro slate card only (Shorts start immediately at 00:00 with visual + hook audio)
    if (!isVertical && effectiveIntroMs > 0) {
      const introSegPath = path.join(segmentsDir, 'seg_000_intro.mp4');
      const firstSceneVisualBinding = sortedScenes[0]
        ? bindings.find((b) => b.sceneIndex === sortedScenes[0]!.sceneIndex && b.role === 'primary_visual')
        : undefined;
      const firstVisualAsset = firstSceneVisualBinding ? assetMap.get(firstSceneVisualBinding.assetId) : undefined;
      const introArgs: string[] = ['-y'];
      if (firstVisualAsset && existsSync(firstVisualAsset.localPath)) {
        if (firstVisualAsset.assetType === 'stock_video' || firstVisualAsset.assetType === 'motion_graphic') {
          introArgs.push('-stream_loop', '-1', '-i', firstVisualAsset.localPath);
        } else {
          introArgs.push('-loop', '1', '-i', firstVisualAsset.localPath);
        }
        introArgs.push(
          '-t',
          (effectiveIntroMs / 1000).toFixed(3),
          '-vf',
          `scale=1920:1080:force_original_aspect_ratio=increase,crop=1920:1080,fps=${fps},gblur=sigma=18,eq=brightness=0.06:saturation=0.80,drawbox=c=0x1E3A5F@0.55:t=fill,fade=t=in:st=0:d=0.20,fade=t=out:st=1.80:d=0.20,setsar=1,format=yuv420p`
        );
      } else {
        introArgs.push(
          '-f',
          'lavfi',
          '-i',
          `color=c=0x1E3A5F:s=1920x1080:r=${fps}:d=${(effectiveIntroMs / 1000).toFixed(3)}`,
          '-vf',
          'fade=t=in:st=0:d=0.25,fade=t=out:st=1.75:d=0.25,format=yuv420p'
        );
      }
      introArgs.push('-an', '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '20', introSegPath);
      const introRes = await runBinary(ffmpegPath, introArgs);
      if (introRes.exitCode !== 0) {
        throw new Error(`FFmpeg intro card failed: ${introRes.stderr.slice(-400)}`);
      }
      segmentPaths.push(introSegPath);

      const introAudioPad = path.join(segmentsDir, 'aud_000_intro.wav');
      const introAudRes = await runBinary(ffmpegPath, [
        '-y',
        '-f',
        'lavfi',
        '-i',
        `anullsrc=r=48000:cl=stereo:d=${(effectiveIntroMs / 1000).toFixed(3)}`,
        '-c:a',
        'pcm_s16le',
        introAudioPad,
      ]);
      if (introAudRes.exitCode !== 0) {
        throw new Error(`FFmpeg intro silence pad failed: ${introAudRes.stderr.slice(-300)}`);
      }
      audioPaths.push(introAudioPad);
    }

    // 2. Scene segments in strict sceneIndex order
    for (const scene of sortedScenes) {
      const visualBinding = bindings.find(
        (b) => b.sceneIndex === scene.sceneIndex && b.role === 'primary_visual'
      );
      const voiceBinding = bindings.find(
        (b) => b.sceneIndex === scene.sceneIndex && b.role === 'voiceover'
      );
      if (!visualBinding || !voiceBinding) {
        throw new Error(`Missing visual or voiceover binding for scene ${scene.sceneIndex}`);
      }

      const visualAsset = assetMap.get(visualBinding.assetId);
      const voiceAsset = assetMap.get(voiceBinding.assetId);
      if (!visualAsset || !voiceAsset) {
        throw new Error(`Missing asset record for scene ${scene.sceneIndex}`);
      }

      const durationSec = Math.max(0.5, voiceBinding.clipDurationMs / 1000);
      const segOut = path.join(segmentsDir, `seg_${String(scene.sceneIndex + 1).padStart(3, '0')}.mp4`);
      const frameCount = Math.max(15, Math.round(durationSec * fps));
      const fadeInPrefix = isVertical && scene.sceneIndex === 0 ? '' : 'fade=t=in:st=0:d=0.15,';
      const fadeFilter =
        scene.transitionType === 'crossfade' && durationSec >= 1.5
          ? `,${fadeInPrefix}fade=t=out:st=${(durationSec - 0.15).toFixed(3)}:d=0.15`
          : '';
      const preserveUiCenter = /diagram|screen|dashboard|code|chart|ui|interface|terminal|table/i.test(
        `${scene.visualDescription} ${scene.onScreenText}`
      );
      const outW = isVertical ? safeZone.canvasWidth : 1920;
      const outH = isVertical ? safeZone.canvasHeight : 1080;

      const args: string[] = ['-y'];
      if (visualAsset.assetType === 'stock_video' || visualAsset.assetType === 'motion_graphic') {
        const skipSec =
          visualAsset.assetType === 'stock_video'
            ? await detectLeadingBlackSec(
                ffmpegPath,
                visualAsset.localPath,
                visualAsset.durationMs,
                durationSec
              )
            : 0;
        if (skipSec > 0) {
          args.push('-ss', skipSec.toFixed(2));
        }
        args.push('-stream_loop', '-1', '-i', visualAsset.localPath);
        const videoFilter = isVertical
          ? buildVerticalVideoFilter({
              sourceWidth: visualAsset.width,
              sourceHeight: visualAsset.height,
              preserveLandscapeCenter: preserveUiCenter,
              fadeFilter,
              fps,
            })
          : `scale=1920:1080:force_original_aspect_ratio=increase,crop=1920:1080,fps=${fps},setsar=1${fadeFilter},format=yuv420p`;
        const filterFlag = videoFilter.includes('[bg_src]') ? '-filter_complex' : '-vf';
        args.push('-t', durationSec.toFixed(3), filterFlag, videoFilter);
      } else {
        const zoomExpr =
          scene.animationType === 'ken_burns_out'
            ? `if(eq(on,1),1.10,max(1.0,zoom-0.0004))`
            : `min(1.10,zoom+0.0004)`;
        args.push('-loop', '1', '-i', visualAsset.localPath);
        if (isVertical && preserveUiCenter && (visualAsset.width ?? 0) > (visualAsset.height ?? 0)) {
          args.push(
            '-t',
            durationSec.toFixed(3),
            '-filter_complex',
            buildVerticalVideoFilter({
              sourceWidth: visualAsset.width,
              sourceHeight: visualAsset.height,
              preserveLandscapeCenter: true,
              fadeFilter,
              fps,
            })
          );
        } else {
          args.push(
            '-t',
            durationSec.toFixed(3),
            '-vf',
            `scale=${outW}:${outH}:force_original_aspect_ratio=increase,crop=${outW}:${outH},zoompan=z='${zoomExpr}':d=${frameCount}:x='iw/2-(iw/zoom/2)':y='ih/2-(ih/zoom/2)':s=${outW}x${outH}:fps=${fps},setsar=1${fadeFilter},format=yuv420p`
          );
        }
      }

      args.push('-an', '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '20', segOut);

      const segRes = await runBinary(ffmpegPath, args, 180_000);
      if (segRes.exitCode !== 0) {
        throw new Error(`FFmpeg segment ${scene.sceneIndex} failed: ${segRes.stderr.slice(-500)}`);
      }

      segmentPaths.push(segOut);
      audioPaths.push(voiceAsset.localPath);
    }

    // 3. Legacy 16:9 Outro slate card only (Shorts end naturally on the final scene)
    if (!isVertical && effectiveOutroMs > 0) {
      const outroSegPath = path.join(segmentsDir, 'seg_999_outro.mp4');
      const outroRes = await runBinary(ffmpegPath, [
        '-y',
        '-f',
        'lavfi',
        '-i',
        `color=c=0x1E3A5F:s=1920x1080:r=${fps}:d=${(effectiveOutroMs / 1000).toFixed(3)}`,
        '-vf',
        'fade=t=in:st=0:d=0.25,fade=t=out:st=1.75:d=0.25,format=yuv420p',
        '-an',
        '-c:v',
        'libx264',
        '-preset',
        'veryfast',
        '-crf',
        '20',
        outroSegPath,
      ]);
      if (outroRes.exitCode !== 0) {
        throw new Error(`FFmpeg outro card failed: ${outroRes.stderr.slice(-400)}`);
      }
      segmentPaths.push(outroSegPath);

      const outroAudioPad = path.join(segmentsDir, 'aud_999_outro.wav');
      const outroAudRes = await runBinary(ffmpegPath, [
        '-y',
        '-f',
        'lavfi',
        '-i',
        `anullsrc=r=48000:cl=stereo:d=${(effectiveOutroMs / 1000).toFixed(3)}`,
        '-c:a',
        'pcm_s16le',
        outroAudioPad,
      ]);
      if (outroAudRes.exitCode !== 0) {
        throw new Error(`FFmpeg outro silence pad failed: ${outroAudRes.stderr.slice(-300)}`);
      }
      audioPaths.push(outroAudioPad);
    }

    // 4. Concatenate video & resample/concatenate all audio tracks safely via concat filter
    const videoConcatPath = path.join(scratchDir, 'concat_video.txt');
    await writeFile(
      videoConcatPath,
      segmentPaths.map((p) => `file '${p.replace(/\\/g, '/').replace(/'/g, "'\\''")}'`).join('\n'),
      'utf8'
    );

    const combinedVoicePath = path.join(scratchDir, 'voice_full.wav');
    const audioFilterInputs = audioPaths.flatMap((p) => ['-i', p]);
    const audioNormChains = audioPaths
      .map((_, idx) => `[${idx}:a]aresample=48000,aformat=sample_fmts=fltp:channel_layouts=stereo[a${idx}]`)
      .join(';');
    const audioConcatInputs = audioPaths.map((_, idx) => `[a${idx}]`).join('');
    const voiceMergeRes = await runBinary(
      ffmpegPath,
      [
        '-y',
        ...audioFilterInputs,
        '-filter_complex',
        `${audioNormChains};${audioConcatInputs}concat=n=${audioPaths.length}:v=0:a=1[aout]`,
        '-map',
        '[aout]',
        '-ac',
        '2',
        '-ar',
        '48000',
        '-c:a',
        'pcm_s16le',
        combinedVoicePath,
      ],
      120_000
    );
    if (voiceMergeRes.exitCode !== 0) {
      throw new Error(`FFmpeg voice merge failed: ${voiceMergeRes.stderr.slice(-400)}`);
    }

    // 5. Render final 1080p master (with sidechain BGM ducking if BGM present)
    const escapedAss = escapeFfmpegFilterPath(assPath);
    const hasBgm = Boolean(bgmPath && existsSync(bgmPath));

    const masterArgs: string[] = [
      '-y',
      '-f',
      'concat',
      '-safe',
      '0',
      '-i',
      videoConcatPath,
      '-i',
      combinedVoicePath,
    ];

    if (hasBgm && bgmPath) {
      masterArgs.push('-stream_loop', '-1', '-i', bgmPath);
      masterArgs.push(
        '-filter_complex',
        `[0:v]ass='${escapedAss}'[v];` +
          `[1:a]loudnorm=I=-14:TP=-1.5:LRA=11,aresample=48000,asplit=2[voice_main][voice_sc];` +
          `[2:a]volume=0.22[bgm_raw];` +
          `[bgm_raw][voice_sc]sidechaincompress=threshold=0.02:ratio=6:attack=50:release=350[bgm_ducked];` +
          `[voice_main][bgm_ducked]amix=inputs=2:duration=first:dropout_transition=2[a]`,
        '-map',
        '[v]',
        '-map',
        '[a]'
      );
    } else {
      masterArgs.push(
        '-filter_complex',
        `[0:v]ass='${escapedAss}'[v];[1:a]loudnorm=I=-14:TP=-1.5:LRA=11[a]`,
        '-map',
        '[v]',
        '-map',
        '[a]'
      );
    }

    masterArgs.push(
      '-c:v',
      'libx264',
      '-preset',
      'faster',
      '-crf',
      '20',
      '-pix_fmt',
      'yuv420p',
      '-c:a',
      'aac',
      '-ar',
      '48000',
      '-b:a',
      '192k',
      '-movflags',
      '+faststart',
      masterPath
    );

    const masterRes = await runBinary(ffmpegPath, masterArgs, 600_000);
    if (masterRes.exitCode !== 0) {
      throw new Error(`FFmpeg master render failed: ${masterRes.stderr.slice(-600)}`);
    }

    // 6. Transcode compressed preview (<45 MB) preserving 9:16 vs 16:9 aspect ratio
    const previewRes = await runBinary(
      ffmpegPath,
      [
        '-y',
        '-i',
        masterPath,
        '-vf',
        isVertical ? 'scale=540:960' : 'scale=1280:720',
        '-c:v',
        'libx264',
        '-preset',
        'veryfast',
        '-crf',
        '28',
        '-c:a',
        'aac',
        '-ar',
        '48000',
        '-b:a',
        '96k',
        '-movflags',
        '+faststart',
        previewPath,
      ],
      300_000
    );
    if (previewRes.exitCode !== 0) {
      throw new Error(`FFmpeg preview transcode failed: ${previewRes.stderr.slice(-400)}`);
    }

    const [masterStat, previewStat] = await Promise.all([stat(masterPath), stat(previewPath)]);

    return {
      masterPath,
      previewPath,
      assPath,
      masterSizeBytes: masterStat.size,
      previewSizeBytes: previewStat.size,
      expectedTotalDurationMs,
    };
  } finally {
    await rm(scratchDir, { recursive: true, force: true }).catch(() => undefined);
  }
}
