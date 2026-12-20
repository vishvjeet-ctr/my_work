import path from 'node:path';
import { CloudflareImageAdapter } from './image/cloudflareImage.js';
import { FalFluxSchnellAdapter } from './image/falFlux.js';
import { GeminiImageAdapter } from './image/geminiImage.js';
import { FalImageToVideoAdapter } from './video/falI2v.js';
import {
  ImageGenAdapter,
  LLMAdapter,
  SearchAdapter,
  StockMediaAdapter,
  TTSAdapter,
  VideoGenAdapter,
} from './interfaces.js';
import { GeminiLLMAdapter } from './llm/gemini.js';
import { PixabayStockAdapter } from './media/pixabay.js';
import {
  MockImageGenAdapter,
  MockLLMAdapter,
  MockSearchAdapter,
  MockStockMediaAdapter,
  MockToneTTSAdapter,
} from './mock/mockProviders.js';
import { TavilySearchAdapter } from './search/tavily.js';
import { PexelsStockAdapter } from './stock/pexels.js';
import { GeminiTTSAdapter } from './tts/gemini/geminiTts.js';
import { KokoroTTSAdapter, isKokoroModelCached } from './tts/kokoro/kokoroTts.js';
import { AppEnv, assertLiveEnv } from '../config/env.js';
import { logger } from '../utils/logger.js';
import { UsageTracker } from '../utils/usageTracker.js';

export interface PipelineAdapters {
  llm: LLMAdapter;
  search: SearchAdapter;
  tts: TTSAdapter;
  stockAdapters: StockMediaAdapter[];
  imageGen: ImageGenAdapter | null;
  videoGen?: VideoGenAdapter | null;
}

/**
 * Instantiates configured mock or live AI/TTS/search/stock adapters using a shared UsageTracker.
 */
export function createPipelineAdapters(
  env: AppEnv,
  usageTracker: UsageTracker,
  allowMockToneFallback = false
): PipelineAdapters {
  const kokoroCached = isKokoroModelCached(env.KOKORO_CACHE_DIR, env.KOKORO_MODEL_ID, env.KOKORO_DTYPE);

  let tts: TTSAdapter;
  if (env.PIPELINE_MODE === 'mock') {
    if (kokoroCached) {
      tts = new KokoroTTSAdapter(
        {
          modelId: env.KOKORO_MODEL_ID,
          dtype: env.KOKORO_DTYPE,
          device: env.KOKORO_DEVICE,
          cacheDir: env.KOKORO_CACHE_DIR,
          allowRemoteDownload: false,
        },
        usageTracker
      );
    } else if (allowMockToneFallback) {
      logger.warn(
        { cacheDir: env.KOKORO_CACHE_DIR, modelId: env.KOKORO_MODEL_ID },
        'Kokoro model not cached; using explicit mock tone fallback (not real speech).'
      );
      tts = new MockToneTTSAdapter(usageTracker);
    } else {
      throw new Error(
        `Kokoro model "${env.KOKORO_MODEL_ID}" is not cached at "${path.resolve(env.KOKORO_CACHE_DIR)}". ` +
          `Mock mode will not download models silently. Run "npm run kokoro:warmup" once to cache it locally.`
      );
    }

    return {
      llm: new MockLLMAdapter(usageTracker),
      search: new MockSearchAdapter(usageTracker),
      tts,
      stockAdapters: [new MockStockMediaAdapter(usageTracker)],
      imageGen: env.ENABLE_IMAGE_GENERATION ? new MockImageGenAdapter(usageTracker) : null,
    };
  }

  assertLiveEnv(env);
  if (env.TTS_PROVIDER === 'gemini_tts') {
    tts = new GeminiTTSAdapter(env.GEMINI_API_KEY!, env.GEMINI_TTS_MODEL, usageTracker);
  } else {
    tts = new KokoroTTSAdapter(
      {
        modelId: env.KOKORO_MODEL_ID,
        dtype: env.KOKORO_DTYPE,
        device: env.KOKORO_DEVICE,
        cacheDir: env.KOKORO_CACHE_DIR,
        allowRemoteDownload: true,
      },
      usageTracker
    );
  }

  const stockAdapters: StockMediaAdapter[] = [];
  if (env.PEXELS_API_KEY?.trim()) {
    stockAdapters.push(new PexelsStockAdapter(env.PEXELS_API_KEY.trim(), usageTracker));
  }
  if (env.PIXABAY_API_KEY?.trim()) {
    stockAdapters.push(new PixabayStockAdapter(env.PIXABAY_API_KEY.trim(), usageTracker));
  }

  const imagePref = env.IMAGE_GEN_PROVIDER === 'fal_flux_kontext' ? 'fal_flux_kontext' : 'fal_flux';
  let imageGen: ImageGenAdapter | null = null;
  if (env.ENABLE_IMAGE_GENERATION) {
    if (env.IMAGE_GEN_PROVIDER === 'cloudflare') {
      if (env.CLOUDFLARE_ACCOUNT_ID?.trim() && env.CLOUDFLARE_API_TOKEN?.trim()) {
        imageGen = new CloudflareImageAdapter(
          env.CLOUDFLARE_ACCOUNT_ID.trim(),
          env.CLOUDFLARE_API_TOKEN.trim(),
          env.CLOUDFLARE_IMAGE_MODEL,
          usageTracker,
          {
            dailyNeuronLimit: env.CLOUDFLARE_DAILY_NEURON_LIMIT,
            ffmpegPath: env.FFMPEG_PATH,
          }
        );
      }
    } else if (env.IMAGE_GEN_PROVIDER === 'gemini_image') {
      if (env.GEMINI_API_KEY?.trim()) {
        imageGen = new GeminiImageAdapter(
          env.GEMINI_API_KEY.trim(),
          env.GEMINI_IMAGE_MODEL,
          usageTracker,
          env.FFMPEG_PATH
        );
      }
    } else if (env.FAL_KEY?.trim()) {
      imageGen = new FalFluxSchnellAdapter(env.FAL_KEY.trim(), usageTracker, imagePref);
    }
  }
  const videoGen =
    env.ENABLE_STORY_I2V && env.FAL_KEY?.trim()
      ? new FalImageToVideoAdapter(env.FAL_KEY.trim(), usageTracker, env.STORY_I2V_MODEL)
      : null;

  return {
    llm: new GeminiLLMAdapter(env.GEMINI_API_KEY!, env.GEMINI_MODEL, usageTracker),
    search: new TavilySearchAdapter(env.TAVILY_API_KEY!, usageTracker),
    tts,
    stockAdapters,
    imageGen,
    videoGen,
  };
}
