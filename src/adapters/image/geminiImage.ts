import { ImageGenAdapter, ImageGenOptions, ImageGenResult } from '../interfaces.js';
import { fetchWithRetry } from '../../utils/http.js';
import { UsageTracker } from '../../utils/usageTracker.js';
import { ensurePngBuffer, parseImageBufferDimensions } from './imageUtils.js';

export type GeminiImageModelId =
  | 'gemini-3.1-flash-image'
  | 'gemini-3.1-flash-lite-image'
  | 'gemini-2.5-flash-image'
  | 'gemini-3-pro-image'
  | string;

interface GeminiImageUsageDetails {
  modality?: string;
  tokenCount?: number;
}

interface GeminiGenerateImageResponse {
  responseId?: string;
  modelVersion?: string;
  candidates?: Array<{
    finishReason?: string;
    content?: {
      parts?: Array<{
        text?: string;
        inlineData?: { mimeType?: string; data?: string };
      }>;
    };
  }>;
  usageMetadata?: {
    promptTokenCount?: number;
    candidatesTokenCount?: number;
    thoughtsTokenCount?: number;
    totalTokenCount?: number;
    candidatesTokensDetails?: GeminiImageUsageDetails[];
  };
}

/**
 * Returns documented Gemini Developer API per-1M-token rates (USD) for image generation models.
 */
export function getGeminiImageRates(modelId: string): {
  inputPerM: number;
  textOutputPerM: number;
  imageOutputPerM: number;
  fallbackPerImageUsd: number;
} {
  if (modelId.includes('3.1-flash-lite-image')) {
    return {
      inputPerM: 0.25,
      textOutputPerM: 1.5,
      imageOutputPerM: 30.0,
      fallbackPerImageUsd: 0.0336,
    };
  }
  if (modelId.includes('3.1-flash-image')) {
    return {
      inputPerM: 0.5,
      textOutputPerM: 3.0,
      imageOutputPerM: 60.0,
      fallbackPerImageUsd: 0.0672,
    };
  }
  if (modelId.includes('3-pro-image')) {
    return {
      inputPerM: 2.0,
      textOutputPerM: 12.0,
      imageOutputPerM: 120.0,
      fallbackPerImageUsd: 0.134,
    };
  }
  return {
    inputPerM: 0.3,
    textOutputPerM: 2.5,
    imageOutputPerM: 30.0,
    fallbackPerImageUsd: 0.039,
  };
}

/**
 * Resolves the closest Gemini aspect ratio string from target dimensions.
 */
export function resolveGeminiAspectRatio(width: number, height: number): string {
  const ratio = width / Math.max(1, height);
  if (Math.abs(ratio - 9 / 16) < 0.08) return '9:16';
  if (Math.abs(ratio - 3 / 4) < 0.08) return '3:4';
  if (Math.abs(ratio - 2 / 3) < 0.08) return '2:3';
  if (Math.abs(ratio - 16 / 9) < 0.08) return '16:9';
  if (Math.abs(ratio - 4 / 3) < 0.08) return '4:3';
  if (Math.abs(ratio - 1) < 0.08) return '1:1';
  return height > width ? '9:16' : '16:9';
}

export { parseImageBufferDimensions };

async function resolveInlineImagePart(
  refUrl: string
): Promise<{ inlineData: { mimeType: string; data: string } }> {
  const dataMatch = /^data:(image\/[a-zA-Z0-9.+-]+);base64,(.+)$/i.exec(refUrl.trim());
  if (dataMatch) {
    return {
      inlineData: {
        mimeType: dataMatch[1]!.toLowerCase(),
        data: dataMatch[2]!,
      },
    };
  }

  const dl = await fetchWithRetry(
    refUrl,
    { method: 'GET' },
    { timeoutMs: 30_000, maxRetries: 1, label: 'Gemini reference image download' }
  );
  if (!dl.ok) {
    throw new Error(`Failed loading reference image for Gemini: HTTP ${dl.status}`);
  }
  const contentType = dl.headers.get('content-type')?.split(';')[0]?.trim() || 'image/png';
  const buf = Buffer.from(await dl.arrayBuffer());
  return {
    inlineData: {
      mimeType: contentType,
      data: buf.toString('base64'),
    },
  };
}

/**
 * Google Gemini Developer API native image generation adapter (`gemini-3.1-flash-image` / Nano Banana 2)
 * supporting up to 14 reference images via multimodal `inlineData` parts and exact usage-token accounting.
 */
export class GeminiImageAdapter implements ImageGenAdapter {
  readonly providerName = 'gemini_image';

  constructor(
    private readonly apiKey: string,
    private readonly model: GeminiImageModelId = 'gemini-3.1-flash-image',
    private readonly usageTracker: UsageTracker,
    private readonly ffmpegPath?: string
  ) {}

  async generateImage(prompt: string, options: ImageGenOptions): Promise<ImageGenResult> {
    const rates = getGeminiImageRates(this.model);
    this.usageTracker.assertBudgetAvailable(rates.fallbackPerImageUsd);

    const refUrls = (options.referenceImageUrls ?? [])
      .filter((u) => typeof u === 'string' && u.trim().length > 0)
      .slice(0, 14);

    const parts: Array<{ text: string } | { inlineData: { mimeType: string; data: string } }> = [];
    for (const url of refUrls) {
      parts.push(await resolveInlineImagePart(url));
    }

    const negNote = options.negativePrompt?.trim()
      ? ` Strictly avoid: ${options.negativePrompt.trim()}.`
      : '';
    const refDirective =
      refUrls.length > 0
        ? `Using the ${refUrls.length} attached reference image(s) for exact character faces, outfits, accessories, and location architecture consistency: `
        : '';
    parts.push({ text: `${refDirective}${prompt}${negNote}` });

    const aspectRatio = resolveGeminiAspectRatio(options.width, options.height);
    const maxDim = Math.max(options.width, options.height);
    const imageSize =
      maxDim <= 512 && this.model.includes('3.1-flash-image') ? '512' : '1K';

    const generationConfig: Record<string, unknown> = {
      responseModalities: ['IMAGE'],
      ...(this.model.includes('2.5-flash-image')
        ? { imageConfig: { aspectRatio } }
        : { imageConfig: { aspectRatio, imageSize } }),
    };

    const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(this.model)}:generateContent?key=${encodeURIComponent(this.apiKey)}`;
    const res = await fetchWithRetry(
      url,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          contents: [{ role: 'user', parts }],
          generationConfig,
        }),
      },
      { timeoutMs: 120_000, maxRetries: 2, label: `Gemini Image (${this.model})` }
    );

    if (!res.ok) {
      const errText = await res.text();
      throw new Error(`Gemini Image (${this.model}) HTTP ${res.status}: ${errText.slice(0, 400)}`);
    }

    const requestId = res.headers.get('x-goog-request-id') ?? undefined;
    const data = (await res.json()) as GeminiGenerateImageResponse;
    const respParts = data.candidates?.[0]?.content?.parts ?? [];
    const imgPart = respParts.find((p) => Boolean(p.inlineData?.data));
    if (!imgPart?.inlineData?.data) {
      const reason = data.candidates?.[0]?.finishReason ?? 'UNKNOWN';
      const textNote = respParts.find((p) => p.text)?.text ?? '';
      throw new Error(
        `Gemini Image (${this.model}) returned no image data (finishReason=${reason} ${textNote.slice(0, 200)})`
      );
    }

    const decodedBuf = Buffer.from(imgPart.inlineData.data, 'base64');
    const imageBuffer = await ensurePngBuffer(decodedBuf, this.ffmpegPath);
    const dims = parseImageBufferDimensions(imageBuffer);
    const width = dims?.width ?? options.width;
    const height = dims?.height ?? options.height;

    const promptTokens = data.usageMetadata?.promptTokenCount ?? 0;
    const imageOutFromDetails = data.usageMetadata?.candidatesTokensDetails?.find(
      (d) => d.modality?.toUpperCase() === 'IMAGE'
    )?.tokenCount;
    const imageOutTokens =
      imageOutFromDetails ?? data.usageMetadata?.candidatesTokenCount ?? 1120;
    const thoughtsTokens = data.usageMetadata?.thoughtsTokenCount ?? 0;
    const textOutTokens = Math.max(
      0,
      (data.usageMetadata?.candidatesTokenCount ?? 0) - imageOutTokens + thoughtsTokens
    );

    const costUsd = Number(
      (
        (promptTokens / 1_000_000) * rates.inputPerM +
        (imageOutTokens / 1_000_000) * rates.imageOutputPerM +
        (textOutTokens / 1_000_000) * rates.textOutputPerM
      ).toFixed(6)
    );
    const megapixelsBilled = Math.max(1, Number(((width * height) / 1_000_000).toFixed(3)));

    this.usageTracker.record({
      stage: options.stage,
      provider: this.providerName,
      operation: 'generateImage',
      modelId: data.modelVersion ?? this.model,
      unitType: 'tokens',
      inputUnits: promptTokens,
      outputUnits: imageOutTokens + textOutTokens,
      estimatedCostUsd: costUsd,
      isRetry: options.isRetry ?? false,
      isMock: false,
    });

    return {
      imageBuffer,
      width,
      height,
      megapixelsBilled,
      costUsd,
      seedUsed: options.seed,
      referenceUsed: refUrls.length > 0,
      referenceCount: refUrls.length,
      negativePromptApplied: false,
      modelId: data.modelVersion ?? this.model,
      requestId: data.responseId ?? requestId,
    };
  }
}
