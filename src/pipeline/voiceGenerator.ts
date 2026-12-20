import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { TTSAdapter } from '../adapters/interfaces.js';
import { trimDeadAirFromWav } from '../intelligence/editDecisionList.js';
import { AssetRecord, Scene, SceneAssetBinding, SubtitleCue } from '../types/pipeline.js';
import { runBinary } from '../utils/processRunner.js';
import { buildDurationProportionalCues } from './subtitles.js';

export interface VoiceGenerationOutput {
  assets: AssetRecord[];
  bindings: SceneAssetBinding[];
  subtitleCues: SubtitleCue[];
  totalNarrationDurationMs: number;
}

/**
 * Verifies a saved WAV file with ffprobe for valid audio stream, sample rate, and duration.
 */
async function verifyAudioFile(
  ffprobePath: string,
  filePath: string
): Promise<{ durationMs: number; sampleRateHz: number; fileSizeBytes: number }> {
  const fileStat = await stat(filePath);
  if (fileStat.size <= 44) {
    throw new Error(`Audio file is empty or corrupt: ${filePath}`);
  }

  const probe = await runBinary(ffprobePath, [
    '-v',
    'quiet',
    '-print_format',
    'json',
    '-show_streams',
    '-show_format',
    filePath,
  ]);
  if (probe.exitCode !== 0) {
    throw new Error(`ffprobe failed inspecting audio ${filePath}: ${probe.stderr}`);
  }

  const parsed = JSON.parse(probe.stdout) as {
    streams?: Array<{ codec_type?: string; sample_rate?: string }>;
    format?: { duration?: string };
  };
  const audioStream = parsed.streams?.find((s) => s.codec_type === 'audio');
  if (!audioStream) {
    throw new Error(`No audio stream found in ${filePath}`);
  }

  const durationMs = Math.round(Number(parsed.format?.duration ?? 0) * 1000);
  const sampleRateHz = Number(audioStream.sample_rate ?? 0);
  if (durationMs <= 0 || sampleRateHz <= 0) {
    throw new Error(`Malformed audio metadata in ${filePath}: duration=${durationMs}ms, sr=${sampleRateHz}`);
  }

  return { durationMs, sampleRateHz, fileSizeBytes: fileStat.size };
}

export interface SingleSceneVoiceResult {
  asset: AssetRecord;
  binding: SceneAssetBinding;
  durationMs: number;
}

/**
 * Generates (or reuses cached) and ffprobe-verifies narration WAV audio for a single scene.
 */
export async function synthesizeSingleSceneVoice(
  tts: TTSAdapter,
  scene: Scene,
  audioDir: string,
  ffprobePath: string,
  options: { voice: string; speed?: number; forceRegenerate?: boolean; ffmpegPath?: string; trimDeadAir?: boolean }
): Promise<SingleSceneVoiceResult> {
  await mkdir(audioDir, { recursive: true });
  const localPath = path.join(audioDir, `${scene.sceneId}.wav`);

  let audioBytes: Buffer;
  let isMockFallback = false;

  if (existsSync(localPath) && !options.forceRegenerate) {
    audioBytes = await readFile(localPath);
  } else {
    const res = await tts.synthesizeText(scene.narrationText, {
      voice: options.voice,
      speed: options.speed,
      stage: `scene_${scene.sceneIndex}_voice`,
    });
    audioBytes = res.audioBuffer;
    isMockFallback = res.isMockFallback;

    if (options.trimDeadAir && options.ffmpegPath) {
      const rawPath = path.join(audioDir, `${scene.sceneId}.raw.wav`);
      await writeFile(rawPath, audioBytes);
      await trimDeadAirFromWav({
        ffmpegPath: options.ffmpegPath,
        ffprobePath,
        inputWavPath: rawPath,
        outputWavPath: localPath,
      });
      await rm(rawPath, { force: true }).catch(() => undefined);
      audioBytes = await readFile(localPath);
    } else {
      await writeFile(localPath, audioBytes);
    }
  }

  const verified = await verifyAudioFile(ffprobePath, localPath);
  const checksum = createHash('sha256').update(audioBytes).digest('hex');
  const assetId = `voice_${scene.sceneId}`;

  const asset: AssetRecord = {
    id: assetId,
    assetType: 'voiceover',
    sourceType: isMockFallback ? 'mock_placeholder' : 'kokoro_tts',
    provider: tts.providerName,
    licenseType: isMockFallback ? 'Mock Placeholder Tone' : 'Apache 2.0 (Kokoro-82M)',
    attributionRequired: false,
    isAiGenerated: true,
    isRealistic: false,
    requiresDisclosure: false,
    disclosureReason: isMockFallback
      ? 'Offline mock tone placeholder (not speech).'
      : 'Local Kokoro-82M synthesized narration.',
    localPath,
    checksumSha256: checksum,
    sampleRateHz: verified.sampleRateHz,
    durationMs: verified.durationMs,
    fileSizeBytes: verified.fileSizeBytes,
  };

  const binding: SceneAssetBinding = {
    sceneIndex: scene.sceneIndex,
    assetId,
    role: 'voiceover',
    sortOrder: 0,
    clipStartMs: 0,
    clipDurationMs: verified.durationMs,
  };

  return { asset, binding, durationMs: verified.durationMs };
}

/**
 * Generates and validates scene narration WAV files sequentially using the loaded TTS instance,
 * then builds phrase-level subtitle cues strictly bounded inside each scene's real audio duration.
 */
export async function generateVoiceovers(
  tts: TTSAdapter,
  scenes: Scene[],
  audioDir: string,
  ffprobePath: string,
  options: { voice: string; speed?: number; introOffsetMs: number }
): Promise<VoiceGenerationOutput> {
  await mkdir(audioDir, { recursive: true });

  const sortedScenes = [...scenes].sort((a, b) => a.sceneIndex - b.sceneIndex);
  const assets: AssetRecord[] = [];
  const bindings: SceneAssetBinding[] = [];
  const subtitleCues: SubtitleCue[] = [];

  let timelineCursorMs = options.introOffsetMs;
  let totalNarrationDurationMs = 0;

  for (const scene of sortedScenes) {
    const single = await synthesizeSingleSceneVoice(tts, scene, audioDir, ffprobePath, {
      voice: options.voice,
      speed: options.speed,
    });
    assets.push(single.asset);
    bindings.push(single.binding);

    const cues = buildDurationProportionalCues(
      scene.subtitleText || scene.narrationText,
      single.durationMs,
      timelineCursorMs,
      subtitleCues.length + 1
    );
    subtitleCues.push(...cues);

    timelineCursorMs += single.durationMs;
    totalNarrationDurationMs += single.durationMs;
  }

  return {
    assets,
    bindings,
    subtitleCues,
    totalNarrationDurationMs,
  };
}
