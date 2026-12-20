import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { createToneWavBuffer } from '../src/adapters/mock/mockProviders.js';
import { loadEnv } from '../src/config/env.js';
import { analyzeTranscriptEdl, trimDeadAirFromWav } from '../src/intelligence/editDecisionList.js';
import { buildDurationProportionalCues } from '../src/pipeline/subtitles.js';
import { resolveMediaBinaries } from '../src/utils/binaryPaths.js';
import { runBinary } from '../src/utils/processRunner.js';

const tempDirs: string[] = [];

afterAll(async () => {
  for (const dir of tempDirs) {
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
});

describe('Stage 6 — Voice EDL & Caption Intelligence', () => {
  it('detects DEAD air, FILLER cues, and REPEAT restarts across filler cues cleanly', () => {
    const edl = analyzeTranscriptEdl(
      [
        { index: 1, startMs: 0, endMs: 1400, text: 'AI agents loop forever when' },
        { index: 2, startMs: 1500, endMs: 1850, text: 'um' },
        { index: 3, startMs: 1950, endMs: 3600, text: 'AI agents loop forever when locks fail' },
        { index: 4, startMs: 4700, endMs: 6200, text: 'One database lease prevents double charges.' },
      ],
      0.45
    );

    const kinds = edl.cuts.map((c) => c.kind);
    expect(kinds).toContain('FILLER');
    expect(kinds).toContain('REPEAT');
    expect(kinds).toContain('DEAD');
    expect(edl.totalRemovedSec).toBeGreaterThan(1.5);
    expect(edl.projectedOutputSec).toBeLessThan(edl.inputDurationSec);
  });

  it('trims internal dead-air silence from WAV audio with FFmpeg while preserving speech spans', async () => {
    const env = loadEnv({ PIPELINE_MODE: 'mock' });
    const { ffmpegPath, ffprobePath } = resolveMediaBinaries(env);
    const dir = await mkdtemp(path.join(os.tmpdir(), 'ytf-stage6-edl-'));
    tempDirs.push(dir);

    // Build WAV: 1.0s tone + 1.0s digital silence + 1.0s tone = 3.0s total
    const speechA = path.join(dir, 'speech_a.wav');
    const silence = path.join(dir, 'silence.wav');
    const speechB = path.join(dir, 'speech_b.wav');
    const joinedWav = path.join(dir, 'joined.wav');
    const trimmedWav = path.join(dir, 'trimmed.wav');

    await writeFile(speechA, createToneWavBuffer(1000, 320));
    await writeFile(speechB, createToneWavBuffer(1000, 440));
    const genSil = await runBinary(ffmpegPath, [
      '-y',
      '-f',
      'lavfi',
      '-i',
      'anullsrc=r=24000:cl=mono:d=1.0',
      '-c:a',
      'pcm_s16le',
      silence,
    ]);
    expect(genSil.exitCode).toBe(0);

    const concat = await runBinary(ffmpegPath, [
      '-y',
      '-i',
      speechA,
      '-i',
      silence,
      '-i',
      speechB,
      '-filter_complex',
      '[0:a][1:a][2:a]concat=n=3:v=0:a=1[outa]',
      '-map',
      '[outa]',
      '-c:a',
      'pcm_s16le',
      joinedWav,
    ]);
    expect(concat.exitCode).toBe(0);

    const trimmed = await trimDeadAirFromWav({
      ffmpegPath,
      ffprobePath,
      inputWavPath: joinedWav,
      outputWavPath: trimmedWav,
    });

    expect(trimmed.trimmed).toBe(true);
    expect(trimmed.originalDurationMs).toBeGreaterThanOrEqual(2900);
    expect(trimmed.trimmedDurationMs).toBeLessThan(2400);
    expect(trimmed.trimmedDurationMs).toBeGreaterThanOrEqual(1900);
    expect(trimmed.removedIntervals.length).toBeGreaterThanOrEqual(1);
  });

  it('splits vertical Shorts captions into punchy <=4-word mobile phrases inside scene bounds', () => {
    const cues = buildDurationProportionalCues(
      'Every duplicate retry drains real money unless database leases guard your queue.',
      5000,
      0,
      1,
      4
    );
    expect(cues.length).toBeGreaterThanOrEqual(3);
    for (const c of cues) {
      expect(c.text.split(/\s+/).length).toBeLessThanOrEqual(4);
    }
    expect(cues[cues.length - 1]!.endMs).toBe(5000);
  });
});
