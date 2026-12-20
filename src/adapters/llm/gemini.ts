import { z } from 'zod';
import { LLMAdapter, LLMGenerateOptions } from '../interfaces.js';
import { recordActiveBoundaryCall } from '../../controlTower/telemetryHooks.js';
import { fetchWithRetry } from '../../utils/http.js';
import { UsageTracker } from '../../utils/usageTracker.js';

function getGeminiRatesPerMillion(model: string): { input: number; output: number } {
  if (model.includes('3.8-flash') || model.includes('3.6-flash') || model.includes('3.5-flash')) {
    return { input: 0.75, output: 3.75 };
  }
  if (model.includes('2.5-flash')) {
    return { input: 0.3, output: 2.5 };
  }
  return { input: 1.25, output: 10.0 };
}

interface GeminiApiResponse {
  candidates?: Array<{
    content?: { parts?: Array<{ text?: string }> };
  }>;
  usageMetadata?: {
    promptTokenCount?: number;
    candidatesTokenCount?: number;
    thoughtsTokenCount?: number;
  };
}

/**
 * Paid-tier Gemini Developer API adapter using structured JSON output.
 */
export class GeminiLLMAdapter implements LLMAdapter {
  readonly providerName = 'gemini';

  constructor(
    private readonly apiKey: string,
    private readonly model: string,
    private readonly usageTracker: UsageTracker
  ) {}

  async generateStructured<T>(
    prompt: string,
    schema: z.ZodType<T, z.ZodTypeDef, unknown>,
    options: LLMGenerateOptions
  ): Promise<T> {
    this.usageTracker.assertBudgetAvailable(0.05);

    const userParts: Array<
      { text: string } | { inlineData: { mimeType: string; data: string } }
    > = [{ text: prompt }];
    for (const img of options.inlineImages ?? []) {
      userParts.push({
        inlineData: { mimeType: img.mimeType, data: img.dataBase64 },
      });
    }

    const body = {
      ...(options.systemInstruction
        ? { systemInstruction: { parts: [{ text: options.systemInstruction }] } }
        : {}),
      contents: [{ role: 'user', parts: userParts }],
      generationConfig: {
        temperature: options.temperature ?? 0.4,
        maxOutputTokens: options.maxOutputTokens ?? 8192,
        responseMimeType: 'application/json',
      },
    };

    const startedAt = new Date();
    const candidateModels = Array.from(new Set([this.model, 'gemini-3.5-flash', 'gemini-2.5-flash']));
    let activeModel = this.model;
    let res: Response | undefined;
    let lastErr: unknown;

    try {
      for (const modelCandidate of candidateModels) {
        activeModel = modelCandidate;
        const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(modelCandidate)}:generateContent?key=${encodeURIComponent(this.apiKey)}`;
        try {
          const attemptRes = await fetchWithRetry(
            url,
            {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify(body),
            },
            { timeoutMs: 120_000, maxRetries: 2, label: `Gemini API (${modelCandidate})` }
          );
          if (attemptRes.ok) {
            res = attemptRes;
            break;
          }
          const errBody = await attemptRes.text();
          lastErr = new Error(`Gemini API (${modelCandidate}) HTTP ${attemptRes.status}: ${errBody.slice(0, 400)}`);
          if (attemptRes.status !== 429 && attemptRes.status !== 503) {
            throw lastErr;
          }
        } catch (err) {
          lastErr = err;
          const msg = err instanceof Error ? err.message : String(err);
          if (!msg.includes('429') && !msg.includes('503')) {
            throw err;
          }
        }
      }

      if (!res) {
        throw lastErr instanceof Error ? lastErr : new Error('All Gemini Flash fallback models failed.');
      }

      const data = (await res.json()) as GeminiApiResponse;
      const rawText = data.candidates?.[0]?.content?.parts?.[0]?.text;
      if (!rawText) {
        throw new Error('Gemini API returned empty content.');
      }

      const inputTokens = data.usageMetadata?.promptTokenCount ?? 0;
      const outputTokens =
        (data.usageMetadata?.candidatesTokenCount ?? 0) +
        (data.usageMetadata?.thoughtsTokenCount ?? 0);

      const rates = getGeminiRatesPerMillion(activeModel);
      const costUsd =
        (inputTokens / 1_000_000) * rates.input +
        (outputTokens / 1_000_000) * rates.output;

      this.usageTracker.record({
        stage: options.stage,
        provider: this.providerName,
        operation: 'generateStructured',
        modelId: activeModel,
        unitType: 'tokens',
        inputUnits: inputTokens,
        outputUnits: outputTokens,
        estimatedCostUsd: costUsd,
        isRetry: options.isRetry ?? false,
        isMock: false,
      });

      const cleanedJson = rawText
        .trim()
        .replace(/^```json\s*/i, '')
        .replace(/^```\s*/i, '')
        .replace(/```$/i, '')
        .replace(/,\s*([}\]])/g, '$1')
        .trim();
      let parsedJson: unknown;
      try {
        parsedJson = JSON.parse(cleanedJson);
      } catch (syntaxErr) {
        const firstBrace = cleanedJson.indexOf('{');
        const lastBrace = cleanedJson.lastIndexOf('}');
        if (firstBrace !== -1 && lastBrace > firstBrace) {
          try {
            parsedJson = JSON.parse(
              cleanedJson.slice(firstBrace, lastBrace + 1).replace(/,\s*([}\]])/g, '$1')
            );
          } catch {
            if (!options.isRetry) {
              return this.generateStructured(
                `${prompt}\n\nCRITICAL: Return strictly valid RFC-8259 JSON with properly double-quoted property names and escaped quotes inside strings.`,
                schema,
                { ...options, temperature: 0.2, isRetry: true }
              );
            }
            throw syntaxErr;
          }
        } else {
          if (!options.isRetry) {
            return this.generateStructured(
              `${prompt}\n\nCRITICAL: Return strictly valid RFC-8259 JSON with properly double-quoted property names and escaped quotes inside strings.`,
              schema,
              { ...options, temperature: 0.2, isRetry: true }
            );
          }
          throw syntaxErr;
        }
      }
      const validated = schema.parse(parsedJson);

      await recordActiveBoundaryCall({
        provider: this.providerName,
        modelName: activeModel,
        toolName: 'generateStructured',
        stageIdOverride: options.stage,
        startedAt,
        status: 'completed',
        inputSummary: `stage=${options.stage}, promptChars=${prompt.length}, images=${options.inlineImages?.length ?? 0}`,
        outputSummary: `Validated JSON response (${inputTokens} in / ${outputTokens} out tokens)`,
        sanitizedInput: { stage: options.stage, promptPreview: prompt.slice(0, 200) },
        sanitizedOutput: { outputChars: cleanedJson.length, inputTokens, outputTokens },
        usage: { inputTokens, outputTokens },
        costUsd,
        costAvailable: true,
        retryAttempt: options.isRetry ? 1 : 0,
      }).catch(() => undefined);

      return validated;
    } catch (err) {
      await recordActiveBoundaryCall({
        provider: this.providerName,
        modelName: activeModel,
        toolName: 'generateStructured',
        stageIdOverride: options.stage,
        startedAt,
        status: 'failed',
        inputSummary: `stage=${options.stage}, promptChars=${prompt.length}`,
        outputSummary: 'Gemini structured generation failed',
        costUsd: null,
        costAvailable: false,
        error: err,
        retryAttempt: options.isRetry ? 1 : 0,
      }).catch(() => undefined);
      throw err;
    }
  }
}
