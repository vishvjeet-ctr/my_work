import { AppEnv } from '../config/env.js';
import {
  HttpTelegramClient,
  sanitizeTelegramErrorMessage,
  TelegramClient,
  TelegramUpdate,
} from './telegramClient.js';
import { acquirePollingLock, getConfiguredAdminChatId } from './telegramSetup.js';

export interface DiscoveredChatIdentity {
  updateId: number;
  username?: string;
  firstName?: string;
  chatId: string;
  userId?: string;
  chatType: string;
  matchedText?: string;
  trigger: 'start_command' | 'whoami_command' | 'text_message';
}

export interface WhoAmIResult {
  status:
    | 'discovered'
    | 'no_updates'
    | 'webhook_active'
    | 'polling_conflict'
    | 'missing_token'
    | 'auth_failed';
  botId?: number;
  botUsername?: string;
  webhookUrl?: string;
  configuredAdminChatId: string | null;
  identities: DiscoveredChatIdentity[];
  primaryIdentity?: DiscoveredChatIdentity;
  message: string;
  instructions: string[];
}

function classifyMessage(update: TelegramUpdate): DiscoveredChatIdentity | null {
  const msg = update.message ?? update.edited_message;
  if (!msg) return null;

  const text = (msg.text ?? msg.caption ?? '').trim();
  let trigger: DiscoveredChatIdentity['trigger'] = 'text_message';
  if (/^\/start(\s|$)/i.test(text)) {
    trigger = 'start_command';
  } else if (/^\/whoami(\s|$)/i.test(text)) {
    trigger = 'whoami_command';
  }

  return {
    updateId: update.update_id,
    username: msg.from?.username ?? msg.chat.username,
    firstName: msg.from?.first_name ?? msg.chat.first_name,
    chatId: String(msg.chat.id),
    userId: msg.from ? String(msg.from.id) : undefined,
    chatType: msg.chat.type,
    matchedText: text || undefined,
    trigger,
  };
}

/**
 * Discovers the administrator's private Telegram Chat ID safely via getMe -> getWebhookInfo -> polling lock -> getUpdates.
 * Never silently deletes an active production webhook and never prints tokens or secrets.
 */
export async function runTelegramWhoAmI(
  env: AppEnv,
  options?: {
    client?: TelegramClient;
    lockPath?: string;
    pollTimeoutSec?: number;
  }
): Promise<WhoAmIResult> {
  const configuredAdminChatId = getConfiguredAdminChatId(env);

  if (!env.TELEGRAM_BOT_TOKEN?.trim()) {
    return {
      status: 'missing_token',
      configuredAdminChatId,
      identities: [],
      message: 'TELEGRAM_BOT_TOKEN is missing in .env.',
      instructions: [
        '1. Create or open your bot in @BotFather on Telegram.',
        '2. Copy the bot token into TELEGRAM_BOT_TOKEN= in .env.',
        '3. Re-run: npm run telegram:whoami',
      ],
    };
  }

  const client = options?.client ?? new HttpTelegramClient(env.TELEGRAM_BOT_TOKEN);

  let me: { id: number; username?: string };
  try {
    me = await client.getMe();
  } catch (err) {
    const raw = err instanceof Error ? err.message : String(err);
    return {
      status: 'auth_failed',
      configuredAdminChatId,
      identities: [],
      message: `Telegram getMe failed: ${sanitizeTelegramErrorMessage(raw)}`,
      instructions: [
        'Verify that TELEGRAM_BOT_TOKEN in .env is valid and not revoked in @BotFather.',
      ],
    };
  }

  const webhookInfo = await client.getWebhookInfo();
  if (webhookInfo.url && webhookInfo.url.trim().length > 0) {
    return {
      status: 'webhook_active',
      botId: me.id,
      botUsername: me.username,
      webhookUrl: webhookInfo.url.trim(),
      configuredAdminChatId,
      identities: [],
      message:
        `An active Telegram webhook is currently configured (${webhookInfo.url.trim()}). ` +
        'Telegram Bot API forbids calling getUpdates while a webhook is active.',
      instructions: [
        'We did NOT delete your production webhook automatically.',
        'Option A (if webhook is already routing to your live server): Open your bot and send /whoami to receive your Chat ID in Telegram.',
        'Option B (for local setup discovery only, if you intend to temporarily remove the webhook): Run `npm run telegram:webhook:delete -- --confirm`, then re-run `npm run telegram:whoami`, and afterwards restore the webhook with `npm run telegram:webhook:set`.',
      ],
    };
  }

  const lock = await acquirePollingLock(options?.lockPath);
  if (!lock.acquired) {
    return {
      status: 'polling_conflict',
      botId: me.id,
      botUsername: me.username,
      configuredAdminChatId,
      identities: [],
      message:
        `Another local polling process is already running${lock.existingPid ? ` (PID ${lock.existingPid})` : ''}. ` +
        'Telegram allows only one polling consumer per bot token at a time.',
      instructions: [
        'Stop the running worker/polling process first, then re-run `npm run telegram:whoami`.',
      ],
    };
  }

  try {
    let updates: TelegramUpdate[];
    try {
      updates = await client.getUpdates(undefined, options?.pollTimeoutSec ?? 2);
    } catch (err) {
      const msg = sanitizeTelegramErrorMessage(err instanceof Error ? err.message : String(err));
      if (/409|conflict|terminated by other getUpdates/i.test(msg)) {
        return {
          status: 'polling_conflict',
          botId: me.id,
          botUsername: me.username,
          configuredAdminChatId,
          identities: [],
          message:
            'Another polling process (possibly on another machine or container) is already calling getUpdates for this bot.',
          instructions: [
            'Stop any other running worker/polling instance using this bot token, then re-run `npm run telegram:whoami`.',
          ],
        };
      }
      throw err;
    }

    const identities = updates
      .map(classifyMessage)
      .filter((item): item is DiscoveredChatIdentity => item !== null);

    if (identities.length === 0) {
      const botHandle = me.username ? `https://t.me/${me.username} (@${me.username})` : `bot #${me.id}`;
      return {
        status: 'no_updates',
        botId: me.id,
        botUsername: me.username,
        configuredAdminChatId,
        identities: [],
        message: 'No pending Telegram messages were found in getUpdates.',
        instructions: [
          `1. Open your bot in Telegram: ${botHandle}`,
          '2. Tap Start or send /start (or /whoami or any text message) in a private chat.',
          '3. Run `npm run telegram:whoami` again.',
        ],
      };
    }

    // Prefer private chat messages matching /start or /whoami, taking the latest match
    const privateMatches = identities.filter((i) => i.chatType === 'private');
    const pool = privateMatches.length > 0 ? privateMatches : identities;
    const commandMatches = pool.filter(
      (i) => i.trigger === 'start_command' || i.trigger === 'whoami_command'
    );
    const primaryIdentity =
      commandMatches[commandMatches.length - 1] ?? pool[pool.length - 1]!;

    const instructions: string[] = [];
    if (primaryIdentity.chatType !== 'private') {
      instructions.push(
        `Warning: The detected message came from chat type "${primaryIdentity.chatType}", not a private chat. ` +
          'Open a direct private chat with the bot, send /start, and run `npm run telegram:whoami` again.'
      );
    } else if (!configuredAdminChatId) {
      instructions.push(
        `Copy this into your .env file:\nTELEGRAM_ADMIN_CHAT_ID=${primaryIdentity.chatId}`
      );
    } else if (configuredAdminChatId === primaryIdentity.chatId) {
      instructions.push(
        'TELEGRAM_ADMIN_CHAT_ID in .env already matches this private chat ID.'
      );
    } else {
      instructions.push(
        `Note: .env currently has TELEGRAM_ADMIN_CHAT_ID=${configuredAdminChatId}, which differs from ${primaryIdentity.chatId}.`
      );
    }

    return {
      status: 'discovered',
      botId: me.id,
      botUsername: me.username,
      configuredAdminChatId,
      identities,
      primaryIdentity,
      message: `Discovered ${identities.length} update(s) for @${me.username ?? `bot_${me.id}`}.`,
      instructions,
    };
  } finally {
    await lock.release();
  }
}

/**
 * Formats a WhoAmIResult for safe terminal display (never includes tokens or secrets).
 */
export function formatWhoAmIReport(result: WhoAmIResult): string {
  const lines: string[] = [
    '=== Telegram Bot Identity Discovery ===',
    `Status: ${result.status}`,
  ];
  if (result.botUsername || result.botId) {
    lines.push(`Bot: @${result.botUsername ?? 'unknown'} (id=${result.botId ?? 'unknown'})`);
  }
  if (result.webhookUrl) {
    lines.push(`Active Webhook: ${result.webhookUrl}`);
  }
  lines.push(
    `Configured TELEGRAM_ADMIN_CHAT_ID: ${result.configuredAdminChatId ?? '(not set — temporary discovery mode only)'}`
  );
  lines.push('');
  lines.push(result.message);

  if (result.primaryIdentity) {
    const p = result.primaryIdentity;
    lines.push('');
    lines.push('--- Detected Sender Identity ---');
    lines.push(`Telegram Username : ${p.username ? `@${p.username}` : '(none)'}`);
    lines.push(`Private Chat ID   : ${p.chatId}`);
    lines.push(`User ID           : ${p.userId ?? '(unknown)'}`);
    lines.push(`Chat Type         : ${p.chatType}`);
    lines.push(`Matched Trigger   : ${p.trigger}${p.matchedText ? ` ("${p.matchedText.slice(0, 60)}")` : ''}`);
  }

  if (result.instructions.length > 0) {
    lines.push('');
    lines.push('Next steps:');
    for (const step of result.instructions) {
      lines.push(`  ${step}`);
    }
  }

  return lines.join('\n');
}
