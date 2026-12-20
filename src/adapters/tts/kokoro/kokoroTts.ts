import { existsSync } from 'node:fs';
import path from 'node:path';
import { env as hfEnv } from '@huggingface/transformers';
import { KokoroTTS } from 'kokoro-js';
import { TTSAdapter, TTSSynthesisResult } from '../../interfaces.js';
import { logger } from '../../../utils/logger.js';
import { UsageTracker } from '../../../utils/usageTracker.js';

export interface KokoroConfig {
  modelId: string;
  dtype: 'fp32' | 'fp16' | 'q8' | 'q4' | 'q4f16';
  device: 'cpu' | 'wasm' | 'webgpu';
  cacheDir: string;
  allowRemoteDownload: boolean;
}

const singletonInstances = new Map<string, Promise<KokoroTTS>>();

const DTYPE_ONNX_FILENAME: Record<KokoroConfig['dtype'], string> = {
  fp32: 'model.onnx',
  fp16: 'model_fp16.onnx',
  q8: 'model_quantized.onnx',
  q4: 'model_q4.onnx',
  q4f16: 'model_q4f16.onnx',
};

/**
 * Checks whether a Kokoro ONNX model and tokenizer are cached inside cacheDir.
 */
export function isKokoroModelCached(
  cacheDir: string,
  modelId: string,
  dtype: KokoroConfig['dtype'] = 'q8'
): boolean {
  const resolved = path.resolve(cacheDir);
  const modelRoot = path.join(resolved, ...modelId.split('/'));
  const onnxFile = path.join(modelRoot, 'onnx', DTYPE_ONNX_FILENAME[dtype]);
  return (
    existsSync(path.join(modelRoot, 'config.json')) &&
    existsSync(path.join(modelRoot, 'tokenizer.json')) &&
    existsSync(onnxFile)
  );
}

/**
 * Splits long narration into safe chunks (<= maxChars) without breaking words so Kokoro never truncates tokens.
 */
export function chunkNarrationText(text: string, maxChars = 280): string[] {
  const normalized = text.replace(/\s+/g, ' ').trim();
  if (!normalized) return [];
  if (normalized.length <= maxChars) return [normalized];

  const sentences = normalized.split(/(?<=[.!?])\s+/).filter(Boolean);
  const chunks: string[] = [];
  let current = '';

  const pushWordSplit = (longSentence: string): void => {
    const words = longSentence.split(/\s+/);
    let buf = '';
    for (const w of words) {
      if (buf && buf.length + 1 + w.length > maxChars) {
        chunks.push(buf);
        buf = w;
      } else {
        buf = buf ? `${buf} ${w}` : w;
      }
    }
    if (buf) chunks.push(buf);
  };

  for (const sentence of sentences) {
    if (sentence.length > maxChars) {
      if (current) {
        chunks.push(current);
        current = '';
      }
      pushWordSplit(sentence);
    } else if (!current) {
      current = sentence;
    } else if (current.length + 1 + sentence.length <= maxChars) {
      current = `${current} ${sentence}`;
    } else {
      chunks.push(current);
      current = sentence;
    }
  }
  if (current) chunks.push(current);

  return chunks;
}

/**
 * Encodes mono Float32 PCM waveform samples [-1, 1] into a standard 16-bit PCM RIFF WAV buffer.
 */
export function encodeFloat32ToWavBuffer(samples: Float32Array, sampleRateHz: number): Buffer {
  const dataSize = samples.length * 2;
  const buf = Buffer.alloc(44 + dataSize);

  buf.write('RIFF', 0);
  buf.writeUInt32LE(36 + dataSize, 4);
  buf.write('WAVE', 8);
  buf.write('fmt ', 12);
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20); // PCM
  buf.writeUInt16LE(1, 22); // mono
  buf.writeUInt32LE(sampleRateHz, 24);
  buf.writeUInt32LE(sampleRateHz * 2, 28);
  buf.writeUInt16LE(2, 32);
  buf.writeUInt16LE(16, 34);
  buf.write('data', 36);
  buf.writeUInt32LE(dataSize, 40);

  for (let i = 0; i < samples.length; i++) {
    const val = samples[i] ?? 0;
    const clamped = Math.max(-1, Math.min(1, Number.isFinite(val) ? val : 0));
    const int16 = clamped < 0 ? Math.round(clamped * 32768) : Math.round(clamped * 32767);
    buf.writeInt16LE(int16, 44 + i * 2);
  }
  return buf;
}

/**
 * Computes Root-Mean-Square amplitude of Float32 PCM samples to detect silent/corrupt synthesis.
 */
export function computeRmsAmplitude(samples: Float32Array): number {
  if (samples.length === 0) return 0;
  let sumSq = 0;
  for (let i = 0; i < samples.length; i++) {
    const s = samples[i] ?? 0;
    if (!Number.isFinite(s)) return Number.NaN;
    sumSq += s * s;
  }
  return Math.sqrt(sumSq / samples.length);
}

/**
 * Local ONNX Kokoro-82M TTS adapter using persistent caching and singleton model reuse.
 */
export class KokoroTTSAdapter implements TTSAdapter {
  readonly providerName = 'kokoro';

  constructor(
    private readonly config: KokoroConfig,
    private readonly usageTracker: UsageTracker
  ) {}

  async getModelInstance(): Promise<KokoroTTS> {
    const absCacheDir = path.resolve(this.config.cacheDir);
    const cacheKey = `${this.config.modelId}|${this.config.dtype}|${this.config.device}|${absCacheDir}`;

    const existing = singletonInstances.get(cacheKey);
    if (existing) {
      return existing;
    }

    const cached = isKokoroModelCached(absCacheDir, this.config.modelId, this.config.dtype);
    if (!cached && !this.config.allowRemoteDownload) {
      throw new Error(
        `Kokoro model "${this.config.modelId}" is not cached at "${absCacheDir}" and remote downloads are disabled. Run "npm run kokoro:warmup" once to cache it locally.`
      );
    }

    hfEnv.cacheDir = absCacheDir;
    hfEnv.allowRemoteModels = this.config.allowRemoteDownload;

    logger.info(
      {
        modelId: this.config.modelId,
        dtype: this.config.dtype,
        device: this.config.device,
        cacheDir: absCacheDir,
        alreadyCached: cached,
      },
      'Loading Kokoro TTS model'
    );

    const loadPromise = KokoroTTS.from_pretrained(this.config.modelId, {
      dtype: this.config.dtype,
      device: this.config.device,
    }).catch((err) => {
      singletonInstances.delete(cacheKey);
      throw err;
    });

    singletonInstances.set(cacheKey, loadPromise);
    return loadPromise;
  }

  async listAvailableVoices(): Promise<string[]> {
    const tts = await this.getModelInstance();
    return Object.keys(tts.voices);
  }

  async synthesizeText(
    text: string,
    options: { voice: string; speed?: number; stage: string; isRetry?: boolean }
  ): Promise<TTSSynthesisResult> {
    const startMs = Date.now();
    const tts = await this.getModelInstance();
    const validVoices = Object.keys(tts.voices);
    if (!validVoices.includes(options.voice)) {
      throw new Error(
        `Invalid Kokoro voice "${options.voice}". Valid voices include: ${validVoices.join(', ')}`
      );
    }

    const chunks = chunkNarrationText(text, 280);
    if (chunks.length === 0) {
      throw new Error('Cannot synthesize empty narration text.');
    }

    const pcmParts: Float32Array[] = [];
    let sampleRateHz = 24000;
    const pauseSamplesCount = Math.round(sampleRateHz * 0.08);
    const pauseSamples = new Float32Array(pauseSamplesCount);

    for (let i = 0; i < chunks.length; i++) {
      const chunk = chunks[i]!;
      const rawAudio = await tts.generate(chunk, {
        voice: options.voice as keyof typeof tts.voices,
        speed: options.speed ?? 1.0,
      });

      if (!rawAudio || !(rawAudio.audio instanceof Float32Array) || rawAudio.audio.length === 0) {
        throw new Error(`Kokoro returned empty audio for chunk ${i + 1}: "${chunk.slice(0, 40)}"`);
      }

      const rms = computeRmsAmplitude(rawAudio.audio);
      if (!Number.isFinite(rms) || rms < 0.0005) {
        throw new Error(
          `Kokoro produced silent or corrupted audio (RMS=${rms}) for chunk ${i + 1}.`
        );
      }

      sampleRateHz = rawAudio.sampling_rate;
      pcmParts.push(rawAudio.audio);
      if (i < chunks.length - 1) {
        pcmParts.push(pauseSamples);
      }
    }

    const totalSamples = pcmParts.reduce((sum, arr) => sum + arr.length, 0);
    const merged = new Float32Array(totalSamples);
    let offset = 0;
    for (const part of pcmParts) {
      merged.set(part, offset);
      offset += part.length;
    }

    const audioBuffer = encodeFloat32ToWavBuffer(merged, sampleRateHz);
    const durationMs = Math.round((merged.length / sampleRateHz) * 1000);
    const computeTimeMs = Date.now() - startMs;

    this.usageTracker.record({
      stage: options.stage,
      provider: this.providerName,
      operation: 'synthesizeText',
      modelId: this.config.modelId,
      unitType: 'chars',
      inputUnits: text.length,
      outputUnits: durationMs,
      estimatedCostUsd: 0,
      computeTimeMs,
      isRetry: options.isRetry ?? false,
      isMock: false,
    });

    return {
      audioBuffer,
      format: 'wav',
      sampleRateHz,
      durationMs,
      charCount: text.length,
      computeTimeMs,
      voiceUsed: options.voice,
      chunkCount: chunks.length,
      isMockFallback: false,
    };
  }
}
