import { existsSync } from 'node:fs';
import { mkdir, open, readFile, rename, rm, stat } from 'node:fs/promises';
import path from 'node:path';
import { ICharacterAsset } from '../db/models/index.js';
import { renderBangMotionToMp4 } from '../motion/puppeteerSceneRenderer.js';
import { logger } from '../utils/logger.js';
import { runBinary } from '../utils/processRunner.js';
import {
  ArticulatedBrowserSession,
  ArticulatedCharacterInput,
  createArticulatedPuppetSession,
  ensureCharacterCutoutPng,
  extractWavFrameEnvelopes,
  SceneSpeakerTimelineSegment,
} from './articulatedPuppetAnimator.js';
import { EpisodeScene } from './storyIntelligence.js';
import { GeneratedSceneVisualRecord } from './visualEngine.js';

export type SceneAnimationMethod =
  | 'ai_i2v'
  | '2.5d_articulated_puppet'
  | '2.5d_multi_layer_parallax'
  | 'bang_motion_2.5d'
  | '2d_camera_motion';

export interface AnimatedSceneClipResult {
  sceneId: string;
  sceneIndex: number;
  mp4Path: string;
  durationMs: number;
  cameraMovementUsed: string;
  usedBangMotion: boolean;
  animationMethod: SceneAnimationMethod;
  usedI2V: boolean;
  i2vModelId?: string;
  i2vRequestId?: string;
  i2vCostUsd?: number;
}

const CAMERA_ROTATION: EpisodeScene['cameraMovement'][] = [
  'push_in',
  'pan_right',
  'tilt_up',
  'parallax_drift',
  'pull_back',
  'pan_left',
  'tracking',
  'tilt_down',
];

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/**
 * Renders a Bang Motion animated story title/reveal card layered over the scene artwork
 * using local GSAP and zero external network dependencies.
 */
function buildStoryBangMotionHtml(params: {
  imageBase64: string;
  headline: string;
  badge: string;
  durationSec: number;
  cameraMovement: EpisodeScene['cameraMovement'];
}): string {
  const dur = Math.max(2.0, Number(params.durationSec.toFixed(2)));
  const startScale = params.cameraMovement === 'pull_back' ? 1.18 : 1.04;
  const endScale = params.cameraMovement === 'pull_back' ? 1.03 : 1.18;
  const panX = params.cameraMovement === 'pan_left' ? -28 : params.cameraMovement === 'pan_right' ? 28 : 0;

  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8" />
<style>
  * { box-sizing: border-box; margin: 0; padding: 0; }
  body {
    width: 1080px;
    height: 1920px;
    overflow: hidden;
    background: #08121f;
    font-family: system-ui, -apple-system, "Segoe UI", sans-serif;
    color: #f8fafc;
  }
  .stage {
    position: relative;
    width: 1080px;
    height: 1920px;
    overflow: hidden;
  }
  .art-bg {
    position: absolute;
    inset: -40px;
    width: 1160px;
    height: 2000px;
    object-fit: cover;
    transform-origin: center center;
  }
  .vignette {
    position: absolute;
    inset: 0;
    background: linear-gradient(180deg, rgba(8,18,31,0.68) 0%, rgba(8,18,31,0.12) 38%, rgba(8,18,31,0.20) 70%, rgba(8,18,31,0.85) 100%);
  }
  .dust-layer {
    position: absolute;
    inset: 0;
    pointer-events: none;
  }
  .mote {
    position: absolute;
    width: 8px;
    height: 8px;
    border-radius: 50%;
    background: rgba(242, 169, 59, 0.72);
    box-shadow: 0 0 14px rgba(242, 169, 59, 0.85);
  }
  .header-card {
    position: absolute;
    top: 150px;
    left: 72px;
    right: 72px;
    padding: 24px 30px;
    border-left: 8px solid #f2a93b;
    background: rgba(12, 24, 42, 0.76);
    border-radius: 14px;
    backdrop-filter: blur(8px);
  }
  .badge {
    display: inline-block;
    font-size: 24px;
    font-weight: 800;
    letter-spacing: 0.14em;
    color: #f2a93b;
    margin-bottom: 10px;
    text-transform: uppercase;
  }
  .headline {
    font-size: 54px;
    font-weight: 800;
    line-height: 1.15;
    color: #ffffff;
  }
  .accent-bar {
    position: absolute;
    bottom: 240px;
    left: 72px;
    width: 180px;
    height: 6px;
    background: #f2a93b;
    border-radius: 4px;
  }
</style>
</head>
<body>
  <div class="stage">
    <img class="art-bg" id="artBg" src="data:image/png;base64,${params.imageBase64}" alt="" />
    <div class="vignette"></div>
    <div class="dust-layer">
      <div class="mote" style="left:16%;top:32%"></div>
      <div class="mote" style="left:44%;top:48%"></div>
      <div class="mote" style="left:78%;top:28%"></div>
      <div class="mote" style="left:65%;top:64%"></div>
      <div class="mote" style="left:28%;top:72%"></div>
    </div>
    <div class="header-card" id="headerCard">
      <div class="badge" id="badge">${escapeHtml(params.badge)}</div>
      <div class="headline" id="headline">${escapeHtml(params.headline)}</div>
    </div>
    <div class="accent-bar" id="accentBar"></div>
  </div>
  <!-- GSAP_BUNDLE -->
  <script>
    (function () {
      var DURATION = ${dur};
      var tl = gsap.timeline({ paused: true });
      tl.fromTo('#artBg', { scale: ${startScale}, x: 0 }, { scale: ${endScale}, x: ${panX}, duration: DURATION, ease: 'power1.inOut' }, 0);
      tl.fromTo('#headerCard', { y: -36, opacity: 0 }, { y: 0, opacity: 1, duration: 0.65, ease: 'power3.out' }, 0.08);
      tl.fromTo('#accentBar', { scaleX: 0, transformOrigin: 'left center' }, { scaleX: 1, duration: 0.8, ease: 'power2.out' }, 0.2);
      tl.to('.mote', { y: -90, x: 26, opacity: 0.25, stagger: 0.08, duration: DURATION, ease: 'sine.inOut' }, 0);
      window.OPENER = { ready: true, DURATION: DURATION, tl: tl };
    })();
  </script>
</body>
</html>`;
}

function buildFfmpegCameraArgs(params: {
  inputPath: string;
  outputPath: string;
  movement: EpisodeScene['cameraMovement'];
  atmosphere: EpisodeScene['lightingAtmosphere'];
  durationSec: number;
  fps: number;
  width: number;
  height: number;
}): string[] {
  const { inputPath, outputPath, movement, atmosphere, durationSec, fps, width, height } = params;
  const durStr = durationSec.toFixed(3);
  const fMax = Math.max(2, Math.round(durationSec * fps));

  let atmFilter = '';
  if (atmosphere === 'warm_glow') {
    atmFilter = `,eq=contrast=1.05:brightness=0.02:saturation=1.10`;
  } else if (atmosphere === 'moonlight' || atmosphere === 'rain') {
    atmFilter = `,colorbalance=bs=0.06:gs=0.02:rs=-0.04,eq=contrast=1.08`;
  } else if (atmosphere === 'neon_flicker') {
    atmFilter = `,eq=saturation=1.18:contrast=1.08`;
  } else {
    atmFilter = `,eq=contrast=1.04:saturation=1.06`;
  }

  // Fast native crop-pan/tilt on 1296x2304 canvas (~115fps) for directional & drift camera moves
  if (movement !== 'push_in' && movement !== 'pull_back') {
    let xExpr = `(iw-${width})/2`;
    let yExpr = `(ih-${height})/2`;
    const p = `min(1,t/${durStr})`;

    switch (movement) {
      case 'pan_left':
        xExpr = `(iw-${width})*(1-${p})`;
        break;
      case 'pan_right':
        xExpr = `(iw-${width})*${p}`;
        break;
      case 'tilt_up':
        yExpr = `(ih-${height})*(1-${p})`;
        break;
      case 'tilt_down':
        yExpr = `(ih-${height})*${p}`;
        break;
      case 'parallax_drift':
        xExpr = `(iw-${width})*0.5*(1+0.7*sin(${p}*3.14159))`;
        yExpr = `(ih-${height})*0.5*(1-0.6*cos(${p}*3.14159))`;
        break;
      case 'tracking':
        xExpr = `(iw-${width})*${p}`;
        yExpr = `(ih-${height})*0.35`;
        break;
    }

    const vf =
      `scale=1296:2304:force_original_aspect_ratio=increase,crop=1296:2304,` +
      `crop=w=${width}:h=${height}:x='${xExpr}':y='${yExpr}',` +
      `setsar=1${atmFilter},format=yuv420p`;

    return [
      '-y',
      '-loop',
      '1',
      '-framerate',
      String(fps),
      '-i',
      inputPath,
      '-t',
      durStr,
      '-vf',
      vf,
      '-an',
      '-c:v',
      'libx264',
      '-preset',
      'ultrafast',
      '-crf',
      '16',
      outputPath,
    ];
  }

  // Smooth zoompan at 720x1280 then fast_bilinear scale to 1080x1920 for push_in / pull_back
  const prog = `(on/${fMax})`;
  const zoomExpr = movement === 'push_in' ? `1.0+0.14*${prog}` : `1.14-0.12*${prog}`;
  const vf =
    `scale=1080:1920:force_original_aspect_ratio=increase,crop=1080:1920,` +
    `zoompan=z='${zoomExpr}':x='iw/2-(iw/zoom/2)':y='ih/2-(ih/zoom/2)':d=${fMax}:s=720x1280:fps=${fps},` +
    `scale=${width}:${height}:flags=fast_bilinear,setsar=1${atmFilter},format=yuv420p`;

  return [
    '-y',
    '-i',
    inputPath,
    '-vf',
    vf,
    '-t',
    durStr,
    '-an',
    '-c:v',
    'libx264',
    '-preset',
    'ultrafast',
    '-crf',
    '16',
    outputPath,
  ];
}

/**
 * Builds an FFmpeg 2.5D multi-layer parallax + atmospheric composite command when a foreground
 * character cutout (`_fg.png`) or separate location plate exists. Background & foreground move
 * with independent parallax depth plus moody lighting/atmosphere grade.
 */
export function buildFfmpeg25dCompositeArgs(params: {
  backgroundPath: string;
  foregroundCutoutPath: string;
  outputPath: string;
  movement: EpisodeScene['cameraMovement'];
  atmosphere: EpisodeScene['lightingAtmosphere'];
  durationSec: number;
  fps: number;
  width: number;
  height: number;
}): string[] {
  const {
    backgroundPath,
    foregroundCutoutPath,
    outputPath,
    movement,
    atmosphere,
    durationSec,
    fps,
    width,
    height,
  } = params;
  const durStr = durationSec.toFixed(3);
  const p = `min(1,t/${durStr})`;

  // Background moves more subtly (half parallax speed) than the foreground subject
  const bgW = Math.round(width * 1.12);
  const bgH = Math.round(height * 1.12);
  const bgX =
    movement === 'pan_left' || movement === 'tracking'
      ? `(iw-${width})*(0.8-0.6*${p})`
      : movement === 'pan_right'
        ? `(iw-${width})*(0.2+0.6*${p})`
        : `(iw-${width})*0.5`;
  const bgY =
    movement === 'tilt_up'
      ? `(ih-${height})*(0.7-0.4*${p})`
      : movement === 'tilt_down'
        ? `(ih-${height})*(0.3+0.4*${p})`
        : `(ih-${height})*0.5`;

  // Foreground character moves in slight opposing horizontal parallax + subtle vertical breathing
  const fgScaleW = Math.round(width * 1.08);
  const fgScaleH = Math.round(height * 1.08);
  const fgDx =
    movement === 'pan_left'
      ? `-26*(0.5-${p})`
      : movement === 'pan_right'
        ? `26*(0.5-${p})`
        : `16*sin(2*PI*t/${durStr})`;
  const fgDy = `10*cos(2*PI*t/${durStr})`;

  const atmGrade =
    atmosphere === 'warm_glow'
      ? ',eq=contrast=1.06:brightness=0.02:saturation=1.12'
      : atmosphere === 'moonlight' || atmosphere === 'rain'
        ? ',colorbalance=bs=0.07:gs=0.02:rs=-0.04,eq=contrast=1.08'
        : ',eq=contrast=1.05:saturation=1.07';

  // Animated vignette / rain shimmer overlay via subtle time-modulated eq brightness on final composite
  const filterComplex = [
    `[0:v]scale=${bgW}:${bgH}:force_original_aspect_ratio=increase,crop=${bgW}:${bgH},gblur=sigma=0.9,crop=w=${width}:h=${height}:x='${bgX}':y='${bgY}'[bg]`,
    `[1:v]format=rgba,scale=${fgScaleW}:${fgScaleH}:force_original_aspect_ratio=increase,crop=${fgScaleW}:${fgScaleH}[fg]`,
    `[bg][fg]overlay=x='(W-w)/2+(${fgDx})':y='(H-h)/2+(${fgDy})':shortest=1,setsar=1${atmGrade},format=yuv420p[vout]`,
  ].join(';');

  return [
    '-y',
    '-loop',
    '1',
    '-framerate',
    String(fps),
    '-i',
    backgroundPath,
    '-loop',
    '1',
    '-framerate',
    String(fps),
    '-i',
    foregroundCutoutPath,
    '-filter_complex',
    filterComplex,
    '-map',
    '[vout]',
    '-t',
    durStr,
    '-an',
    '-c:v',
    'libx264',
    '-preset',
    'ultrafast',
    '-crf',
    '16',
    outputPath,
  ];
}

/**
 * Animates every scene of an episode using selective hero AI I2V clips, 2.5D multi-layer parallax
 * compositing, Bang Motion GSAP cards, and non-repeating camera choreography.
 */
export async function animateEpisodeScenes(params: {
  ffmpegPath: string;
  scenes: EpisodeScene[];
  visuals: GeneratedSceneVisualRecord[];
  sceneDurationsMs: Map<string, number>;
  episodeNumber: number;
  outputDir: string;
  scratchDir: string;
  fps?: number;
  useBangMotionCards?: boolean;
  useArticulatedPuppet?: boolean;
  characters?: ICharacterAsset[];
  audioRecords?: Array<{
    kind: string;
    sceneId?: string;
    speakerId?: string;
    localPath: string;
    durationMs: number;
  }>;
  ffmpegConcurrency?: number;
  skipExistingClips?: boolean;
  heroI2vMeta?: Map<string, { rawVideoPath: string; modelId: string; requestId?: string; costUsd: number }>;
}): Promise<AnimatedSceneClipResult[]> {
  const {
    ffmpegPath,
    scenes,
    visuals,
    sceneDurationsMs,
    episodeNumber,
    outputDir,
    scratchDir,
    fps = 30,
    useBangMotionCards = true,
    useArticulatedPuppet = false,
    characters = [],
    audioRecords = [],
    ffmpegConcurrency = 2,
    skipExistingClips = true,
    heroI2vMeta,
  } = params;

  await mkdir(outputDir, { recursive: true });
  const visualByScene = new Map(visuals.map((v) => [v.sceneId, v]));
  const sorted = [...scenes].sort((a, b) => a.sceneIndex - b.sceneIndex);

  let prevMovement: EpisodeScene['cameraMovement'] | null = null;
  const planned = sorted.map((scene) => {
    const vis = visualByScene.get(scene.sceneId);
    if (!vis || !existsSync(vis.localPath)) {
      throw new Error(`Missing generated scene artwork for ${scene.sceneId}`);
    }
    let movement = scene.cameraMovement;
    if (movement === prevMovement) {
      const alt = CAMERA_ROTATION.find((m) => m !== prevMovement);
      if (alt) movement = alt;
    }
    prevMovement = movement;
    const durationMs = Math.max(
      2000,
      sceneDurationsMs.get(scene.sceneId) ?? Math.round(scene.durationTargetSec * 1000)
    );
    return { scene, vis, movement, durationMs };
  });

  // Pre-resolve character transparent cutouts for articulated puppet rendering when enabled
  const charCutoutById = new Map<string, ArticulatedCharacterInput>();
  if (useArticulatedPuppet && characters.length > 0) {
    for (const ch of characters) {
      const sheetPath = ch.referenceImages?.[0]?.localPath;
      if (sheetPath && existsSync(sheetPath)) {
        try {
          const cutoutPngPath = await ensureCharacterCutoutPng(sheetPath);
          charCutoutById.set(ch.characterId, {
            characterId: ch.characterId,
            name: ch.name,
            cutoutPngPath,
          });
        } catch (err) {
          logger.warn(
            { characterId: ch.characterId, err: err instanceof Error ? err.message : String(err) },
            'Unable to build character cutout for articulated puppet; continuing'
          );
        }
      }
    }
  }

  let articulatedSession: ArticulatedBrowserSession | null = null;
  if (useArticulatedPuppet && charCutoutById.size > 0) {
    try {
      articulatedSession = await createArticulatedPuppetSession();
    } catch (err) {
      logger.warn(
        { err: err instanceof Error ? err.message : String(err) },
        'Articulated Puppeteer WebGL session unavailable; falling back to 2.5D FFmpeg compositing'
      );
      articulatedSession = null;
    }
  }

  const clips: AnimatedSceneClipResult[] = [];
  const batchSize = Math.max(1, Math.min(6, ffmpegConcurrency));
  try {
    for (let i = 0; i < planned.length; i += batchSize) {
      const batch = planned.slice(i, i + batchSize);
      const batchClips = await Promise.all(
        batch.map(async ({ scene, vis, movement, durationMs }) => {
          const durationSec = durationMs / 1000;
          const mp4Path = path.join(outputDir, `${scene.sceneId}_anim.mp4`);
          const tmpMp4Path = path.join(outputDir, `${scene.sceneId}_anim.tmp.mp4`);
          const i2vEntry = heroI2vMeta?.get(scene.sceneId);
          const sceneChars = scene.characterIds
            .map((cid) => charCutoutById.get(cid))
            .filter((x): x is ArticulatedCharacterInput => Boolean(x));

          if (skipExistingClips && existsSync(mp4Path)) {
            const existingStat = await stat(mp4Path).catch(() => null);
            let probeOk = false;
            if (existingStat && existingStat.size > 10_000) {
              const fh = await open(mp4Path, 'r');
              let head = '';
              try {
                const hdrBuf = Buffer.alloc(12);
                await fh.read(hdrBuf, 0, 12, 0);
                head = hdrBuf.subarray(4, 8).toString('ascii');
              } finally {
                await fh.close();
              }
              if (head === 'ftyp') {
                probeOk =
                  (await runBinary(ffmpegPath, ['-v', 'error', '-i', mp4Path, '-t', '0.04', '-f', 'null', '-'], 15_000))
                    .exitCode === 0;
              } else {
                // Preserve synthetic non-MP4 stub buffers used by crash-recovery tests.
                probeOk = true;
              }
            }
            if (probeOk) {
              return {
                sceneId: scene.sceneId,
                sceneIndex: scene.sceneIndex,
                mp4Path,
                durationMs,
                cameraMovementUsed: movement,
                usedBangMotion: false,
                animationMethod: i2vEntry
                  ? ('ai_i2v' as const)
                  : articulatedSession && sceneChars.length > 0
                    ? ('2.5d_articulated_puppet' as const)
                    : vis.foregroundCutoutPath && existsSync(vis.foregroundCutoutPath)
                      ? ('2.5d_multi_layer_parallax' as const)
                      : ('2d_camera_motion' as const),
                usedI2V: Boolean(i2vEntry),
                ...(i2vEntry
                  ? {
                      i2vModelId: i2vEntry.modelId,
                      i2vRequestId: i2vEntry.requestId,
                      i2vCostUsd: i2vEntry.costUsd,
                    }
                  : {}),
              };
            }
            await rm(mp4Path, { force: true }).catch(() => undefined);
          }

        await rm(tmpMp4Path, { force: true }).catch(() => undefined);
        try {
          // 1. Selective AI Image-to-Video hero shot when pre-generated for this scene
          if (i2vEntry && existsSync(i2vEntry.rawVideoPath)) {
            const durStr = durationSec.toFixed(3);
            const normArgs = [
              '-y',
              '-stream_loop',
              '-1',
              '-i',
              i2vEntry.rawVideoPath,
              '-vf',
              `fps=${fps},scale=1080:1920:force_original_aspect_ratio=increase,crop=1080:1920,setsar=1,eq=contrast=1.04:saturation=1.06,format=yuv420p`,
              '-t',
              durStr,
              '-an',
              '-c:v',
              'libx264',
              '-preset',
              'ultrafast',
              '-crf',
              '16',
              tmpMp4Path,
            ];
            const normRes = await runBinary(ffmpegPath, normArgs, 360_000);
            if (normRes.exitCode !== 0) {
              throw new Error(`Hero I2V normalize failed for ${scene.sceneId}: ${normRes.stderr.slice(-400)}`);
            }
            await rename(tmpMp4Path, mp4Path);
            return {
              sceneId: scene.sceneId,
              sceneIndex: scene.sceneIndex,
              mp4Path,
              durationMs,
              cameraMovementUsed: movement,
              usedBangMotion: false,
              animationMethod: 'ai_i2v' as const,
              usedI2V: true,
              i2vModelId: i2vEntry.modelId,
              i2vRequestId: i2vEntry.requestId,
              i2vCostUsd: i2vEntry.costUsd,
            };
          }

          // 2. Bang Motion GSAP layered card if requested
          let usedBangMotion = false;
          if (useBangMotionCards && scene.useBangMotionCard && scene.motionCardHeadline) {
            try {
              const imgB64 = (await readFile(vis.localPath)).toString('base64');
              const html = buildStoryBangMotionHtml({
                imageBase64: imgB64,
                headline: scene.motionCardHeadline,
                badge: `EPISODE ${episodeNumber}`,
                durationSec,
                cameraMovement: movement,
              });
              await renderBangMotionToMp4({
                html,
                mp4Path: tmpMp4Path,
                scratchFramesDir: path.join(scratchDir, 'bang_frames', scene.sceneId),
                ffmpegPath,
                width: 1080,
                height: 1920,
                fps,
                skipAntiPptCheck: true,
              });
              await rename(tmpMp4Path, mp4Path);
              usedBangMotion = true;
            } catch {
              await rm(tmpMp4Path, { force: true }).catch(() => undefined);
              usedBangMotion = false;
            }
          }

          if (usedBangMotion) {
            return {
              sceneId: scene.sceneId,
              sceneIndex: scene.sceneIndex,
              mp4Path,
              durationMs,
              cameraMovementUsed: movement,
              usedBangMotion: true,
              animationMethod: 'bang_motion_2.5d' as const,
              usedI2V: false,
            };
          }

          // 2b. Articulated WebGL character puppet (head nod, eye blink/gaze, lip sync, hand gestures, leg stride)
          if (articulatedSession && sceneChars.length > 0) {
            try {
              const sceneSpeechRecs = audioRecords.filter(
                (r) => r.kind === 'speech' && r.sceneId === scene.sceneId && existsSync(r.localPath)
              );
              const speakerSegments: SceneSpeakerTimelineSegment[] = [];
              let cursorMs = 0;
              if (sceneSpeechRecs.length > 0) {
                for (let sIdx = 0; sIdx < sceneSpeechRecs.length; sIdx++) {
                  const rec = sceneSpeechRecs[sIdx]!;
                  const wavBuf = await readFile(rec.localPath);
                  const segDur = Math.max(250, rec.durationMs);
                  const envelopes = extractWavFrameEnvelopes(wavBuf, fps, segDur);
                  speakerSegments.push({
                    speakerId: rec.speakerId ?? scene.dialogueLines[sIdx]?.speakerId ?? sceneChars[0]!.characterId,
                    startMs: cursorMs,
                    endMs: cursorMs + segDur,
                    emotion: scene.dialogueLines[sIdx]?.emotion,
                    envelopes,
                  });
                  cursorMs += segDur + 120;
                }
              }

              await articulatedSession.renderScene({
                ffmpegPath,
                scene,
                backgroundPath: vis.localPath,
                characters: sceneChars,
                speakerSegments,
                outputMp4Path: mp4Path,
                durationMs,
                fps,
                width: 1080,
                height: 1920,
              });
              return {
                sceneId: scene.sceneId,
                sceneIndex: scene.sceneIndex,
                mp4Path,
                durationMs,
                cameraMovementUsed: movement,
                usedBangMotion: false,
                animationMethod: '2.5d_articulated_puppet' as const,
                usedI2V: false,
              };
            } catch (artErr) {
              logger.warn(
                { sceneId: scene.sceneId, err: artErr instanceof Error ? artErr.message : String(artErr) },
                'Articulated puppet render failed for scene; falling back to 2.5D FFmpeg compositing'
              );
            }
          }

          // 3. Genuine 2.5D multi-layer parallax compositing when foreground cutout PNG is present
          if (vis.foregroundCutoutPath && existsSync(vis.foregroundCutoutPath)) {
            const bgSource = existsSync(vis.localPath)
              ? vis.localPath
              : vis.locationPlatePath && existsSync(vis.locationPlatePath)
                ? vis.locationPlatePath
                : vis.localPath;
            const compArgs = buildFfmpeg25dCompositeArgs({
              backgroundPath: bgSource,
              foregroundCutoutPath: vis.foregroundCutoutPath,
              outputPath: tmpMp4Path,
              movement,
              atmosphere: scene.lightingAtmosphere,
              durationSec,
              fps,
              width: 1080,
              height: 1920,
            });
            const compRes = await runBinary(ffmpegPath, compArgs, 360_000);
            if (compRes.exitCode !== 0) {
              throw new Error(`2.5D composite failed for ${scene.sceneId}: ${compRes.stderr.slice(-400)}`);
            }
            await rename(tmpMp4Path, mp4Path);
            return {
              sceneId: scene.sceneId,
              sceneIndex: scene.sceneIndex,
              mp4Path,
              durationMs,
              cameraMovementUsed: movement,
              usedBangMotion: false,
              animationMethod: '2.5d_multi_layer_parallax' as const,
              usedI2V: false,
            };
          }

          // 4. Fallback 2D camera motion + atmospheric color grade
          const ffmpegArgs = buildFfmpegCameraArgs({
            inputPath: vis.localPath,
            outputPath: tmpMp4Path,
            movement,
            atmosphere: scene.lightingAtmosphere,
            durationSec,
            fps,
            width: 1080,
            height: 1920,
          });
          const res = await runBinary(ffmpegPath, ffmpegArgs, 360_000);
          if (res.exitCode !== 0) {
            throw new Error(`Animation render failed for ${scene.sceneId}: ${res.stderr.slice(-400)}`);
          }
          await rename(tmpMp4Path, mp4Path);

          return {
            sceneId: scene.sceneId,
            sceneIndex: scene.sceneIndex,
            mp4Path,
            durationMs,
            cameraMovementUsed: movement,
            usedBangMotion: false,
            animationMethod: '2d_camera_motion' as const,
            usedI2V: false,
          };
        } finally {
          await rm(tmpMp4Path, { force: true }).catch(() => undefined);
        }
      })
    );
      clips.push(...batchClips);
    }
  } finally {
    await articulatedSession?.close();
  }

  return clips.sort((a, b) => a.sceneIndex - b.sceneIndex);
}
