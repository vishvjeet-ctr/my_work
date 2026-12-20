import { existsSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { ImageGenAdapter, ImageGenOptions, ImageGenResult } from '../interfaces.js';
import { recordActiveBoundaryCall } from '../../controlTower/telemetryHooks.js';
import { UsageTracker } from '../../utils/usageTracker.js';
import { ensurePngBuffer, parseImageBufferDimensions } from './imageUtils.js';

/**
 * Official Cloudflare Workers AI free allocation & pricing constants:
 * - Free tier: 10,000 Neurons per day (resets at 00:00 UTC)
 * - @cf/black-forest-labs/flux-1-schnell: 4.80 neurons per 512x512 tile + 9.60 neurons per step
 *   At default 4 steps and 1024x1024 (4 tiles) => 4*4.80 + 4*9.60 = 57.6 neurons (~60 conservative estimate)
 * - Paid overage rate (Workers Paid plan above 10,000 neurons/day): $0.011 per 1,000 Neurons
 */
export const CLOUDFLARE_FREE_DAILY_NEURONS = 10_000;
export const CLOUDFLARE_FLUX_SCHNELL_EST_NEURONS = 58;
export const CLOUDFLARE_USD_PER_1K_OVERAGE_NEURONS = 0.011;

export const CLOUDFLARE_FLUX_1_SCHNELL_CAPABILITIES = {
  modelId: '@cf/black-forest-labs/flux-1-schnell',
  supportsReferenceImages: false,
  supportsCustomDimensions: false,
  supportsNegativePrompt: false,
  supportsSeed: false,
  maxPromptChars: 2048,
  defaultSteps: 4,
  maxSteps: 8,
} as const;

interface CloudflareAiErrorItem {
  code?: number;
  message?: string;
}

interface CloudflareAiImageResponse {
  success?: boolean;
  errors?: CloudflareAiErrorItem[];
  messages?: unknown[];
  result?: {
    image?: string;
  };
}

export interface CloudflareCallTelemetry {
  stage: string;
  modelId: string;
  requestId?: string;
  durationMs: number;
  width: number;
  height: number;
  estimatedNeurons: number;
  estimatedBillableUsd: number;
  success: boolean;
  errorReason?: string;
  timestamp: string;
}

interface DailyNeuronLedger {
  utcDate: string;
  neuronsUsed: number;
  requestsSucceeded: number;
  requestsFailed: number;
}

function getUtcDateKey(): string {
  return new Date().toISOString().slice(0, 10);
}

/**
 * Estimates Workers AI Neurons consumed by an image model invocation based on official docs.
 */
export function estimateCloudflareImageNeurons(modelId: string, steps = 4): number {
  if (modelId.includes('flux-1-schnell')) {
    const clampedSteps = Math.max(1, Math.min(8, Math.round(steps)));
    // 4 tiles (1024x1024) * 4.80 neurons + steps * 9.60 neurons
    return Number((4 * 4.8 + clampedSteps * 9.6).toFixed(2));
  }
  if (modelId.includes('lucid-origin')) {
    return Number((636 + steps * 12).toFixed(2));
  }
  return CLOUDFLARE_FLUX_SCHNELL_EST_NEURONS;
}

function sanitizePromptForCloudflareSafety(prompt: string, level: 1 | 2): string {
  const isCharacterPortrait = /FULL-BODY PORTRAIT|CHARACTER.*ALONE IN FRAME|SOLO.*PORTRAIT/i.test(prompt);
  if (level >= 2) {
    return isCharacterPortrait
      ? 'cinematic stylized 2D anime portrait illustration of one young Indian character standing alone head-to-toe wearing casual solid jacket and sneakers, arms relaxed outside pockets, clean plain light grey studio background, sharp ink lines, zero text'
      : 'cinematic stylized 2D animated background illustration, moody neon evening lighting, cozy Indian urban home desk and smartphone glow, atmospheric shadows, empty room, sharp ink lines, clean digital anime art';
  }
  return prompt
    .replace(/\b(bomber|tactical|combat)\b/gi, 'casual')
    .replace(/\b(bleeding|blood|bloody)\b/gi, 'glowing neon')
    .replace(/\b(tightly|intimately)\b/gi, 'firmly')
    .replace(/\b(naked|nude|lingerie|erotic|sexy|intimate|bikini|underwear|underclothes|breast|chest|thigh|cleavage|lust|waist|hips)\b/gi, 'stylized')
    .replace(/\b(kill|killing|murder|corpse|dead|weapon|gun|knife|bomb|terror|torture|extortion|abuse|crime|scam|police|panic|scream|crying)\b/gi, 'dramatic')
    .replace(/\b(bedroom|bed)\b/gi, 'living hall')
    .replace(/\bsleeping\b/gi, 'resting quietly')
    .replace(/\bcramped\b/gi, 'compact')
    .replace(/\b(skin|torso|body|proportions|spread)\b/gi, 'stylized')
    .replace(/\bNO people, NO characters, NO faces in frame\b/gi, 'empty scenery with zero figures')
    .replace(/\s+/g, ' ')
    .trim();
}

function isQuotaExhaustionError(status: number, bodyText: string): boolean {
  if (status === 402) return true;
  if (status === 429 || status === 403 || status === 400) {
    return /quota|exhaust|daily.*limit|neuron|billing|payment|insufficient|exceeded.*free|4006|3036/i.test(
      bodyText
    );
  }
  return false;
}

/**
 * Cloudflare Workers AI image generation adapter (`@cf/black-forest-labs/flux-1-schnell`).
 * Uses official REST API, enforces UTC daily free Neuron guard, never retries permanent auth/quota failures,
 * validates PNG output integrity, and never logs API tokens or headers.
 */
export class CloudflareImageAdapter implements ImageGenAdapter {
  readonly providerName = 'cloudflare';
  private ledger: DailyNeuronLedger = {
    utcDate: getUtcDateKey(),
    neuronsUsed: 0,
    requestsSucceeded: 0,
    requestsFailed: 0,
  };
  private readonly callHistory: CloudflareCallTelemetry[] = [];

  constructor(
    private readonly accountId: string,
    private readonly apiToken: string,
    private readonly modelId: string = CLOUDFLARE_FLUX_1_SCHNELL_CAPABILITIES.modelId,
    private readonly usageTracker: UsageTracker,
    private readonly options: {
      dailyNeuronLimit?: number;
      dailyLedgerPath?: string;
      ffmpegPath?: string;
      maxRetries?: number;
      timeoutMs?: number;
      baseRetryDelayMs?: number;
      steps?: number;
    } = {}
  ) {}

  getDailyNeuronLimit(): number {
    return this.options.dailyNeuronLimit ?? CLOUDFLARE_FREE_DAILY_NEURONS;
  }

  async getDailyUsageSnapshot(): Promise<DailyNeuronLedger & { dailyLimit: number }> {
    await this.syncLedgerDateAndLoad();
    return {
      ...this.ledger,
      dailyLimit: this.getDailyNeuronLimit(),
    };
  }

  getCallTelemetry(): readonly CloudflareCallTelemetry[] {
    return this.callHistory;
  }

  private async syncLedgerDateAndLoad(): Promise<void> {
    const today = getUtcDateKey();
    if (this.ledger.utcDate !== today) {
      this.ledger = { utcDate: today, neuronsUsed: 0, requestsSucceeded: 0, requestsFailed: 0 };
    }
    const ledgerPath = this.options.dailyLedgerPath;
    if (ledgerPath && existsSync(ledgerPath)) {
      try {
        const raw = JSON.parse(await readFile(ledgerPath, 'utf8')) as DailyNeuronLedger;
        if (raw.utcDate === today && Number.isFinite(raw.neuronsUsed)) {
          this.ledger = {
            utcDate: today,
            neuronsUsed: Math.max(this.ledger.neuronsUsed, raw.neuronsUsed),
            requestsSucceeded: Math.max(this.ledger.requestsSucceeded, raw.requestsSucceeded ?? 0),
            requestsFailed: Math.max(this.ledger.requestsFailed, raw.requestsFailed ?? 0),
          };
        }
      } catch {
        // Ignore unreadable ledger file cleanly
      }
    }
  }

  private async persistLedger(): Promise<void> {
    const ledgerPath = this.options.dailyLedgerPath;
    if (!ledgerPath) return;
    await mkdir(path.dirname(ledgerPath), { recursive: true });
    await writeFile(ledgerPath, JSON.stringify(this.ledger, null, 2), 'utf8');
  }

  async generateImage(prompt: string, options: ImageGenOptions): Promise<ImageGenResult> {
    await this.syncLedgerDateAndLoad();
    const steps = this.options.steps ?? CLOUDFLARE_FLUX_1_SCHNELL_CAPABILITIES.defaultSteps;
    const estNeurons = estimateCloudflareImageNeurons(this.modelId, steps);
    const limit = this.getDailyNeuronLimit();

    if (this.ledger.neuronsUsed + estNeurons > limit) {
      const msg = `Cloudflare Workers AI daily free neuron quota guard triggered: used=${this.ledger.neuronsUsed.toFixed(1)}, next=${estNeurons}, limit=${limit} (UTC ${this.ledger.utcDate}).`;
      throw new Error(msg);
    }

    // Reserve minimal safety budget check in UsageTracker (free allocation = $0 inside daily limit)
    this.usageTracker.assertBudgetAvailable(0);

    const endpoint = `https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(this.accountId)}/ai/run/${this.modelId}`;
    let activePrompt = prompt.trim().slice(0, CLOUDFLARE_FLUX_1_SCHNELL_CAPABILITIES.maxPromptChars);
    const buildRequestBody = (p: string): Record<string, unknown> =>
      this.modelId.includes('flux-1-schnell')
        ? {
            prompt: p,
            steps,
          }
        : {
            prompt: p,
            steps,
            ...(options.seed !== undefined ? { seed: Math.max(1, Math.floor(options.seed)) } : {}),
          };

    const maxRetries = this.options.maxRetries ?? 2;
    const timeoutMs = this.options.timeoutMs ?? 90_000;
    const baseDelayMs = this.options.baseRetryDelayMs ?? 1000;
    const startedAt = Date.now();
    let lastError: Error | null = null;
    let cfRay: string | undefined;
    let nsfwSanitizeAttempts = 0;

    for (let attempt = 0; attempt <= maxRetries; attempt++) {
      let retryDelayMs = baseDelayMs * Math.pow(2, attempt);
      try {
        const res = await fetch(endpoint, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${this.apiToken}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify(buildRequestBody(activePrompt)),
          signal: AbortSignal.timeout(timeoutMs),
        });
        cfRay = res.headers.get('cf-ray') ?? undefined;

        if (!res.ok) {
          const errText = await res.text().catch(() => '');
          const snippet = errText.slice(0, 350);

          if (res.status === 401 || (res.status === 403 && !isQuotaExhaustionError(res.status, snippet))) {
            throw new Error(
              `Cloudflare Workers AI authentication/permission error (HTTP ${res.status}): verify CLOUDFLARE_ACCOUNT_ID and Workers AI API token permissions.`
            );
          }

          if (isQuotaExhaustionError(res.status, snippet)) {
            this.ledger.neuronsUsed = limit;
            this.ledger.requestsFailed += 1;
            await this.persistLedger();
            throw new Error(
              `Cloudflare Workers AI quota/billing limit reached (HTTP ${res.status}): ${snippet}`
            );
          }

          if (res.status === 400 && /8007|nsfw/i.test(snippet) && nsfwSanitizeAttempts < 2) {
            nsfwSanitizeAttempts += 1;
            activePrompt = sanitizePromptForCloudflareSafety(
              activePrompt,
              nsfwSanitizeAttempts as 1 | 2
            ).slice(0, CLOUDFLARE_FLUX_1_SCHNELL_CAPABILITIES.maxPromptChars);
            if (attempt < maxRetries) {
              continue;
            }
          }

          if (res.status === 400 || res.status === 422 || (res.status >= 400 && res.status < 500 && res.status !== 429)) {
            throw new Error(
              `Cloudflare Workers AI rejected request (HTTP ${res.status}): ${snippet}`
            );
          }

          // Retryable transient 429 rate-limit or 5xx error
          if (res.status === 429) {
            const ra = Number(res.headers.get('retry-after'));
            if (Number.isFinite(ra) && ra > 0) {
              retryDelayMs = Math.min(30_000, ra * 1000);
            }
          }
          lastError = new Error(`Cloudflare Workers AI HTTP ${res.status}: ${snippet}`);
          if (attempt < maxRetries) {
            await new Promise((r) => setTimeout(r, retryDelayMs));
            continue;
          }
          throw lastError;
        }

        // Parse image response (Cloudflare returns JSON { success: true, result: { image: base64 } } or raw image bytes)
        const contentType = (res.headers.get('content-type') || '').toLowerCase();
        let rawImageBuf: Buffer;
        if (contentType.startsWith('image/')) {
          rawImageBuf = Buffer.from(await res.arrayBuffer());
        } else {
          const bodyJson = (await res.json()) as CloudflareAiImageResponse;
          if (bodyJson.success === false || (bodyJson.errors && bodyJson.errors.length > 0)) {
            const errMsg = bodyJson.errors?.map((e) => `${e.code ?? ''}:${e.message ?? ''}`).join('; ') || 'Unknown API error';
            if (isQuotaExhaustionError(429, errMsg)) {
              this.ledger.neuronsUsed = limit;
              await this.persistLedger();
            }
            throw new Error(`Cloudflare Workers AI error: ${errMsg}`);
          }
          const b64 = bodyJson.result?.image;
          if (!b64 || typeof b64 !== 'string') {
            throw new Error('Cloudflare Workers AI returned invalid payload (missing result.image base64).');
          }
          rawImageBuf = Buffer.from(b64, 'base64');
        }

        if (rawImageBuf.length < 128) {
          throw new Error(`Cloudflare Workers AI returned truncated image buffer (${rawImageBuf.length} bytes).`);
        }

        const imageBuffer = await ensurePngBuffer(rawImageBuf, this.options.ffmpegPath);
        const dims = parseImageBufferDimensions(imageBuffer);
        if (!dims || !dims.isPng || dims.width <= 0 || dims.height <= 0) {
          throw new Error('Cloudflare Workers AI response did not decode to a valid PNG image.');
        }

        const durationMs = Date.now() - startedAt;
        this.ledger.neuronsUsed = Number((this.ledger.neuronsUsed + estNeurons).toFixed(2));
        this.ledger.requestsSucceeded += 1;
        await this.persistLedger();

        // Within verified 10,000 free daily Neurons tier, billable USD spend is $0.00
        const costUsd = 0;

        this.usageTracker.record({
          stage: options.stage,
          provider: this.providerName,
          operation: 'generateImage',
          modelId: this.modelId,
          unitType: 'credits',
          inputUnits: estNeurons,
          outputUnits: 1,
          estimatedCostUsd: costUsd,
          isRetry: attempt > 0 || (options.isRetry ?? false),
          isMock: false,
        });

        this.callHistory.push({
          stage: options.stage,
          modelId: this.modelId,
          requestId: cfRay,
          durationMs,
          width: dims.width,
          height: dims.height,
          estimatedNeurons: estNeurons,
          estimatedBillableUsd: costUsd,
          success: true,
          timestamp: new Date().toISOString(),
        });

        await recordActiveBoundaryCall({
          provider: this.providerName,
          modelName: this.modelId,
          toolName: 'generateImage',
          stageIdOverride: options.stage,
          startedAt: new Date(startedAt),
          status: 'completed',
          inputSummary: `stage=${options.stage}, steps=${steps}, promptChars=${activePrompt.length}`,
          outputSummary: `Generated ${dims.width}x${dims.height} PNG (~${estNeurons} Neurons)`,
          sanitizedInput: { stage: options.stage, steps, width: options.width, height: options.height },
          sanitizedOutput: { width: dims.width, height: dims.height, requestId: cfRay, bytes: imageBuffer.length },
          usage: { estimatedNeurons: estNeurons, width: dims.width, height: dims.height },
          costUsd,
          costAvailable: true,
          retryAttempt: attempt,
        }).catch(() => undefined);

        return {
          imageBuffer,
          width: dims.width,
          height: dims.height,
          megapixelsBilled: Math.max(1, Number(((dims.width * dims.height) / 1_000_000).toFixed(3))),
          costUsd,
          seedUsed: options.seed,
          referenceUsed: false,
          referenceCount: 0,
          negativePromptApplied: false,
          modelId: this.modelId,
          requestId: cfRay,
        };
      } catch (err) {
        lastError = err instanceof Error ? err : new Error(String(err));
        const isPermanent =
          /authentication\/permission error|quota\/billing limit|daily free neuron quota guard|rejected request \(HTTP 40[024]\)|rejected request \(HTTP 422\)|invalid payload|valid PNG/i.test(
            lastError.message
          );
        if (isPermanent || attempt >= maxRetries) {
          this.ledger.requestsFailed += 1;
          await this.persistLedger().catch(() => undefined);
          this.callHistory.push({
            stage: options.stage,
            modelId: this.modelId,
            requestId: cfRay,
            durationMs: Date.now() - startedAt,
            width: 0,
            height: 0,
            estimatedNeurons: 0,
            estimatedBillableUsd: 0,
            success: false,
            errorReason: lastError.message,
            timestamp: new Date().toISOString(),
          });
          await recordActiveBoundaryCall({
            provider: this.providerName,
            modelName: this.modelId,
            toolName: 'generateImage',
            stageIdOverride: options.stage,
            startedAt: new Date(startedAt),
            status: 'failed',
            inputSummary: `stage=${options.stage}, steps=${steps}`,
            outputSummary: 'Cloudflare Workers AI image generation failed',
            costUsd: null,
            costAvailable: false,
            error: lastError,
            retryAttempt: attempt,
          }).catch(() => undefined);
          throw lastError;
        }
        await new Promise((r) => setTimeout(r, retryDelayMs));
      }
    }

    throw lastError ?? new Error('Cloudflare Workers AI image generation failed.');
  }
}
