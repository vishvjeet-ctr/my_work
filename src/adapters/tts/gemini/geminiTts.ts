import { TTSAdapter, TTSSynthesisResult } from '../../interfaces.js';
import { recordActiveBoundaryCall } from '../../../controlTower/telemetryHooks.js';
import { fetchWithRetry } from '../../../utils/http.js';
import { UsageTracker } from '../../../utils/usageTracker.js';
import { encodeFloat32ToWavBuffer } from '../kokoro/kokoroTts.js';

interface GeminiInteractionsResponse {
  id?: string;
  model?: string;
  outputs?: Array<{ type?: string; data?: string; mime_type?: string }>;
  steps?: Array<{
    type?: string;
    content?: Array<{ type?: string; data?: string; mime_type?: string }>;
  }>;
  usage?: {
    total_input_tokens?: number;
    total_output_tokens?: number;
    input_tokens_by_modality?: Array<{ modality?: string; tokens?: number }>;
    output_tokens_by_modality?: Array<{ modality?: string; tokens?: number }>;
  };
}

/**
 * Parses sample rate and audio duration directly from a RIFF WAV buffer header.
 */
export function parseWavMetadata(wavBuffer: Buffer): { sampleRateHz: number; durationMs: number } {
  if (wavBuffer.length < 44 || wavBuffer.subarray(0, 4).toString('ascii') !== 'RIFF') {
    throw new Error(`Invalid WAV buffer (length=${wavBuffer.length})`);
  }
  const sampleRateHz = wavBuffer.readUInt32LE(24) || 24000;
  const byteRate = wavBuffer.readUInt32LE(28) || sampleRateHz * 2;
  let offset = 12;
  let dataBytes = wavBuffer.length - 44;
  while (offset + 8 <= wavBuffer.length) {
    const chunkId = wavBuffer.subarray(offset, offset + 4).toString('ascii');
    const chunkSize = wavBuffer.readUInt32LE(offset + 4);
    if (chunkId === 'data') {
      dataBytes = Math.min(chunkSize, wavBuffer.length - (offset + 8));
      break;
    }
    offset += 8 + chunkSize + (chunkSize % 2);
  }
  const durationMs = Math.max(100, Math.round((dataBytes / byteRate) * 1000));
  return { sampleRateHz, durationMs };
}

function wrapPcm16LeToWav(pcmBuffer: Buffer, sampleRateHz = 24000): Buffer {
  const sampleCount = Math.floor(pcmBuffer.length / 2);
  const floats = new Float32Array(sampleCount);
  for (let i = 0; i < sampleCount; i++) {
    floats[i] = pcmBuffer.readInt16LE(i * 2) / 32768;
  }
  return encodeFloat32ToWavBuffer(floats, sampleRateHz);
}

/**
 * Native Hindi & multilingual TTS adapter using Gemini Developer API (`/v1beta/interactions`).
 */
export class GeminiTTSAdapter implements TTSAdapter {
  readonly providerName = 'gemini_tts';
  private readonly exhaustedModels = new Set<string>();

  constructor(
    private readonly apiKey: string,
    private readonly model: string,
    private readonly usageTracker: UsageTracker
  ) {}

  async synthesizeText(
    text: string,
    options: {
      voice: string;
      speed?: number;
      stage: string;
      isRetry?: boolean;
      style?: string;
      language?: string;
    }
  ): Promise<TTSSynthesisResult> {
    this.usageTracker.assertBudgetAvailable(0.02);
    const cleanedText = text.trim();
    const voice = options.voice?.trim() || 'Charon';

    const styleAnnotation =
      options.style?.trim() ||
      (options.language === 'hi'
        ? 'natural expressive standard Hindi storytelling delivery'
        : 'natural expressive clear narration');

    const body = {
      model: this.model,
      input: [
        {
          type: 'user_input',
          content: [
            {
              type: 'text',
              text: cleanedText,
              annotations: [
                {
                  type: 'speech_metadata',
                  style: styleAnnotation,
                },
              ],
            },
          ],
        },
      ],
      response_format: { type: 'audio' },
      generation_config: {
        speech_config: [{ voice }],
      },
    };

    const startedAt = new Date();
    const startMs = startedAt.getTime();
    const interactionsModels = Array.from(
      new Set([this.model, 'gemini-3.8-flash-lite-tts'].filter((m) => !this.exhaustedModels.has(m)))
    );
    const previewTtsModels = ['gemini-3.1-flash-tts-preview', 'gemini-2.5-flash-preview-tts'].filter(
      (m) => !this.exhaustedModels.has(m)
    );

    try {
      let audioBase64: string | undefined;
      let attemptedModel = interactionsModels[0] ?? previewTtsModels[0] ?? this.model;
      let resolvedModel = attemptedModel;
      let requestId: string | undefined;
      let textInTokens = Math.max(5, Math.ceil(cleanedText.length / 4));
      let audioOutTokens: number | undefined;
      let lastErr: unknown;

      // 1) Primary GA Gemini 3.8 TTS models via /v1beta/interactions
      for (const modelCandidate of interactionsModels) {
        attemptedModel = modelCandidate;
        try {
          const res = await fetchWithRetry(
            'https://generativelanguage.googleapis.com/v1beta/interactions',
            {
              method: 'POST',
              headers: {
                'x-goog-api-key': this.apiKey,
                'Content-Type': 'application/json',
              },
              body: JSON.stringify({ ...body, model: modelCandidate }),
            },
            { timeoutMs: 60_000, maxRetries: 2, label: `Gemini TTS (${modelCandidate}:${options.stage})` }
          );
          if (res.ok) {
            const parsed = (await res.json()) as GeminiInteractionsResponse;
            const allContents = [
              ...(parsed.outputs ?? []),
              ...(parsed.steps ?? []).flatMap((s) => s.content ?? []),
            ];
            const audioBlock = allContents.find((c) => c.type === 'audio' && typeof c.data === 'string');
            if (!audioBlock?.data) {
              throw new Error(`Gemini TTS returned no audio block for stage ${options.stage}`);
            }
            audioBase64 = audioBlock.data;
            resolvedModel = parsed.model ?? modelCandidate;
            requestId = parsed.id;
            textInTokens =
              parsed.usage?.input_tokens_by_modality?.find((m) => m.modality === 'text')?.tokens ??
              parsed.usage?.total_input_tokens ??
              textInTokens;
            audioOutTokens =
              parsed.usage?.output_tokens_by_modality?.find((m) => m.modality === 'audio')?.tokens ??
              parsed.usage?.total_output_tokens;
            break;
          }
          const errText = await res.text();
          lastErr = new Error(`Gemini TTS (${modelCandidate}) failed (${res.status}): ${errText.slice(0, 400)}`);
          if (res.status === 429) {
            this.exhaustedModels.add(modelCandidate);
            continue;
          }
          throw lastErr;
        } catch (err) {
          lastErr = err;
          const msg = err instanceof Error ? err.message : String(err);
          if (msg.includes('429') || /quota|daily limit/i.test(msg)) {
            this.exhaustedModels.add(modelCandidate);
            continue;
          }
          throw err;
        }
      }

      // 2) Free-tier sibling fallback via generateContent (gemini-3.1-flash-tts-preview / gemini-2.5-flash-preview-tts)
      if (!audioBase64) {
        for (const previewModel of previewTtsModels) {
          attemptedModel = previewModel;
          try {
            const gcRes = await fetchWithRetry(
              `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(previewModel)}:generateContent?key=${encodeURIComponent(this.apiKey)}`,
              {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                  contents: [{ parts: [{ text: cleanedText }] }],
                  generationConfig: {
                    responseModalities: ['AUDIO'],
                    speechConfig: {
                      voiceConfig: { prebuiltVoiceConfig: { voiceName: voice } },
                    },
                  },
                }),
              },
              { timeoutMs: 60_000, maxRetries: 2, label: `Gemini TTS (${previewModel}:${options.stage})` }
            );
            if (gcRes.ok) {
              const gcJson = (await gcRes.json()) as {
                candidates?: Array<{
                  content?: { parts?: Array<{ inlineData?: { mimeType?: string; data?: string } }> };
                }>;
                usageMetadata?: { promptTokenCount?: number; candidatesTokenCount?: number };
              };
              const b64 = gcJson.candidates?.[0]?.content?.parts?.find((p) => p.inlineData?.data)?.inlineData?.data;
              if (!b64) {
                throw new Error(`Gemini TTS (${previewModel}) returned no inline audio data.`);
              }
              audioBase64 = b64;
              resolvedModel = previewModel;
              textInTokens = gcJson.usageMetadata?.promptTokenCount ?? textInTokens;
              audioOutTokens = gcJson.usageMetadata?.candidatesTokenCount;
              break;
            }
            const errText = await gcRes.text();
            lastErr = new Error(`Gemini TTS (${previewModel}) failed (${gcRes.status}): ${errText.slice(0, 400)}`);
            if (gcRes.status === 429) {
              this.exhaustedModels.add(previewModel);
              continue;
            }
            throw lastErr;
          } catch (err) {
            lastErr = err;
            const msg = err instanceof Error ? err.message : String(err);
            if (msg.includes('429') || /quota|daily limit/i.test(msg)) {
              this.exhaustedModels.add(previewModel);
              continue;
            }
            throw err;
          }
        }
      }

      if (!audioBase64) {
        throw lastErr instanceof Error
          ? lastErr
          : new Error(`Gemini TTS failed on all free-tier models (${[...interactionsModels, ...previewTtsModels].join(', ')})`);
      }

      let wavBuffer: Buffer = Buffer.from(audioBase64, 'base64');
      if (wavBuffer.length < 44 || wavBuffer.subarray(0, 4).toString('ascii') !== 'RIFF') {
        wavBuffer = Buffer.from(wrapPcm16LeToWav(wavBuffer, 24000));
      }

      const { sampleRateHz, durationMs } = parseWavMetadata(wavBuffer);
      const resolvedAudioTokens =
        audioOutTokens ?? Math.max(25, Math.round((durationMs / 1000) * 25));

      const audioRatePerM = attemptedModel.includes('2.5') ? 10.0 : 9.0;
      const costUsd = Number(
        ((textInTokens / 1_000_000) * 0.5 + (resolvedAudioTokens / 1_000_000) * audioRatePerM).toFixed(6)
      );

      this.usageTracker.record({
        stage: options.stage,
        provider: 'gemini_tts',
        operation: 'synthesizeText',
        modelId: resolvedModel,
        unitType: 'tokens',
        inputUnits: textInTokens,
        outputUnits: resolvedAudioTokens,
        estimatedCostUsd: costUsd,
        isRetry: options.isRetry ?? false,
        isMock: false,
      });

      await recordActiveBoundaryCall({
        provider: 'gemini_tts',
        modelName: resolvedModel,
        toolName: 'synthesizeText',
        stageIdOverride: options.stage,
        startedAt,
        status: 'completed',
        inputSummary: `voice=${voice}, lang=${options.language ?? 'hi'}, chars=${cleanedText.length}`,
        outputSummary: `Synthesized ${durationMs}ms WAV audio (${wavBuffer.length} bytes)`,
        sanitizedInput: { voice, language: options.language ?? 'hi', charCount: cleanedText.length },
        sanitizedOutput: { durationMs, sampleRateHz, bytes: wavBuffer.length, requestId },
        usage: { textInTokens, audioOutTokens: resolvedAudioTokens, durationMs },
        costUsd,
        costAvailable: true,
        retryAttempt: options.isRetry ? 1 : 0,
      }).catch(() => undefined);

      return {
        audioBuffer: wavBuffer,
        format: 'wav',
        sampleRateHz,
        durationMs,
        charCount: cleanedText.length,
        computeTimeMs: Date.now() - startMs,
        voiceUsed: voice,
        chunkCount: 1,
        isMockFallback: false,
        requestId,
        costUsd,
        modelId: resolvedModel,
      };
    } catch (err) {
      await recordActiveBoundaryCall({
        provider: 'gemini_tts',
        modelName: this.model,
        toolName: 'synthesizeText',
        stageIdOverride: options.stage,
        startedAt,
        status: 'failed',
        inputSummary: `voice=${voice}, lang=${options.language ?? 'hi'}, chars=${cleanedText.length}`,
        outputSummary: 'Gemini TTS synthesis failed',
        costUsd: null,
        costAvailable: false,
        error: err,
        retryAttempt: options.isRetry ? 1 : 0,
      }).catch(() => undefined);
      throw err;
    }
  }
}
