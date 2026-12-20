import { VideoGenAdapter, VideoGenOptions, VideoGenResult } from '../interfaces.js';
import { fetchWithRetry } from '../../utils/http.js';
import { UsageTracker } from '../../utils/usageTracker.js';

export type FalI2VModelId =
  | 'fal-ai/ltx-2.3/image-to-video/fast'
  | 'fal-ai/wan/v2.2-a14b/image-to-video';

interface FalVideoResponse {
  video?: {
    url?: string;
    width?: number;
    height?: number;
    fps?: number;
    duration?: number;
  };
  seed?: number;
}

/**
 * Estimates per-clip cost from published Fal per-second video rates.
 */
export function estimateFalI2VCostUsd(
  modelId: FalI2VModelId,
  durationSec: number,
  resolution: '480p' | '720p' | '1080p' = '1080p'
): number {
  if (modelId === 'fal-ai/ltx-2.3/image-to-video/fast') {
    const allowedDur = [6, 8, 10].find((d) => d >= durationSec) ?? 6;
    const perSec = resolution === '1080p' ? 0.04 : 0.08;
    return Number((allowedDur * perSec).toFixed(4));
  }
  const perSec = resolution === '480p' ? 0.05 : 0.08;
  return Number((Math.max(4, durationSec) * perSec).toFixed(4));
}

/**
 * Fal AI Image-to-Video adapter for selective hero shots (`ltx-2.3/fast` or `wan/v2.2-a14b`).
 */
export class FalImageToVideoAdapter implements VideoGenAdapter {
  readonly providerName = 'fal_i2v';

  constructor(
    private readonly falKey: string,
    private readonly usageTracker: UsageTracker,
    private readonly modelId: FalI2VModelId = 'fal-ai/ltx-2.3/image-to-video/fast'
  ) {}

  async generateVideoFromImage(
    imageUrl: string,
    options: VideoGenOptions
  ): Promise<VideoGenResult> {
    const targetDuration = options.durationSec ?? 6;
    const targetRes = options.resolution ?? (this.modelId.includes('wan') ? '480p' : '1080p');
    const estimatedCostUsd = estimateFalI2VCostUsd(this.modelId, targetDuration, targetRes);

    this.usageTracker.assertBudgetAvailable(estimatedCostUsd);

    const isWan = this.modelId === 'fal-ai/wan/v2.2-a14b/image-to-video';
    const negativePromptApplied = Boolean(isWan && options.negativePrompt?.trim());

    const ltxDuration = [6, 8, 10, 12].find((d) => d >= targetDuration) ?? 6;
    const ltxRes = targetRes === '480p' || targetRes === '720p' ? '1080p' : targetRes;

    const requestBody: Record<string, unknown> = isWan
      ? {
          prompt: options.prompt,
          image_url: imageUrl,
          aspect_ratio: options.aspectRatio ?? '9:16',
          resolution: targetRes === '1080p' ? '720p' : targetRes,
          num_frames: 81,
          frames_per_second: 16,
          interpolator_model: 'rife',
          adjust_fps_for_interpolation: true,
          ...(negativePromptApplied ? { negative_prompt: options.negativePrompt } : {}),
          ...(options.seed !== undefined ? { seed: options.seed } : {}),
          ...(options.endImageUrl ? { end_image_url: options.endImageUrl } : {}),
        }
      : {
          prompt: options.prompt,
          image_url: imageUrl,
          aspect_ratio: options.aspectRatio ?? '9:16',
          resolution: ltxRes,
          duration: ltxDuration,
          fps: options.fps ?? 25,
          generate_audio: false,
          ...(options.endImageUrl ? { end_image_url: options.endImageUrl } : {}),
        };

    const res = await fetchWithRetry(
      `https://fal.run/${this.modelId}`,
      {
        method: 'POST',
        headers: {
          Authorization: `Key ${this.falKey}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(requestBody),
      },
      { timeoutMs: 180_000, maxRetries: 2, label: `fal.ai ${this.modelId}` }
    );

    if (!res.ok) {
      const text = await res.text();
      throw new Error(`fal.ai ${this.modelId} HTTP ${res.status}: ${text.slice(0, 350)}`);
    }

    const requestId = res.headers.get('x-fal-request-id') ?? undefined;
    const data = (await res.json()) as FalVideoResponse;
    const videoUrl = data.video?.url;
    if (!videoUrl) {
      throw new Error(`fal.ai (${this.modelId}) returned no video URL.`);
    }

    const dl = await fetchWithRetry(
      videoUrl,
      { method: 'GET' },
      { timeoutMs: 60_000, label: `fal.ai video download (${this.modelId})` }
    );
    if (!dl.ok) {
      throw new Error(`Failed downloading I2V video: HTTP ${dl.status}`);
    }

    const videoBuffer = Buffer.from(await dl.arrayBuffer());
    const actualDurationSec = isWan ? 5 : ltxDuration;
    const actualCostUsd = estimateFalI2VCostUsd(this.modelId, actualDurationSec, targetRes);

    this.usageTracker.record({
      stage: options.stage,
      provider: this.providerName,
      operation: 'generateVideoFromImage',
      modelId: this.modelId,
      unitType: 'credits',
      inputUnits: actualDurationSec,
      outputUnits: 1,
      estimatedCostUsd: actualCostUsd,
      isRetry: options.isRetry ?? false,
      isMock: false,
    });

    return {
      videoBuffer,
      modelId: this.modelId,
      requestId,
      durationSec: data.video?.duration ?? actualDurationSec,
      width: data.video?.width ?? 1080,
      height: data.video?.height ?? 1920,
      fps: data.video?.fps ?? (isWan ? 32 : 25),
      costUsd: actualCostUsd,
      negativePromptApplied,
      seedUsed: data.seed ?? options.seed,
    };
  }
}
