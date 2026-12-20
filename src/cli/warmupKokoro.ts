import path from 'node:path';
import { KokoroTTSAdapter, isKokoroModelCached } from '../adapters/tts/kokoro/kokoroTts.js';
import { loadEnv } from '../config/env.js';
import { logger } from '../utils/logger.js';
import { UsageTracker } from '../utils/usageTracker.js';

/**
 * Downloads and caches the configured Kokoro ONNX model locally for offline/24-7 use.
 */
async function warmup(): Promise<void> {
  const env = loadEnv();
  const absCacheDir = path.resolve(env.KOKORO_CACHE_DIR);
  const alreadyCached = isKokoroModelCached(absCacheDir, env.KOKORO_MODEL_ID, env.KOKORO_DTYPE);

  logger.info(
    {
      modelId: env.KOKORO_MODEL_ID,
      dtype: env.KOKORO_DTYPE,
      device: env.KOKORO_DEVICE,
      cacheDir: absCacheDir,
      alreadyCached,
    },
    'Warming up Kokoro TTS model cache'
  );

  const adapter = new KokoroTTSAdapter(
    {
      modelId: env.KOKORO_MODEL_ID,
      dtype: env.KOKORO_DTYPE,
      device: env.KOKORO_DEVICE,
      cacheDir: absCacheDir,
      allowRemoteDownload: true,
    },
    new UsageTracker(env.MAX_JOB_COST_USD)
  );

  const voices = await adapter.listAvailableVoices();
  if (!voices.includes(env.KOKORO_VOICE)) {
    throw new Error(`Configured KOKORO_VOICE "${env.KOKORO_VOICE}" is not in model voices.`);
  }

  const probe = await adapter.synthesizeText('Kokoro local voice cache verified.', {
    voice: env.KOKORO_VOICE,
    stage: 'kokoro_warmup',
  });

  logger.info(
    {
      voicesCount: voices.length,
      defaultVoice: env.KOKORO_VOICE,
      sampleRateHz: probe.sampleRateHz,
      durationMs: probe.durationMs,
      computeTimeMs: probe.computeTimeMs,
    },
    'Kokoro model cached and verified successfully'
  );
}

warmup().catch((err) => {
  logger.error({ err }, 'Kokoro warmup failed');
  process.exitCode = 1;
});
