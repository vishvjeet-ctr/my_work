import { ImageGenAdapter, ImageGenOptions, ImageGenResult } from '../interfaces.js';
import { fetchWithRetry } from '../../utils/http.js';
import { UsageTracker } from '../../utils/usageTracker.js';

export const FLUX_SCHNELL_USD_PER_MP = 0.003;
export const FLUX_KONTEXT_USD_PER_IMAGE = 0.04;
export const FLUX_KONTEXT_MULTI_USD_PER_IMAGE = 0.04;
export const BRIA_BG_REMOVE_USD_PER_IMAGE = 0.018;

/**
 * Encodes a local PNG image buffer into a data URI for Fal reference-conditioned endpoints.
 */
export function bufferToPngDataUri(pngBuffer: Buffer): string {
  return `data:image/png;base64,${pngBuffer.toString('base64')}`;
}

interface FalFluxResponse {
  images?: Array<{ url?: string; width?: number; height?: number }>;
  seed?: number;
}

interface FalSingleImageResponse {
  image?: { url?: string; width?: number; height?: number };
}

/**
 * Calculates fal.ai FLUX.1 Schnell megapixel billing (rounded UP to nearest integer MP).
 */
export function calculateFluxSchnellCost(width: number, height: number): {
  megapixelsBilled: number;
  costUsd: number;
} {
  const rawMp = (width * height) / 1_000_000;
  const megapixelsBilled = Math.max(1, Math.ceil(rawMp));
  return {
    megapixelsBilled,
    costUsd: Number((megapixelsBilled * FLUX_SCHNELL_USD_PER_MP).toFixed(6)),
  };
}

/**
 * fal.ai FLUX image generation adapter supporting deterministic seeds and optional
 * character reference image conditioning via FLUX Kontext when reference URLs are supplied.
 */
export class FalFluxSchnellAdapter implements ImageGenAdapter {
  readonly providerName = 'fal_flux_schnell';

  constructor(
    private readonly falKey: string,
    private readonly usageTracker: UsageTracker,
    private readonly defaultModelPreference: 'fal_flux' | 'fal_flux_kontext' = 'fal_flux'
  ) {}

  async generateImage(prompt: string, options: ImageGenOptions): Promise<ImageGenResult> {
    const refUrls = (options.referenceImageUrls ?? []).filter(
      (u) => typeof u === 'string' && u.trim().length > 0
    );
    const hasReference = refUrls.length > 0;
    const useKontext =
      hasReference && (options.modelPreference ?? this.defaultModelPreference) === 'fal_flux_kontext';

    const { megapixelsBilled, costUsd: schnellCost } = calculateFluxSchnellCost(
      options.width,
      options.height
    );
    const useMultiKontext = useKontext && refUrls.length >= 2;
    const costUsd = useMultiKontext
      ? FLUX_KONTEXT_MULTI_USD_PER_IMAGE
      : useKontext
        ? FLUX_KONTEXT_USD_PER_IMAGE
        : schnellCost;

    this.usageTracker.assertBudgetAvailable(costUsd);

    const endpoint = useMultiKontext
      ? 'https://fal.run/fal-ai/flux-pro/kontext/multi'
      : useKontext
        ? 'https://fal.run/fal-ai/flux-pro/kontext'
        : 'https://fal.run/fal-ai/flux/schnell';
    const modelId = useMultiKontext
      ? 'fal-ai/flux-pro/kontext/multi'
      : useKontext
        ? 'fal-ai/flux-pro/kontext'
        : 'fal-ai/flux/schnell';

    // Verified against Fal OpenAPI specs: flux/schnell, flux-pro/kontext, and flux-pro/kontext/multi
    // do not accept a `negative_prompt` body parameter, so omit it safely and report negativePromptApplied=false.
    const requestBody: Record<string, unknown> = useMultiKontext
      ? {
          prompt,
          image_urls: refUrls,
          aspect_ratio: options.height > options.width ? '9:16' : '16:9',
          output_format: 'png',
          guidance_scale: 3.5,
          num_images: 1,
          ...(options.seed !== undefined ? { seed: options.seed } : {}),
        }
      : useKontext
        ? {
            prompt,
            image_url: refUrls[0],
            aspect_ratio: options.height > options.width ? '9:16' : '16:9',
            output_format: 'png',
            guidance_scale: 3.5,
            num_images: 1,
            ...(options.seed !== undefined ? { seed: options.seed } : {}),
          }
        : {
            prompt,
            image_size: { width: options.width, height: options.height },
            num_images: 1,
            output_format: 'png',
            ...(options.seed !== undefined ? { seed: options.seed } : {}),
          };

    const res = await fetchWithRetry(
      endpoint,
      {
        method: 'POST',
        headers: {
          Authorization: `Key ${this.falKey}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(requestBody),
      },
      { timeoutMs: 90_000, maxRetries: 2, label: `fal.ai ${modelId}` }
    );

    if (!res.ok) {
      const text = await res.text();
      throw new Error(`fal.ai ${modelId} HTTP ${res.status}: ${text.slice(0, 300)}`);
    }

    const requestId = res.headers.get('x-fal-request-id') ?? undefined;
    const data = (await res.json()) as FalFluxResponse;
    const imageUrl = data.images?.[0]?.url;
    if (!imageUrl) {
      throw new Error(`fal.ai (${modelId}) returned no image URL.`);
    }

    const imgRes = await fetchWithRetry(
      imageUrl,
      { method: 'GET' },
      { timeoutMs: 30_000, label: 'fal.ai image download' }
    );
    if (!imgRes.ok) {
      throw new Error(`Failed to download generated image: HTTP ${imgRes.status}`);
    }

    const imageBuffer = Buffer.from(await imgRes.arrayBuffer());
    this.usageTracker.record({
      stage: options.stage,
      provider: this.providerName,
      operation: 'generateImage',
      modelId,
      unitType: useKontext ? 'requests' : 'megapixels',
      inputUnits: useKontext ? 1 : megapixelsBilled,
      outputUnits: 1,
      estimatedCostUsd: costUsd,
      isRetry: options.isRetry ?? false,
      isMock: false,
    });

    return {
      imageBuffer,
      width: data.images?.[0]?.width ?? options.width,
      height: data.images?.[0]?.height ?? options.height,
      megapixelsBilled,
      costUsd,
      seedUsed: data.seed ?? options.seed,
      referenceUsed: useKontext,
      referenceCount: useKontext ? refUrls.length : 0,
      negativePromptApplied: false,
      modelId,
      requestId,
    };
  }

  /**
   * Removes background to produce a clean RGBA foreground cutout for 2.5D multi-layer compositing.
   */
  async removeBackground(imageUrl: string, stage: string): Promise<ImageGenResult> {
    this.usageTracker.assertBudgetAvailable(BRIA_BG_REMOVE_USD_PER_IMAGE);
    const modelId = 'fal-ai/bria/background/remove';
    const res = await fetchWithRetry(
      `https://fal.run/${modelId}`,
      {
        method: 'POST',
        headers: {
          Authorization: `Key ${this.falKey}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ image_url: imageUrl }),
      },
      { timeoutMs: 60_000, maxRetries: 2, label: `fal.ai ${modelId}` }
    );

    if (!res.ok) {
      const text = await res.text();
      throw new Error(`fal.ai ${modelId} HTTP ${res.status}: ${text.slice(0, 300)}`);
    }

    const requestId = res.headers.get('x-fal-request-id') ?? undefined;
    const data = (await res.json()) as FalSingleImageResponse;
    const outUrl = data.image?.url;
    if (!outUrl) {
      throw new Error(`fal.ai (${modelId}) returned no cutout image URL.`);
    }

    const imgRes = await fetchWithRetry(
      outUrl,
      { method: 'GET' },
      { timeoutMs: 30_000, label: 'fal.ai cutout download' }
    );
    if (!imgRes.ok) {
      throw new Error(`Failed to download cutout image: HTTP ${imgRes.status}`);
    }

    const imageBuffer = Buffer.from(await imgRes.arrayBuffer());
    this.usageTracker.record({
      stage,
      provider: this.providerName,
      operation: 'removeBackground',
      modelId,
      unitType: 'requests',
      inputUnits: 1,
      outputUnits: 1,
      estimatedCostUsd: BRIA_BG_REMOVE_USD_PER_IMAGE,
      isRetry: false,
      isMock: false,
    });

    return {
      imageBuffer,
      width: data.image?.width ?? 1024,
      height: data.image?.height ?? 1024,
      megapixelsBilled: 1,
      costUsd: BRIA_BG_REMOVE_USD_PER_IMAGE,
      referenceUsed: true,
      referenceCount: 1,
      negativePromptApplied: false,
      modelId,
      requestId,
    };
  }
}
