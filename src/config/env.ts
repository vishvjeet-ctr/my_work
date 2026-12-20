import 'dotenv/config';
import { z } from 'zod';

const BooleanFlagSchema = z
  .union([z.boolean(), z.string()])
  .transform((val) => {
    if (typeof val === 'boolean') return val;
    return ['1', 'true', 'yes', 'on'].includes(val.trim().toLowerCase());
  });

const OptionalTrimmedString = z
  .string()
  .optional()
  .transform((val) => {
    const trimmed = val?.trim();
    return trimmed && trimmed.length > 0 ? trimmed : undefined;
  });

/**
 * Validates an IANA time zone identifier using Intl.DateTimeFormat.
 */
export function isValidTimeZone(timeZone: string): boolean {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone }).format(new Date());
    return true;
  } catch {
    return false;
  }
}

/**
 * Validates a standard 5-field cron expression (`minute hour day-of-month month day-of-week`).
 */
export function isValidCronExpression(expr: string): boolean {
  const parts = expr.trim().split(/\s+/);
  if (parts.length !== 5) return false;

  const ranges: Array<[number, number]> = [
    [0, 59], // minute
    [0, 23], // hour
    [1, 31], // day of month
    [1, 12], // month
    [0, 7], // day of week (0 or 7 = Sunday)
  ];

  const tokenRegex = /^(\*|\d+(-\d+)?)(\/\d+)?$/;
  for (let i = 0; i < 5; i++) {
    const field = parts[i]!;
    const [min, max] = ranges[i]!;
    const items = field.split(',');
    for (const item of items) {
      if (!tokenRegex.test(item)) return false;
      const [base, stepStr] = item.split('/');
      if (stepStr !== undefined) {
        const step = Number(stepStr);
        if (!Number.isInteger(step) || step < 1) return false;
      }
      if (base && base !== '*') {
        const [startStr, endStr] = base.split('-');
        const start = Number(startStr);
        if (!Number.isInteger(start) || start < min || start > max) return false;
        if (endStr !== undefined) {
          const end = Number(endStr);
          if (!Number.isInteger(end) || end < min || end > max || end < start) return false;
        }
      }
    }
  }
  return true;
}

const TELEGRAM_TOKEN_REGEX = /^\d{5,}:[A-Za-z0-9_-]{20,}$/;
const SINGLE_CHAT_ID_REGEX = /^-?\d+$/;
const WEBHOOK_SECRET_REGEX = /^[A-Za-z0-9_-]{1,256}$/;

const EnvSchema = z
  .object({
    NODE_ENV: z.string().optional(),
    PIPELINE_MODE: z.enum(['mock', 'live']).default('mock'),

    GEMINI_API_KEY: z.string().optional(),
    GEMINI_MODEL: z.string().default('gemini-3.8-flash'),

    TAVILY_API_KEY: z.string().optional(),
    YOUTUBE_API_KEY: z.string().optional(),

    TTS_PROVIDER: z.enum(['kokoro', 'gemini_tts']).default('kokoro'),
    GEMINI_TTS_MODEL: z.string().default('gemini-3.8-flash-tts'),
    KOKORO_MODEL_ID: z.string().default('onnx-community/Kokoro-82M-v1.0-ONNX'),
    KOKORO_VOICE: z.string().default('am_michael'),
    KOKORO_DTYPE: z.enum(['fp32', 'fp16', 'q8', 'q4', 'q4f16']).default('q8'),
    KOKORO_DEVICE: z.enum(['cpu', 'wasm', 'webgpu']).default('cpu'),
    KOKORO_CACHE_DIR: z.string().default('./models/kokoro'),

    PEXELS_API_KEY: z.string().optional(),
    PIXABAY_API_KEY: z.string().optional(),

    ENABLE_IMAGE_GENERATION: BooleanFlagSchema.default(false),
    FAL_KEY: z.string().optional(),

    FFMPEG_PATH: z.string().optional(),
    FFPROBE_PATH: z.string().optional(),

    DEFAULT_BGM_PATH: z.string().optional(),
    MAX_JOB_COST_USD: z.coerce.number().positive().default(2.0),

    // Phase 2 persistence, queue, workers, and object storage (defaults support local Docker compose)
    MONGODB_URI: z.string().default('mongodb://127.0.0.1:27017/yt_factory?replicaSet=rs0'),
    REDIS_URL: z.string().default('redis://127.0.0.1:6379'),
    STORAGE_PROVIDER: z.enum(['b2', 'r2', 'local_s3']).default('r2'),
    B2_KEY_ID: z.string().optional(),
    B2_APPLICATION_KEY: z.string().optional(),
    B2_BUCKET_NAME: z.string().default('syatemWork'),
    B2_ENDPOINT: z.string().default('https://s3.us-east-005.backblazeb2.com'),
    B2_REGION: z.string().default('us-east-005'),
    B2_FORCE_PATH_STYLE: BooleanFlagSchema.default(true),
    R2_ACCOUNT_ID: z.string().optional(),
    R2_ENDPOINT: z.string().optional(),
    R2_REGION: z.string().default('auto'),
    R2_BUCKET: z.string().default('yt-factory-media'),
    R2_ACCESS_KEY_ID: z.string().default('minioadmin'),
    R2_SECRET_ACCESS_KEY: z.string().default('minioadmin'),
    R2_FORCE_PATH_STYLE: BooleanFlagSchema.default(true),
    WORKER_LEASE_MS: z.coerce.number().int().min(500).default(120000),
    WORKER_HEARTBEAT_MS: z.coerce.number().int().min(100).default(20000),
    OUTBOX_POLL_MS: z.coerce.number().int().min(50).default(500),
    RECLAIMER_POLL_MS: z.coerce.number().int().min(100).default(3000),

    // Daily automation & single-admin Telegram approval gate
    DAILY_SCHEDULE_CRON: z
      .string()
      .default('0 9 * * *')
      .refine((val) => isValidCronExpression(val), {
        message: 'DAILY_SCHEDULE_CRON must be a valid 5-field cron expression (e.g. "0 9 * * *").',
      }),
    DAILY_TIMEZONE: z
      .string()
      .default('Asia/Kolkata')
      .refine((val) => isValidTimeZone(val), {
        message: 'DAILY_TIMEZONE must be a valid IANA timezone (e.g. "Asia/Kolkata").',
      }),
    DAILY_SHORTS_TARGET: z.coerce
      .number()
      .int()
      .min(1, 'DAILY_SHORTS_TARGET must be a positive integer (>= 1).')
      .max(20)
      .default(1),
    TREND_SCAN_INTERVAL_MIN: z.coerce
      .number()
      .int()
      .min(5, 'TREND_SCAN_INTERVAL_MIN must be at least 5 minutes.')
      .max(1440)
      .default(120),
    TELEGRAM_BOT_TOKEN: OptionalTrimmedString,
    TELEGRAM_ADMIN_CHAT_ID: OptionalTrimmedString,
    TELEGRAM_WEBHOOK_SECRET: OptionalTrimmedString,
    TELEGRAM_WEBHOOK_PUBLIC_URL: OptionalTrimmedString,

    // AI Animated Story Series Factory (5-Episode Daily Studio)
    CONTENT_MODE: z.enum(['animated_story_series', 'single_short']).default('animated_story_series'),
    DAILY_SERIES_TARGET: z.coerce.number().int().min(1).max(5).default(1),
    EPISODES_PER_SERIES: z.coerce.number().int().min(1).max(10).default(5),
    EPISODE_MIN_DURATION_SEC: z.coerce.number().int().min(30).max(300).default(72),
    EPISODE_MAX_DURATION_SEC: z.coerce.number().int().min(45).max(360).default(108),
    EPISODE_TARGET_DURATION_SEC: z.coerce.number().int().min(30).max(300).default(90),
    SERIES_GENERATION_CRON: z
      .string()
      .default('0 4 * * *')
      .refine((val) => isValidCronExpression(val), {
        message: 'SERIES_GENERATION_CRON must be a valid 5-field cron expression (e.g. "0 4 * * *").',
      }),
    SERIES_TIMEZONE: z
      .string()
      .default('Asia/Kolkata')
      .refine((val) => isValidTimeZone(val), {
        message: 'SERIES_TIMEZONE must be a valid IANA timezone (e.g. "Asia/Kolkata").',
      }),
    SERIES_RELEASE_TIME: z
      .string()
      .default('09:00')
      .refine((val) => /^([01]\d|2[0-3]):[0-5]\d$/.test(val.trim()), {
        message: 'SERIES_RELEASE_TIME must be HH:MM in 24-hour format (e.g. "09:00").',
      }),
    SERIES_RELEASE_INTERVAL_DAYS: z.coerce.number().int().min(1).max(14).default(1),
    MAX_QUEUED_SERIES: z.coerce.number().int().min(1).max(20).default(3),
    SERIES_APPROVAL_MODE: z.enum(['whole_series', 'per_episode']).default('per_episode'),
    IMAGE_GEN_PROVIDER: z
      .enum(['fal_flux', 'fal_flux_kontext', 'gemini_image', 'cloudflare', 'mock'])
      .default('fal_flux'),
    GEMINI_IMAGE_MODEL: z.string().default('gemini-3.1-flash-image'),
    CLOUDFLARE_ACCOUNT_ID: OptionalTrimmedString,
    CLOUDFLARE_API_TOKEN: OptionalTrimmedString,
    CLOUDFLARE_IMAGE_MODEL: z.string().default('@cf/black-forest-labs/flux-1-schnell'),
    CLOUDFLARE_DAILY_NEURON_LIMIT: z.coerce.number().int().min(100).max(100000).default(10000),
    STORY_WORKER_CONCURRENCY: z.coerce.number().int().min(1).max(10).default(2),
    STORY_IMAGE_CONCURRENCY: z.coerce.number().int().min(1).max(6).default(2),
    STORY_FFMPEG_CONCURRENCY: z.coerce.number().int().min(1).max(6).default(2),
    ENABLE_STORY_I2V: BooleanFlagSchema.default(false),
    STORY_I2V_MODEL: z
      .enum(['fal-ai/ltx-2.3/image-to-video/fast', 'fal-ai/wan/v2.2-a14b/image-to-video'])
      .default('fal-ai/ltx-2.3/image-to-video/fast'),
    STORY_I2V_MAX_CLIPS: z.coerce.number().int().min(0).max(6).default(2),

    // YouTube Data API v3 OAuth 2.0 (Private Scheduled by default; private_only omits schedule; optional Public only after explicit Telegram approval)
    YOUTUBE_AUTO_PUBLISH_AFTER_APPROVAL: BooleanFlagSchema.default(true),
    YOUTUBE_UPLOAD_PRIVACY: z.enum(['private_scheduled', 'private_only', 'public']).default('private_scheduled'),
    YOUTUBE_CLIENT_ID: OptionalTrimmedString,
    YOUTUBE_CLIENT_SECRET: OptionalTrimmedString,
    YOUTUBE_REFRESH_TOKEN: OptionalTrimmedString,
    YOUTUBE_CHANNEL_ID: OptionalTrimmedString,

    // AI Agent Control Tower (Optional Admin Auth & Session Signing)
    CONTROL_TOWER_ADMIN_TOKEN: OptionalTrimmedString,
    CONTROL_TOWER_SESSION_SECRET: OptionalTrimmedString,
  })
  .superRefine((data, ctx) => {
    if (data.TELEGRAM_BOT_TOKEN && !TELEGRAM_TOKEN_REGEX.test(data.TELEGRAM_BOT_TOKEN)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['TELEGRAM_BOT_TOKEN'],
        message: 'TELEGRAM_BOT_TOKEN must match official BotFather format "<bot_id>:<token>".',
      });
    }

    if (data.TELEGRAM_ADMIN_CHAT_ID) {
      if (data.TELEGRAM_ADMIN_CHAT_ID.includes(',')) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['TELEGRAM_ADMIN_CHAT_ID'],
          message:
            'TELEGRAM_ADMIN_CHAT_ID must be a single numeric Telegram chat ID (multi-admin lists are not supported).',
        });
      } else if (!SINGLE_CHAT_ID_REGEX.test(data.TELEGRAM_ADMIN_CHAT_ID)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['TELEGRAM_ADMIN_CHAT_ID'],
          message: 'TELEGRAM_ADMIN_CHAT_ID must be a valid numeric Telegram chat ID.',
        });
      }
    }

    if (data.TELEGRAM_WEBHOOK_SECRET && !WEBHOOK_SECRET_REGEX.test(data.TELEGRAM_WEBHOOK_SECRET)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['TELEGRAM_WEBHOOK_SECRET'],
        message:
          'TELEGRAM_WEBHOOK_SECRET must contain 1-256 characters matching [A-Za-z0-9_-].',
      });
    }

    if (data.TELEGRAM_WEBHOOK_PUBLIC_URL) {
      let parsedUrl: URL | null = null;
      try {
        parsedUrl = new URL(data.TELEGRAM_WEBHOOK_PUBLIC_URL);
      } catch {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['TELEGRAM_WEBHOOK_PUBLIC_URL'],
          message: 'TELEGRAM_WEBHOOK_PUBLIC_URL must be a valid URL.',
        });
      }
      if (parsedUrl) {
        const isProd = data.NODE_ENV?.trim().toLowerCase() === 'production';
        if (isProd && parsedUrl.protocol !== 'https:') {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: ['TELEGRAM_WEBHOOK_PUBLIC_URL'],
            message: 'TELEGRAM_WEBHOOK_PUBLIC_URL must use HTTPS in production.',
          });
        } else if (parsedUrl.protocol !== 'https:' && parsedUrl.protocol !== 'http:') {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: ['TELEGRAM_WEBHOOK_PUBLIC_URL'],
            message: 'TELEGRAM_WEBHOOK_PUBLIC_URL must use http:// or https://.',
          });
        }
      }
    }

    if (
      data.EPISODE_MIN_DURATION_SEC > data.EPISODE_TARGET_DURATION_SEC ||
      data.EPISODE_TARGET_DURATION_SEC > data.EPISODE_MAX_DURATION_SEC
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['EPISODE_TARGET_DURATION_SEC'],
        message:
          'EPISODE_MIN_DURATION_SEC <= EPISODE_TARGET_DURATION_SEC <= EPISODE_MAX_DURATION_SEC must hold.',
      });
    }
  });

export type AppEnv = z.infer<typeof EnvSchema>;

/**
 * Loads and validates Phase 1, Phase 2, and Telegram/automation environment variables.
 */
export function loadEnv(overrides: Partial<NodeJS.ProcessEnv> = {}): AppEnv {
  const parsed = EnvSchema.safeParse({ ...process.env, ...overrides });
  if (!parsed.success) {
    throw new Error(`Invalid environment configuration: ${parsed.error.message}`);
  }
  return parsed.data;
}

/**
 * Returns true when Telegram bot token is configured.
 */
export function isTelegramEnabled(env: AppEnv): boolean {
  return Boolean(env.TELEGRAM_BOT_TOKEN?.trim());
}

/**
 * Validates required Telegram credentials before active Telegram operations.
 * Never silently treats missing credentials as successful delivery.
 */
export function assertTelegramEnv(
  env: AppEnv,
  options: { requireAdminChatId?: boolean; requireWebhook?: boolean } = {}
): void {
  const missing: string[] = [];
  if (!env.TELEGRAM_BOT_TOKEN?.trim()) {
    missing.push('TELEGRAM_BOT_TOKEN');
  }
  if (options.requireAdminChatId && !env.TELEGRAM_ADMIN_CHAT_ID?.trim()) {
    missing.push('TELEGRAM_ADMIN_CHAT_ID');
  }
  if (options.requireWebhook) {
    if (!env.TELEGRAM_WEBHOOK_PUBLIC_URL?.trim()) missing.push('TELEGRAM_WEBHOOK_PUBLIC_URL');
    if (!env.TELEGRAM_WEBHOOK_SECRET?.trim()) missing.push('TELEGRAM_WEBHOOK_SECRET');
  }
  if (missing.length > 0) {
    throw new Error(`Missing required Telegram configuration: ${missing.join(', ')}.`);
  }
  if (options.requireWebhook && env.TELEGRAM_WEBHOOK_PUBLIC_URL) {
    const parsed = new URL(env.TELEGRAM_WEBHOOK_PUBLIC_URL);
    if (parsed.protocol !== 'https:') {
      throw new Error('TELEGRAM_WEBHOOK_PUBLIC_URL must use HTTPS for Telegram webhooks.');
    }
  }
}

/**
 * Verifies required credentials exist when running in live mode.
 */
export function assertLiveEnv(env: AppEnv): void {
  const missing: string[] = [];
  if (!env.GEMINI_API_KEY?.trim()) missing.push('GEMINI_API_KEY');
  if (!env.TAVILY_API_KEY?.trim()) missing.push('TAVILY_API_KEY');
  if (env.ENABLE_IMAGE_GENERATION) {
    if (env.IMAGE_GEN_PROVIDER === 'cloudflare') {
      if (!env.CLOUDFLARE_ACCOUNT_ID?.trim()) missing.push('CLOUDFLARE_ACCOUNT_ID');
      if (!env.CLOUDFLARE_API_TOKEN?.trim()) missing.push('CLOUDFLARE_API_TOKEN');
    } else if (env.IMAGE_GEN_PROVIDER !== 'gemini_image' && !env.FAL_KEY?.trim()) {
      missing.push('FAL_KEY (required when ENABLE_IMAGE_GENERATION=true)');
    }
  }

  if (missing.length > 0) {
    throw new Error(
      `Live mode requires environment variables: ${missing.join(', ')}. Use PIPELINE_MODE=mock for zero-cost offline execution.`
    );
  }
}

/**
 * Checks whether YouTube OAuth 2.0 credentials for private upload & scheduled publishing are configured.
 */
export function isYouTubeOAuthConfigured(env: AppEnv): boolean {
  return Boolean(
    env.YOUTUBE_CLIENT_ID?.trim() &&
      env.YOUTUBE_CLIENT_SECRET?.trim() &&
      env.YOUTUBE_REFRESH_TOKEN?.trim()
  );
}

/**
 * Validates required YouTube OAuth 2.0 credentials before uploading/scheduling videos.
 */
export function assertYouTubeOAuthEnv(env: AppEnv): void {
  const missing: string[] = [];
  if (!env.YOUTUBE_CLIENT_ID?.trim()) missing.push('YOUTUBE_CLIENT_ID');
  if (!env.YOUTUBE_CLIENT_SECRET?.trim()) missing.push('YOUTUBE_CLIENT_SECRET');
  if (!env.YOUTUBE_REFRESH_TOKEN?.trim()) missing.push('YOUTUBE_REFRESH_TOKEN');
  if (missing.length > 0) {
    throw new Error(
      `YouTube private upload & scheduling requires OAuth credentials: ${missing.join(', ')}.`
    );
  }
}

/**
 * Validates that live character-art image generation is enabled and configured.
 */
export function assertStoryImageGenEnv(env: AppEnv): void {
  if (env.PIPELINE_MODE === 'live') {
    if (!env.ENABLE_IMAGE_GENERATION) {
      throw new Error(
        'Production blocker: ENABLE_IMAGE_GENERATION=true is required for live animated character-art generation.'
      );
    }
    if (env.IMAGE_GEN_PROVIDER === 'cloudflare') {
      const missing: string[] = [];
      if (!env.CLOUDFLARE_ACCOUNT_ID?.trim()) missing.push('CLOUDFLARE_ACCOUNT_ID');
      if (!env.CLOUDFLARE_API_TOKEN?.trim()) missing.push('CLOUDFLARE_API_TOKEN');
      if (missing.length > 0) {
        throw new Error(
          `Production blocker: ${missing.join(', ')} required when IMAGE_GEN_PROVIDER=cloudflare in live mode.`
        );
      }
      return;
    }
    if (env.IMAGE_GEN_PROVIDER === 'gemini_image') {
      if (!env.GEMINI_API_KEY?.trim()) {
        throw new Error(
          'Production blocker: GEMINI_API_KEY is required when IMAGE_GEN_PROVIDER=gemini_image in live mode.'
        );
      }
      return;
    }
    if (!env.FAL_KEY?.trim()) {
      throw new Error(
        'Production blocker: FAL_KEY is required when ENABLE_IMAGE_GENERATION=true in live mode.'
      );
    }
  }
}

/**
 * Validates required credentials exist for the configured object storage provider.
 */
export function assertStorageEnv(env: AppEnv): void {
  if (env.STORAGE_PROVIDER === 'b2') {
    const missing: string[] = [];
    if (!env.B2_KEY_ID?.trim()) missing.push('B2_KEY_ID');
    if (!env.B2_APPLICATION_KEY?.trim()) missing.push('B2_APPLICATION_KEY');
    if (!env.B2_BUCKET_NAME?.trim()) missing.push('B2_BUCKET_NAME');
    if (!env.B2_ENDPOINT?.trim()) missing.push('B2_ENDPOINT');
    if (!env.B2_REGION?.trim()) missing.push('B2_REGION');
    if (missing.length > 0) {
      throw new Error(
        `STORAGE_PROVIDER=b2 requires environment variables: ${missing.join(', ')}.`
      );
    }
  }
}

/**
 * Resolves the S3/R2 endpoint URL from explicit R2_ENDPOINT or Cloudflare R2_ACCOUNT_ID.
 */
export function resolveR2Endpoint(env: AppEnv): string {
  if (env.R2_ENDPOINT?.trim()) {
    return env.R2_ENDPOINT.trim();
  }
  if (env.R2_ACCOUNT_ID?.trim()) {
    return `https://${env.R2_ACCOUNT_ID.trim()}.r2.cloudflarestorage.com`;
  }
  return 'http://127.0.0.1:9000';
}
