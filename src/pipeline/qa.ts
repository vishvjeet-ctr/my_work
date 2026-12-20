import { stat } from 'node:fs/promises';
import {
  AssetRecord,
  QAReport,
  QAReportSchema,
  Scene,
  SceneAssetBinding,
  SubtitleCue,
} from '../types/pipeline.js';
import { runBinary } from '../utils/processRunner.js';
import { INTRO_CARD_MS } from './renderer.js';
import { validateSubtitleCues } from './subtitles.js';

interface FfprobeJson {
  streams?: Array<{
    codec_type?: string;
    width?: number;
    height?: number;
    display_aspect_ratio?: string;
    duration?: string;
    sample_rate?: string;
    r_frame_rate?: string;
    avg_frame_rate?: string;
  }>;
  format?: { duration?: string };
}

function parseFrameRate(raw?: string): number {
  if (!raw) return 0;
  const parts = raw.split('/');
  if (parts.length === 2) {
    const num = Number(parts[0]);
    const den = Number(parts[1]);
    return den > 0 ? Number((num / den).toFixed(2)) : 0;
  }
  return Number(raw) || 0;
}

const TELEGRAM_MAX_BYTES = 45 * 1024 * 1024;

/**
 * Inspects rendered master/preview MP4s via ffprobe/ffmpeg and checks all quality gates.
 */
export async function runQualityAssurance(params: {
  ffmpegPath: string;
  ffprobePath: string;
  masterPath: string;
  previewPath: string;
  scenes: Scene[];
  subtitleCues: SubtitleCue[];
  assets: AssetRecord[];
  bindings: SceneAssetBinding[];
  compiledCredits: string;
  expectedTotalDurationMs: number;
  totalNarrationDurationMs: number;
  expectedAspectRatio?: '9:16' | '16:9';
  expectedNarrationStartMs?: number;
  expectedFps?: number;
  targetDurationRangeMs?: { minMs: number; maxMs: number };
}): Promise<QAReport> {
  const {
    ffmpegPath,
    ffprobePath,
    masterPath,
    previewPath,
    scenes,
    subtitleCues,
    assets,
    bindings,
    compiledCredits,
    expectedTotalDurationMs,
    totalNarrationDurationMs,
    expectedAspectRatio = '16:9',
    expectedNarrationStartMs = INTRO_CARD_MS,
    expectedFps = 30,
    targetDurationRangeMs,
  } = params;

  const checks: QAReport['checks'] = [];

  const [masterStat, previewStat] = await Promise.all([stat(masterPath), stat(previewPath)]);
  checks.push({
    name: 'file_exists_non_empty',
    passed: masterStat.size > 10_000,
    details: `Master file size=${masterStat.size} bytes`,
  });

  const probeRes = await runBinary(ffprobePath, [
    '-v',
    'quiet',
    '-print_format',
    'json',
    '-show_format',
    '-show_streams',
    masterPath,
  ]);
  if (probeRes.exitCode !== 0) {
    throw new Error(`ffprobe failed: ${probeRes.stderr}`);
  }

  const probe = JSON.parse(probeRes.stdout) as FfprobeJson;
  const videoStream = probe.streams?.find((s) => s.codec_type === 'video');
  const audioStream = probe.streams?.find((s) => s.codec_type === 'audio');
  const masterWidth = videoStream?.width ?? 0;
  const masterHeight = videoStream?.height ?? 0;
  const aspectRatio = videoStream?.display_aspect_ratio ?? `${masterWidth}:${masterHeight}`;
  const masterDurationMs = Math.round(Number(probe.format?.duration ?? 0) * 1000);

  const targetW = expectedAspectRatio === '9:16' ? 1080 : 1920;
  const targetH = expectedAspectRatio === '9:16' ? 1920 : 1080;
  const targetRatioNum = expectedAspectRatio === '9:16' ? 9 / 16 : 16 / 9;

  checks.push({
    name: expectedAspectRatio === '9:16' ? 'resolution_vertical_1080x1920' : 'resolution_1080p',
    passed: masterWidth === targetW && masterHeight === targetH,
    details: `Measured ${masterWidth}x${masterHeight} (expected ${targetW}x${targetH})`,
  });

  const isTargetRatio = masterWidth > 0 && Math.abs(masterWidth / masterHeight - targetRatioNum) < 0.02;
  checks.push({
    name: expectedAspectRatio === '9:16' ? 'aspect_ratio_9_16' : 'aspect_ratio_16_9',
    passed: isTargetRatio,
    details: `Measured DAR=${aspectRatio}`,
  });

  const measuredFps = parseFrameRate(videoStream?.avg_frame_rate ?? videoStream?.r_frame_rate);
  checks.push({
    name: 'frame_rate_match',
    passed: Math.abs(measuredFps - expectedFps) <= 1.0,
    details: `Measured ${measuredFps}fps (expected ${expectedFps}fps)`,
  });

  if (targetDurationRangeMs) {
    checks.push({
      name: 'target_duration_window',
      passed: masterDurationMs >= targetDurationRangeMs.minMs && masterDurationMs <= targetDurationRangeMs.maxMs,
      details: `Measured=${masterDurationMs}ms (allowed ${targetDurationRangeMs.minMs}-${targetDurationRangeMs.maxMs}ms)`,
    });
  }

  const videoDurationMs = Math.round(Number(videoStream?.duration ?? probe.format?.duration ?? 0) * 1000);
  const audioDurationMs = Math.round(Number(audioStream?.duration ?? 0) * 1000);
  const avDiffMs = Math.abs(videoDurationMs - audioDurationMs);
  const audioSampleRateHz = Number(audioStream?.sample_rate ?? 0);

  checks.push({
    name: 'valid_video_and_audio_streams',
    passed: Boolean(videoStream) && Boolean(audioStream) && masterDurationMs > 0 && audioSampleRateHz === 48000,
    details: `Video=${Boolean(videoStream)}, Audio=${Boolean(audioStream)}, sampleRate=${audioSampleRateHz}Hz, durationMs=${masterDurationMs}`,
  });

  checks.push({
    name: 'audio_video_duration_sync',
    passed: audioDurationMs > 0 && avDiffMs <= 500,
    details: `Video=${videoDurationMs}ms, Audio=${audioDurationMs}ms (diff=${avDiffMs}ms, max=500ms)`,
  });

  const durationDiffMs = Math.abs(masterDurationMs - expectedTotalDurationMs);
  checks.push({
    name: 'expected_duration_match',
    passed: durationDiffMs <= 2000,
    details: `Measured=${masterDurationMs}ms, expected=${expectedTotalDurationMs}ms (diff=${durationDiffMs}ms)`,
  });

  checks.push({
    name: 'preview_under_45mb',
    passed: previewStat.size > 0 && previewStat.size <= TELEGRAM_MAX_BYTES,
    details: `Preview size=${(previewStat.size / (1024 * 1024)).toFixed(2)} MB (limit 45 MB)`,
  });

  // Scene ordering & missing assets verification
  const missingScenes = scenes.filter(
    (s) =>
      !bindings.some((b) => b.sceneIndex === s.sceneIndex && b.role === 'voiceover') ||
      !bindings.some((b) => b.sceneIndex === s.sceneIndex && b.role === 'primary_visual')
  );
  const ordered = scenes.every((s, idx) => idx === 0 || s.sceneIndex > scenes[idx - 1]!.sceneIndex);
  checks.push({
    name: 'scene_order_and_assets_complete',
    passed: missingScenes.length === 0 && ordered,
    details: `Scenes=${scenes.length}, ordered=${ordered}, missing=${missingScenes.length}`,
  });

  // Black frame detection (>= 0.5s contiguous black frame)
  const blackRes = await runBinary(ffmpegPath, [
    '-i',
    masterPath,
    '-vf',
    'blackdetect=d=0.5:pix_th=0.10',
    '-an',
    '-f',
    'null',
    '-',
  ]);
  const blackMatches = blackRes.stderr.match(/black_start:/g) ?? [];
  checks.push({
    name: 'zero_black_frame_segments',
    passed: blackMatches.length === 0,
    details: `Detected ${blackMatches.length} black frame segment(s) >= 0.5s`,
  });

  // Audio playback / non-silence verification via volumedetect
  const volRes = await runBinary(ffmpegPath, [
    '-i',
    masterPath,
    '-af',
    'volumedetect',
    '-vn',
    '-f',
    'null',
    '-',
  ]);
  const maxVolMatch = /max_volume:\s+(-?\d+(?:\.\d+)?)\s+dB/.exec(volRes.stderr);
  const maxVolumeDb = maxVolMatch ? Number(maxVolMatch[1]) : null;
  checks.push({
    name: 'audio_non_silent_playback',
    passed: maxVolumeDb !== null && maxVolumeDb > -45,
    details: `Max audio volume=${maxVolumeDb ?? 'unknown'} dB`,
  });

  // Integrated LUFS loudness check
  const loudRes = await runBinary(ffmpegPath, [
    '-i',
    masterPath,
    '-af',
    'ebur128=framelog=quiet',
    '-vn',
    '-f',
    'null',
    '-',
  ]);
  const iMatch = /Summary:[\s\S]*?\sI:\s+(-?\d+(?:\.\d+)?)\s+LUFS/.exec(loudRes.stderr);
  const integratedLoudnessLufs = iMatch ? Number(iMatch[1]) : null;
  const loudnessPassed =
    integratedLoudnessLufs !== null &&
    integratedLoudnessLufs >= -18 &&
    integratedLoudnessLufs <= -10;
  checks.push({
    name: 'audio_loudness_lufs',
    passed: loudnessPassed,
    details: `Integrated loudness=${integratedLoudnessLufs ?? 'unknown'} LUFS (target -18 to -10)`,
  });

  // Subtitle boundary validation inside narration window
  const subCheck = validateSubtitleCues(subtitleCues, expectedNarrationStartMs, totalNarrationDurationMs);
  checks.push({
    name: 'subtitle_bounds_and_order',
    passed: subCheck.valid,
    details: subCheck.reason,
  });

  // Attribution completeness check
  const usedIds = new Set(bindings.map((b) => b.assetId));
  const missingCredits = assets.filter(
    (a) =>
      usedIds.has(a.id) &&
      a.attributionRequired &&
      (!a.requiredCreditText || !compiledCredits.includes(a.requiredCreditText.trim()))
  );
  checks.push({
    name: 'stock_attribution_completeness',
    passed: missingCredits.length === 0,
    details:
      missingCredits.length === 0
        ? 'All attribution-required assets included in description credits.'
        : `Missing credits for assets: ${missingCredits.map((a) => a.id).join(', ')}`,
  });

  const passed = checks.every((c) => c.passed);

  return QAReportSchema.parse({
    passed,
    checks,
    masterDurationMs,
    masterWidth,
    masterHeight,
    aspectRatio,
    masterFileSizeBytes: masterStat.size,
    previewFileSizeBytes: previewStat.size,
    blackFrameSegments: blackMatches.length,
    integratedLoudnessLufs,
    maxVolumeDb,
  });
}
