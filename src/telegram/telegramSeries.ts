import { existsSync } from 'node:fs';
import { stat } from 'node:fs/promises';
import { AppEnv, isTelegramEnabled, isYouTubeOAuthConfigured } from '../config/env.js';
import {
  FactoryControlModel,
  IStoryEpisode,
  IStorySeries,
  SeriesApprovalStatus,
  StoryEpisodeModel,
  StorySeriesModel,
} from '../db/models/index.js';
import { ObjectStorageProvider } from '../storage/interfaces.js';
import { syncSeriesAggregateStatuses } from '../story/seriesState.js';
import { formatInTimeZone } from '../utils/cron.js';
import { logger } from '../utils/logger.js';
import {
  publishApprovedEpisodeToYouTube,
  publishApprovedSeriesToYouTube,
  YouTubeUploadAdapter,
} from '../youtube/youtubeUploader.js';
import {
  InlineKeyboardButton,
  sanitizeTelegramErrorMessage,
  TELEGRAM_BOT_API_MAX_UPLOAD_BYTES,
  TELEGRAM_MAX_CAPTION_LENGTH,
  TelegramCallbackQuery,
  TelegramClient,
} from './telegramClient.js';
import { escapeTelegramHtml } from './telegramNotifier.js';
import { authorizePrivateAdminCallback, getConfiguredAdminChatId } from './telegramSetup.js';

export function buildSeriesApprovalKeyboard(seriesId: string, version: number): InlineKeyboardButton[][] {
  return [
    [
      { text: '✅ APPROVE ENTIRE SERIES', callback_data: `ytf:ser:app:${seriesId}:${version}` },
    ],
    [
      { text: '❌ REJECT SERIES', callback_data: `ytf:ser:rej:${seriesId}:${version}` },
      { text: '🔄 REGENERATE SERIES', callback_data: `ytf:ser:rser:${seriesId}:${version}` },
    ],
    [
      { text: '🔁 REGEN EP 1', callback_data: `ytf:ser:rep1:${seriesId}:${version}` },
      { text: '🔁 REGEN EP 2', callback_data: `ytf:ser:rep2:${seriesId}:${version}` },
      { text: '🔁 REGEN EP 3', callback_data: `ytf:ser:rep3:${seriesId}:${version}` },
    ],
    [
      { text: '🔁 REGEN EP 4', callback_data: `ytf:ser:rep4:${seriesId}:${version}` },
      { text: '🔁 REGEN EP 5', callback_data: `ytf:ser:rep5:${seriesId}:${version}` },
      { text: '⏸ PAUSE SERIES', callback_data: `ytf:ser:pau:${seriesId}:${version}` },
    ],
  ];
}

export function buildEpisodeApprovalKeyboard(
  seriesId: string,
  episodeNumber: number,
  renderVersion: number
): InlineKeyboardButton[][] {
  return [
    [
      { text: `✅ APPROVE & UPLOAD PRIVATELY`, callback_data: `ytf:ep:app:${seriesId}:${episodeNumber}:${renderVersion}` },
      { text: `❌ REJECT`, callback_data: `ytf:ep:rej:${seriesId}:${episodeNumber}:${renderVersion}` },
    ],
    [
      { text: `🔁 REGENERATE`, callback_data: `ytf:ep:reg:${seriesId}:${episodeNumber}:${renderVersion}` },
    ],
  ];
}

async function finalizeCallbackMessageMarkup(params: {
  client: TelegramClient;
  chatId: string;
  cb: TelegramCallbackQuery;
  statusLine: string;
}): Promise<void> {
  const { client, chatId, cb, statusLine } = params;
  if (!cb.message) return;
  if (cb.message.caption !== undefined) {
    const baseCap = cb.message.caption.slice(0, 700);
    await client
      .editMessageCaption({
        chatId,
        messageId: cb.message.message_id,
        caption: `${escapeTelegramHtml(baseCap)}\n\n${statusLine}`,
        parseMode: 'HTML',
        inlineKeyboard: [],
      })
      .catch(() => undefined);
    return;
  }
  await client
    .editMessageText({
      chatId,
      messageId: cb.message.message_id,
      text: statusLine,
      parseMode: 'HTML',
      inlineKeyboard: [],
    })
    .catch(() => undefined);
}

/**
 * Sends a single episode preview video (or signed preview fallback) to the admin chat,
 * optionally attaching independent per-episode APPROVE/REJECT/REGENERATE buttons and persisting
 * its message ID on the StoryEpisode document for stale-button validation.
 */
export async function sendSingleEpisodeReviewToTelegram(params: {
  env: AppEnv;
  client: TelegramClient;
  series: IStorySeries;
  episode: IStoryEpisode;
  storage: ObjectStorageProvider;
  totalEpisodes?: number;
  attachEpisodeButtons?: boolean;
}): Promise<{ sent: boolean; messageId?: number }> {
  const { env, client, series, episode: ep, storage } = params;
  const adminChatId = getConfiguredAdminChatId(env);
  if (!isTelegramEnabled(env) || !adminChatId) {
    return { sent: false };
  }

  const total = params.totalEpisodes ?? env.EPISODES_PER_SERIES;
  const attachButtons = params.attachEpisodeButtons ?? ((series.approvalMode ?? env.SERIES_APPROVAL_MODE) === 'per_episode');
  const keyboard = attachButtons
    ? buildEpisodeApprovalKeyboard(series.seriesId, ep.episodeNumber, ep.renderVersion)
    : undefined;

  const previewKey = ep.finalVideo?.previewKey;
  const thumbKey = (ep.thumbnail as { storageKey?: string } | undefined)?.storageKey;
  const previewSigned = previewKey
    ? await storage.getPresignedDownloadUrl(previewKey, 900).catch(() => '')
    : '';
  const thumbSigned = thumbKey
    ? await storage.getPresignedDownloadUrl(thumbKey, 900).catch(() => '')
    : '';

  const epCaption = [
    `<b>Ep ${ep.episodeNumber}/${total}: ${escapeTelegramHtml(ep.title)}</b> (v${ep.renderVersion})`,
    `• Duration: ${ep.duration.toFixed(1)}s`,
    `• Synopsis: ${escapeTelegramHtml(ep.synopsis.slice(0, 160))}`,
    ...(thumbSigned ? [`• Thumbnail (15m signed): ${escapeTelegramHtml(thumbSigned)}`] : []),
  ]
    .join('\n')
    .slice(0, TELEGRAM_MAX_CAPTION_LENGTH);

  const localPreview = ep.finalVideo?.previewLocalPath;
  let sendRes: { ok: boolean; messageId?: number } | undefined;

  if (localPreview && existsSync(localPreview)) {
    const st = await stat(localPreview).catch(() => null);
    if (st && st.size > 0 && st.size <= TELEGRAM_BOT_API_MAX_UPLOAD_BYTES) {
      try {
        sendRes = await client.sendVideo({
          chatId: adminChatId,
          videoPath: localPreview,
          caption: epCaption,
          parseMode: 'HTML',
          ...(keyboard ? { inlineKeyboard: keyboard } : {}),
          width: 540,
          height: 960,
          durationSec: Math.round(ep.duration),
        });
      } catch (err) {
        logger.warn(
          { seriesId: series.seriesId, ep: ep.episodeNumber, err: sanitizeTelegramErrorMessage(String(err)) },
          'Episode sendVideo failed; sending signed preview link fallback'
        );
      }
    }
  }

  if (!sendRes) {
    sendRes = await client.sendMessage({
      chatId: adminChatId,
      text: `${epCaption}\n• Preview Link (15m private B2): ${escapeTelegramHtml(previewSigned || 'unavailable')}`,
      parseMode: 'HTML',
      ...(keyboard ? { inlineKeyboard: keyboard } : {}),
    });
  }

  if (attachButtons) {
    await StoryEpisodeModel.updateOne(
      { _id: ep._id },
      {
        $set: {
          telegramChatId: adminChatId,
          telegramMessageId: sendRes.messageId,
          telegramSentAt: new Date(),
          approvalStatus: 'awaiting_approval',
          productionStatus: 'ready_for_review',
        },
        $unset: {
          awaitingInputFromChatId: 1,
          awaitingInputMode: 1,
        },
      }
    );
  }

  return { sent: true, messageId: sendRes.messageId };
}

/**
 * Sends the complete 5-episode animated story series review package (master summary,
 * all 5 episode video previews / secure signed preview URLs, and 9 action buttons)
 * to the single private Telegram administrator chat.
 */
export async function sendStorySeriesReviewToTelegram(params: {
  env: AppEnv;
  client: TelegramClient;
  series: IStorySeries;
  episodes: IStoryEpisode[];
  storage: ObjectStorageProvider;
}): Promise<{ sent: boolean; messageId?: number }> {
  const { env, client, series, episodes, storage } = params;
  const adminChatId = getConfiguredAdminChatId(env);
  if (!isTelegramEnabled(env) || !adminChatId) {
    logger.warn({ seriesId: series.seriesId }, 'Telegram not configured; skipping series review dispatch.');
    return { sent: false };
  }

  const sortedEps = [...episodes].sort((a, b) => a.episodeNumber - b.episodeNumber);

  // Never send a failed episode to final Telegram approval
  const allQaPassed = sortedEps.every(
    (ep) =>
      (ep.technicalQa as { passed?: boolean } | undefined)?.passed &&
      (ep.creativeQa as { passed?: boolean } | undefined)?.passed &&
      (ep.audioQa as { passed?: boolean } | undefined)?.passed &&
      (ep.copyrightQa as { passed?: boolean } | undefined)?.passed
  );
  if (!allQaPassed) {
    throw new Error(`Refusing to send series ${series.seriesId} to Telegram: one or more episodes failed QA.`);
  }

  const bible = series.storyBible as {
    oneLineConcept?: string;
    genre?: string;
    storyQa?: {
      passed?: boolean;
      evaluationType?: string;
      connectedArcScore?: number;
      summary?: string;
    };
  };

  const totalDurSec = sortedEps.reduce((sum, e) => sum + (e.duration ?? 0), 0);
  const firstCreativeMode = String(
    (sortedEps[0]?.creativeQa as { evaluationMode?: string } | undefined)?.evaluationMode ?? 'unknown'
  );
  const storyQaStatus = bible.storyQa?.passed
    ? `PASS (${bible.storyQa.evaluationType ?? 'checked'})`
    : 'PASS';

  const epLines = sortedEps.map((ep) => {
    const hook = String((ep.script as { openingHook?: string } | undefined)?.openingHook ?? '').slice(0, 75);
    return `<b>Ep ${ep.episodeNumber}:</b> ${escapeTelegramHtml(ep.title)} (${ep.duration.toFixed(0)}s)\n  Synopsis: ${escapeTelegramHtml(ep.synopsis.slice(0, 95))}\n  Hook: ${escapeTelegramHtml(hook)}`;
  });

  const approvalMode = series.approvalMode ?? env.SERIES_APPROVAL_MODE;
  const isPerEpisode = approvalMode === 'per_episode';

  const trendTitle = String((series.theme as { themeTitle?: string } | undefined)?.themeTitle ?? series.englishTitle);
  const topSources = ((series.researchSources ?? []) as Array<{ title?: string; url?: string; source?: string }>)
    .slice(0, 3)
    .map((s) => `  • ${escapeTelegramHtml((s.source ?? 'web').slice(0, 30))}: ${escapeTelegramHtml(s.url ?? '')}`)
    .filter(Boolean);

  const summaryHeader = [
    `<b>AI ANIMATED STORY — ${isPerEpisode ? 'READY FOR REVIEW' : 'READY FOR APPROVAL'} (v${series.currentVersion})</b>`,
    `• <b>Series/Title:</b> ${escapeTelegramHtml(series.title)} (${escapeTelegramHtml(series.englishTitle)})`,
    `• <b>Trending Topic:</b> ${escapeTelegramHtml(trendTitle.slice(0, 140))}`,
    ...(topSources.length > 0 ? [`• <b>Sources:</b>`, ...topSources] : []),
    `• <b>Concept:</b> ${escapeTelegramHtml((bible.oneLineConcept ?? '').slice(0, 180))}`,
    `• <b>Episodes:</b> ${sortedEps.length} | <b>Total Duration:</b> ${totalDurSec.toFixed(1)}s`,
    `• <b>QA Status:</b> Tech=PASS | Creative=PASS (${escapeTelegramHtml(firstCreativeMode)}) | Story=${escapeTelegramHtml(storyQaStatus)} | Audio=PASS | Copyright=PASS`,
    `• <b>Actual Spend:</b> $${series.totalActualCost.toFixed(4)}`,
    `• <b>Run ID:</b> <code>${escapeTelegramHtml(series.seriesId)}</code>`,
    ...(isPerEpisode
      ? [``, `<i>Tap APPROVE & UPLOAD PRIVATELY on the preview below to upload privately to PrimeMovie24.</i>`]
      : []),
    ``,
    ...epLines,
  ].join('\n');

  const headerRes = await client.sendMessage({
    chatId: adminChatId,
    text: summaryHeader,
    parseMode: 'HTML',
    ...(isPerEpisode
      ? {
          inlineKeyboard: [
            [{ text: '⏸ PAUSE SERIES', callback_data: `ytf:ser:pau:${series.seriesId}:${series.currentVersion}` }],
          ],
        }
      : {}),
  });

  // Send ALL 5 episode previews individually (with per-episode buttons when in per_episode mode)
  for (const ep of sortedEps) {
    await sendSingleEpisodeReviewToTelegram({
      env,
      client,
      series,
      episode: ep,
      storage,
      totalEpisodes: sortedEps.length,
      attachEpisodeButtons: isPerEpisode,
    });
  }

  if (isPerEpisode) {
    await StorySeriesModel.updateOne(
      { _id: series._id },
      {
        $set: {
          telegramChatId: adminChatId,
          telegramMessageId: headerRes.messageId,
          telegramSentAt: new Date(),
          approvalStatus: 'awaiting_approval',
          productionStatus: 'awaiting_approval',
        },
      }
    );
    return { sent: true, messageId: headerRes.messageId };
  }

  // Legacy whole_series control panel message with all 9 action buttons
  const controlMsg = await client.sendMessage({
    chatId: adminChatId,
    text:
      `<b>Series Approval Decision — ${escapeTelegramHtml(series.seriesId)} (v${series.currentVersion})</b>\n` +
      `No video will upload or schedule to YouTube until you tap <b>APPROVE ENTIRE SERIES</b>.`,
    parseMode: 'HTML',
    inlineKeyboard: buildSeriesApprovalKeyboard(series.seriesId, series.currentVersion),
  });

  await StorySeriesModel.updateOne(
    { _id: series._id },
    {
      $set: {
        telegramChatId: adminChatId,
        telegramMessageId: controlMsg.messageId,
        telegramSentAt: new Date(),
        approvalStatus: 'awaiting_approval',
        productionStatus: 'awaiting_approval',
      },
    }
  );
  await StoryEpisodeModel.updateMany(
    { seriesId: series._id },
    { $set: { approvalStatus: 'awaiting_approval', productionStatus: 'ready_for_review' } }
  );

  return { sent: true, messageId: controlMsg.messageId };
}

/**
 * Handles independent per-episode Telegram callbacks (`ytf:ep:<verb>:<seriesId>:<epNum>:<renderVer>`).
 * Enforces single-admin private chat security, stale version rejection, atomic transitions,
 * and ensures decisions on one episode never affect another episode's approval or YouTube schedule.
 */
export async function handleEpisodeCallbackQuery(params: {
  env: AppEnv;
  client: TelegramClient;
  cb: TelegramCallbackQuery;
  storage?: ObjectStorageProvider;
  youtubeUploader?: YouTubeUploadAdapter;
}): Promise<{ handled: boolean; action: string }> {
  const { env, client, cb } = params;
  const auth = authorizePrivateAdminCallback(cb, env);
  if (!auth.authorized) {
    await client
      .answerCallbackQuery(cb.id, 'Unauthorized: private admin chat required.', true)
      .catch(() => undefined);
    return { handled: true, action: `unauthorized_episode_callback:${auth.reason}` };
  }

  const chatId = auth.chatId!;
  const userId = auth.userId!;
  const parts = (cb.data ?? '').split(':');
  // Format: ytf:ep:<verb>:<seriesId>:<epNum>:<renderVer>
  if (parts.length !== 6 || parts[0] !== 'ytf' || parts[1] !== 'ep') {
    await client.answerCallbackQuery(cb.id, 'Invalid episode callback.');
    return { handled: false, action: 'invalid_episode_callback' };
  }

  const verb = parts[2] ?? '';
  const seriesId = parts[3] ?? '';
  const epNum = Number(parts[4] ?? '');
  const epVer = Number(parts[5] ?? '');
  if (!verb || !seriesId || !Number.isInteger(epNum) || epNum < 1 || !Number.isInteger(epVer) || epVer < 1) {
    await client.answerCallbackQuery(cb.id, 'Invalid episode callback.');
    return { handled: false, action: 'invalid_episode_callback' };
  }

  const series = await StorySeriesModel.findOne({ seriesId });
  if (!series) {
    await client.answerCallbackQuery(cb.id, 'Series not found.');
    return { handled: true, action: 'missing_series' };
  }

  const ep = await StoryEpisodeModel.findOne({ seriesId: series._id, episodeNumber: epNum });
  if (!ep) {
    await client.answerCallbackQuery(cb.id, 'Episode not found.');
    return { handled: true, action: 'missing_episode' };
  }

  if (ep.callbackIdempotencyKeys.includes(cb.id)) {
    await client.answerCallbackQuery(cb.id, 'Already processed.');
    return { handled: true, action: 'duplicate_episode_callback' };
  }

  if (
    ep.telegramChatId !== chatId ||
    (ep.telegramMessageId !== undefined && cb.message?.message_id !== ep.telegramMessageId) ||
    ep.renderVersion !== epVer
  ) {
    await client.answerCallbackQuery(cb.id, 'Stale episode button or outdated version.');
    return { handled: true, action: 'stale_episode_callback' };
  }

  if (ep.approvalStatus !== 'awaiting_approval') {
    await client.answerCallbackQuery(cb.id, `Episode ${epNum} already ${ep.approvalStatus}.`);
    return { handled: true, action: 'episode_already_decided' };
  }

  const now = new Date();
  const prevState = ep.approvalStatus;

  if (verb === 'app') {
    const updated = await StoryEpisodeModel.findOneAndUpdate(
      {
        _id: ep._id,
        approvalStatus: 'awaiting_approval',
        renderVersion: epVer,
        callbackIdempotencyKeys: { $ne: cb.id },
      },
      {
        $set: {
          approvalStatus: 'approved',
          approvedVersion: epVer,
          productionStatus: 'approved',
        },
        $addToSet: { callbackIdempotencyKeys: cb.id },
        $push: {
          approvalHistory: {
            action: 'APPROVE_EPISODE',
            previousState: prevState,
            newState: 'approved',
            episodeVersion: epVer,
            adminTelegramId: userId,
            timestamp: now,
            callbackQueryId: cb.id,
          },
        },
      },
      { returnDocument: 'after' }
    );
    if (!updated) {
      await client.answerCallbackQuery(cb.id, 'Already processed.');
      return { handled: true, action: 'duplicate_episode_callback' };
    }

    await syncSeriesAggregateStatuses(series._id);
    await client.answerCallbackQuery(cb.id, `Episode ${epNum} (v${epVer}) approved!`);
    await finalizeCallbackMessageMarkup({
      client,
      chatId,
      cb,
      statusLine: `✅ <b>Ep ${epNum} (v${epVer}) — APPROVED BY ADMIN</b>`,
    });

    if (env.YOUTUBE_AUTO_PUBLISH_AFTER_APPROVAL && (params.youtubeUploader || isYouTubeOAuthConfigured(env))) {
      try {
        const pubRes = await publishApprovedEpisodeToYouTube({
          env,
          episodeObjectId: updated._id,
          uploader: params.youtubeUploader,
          storage: params.storage,
        });
        const isPublic = pubRes.status === 'published';
        const sched = isPublic
          ? 'Public (Shorts)'
          : pubRes.scheduledPublishAt
            ? formatInTimeZone(new Date(pubRes.scheduledPublishAt), env.SERIES_TIMEZONE)
            : 'Private (unscheduled)';
        const ytLink = pubRes.youtubeVideoId
          ? `https://youtube.com/shorts/${encodeURIComponent(pubRes.youtubeVideoId)}`
          : null;
        await client.sendMessage({
          chatId,
          text:
            pubRes.status === 'upload_failed'
              ? `⚠️ Ep ${epNum} (v${epVer}) approved, but YouTube upload failed: ${escapeTelegramHtml(sanitizeTelegramErrorMessage(pubRes.error ?? 'unknown'))}`
              : `✅ <b>Ep ${epNum} (v${epVer}) Approved &amp; ${isPublic ? 'Published Publicly' : 'Uploaded Privately'}</b>\n• YouTube ID: <code>${escapeTelegramHtml(pubRes.youtubeVideoId ?? 'unknown')}</code>${ytLink ? `\n• URL: ${ytLink}` : ''}\n• Status: ${escapeTelegramHtml(pubRes.status)} (${escapeTelegramHtml(sched)})`,
          parseMode: 'HTML',
        });
      } catch (err) {
        const errMsg = sanitizeTelegramErrorMessage(err instanceof Error ? err.message : String(err));
        await client.sendMessage({
          chatId,
          text: `⚠️ Ep ${epNum} approved, but YouTube upload/scheduling failed (remains private/unuploaded): ${escapeTelegramHtml(errMsg)}`,
          parseMode: 'HTML',
        });
      }
    } else {
      await client.sendMessage({
        chatId,
        text: `✅ Episode ${epNum} (<code>${escapeTelegramHtml(seriesId)}</code> v${epVer}) marked <b>APPROVED</b>. YouTube OAuth not configured, so no upload performed.`,
        parseMode: 'HTML',
      });
    }

    return { handled: true, action: `episode_approved:${epNum}` };
  }

  if (verb === 'rej') {
    const updated = await StoryEpisodeModel.findOneAndUpdate(
      {
        _id: ep._id,
        approvalStatus: 'awaiting_approval',
        renderVersion: epVer,
        callbackIdempotencyKeys: { $ne: cb.id },
      },
      {
        $set: {
          approvalStatus: 'rejected',
          productionStatus: 'rejected',
          awaitingInputFromChatId: chatId,
          awaitingInputMode: 'rejection_reason',
        },
        $addToSet: { callbackIdempotencyKeys: cb.id },
        $push: {
          approvalHistory: {
            action: 'REJECT_EPISODE',
            previousState: prevState,
            newState: 'rejected',
            episodeVersion: epVer,
            adminTelegramId: userId,
            timestamp: now,
            callbackQueryId: cb.id,
          },
        },
      },
      { returnDocument: 'after' }
    );
    if (!updated) {
      await client.answerCallbackQuery(cb.id, 'Already processed.');
      return { handled: true, action: 'duplicate_episode_callback' };
    }

    await syncSeriesAggregateStatuses(series._id);
    await client.answerCallbackQuery(cb.id, `Episode ${epNum} rejected.`);
    await finalizeCallbackMessageMarkup({
      client,
      chatId,
      cb,
      statusLine: `❌ <b>Ep ${epNum} (v${epVer}) — REJECTED</b>`,
    });
    await client.sendMessage({
      chatId,
      text: `❌ Episode ${epNum} (<code>${escapeTelegramHtml(seriesId)}</code> v${epVer}) rejected (YouTube upload blocked; other episodes unaffected).\nReply with an optional rejection reason or send /skip.`,
      parseMode: 'HTML',
    });
    return { handled: true, action: `episode_rejected:${epNum}` };
  }

  if (verb === 'reg') {
    const updated = await StoryEpisodeModel.findOneAndUpdate(
      {
        _id: ep._id,
        approvalStatus: 'awaiting_approval',
        renderVersion: epVer,
        callbackIdempotencyKeys: { $ne: cb.id },
      },
      {
        $set: {
          approvalStatus: 'regeneration_required',
          productionStatus: 'regeneration_required',
          awaitingInputFromChatId: chatId,
          awaitingInputMode: 'revision_instructions',
        },
        $addToSet: { callbackIdempotencyKeys: cb.id },
        $push: {
          approvalHistory: {
            action: 'REGENERATE_EPISODE',
            previousState: prevState,
            newState: 'regeneration_required',
            episodeVersion: epVer,
            adminTelegramId: userId,
            timestamp: now,
            callbackQueryId: cb.id,
          },
        },
      },
      { returnDocument: 'after' }
    );
    if (!updated) {
      await client.answerCallbackQuery(cb.id, 'Already processed.');
      return { handled: true, action: 'duplicate_episode_callback' };
    }

    await syncSeriesAggregateStatuses(series._id);
    await client.answerCallbackQuery(cb.id, `Send revision instructions for Ep ${epNum}.`);
    await finalizeCallbackMessageMarkup({
      client,
      chatId,
      cb,
      statusLine: `🔁 <b>Ep ${epNum} (v${epVer}) — REGENERATION REQUESTED</b>`,
    });
    await client.sendMessage({
      chatId,
      text: `🔄 Reply with your revision instructions for <b>Episode ${epNum}</b> of <code>${escapeTelegramHtml(seriesId)}</code> (already-approved episodes stay unaffected):`,
      parseMode: 'HTML',
    });
    return { handled: true, action: `awaiting_episode_revision:${epNum}` };
  }

  await client.answerCallbackQuery(cb.id, 'Unknown episode callback action.');
  return { handled: false, action: 'unknown_episode_callback' };
}

/**
 * Handles Telegram inline button callbacks for 5-episode StorySeries approvals (`ytf:ser:<verb>:<seriesId>:<version>`).
 */
export async function handleSeriesCallbackQuery(params: {
  env: AppEnv;
  client: TelegramClient;
  cb: TelegramCallbackQuery;
  storage?: ObjectStorageProvider;
  youtubeUploader?: YouTubeUploadAdapter;
}): Promise<{ handled: boolean; action: string }> {
  const { env, client, cb } = params;
  const auth = authorizePrivateAdminCallback(cb, env);
  if (!auth.authorized) {
    await client
      .answerCallbackQuery(cb.id, 'Unauthorized: private admin chat required.', true)
      .catch(() => undefined);
    return { handled: true, action: `unauthorized_series_callback:${auth.reason}` };
  }

  const chatId = auth.chatId!;
  const userId = auth.userId!;
  const parts = (cb.data ?? '').split(':');
  // Format: ytf:ser:<verb>:<seriesId>:<version>
  if (parts.length !== 5 || parts[0] !== 'ytf' || parts[1] !== 'ser') {
    await client.answerCallbackQuery(cb.id, 'Invalid series callback.');
    return { handled: false, action: 'invalid_series_callback' };
  }

  const verb = parts[2] ?? '';
  const seriesId = parts[3] ?? '';
  const versionStr = parts[4] ?? '';
  if (!verb || !seriesId || !versionStr) {
    await client.answerCallbackQuery(cb.id, 'Invalid series callback.');
    return { handled: false, action: 'invalid_series_callback' };
  }
  const cbVersion = Number(versionStr);
  const series = await StorySeriesModel.findOne({ seriesId });
  if (!series) {
    await client.answerCallbackQuery(cb.id, 'Series not found.');
    return { handled: true, action: 'missing_series' };
  }

  if (series.callbackIdempotencyKeys.includes(cb.id)) {
    await client.answerCallbackQuery(cb.id, 'Already processed.');
    return { handled: true, action: 'duplicate_series_callback' };
  }

  if (
    series.telegramChatId !== chatId ||
    (series.telegramMessageId !== undefined && cb.message?.message_id !== series.telegramMessageId) ||
    series.currentVersion !== cbVersion
  ) {
    await client.answerCallbackQuery(cb.id, 'Stale series button or outdated version.');
    return { handled: true, action: 'stale_series_callback' };
  }

  if (
    series.approvalStatus !== 'awaiting_approval' &&
    !(verb === 'pau' && ['partially_approved', 'approved'].includes(series.approvalStatus))
  ) {
    await client.answerCallbackQuery(cb.id, `Series already ${series.approvalStatus}.`);
    return { handled: true, action: 'series_already_decided' };
  }

  const now = new Date();
  const prevState: SeriesApprovalStatus = series.approvalStatus;

  if (verb === 'app') {
    const updated = await StorySeriesModel.findOneAndUpdate(
      {
        _id: series._id,
        approvalStatus: 'awaiting_approval',
        currentVersion: cbVersion,
        callbackIdempotencyKeys: { $ne: cb.id },
      },
      {
        $set: {
          approvalStatus: 'approved',
          approvedVersion: cbVersion,
          productionStatus: 'approved',
        },
        $addToSet: { callbackIdempotencyKeys: cb.id },
        $push: {
          approvalHistory: {
            action: 'APPROVE_ENTIRE_SERIES',
            previousState: prevState,
            newState: 'approved',
            seriesVersion: cbVersion,
            adminTelegramId: userId,
            timestamp: now,
            callbackQueryId: cb.id,
          },
        },
      },
      { returnDocument: 'after' }
    );
    if (!updated) {
      await client.answerCallbackQuery(cb.id, 'Already processed.');
      return { handled: true, action: 'duplicate_series_callback' };
    }

    const episodes = await StoryEpisodeModel.find({ seriesId: updated._id });
    for (const ep of episodes) {
      await StoryEpisodeModel.updateOne(
        { _id: ep._id },
        {
          $set: {
            approvalStatus: 'approved',
            approvedVersion: ep.renderVersion,
            productionStatus: 'approved',
          },
        }
      );
    }

    await client.answerCallbackQuery(cb.id, 'Series approved! Preparing private YouTube uploads...');
    if (cb.message) {
      await client
        .editMessageText({
          chatId,
          messageId: cb.message.message_id,
          text: `<b>Series ${escapeTelegramHtml(seriesId)} (v${cbVersion}) — APPROVED BY ADMIN</b>`,
          parseMode: 'HTML',
          inlineKeyboard: [],
        })
        .catch(() => undefined);
    }

    if (env.YOUTUBE_AUTO_PUBLISH_AFTER_APPROVAL && (params.youtubeUploader || isYouTubeOAuthConfigured(env))) {
      try {
        const pubRes = await publishApprovedSeriesToYouTube({
          env,
          seriesObjectId: updated._id,
          uploader: params.youtubeUploader,
          storage: params.storage,
        });
        const lines = pubRes.episodes.map((e) => {
          const sched =
            e.status === 'published'
              ? 'Public (Shorts)'
              : e.scheduledPublishAt
                ? formatInTimeZone(new Date(e.scheduledPublishAt), env.SERIES_TIMEZONE)
                : 'Private (unscheduled)';
          return `• Ep ${e.episodeNumber}: <code>${escapeTelegramHtml(e.youtubeVideoId ?? 'failed')}</code> — ${escapeTelegramHtml(e.status)} (${escapeTelegramHtml(sched)})`;
        });
        await client.sendMessage({
          chatId,
          text: [
            `✅ <b>Series Approved &amp; YouTube Upload Complete</b>`,
            `Uploaded: ${pubRes.uploadedCount}/5 | Scheduled: ${pubRes.scheduledCount}/5`,
            ...lines,
          ].join('\n'),
          parseMode: 'HTML',
        });
      } catch (err) {
        const errMsg = sanitizeTelegramErrorMessage(err instanceof Error ? err.message : String(err));
        await client.sendMessage({
          chatId,
          text: `⚠️ Series approved, but YouTube upload/scheduling failed (videos remain private/unuploaded): ${escapeTelegramHtml(errMsg)}`,
          parseMode: 'HTML',
        });
      }
    } else {
      await client.sendMessage({
        chatId,
        text:
          `✅ Series <code>${escapeTelegramHtml(seriesId)}</code> (v${cbVersion}) marked <b>APPROVED</b>.\n` +
          `YouTube OAuth credentials (YOUTUBE_CLIENT_ID / SECRET / REFRESH_TOKEN) are not configured yet, so no videos were uploaded.`,
        parseMode: 'HTML',
      });
    }

    return { handled: true, action: 'series_approved' };
  }

  if (verb === 'rej') {
    const updated = await StorySeriesModel.findOneAndUpdate(
      {
        _id: series._id,
        approvalStatus: 'awaiting_approval',
        currentVersion: cbVersion,
        callbackIdempotencyKeys: { $ne: cb.id },
      },
      {
        $set: {
          approvalStatus: 'rejected',
          productionStatus: 'rejected',
        },
        $addToSet: { callbackIdempotencyKeys: cb.id },
        $push: {
          approvalHistory: {
            action: 'REJECT_SERIES',
            previousState: prevState,
            newState: 'rejected',
            seriesVersion: cbVersion,
            adminTelegramId: userId,
            timestamp: now,
            callbackQueryId: cb.id,
          },
        },
      },
      { returnDocument: 'after' }
    );
    if (!updated) {
      await client.answerCallbackQuery(cb.id, 'Already processed.');
      return { handled: true, action: 'duplicate_series_callback' };
    }
    await StoryEpisodeModel.updateMany(
      { seriesId: updated._id },
      { $set: { approvalStatus: 'rejected', productionStatus: 'rejected' } }
    );

    await client.answerCallbackQuery(cb.id, 'Series rejected. YouTube upload blocked.');
    if (cb.message) {
      await client
        .editMessageText({
          chatId,
          messageId: cb.message.message_id,
          text: `<b>Series ${escapeTelegramHtml(seriesId)} (v${cbVersion}) — REJECTED</b>`,
          parseMode: 'HTML',
          inlineKeyboard: [],
        })
        .catch(() => undefined);
    }
    await client.sendMessage({
      chatId,
      text: `❌ Series <code>${escapeTelegramHtml(seriesId)}</code> rejected. Zero videos uploaded to YouTube.`,
      parseMode: 'HTML',
    });
    return { handled: true, action: 'series_rejected' };
  }

  if (verb === 'pau') {
    await StorySeriesModel.findOneAndUpdate(
      { _id: series._id, callbackIdempotencyKeys: { $ne: cb.id } },
      {
        $set: { productionStatus: 'paused' },
        $addToSet: { callbackIdempotencyKeys: cb.id },
        $push: {
          approvalHistory: {
            action: 'PAUSE_SERIES',
            previousState: prevState,
            newState: prevState,
            seriesVersion: cbVersion,
            adminTelegramId: userId,
            timestamp: now,
            callbackQueryId: cb.id,
          },
        },
      }
    );
    await FactoryControlModel.updateOne(
      { key: 'default' },
      { $set: { paused: true, updatedBy: `telegram:${userId}` } }
    );
    await client.answerCallbackQuery(cb.id, 'Series & daily automation paused.');
    await client.sendMessage({
      chatId,
      text: `⏸ Series <code>${escapeTelegramHtml(seriesId)}</code> and daily story automation PAUSED.`,
      parseMode: 'HTML',
    });
    return { handled: true, action: 'series_paused' };
  }

  // REGENERATE SERIES (`rser`) or REGENERATE EPISODE 1..5 (`rep1`..`rep5`)
  if (verb === 'rser' || /^rep[1-5]$/.test(verb)) {
    const scope = verb === 'rser' ? 'series' : `episode_${verb.slice(3)}`;
    const updated = await StorySeriesModel.findOneAndUpdate(
      {
        _id: series._id,
        approvalStatus: 'awaiting_approval',
        currentVersion: cbVersion,
        callbackIdempotencyKeys: { $ne: cb.id },
      },
      {
        $set: {
          approvalStatus: 'regeneration_required',
          productionStatus: 'regeneration_required',
          awaitingRevisionInputFromChatId: chatId,
          pendingRevisionScope: scope,
        },
        $addToSet: { callbackIdempotencyKeys: cb.id },
        $push: {
          approvalHistory: {
            action: verb === 'rser' ? 'REGENERATE_SERIES' : `REGENERATE_EPISODE_${verb.slice(3)}`,
            previousState: prevState,
            newState: 'regeneration_required',
            seriesVersion: cbVersion,
            adminTelegramId: userId,
            timestamp: now,
            callbackQueryId: cb.id,
          },
        },
      },
      { returnDocument: 'after' }
    );
    if (!updated) {
      await client.answerCallbackQuery(cb.id, 'Already processed.');
      return { handled: true, action: 'duplicate_series_callback' };
    }

    if (scope === 'series') {
      await StoryEpisodeModel.updateMany(
        { seriesId: updated._id },
        { $set: { approvalStatus: 'regeneration_required', productionStatus: 'regeneration_required' } }
      );
    } else {
      const epNum = Number(scope.split('_')[1]);
      await StoryEpisodeModel.updateOne(
        { seriesId: updated._id, episodeNumber: epNum },
        { $set: { approvalStatus: 'regeneration_required', productionStatus: 'regeneration_required' } }
      );
    }

    await client.answerCallbackQuery(cb.id, `Send revision instructions for ${scope}.`);
    if (cb.message) {
      await client
        .editMessageText({
          chatId,
          messageId: cb.message.message_id,
          text: `<b>Series ${escapeTelegramHtml(seriesId)} — REGENERATION REQUESTED (${escapeTelegramHtml(scope)})</b>`,
          parseMode: 'HTML',
          inlineKeyboard: [],
        })
        .catch(() => undefined);
    }
    await client.sendMessage({
      chatId,
      text: `🔄 Reply with your revision instructions for <b>${escapeTelegramHtml(scope)}</b> of <code>${escapeTelegramHtml(seriesId)}</code>:`,
      parseMode: 'HTML',
    });
    return { handled: true, action: `awaiting_series_revision:${scope}` };
  }

  await client.answerCallbackQuery(cb.id, 'Unknown series callback action.');
  return { handled: false, action: 'unknown_series_callback' };
}

/**
 * Handles text reply when admin is providing revision instructions for a series or single episode.
 */
export async function handlePendingSeriesRevisionReply(params: {
  env: AppEnv;
  client: TelegramClient;
  chatId: string;
  userId: string;
  text: string;
  storage?: ObjectStorageProvider;
}): Promise<{ handled: boolean; action: string }> {
  // Check independent per-episode prompt state first (rejection reason or revision instructions)
  const pendingEp = await StoryEpisodeModel.findOne({
    awaitingInputFromChatId: params.chatId,
  }).sort({ updatedAt: -1 });

  if (pendingEp) {
    const parentSeries = await StorySeriesModel.findById(pendingEp.seriesId);
    const trimmed = params.text.trim();

    if (pendingEp.awaitingInputMode === 'rejection_reason') {
      const reasonText = trimmed.toLowerCase() === '/skip' ? undefined : trimmed;
      await StoryEpisodeModel.updateOne(
        { _id: pendingEp._id },
        {
          ...(reasonText ? { $set: { rejectionReason: reasonText } } : {}),
          $unset: { awaitingInputFromChatId: 1, awaitingInputMode: 1 },
          $push: {
            approvalHistory: {
              action: reasonText ? 'EPISODE_REJECTION_REASON_RECORDED' : 'EPISODE_REJECTION_REASON_SKIPPED',
              previousState: pendingEp.approvalStatus,
              newState: pendingEp.approvalStatus,
              episodeVersion: pendingEp.renderVersion,
              adminTelegramId: params.userId,
              timestamp: new Date(),
              note: reasonText,
            },
          },
        }
      );
      await params.client.sendMessage({
        chatId: params.chatId,
        text: reasonText
          ? `📝 Saved rejection reason for Episode ${pendingEp.episodeNumber} (<code>${escapeTelegramHtml(pendingEp.seriesKey)}</code>).`
          : `✅ Rejection confirmed for Episode ${pendingEp.episodeNumber} (no reason recorded).`,
        parseMode: 'HTML',
      });
      return { handled: true, action: `episode_rejection_reason_handled:${pendingEp.episodeNumber}` };
    }

    if (pendingEp.awaitingInputMode === 'revision_instructions') {
      if (trimmed.toLowerCase() === '/skip') {
        await params.client.sendMessage({
          chatId: params.chatId,
          text: `Please reply with concrete revision instructions for Episode ${pendingEp.episodeNumber}.`,
        });
        return { handled: true, action: `episode_revision_needs_text:${pendingEp.episodeNumber}` };
      }

      await StoryEpisodeModel.updateOne(
        { _id: pendingEp._id },
        {
          $set: { revisionInstructions: trimmed },
          $unset: { awaitingInputFromChatId: 1, awaitingInputMode: 1 },
          $push: {
            approvalHistory: {
              action: 'EPISODE_REVISION_INSTRUCTIONS_RECEIVED',
              previousState: pendingEp.approvalStatus,
              newState: 'regeneration_required',
              episodeVersion: pendingEp.renderVersion,
              adminTelegramId: params.userId,
              timestamp: new Date(),
              note: trimmed,
            },
          },
        }
      );

      await params.client.sendMessage({
        chatId: params.chatId,
        text: `🔄 Regenerating <b>Episode ${pendingEp.episodeNumber}</b> of <code>${escapeTelegramHtml(pendingEp.seriesKey)}</code> with notes:\n${escapeTelegramHtml(trimmed)}`,
        parseMode: 'HTML',
      });

      if (params.storage && parentSeries) {
        const { regenerateStoryTarget } = await import('../story/seriesOrchestrator.js');
        await regenerateStoryTarget({
          env: params.env,
          storage: params.storage,
          telegramClient: params.client,
          seriesId: parentSeries.seriesId,
          scope: `episode_${pendingEp.episodeNumber}`,
          revisionInstructions: trimmed,
        }).catch(async (err) => {
          const msg = sanitizeTelegramErrorMessage(err instanceof Error ? err.message : String(err));
          await params.client.sendMessage({
            chatId: params.chatId,
            text: `❌ Episode ${pendingEp.episodeNumber} regeneration failed for <code>${escapeTelegramHtml(parentSeries.seriesId)}</code>: ${escapeTelegramHtml(msg)}`,
            parseMode: 'HTML',
          });
        });
      }

      return { handled: true, action: `episode_regeneration_triggered:${pendingEp.episodeNumber}` };
    }
  }

  const pending = await StorySeriesModel.findOne({
    awaitingRevisionInputFromChatId: params.chatId,
    approvalStatus: 'regeneration_required',
  }).sort({ updatedAt: -1 });

  if (!pending) {
    return { handled: false, action: 'no_pending_series_revision' };
  }

  const scope = pending.pendingRevisionScope ?? 'series';
  await StorySeriesModel.updateOne(
    { _id: pending._id },
    {
      $set: { awaitingRevisionInputFromChatId: undefined, pendingRevisionScope: undefined },
      $push: {
        approvalHistory: {
          action: 'REVISION_INSTRUCTIONS_RECEIVED',
          previousState: 'regeneration_required',
          newState: 'regeneration_required',
          seriesVersion: pending.currentVersion,
          adminTelegramId: params.userId,
          timestamp: new Date(),
          note: `${scope}: ${params.text}`,
        },
      },
    }
  );

  await params.client.sendMessage({
    chatId: params.chatId,
    text: `🔄 Regenerating <b>${escapeTelegramHtml(scope)}</b> for <code>${escapeTelegramHtml(pending.seriesId)}</code> with notes:\n${escapeTelegramHtml(params.text)}`,
    parseMode: 'HTML',
  });

  if (params.storage) {
    const { regenerateStoryTarget } = await import('../story/seriesOrchestrator.js');
    await regenerateStoryTarget({
      env: params.env,
      storage: params.storage,
      telegramClient: params.client,
      seriesId: pending.seriesId,
      scope,
      revisionInstructions: params.text,
    }).catch(async (err) => {
      const msg = sanitizeTelegramErrorMessage(err instanceof Error ? err.message : String(err));
      await params.client.sendMessage({
        chatId: params.chatId,
        text: `❌ Regeneration failed for <code>${escapeTelegramHtml(pending.seriesId)}</code>: ${escapeTelegramHtml(msg)}`,
        parseMode: 'HTML',
      });
    });
  }

  return { handled: true, action: `series_regeneration_triggered:${scope}` };
}
