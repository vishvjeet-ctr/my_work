import { existsSync } from 'node:fs';
import { mkdir, open, readFile, unlink } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { AppEnv, assertTelegramEnv } from '../config/env.js';
import { FactoryControlModel } from '../db/models/index.js';
import {
  HttpTelegramClient,
  TelegramCallbackQuery,
  TelegramClient,
  TelegramMessage,
  WebhookInfo,
} from './telegramClient.js';

const DEFAULT_POLLING_LOCK_PATH = path.join(os.tmpdir(), 'yt-factory-telegram-polling.lock');

export interface TelegramAuthCheckResult {
  authorized: boolean;
  reason: string;
  adminChatId?: string;
  chatId?: string;
  userId?: string;
  chatType?: string;
}

/**
 * Returns the single configured administrator Telegram private chat ID as a string, or null if unset/invalid.
 */
export function getConfiguredAdminChatId(env: AppEnv): string | null {
  const raw = env.TELEGRAM_ADMIN_CHAT_ID?.trim();
  if (!raw || !/^-?\d+$/.test(raw)) {
    return null;
  }
  return raw;
}

/**
 * Authorizes an incoming Telegram message against the single configured private admin chat.
 * Compares all IDs strictly as strings to avoid JS number precision issues.
 * Rejects unauthorized users, groups, supergroups, channels, and missing admin configuration.
 */
export function authorizePrivateAdminMessage(
  msg: TelegramMessage | undefined,
  env: AppEnv
): TelegramAuthCheckResult {
  if (!msg) {
    return { authorized: false, reason: 'missing_message' };
  }
  const adminChatId = getConfiguredAdminChatId(env);
  if (!adminChatId) {
    return {
      authorized: false,
      reason: 'admin_chat_id_not_configured',
      chatId: String(msg.chat.id),
      userId: msg.from ? String(msg.from.id) : undefined,
      chatType: msg.chat.type,
    };
  }

  const chatId = String(msg.chat.id);
  const chatType = msg.chat.type;
  const userId = msg.from ? String(msg.from.id) : '';

  if (chatType !== 'private') {
    return {
      authorized: false,
      reason: 'non_private_chat_rejected',
      adminChatId,
      chatId,
      userId: userId || undefined,
      chatType,
    };
  }

  if (!userId) {
    return {
      authorized: false,
      reason: 'missing_sender_rejected',
      adminChatId,
      chatId,
      chatType,
    };
  }

  if (chatId !== adminChatId) {
    return {
      authorized: false,
      reason: 'unauthorized_chat_id',
      adminChatId,
      chatId,
      userId,
      chatType,
    };
  }

  if (userId !== adminChatId) {
    return {
      authorized: false,
      reason: 'unauthorized_sender_id',
      adminChatId,
      chatId,
      userId,
      chatType,
    };
  }

  return {
    authorized: true,
    reason: 'authorized_single_admin',
    adminChatId,
    chatId,
    userId,
    chatType,
  };
}

/**
 * Authorizes a Telegram callback query against the single configured private admin chat.
 * Validates chat.type === 'private', chat.id === TELEGRAM_ADMIN_CHAT_ID, and from.id === TELEGRAM_ADMIN_CHAT_ID.
 */
export function authorizePrivateAdminCallback(
  cb: TelegramCallbackQuery | undefined,
  env: AppEnv
): TelegramAuthCheckResult {
  if (!cb) {
    return { authorized: false, reason: 'missing_callback_query' };
  }
  const adminChatId = getConfiguredAdminChatId(env);
  if (!adminChatId) {
    return {
      authorized: false,
      reason: 'admin_chat_id_not_configured',
      userId: String(cb.from.id),
      chatId: cb.message ? String(cb.message.chat.id) : undefined,
      chatType: cb.message?.chat.type,
    };
  }

  if (!cb.message) {
    return {
      authorized: false,
      reason: 'missing_callback_message',
      adminChatId,
      userId: String(cb.from.id),
    };
  }

  const chatId = String(cb.message.chat.id);
  const chatType = cb.message.chat.type;
  const userId = String(cb.from.id);

  if (chatType !== 'private') {
    return {
      authorized: false,
      reason: 'non_private_chat_rejected',
      adminChatId,
      chatId,
      userId,
      chatType,
    };
  }

  if (chatId !== adminChatId) {
    return {
      authorized: false,
      reason: 'unauthorized_chat_id',
      adminChatId,
      chatId,
      userId,
      chatType,
    };
  }

  if (userId !== adminChatId) {
    return {
      authorized: false,
      reason: 'unauthorized_sender_id',
      adminChatId,
      chatId,
      userId,
      chatType,
    };
  }

  return {
    authorized: true,
    reason: 'authorized_single_admin',
    adminChatId,
    chatId,
    userId,
    chatType,
  };
}

/**
 * Ensures singleton FactoryControl document exists in MongoDB.
 */
export async function ensureFactoryControl(env: AppEnv) {
  return FactoryControlModel.findOneAndUpdate(
    { key: 'default' },
    {
      $setOnInsert: {
        key: 'default',
        paused: false,
        dailyTargetCount: env.DAILY_SHORTS_TARGET,
        dailyScheduleCron: env.DAILY_SCHEDULE_CRON,
        trendScanIntervalMinutes: env.TREND_SCAN_INTERVAL_MIN,
        timezone: env.DAILY_TIMEZONE,
        dailyRunCounts: {},
      },
    },
    { upsert: true, returnDocument: 'after' }
  ).lean();
}

function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    return code === 'EPERM';
  }
}

/**
 * Acquires a local exclusive lock file to prevent multiple concurrent Telegram polling processes.
 */
export async function acquirePollingLock(
  lockPath = DEFAULT_POLLING_LOCK_PATH
): Promise<{ acquired: boolean; existingPid?: number; release: () => Promise<void> }> {
  await mkdir(path.dirname(lockPath), { recursive: true });

  const tryCreate = async (): Promise<boolean> => {
    try {
      const handle = await open(lockPath, 'wx');
      try {
        await handle.writeFile(
          JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString() }),
          'utf8'
        );
      } finally {
        await handle.close();
      }
      return true;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'EEXIST') {
        return false;
      }
      throw err;
    }
  };

  let created = await tryCreate();
  if (!created && existsSync(lockPath)) {
    try {
      const raw = await readFile(lockPath, 'utf8');
      const parsed = JSON.parse(raw) as { pid?: number };
      if (parsed.pid && isPidAlive(parsed.pid)) {
        return {
          acquired: false,
          existingPid: parsed.pid,
          release: async () => undefined,
        };
      }
      // Stale lock from dead process
      await unlink(lockPath).catch(() => undefined);
      created = await tryCreate();
    } catch {
      await unlink(lockPath).catch(() => undefined);
      created = await tryCreate();
    }
  }

  if (!created) {
    return {
      acquired: false,
      release: async () => undefined,
    };
  }

  return {
    acquired: true,
    release: async () => {
      await unlink(lockPath).catch(() => undefined);
    },
  };
}

/**
 * Reads Telegram bot identity and webhook status safely without modifying any webhook state.
 */
export async function getTelegramWebhookStatus(
  env: AppEnv,
  clientOverride?: TelegramClient
): Promise<{
  botId: number;
  botUsername?: string;
  webhookActive: boolean;
  webhookInfo: WebhookInfo;
  adminChatConfigured: boolean;
  secretConfigured: boolean;
}> {
  assertTelegramEnv(env);
  const client = clientOverride ?? new HttpTelegramClient(env.TELEGRAM_BOT_TOKEN!);
  const [me, webhookInfo] = await Promise.all([client.getMe(), client.getWebhookInfo()]);
  return {
    botId: me.id,
    botUsername: me.username,
    webhookActive: Boolean(webhookInfo.url && webhookInfo.url.trim().length > 0),
    webhookInfo,
    adminChatConfigured: Boolean(getConfiguredAdminChatId(env)),
    secretConfigured: Boolean(env.TELEGRAM_WEBHOOK_SECRET?.trim()),
  };
}

/**
 * Registers the HTTPS webhook with Telegram Bot API using TELEGRAM_WEBHOOK_PUBLIC_URL and TELEGRAM_WEBHOOK_SECRET.
 */
export async function setupTelegramWebhook(
  env: AppEnv,
  urlOverride?: string,
  clientOverride?: TelegramClient
): Promise<{
  ok: boolean;
  url: string;
  webhookInfo: WebhookInfo;
  description?: string;
}> {
  const effectiveEnv: AppEnv = urlOverride
    ? { ...env, TELEGRAM_WEBHOOK_PUBLIC_URL: urlOverride.trim() }
    : env;
  assertTelegramEnv(effectiveEnv, { requireWebhook: true });

  const url = effectiveEnv.TELEGRAM_WEBHOOK_PUBLIC_URL!.trim();
  const secret = effectiveEnv.TELEGRAM_WEBHOOK_SECRET!.trim();
  const client = clientOverride ?? new HttpTelegramClient(effectiveEnv.TELEGRAM_BOT_TOKEN!);

  const setRes = await client.setWebhook(url, secret);
  if (!setRes.ok) {
    throw new Error(`Telegram setWebhook failed: ${setRes.description ?? 'unknown error'}`);
  }
  const webhookInfo = await client.getWebhookInfo();
  return {
    ok: true,
    url,
    webhookInfo,
    description: setRes.description,
  };
}

/**
 * Deletes an active Telegram webhook ONLY when explicitly confirmed by the operator.
 */
export async function deleteTelegramWebhook(
  env: AppEnv,
  options: { confirmed: boolean; dropPendingUpdates?: boolean },
  clientOverride?: TelegramClient
): Promise<{ deleted: boolean; currentUrl: string; message: string }> {
  assertTelegramEnv(env);
  const client = clientOverride ?? new HttpTelegramClient(env.TELEGRAM_BOT_TOKEN!);
  const current = await client.getWebhookInfo();
  const currentUrl = current.url?.trim() ?? '';

  if (!options.confirmed) {
    return {
      deleted: false,
      currentUrl,
      message: currentUrl
        ? `Refusing to delete active webhook (${currentUrl}) without explicit --confirm flag.`
        : 'No webhook is currently active. Nothing to delete.',
    };
  }

  if (!currentUrl) {
    return {
      deleted: false,
      currentUrl: '',
      message: 'No webhook is currently active.',
    };
  }

  const res = await client.deleteWebhook(options.dropPendingUpdates ?? false);
  if (!res.ok) {
    throw new Error(`Telegram deleteWebhook failed: ${res.description ?? 'unknown error'}`);
  }

  return {
    deleted: true,
    currentUrl,
    message: `Deleted Telegram webhook (${currentUrl}).`,
  };
}
