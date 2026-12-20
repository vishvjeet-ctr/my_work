import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import express from 'express';
import { AddressInfo } from 'node:net';
import { describe, expect, it } from 'vitest';
import { assertTelegramEnv, isTelegramEnabled, loadEnv } from '../src/config/env.js';
import { ObjectStorageProvider } from '../src/storage/interfaces.js';
import { classifyAffectedRegenerationStage } from '../src/telegram/telegramApproval.js';
import {
  sanitizeTelegramErrorMessage,
  TELEGRAM_MAX_CAPTION_LENGTH,
  TelegramClient,
  TelegramSendResult,
  TelegramUpdate,
  WebhookInfo,
} from '../src/telegram/telegramClient.js';
import {
  buildVideoApprovalKeyboard,
  formatVideoReadyMessage,
  verifyB2UploadedObjects,
} from '../src/telegram/telegramNotifier.js';
import {
  acquirePollingLock,
  authorizePrivateAdminCallback,
  authorizePrivateAdminMessage,
  deleteTelegramWebhook,
  getConfiguredAdminChatId,
  setupTelegramWebhook,
} from '../src/telegram/telegramSetup.js';
import { createTelegramWebhookRouter, verifyWebhookSecretToken, WebhookRateLimiter } from '../src/telegram/telegramWebhook.js';
import { formatWhoAmIReport, runTelegramWhoAmI } from '../src/telegram/telegramWhoAmI.js';
import { computeNextCronRun } from '../src/utils/cron.js';

function createMockTelegramClient(overrides: Partial<TelegramClient> = {}): TelegramClient {
  return {
    async sendMessage(params): Promise<TelegramSendResult> {
      return { ok: true, messageId: 10, chatId: params.chatId };
    },
    async sendVideo(params): Promise<TelegramSendResult> {
      return { ok: true, messageId: 11, chatId: params.chatId };
    },
    async answerCallbackQuery(): Promise<void> {},
    async editMessageReplyMarkup(): Promise<void> {},
    async editMessageText(): Promise<void> {},
    async editMessageCaption(): Promise<void> {},
    async setWebhook(): Promise<{ ok: boolean; description?: string }> {
      return { ok: true, description: 'Webhook was set' };
    },
    async getWebhookInfo(): Promise<WebhookInfo> {
      return { url: '', has_custom_certificate: false, pending_update_count: 0 };
    },
    async deleteWebhook(): Promise<{ ok: boolean; description?: string }> {
      return { ok: true, description: 'Webhook was deleted' };
    },
    async getUpdates(): Promise<TelegramUpdate[]> {
      return [];
    },
    async getMe() {
      return { id: 123456, username: 'shorts_factory_test_bot' };
    },
    ...overrides,
  };
}

describe('Telegram Single-Admin Unit & Mocked API Suite', () => {
  it('validates single-admin env config, cron, timezone, and rejects multi-admin lists', () => {
    const disabled = loadEnv({
      PIPELINE_MODE: 'mock',
      TELEGRAM_BOT_TOKEN: '',
      TELEGRAM_ADMIN_CHAT_ID: '',
      TELEGRAM_WEBHOOK_SECRET: '',
      TELEGRAM_WEBHOOK_PUBLIC_URL: '',
    });
    expect(isTelegramEnabled(disabled)).toBe(false);
    expect(getConfiguredAdminChatId(disabled)).toBeNull();
    expect(() => assertTelegramEnv(disabled)).toThrow(/TELEGRAM_BOT_TOKEN/);

    // Reject multi-admin comma-separated list
    expect(() =>
      loadEnv({
        TELEGRAM_BOT_TOKEN: '123456:ABCDEFGHIJKLMNOPQRSTUVWXYZabcdef',
        TELEGRAM_ADMIN_CHAT_ID: '111111,222222',
      })
    ).toThrow(/multi-admin lists are not supported/i);

    // Reject invalid timezone & cron
    expect(() => loadEnv({ DAILY_TIMEZONE: 'Mars/Olympus' })).toThrow(/DAILY_TIMEZONE/);
    expect(() => loadEnv({ DAILY_SCHEDULE_CRON: 'not a cron' })).toThrow(/DAILY_SCHEDULE_CRON/);
    expect(() => loadEnv({ DAILY_SHORTS_TARGET: '0' })).toThrow(/DAILY_SHORTS_TARGET/);

    // Require HTTPS in production for webhook public URL
    expect(() =>
      loadEnv({
        NODE_ENV: 'production',
        TELEGRAM_WEBHOOK_PUBLIC_URL: 'http://insecure.example.com/api/telegram/webhook',
      })
    ).toThrow(/HTTPS in production/i);

    const valid = loadEnv({
      NODE_ENV: 'production',
      DAILY_SCHEDULE_CRON: '0 9 * * *',
      DAILY_TIMEZONE: 'Asia/Kolkata',
      DAILY_SHORTS_TARGET: '1',
      TREND_SCAN_INTERVAL_MIN: '120',
      TELEGRAM_BOT_TOKEN: '123456:ABCDEFGHIJKLMNOPQRSTUVWXYZabcdef',
      TELEGRAM_ADMIN_CHAT_ID: '9007199254740993', // > Number.MAX_SAFE_INTEGER to verify string precision
      TELEGRAM_WEBHOOK_SECRET: 'sec_valid_token_12345',
      TELEGRAM_WEBHOOK_PUBLIC_URL: 'https://shorts.example.com/api/telegram/webhook',
    });
    expect(isTelegramEnabled(valid)).toBe(true);
    expect(getConfiguredAdminChatId(valid)).toBe('9007199254740993');
    expect(() => assertTelegramEnv(valid, { requireAdminChatId: true, requireWebhook: true })).not.toThrow();
  });

  it('enforces strict single-admin private chat authorization for messages and callbacks', () => {
    const env = loadEnv({
      TELEGRAM_BOT_TOKEN: '123456:ABCDEFGHIJKLMNOPQRSTUVWXYZabcdef',
      TELEGRAM_ADMIN_CHAT_ID: '777001',
    });

    // Authorized private admin message
    expect(
      authorizePrivateAdminMessage(
        { message_id: 1, chat: { id: 777001, type: 'private' }, from: { id: 777001 }, text: '/status' },
        env
      ).authorized
    ).toBe(true);

    // Wrong chat rejection (group chat even if from admin)
    expect(
      authorizePrivateAdminMessage(
        { message_id: 2, chat: { id: -100999, type: 'supergroup' }, from: { id: 777001 }, text: '/status' },
        env
      )
    ).toMatchObject({ authorized: false, reason: 'non_private_chat_rejected' });

    // Wrong sender rejection
    expect(
      authorizePrivateAdminMessage(
        { message_id: 3, chat: { id: 777001, type: 'private' }, from: { id: 888002 }, text: '/status' },
        env
      )
    ).toMatchObject({ authorized: false, reason: 'unauthorized_sender_id' });

    // Wrong private chat ID rejection
    expect(
      authorizePrivateAdminMessage(
        { message_id: 4, chat: { id: 888002, type: 'private' }, from: { id: 888002 }, text: '/status' },
        env
      )
    ).toMatchObject({ authorized: false, reason: 'unauthorized_chat_id' });

    // Empty TELEGRAM_ADMIN_CHAT_ID never grants operational/approval permissions
    const unsetEnv = loadEnv({ TELEGRAM_BOT_TOKEN: '123456:ABCDEFGHIJKLMNOPQRSTUVWXYZabcdef', TELEGRAM_ADMIN_CHAT_ID: '' });
    expect(
      authorizePrivateAdminCallback(
        {
          id: 'cb1',
          from: { id: 777001 },
          message: { message_id: 5, chat: { id: 777001, type: 'private' } },
          data: 'ytf:app:apr_123',
        },
        unsetEnv
      )
    ).toMatchObject({ authorized: false, reason: 'admin_chat_id_not_configured' });
  });

  it('handles telegram:whoami discovery, empty getUpdates, active webhook guard, and polling lock', async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'yt-whoami-test-'));
    const lockPath = path.join(tmpDir, 'poll.lock');
    try {
      const env = loadEnv({
        TELEGRAM_BOT_TOKEN: '123456:ABCDEFGHIJKLMNOPQRSTUVWXYZabcdef',
        TELEGRAM_ADMIN_CHAT_ID: '',
      });

      // 1. Empty getUpdates result
      const emptyClient = createMockTelegramClient({
        getUpdates: async () => [],
      });
      const emptyRes = await runTelegramWhoAmI(env, { client: emptyClient, lockPath, pollTimeoutSec: 0 });
      expect(emptyRes.status).toBe('no_updates');
      expect(formatWhoAmIReport(emptyRes)).toContain('/start');

      // 2. Webhook-active condition (must NOT call deleteWebhook!)
      let deleteCalled = false;
      const webhookClient = createMockTelegramClient({
        getWebhookInfo: async () => ({
          url: 'https://prod.example.com/api/telegram/webhook',
          has_custom_certificate: false,
          pending_update_count: 2,
        }),
        deleteWebhook: async () => {
          deleteCalled = true;
          return { ok: true };
        },
      });
      const whRes = await runTelegramWhoAmI(env, { client: webhookClient, lockPath, pollTimeoutSec: 0 });
      expect(whRes.status).toBe('webhook_active');
      expect(deleteCalled).toBe(false);
      expect(formatWhoAmIReport(whRes)).toContain('forbids calling getUpdates');

      // 3. Successful discovery of /start / /whoami without exposing bot token
      const foundClient = createMockTelegramClient({
        getUpdates: async () => [
          {
            update_id: 501,
            message: {
              message_id: 1,
              chat: { id: 55123499, type: 'private', username: 'factory_owner' },
              from: { id: 55123499, username: 'factory_owner', first_name: 'Owner' },
              text: '/start',
            },
          },
        ],
      });
      const foundRes = await runTelegramWhoAmI(env, { client: foundClient, lockPath, pollTimeoutSec: 0 });
      expect(foundRes.status).toBe('discovered');
      expect(foundRes.primaryIdentity).toMatchObject({
        username: 'factory_owner',
        chatId: '55123499',
        userId: '55123499',
        chatType: 'private',
        trigger: 'start_command',
      });
      const report = formatWhoAmIReport(foundRes);
      expect(report).toContain('TELEGRAM_ADMIN_CHAT_ID=55123499');
      expect(report).not.toContain('ABCDEFGHIJKLMNOPQRSTUVWXYZabcdef');

      // 4. Polling lock prevents concurrent polling processes
      const lock1 = await acquirePollingLock(lockPath);
      expect(lock1.acquired).toBe(true);
      const conflictRes = await runTelegramWhoAmI(env, { client: foundClient, lockPath, pollTimeoutSec: 0 });
      expect(conflictRes.status).toBe('polling_conflict');
      await lock1.release();
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('requires explicit confirmation before deleting webhook and redacts tokens in errors', async () => {
    const env = loadEnv({
      TELEGRAM_BOT_TOKEN: '123456:ABCDEFGHIJKLMNOPQRSTUVWXYZabcdef',
      TELEGRAM_WEBHOOK_SECRET: 'sec_valid_12345678',
      TELEGRAM_WEBHOOK_PUBLIC_URL: 'https://shorts.example.com/api/telegram/webhook',
    });

    let deleted = false;
    const client = createMockTelegramClient({
      getWebhookInfo: async () => ({
        url: 'https://shorts.example.com/api/telegram/webhook',
        has_custom_certificate: false,
        pending_update_count: 0,
      }),
      deleteWebhook: async () => {
        deleted = true;
        return { ok: true };
      },
    });

    const unconfirmed = await deleteTelegramWebhook(env, { confirmed: false }, client);
    expect(unconfirmed.deleted).toBe(false);
    expect(deleted).toBe(false);

    const confirmed = await deleteTelegramWebhook(env, { confirmed: true }, client);
    expect(confirmed.deleted).toBe(true);
    expect(deleted).toBe(true);

    const setOut = await setupTelegramWebhook(env, undefined, client);
    expect(setOut.ok).toBe(true);

    const sanitized = sanitizeTelegramErrorMessage(
      'fetch failed https://api.telegram.org/bot123456:ABCDEFGHIJKLMNOPQRSTUVWXYZabcdef/getMe'
    );
    expect(sanitized).not.toContain('ABCDEFGHIJKLMNOPQRSTUVWXYZabcdef');
    expect(sanitized).toContain('bot[REDACTED]');
  });

  it('formats video-ready messages within caption limit with all required fields and verifies B2 checks', async () => {
    const caption = formatVideoReadyMessage({
      approvalId: 'apr_test123',
      runId: 'daily_20261217_abc',
      versionNumber: 1,
      topic: 'How Database Leases Prevent Duplicate AI Video Runs',
      category: 'technology_ai',
      videoTitle: 'Stop Duplicate AI Runs With One Lock',
      durationSec: 29.4,
      language: 'en',
      hook: 'One missing lease can double your AI spend in seconds.',
      trendScoreText: '92/100 (Cross-source confirmed)',
      researchSummary: 'Explains MongoDB atomic lease fencing for distributed workers.',
      verifiedSourcesCount: 4,
      technicalQaResult: 'PASS (10/10 checks)',
      creativeQaText: 'PASS (88/100 — Strong pacing and legibility)',
      costUsd: 0.0234,
      b2VerificationText: 'VERIFIED (B2:syatemWork, master 4.20MB)',
    });
    expect(caption.length).toBeLessThanOrEqual(TELEGRAM_MAX_CAPTION_LENGTH);
    expect(caption).toContain('AI SHORTS FACTORY — VIDEO READY');
    expect(caption).toContain('Verified Sources');
    expect(caption).toContain('daily_20261217_abc');

    const kb = buildVideoApprovalKeyboard('apr_test123');
    expect(kb.flat().map((b) => b.callback_data)).toEqual([
      'ytf:app:apr_test123',
      'ytf:rej:apr_test123',
      'ytf:reg:apr_test123',
    ]);

    // B2 failure handling when headObject returns exists: false
    const failingStorage = {
      providerName: 'b2',
      bucket: 'syatemWork',
      headObject: async (k: string) => ({ exists: k.includes('master'), sizeBytes: k.includes('master') ? 5000 : 0 }),
    } as unknown as ObjectStorageProvider;

    const b2Check = await verifyB2UploadedObjects(failingStorage, {
      masterKey: 'videos/master.mp4',
      previewKey: 'previews/preview.mp4',
    });
    expect(b2Check.verified).toBe(false);
  });

  it('validates webhook secret header, malformed payload, rate limit, regeneration scope, and cron next-run', async () => {
    expect(verifyWebhookSecretToken('sec_abc', 'sec_abc')).toBe(true);
    expect(verifyWebhookSecretToken('wrong', 'sec_abc')).toBe(false);
    expect(verifyWebhookSecretToken(undefined, 'sec_abc')).toBe(false);

    const env = loadEnv({
      TELEGRAM_BOT_TOKEN: '123456:ABCDEFGHIJKLMNOPQRSTUVWXYZabcdef',
      TELEGRAM_ADMIN_CHAT_ID: '777001',
      TELEGRAM_WEBHOOK_SECRET: 'sec_valid_secret_xyz',
    });

    const app = express();
    app.use(express.json());
    app.use(
      '/api/telegram/webhook',
      createTelegramWebhookRouter({
        env,
        clientFactory: () => createMockTelegramClient(),
        rateLimiter: new WebhookRateLimiter(2, 60_000),
      })
    );
    const server = app.listen(0);
    const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

    try {
      const badSecret = await fetch(`${baseUrl}/api/telegram/webhook`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-telegram-bot-api-secret-token': 'invalid' },
        body: JSON.stringify({ update_id: 1 }),
      });
      expect(badSecret.status).toBe(401);

      const badPayload = await fetch(`${baseUrl}/api/telegram/webhook`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-telegram-bot-api-secret-token': 'sec_valid_secret_xyz',
        },
        body: JSON.stringify({ not_an_update: true }),
      });
      expect(badPayload.status).toBe(400);

      // 3rd request hits rate limiter (max 2)
      const rateLimited = await fetch(`${baseUrl}/api/telegram/webhook`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-telegram-bot-api-secret-token': 'sec_valid_secret_xyz',
        },
        body: JSON.stringify({ update_id: 2 }),
      });
      expect(rateLimited.status).toBe(429);
    } finally {
      await new Promise<void>((res) => server.close(() => res()));
    }

    expect(classifyAffectedRegenerationStage('Adjust subtitle size and BGM loudness')).toBe('render');
    expect(classifyAffectedRegenerationStage('Use a slower voice pace in Kokoro')).toBe('voice_scene');
    expect(classifyAffectedRegenerationStage('Swap stock footage visuals on scene 2')).toBe('visual_scene');
    expect(classifyAffectedRegenerationStage('Rewrite the opening hook and script')).toBe('script');

    // 0 9 * * * in Asia/Kolkata (UTC+05:30) from 2026-12-17T03:00:00Z (08:30 IST) -> 03:30:00Z (09:00 IST)
    const nextRun = computeNextCronRun('0 9 * * *', 'Asia/Kolkata', new Date('2026-12-17T03:00:00.000Z'));
    expect(nextRun?.toISOString()).toBe('2026-12-17T03:30:00.000Z');
  });
});
