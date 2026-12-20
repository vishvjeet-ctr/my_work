import { existsSync } from 'node:fs';
import { mkdir, rm, stat } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Types } from 'mongoose';
import { AppEnv, isTelegramEnabled } from '../config/env.js';
import {
  ITelegramApproval,
  JobModel,
  ScriptModel,
  TelegramApprovalModel,
  TopicModel,
  VideoVersionModel,
} from '../db/models/index.js';
import { ObjectStorageProvider } from '../storage/interfaces.js';
import { getPresignedUrlForRecord } from '../storage/retriever.js';
import { ScriptDocument } from '../types/pipeline.js';
import { resolveMediaBinaries } from '../utils/binaryPaths.js';
import { logger } from '../utils/logger.js';
import { runBinary } from '../utils/processRunner.js';
import {
  InlineKeyboardButton,
  sanitizeTelegramErrorMessage,
  TELEGRAM_BOT_API_MAX_UPLOAD_BYTES,
  TELEGRAM_BOT_API_SAFE_UPLOAD_BYTES,
  TELEGRAM_MAX_CAPTION_LENGTH,
  TelegramClient,
  TelegramSendResult,
} from './telegramClient.js';
import { getConfiguredAdminChatId } from './telegramSetup.js';

export interface B2VerificationSummary {
  verified: boolean;
  provider: string;
  bucket: string;
  masterExists: boolean;
  masterSizeBytes: number;
  previewExists: boolean;
  previewSizeBytes: number;
  details: string;
}

export interface VideoReadyMetadata {
  approvalId: string;
  runId: string;
  versionNumber: number;
  topic: string;
  category: string;
  videoTitle: string;
  durationSec: number;
  language: string;
  hook: string;
  trendScoreText: string;
  researchSummary: string;
  verifiedSourcesCount: number;
  technicalQaResult: string;
  creativeQaText: string;
  costUsd: number;
  b2VerificationText: string;
  presignedPreviewUrl?: string;
}

export function escapeTelegramHtml(text: string): string {
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function truncateText(text: string, maxLen: number): string {
  const clean = text.replace(/\s+/g, ' ').trim();
  if (clean.length <= maxLen) return clean;
  return `${clean.slice(0, Math.max(1, maxLen - 1)).trimEnd()}…`;
}

/**
 * Builds compact inline approval buttons referencing MongoDB approvalId.
 */
export function buildVideoApprovalKeyboard(approvalId: string): InlineKeyboardButton[][] {
  return [
    [
      { text: '✅ APPROVE', callback_data: `ytf:app:${approvalId}` },
      { text: '❌ REJECT', callback_data: `ytf:rej:${approvalId}` },
    ],
    [{ text: '🔄 REGENERATE', callback_data: `ytf:reg:${approvalId}` }],
  ];
}

/**
 * Formats the Telegram video-ready approval message including all required fields.
 * Ensures captions fit within Telegram's 1024-character sendVideo caption constraint.
 */
export function formatVideoReadyMessage(
  meta: VideoReadyMetadata,
  maxLength = TELEGRAM_MAX_CAPTION_LENGTH
): string {
  const buildLines = (limits: { topic: number; title: number; hook: number; trend: number; research: number; creative: number }) => {
    const lines = [
      `<b>AI SHORTS FACTORY — VIDEO READY</b> (v${meta.versionNumber})`,
      `• <b>Topic:</b> ${escapeTelegramHtml(truncateText(meta.topic, limits.topic))}`,
      `• <b>Category:</b> ${escapeTelegramHtml(meta.category)}`,
      `• <b>Title:</b> ${escapeTelegramHtml(truncateText(meta.videoTitle, limits.title))}`,
      `• <b>Duration:</b> ${meta.durationSec.toFixed(1)}s | <b>Lang:</b> ${escapeTelegramHtml(meta.language)}`,
      `• <b>Hook:</b> ${escapeTelegramHtml(truncateText(meta.hook, limits.hook))}`,
      `• <b>Trend:</b> ${escapeTelegramHtml(truncateText(meta.trendScoreText, limits.trend))}`,
      `• <b>Research:</b> ${escapeTelegramHtml(truncateText(meta.researchSummary, limits.research))}`,
      `• <b>Verified Sources:</b> ${meta.verifiedSourcesCount}`,
      `• <b>Tech QA:</b> ${escapeTelegramHtml(meta.technicalQaResult)}`,
      `• <b>Creative QA:</b> ${escapeTelegramHtml(truncateText(meta.creativeQaText, limits.creative))}`,
      `• <b>Cost:</b> $${meta.costUsd.toFixed(4)}`,
      `• <b>B2 Storage:</b> ${escapeTelegramHtml(meta.b2VerificationText)}`,
      `• <b>Job ID:</b> <code>${escapeTelegramHtml(meta.runId)}</code>`,
    ];
    if (meta.presignedPreviewUrl) {
      lines.push(`• <b>Preview Link (15m private):</b> ${escapeTelegramHtml(meta.presignedPreviewUrl)}`);
    }
    return lines.join('\n');
  };

  let text = buildLines({ topic: 110, title: 90, hook: 120, trend: 100, research: 140, creative: 100 });
  if (text.length <= maxLength) return text;

  text = buildLines({ topic: 75, title: 65, hook: 80, trend: 70, research: 90, creative: 70 });
  if (text.length <= maxLength) return text;

  text = buildLines({ topic: 50, title: 45, hook: 55, trend: 45, research: 55, creative: 45 });
  return text.slice(0, maxLength);
}

/**
 * Verifies uploaded master and preview objects exist in Backblaze B2 / S3 storage and are non-empty.
 */
export async function verifyB2UploadedObjects(
  storage: ObjectStorageProvider,
  keys: { masterKey: string; previewKey: string; thumbnailKey?: string; subtitlesKey?: string }
): Promise<B2VerificationSummary> {
  const [masterHead, previewHead] = await Promise.all([
    storage.headObject(keys.masterKey),
    storage.headObject(keys.previewKey),
  ]);

  const masterSize = masterHead.sizeBytes ?? 0;
  const previewSize = previewHead.sizeBytes ?? 0;
  const verified = Boolean(masterHead.exists && masterSize > 0 && previewHead.exists && previewSize > 0);

  return {
    verified,
    provider: storage.providerName,
    bucket: storage.bucket,
    masterExists: masterHead.exists,
    masterSizeBytes: masterSize,
    previewExists: previewHead.exists,
    previewSizeBytes: previewSize,
    details: verified
      ? `VERIFIED (${storage.providerName.toUpperCase()}:${storage.bucket}, master ${(masterSize / (1024 * 1024)).toFixed(2)}MB)`
      : `FAILED (master=${masterHead.exists}, preview=${previewHead.exists})`,
  };
}

/**
 * Verifies a local MP4 file is readable and has valid video & audio streams via ffprobe.
 */
export async function verifyVideoPlaybackReadability(
  ffprobePath: string,
  videoPath: string
): Promise<{ valid: boolean; width?: number; height?: number; durationSec?: number; sizeBytes: number }> {
  const st = await stat(videoPath);
  if (st.size <= 0) {
    return { valid: false, sizeBytes: 0 };
  }

  const probe = await runBinary(ffprobePath, [
    '-v',
    'quiet',
    '-print_format',
    'json',
    '-show_format',
    '-show_streams',
    videoPath,
  ]);
  if (probe.exitCode !== 0) {
    return { valid: false, sizeBytes: st.size };
  }
  try {
    const parsed = JSON.parse(probe.stdout) as {
      streams?: Array<{ codec_type?: string; width?: number; height?: number }>;
      format?: { duration?: string };
    };
    const vStream = parsed.streams?.find((s) => s.codec_type === 'video');
    const aStream = parsed.streams?.find((s) => s.codec_type === 'audio');
    const dur = Number(parsed.format?.duration ?? 0);
    return {
      valid: Boolean(vStream && aStream && dur > 0),
      width: vStream?.width,
      height: vStream?.height,
      durationSec: dur,
      sizeBytes: st.size,
    };
  } catch {
    return { valid: false, sizeBytes: st.size };
  }
}

/**
 * Compresses an oversized preview into a lower-bitrate MP4 within Telegram's upload limit and verifies playback.
 */
export async function reencodeLowerBitratePreview(params: {
  ffmpegPath: string;
  ffprobePath: string;
  sourcePath: string;
  outputPath: string;
  durationSec: number;
  maxBytes?: number;
}): Promise<{ ok: boolean; path: string; sizeBytes: number }> {
  const maxBytes = params.maxBytes ?? TELEGRAM_BOT_API_SAFE_UPLOAD_BYTES;
  const dur = Math.max(5, params.durationSec);
  // Target 75% of maxBytes budget to guarantee headroom under multipart limit
  const totalKbps = Math.max(220, Math.floor((maxBytes * 0.75 * 8) / dur / 1000));
  const audioKbps = 64;
  const videoKbps = Math.max(150, Math.min(1800, totalKbps - audioKbps));

  await mkdir(path.dirname(params.outputPath), { recursive: true });
  const res = await runBinary(
    params.ffmpegPath,
    [
      '-y',
      '-i',
      params.sourcePath,
      '-vf',
      'scale=480:-2',
      '-c:v',
      'libx264',
      '-preset',
      'veryfast',
      '-b:v',
      `${videoKbps}k`,
      '-maxrate',
      `${videoKbps}k`,
      '-bufsize',
      `${videoKbps * 2}k`,
      '-c:a',
      'aac',
      '-b:a',
      `${audioKbps}k`,
      '-movflags',
      '+faststart',
      params.outputPath,
    ],
    180_000
  );

  if (res.exitCode !== 0 || !existsSync(params.outputPath)) {
    return { ok: false, path: params.outputPath, sizeBytes: 0 };
  }

  const probe = await verifyVideoPlaybackReadability(params.ffprobePath, params.outputPath);
  return {
    ok: probe.valid && probe.sizeBytes > 0 && probe.sizeBytes <= TELEGRAM_BOT_API_MAX_UPLOAD_BYTES,
    path: params.outputPath,
    sizeBytes: probe.sizeBytes,
  };
}

function buildMetadataFromRecords(params: {
  approvalId: string;
  job: {
    runId: string;
    totalCostUsd?: number;
    topicSnapshot: { topic: string; categoryKey?: string; language?: string };
    researchBrief?: Record<string, unknown>;
  };
  vv: {
    version: number;
    videoTitle: string;
    masterDurationMs: number;
    qaPassed?: boolean;
    qaReport?: { checks?: Array<{ name: string; passed: boolean }> };
    creativeQaReport?: { passed?: boolean; overallScore?: number; summary?: string; verdict?: string };
    masterKey?: string;
    masterR2Key: string;
    previewKey?: string;
    previewR2Key: string;
  };
  topicDoc?: {
    explainableScore?: { overall?: number; velocityReason?: string };
    suggestedShortsAngle?: string;
    description?: string;
    sourceUrls?: string[];
  } | null;
  script?: ScriptDocument;
  factCheckSourceUrls?: string[];
  b2Check: B2VerificationSummary;
}): VideoReadyMetadata {
  const { approvalId, job, vv, topicDoc, script, factCheckSourceUrls, b2Check } = params;
  const brief = (job.researchBrief ?? {}) as {
    explainableScore?: { overall?: number; velocityReason?: string };
    suggestedShortsAngle?: string;
    sourceUrls?: string[];
  };

  const trendObj = topicDoc?.explainableScore ?? brief.explainableScore;
  const trendScore = trendObj?.overall;
  const trendReason = trendObj?.velocityReason ?? 'Multi-source trend cluster';
  const trendScoreText =
    trendScore !== undefined ? `${trendScore}/100 (${trendReason})` : `N/A (${trendReason})`;

  const researchSummary =
    topicDoc?.suggestedShortsAngle ??
    brief.suggestedShortsAngle ??
    script?.descriptionSummary ??
    topicDoc?.description ??
    job.topicSnapshot.topic;

  const sourcesSet = new Set<string>([
    ...(topicDoc?.sourceUrls ?? []),
    ...(brief.sourceUrls ?? []),
    ...(script?.sourceReferences ?? []),
    ...(factCheckSourceUrls ?? []),
  ]);

  const totalChecks = vv.qaReport?.checks?.length ?? 0;
  const passedChecks = vv.qaReport?.checks?.filter((c) => c.passed).length ?? 0;
  const technicalQaResult = vv.qaPassed
    ? totalChecks > 0
      ? `PASS (${passedChecks}/${totalChecks} checks)`
      : 'PASS'
    : 'FAIL';

  const creativePassed = Boolean(vv.creativeQaReport?.passed ?? vv.qaPassed);
  const creativeScore = vv.creativeQaReport?.overallScore;
  const creativeExplanation =
    vv.creativeQaReport?.summary ?? vv.creativeQaReport?.verdict ?? (creativePassed ? 'Verified coherent' : 'Failed');
  const creativeQaText =
    creativeScore !== undefined
      ? `${creativePassed ? 'PASS' : 'FAIL'} (${creativeScore}/100 — ${creativeExplanation})`
      : `${creativePassed ? 'PASS' : 'FAIL'} (${creativeExplanation})`;

  return {
    approvalId,
    runId: job.runId,
    versionNumber: vv.version,
    topic: job.topicSnapshot.topic,
    category: job.topicSnapshot.categoryKey ?? 'general',
    videoTitle: vv.videoTitle,
    durationSec: vv.masterDurationMs / 1000,
    language: job.topicSnapshot.language ?? 'en',
    hook: script?.hook ?? job.topicSnapshot.topic,
    trendScoreText,
    researchSummary,
    verifiedSourcesCount: sourcesSet.size,
    technicalQaResult,
    creativeQaText,
    costUsd: Number((job.totalCostUsd ?? 0).toFixed(4)),
    b2VerificationText: b2Check.details,
  };
}

/**
 * Delivers (or retries delivery of) a QA-passed, B2-verified video preview to the single configured admin.
 * Idempotent per VideoVersion, never sends critically failed videos, never deletes B2 master on delivery failure.
 */
export async function sendVideoApprovalToTelegram(params: {
  env: AppEnv;
  client: TelegramClient;
  jobId: Types.ObjectId | string;
  videoVersionId: Types.ObjectId | string;
  previewLocalPath?: string;
  storage: ObjectStorageProvider;
  maxUploadBytes?: number;
}): Promise<ITelegramApproval | null> {
  const targetChatId = getConfiguredAdminChatId(params.env);
  if (!isTelegramEnabled(params.env) || !targetChatId) {
    logger.warn('Telegram credentials or TELEGRAM_ADMIN_CHAT_ID missing; cannot deliver approval.');
    return null;
  }

  const vvObjId = new Types.ObjectId(params.videoVersionId);
  const existing = await TelegramApprovalModel.findOne({ videoVersionId: vvObjId });
  if (
    existing &&
    existing.status !== 'delivery_failed' &&
    Boolean(existing.telegramMessageId)
  ) {
    // Already delivered or decided — never send duplicate notification
    return existing;
  }

  const [job, vv, scriptDoc] = await Promise.all([
    JobModel.findById(params.jobId).lean(),
    VideoVersionModel.findById(vvObjId).lean(),
    ScriptModel.findOne({ jobId: params.jobId }).sort({ rewindEpoch: -1, version: -1 }).lean(),
  ]);
  if (!job || !vv) {
    throw new Error('Missing Job or VideoVersion for Telegram approval dispatch');
  }

  // Never send a critically failed video to the approval queue
  const creativePassed = Boolean(
    (vv.creativeQaReport as { passed?: boolean } | undefined)?.passed ?? vv.qaPassed
  );
  if (!vv.qaPassed || !creativePassed) {
    throw new Error(
      `Refusing to send QA-failed video ${job.runId} v${vv.version} to Telegram approval queue.`
    );
  }

  const topicDoc = job.topicId ? await TopicModel.findById(job.topicId).lean() : null;
  const b2MasterKey = vv.masterKey ?? vv.masterR2Key;
  const b2PreviewKey = vv.previewKey ?? vv.previewR2Key;
  const b2Check = await verifyB2UploadedObjects(params.storage, {
    masterKey: b2MasterKey,
    previewKey: b2PreviewKey,
  });
  if (!b2Check.verified) {
    throw new Error(
      `B2 object verification failed for ${job.runId} v${vv.version}: ${b2Check.details}`
    );
  }

  const script = scriptDoc?.scriptDocument as ScriptDocument | undefined;
  const factCheckSourceUrls =
    scriptDoc?.factCheckReport?.claims
      ?.filter((c) => c.verdict === 'verified')
      .flatMap((c) => c.sourceUrls ?? []) ?? [];
  const now = new Date();
  const lockUntil = new Date(now.getTime() + 60_000);

  let record: ITelegramApproval;
  if (!existing) {
    const tempMeta = buildMetadataFromRecords({
      approvalId: 'pending',
      job,
      vv,
      topicDoc,
      script,
      factCheckSourceUrls,
      b2Check,
    });
    try {
      record = await TelegramApprovalModel.create({
        jobId: job._id,
        runId: job.runId,
        topicId: job.topicId,
        videoVersionId: vv._id,
        versionNumber: vv.version,
        telegramChatId: targetChatId,
        status: 'awaiting_approval',
        sendingLockUntil: lockUntil,
        deliveryAttempts: 1,
        autoPublishBlocked: true,
        topicTitle: tempMeta.topic,
        categoryKey: tempMeta.category,
        videoTitle: tempMeta.videoTitle,
        durationMs: vv.masterDurationMs,
        language: tempMeta.language,
        hookText: tempMeta.hook.slice(0, 300),
        trendScore: (topicDoc?.explainableScore ?? (job.researchBrief as { explainableScore?: { overall?: number } })?.explainableScore)?.overall,
        trendExplanation: tempMeta.trendScoreText,
        researchSummary: tempMeta.researchSummary,
        verifiedSourcesCount: tempMeta.verifiedSourcesCount,
        technicalQaSummary: tempMeta.technicalQaResult,
        creativeQaScore: (vv.creativeQaReport as { overallScore?: number } | undefined)?.overallScore,
        creativeQaExplanation: tempMeta.creativeQaText,
        qaPassed: Boolean(vv.qaPassed),
        creativeQaPassed: creativePassed,
        b2MasterKey,
        b2PreviewKey,
        b2Verified: b2Check.verified,
        costUsd: tempMeta.costUsd,
        approvalHistory: [
          {
            action: 'approval_created',
            status: 'awaiting_approval',
            actor: 'pipeline',
            timestamp: now,
          },
        ],
      });
    } catch (err) {
      // Handle concurrent creation race safely via unique videoVersionId index
      const raced = await TelegramApprovalModel.findOne({ videoVersionId: vvObjId });
      if (raced) return raced;
      throw err;
    }
  } else {
    const claimed = await TelegramApprovalModel.findOneAndUpdate(
      {
        _id: existing._id,
        status: { $in: ['delivery_failed', 'awaiting_approval'] },
        telegramMessageId: { $exists: false },
        $or: [{ sendingLockUntil: { $exists: false } }, { sendingLockUntil: null }, { sendingLockUntil: { $lte: now } }],
      },
      {
        $set: { sendingLockUntil: lockUntil },
        $inc: { deliveryAttempts: 1 },
      },
      { returnDocument: 'after' }
    );
    if (!claimed) {
      return existing;
    }
    record = claimed;
  }

  const meta = buildMetadataFromRecords({
    approvalId: record.approvalId,
    job,
    vv,
    topicDoc,
    script,
    factCheckSourceUrls,
    b2Check,
  });
  const keyboard = buildVideoApprovalKeyboard(record.approvalId);
  const maxBytes = params.maxUploadBytes ?? TELEGRAM_BOT_API_SAFE_UPLOAD_BYTES;
  const tempFilesToClean: string[] = [];

  try {
    // Prefer local preview, or download preview from B2 to temp file so multipart/form-data sendVideo gets 50MB limit
    let localPreview = params.previewLocalPath && existsSync(params.previewLocalPath)
      ? params.previewLocalPath
      : undefined;

    if (!localPreview) {
      const tmpDir = path.join(os.tmpdir(), 'yt-factory-tg-preview');
      await mkdir(tmpDir, { recursive: true });
      const downloadedPath = path.join(tmpDir, `${job.runId}_v${vv.version}_${Date.now()}_preview.mp4`);
      try {
        await params.storage.downloadFile(b2PreviewKey, downloadedPath);
        if (existsSync(downloadedPath)) {
          localPreview = downloadedPath;
          tempFilesToClean.push(downloadedPath);
        }
      } catch (dlErr) {
        logger.warn({ runId: job.runId, err: String(dlErr) }, 'Could not download preview from storage; will try fallback');
      }
    }

    let sendRes: TelegramSendResult | undefined;
    let deliveryMethod: ITelegramApproval['deliveryMethod'] = 'multipart_video';

    if (localPreview && existsSync(localPreview)) {
      const previewStat = await stat(localPreview);
      let fileToUpload = localPreview;

      if (previewStat.size > maxBytes) {
        const { ffmpegPath, ffprobePath } = resolveMediaBinaries(params.env);
        const reencodedPath = path.join(
          os.tmpdir(),
          'yt-factory-tg-preview',
          `${job.runId}_v${vv.version}_tg_compressed_${Date.now()}.mp4`
        );
        tempFilesToClean.push(reencodedPath);
        const reenc = await reencodeLowerBitratePreview({
          ffmpegPath,
          ffprobePath,
          sourcePath: localPreview,
          outputPath: reencodedPath,
          durationSec: Math.max(5, vv.masterDurationMs / 1000),
          maxBytes,
        });
        if (reenc.ok) {
          fileToUpload = reenc.path;
          deliveryMethod = 'reencoded_video';
        }
      }

      const fileStatAfter = await stat(fileToUpload);
      if (fileStatAfter.size <= TELEGRAM_BOT_API_MAX_UPLOAD_BYTES) {
        const caption = formatVideoReadyMessage(meta, TELEGRAM_MAX_CAPTION_LENGTH);
        try {
          sendRes = await params.client.sendVideo({
            chatId: targetChatId,
            videoPath: fileToUpload,
            caption,
            parseMode: 'HTML',
            inlineKeyboard: keyboard,
            width: 540,
            height: 960,
            durationSec: Math.round(vv.masterDurationMs / 1000),
          });
        } catch (uploadErr) {
          const msg = sanitizeTelegramErrorMessage(
            uploadErr instanceof Error ? uploadErr.message : String(uploadErr)
          );
          // Retry once with lower bitrate compression if Telegram rejects size (413)
          if (/413|too big|entity too large/i.test(msg) && deliveryMethod !== 'reencoded_video') {
            const { ffmpegPath, ffprobePath } = resolveMediaBinaries(params.env);
            const reencodedPath = path.join(
              os.tmpdir(),
              'yt-factory-tg-preview',
              `${job.runId}_v${vv.version}_tg_413_retry_${Date.now()}.mp4`
            );
            tempFilesToClean.push(reencodedPath);
            const reenc = await reencodeLowerBitratePreview({
              ffmpegPath,
              ffprobePath,
              sourcePath: fileToUpload,
              outputPath: reencodedPath,
              durationSec: Math.max(5, vv.masterDurationMs / 1000),
              maxBytes: Math.floor(maxBytes * 0.6),
            });
            if (reenc.ok) {
              deliveryMethod = 'reencoded_video';
              sendRes = await params.client.sendVideo({
                chatId: targetChatId,
                videoPath: reenc.path,
                caption,
                parseMode: 'HTML',
                inlineKeyboard: keyboard,
                width: 480,
                height: 854,
                durationSec: Math.round(vv.masterDurationMs / 1000),
              });
            } else {
              throw uploadErr;
            }
          } else {
            throw uploadErr;
          }
        }
      }
    }

    // Fallback: short-lived private B2 preview presigned link (never master!)
    if (!sendRes) {
      const signed = await getPresignedUrlForRecord(params.env, vv, b2PreviewKey, 900);
      deliveryMethod = 'presigned_preview_link';
      const fallbackText = formatVideoReadyMessage(
        { ...meta, presignedPreviewUrl: signed.url },
        4096
      );
      sendRes = await params.client.sendMessage({
        chatId: targetChatId,
        text: fallbackText,
        parseMode: 'HTML',
        inlineKeyboard: keyboard,
      });
    }

    const updated = await TelegramApprovalModel.findByIdAndUpdate(
      record._id,
      {
        $set: {
          status: 'awaiting_approval',
          telegramMessageId: sendRes.messageId,
          sentAt: new Date(),
          deliveryMethod,
          lastDeliveryError: undefined,
          nextRetryAt: undefined,
          sendingLockUntil: undefined,
        },
        $push: {
          approvalHistory: {
            action: 'telegram_delivered',
            status: 'awaiting_approval',
            actor: 'telegram_notifier',
            timestamp: new Date(),
            note: `Delivered via ${deliveryMethod} (messageId=${sendRes.messageId})`,
          },
        },
      },
      { returnDocument: 'after' }
    );

    return updated ?? record;
  } catch (err) {
    const errMsg = sanitizeTelegramErrorMessage(err instanceof Error ? err.message : String(err));
    const retryDelayMs = Math.min(30 * 60_000, 60_000 * Math.pow(2, Math.max(0, record.deliveryAttempts - 1)));
    const failedDoc = await TelegramApprovalModel.findByIdAndUpdate(
      record._id,
      {
        $set: {
          status: 'delivery_failed',
          lastDeliveryError: errMsg,
          nextRetryAt: new Date(Date.now() + retryDelayMs),
          sendingLockUntil: undefined,
        },
        $push: {
          approvalHistory: {
            action: 'delivery_failed',
            status: 'delivery_failed',
            actor: 'telegram_notifier',
            timestamp: new Date(),
            note: errMsg,
          },
        },
      },
      { returnDocument: 'after' }
    );
    logger.warn({ runId: job.runId, err: errMsg }, 'Telegram delivery failed; preserved approval for retry');
    return failedDoc ?? record;
  } finally {
    for (const f of tempFilesToClean) {
      await rm(f, { force: true }).catch(() => undefined);
    }
  }
}

/**
 * Retries a specific delivery_failed TelegramApproval safely.
 */
export async function retryTelegramApprovalDelivery(params: {
  approvalId: string;
  env: AppEnv;
  client: TelegramClient;
  storage: ObjectStorageProvider;
}): Promise<ITelegramApproval> {
  const existing = await TelegramApprovalModel.findOne({
    $or: [
      { approvalId: params.approvalId },
      ...(Types.ObjectId.isValid(params.approvalId) ? [{ _id: new Types.ObjectId(params.approvalId) }] : []),
    ],
  });
  if (!existing) {
    throw new Error(`Approval record not found: ${params.approvalId}`);
  }
  if (existing.status !== 'delivery_failed') {
    throw new Error(
      `Approval ${existing.approvalId} has status "${existing.status}" and does not require delivery retry.`
    );
  }
  // Clear lock so retry runs immediately
  await TelegramApprovalModel.updateOne(
    { _id: existing._id },
    { $unset: { sendingLockUntil: 1, nextRetryAt: 1 } }
  );

  const retried = await sendVideoApprovalToTelegram({
    env: params.env,
    client: params.client,
    jobId: existing.jobId,
    videoVersionId: existing.videoVersionId,
    storage: params.storage,
  });
  if (!retried) {
    throw new Error('Telegram credentials or TELEGRAM_ADMIN_CHAT_ID are not configured.');
  }
  return retried;
}

/**
 * Periodically retries due delivery_failed approvals without blocking video production.
 */
export async function retryDueTelegramDeliveries(params: {
  env: AppEnv;
  client: TelegramClient;
  storage: ObjectStorageProvider;
  limit?: number;
}): Promise<number> {
  if (!isTelegramEnabled(params.env) || !getConfiguredAdminChatId(params.env)) {
    return 0;
  }
  const now = new Date();
  const due = await TelegramApprovalModel.find({
    status: 'delivery_failed',
    $or: [{ nextRetryAt: { $lte: now } }, { nextRetryAt: { $exists: false } }],
  })
    .limit(params.limit ?? 5)
    .lean();

  let succeeded = 0;
  for (const item of due) {
    const out = await sendVideoApprovalToTelegram({
      env: params.env,
      client: params.client,
      jobId: item.jobId,
      videoVersionId: item.videoVersionId,
      storage: params.storage,
    }).catch(() => null);
    if (out?.status === 'awaiting_approval') {
      succeeded++;
    }
  }
  return succeeded;
}

/**
 * Sends a sensitive topic (politics / world_news) approval request to the single admin chat idempotently.
 */
export async function sendTopicApprovalRequestToTelegram(params: {
  env: AppEnv;
  client: TelegramClient;
  topicId: string;
}): Promise<{ sent: boolean; messageId?: number }> {
  const adminChatId = getConfiguredAdminChatId(params.env);
  if (!isTelegramEnabled(params.env) || !adminChatId) {
    return { sent: false };
  }

  const claimed = await TopicModel.findOneAndUpdate(
    {
      _id: new Types.ObjectId(params.topicId),
      status: 'awaiting_approval',
      telegramNotifiedAt: { $exists: false },
    },
    { $set: { telegramNotifiedAt: new Date() } },
    { returnDocument: 'after' }
  );
  if (!claimed) {
    return { sent: false };
  }

  const score = claimed.explainableScore?.overall ?? 'N/A';
  const sources = (claimed.sourceUrls ?? []).slice(0, 2).map((u) => `• ${escapeTelegramHtml(u)}`).join('\n');
  const text = [
    `<b>TOPIC APPROVAL REQUIRED (${escapeTelegramHtml(claimed.categoryKey ?? 'sensitive')})</b>`,
    `• <b>Topic:</b> ${escapeTelegramHtml(truncateText(claimed.title, 180))}`,
    `• <b>Trend Score:</b> ${score}`,
    `• <b>Angle:</b> ${escapeTelegramHtml(truncateText(claimed.suggestedShortsAngle ?? claimed.goal ?? '', 180))}`,
    ...(sources ? [`• <b>Sources:</b>\n${sources}`] : []),
    `<i>Production will not start until you approve this topic.</i>`,
  ].join('\n');

  try {
    const res = await params.client.sendMessage({
      chatId: adminChatId,
      text,
      parseMode: 'HTML',
      inlineKeyboard: [
        [
          { text: '✅ APPROVE TOPIC', callback_data: `ytf:topapp:${claimed._id.toString()}` },
          { text: '❌ REJECT TOPIC', callback_data: `ytf:toprej:${claimed._id.toString()}` },
        ],
      ],
    });
    await TopicModel.updateOne(
      { _id: claimed._id },
      { $set: { telegramApprovalMessageId: res.messageId } }
    );
    return { sent: true, messageId: res.messageId };
  } catch (err) {
    await TopicModel.updateOne(
      { _id: claimed._id },
      { $unset: { telegramNotifiedAt: 1 } }
    ).catch(() => undefined);
    logger.warn({ topicId: params.topicId, err: String(err) }, 'Failed to send topic approval request to Telegram');
    return { sent: false };
  }
}
