import { z } from 'zod';

export interface LLMGenerateOptions {
  systemInstruction?: string;
  temperature?: number;
  maxOutputTokens?: number;
  stage: string;
  isRetry?: boolean;
  inlineImages?: Array<{ mimeType: 'image/png' | 'image/jpeg'; dataBase64: string }>;
}

export interface LLMAdapter {
  readonly providerName: string;
  generateStructured<T>(
    prompt: string,
    schema: z.ZodType<T, z.ZodTypeDef, unknown>,
    options: LLMGenerateOptions
  ): Promise<T>;
}

export interface WebSearchResult {
  title: string;
  url: string;
  snippet: string;
  score?: number;
}

export interface SearchAdapter {
  readonly providerName: string;
  search(
    query: string,
    options: { maxResults?: number; depth?: 'basic' | 'advanced'; stage: string; isRetry?: boolean }
  ): Promise<WebSearchResult[]>;
}

export interface TTSSynthesisResult {
  audioBuffer: Buffer;
  format: 'wav';
  sampleRateHz: number;
  durationMs: number;
  charCount: number;
  computeTimeMs: number;
  voiceUsed: string;
  chunkCount: number;
  isMockFallback: boolean;
  requestId?: string;
  costUsd?: number;
  modelId?: string;
}

export interface TTSAdapter {
  readonly providerName: string;
  synthesizeText(
    text: string,
    options: {
      voice: string;
      speed?: number;
      stage: string;
      isRetry?: boolean;
      style?: string;
      language?: string;
    }
  ): Promise<TTSSynthesisResult>;
}

export interface StockMediaCandidate {
  externalId: string;
  mediaType: 'stock_video' | 'stock_image';
  provider: string;
  downloadUrl: string;
  sourceUrl: string;
  creatorName: string;
  creatorUrl: string;
  width: number;
  height: number;
  durationMs?: number;
  licenseType: string;
  licenseUrl: string;
  attributionRequired: boolean;
}

export interface StockMediaAdapter {
  readonly providerName: string;
  searchVisuals(
    query: string,
    options: { orientation: 'landscape' | 'portrait' | 'square'; perPage?: number; stage: string; isRetry?: boolean }
  ): Promise<StockMediaCandidate[]>;
}

export interface ImageGenResult {
  imageBuffer: Buffer;
  width: number;
  height: number;
  megapixelsBilled: number;
  costUsd: number;
  seedUsed?: number;
  referenceUsed?: boolean;
  referenceCount?: number;
  negativePromptApplied?: boolean;
  modelId?: string;
  requestId?: string;
}

export interface ImageGenOptions {
  width: number;
  height: number;
  stage: string;
  isRetry?: boolean;
  seed?: number;
  negativePrompt?: string;
  referenceImageUrls?: string[];
  modelPreference?: 'fal_flux' | 'fal_flux_kontext';
}

export interface ImageGenAdapter {
  readonly providerName: string;
  generateImage(prompt: string, options: ImageGenOptions): Promise<ImageGenResult>;
  removeBackground?(imageUrl: string, stage: string): Promise<ImageGenResult>;
}

export interface VideoGenOptions {
  prompt: string;
  negativePrompt?: string;
  aspectRatio?: '9:16' | '16:9' | 'auto';
  durationSec?: number;
  resolution?: '480p' | '720p' | '1080p';
  fps?: number;
  seed?: number;
  stage: string;
  isRetry?: boolean;
  endImageUrl?: string;
}

export interface VideoGenResult {
  videoBuffer: Buffer;
  modelId: string;
  requestId?: string;
  durationSec: number;
  width: number;
  height: number;
  fps: number;
  costUsd: number;
  negativePromptApplied: boolean;
  seedUsed?: number;
}

export interface VideoGenAdapter {
  readonly providerName: string;
  generateVideoFromImage(imageUrl: string, options: VideoGenOptions): Promise<VideoGenResult>;
}
