import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createPipelineAdapters } from '../src/adapters/factory.js';
import {
  CloudflareImageAdapter,
  estimateCloudflareImageNeurons,
} from '../src/adapters/image/cloudflareImage.js';
import { FalFluxSchnellAdapter } from '../src/adapters/image/falFlux.js';
import { GeminiImageAdapter, resolveGeminiAspectRatio } from '../src/adapters/image/geminiImage.js';
import { parseImageBufferDimensions } from '../src/adapters/image/imageUtils.js';
import { GeminiTTSAdapter } from '../src/adapters/tts/gemini/geminiTts.js';
import { encodeFloat32ToWavBuffer } from '../src/adapters/tts/kokoro/kokoroTts.js';
import { FalImageToVideoAdapter } from '../src/adapters/video/falI2v.js';
import { loadEnv } from '../src/config/env.js';
import { buildFfmpeg25dCompositeArgs } from '../src/story/animationEngine.js';
import { validateCachedPngAsset } from '../src/story/visualEngine.js';
import { UsageTracker } from '../src/utils/usageTracker.js';

const PNG_1X1 = Buffer.from(
  '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c63000100000500010d0a2db40000000049454e44ae426082',
  'hex'
);

const tempDirs: string[] = [];

afterEach(async () => {
  vi.restoreAllMocks();
  for (const dir of tempDirs.splice(0, tempDirs.length)) {
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
});

describe('Phase C2 Visual Conditioning, I2V, Cache & Native Hindi TTS', () => {
  it('routes multi-character references to flux-pro/kontext/multi and never silently drops refs', async () => {
    const calls: Array<{ url: string; body: Record<string, unknown> }> = [];
    vi.stubGlobal('fetch', async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (init?.method === 'POST') {
        calls.push({ url, body: JSON.parse(String(init.body)) });
        return new Response(
          JSON.stringify({ images: [{ url: 'https://fal.media/out.png', width: 768, height: 1344 }], seed: 42 }),
          { status: 200, headers: { 'x-fal-request-id': 'req_multi_123' } }
        );
      }
      return new Response(PNG_1X1, { status: 200 });
    });

    const tracker = new UsageTracker(2.0);
    const adapter = new FalFluxSchnellAdapter('fal_test_key', tracker, 'fal_flux_kontext');
    const res = await adapter.generateImage('Aarav and Meera on platform', {
      width: 768,
      height: 1344,
      stage: 'test_multi',
      negativePrompt: 'blurry, extra fingers',
      referenceImageUrls: ['data:image/png;base64,AAA', 'data:image/png;base64,BBB'],
      modelPreference: 'fal_flux_kontext',
    });

    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe('https://fal.run/fal-ai/flux-pro/kontext/multi');
    expect(calls[0]!.body.image_urls).toEqual(['data:image/png;base64,AAA', 'data:image/png;base64,BBB']);
    expect('negative_prompt' in calls[0]!.body).toBe(false);
    expect(res.modelId).toBe('fal-ai/flux-pro/kontext/multi');
    expect(res.referenceCount).toBe(2);
    expect(res.requestId).toBe('req_multi_123');
    expect(res.negativePromptApplied).toBe(false);
  });

  it('routes single reference to flux-pro/kontext and supports Bria background removal', async () => {
    const calls: Array<{ url: string; body: Record<string, unknown> }> = [];
    vi.stubGlobal('fetch', async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (init?.method === 'POST') {
        calls.push({ url, body: JSON.parse(String(init.body)) });
        if (url.includes('bria/background/remove')) {
          return new Response(
            JSON.stringify({ image: { url: 'https://fal.media/fg.png', width: 768, height: 1344 } }),
            { status: 200, headers: { 'x-fal-request-id': 'req_bria_9' } }
          );
        }
        return new Response(
          JSON.stringify({ images: [{ url: 'https://fal.media/single.png', width: 768, height: 1344 }], seed: 7 }),
          { status: 200, headers: { 'x-fal-request-id': 'req_single_8' } }
        );
      }
      return new Response(PNG_1X1, { status: 200 });
    });

    const tracker = new UsageTracker(2.0);
    const adapter = new FalFluxSchnellAdapter('fal_test_key', tracker, 'fal_flux_kontext');
    const single = await adapter.generateImage('Aarav portrait shot', {
      width: 768,
      height: 1344,
      stage: 'test_single',
      referenceImageUrls: ['data:image/png;base64,AAA'],
    });
    expect(calls[0]!.url).toBe('https://fal.run/fal-ai/flux-pro/kontext');
    expect(single.requestId).toBe('req_single_8');

    const cutout = await adapter.removeBackground('data:image/png;base64,SCENE', 'test_cutout');
    expect(calls[1]!.url).toBe('https://fal.run/fal-ai/bria/background/remove');
    expect(cutout.costUsd).toBe(0.018);
    expect(cutout.requestId).toBe('req_bria_9');
  });

  it('passes negative_prompt on Wan I2V and tracks LTX-2.3 fast hero clip cost accurately', async () => {
    const calls: Array<{ url: string; body: Record<string, unknown> }> = [];
    vi.stubGlobal('fetch', async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (init?.method === 'POST') {
        calls.push({ url, body: JSON.parse(String(init.body)) });
        return new Response(
          JSON.stringify({ video: { url: 'https://fal.media/hero.mp4', width: 1080, height: 1920, fps: 25, duration: 6 } }),
          { status: 200, headers: { 'x-fal-request-id': 'req_i2v_77' } }
        );
      }
      return new Response(Buffer.from('fake-mp4-bytes'), { status: 200 });
    });

    const tracker = new UsageTracker(2.0);
    const ltx = new FalImageToVideoAdapter('fal_key', tracker, 'fal-ai/ltx-2.3/image-to-video/fast');
    const ltxRes = await ltx.generateVideoFromImage('data:image/png;base64,IMG', {
      prompt: 'rain falling slowly past detective holding brass pocket watch',
      negativePrompt: 'morphing face',
      durationSec: 6,
      stage: 'hero_shot_1',
    });
    expect(ltxRes.costUsd).toBe(0.24);
    expect(ltxRes.negativePromptApplied).toBe(false);
    expect(ltxRes.requestId).toBe('req_i2v_77');

    const wan = new FalImageToVideoAdapter('fal_key', tracker, 'fal-ai/wan/v2.2-a14b/image-to-video');
    const wanRes = await wan.generateVideoFromImage('data:image/png;base64,IMG', {
      prompt: 'clocktower gears turning in moonlight',
      negativePrompt: 'flicker, deformed hands',
      resolution: '480p',
      stage: 'hero_shot_2',
    });
    expect(calls[1]!.body.negative_prompt).toBe('flicker, deformed hands');
    expect(wanRes.negativePromptApplied).toBe(true);
  });

  it('synthesizes native Devanagari Hindi via GeminiTTSAdapter and validates RIFF duration', async () => {
    const sampleWav = encodeFloat32ToWavBuffer(new Float32Array(24000 * 2), 24000);
    let capturedBody: Record<string, unknown> | null = null;
    vi.stubGlobal('fetch', async (_url: unknown, init?: RequestInit) => {
      capturedBody = JSON.parse(String(init?.body));
      return new Response(
        JSON.stringify({
          id: 'inter_hindi_1',
          model: 'gemini-3.8-flash-tts',
          steps: [{ type: 'model_output', content: [{ type: 'audio', mime_type: 'audio/wav', data: sampleWav.toString('base64') }] }],
          usage: {
            input_tokens_by_modality: [{ modality: 'text', tokens: 20 }],
            output_tokens_by_modality: [{ modality: 'audio', tokens: 50 }],
          },
        }),
        { status: 200 }
      );
    });

    const tracker = new UsageTracker(2.0);
    const tts = new GeminiTTSAdapter('gem_key', 'gemini-3.8-flash-tts', tracker);
    const out = await tts.synthesizeText('आधी रात की आखिरी ट्रेन अभी प्लेटफॉर्म तीन पर रुकी है।', {
      voice: 'Charon',
      language: 'hi',
      style: 'tense Hindi thriller narrator',
      stage: 'pilot_line_1',
    });

    expect(out.durationMs).toBe(2000);
    expect(out.voiceUsed).toBe('Charon');
    expect(out.isMockFallback).toBe(false);
    expect(out.requestId).toBe('inter_hindi_1');
    expect(JSON.stringify(capturedBody)).toContain('आधी रात की आखिरी ट्रेन');
    expect(tracker.getNewCostUsd()).toBeGreaterThan(0);
  });

  it('rejects corrupt cache PNGs or mismatched metadata sidecars and builds 2.5D multi-layer FFmpeg filtergraphs', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'c2-cache-test-'));
    tempDirs.push(dir);
    const badFile = path.join(dir, 'corrupt.png');
    await writeFile(badFile, Buffer.from('not-a-png-header-at-all-pad-to-200'.repeat(10)));
    expect((await validateCachedPngAsset(badFile)).valid).toBe(false);

    const largeValid = Buffer.concat([PNG_1X1, Buffer.alloc(200, 1)]);
    const validFile = path.join(dir, 'scene1.png');
    await writeFile(validFile, largeValid);
    const { createHash } = await import('node:crypto');
    const sha = createHash('sha256').update(largeValid).digest('hex');
    await writeFile(
      `${validFile}.meta.json`,
      JSON.stringify({
        checksumSha256: sha,
        bytes: largeValid.length,
        width: 768,
        height: 1344,
        modelId: 'fal-ai/flux-pro/kontext',
        promptHash: 'hash_v1',
        referenceIds: ['aarav', 'meera'],
        referenceCount: 2,
        negativePromptApplied: false,
        costUsd: 0.04,
        seedUsed: 123,
        createdAt: new Date().toISOString(),
      })
    );

    expect((await validateCachedPngAsset(validFile, { promptHash: 'hash_v1', referenceIds: ['meera', 'aarav'] })).valid).toBe(true);
    expect((await validateCachedPngAsset(validFile, { promptHash: 'different_hash', referenceIds: ['aarav', 'meera'] })).valid).toBe(false);

    const args = buildFfmpeg25dCompositeArgs({
      backgroundPath: 'bg.png',
      foregroundCutoutPath: 'fg.png',
      outputPath: 'out.mp4',
      movement: 'pan_right',
      atmosphere: 'rain',
      durationSec: 4,
      fps: 30,
      width: 1080,
      height: 1920,
    });
    const fcIndex = args.indexOf('-filter_complex');
    expect(fcIndex).toBeGreaterThan(-1);
    expect(args[fcIndex + 1]).toContain('overlay=');
    expect(args[fcIndex + 1]).toContain('[bg][fg]');
  });

  it('generates PNG with multi-reference inlineData and tracks Gemini image tokens accurately', async () => {
    const mockPngWithDims = Buffer.concat([
      Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex'),
      Buffer.from('00000300', 'hex'), // width = 768
      Buffer.from('00000540', 'hex'), // height = 1344
      Buffer.from('0806000000', 'hex'),
      PNG_1X1.subarray(29),
    ]);
    let sentBody: { contents?: Array<{ parts?: unknown[] }>; generationConfig?: Record<string, unknown> } | null = null;
    vi.stubGlobal('fetch', async (_url: unknown, init?: RequestInit) => {
      sentBody = JSON.parse(String(init?.body));
      return new Response(
        JSON.stringify({
          responseId: 'resp_img_99',
          modelVersion: 'gemini-3.1-flash-image',
          candidates: [
            {
              content: {
                parts: [{ inlineData: { mimeType: 'image/png', data: mockPngWithDims.toString('base64') } }],
              },
            },
          ],
          usageMetadata: {
            promptTokenCount: 2300,
            candidatesTokenCount: 1120,
            candidatesTokensDetails: [{ modality: 'IMAGE', tokenCount: 1120 }],
          },
        }),
        { status: 200 }
      );
    });

    const tracker = new UsageTracker(2.0);
    const adapter = new GeminiImageAdapter('gem_test_key', 'gemini-3.1-flash-image', tracker);
    const res = await adapter.generateImage('Aarav and Meera in the library', {
      width: 768,
      height: 1344,
      stage: 'test_gem_multi',
      negativePrompt: 'blurry, extra fingers',
      referenceImageUrls: ['data:image/png;base64,AAAA', 'data:image/png;base64,BBBB'],
    });

    expect(resolveGeminiAspectRatio(768, 1344)).toBe('9:16');
    expect(parseImageBufferDimensions(mockPngWithDims)).toEqual({ width: 768, height: 1344, isPng: true });
    expect(sentBody?.contents?.[0]?.parts).toHaveLength(3); // 2 inlineData refs + 1 prompt text
    expect(sentBody?.generationConfig).toMatchObject({
      responseModalities: ['IMAGE'],
      imageConfig: { aspectRatio: '9:16', imageSize: '1K' },
    });
    expect(res.width).toBe(768);
    expect(res.height).toBe(1344);
    expect(res.referenceCount).toBe(2);
    expect(res.requestId).toBe('resp_img_99');
    expect(tracker.getNewCostUsd()).toBeCloseTo(0.06835, 4);
  });

  it('CloudflareImageAdapter builds REST request, validates PNG, enforces daily quota guard, handles 401/429/5xx, and integrates factory', async () => {
    const valid1024Png = Buffer.concat([
      Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex'),
      Buffer.from('00000400', 'hex'), // 1024
      Buffer.from('00000400', 'hex'), // 1024
      Buffer.from('0806000000', 'hex'),
      Buffer.alloc(160, 0xaa),
    ]);

    const requests: Array<{ url: string; auth: string; body: Record<string, unknown> }> = [];
    let attemptCounter = 0;
    vi.stubGlobal('fetch', async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input.toString();
      const headers = new Headers(init?.headers);
      requests.push({
        url,
        auth: headers.get('authorization') ?? '',
        body: JSON.parse(String(init?.body)),
      });
      attemptCounter++;
      if (attemptCounter === 1) {
        return new Response('upstream error', { status: 503 });
      }
      return new Response(
        JSON.stringify({ success: true, errors: [], result: { image: valid1024Png.toString('base64') } }),
        { status: 200, headers: { 'cf-ray': 'ray_cf_001' } }
      );
    });

    const tracker = new UsageTracker(2.0);
    const dir = await mkdtemp(path.join(os.tmpdir(), 'cf-img-test-'));
    tempDirs.push(dir);
    const ledgerPath = path.join(dir, 'ledger.json');

    const cf = new CloudflareImageAdapter('acc_123', 'tok_secret_xyz', '@cf/black-forest-labs/flux-1-schnell', tracker, {
      dailyNeuronLimit: 120,
      dailyLedgerPath: ledgerPath,
      baseRetryDelayMs: 1,
    });

    // 1. Retries transient 503 once and decodes valid 1024x1024 PNG
    const out = await cf.generateImage('Detective portrait in moody lighting', {
      width: 1024,
      height: 1024,
      seed: 99,
      stage: 'cf_test_1',
    });
    expect(requests).toHaveLength(2);
    expect(requests[0]!.url).toBe('https://api.cloudflare.com/client/v4/accounts/acc_123/ai/run/@cf/black-forest-labs/flux-1-schnell');
    expect(requests[0]!.auth).toBe('Bearer tok_secret_xyz');
    expect(requests[0]!.body).toEqual({ prompt: 'Detective portrait in moody lighting', steps: 4 });
    expect(out.width).toBe(1024);
    expect(out.height).toBe(1024);
    expect(out.requestId).toBe('ray_cf_001');
    expect(out.referenceUsed).toBe(false);
    expect(out.costUsd).toBe(0);
    expect(tracker.getEntries()[0]!.provider).toBe('cloudflare');
    expect(tracker.getEntries()[0]!.inputUnits).toBe(estimateCloudflareImageNeurons('@cf/black-forest-labs/flux-1-schnell', 4));

    // 2. Daily neuron quota guard trips cleanly after 2x 57.6 (~115.2 <= 120) before 3rd call (no paid fallback)
    await cf.generateImage('Scene 2 bg', { width: 1024, height: 1024, stage: 'cf_test_2' });
    await expect(cf.generateImage('Scene 3 bg', { width: 1024, height: 1024, stage: 'cf_test_3' })).rejects.toThrow(
      /daily free neuron quota guard/i
    );

    // 3. Permanent 401 auth failure and 429 quota exhaustion fail fast without leaking secret token
    const freshTracker = new UsageTracker(2.0);
    const cfAuth = new CloudflareImageAdapter('acc_123', 'tok_secret_never_log', '@cf/black-forest-labs/flux-1-schnell', freshTracker, {
      baseRetryDelayMs: 1,
    });
    vi.stubGlobal('fetch', async () => new Response('unauthorized', { status: 401 }));
    await expect(cfAuth.generateImage('p', { width: 1024, height: 1024, stage: 'auth' })).rejects.toThrow(/authentication\/permission error/i);

    vi.stubGlobal('fetch', async () => new Response(JSON.stringify({ errors: [{ code: 4006, message: 'Daily free neuron quota exhausted' }] }), { status: 429 }));
    await expect(cfAuth.generateImage('p', { width: 1024, height: 1024, stage: 'quota' })).rejects.toThrow(/quota\/billing limit reached/i);

    vi.stubGlobal('fetch', async () => new Response(JSON.stringify({ success: true, result: { image: Buffer.from('notpng').toString('base64') } }), { status: 200 }));
    const cfBadImg = new CloudflareImageAdapter('acc_123', 'tok', '@cf/black-forest-labs/flux-1-schnell', freshTracker, { baseRetryDelayMs: 1 });
    await expect(cfBadImg.generateImage('p', { width: 1024, height: 1024, stage: 'bad_img' })).rejects.toThrow(/truncated image buffer|valid PNG/i);

    // 4. Adapter factory selection cleanly instantiates CloudflareImageAdapter without breaking Gemini/Fal
    const cfEnv = loadEnv({
      PIPELINE_MODE: 'live',
      GEMINI_API_KEY: 'gem_k',
      TAVILY_API_KEY: 'tav_k',
      ENABLE_IMAGE_GENERATION: 'true',
      IMAGE_GEN_PROVIDER: 'cloudflare',
      CLOUDFLARE_ACCOUNT_ID: 'acc_factory',
      CLOUDFLARE_API_TOKEN: 'tok_factory',
    });
    const factoryAdapters = createPipelineAdapters(cfEnv, new UsageTracker(2.0));
    expect(factoryAdapters.imageGen?.providerName).toBe('cloudflare');
  });
});
