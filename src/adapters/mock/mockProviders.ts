import { deflateSync } from 'node:zlib';
import { z } from 'zod';
import {
  ImageGenAdapter,
  ImageGenOptions,
  ImageGenResult,
  LLMAdapter,
  LLMGenerateOptions,
  SearchAdapter,
  StockMediaAdapter,
  StockMediaCandidate,
  TTSAdapter,
  TTSSynthesisResult,
  WebSearchResult,
} from '../interfaces.js';
import { UsageTracker } from '../../utils/usageTracker.js';

function crc32(buf: Buffer): number {
  let crc = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    crc ^= buf[i]!;
    for (let j = 0; j < 8; j++) {
      crc = crc & 1 ? (crc >>> 1) ^ 0xedb88320 : crc >>> 1;
    }
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function makePngChunk(type: string, data: Buffer): Buffer {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const typeBuf = Buffer.from(type, 'ascii');
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([len, typeBuf, data, crcBuf]);
}

/**
 * Generates a valid gradient RGB PNG buffer in pure Node.js for local sample/mock assets.
 */
export function createSolidPngBuffer(
  width: number,
  height: number,
  rgb: [number, number, number]
): Buffer {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 2;

  const rowStride = 1 + width * 3;
  const raw = Buffer.alloc(rowStride * height);
  for (let y = 0; y < height; y++) {
    const rowStart = y * rowStride;
    raw[rowStart] = 0;
    const shade = Math.floor((y / height) * 45);
    const r = Math.min(255, rgb[0] + shade);
    const g = Math.min(255, rgb[1] + shade);
    const b = Math.min(255, rgb[2] + shade);
    for (let x = 0; x < width; x++) {
      const px = rowStart + 1 + x * 3;
      raw[px] = r;
      raw[px + 1] = g;
      raw[px + 2] = b;
    }
  }

  const idat = deflateSync(raw, { level: 1 });
  const signature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  return Buffer.concat([
    signature,
    makePngChunk('IHDR', ihdr),
    makePngChunk('IDAT', idat),
    makePngChunk('IEND', Buffer.alloc(0)),
  ]);
}

/**
 * Generates a valid 24 kHz 16-bit mono PCM WAV buffer with a soft tone (strictly labeled mock fallback).
 */
export function createToneWavBuffer(durationMs: number, freqHz = 220): Buffer {
  const sampleRate = 24000;
  const numChannels = 1;
  const bitsPerSample = 16;
  const numSamples = Math.max(1, Math.floor((sampleRate * durationMs) / 1000));
  const dataSize = numSamples * numChannels * (bitsPerSample / 8);
  const buffer = Buffer.alloc(44 + dataSize);

  buffer.write('RIFF', 0);
  buffer.writeUInt32LE(36 + dataSize, 4);
  buffer.write('WAVE', 8);
  buffer.write('fmt ', 12);
  buffer.writeUInt32LE(16, 16);
  buffer.writeUInt16LE(1, 20);
  buffer.writeUInt16LE(numChannels, 22);
  buffer.writeUInt32LE(sampleRate, 24);
  buffer.writeUInt32LE(sampleRate * numChannels * (bitsPerSample / 8), 28);
  buffer.writeUInt16LE(numChannels * (bitsPerSample / 8), 32);
  buffer.writeUInt16LE(bitsPerSample, 34);
  buffer.write('data', 36);
  buffer.writeUInt32LE(dataSize, 40);

  const amplitude = 5000;
  for (let i = 0; i < numSamples; i++) {
    const sample = Math.round(amplitude * Math.sin((2 * Math.PI * freqHz * i) / sampleRate));
    buffer.writeInt16LE(sample, 44 + i * 2);
  }
  return buffer;
}

export class MockLLMAdapter implements LLMAdapter {
  readonly providerName = 'mock_llm';
  constructor(private readonly usageTracker: UsageTracker) {}

  async generateStructured<T>(
    prompt: string,
    schema: z.ZodType<T, z.ZodTypeDef, unknown>,
    options: LLMGenerateOptions
  ): Promise<T> {
    this.usageTracker.record({
      stage: options.stage,
      provider: this.providerName,
      operation: 'generateStructured',
      unitType: 'tokens',
      inputUnits: 500,
      outputUnits: 300,
      estimatedCostUsd: 0,
      isRetry: options.isRetry ?? false,
      isMock: true,
    });

    if (options.stage === 'creative_qa' || options.stage === 'story_creative_qa') {
      return schema.parse({
        hook: 8,
        visualRelevance: 8,
        motionQuality: 8,
        typography: 8,
        captionReadability: 9,
        sceneContinuity: 8,
        storytelling: 8,
        mobileComposition: 9,
        ending: 8,
        overallScore: 8.2,
        passed: true,
        defects: [],
        recommendations: ['Maintain crisp contrast on lower captions and upper hook callouts.'],
      });
    }

    if (options.stage === 'story_continuity_qa') {
      return schema.parse({
        passed: true,
        connectedArcScore: 8.5,
        characterConsistencyScore: 8.8,
        hookStrengthScore: 8.4,
        episode5ResolutionScore: 8.7,
        defects: [],
        summary: '[MOCK] All 5 episodes preserve character identities and resolve the central conflict in Episode 5.',
      });
    }

    if (options.stage === 'hook_engine') {
      return schema.parse({
        hooks: [
          {
            formulaId: 'the-mistake',
            hookText: 'Stop shipping AI queues without idempotent workers or your cloud bill will double silently.',
            rationale: 'Calls out a concrete production error directly.',
          },
          {
            formulaId: 'the-statistic',
            hookText: 'Over 40% of failed background jobs retry twice when state transitions lack fencing.',
            rationale: 'Anchors urgency on a concrete architectural failure mode.',
          },
          {
            formulaId: 'the-warning',
            hookText: 'Before you run another async agent, check this single database lock.',
            rationale: 'Frames immediate operational risk.',
          },
          {
            formulaId: 'contrarian-flip',
            hookText: 'Everyone adds more retries, but retries without deduplication cause cascading outages.',
            rationale: 'Challenges a common backend assumption.',
          },
          {
            formulaId: 'the-reveal',
            hookText: 'Here is the exact two-table outbox pattern that stops duplicate worker runs.',
            rationale: 'Promises an explicit technical architecture reveal.',
          },
        ],
      });
    }

    if (options.stage === 'scriptwriter') {
      const hook = 'Most automated channels fail before minute one because they rush visuals without verifying the story.';
      const introduction = 'Today we break down how a deterministic video factory turns one verified topic into a finished render.';
      const ch1 = 'First, solid scripts combine grounded research with clear transitions so viewers stay engaged across every chapter.';
      const ch2 = 'Second, local voice synthesis paired with scene-timed captions keeps production reliable and affordable.';
      const conclusion = 'When every stage validates its output before moving forward, quality becomes repeatable.';
      const cta = 'Subscribe for the next breakdown on building production automation systems.';

      return schema.parse({
        workingTitle: 'How Reliable Video Factories Actually Work',
        descriptionSummary: 'Mock script: an architectural walkthrough of turning verified research into a rendered 1080p video.',
        tags: ['automation', 'video engineering', 'kokoro tts', 'ffmpeg', 'youtube'],
        hook,
        introduction,
        chapters: [
          {
            title: 'Grounded Scripting Beats Hype',
            narration: ch1,
            transitionNote: 'Transition from foundation to audio/visual assembly',
            keyClaims: ['Structured pacing improves viewer comprehension.'],
          },
          {
            title: 'Local Voice & Timed Captions',
            narration: ch2,
            transitionNote: 'Transition into final conclusion',
            keyClaims: ['Consistent audio loudness prevents jarring volume shifts.'],
          },
        ],
        conclusion,
        cta,
        fullNarrationText: `${hook} ${introduction} ${ch1} ${ch2} ${conclusion} ${cta}`,
      });
    }

    if (options.stage === 'fact_checker_extract') {
      return schema.parse({
        claims: [
          'Structured pacing improves viewer comprehension.',
          'Consistent audio loudness prevents jarring volume shifts.',
        ],
      });
    }

    if (options.stage === 'fact_checker_verify') {
      const claimsMatch = /CLAIMS_AND_SNIPPETS:\s*(\[[\s\S]+\])/i.exec(prompt);
      let claims: string[] = ['Structured pacing improves viewer comprehension.'];
      if (claimsMatch?.[1]) {
        try {
          const parsed = JSON.parse(claimsMatch[1].split('\n\nRules:')[0] ?? '[]') as Array<{ claim?: string }>;
          if (Array.isArray(parsed) && parsed.length > 0) {
            claims = parsed.map((p) => p.claim ?? 'Claim');
          }
        } catch {
          // fallback
        }
      }
      return schema.parse({
        results: claims.map((claim) => ({
          claim,
          verdict: 'verified',
          evidenceSummary: '[MOCK] Verified against deterministic offline multimedia reference fixture.',
        })),
      });
    }

    if (options.stage === 'storyboarder') {
      const sliceMatches = [...prompt.matchAll(/^Scene\s+(\d+):/gm)];
      const count = Math.max(1, sliceMatches.length);
      const sceneVisuals = Array.from({ length: count }, (_, idx) => ({
        sceneIndex: idx,
        visualDescription: `[MOCK] Clean editorial scene ${idx + 1}`,
        onScreenText: `Part ${idx + 1}`,
        stockSearchQuery: 'modern workspace technology',
        aiImagePrompt: `Clean flat vector technical diagram representing step ${idx + 1}`,
        animationType: idx % 2 === 0 ? 'ken_burns_in' : 'ken_burns_out',
        transitionType: idx === 0 ? 'cut' : 'crossfade',
      }));

      return schema.parse({
        sceneVisuals,
        thumbnailPrompt: 'Clean minimalist bold graphic illustration of a modular video factory diagram',
        thumbnailTextOverlay: 'BUILT TO LAST',
        thumbnailIsRealistic: false,
      });
    }

    if (options.stage === 'trend_researcher') {
      return schema.parse({
        candidates: [
          {
            topic: 'How Idempotent AI Workflows Prevent Duplicate Cloud Bills',
            goal: 'Show concrete architectural fixes competitors miss in production AI demos',
            audience: 'software engineers and AI builders',
            narrationStyle: 'crisp, high-retention systems explainer',
            hookIdea:
              'One retried webhook can trigger two LLM calls and two cloud uploads unless every stage is idempotent.',
            contentGap:
              'Related YouTube videos show basic queues but omit transactional outbox fencing and upload reconciliation.',
            audienceDemand: 88,
            competitionGap: 84,
            originality: 90,
            retentionPotential: 86,
            researchFeasibility: 92,
            basedOnYoutubeVideoIds: ['mock_yt_001', 'mock_yt_002'],
          },
          {
            topic: 'Designing Deterministic Video Quality Gates With FFprobe',
            goal: 'Practical breakdown of catching black frames and audio loudness bugs before upload',
            audience: 'automation developers',
            narrationStyle: 'direct, practical engineering breakdown',
            hookIdea: 'A zero exit code from FFmpeg does not mean your video actually has audio or clean frames.',
            contentGap: 'Most YouTube tutorials stop after rendering and never automate blackdetect or LUFS checks.',
            audienceDemand: 78,
            competitionGap: 88,
            originality: 87,
            retentionPotential: 80,
            researchFeasibility: 94,
            basedOnYoutubeVideoIds: ['mock_yt_001'],
          },
        ],
      });
    }

    throw new Error(`MockLLMAdapter has no fixture for stage: ${options.stage}`);
  }
}

export class MockSearchAdapter implements SearchAdapter {
  readonly providerName = 'mock_search';
  constructor(private readonly usageTracker: UsageTracker) {}

  async search(
    query: string,
    options: { stage: string; isRetry?: boolean }
  ): Promise<WebSearchResult[]> {
    this.usageTracker.record({
      stage: options.stage,
      provider: this.providerName,
      operation: 'search',
      unitType: 'credits',
      inputUnits: 1,
      outputUnits: 1,
      estimatedCostUsd: 0,
      isRetry: options.isRetry ?? false,
      isMock: true,
    });
    return [
      {
        title: `[MOCK] Verified Reference for: ${query.slice(0, 40)}`,
        url: 'https://example.org/mock-verified-source',
        snippet: '[MOCK] Deterministic offline research snippet.',
      },
    ];
  }
}

/**
 * Strictly-labeled fallback tone TTS used ONLY when explicitly requested in offline tests without Kokoro cache.
 */
export class MockToneTTSAdapter implements TTSAdapter {
  readonly providerName = 'mock_tone_tts';
  constructor(private readonly usageTracker: UsageTracker) {}

  async synthesizeText(
    text: string,
    options: { voice: string; stage: string; isRetry?: boolean }
  ): Promise<TTSSynthesisResult> {
    const wordCount = Math.max(4, text.trim().split(/\s+/).length);
    const durationMs = Math.max(3000, wordCount * 380);
    this.usageTracker.record({
      stage: options.stage,
      provider: this.providerName,
      operation: 'synthesizeText',
      unitType: 'chars',
      inputUnits: text.length,
      outputUnits: durationMs,
      estimatedCostUsd: 0,
      isRetry: options.isRetry ?? false,
      isMock: true,
    });

    return {
      audioBuffer: createToneWavBuffer(durationMs),
      format: 'wav',
      sampleRateHz: 24000,
      durationMs,
      charCount: text.length,
      computeTimeMs: 5,
      voiceUsed: options.voice,
      chunkCount: 1,
      isMockFallback: true,
    };
  }
}

export class MockStockMediaAdapter implements StockMediaAdapter {
  readonly providerName = 'mock_stock';
  constructor(private readonly usageTracker: UsageTracker) {}

  async searchVisuals(
    _query: string,
    options: { orientation: 'landscape' | 'portrait' | 'square'; stage: string; isRetry?: boolean }
  ): Promise<StockMediaCandidate[]> {
    this.usageTracker.record({
      stage: options.stage,
      provider: this.providerName,
      operation: 'searchVisuals',
      unitType: 'requests',
      inputUnits: 1,
      outputUnits: 1,
      estimatedCostUsd: 0,
      isRetry: options.isRetry ?? false,
      isMock: true,
    });

    const isPortrait = options.orientation === 'portrait';
    const w = isPortrait ? 1080 : 1920;
    const h = isPortrait ? 1920 : 1080;
    const pngBase64 = createSolidPngBuffer(w, h, [24, 52, 92]).toString('base64');
    return [
      {
        externalId: 'mock-stock-101',
        mediaType: 'stock_image',
        provider: this.providerName,
        downloadUrl: `data:image/png;base64,${pngBase64}`,
        sourceUrl: 'https://example.org/mock-stock-101',
        creatorName: 'Mock Sample Asset',
        creatorUrl: 'https://example.org',
        width: w,
        height: h,
        licenseType: 'Mock Placeholder License',
        licenseUrl: 'https://example.org/license',
        attributionRequired: false,
      },
    ];
  }
}

export class MockImageGenAdapter implements ImageGenAdapter {
  readonly providerName = 'mock_image_gen';
  constructor(private readonly usageTracker: UsageTracker) {}

  async generateImage(_prompt: string, options: ImageGenOptions): Promise<ImageGenResult> {
    this.usageTracker.record({
      stage: options.stage,
      provider: this.providerName,
      operation: 'generateImage',
      unitType: 'megapixels',
      inputUnits: 1,
      outputUnits: 1,
      estimatedCostUsd: 0,
      isRetry: options.isRetry ?? false,
      isMock: true,
    });

    // Vary color subtly by seed so each character/scene gets distinct deterministic mock artwork
    const seed = options.seed ?? 42;
    const r = 35 + (seed % 70);
    const g = 45 + ((seed * 3) % 70);
    const b = 80 + ((seed * 7) % 90);

    return {
      imageBuffer: createSolidPngBuffer(options.width, options.height, [r, g, b]),
      width: options.width,
      height: options.height,
      megapixelsBilled: Math.max(1, Math.ceil((options.width * options.height) / 1_000_000)),
      costUsd: 0,
      seedUsed: seed,
      referenceUsed: Boolean(options.referenceImageUrls && options.referenceImageUrls.length > 0),
      modelId: 'mock_image_gen',
    };
  }
}
