import { describe, expect, it } from 'vitest';
import { calculateFluxSchnellCost } from '../src/adapters/image/falFlux.js';
import { MockLLMAdapter, MockSearchAdapter } from '../src/adapters/mock/mockProviders.js';
import { chunkNarrationText } from '../src/adapters/tts/kokoro/kokoroTts.js';
import { assertLiveEnv, loadEnv } from '../src/config/env.js';
import {
  compileAttributionCredits,
  evaluateSyntheticMediaDisclosure,
} from '../src/pipeline/creditsAndDisclosure.js';
import { runFactCheck } from '../src/pipeline/factChecker.js';
import { generateScript } from '../src/pipeline/scriptwriter.js';
import {
  buildDurationProportionalCues,
  formatAssDocument,
  validateSubtitleCues,
} from '../src/pipeline/subtitles.js';
import { AssetRecord, SceneAssetBinding } from '../src/types/pipeline.js';
import { UsageTracker } from '../src/utils/usageTracker.js';

describe('Phase 1 Unit Tests', () => {
  it('validates env without requiring GOOGLE_APPLICATION_CREDENTIALS and rejects live mode missing Gemini/Tavily', () => {
    const mockEnv = loadEnv({ PIPELINE_MODE: 'mock', ENABLE_IMAGE_GENERATION: 'false' });
    expect(mockEnv.TTS_PROVIDER).toBe('kokoro');
    expect(mockEnv.KOKORO_VOICE).toBe('am_michael');
    expect(mockEnv.ENABLE_IMAGE_GENERATION).toBe(false);

    const liveMissing = loadEnv({ PIPELINE_MODE: 'live', GEMINI_API_KEY: '', TAVILY_API_KEY: '' });
    expect(() => assertLiveEnv(liveMissing)).toThrow(/GEMINI_API_KEY/);
  });

  it('generates mock script and verifies claims via mock fact-checker', async () => {
    const tracker = new UsageTracker(2.0);
    const llm = new MockLLMAdapter(tracker);
    const search = new MockSearchAdapter(tracker);

    const script = await generateScript(llm, {
      topic: 'How Automated Video Factories Work',
      audience: 'engineers',
      language: 'en',
      targetDurationSec: 90,
      narrationStyle: 'documentary',
    });
    expect(script.hook.length).toBeGreaterThan(10);
    expect(script.chapters.length).toBeGreaterThanOrEqual(1);

    const report = await runFactCheck(llm, search, script, 'mock');
    expect(report.mode).toBe('mock');
    expect(report.passed).toBe(true);
    expect(report.checkedCount).toBeGreaterThan(0);
  });

  it('chunks long narration safely for Kokoro without breaking words', () => {
    const longText = Array.from({ length: 15 }, (_, i) => `Sentence number ${i + 1} explains reliable systems clearly.`).join(' ');
    const chunks = chunkNarrationText(longText, 200);
    expect(chunks.length).toBeGreaterThan(2);
    for (const c of chunks) {
      expect(c.length).toBeLessThanOrEqual(200);
    }
  });

  it('builds duration-proportional ASS subtitles strictly inside audio bounds', () => {
    const cues = buildDurationProportionalCues(
      'First sentence explains the core workflow. Second sentence covers automated checks cleanly.',
      6000,
      2000,
      1
    );
    expect(cues.length).toBeGreaterThanOrEqual(2);
    expect(validateSubtitleCues(cues, 2000, 6000).valid).toBe(true);

    const ass = formatAssDocument(cues, {
      introTitle: 'Test Title',
      introDurationMs: 2000,
      outroText: 'Subscribe',
      outroStartMs: 8000,
      outroDurationMs: 2000,
    });
    expect(ass).toContain('Dialogue: 0,0:00:00.00,0:00:02.00,CardTitle');
    expect(ass).toContain('Dialogue: 0,0:00:02.00');
  });

  it('computes fal.ai FLUX Schnell megapixel pricing accurately', () => {
    expect(calculateFluxSchnellCost(1280, 720)).toEqual({ megapixelsBilled: 1, costUsd: 0.003 });
    expect(calculateFluxSchnellCost(1920, 1080)).toEqual({ megapixelsBilled: 3, costUsd: 0.009 });
  });

  it('distinguishes illustrative AI visuals from realistic synthetic media and deduplicates Pexels credits', () => {
    const illustrative: AssetRecord = {
      id: 'a1',
      assetType: 'ai_image',
      sourceType: 'ai_generated',
      provider: 'fal_flux_schnell',
      licenseType: 'Commercial AI Output',
      attributionRequired: false,
      isAiGenerated: true,
      isRealistic: false,
      requiresDisclosure: false,
      localPath: '/tmp/a1.png',
      checksumSha256: '1',
    };
    const pexels: AssetRecord = {
      id: 'a2',
      assetType: 'stock_video',
      sourceType: 'stock_pexels',
      provider: 'pexels',
      sourceUrl: 'https://www.pexels.com/video/42/',
      creatorName: 'Alex',
      licenseType: 'Pexels License',
      attributionRequired: true,
      requiredCreditText: 'Video by Alex on Pexels (https://www.pexels.com/video/42/)',
      isAiGenerated: false,
      isRealistic: false,
      requiresDisclosure: false,
      localPath: '/tmp/a2.mp4',
      checksumSha256: '2',
    };

    const bindings: SceneAssetBinding[] = [
      { sceneIndex: 0, assetId: 'a1', role: 'primary_visual', sortOrder: 0, clipStartMs: 0, clipDurationMs: 3000 },
      { sceneIndex: 1, assetId: 'a2', role: 'primary_visual', sortOrder: 0, clipStartMs: 0, clipDurationMs: 3000 },
      { sceneIndex: 2, assetId: 'a2', role: 'primary_visual', sortOrder: 0, clipStartMs: 0, clipDurationMs: 3000 },
    ];

    expect(evaluateSyntheticMediaDisclosure([illustrative, pexels], bindings).suggestedContainsSyntheticMedia).toBe(false);
    const credits = compileAttributionCredits([illustrative, pexels], bindings);
    expect(credits.match(/Alex/g)?.length).toBe(1);
  });

  it('enforces budget circuit breaker before exceeding MAX_JOB_COST_USD', () => {
    const tracker = new UsageTracker(0.5);
    tracker.record({
      stage: 'script',
      provider: 'gemini',
      operation: 'gen',
      unitType: 'tokens',
      inputUnits: 1000,
      outputUnits: 500,
      estimatedCostUsd: 0.45,
      isRetry: false,
      isMock: false,
    });
    expect(() => tracker.assertBudgetAvailable(0.1)).toThrow(/Budget circuit breaker/);
  });
});
