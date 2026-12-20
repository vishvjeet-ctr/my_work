import { AppEnv } from '../config/env.js';
import {
  FactoryControlModel,
  JobModel,
  StoryEpisodeModel,
  StorySeriesModel,
  TelegramApprovalModel,
  TelegramProcessedUpdateModel,
  TopicModel,
} from '../db/models/index.js';
import { ObjectStorageProvider } from '../storage/interfaces.js';
import { computeNextCronRun, formatInTimeZone } from '../utils/cron.js';
import { YouTubeUploadAdapter } from '../youtube/youtubeUploader.js';
import { handleApprovalCallbackQuery, handlePendingApprovalTextReply, triggerVideoRegeneration } from './telegramApproval.js';
import { TelegramClient, TelegramMessage, TelegramUpdate } from './telegramClient.js';
import { escapeTelegramHtml } from './telegramNotifier.js';
import {
  handleEpisodeCallbackQuery,
  handlePendingSeriesRevisionReply,
  handleSeriesCallbackQuery,
} from './telegramSeries.js';
import {
  authorizePrivateAdminMessage,
  ensureFactoryControl,
  getConfiguredAdminChatId,
} from './telegramSetup.js';

function getUpdateType(update: TelegramUpdate): 'message' | 'callback_query' | 'other' {
  if (update.callback_query) return 'callback_query';
  if (update.message || update.edited_message) return 'message';
  return 'other';
}

async function recordProcessedUpdate(
  update: TelegramUpdate,
  action: string
): Promise<'recorded' | 'duplicate'> {
  if (typeof update.update_id !== 'number') {
    return 'recorded';
  }
  try {
    await TelegramProcessedUpdateModel.create({
      updateId: update.update_id,
      updateType: getUpdateType(update),
      action,
      processedAt: new Date(),
    });
    return 'recorded';
  } catch (err) {
    const code = (err as { code?: number }).code;
    if (code === 11000) {
      return 'duplicate';
    }
    throw err;
  }
}

async function handleAuthorizedCommand(params: {
  env: AppEnv;
  client: TelegramClient;
  msg: TelegramMessage;
  chatId: string;
  userId: string;
  text: string;
}): Promise<{ handled: boolean; action: string }> {
  const { env, client, msg, chatId, userId, text } = params;
  const cmdToken = text.split(/\s+/)[0]?.toLowerCase() ?? '';

  if (cmdToken === '/start') {
    const ctrl = await ensureFactoryControl(env);
    let botHandle = 'connected';
    try {
      const me = await client.getMe();
      botHandle = me.username ? `@${me.username} (id=${me.id})` : `bot #${me.id}`;
    } catch {
      botHandle = 'connected (getMe unavailable offline)';
    }
    const modeLabel = env.TELEGRAM_WEBHOOK_PUBLIC_URL ? 'HTTPS Webhook' : 'Polling (Local Dev)';

    await client.sendMessage({
      chatId,
      text: [
        `<b>AI YouTube Shorts Factory — Admin Control</b>`,
        `Welcome! Your private chat (<code>${escapeTelegramHtml(chatId)}</code>) is authorized as the single factory administrator.`,
        ``,
        `<b>Connection Status</b>`,
        `• Bot: ${escapeTelegramHtml(botHandle)}`,
        `• Transport: ${modeLabel}`,
        `• Storage: ${env.STORAGE_PROVIDER.toUpperCase()} (${escapeTelegramHtml(env.B2_BUCKET_NAME)})`,
        `• Scheduler: ${ctrl?.paused ? 'PAUSED' : 'ACTIVE'} (${ctrl?.dailyTargetCount ?? env.DAILY_SHORTS_TARGET}/day @ <code>${escapeTelegramHtml(ctrl?.dailyScheduleCron ?? env.DAILY_SCHEDULE_CRON)}</code> ${escapeTelegramHtml(ctrl?.timezone ?? env.DAILY_TIMEZONE)})`,
        ``,
        `<b>How Video Approval Works</b>`,
        `1. Each generated Short passes Technical QA + Creative QA and B2 verification before arriving here.`,
        `2. Tap <b>APPROVE</b> to mark <code>approved_ready_for_manual_publish</code> (auto-publish to YouTube is permanently disabled).`,
        `3. Tap <b>REJECT</b> to reject and optionally record a reason (no automatic regeneration).`,
        `4. Tap <b>REGENERATE</b> and reply with revision instructions to produce a new VideoVersion.`,
        ``,
        `Send /help to view all commands.`,
      ].join('\n'),
      parseMode: 'HTML',
    });
    return { handled: true, action: 'start' };
  }

  if (cmdToken === '/whoami') {
    const username = msg.from?.username ? `@${msg.from.username}` : '(none)';
    await client.sendMessage({
      chatId,
      text: [
        `<b>Telegram Identity</b>`,
        `• Username: ${escapeTelegramHtml(username)}`,
        `• Private Chat ID: <code>${escapeTelegramHtml(chatId)}</code>`,
        `• User ID: <code>${escapeTelegramHtml(userId)}</code>`,
        `• Chat Type: <code>${escapeTelegramHtml(msg.chat.type)}</code>`,
        `• Authorization: <b>AUTHORIZED SINGLE ADMIN</b>`,
      ].join('\n'),
      parseMode: 'HTML',
    });
    return { handled: true, action: 'whoami' };
  }

  if (cmdToken === '/help') {
    await client.sendMessage({
      chatId,
      text: [
        `<b>AI Shorts Factory Bot Commands</b>`,
        `/start — Welcome, approval workflow &amp; connection status`,
        `/whoami — Show your private chat ID &amp; user ID`,
        `/help — Show this command reference`,
        `/pending — List videos &amp; sensitive topics awaiting approval`,
        `/status — Daily automation, current job, next run &amp; recent results`,
        `/pause — Pause scheduled daily Shorts production`,
        `/resume — Resume scheduled daily Shorts production`,
        `/revise &lt;runId&gt; &lt;notes&gt; — Request a new VideoVersion with revisions`,
      ].join('\n'),
      parseMode: 'HTML',
    });
    return { handled: true, action: 'help' };
  }

  if (cmdToken === '/pause') {
    await ensureFactoryControl(env);
    await FactoryControlModel.updateOne(
      { key: 'default' },
      { $set: { paused: true, updatedBy: `telegram:${userId}` } }
    );
    await client.sendMessage({
      chatId,
      text: '⏸ Scheduled daily Shorts production is now <b>PAUSED</b>.',
      parseMode: 'HTML',
    });
    return { handled: true, action: 'paused' };
  }

  if (cmdToken === '/resume') {
    await ensureFactoryControl(env);
    await FactoryControlModel.updateOne(
      { key: 'default' },
      { $set: { paused: false, updatedBy: `telegram:${userId}` } }
    );
    await client.sendMessage({
      chatId,
      text: '▶️ Scheduled daily Shorts production is now <b>ACTIVE</b>.',
      parseMode: 'HTML',
    });
    return { handled: true, action: 'resumed' };
  }

  if (cmdToken === '/status') {
    const ctrl = await ensureFactoryControl(env);
    const cronExpr = ctrl?.dailyScheduleCron ?? env.DAILY_SCHEDULE_CRON;
    const tz = ctrl?.timezone ?? env.DAILY_TIMEZONE;
    const nextRun = computeNextCronRun(cronExpr, tz);
    const nextRunText = nextRun ? formatInTimeZone(nextRun, tz) : `${cronExpr} (${tz})`;

    const [currentJob, lastSuccess, lastJobFailure, lastDeliveryFailure, awaitingVideos, awaitingTopics, awaitingSeries] =
      await Promise.all([
        JobModel.findOne({ status: { $in: ['running', 'queued'] } })
          .sort({ updatedAt: -1 })
          .lean(),
        JobModel.findOne({ status: 'completed' }).sort({ completedAt: -1, updatedAt: -1 }).lean(),
        JobModel.findOne({ status: { $in: ['failed', 'dead_letter'] } })
          .sort({ updatedAt: -1 })
          .lean(),
        TelegramApprovalModel.findOne({ status: 'delivery_failed' }).sort({ updatedAt: -1 }).lean(),
        TelegramApprovalModel.countDocuments({ status: 'awaiting_approval' }),
        TopicModel.countDocuments({ status: 'awaiting_approval' }),
        StorySeriesModel.countDocuments({ approvalStatus: 'awaiting_approval' }),
      ]);

    const currentJobText = currentJob
      ? `<code>${escapeTelegramHtml(currentJob.runId)}</code> (${currentJob.status} · stage=${escapeTelegramHtml(currentJob.currentStage)})`
      : 'None (idle)';

    const lastSuccessText = lastSuccess
      ? `<code>${escapeTelegramHtml(lastSuccess.runId)}</code> — ${escapeTelegramHtml(lastSuccess.topicSnapshot?.topic ?? '')} (${lastSuccess.completedAt ? formatInTimeZone(new Date(lastSuccess.completedAt), tz) : 'completed'})`
      : 'None yet';

    let latestFailureText = 'None';
    if (lastJobFailure) {
      latestFailureText = `Job <code>${escapeTelegramHtml(lastJobFailure.runId)}</code> (${lastJobFailure.status}): ${escapeTelegramHtml((lastJobFailure.lastError ?? 'Unknown error').slice(0, 160))}`;
    } else if (lastDeliveryFailure) {
      latestFailureText = `Telegram delivery <code>${escapeTelegramHtml(lastDeliveryFailure.runId)}</code>: ${escapeTelegramHtml((lastDeliveryFailure.lastDeliveryError ?? 'Delivery failed').slice(0, 160))}`;
    }

    await client.sendMessage({
      chatId,
      text: [
        `<b>AI Shorts Factory — Status</b>`,
        `• <b>Daily Production:</b> ${ctrl?.paused ? 'PAUSED' : 'ACTIVE'} (${ctrl?.dailyTargetCount ?? env.DAILY_SHORTS_TARGET}/day)`,
        `• <b>Schedule:</b> <code>${escapeTelegramHtml(cronExpr)}</code> (${escapeTelegramHtml(tz)})`,
        `• <b>Next Scheduled Generation:</b> ${ctrl?.paused ? 'Paused' : escapeTelegramHtml(nextRunText)}`,
        `• <b>Current Job:</b> ${currentJobText}`,
        `• <b>Last Successful Run:</b> ${lastSuccessText}`,
        `• <b>Latest Failure:</b> ${latestFailureText}`,
        `• <b>Pending Video Approvals:</b> ${awaitingVideos}`,
        `• <b>Pending Story Series (5-Ep):</b> ${awaitingSeries}`,
        `• <b>Pending Sensitive Topics:</b> ${awaitingTopics}`,
      ].join('\n'),
      parseMode: 'HTML',
    });
    return { handled: true, action: 'status' };
  }

  if (cmdToken === '/pending') {
    const [pendingVideos, pendingEpisodes, deliveryFailures, awaitingTopics] = await Promise.all([
      TelegramApprovalModel.find({ status: 'awaiting_approval' }).sort({ createdAt: -1 }).limit(10).lean(),
      StoryEpisodeModel.find({ approvalStatus: 'awaiting_approval' }).sort({ seriesKey: -1, episodeNumber: 1 }).limit(20).lean(),
      TelegramApprovalModel.find({ status: 'delivery_failed' }).sort({ updatedAt: -1 }).limit(5).lean(),
      TopicModel.find({ status: 'awaiting_approval' }).sort({ createdAt: -1 }).limit(10).lean(),
    ]);

    const lines = [`<b>Pending Story Episode Approvals (${pendingEpisodes.length})</b>`];
    if (pendingEpisodes.length === 0) {
      lines.push('• None awaiting episode approval.');
    } else {
      for (const ep of pendingEpisodes) {
        lines.push(
          `• <code>${escapeTelegramHtml(ep.seriesKey)}</code> Ep ${ep.episodeNumber} (v${ep.renderVersion}) — ${escapeTelegramHtml(ep.title.slice(0, 55))}`
        );
      }
    }

    lines.push('');
    lines.push(`<b>Pending Legacy Short Approvals (${pendingVideos.length})</b>`);
    if (pendingVideos.length === 0) {
      lines.push('• None awaiting approval.');
    } else {
      for (const v of pendingVideos) {
        lines.push(
          `• <code>${escapeTelegramHtml(v.runId)}</code> v${v.versionNumber} [${escapeTelegramHtml(v.categoryKey)}] — ${escapeTelegramHtml(v.videoTitle.slice(0, 60))} (id: <code>${escapeTelegramHtml(v.approvalId)}</code>)`
        );
      }
    }

    if (deliveryFailures.length > 0) {
      lines.push('');
      lines.push(`<b>Delivery Failures Pending Retry (${deliveryFailures.length})</b>`);
      for (const d of deliveryFailures) {
        lines.push(`• <code>${escapeTelegramHtml(d.runId)}</code> v${d.versionNumber} — ${escapeTelegramHtml((d.lastDeliveryError ?? 'error').slice(0, 80))}`);
      }
    }

    lines.push('');
    lines.push(`<b>Pending Sensitive Topics (${awaitingTopics.length})</b>`);
    if (awaitingTopics.length === 0) {
      lines.push('• None awaiting topic approval.');
    } else {
      for (const t of awaitingTopics) {
        lines.push(`• [${escapeTelegramHtml(t.categoryKey ?? 'sensitive')}] ${escapeTelegramHtml(t.title.slice(0, 80))}`);
      }
    }

    await client.sendMessage({ chatId, text: lines.join('\n'), parseMode: 'HTML' });
    return { handled: true, action: 'pending' };
  }

  if (text.startsWith('/revise ')) {
    const rest = text.slice('/revise '.length).trim();
    const spaceIdx = rest.indexOf(' ');
    if (spaceIdx <= 0) {
      await client.sendMessage({
        chatId,
        text: 'Usage: /revise <runId> <revision instructions>',
      });
      return { handled: true, action: 'revise_usage' };
    }
    const runId = rest.slice(0, spaceIdx).trim();
    const notes = rest.slice(spaceIdx + 1).trim();
    const job = await JobModel.findOne({ runId }).lean();
    if (!job) {
      await client.sendMessage({ chatId, text: `Job not found: ${runId}` });
      return { handled: true, action: 'revise_missing' };
    }
    const regen = await triggerVideoRegeneration({
      jobId: job._id,
      revisionInstructions: notes,
      actor: `telegram:${userId}`,
    });
    await TelegramApprovalModel.updateMany(
      { jobId: job._id, awaitingRevisionInputFromChatId: chatId },
      {
        $set: {
          revisionInstructions: notes,
          awaitingRevisionInputFromChatId: undefined,
        },
        $push: {
          approvalHistory: {
            action: 'revision_instructions_received',
            status: 'revision_requested',
            actor: `telegram:${userId}`,
            timestamp: new Date(),
            note: notes,
          },
        },
      }
    );
    await client.sendMessage({
      chatId,
      text:
        `🔄 Triggered regeneration for <code>${escapeTelegramHtml(regen.jobRunId)}</code> -> <b>VideoVersion v${regen.nextVersion}</b>\n` +
        `• Starting stage: <code>${escapeTelegramHtml(regen.startStage)}</code>\n` +
        `• Instructions: ${escapeTelegramHtml(notes)}`,
      parseMode: 'HTML',
    });
    return { handled: true, action: 'regeneration_triggered' };
  }

  return { handled: false, action: 'unknown_command' };
}

/**
 * Processes an incoming Telegram update (webhook or polling) idempotently,
 * strictly enforcing single-admin private chat authorization and rejecting groups/channels/strangers.
 */
export async function handleTelegramUpdate(params: {
  env: AppEnv;
  client: TelegramClient;
  update: TelegramUpdate;
  skipUpdateDeduplication?: boolean;
  storage?: ObjectStorageProvider;
  youtubeUploader?: YouTubeUploadAdapter;
}): Promise<{ handled: boolean; action: string }> {
  const { env, client, update } = params;

  // Idempotent update_id check so webhook retries never execute twice
  if (!params.skipUpdateDeduplication && typeof update.update_id === 'number') {
    const existingUpdate = await TelegramProcessedUpdateModel.findOne({
      updateId: update.update_id,
    }).lean();
    if (existingUpdate) {
      if (update.callback_query) {
        await client
          .answerCallbackQuery(update.callback_query.id, 'Already processed.')
          .catch(() => undefined);
      }
      return { handled: true, action: 'duplicate_update_ignored' };
    }
  }

  let outcome: { handled: boolean; action: string } = { handled: false, action: 'ignored' };

  // Reject channel posts and non-private updates outright
  if (update.channel_post || update.edited_channel_post) {
    outcome = { handled: true, action: 'channel_post_rejected' };
    if (!params.skipUpdateDeduplication) {
      await recordProcessedUpdate(update, outcome.action).catch(() => undefined);
    }
    return outcome;
  }

  if (update.callback_query) {
    const cbData = update.callback_query.data ?? '';
    if (cbData.startsWith('ytf:ep:')) {
      outcome = await handleEpisodeCallbackQuery({
        env,
        client,
        cb: update.callback_query,
        storage: params.storage,
        youtubeUploader: params.youtubeUploader,
      });
    } else if (cbData.startsWith('ytf:ser:')) {
      outcome = await handleSeriesCallbackQuery({
        env,
        client,
        cb: update.callback_query,
        storage: params.storage,
        youtubeUploader: params.youtubeUploader,
      });
    } else {
      outcome = await handleApprovalCallbackQuery({
        env,
        client,
        cb: update.callback_query,
      });
    }
    if (!params.skipUpdateDeduplication) {
      await recordProcessedUpdate(update, outcome.action).catch(() => undefined);
    }
    return outcome;
  }

  const incomingMsg = update.message ?? update.edited_message;
  if (incomingMsg) {
    const auth = authorizePrivateAdminMessage(incomingMsg, env);
    const chatId = String(incomingMsg.chat.id);
    const text = (incomingMsg.text ?? '').trim();

    if (!auth.authorized) {
      // Do not reply to groups/channels to avoid bot spam; optionally notify private strangers once
      if (incomingMsg.chat.type === 'private') {
        const msgText =
          !getConfiguredAdminChatId(env)
            ? 'Bot administrator chat ID is not configured yet. Run `npm run telegram:whoami` on the server to complete initial setup.'
            : 'Unauthorized Telegram account. Private admin access required.';
        await client.sendMessage({ chatId, text: msgText }).catch(() => undefined);
      }
      outcome = { handled: true, action: `unauthorized_message:${auth.reason}` };
      if (!params.skipUpdateDeduplication) {
        await recordProcessedUpdate(update, outcome.action).catch(() => undefined);
      }
      return outcome;
    }

    const userId = auth.userId!;
    if (text.startsWith('/')) {
      const cmdOutcome = await handleAuthorizedCommand({
        env,
        client,
        msg: incomingMsg,
        chatId,
        userId,
        text,
      });
      if (cmdOutcome.handled) {
        outcome = cmdOutcome;
      } else if (text === '/skip') {
        const seriesSkip = await handlePendingSeriesRevisionReply({
          env,
          client,
          chatId,
          userId,
          text,
          storage: params.storage,
        });
        outcome = seriesSkip.handled
          ? seriesSkip
          : await handlePendingApprovalTextReply({
              msg: incomingMsg,
              chatId,
              userId,
              text,
              client,
            });
      } else {
        await client.sendMessage({
          chatId,
          text: 'Unknown command. Send /help to see available commands.',
        });
        outcome = { handled: true, action: 'unknown_command' };
      }
    } else if (text.length > 0) {
      const seriesReply = await handlePendingSeriesRevisionReply({
        env,
        client,
        chatId,
        userId,
        text,
        storage: params.storage,
      });
      if (seriesReply.handled) {
        outcome = seriesReply;
      } else {
        const replyOutcome = await handlePendingApprovalTextReply({
          msg: incomingMsg,
          chatId,
          userId,
          text,
          client,
        });
        outcome = replyOutcome.handled
          ? replyOutcome
          : { handled: true, action: 'text_ignored_no_pending_request' };
      }
    }
  }

  if (!params.skipUpdateDeduplication) {
    await recordProcessedUpdate(update, outcome.action).catch(() => undefined);
  }
  return outcome;
}
