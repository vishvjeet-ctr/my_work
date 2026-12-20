import { timingSafeEqual } from 'node:crypto';
import { Request, Response, Router } from 'express';
import { z } from 'zod';
import { AppEnv } from '../config/env.js';
import { ObjectStorageProvider } from '../storage/interfaces.js';
import { logger } from '../utils/logger.js';
import { HttpTelegramClient, sanitizeTelegramErrorMessage, TelegramClient, TelegramUpdate } from './telegramClient.js';
import { handleTelegramUpdate } from './telegramCommands.js';

const TelegramUpdatePayloadSchema = z
  .object({
    update_id: z.number().int().nonnegative(),
    message: z.record(z.unknown()).optional(),
    edited_message: z.record(z.unknown()).optional(),
    channel_post: z.record(z.unknown()).optional(),
    edited_channel_post: z.record(z.unknown()).optional(),
    callback_query: z.record(z.unknown()).optional(),
  })
  .passthrough();

/**
 * Constant-time comparison of the X-Telegram-Bot-Api-Secret-Token header against TELEGRAM_WEBHOOK_SECRET.
 */
export function verifyWebhookSecretToken(
  providedHeader: string | undefined,
  expectedSecret: string | undefined
): boolean {
  const expected = expectedSecret?.trim();
  const provided = providedHeader?.trim();
  if (!expected || !provided) return false;

  const expectedBuf = Buffer.from(expected, 'utf8');
  const providedBuf = Buffer.from(provided, 'utf8');
  if (expectedBuf.length !== providedBuf.length) {
    return false;
  }
  return timingSafeEqual(expectedBuf, providedBuf);
}

/**
 * Simple in-memory sliding-window rate limiter for webhook endpoint protection.
 */
export class WebhookRateLimiter {
  private readonly hits = new Map<string, number[]>();

  constructor(
    private readonly maxRequests = 120,
    private readonly windowMs = 60_000
  ) {}

  allow(key: string, nowMs = Date.now()): boolean {
    const cutoff = nowMs - this.windowMs;
    const prev = (this.hits.get(key) ?? []).filter((ts) => ts > cutoff);
    if (prev.length >= this.maxRequests) {
      this.hits.set(key, prev);
      return false;
    }
    prev.push(nowMs);
    this.hits.set(key, prev);
    return true;
  }
}

/**
 * Creates the Express router handling POST /api/telegram/webhook with secret validation,
 * request schema validation, rate limiting, and idempotent update processing.
 */
export function createTelegramWebhookRouter(deps: {
  env: AppEnv;
  storage?: ObjectStorageProvider;
  clientFactory?: (token: string) => TelegramClient;
  rateLimiter?: WebhookRateLimiter;
}): Router {
  const router = Router();
  const limiter = deps.rateLimiter ?? new WebhookRateLimiter(120, 60_000);

  router.post('/', async (req: Request, res: Response) => {
    const clientIp = req.ip ?? req.socket.remoteAddress ?? 'unknown';
    if (!limiter.allow(clientIp)) {
      res.status(429).json({ error: 'Rate limit exceeded for Telegram webhook' });
      return;
    }

    const expectedSecret = deps.env.TELEGRAM_WEBHOOK_SECRET?.trim();
    if (!expectedSecret) {
      res.status(503).json({ error: 'TELEGRAM_WEBHOOK_SECRET not configured' });
      return;
    }

    const providedHeader = req.header('x-telegram-bot-api-secret-token');
    if (!verifyWebhookSecretToken(providedHeader, expectedSecret)) {
      res.status(401).json({ error: 'Invalid Telegram webhook secret token' });
      return;
    }

    if (!deps.env.TELEGRAM_BOT_TOKEN?.trim()) {
      res.status(503).json({ error: 'TELEGRAM_BOT_TOKEN not configured' });
      return;
    }

    const parsed = TelegramUpdatePayloadSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'Invalid Telegram update payload' });
      return;
    }

    try {
      const client = deps.clientFactory
        ? deps.clientFactory(deps.env.TELEGRAM_BOT_TOKEN)
        : new HttpTelegramClient(deps.env.TELEGRAM_BOT_TOKEN);

      const out = await handleTelegramUpdate({
        env: deps.env,
        client,
        update: parsed.data as unknown as TelegramUpdate,
        storage: deps.storage,
      });
      res.status(200).json({ ok: true, ...out });
    } catch (err) {
      const safeMsg = sanitizeTelegramErrorMessage(err instanceof Error ? err.message : String(err));
      logger.error({ updateId: parsed.data.update_id, err: safeMsg }, 'Telegram webhook handler error');
      res.status(500).json({ error: 'Webhook processing error' });
    }
  });

  return router;
}
