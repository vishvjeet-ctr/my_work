import { existsSync } from 'node:fs';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { KokoroTTSAdapter, isKokoroModelCached } from '../src/adapters/tts/kokoro/kokoroTts.js';
import { loadEnv } from '../src/config/env.js';
import { generateVoiceovers } from '../src/pipeline/voiceGenerator.js';
import { Scene } from '../src/types/pipeline.js';
import { resolveMediaBinaries } from '../src/utils/binaryPaths.js';
import { runBinary } from '../src/utils/processRunner.js';
import { UsageTracker } from '../src/utils/usageTracker.js';

describe('Kokoro TTS Real Local Model Integration', () => {
  const env = loadEnv();
  const absCacheDir = path.resolve(env.KOKORO_CACHE_DIR);
  let tempDir = '';

  afterAll(async () => {
    if (tempDir) {
      await rm(tempDir, { recursive: true, force: true });
    }
  });

  it('loads cached Kokoro model, validates voices, and generates real speech across voices and scenes', async () => {
    expect(isKokoroModelCached(absCacheDir, env.KOKORO_MODEL_ID, env.KOKORO_DTYPE)).toBe(true);

    tempDir = await mkdtemp(path.join(os.tmpdir(), 'kokoro-test-'));
    const tracker = new UsageTracker(env.MAX_JOB_COST_USD);
    const kokoro = new KokoroTTSAdapter(
      {
        modelId: env.KOKORO_MODEL_ID,
        dtype: env.KOKORO_DTYPE,
        device: env.KOKORO_DEVICE,
        cacheDir: absCacheDir,
        allowRemoteDownload: false,
      },
      tracker
    );

    // Singleton reuse check
    const m1 = await kokoro.getModelInstance();
    const m2 = await kokoro.getModelInstance();
    expect(m1).toBe(m2);

    const voices = await kokoro.listAvailableVoices();
    expect(voices).toContain('am_michael');
    expect(voices).toContain('af_bella');

    // Invalid voice rejection
    await expect(
      kokoro.synthesizeText('Hello world', { voice: 'invalid_voice_999', stage: 'voice_invalid' })
    ).rejects.toThrow(/Invalid Kokoro voice/);

    // Default voice am_michael synthesis + ffprobe check
    const { ffprobePath } = resolveMediaBinaries(env);
    const resMichael = await kokoro.synthesizeText(
      'This is Kokoro speaking with the default Michael voice.',
      { voice: 'am_michael', stage: 'test_michael' }
    );
    expect(resMichael.sampleRateHz).toBe(24000);
    expect(resMichael.durationMs).toBeGreaterThan(1000);
    const michaelWav = path.join(tempDir, 'michael.wav');
    await writeFile(michaelWav, resMichael.audioBuffer);
    expect(existsSync(michaelWav)).toBe(true);

    const probe = await runBinary(ffprobePath, ['-v', 'error', '-show_streams', michaelWav]);
    expect(probe.exitCode).toBe(0);
    expect(probe.stdout).toContain('codec_type=audio');

    // Different voice selection (af_bella)
    const resBella = await kokoro.synthesizeText(
      'And this is a second distinct voice running completely offline.',
      { voice: 'af_bella', stage: 'test_bella' }
    );
    expect(resBella.durationMs).toBeGreaterThan(1000);
    expect(resBella.voiceUsed).toBe('af_bella');

    // Scene-level generation
    const scenes: Scene[] = [
      {
        sceneId: 'scene_001',
        sceneIndex: 0,
        narrationText: 'Scene one introduces the automated video pipeline.',
        subtitleText: 'Scene one introduces the automated video pipeline.',
        visualDescription: 'Intro graphic',
        visualStrategy: 'local_sample',
        onScreenText: 'Scene 1',
        stockSearchQuery: 'studio',
        aiImagePrompt: 'diagram',
        isRealisticDepiction: false,
        animationType: 'ken_burns_in',
        transitionType: 'crossfade',
        estimatedDurationMs: 3000,
        assetRequirements: ['16:9'],
      },
      {
        sceneId: 'scene_002',
        sceneIndex: 1,
        narrationText: 'Scene two confirms timing and quality checks before export.',
        subtitleText: 'Scene two confirms timing and quality checks before export.',
        visualDescription: 'QA graphic',
        visualStrategy: 'local_sample',
        onScreenText: 'Scene 2',
        stockSearchQuery: 'code',
        aiImagePrompt: 'diagram',
        isRealisticDepiction: false,
        animationType: 'ken_burns_out',
        transitionType: 'crossfade',
        estimatedDurationMs: 3500,
        assetRequirements: ['16:9'],
      },
    ];

    const voiceOut = await generateVoiceovers(kokoro, scenes, path.join(tempDir, 'scenes'), ffprobePath, {
      voice: 'am_michael',
      introOffsetMs: 2000,
    });
    expect(voiceOut.assets).toHaveLength(2);
    expect(voiceOut.totalNarrationDurationMs).toBeGreaterThan(3000);
    expect(voiceOut.subtitleCues.length).toBeGreaterThanOrEqual(2);
    expect(tracker.getTotalCostUsd()).toBe(0);
  }, 120_000);
});
