import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, readFile, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { DEFAULT_SHORTS_SAFE_ZONE } from '../pipeline/safeZones.js';
import { formatAssDocument } from '../pipeline/subtitles.js';
import { ObjectStorageProvider } from '../storage/interfaces.js';
import { ObjectKeys } from '../storage/objectKeys.js';
import { runBinary } from '../utils/processRunner.js';
import { AnimatedSceneClipResult } from './animationEngine.js';
import { EpisodeAudioBundle } from './audioEngine.js';
import { EpisodeScriptPackage } from './storyIntelligence.js';
import { GeneratedSceneVisualRecord } from './visualEngine.js';

export interface EpisodeRenderOutput {
  masterLocalPath: string;
  previewLocalPath: string;
  thumbnailLocalPath: string;
  subtitlesLocalPath: string;
  manifestLocalPath: string;
  masterKey: string;
  previewKey: string;
  thumbnailKey: string;
  subtitlesKey: string;
  manifestKey: string;
  storageProvider: 'b2' | 'r2' | 'local_s3';
  storageBucket: string;
  masterSizeBytes: number;
  previewSizeBytes: number;
  masterChecksumSha256: string;
  durationSec: number;
  manifest: Record<string, unknown>;
}

function escapeFfmpegFilterPath(filePath: string): string {
  return filePath.replace(/\\/g, '/').replace(/:/g, '\\:').replace(/'/g, "\\'");
}

/**
 * Renders one complete animated vertical 1080x1920 30fps episode with immediate opening,
 * multi-voice speech, delayed SFX, ducked original music, burned Hindi ASS subtitles,
 * compressed Telegram preview, thumbnail, production manifest, and B2 upload + head check.
 */
export async function renderStoryEpisode(params: {
  ffmpegPath: string;
  seriesKey: string;
  episode: EpisodeScriptPackage;
  renderVersion: number;
  clips: AnimatedSceneClipResult[];
  visuals: GeneratedSceneVisualRecord[];
  audioBundle: EpisodeAudioBundle;
  storage: ObjectStorageProvider;
  outputRoot: string;
}): Promise<EpisodeRenderOutput> {
  const {
    ffmpegPath,
    seriesKey,
    episode,
    renderVersion,
    clips,
    visuals,
    audioBundle,
    storage,
    outputRoot,
  } = params;

  const epDir = path.join(outputRoot, 'series', seriesKey, `ep${episode.episodeNumber}_v${renderVersion}`);
  await mkdir(epDir, { recursive: true });

  const sortedClips = [...clips].sort((a, b) => a.sceneIndex - b.sceneIndex);
  const concatListPath = path.join(epDir, 'concat_video.txt');
  await writeFile(
    concatListPath,
    sortedClips.map((c) => `file '${c.mp4Path.replace(/\\/g, '/').replace(/'/g, "'\\''")}'`).join('\n'),
    'utf8'
  );

  // Merge per-scene speech tracks sequentially
  const speechInputs: string[] = [];
  for (const clip of sortedClips) {
    const sp = audioBundle.speechPerScenePaths.get(clip.sceneId);
    if (!sp || !existsSync(sp)) {
      throw new Error(`Missing speech WAV for ${clip.sceneId}`);
    }
    speechInputs.push(sp);
  }

  const fullSpeechPath = path.join(epDir, 'speech_full.wav');
  const speechMergeArgs = [
    '-y',
    ...speechInputs.flatMap((p) => ['-i', p]),
    '-filter_complex',
    `${speechInputs.map((_, i) => `[${i}:a]`).join('')}concat=n=${speechInputs.length}:v=0:a=1[aout]`,
    '-map',
    '[aout]',
    '-ac',
    '2',
    '-ar',
    '48000',
    '-c:a',
    'pcm_s16le',
    fullSpeechPath,
  ];
  const speechMergeRes = await runBinary(ffmpegPath, speechMergeArgs, 120_000);
  if (speechMergeRes.exitCode !== 0) {
    throw new Error(`Speech merge failed for Ep ${episode.episodeNumber}: ${speechMergeRes.stderr.slice(-400)}`);
  }

  // Write synchronized Hindi ASS subtitles inside 9:16 safe zones (no silent intro card)
  const subtitlesLocalPath = path.join(epDir, 'subtitles.ass');
  await writeFile(
    subtitlesLocalPath,
    formatAssDocument(audioBundle.subtitleCues, {
      aspectRatio: '9:16',
      safeZone: DEFAULT_SHORTS_SAFE_ZONE,
    }),
    'utf8'
  );

  const masterLocalPath = path.join(epDir, 'master.mp4');
  const previewLocalPath = path.join(epDir, 'preview.mp4');
  const thumbnailLocalPath = path.join(epDir, 'thumbnail.png');

  // Mix speech + music (ducked) + SFX tracks cleanly
  const activeSfx = audioBundle.sfxTracks.slice(0, 6);
  const mixInputs: string[] = [
    '-y',
    '-f',
    'concat',
    '-safe',
    '0',
    '-i',
    concatListPath,
    '-i',
    fullSpeechPath,
    '-i',
    audioBundle.musicStemPath,
    ...activeSfx.flatMap((s) => ['-i', s.path]),
  ];

  const escapedAss = escapeFfmpegFilterPath(subtitlesLocalPath);
  const totalSpeechSec = audioBundle.totalSpeechDurationMs / 1000;
  const needTailPad = totalSpeechSec >= 42.0 && totalSpeechSec < 45.4;
  const paddedDurSec = 45.5;
  const extraPadSec = needTailPad ? Number((paddedDurSec - totalSpeechSec + 0.5).toFixed(2)) : 0;

  const filterParts: string[] = [
    needTailPad
      ? `[0:v]tpad=stop_mode=clone:stop_duration=${extraPadSec},trim=duration=${paddedDurSec},setpts=PTS-STARTPTS,ass='${escapedAss}'[v]`
      : `[0:v]ass='${escapedAss}'[v]`,
    needTailPad
      ? `[1:a]loudnorm=I=-14:TP=-1.5:LRA=11,aresample=48000,apad=pad_dur=${extraPadSec},atrim=0:${paddedDurSec},asetpts=PTS-STARTPTS,asplit=2[sp_main][sp_sc]`
      : `[1:a]loudnorm=I=-14:TP=-1.5:LRA=11,aresample=48000,asplit=2[sp_main][sp_sc]`,
    `[2:a]volume=0.22[bgm_raw]`,
    `[bgm_raw][sp_sc]sidechaincompress=threshold=0.02:ratio=6:attack=50:release=350[bgm_ducked]`,
  ];

  const sfxLabels: string[] = [];
  for (let i = 0; i < activeSfx.length; i++) {
    const sfx = activeSfx[i]!;
    const inputIdx = 3 + i;
    const delayMs = Math.max(0, Math.round(sfx.startMs));
    const lbl = `sfx${i}`;
    filterParts.push(`[${inputIdx}:a]adelay=${delayMs}|${delayMs},volume=0.25[${lbl}]`);
    sfxLabels.push(`[${lbl}]`);
  }

  const mixSources = ['[sp_main]', '[bgm_ducked]', ...sfxLabels];
  filterParts.push(
    `${mixSources.join('')}amix=inputs=${mixSources.length}:duration=first:dropout_transition=2:normalize=0[a]`
  );

  const masterArgs = [
    ...mixInputs,
    '-filter_complex',
    filterParts.join(';'),
    '-map',
    '[v]',
    '-map',
    '[a]',
    '-c:v',
    'libx264',
    '-preset',
    'superfast',
    '-crf',
    '20',
    '-pix_fmt',
    'yuv420p',
    '-r',
    '30',
    '-c:a',
    'aac',
    '-ar',
    '48000',
    '-b:a',
    '192k',
    '-movflags',
    '+faststart',
    masterLocalPath,
  ];

  const masterRes = await runBinary(ffmpegPath, masterArgs, 600_000);
  if (masterRes.exitCode !== 0) {
    throw new Error(`Master render failed for Ep ${episode.episodeNumber}: ${masterRes.stderr.slice(-500)}`);
  }

  // Transcode compressed vertical preview (<45 MB) for Telegram review
  const previewRes = await runBinary(
    ffmpegPath,
    [
      '-y',
      '-i',
      masterLocalPath,
      '-vf',
      'scale=540:960',
      '-c:v',
      'libx264',
      '-preset',
      'superfast',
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
      previewLocalPath,
    ],
    300_000
  );
  if (previewRes.exitCode !== 0) {
    throw new Error(`Preview transcode failed for Ep ${episode.episodeNumber}: ${previewRes.stderr.slice(-400)}`);
  }

  // Extract & frame crisp 1080x1920 episode thumbnail from strongest opening/reveal keyframe
  const keyVisual = visuals[Math.min(1, visuals.length - 1)] ?? visuals[0];
  if (!keyVisual || !existsSync(keyVisual.localPath)) {
    throw new Error(`Missing visual for Ep ${episode.episodeNumber} thumbnail`);
  }
  const thumbRes = await runBinary(ffmpegPath, [
    '-y',
    '-i',
    keyVisual.localPath,
    '-vf',
    'scale=1080:1920:force_original_aspect_ratio=increase,crop=1080:1920,eq=contrast=1.08:saturation=1.12',
    '-frames:v',
    '1',
    thumbnailLocalPath,
  ]);
  if (thumbRes.exitCode !== 0) {
    throw new Error(`Thumbnail generation failed for Ep ${episode.episodeNumber}: ${thumbRes.stderr.slice(-300)}`);
  }

  const [masterStat, previewStat, masterBuf] = await Promise.all([
    stat(masterLocalPath),
    stat(previewLocalPath),
    readFile(masterLocalPath),
  ]);
  const masterChecksumSha256 = createHash('sha256').update(masterBuf).digest('hex');
  const durationSec = needTailPad
    ? paddedDurSec
    : Number((audioBundle.totalSpeechDurationMs / 1000).toFixed(2));

  const masterKey = ObjectKeys.episodeMasterVideo(seriesKey, episode.episodeNumber, renderVersion);
  const previewKey = ObjectKeys.episodePreviewVideo(seriesKey, episode.episodeNumber, renderVersion);
  const thumbnailKey = ObjectKeys.episodeThumbnail(seriesKey, episode.episodeNumber, renderVersion);
  const subtitlesKey = ObjectKeys.episodeSubtitles(seriesKey, episode.episodeNumber, renderVersion);
  const manifestKey = ObjectKeys.episodeManifest(seriesKey, episode.episodeNumber, renderVersion);

  const manifest: Record<string, unknown> = {
    seriesKey,
    episodeNumber: episode.episodeNumber,
    renderVersion,
    title: episode.title,
    englishTitle: episode.englishTitle,
    durationSec,
    renderSettings: {
      resolution: '1080x1920',
      aspectRatio: '9:16',
      fps: 30,
      videoCodec: 'libx264',
      audioCodec: 'aac',
      sampleRateHz: 48000,
    },
    scenes: sortedClips.map((c) => ({
      sceneId: c.sceneId,
      sceneIndex: c.sceneIndex,
      durationMs: c.durationMs,
      cameraMovementUsed: c.cameraMovementUsed,
      usedBangMotion: c.usedBangMotion,
      mp4Path: c.mp4Path,
    })),
    visualAssets: visuals.map((v) => ({
      sceneId: v.sceneId,
      storageKey: v.storageKey,
      seedUsed: v.seedUsed,
      characterIds: v.characterIds,
      checksumSha256: v.checksumSha256,
    })),
    audioAssets: audioBundle.audioRecords.map((a) => ({
      kind: a.kind,
      sceneId: a.sceneId,
      voiceUsed: a.voiceUsed,
      cueName: a.cueName,
      storageKey: a.storageKey,
      durationMs: a.durationMs,
      licenseType: a.licenseType,
      checksumSha256: a.checksumSha256,
    })),
    outputs: {
      masterLocalPath,
      previewLocalPath,
      thumbnailLocalPath,
      subtitlesLocalPath,
      masterKey,
      previewKey,
      thumbnailKey,
      subtitlesKey,
      masterSizeBytes: masterStat.size,
      previewSizeBytes: previewStat.size,
      masterChecksumSha256,
    },
  };

  const manifestLocalPath = path.join(epDir, 'manifest.json');
  await writeFile(manifestLocalPath, JSON.stringify(manifest, null, 2), 'utf8');

  const [masterUp] = await Promise.all([
    storage.uploadFile(masterLocalPath, masterKey, 'video/mp4'),
    storage.uploadFile(previewLocalPath, previewKey, 'video/mp4'),
    storage.uploadFile(thumbnailLocalPath, thumbnailKey, 'image/png'),
    storage.uploadFile(subtitlesLocalPath, subtitlesKey, 'text/plain; charset=utf-8'),
    storage.uploadFile(manifestLocalPath, manifestKey, 'application/json; charset=utf-8'),
  ]);

  const [headMaster, headPreview] = await Promise.all([
    storage.headObject(masterKey),
    storage.headObject(previewKey),
  ]);
  if (!headMaster.exists || !headPreview.exists) {
    throw new Error(`Storage verification failed after upload for Ep ${episode.episodeNumber}`);
  }

  return {
    masterLocalPath,
    previewLocalPath,
    thumbnailLocalPath,
    subtitlesLocalPath,
    manifestLocalPath,
    masterKey,
    previewKey,
    thumbnailKey,
    subtitlesKey,
    manifestKey,
    storageProvider: masterUp.provider,
    storageBucket: masterUp.bucket,
    masterSizeBytes: masterStat.size,
    previewSizeBytes: previewStat.size,
    masterChecksumSha256,
    durationSec,
    manifest,
  };
}
