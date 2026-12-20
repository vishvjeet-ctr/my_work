import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { runPhase1Proof } from '../src/cli/runOnce.js';
import { QAReportSchema } from '../src/types/pipeline.js';

describe('Phase 1 Full End-to-End Pipeline (Mock Mode + Real Kokoro TTS + Real FFmpeg)', () => {
  let tempOutputs = '';

  afterAll(async () => {
    if (tempOutputs) {
      await rm(tempOutputs, { recursive: true, force: true });
    }
  });

  it('produces a complete playable 1920x1080 MP4 with real Kokoro speech, ASS subtitles, thumbnail, and passing QA', async () => {
    tempOutputs = await mkdtemp(path.join(os.tmpdir(), 'yt-factory-e2e-'));

    const result = await runPhase1Proof(
      {
        topic: 'How Reliable Video Factories Turn Ideas Into Videos',
        goal: 'Demonstrate end-to-end automated production with local Kokoro TTS',
        audience: 'developers and creators',
        language: 'en',
        targetDurationSec: 45,
        narrationStyle: 'clear documentary',
      },
      {
        runId: 'e2e_test_run',
        outputsRoot: tempOutputs,
        envOverrides: { PIPELINE_MODE: 'mock' },
      }
    );

    expect(result.ttsProviderUsed).toBe('kokoro');
    expect(result.totalCostUsd).toBe(0);
    expect(result.qaPassed).toBe(true);
    expect(existsSync(result.masterPath)).toBe(true);
    expect(existsSync(result.previewPath)).toBe(true);
    expect(existsSync(result.thumbnailPath)).toBe(true);
    expect(existsSync(result.subtitlesPath)).toBe(true);

    const qaRaw = JSON.parse(await readFile(result.qaReportPath, 'utf8')) as unknown;
    const qa = QAReportSchema.parse(qaRaw);
    expect(qa.passed).toBe(true);
    expect(qa.masterWidth).toBe(1920);
    expect(qa.masterHeight).toBe(1080);
    expect(qa.blackFrameSegments).toBe(0);
    expect(qa.maxVolumeDb).not.toBeNull();
    expect(qa.maxVolumeDb!).toBeGreaterThan(-45);
  }, 360_000);
});
