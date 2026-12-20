import { loadEnv } from '../config/env.js';
import { sanitizeTelegramErrorMessage } from '../telegram/telegramClient.js';
import {
  deleteTelegramWebhook,
  getTelegramWebhookStatus,
  setupTelegramWebhook,
} from '../telegram/telegramSetup.js';
import { formatWhoAmIReport, runTelegramWhoAmI } from '../telegram/telegramWhoAmI.js';

function parseArgs(argv: string[]): { command: string; flags: Map<string, string> } {
  const command = argv[0] && !argv[0].startsWith('--') ? argv[0] : 'help';
  const flags = new Map<string, string>();
  for (let i = command === 'help' ? 0 : 1; i < argv.length; i++) {
    const token = argv[i];
    if (token?.startsWith('--')) {
      const eqIdx = token.indexOf('=');
      if (eqIdx > 2) {
        flags.set(token.slice(2, eqIdx), token.slice(eqIdx + 1));
      } else {
        const next = argv[i + 1];
        if (next && !next.startsWith('--')) {
          flags.set(token.slice(2), next);
          i++;
        } else {
          flags.set(token.slice(2), 'true');
        }
      }
    }
  }
  return { command, flags };
}

async function main(): Promise<void> {
  const { command, flags } = parseArgs(process.argv.slice(2));
  const env = loadEnv();

  if (command === 'whoami') {
    const result = await runTelegramWhoAmI(env);
    console.log(formatWhoAmIReport(result));
    if (
      result.status === 'missing_token' ||
      result.status === 'auth_failed' ||
      result.status === 'polling_conflict'
    ) {
      process.exitCode = 1;
    }
    return;
  }

  if (command === 'webhook-status') {
    const status = await getTelegramWebhookStatus(env);
    console.log(JSON.stringify(status, null, 2));
    return;
  }

  if (command === 'webhook-set') {
    const urlOverride = flags.get('url');
    const res = await setupTelegramWebhook(env, urlOverride);
    console.log(
      JSON.stringify(
        {
          ok: res.ok,
          url: res.url,
          pendingUpdateCount: res.webhookInfo.pending_update_count,
          allowedUpdates: res.webhookInfo.allowed_updates,
          description: res.description,
        },
        null,
        2
      )
    );
    return;
  }

  if (command === 'webhook-delete') {
    const confirmed = flags.get('confirm') === 'true' || flags.get('yes') === 'true';
    const dropPendingUpdates = flags.get('drop-pending') === 'true';
    const res = await deleteTelegramWebhook(env, { confirmed, dropPendingUpdates });
    console.log(JSON.stringify(res, null, 2));
    if (!confirmed && res.currentUrl) {
      console.log('\nTo explicitly delete this webhook, run:\n  npm run telegram:webhook:delete -- --confirm');
      process.exitCode = 1;
    }
    return;
  }

  console.log(`Telegram Setup & Webhook CLI
Commands:
  whoami                                       Discover private admin chat ID safely via getUpdates
  webhook-status                               Inspect Telegram bot & webhook configuration
  webhook-set [--url https://.../webhook]      Register HTTPS webhook with secret token
  webhook-delete --confirm [--drop-pending]    Explicitly delete an active Telegram webhook`);
}

main().catch((err) => {
  const msg = sanitizeTelegramErrorMessage(err instanceof Error ? err.message : String(err));
  console.error(`Telegram CLI error: ${msg}`);
  process.exitCode = 1;
});
