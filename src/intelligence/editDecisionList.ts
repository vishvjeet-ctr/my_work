import { copyFile, mkdir, stat } from 'node:fs/promises';
import path from 'node:path';
import { SubtitleCue } from '../types/pipeline.js';
import { runBinary } from '../utils/processRunner.js';

/**
 * Edit Decision List (EDL) Analyzer & Dead-Air Silence Trimmer.
 * Adapted from YouTube Agent Skills `yt-edit/deadair.py` (https://github.com/Jakeschincariol/youtube-agent-skill)
 * Copyright (c) 2026 Jake Schincariol — Licensed under the MIT License.
 */

export type EdlCutKind = 'DEAD' | 'FILLER' | 'REPEAT';

export interface EdlCut {
  kind: EdlCutKind;
  startSec: number;
  endSec: number;
  durationSec: number;
  why: string;
}

export interface EdlAnalysisReport {
  inputDurationSec: number;
  cueCount: number;
  gapFloorSec: number;
  cuts: EdlCut[];
  totalRemovedSec: number;
  projectedOutputSec: number;
  reductionPercent: number;
}

const FILLER_ONLY_REGEX =
  /^[\s,.-]*((?:um+|uh+|er+|ah+|so|okay|ok|right|yeah|like|anyway|basically|actually|you know|i mean|let me see|hold on)[\s,.-]*)+$/i;

function normalizeSpeechWords(text: string): string[] {
  return text
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, ' ')
    .split(/\s+/)
    .filter(Boolean);
}

/**
 * Inspects timestamped speech cues to produce a non-destructive Edit Decision List (DEAD / FILLER / REPEAT).
 */
export function analyzeTranscriptEdl(
  cues: SubtitleCue[],
  gapFloorSec = 0.45
): EdlAnalysisReport {
  if (cues.length === 0) {
    return {
      inputDurationSec: 0,
      cueCount: 0,
      gapFloorSec,
      cuts: [],
      totalRemovedSec: 0,
      projectedOutputSec: 0,
      reductionPercent: 0,
    };
  }

  const sorted = [...cues].sort((a, b) => a.startMs - b.startMs);
  const inputDurationSec = Number((sorted[sorted.length - 1]!.endMs / 1000).toFixed(3));
  const cuts: EdlCut[] = [];

  for (let i = 0; i < sorted.length; i++) {
    const cue = sorted[i]!;
    const s = cue.startMs / 1000;
    const e = cue.endMs / 1000;
    const text = cue.text.trim();
    const isFiller = FILLER_ONLY_REGEX.test(text);

    if (isFiller) {
      cuts.push({
        kind: 'FILLER',
        startSec: Number(s.toFixed(3)),
        endSec: Number(e.toFixed(3)),
        durationSec: Number(Math.max(0, e - s).toFixed(3)),
        why: text.slice(0, 48),
      });
    }

    if (i > 0) {
      const prevEndSec = sorted[i - 1]!.endMs / 1000;
      const gap = s - prevEndSec;
      if (gap > gapFloorSec) {
        const keep = gapFloorSec / 2;
        const cutStart = Number((prevEndSec + keep).toFixed(3));
        const cutEnd = Number((s - keep).toFixed(3));
        if (cutEnd > cutStart) {
          cuts.push({
            kind: 'DEAD',
            startSec: cutStart,
            endSec: cutEnd,
            durationSec: Number((cutEnd - cutStart).toFixed(3)),
            why: `${gap.toFixed(2)}s gap`,
          });
        }
      }
    }

    // Compare against last non-filler speech cue (catches restarts separated by filler cues)
    if (text && !isFiller) {
      let j = i - 1;
      while (j >= 0 && (FILLER_ONLY_REGEX.test(sorted[j]!.text.trim()) || !sorted[j]!.text.trim())) {
        j--;
      }
      if (j >= 0) {
        const prevWords = normalizeSpeechWords(sorted[j]!.text).slice(0, 5);
        const currWords = normalizeSpeechWords(text).slice(0, 5);
        if (
          prevWords.length >= 3 &&
          currWords.length >= 3 &&
          prevWords.every((w, idx) => w === currWords[idx])
        ) {
          const ps = sorted[j]!.startMs / 1000;
          const pe = sorted[j]!.endMs / 1000;
          cuts.push({
            kind: 'REPEAT',
            startSec: Number(ps.toFixed(3)),
            endSec: Number(pe.toFixed(3)),
            durationSec: Number(Math.max(0, pe - ps).toFixed(3)),
            why: `restart of "${prevWords.join(' ')}"`,
          });
        }
      }
    }
  }

  cuts.sort((a, b) => a.startSec - b.startSec);
  const totalRemovedSec = Number(cuts.reduce((acc, c) => acc + c.durationSec, 0).toFixed(3));
  const projectedOutputSec = Number(Math.max(0, inputDurationSec - totalRemovedSec).toFixed(3));
  const reductionPercent =
    inputDurationSec > 0 ? Number(((totalRemovedSec / inputDurationSec) * 100).toFixed(1)) : 0;

  return {
    inputDurationSec,
    cueCount: sorted.length,
    gapFloorSec,
    cuts,
    totalRemovedSec,
    projectedOutputSec,
    reductionPercent,
  };
}

export interface SilenceTrimResult {
  trimmed: boolean;
  outputPath: string;
  originalDurationMs: number;
  trimmedDurationMs: number;
  removedIntervals: Array<{ startSec: number; endSec: number }>;
}

/**
 * Inspects a narration WAV with FFmpeg `silencedetect` and tightens over-long internal dead air
 * (> maxGapSec) cleanly down to `keepGapSec` without speed-stretching or cutting speech words.
 */
export async function trimDeadAirFromWav(params: {
  ffmpegPath: string;
  ffprobePath: string;
  inputWavPath: string;
  outputWavPath: string;
  silenceDbThreshold?: number;
  minDetectSilenceSec?: number;
  keepGapSec?: number;
}): Promise<SilenceTrimResult> {
  const {
    ffmpegPath,
    ffprobePath,
    inputWavPath,
    outputWavPath,
    silenceDbThreshold = -42,
    minDetectSilenceSec = 0.42,
    keepGapSec = 0.16,
  } = params;

  await mkdir(path.dirname(outputWavPath), { recursive: true });

  const probe = await runBinary(ffprobePath, [
    '-v',
    'error',
    '-show_entries',
    'format=duration',
    '-of',
    'default=nw=1:nk=1',
    inputWavPath,
  ]);
  const originalDurationSec = Math.max(0.1, Number(probe.stdout.trim()) || 0.1);
  const originalDurationMs = Math.round(originalDurationSec * 1000);

  const detect = await runBinary(ffmpegPath, [
    '-i',
    inputWavPath,
    '-af',
    `silencedetect=noise=${silenceDbThreshold}dB:d=${minDetectSilenceSec}`,
    '-f',
    'null',
    '-',
  ]);

  const starts = [...detect.stderr.matchAll(/silence_start:\s*(\d+(?:\.\d+)?)/g)].map((m) => Number(m[1]));
  const ends = [...detect.stderr.matchAll(/silence_end:\s*(\d+(?:\.\d+)?)/g)].map((m) => Number(m[1]));

  const cutOut: Array<{ startSec: number; endSec: number }> = [];
  for (let i = 0; i < starts.length; i++) {
    const s = starts[i]!;
    const e = ends[i] ?? originalDurationSec;
    if (e - s <= minDetectSilenceSec) continue;
    const isLeading = s <= 0.05;
    const isTrailing = e >= originalDurationSec - 0.05;
    const padStart = isLeading ? 0.03 : keepGapSec / 2;
    const padEnd = isTrailing ? 0.05 : keepGapSec / 2;
    const trimStart = Number((s + padStart).toFixed(3));
    const trimEnd = Number((e - padEnd).toFixed(3));
    if (trimEnd - trimStart >= 0.08) {
      cutOut.push({ startSec: trimStart, endSec: trimEnd });
    }
  }

  if (cutOut.length === 0) {
    if (path.resolve(inputWavPath) !== path.resolve(outputWavPath)) {
      await copyFile(inputWavPath, outputWavPath);
    }
    return {
      trimmed: false,
      outputPath: outputWavPath,
      originalDurationMs,
      trimmedDurationMs: originalDurationMs,
      removedIntervals: [],
    };
  }

  // Convert cut intervals into keep intervals
  const keepSpans: Array<{ start: number; end: number }> = [];
  let cursor = 0;
  for (const cut of cutOut) {
    if (cut.startSec > cursor + 0.02) {
      keepSpans.push({ start: cursor, end: cut.startSec });
    }
    cursor = Math.max(cursor, cut.endSec);
  }
  if (originalDurationSec > cursor + 0.02) {
    keepSpans.push({ start: cursor, end: originalDurationSec });
  }

  if (keepSpans.length === 0) {
    if (path.resolve(inputWavPath) !== path.resolve(outputWavPath)) {
      await copyFile(inputWavPath, outputWavPath);
    }
    return {
      trimmed: false,
      outputPath: outputWavPath,
      originalDurationMs,
      trimmedDurationMs: originalDurationMs,
      removedIntervals: [],
    };
  }

  const filterParts = keepSpans.map(
    (span, idx) =>
      `[0:a]atrim=start=${span.start.toFixed(3)}:end=${span.end.toFixed(3)},asetpts=PTS-STARTPTS[a${idx}]`
  );
  const concatInputs = keepSpans.map((_, idx) => `[a${idx}]`).join('');
  const filterGraph = `${filterParts.join(';')};${concatInputs}concat=n=${keepSpans.length}:v=0:a=1[outa]`;

  const trimRes = await runBinary(ffmpegPath, [
    '-y',
    '-i',
    inputWavPath,
    '-filter_complex',
    filterGraph,
    '-map',
    '[outa]',
    '-c:a',
    'pcm_s16le',
    outputWavPath,
  ]);
  if (trimRes.exitCode !== 0) {
    throw new Error(`FFmpeg dead-air audio trim failed: ${trimRes.stderr.slice(-400)}`);
  }

  const outStat = await stat(outputWavPath);
  if (outStat.size < 100) {
    throw new Error(`Trimmed WAV file unexpectedly small (${outStat.size} bytes)`);
  }

  const outProbe = await runBinary(ffprobePath, [
    '-v',
    'error',
    '-show_entries',
    'format=duration',
    '-of',
    'default=nw=1:nk=1',
    outputWavPath,
  ]);
  const trimmedDurationMs = Math.round((Number(outProbe.stdout.trim()) || 0) * 1000);

  return {
    trimmed: true,
    outputPath: outputWavPath,
    originalDurationMs,
    trimmedDurationMs,
    removedIntervals: cutOut,
  };
}
