import { Types } from 'mongoose';
import { AppEnv } from '../config/env.js';
import { withMongoTransaction } from '../db/connection.js';
import {
  ITelegramApproval,
  JobModel,
  OutboxEventModel,
  SceneAssetModel,
  SceneModel,
  ScriptModel,
  StageName,
  TelegramApprovalModel,
  TopicModel,
  VideoVersionModel,
  WorkflowEventModel,
  WorkflowStageRunModel,
} from '../db/models/index.js';
import { approveTopic, rejectTopic } from '../research/trendRadar.js';
import { recordOperatorFeedback } from '../research/videoMemory.js';
import {
  TELEGRAM_MAX_CAPTION_LENGTH,
  TELEGRAM_MAX_MESSAGE_LENGTH,
  TelegramCallbackQuery,
  TelegramClient,
  TelegramMessage,
} from './telegramClient.js';
import { escapeTelegramHtml } from './telegramNotifier.js';
import { authorizePrivateAdminCallback } from './telegramSetup.js';

export type RegenerationStartStage = 'script' | 'voice_scene' | 'visual_scene' | 'render';

/**
 * Determines the earliest pipeline stage affected by operator revision instructions
 * so unrelated upstream stages and valid research/assets are reused.
 */
export function classifyAffectedRegenerationStage(instructions: string): RegenerationStartStage {
  const lower = instructions.toLowerCase();
  const mentionsScriptOrContent =
    /\b(script|hook|story|fact|claim|topic|angle|rewrite|narration text|wording|lines|opening)\b/i.test(lower);
  if (mentionsScriptOrContent) {
    return 'script';
  }

  const mentionsVoice = /\b(voice|tts|kokoro|accent|tone|pace|speed|pronunciation|audio narration)\b/i.test(lower);
  const mentionsVisuals = /\b(visual|b-roll|footage|clip|stock|image|animation|motion|scene|zoom|background)\b/i.test(
    lower
  );
  const mentionsRenderOnly =
    /\b(subtitle|caption|bgm|music|loudness|volume|title|thumbnail|render|crop)\b/i.test(lower);

  if (mentionsRenderOnly && !mentionsVoice && !mentionsVisuals) {
    return 'render';
  }
  if (mentionsVoice && !mentionsVisuals) {
    return 'voice_scene';
  }
  if (mentionsVisuals && !mentionsVoice) {
    return 'visual_scene';
  }
  return 'script';
}

/**
 * Rewinds a job into a new rewindEpoch & VideoVersion (v+1) with operator revision instructions.
 * Never overwrites an already approved VideoVersion and reuses unaffected stages/research/assets.
 */
export async function triggerVideoRegeneration(params: {
  jobId: Types.ObjectId | string;
  revisionInstructions: string;
  actor: string;
}): Promise<{
  jobRunId: string;
  newRewindEpoch: number;
  nextVersion: number;
  startStage: RegenerationStartStage;
}> {
  const objJobId = new Types.ObjectId(params.jobId);

  const existingApproved = await VideoVersionModel.findOne({
    jobId: objJobId,
    approvalStatus: 'approved_ready_for_manual_publish',
  }).lean();
  if (existingApproved) {
    throw new Error(
      `Refusing to regenerate over approved VideoVersion v${existingApproved.version}. Enqueue a new job instead.`
    );
  }

  const candidateStart = classifyAffectedRegenerationStage(params.revisionInstructions);

  const res = await withMongoTransaction(async (session) => {
    const job = await JobModel.findById(objJobId).session(session);
    if (!job) throw new Error(`Job not found: ${objJobId.toString()}`);

    const prevRewindEpoch = job.rewindEpoch ?? 0;
    const newRewindEpoch = prevRewindEpoch + 1;
    const nextVersion = newRewindEpoch + 1;
    const runIdStr = job.runId;

    // Verify reusable upstream artifacts exist before skipping upstream stages
    const [prevScript, prevScenes, prevBindings] = await Promise.all([
      ScriptModel.findOne({ jobId: job._id, rewindEpoch: prevRewindEpoch }).sort({ version: -1 }).session(session),
      SceneModel.find({ jobId: job._id, rewindEpoch: prevRewindEpoch }).sort({ sceneIndex: 1 }).session(session),
      SceneAssetModel.find({ jobId: job._id, rewindEpoch: prevRewindEpoch }).session(session),
    ]);

    let effectiveStart: RegenerationStartStage = candidateStart;
    if (effectiveStart !== 'script' && (!prevScript || prevScenes.length === 0)) {
      effectiveStart = 'script';
    }
    if (effectiveStart === 'render') {
      const hasAllBindings = prevScenes.every(
        (s) =>
          prevBindings.some((b) => b.sceneIndex === s.sceneIndex && b.role === 'voiceover') &&
          prevBindings.some((b) => b.sceneIndex === s.sceneIndex && b.role === 'primary_visual')
      );
      if (!hasAllBindings) effectiveStart = 'script';
    }

    await VideoVersionModel.updateMany(
      { jobId: job._id, approvalStatus: { $in: ['pending_review', 'awaiting_approval'] } },
      { $set: { approvalStatus: 'revision_requested' } },
      { session }
    );

    const clonedScriptDoc =
      prevScript && effectiveStart !== 'script'
        ? {
            ...prevScript.scriptDocument,
            ...(effectiveStart === 'render' && /title:/i.test(params.revisionInstructions)
              ? {
                  workingTitle: params.revisionInstructions
                    .replace(/.*title:\s*/i, '')
                    .trim()
                    .slice(0, 120),
                }
              : {}),
          }
        : undefined;

    if (effectiveStart !== 'script' && prevScript) {
      await ScriptModel.create(
        [
          {
            jobId: job._id,
            rewindEpoch: newRewindEpoch,
            version: 1,
            scriptDocument: clonedScriptDoc ?? prevScript.scriptDocument,
            hookReport: prevScript.hookReport,
            voiceProfileKey: prevScript.voiceProfileKey,
            factCheckReport: prevScript.factCheckReport,
            factCheckedAt: prevScript.factCheckedAt,
          },
        ],
        { session }
      );

      await SceneModel.insertMany(
        prevScenes.map((s) => ({
          jobId: job._id,
          rewindEpoch: newRewindEpoch,
          sceneId: s.sceneId,
          sceneIndex: s.sceneIndex,
          narrationText: s.narrationText,
          subtitleText: s.subtitleText,
          visualDescription: s.visualDescription,
          visualStrategy: s.visualStrategy,
          onScreenText: s.onScreenText,
          stockSearchQuery: s.stockSearchQuery,
          aiImagePrompt: s.aiImagePrompt,
          isRealisticDepiction: s.isRealisticDepiction,
          animationType: s.animationType,
          transitionType: s.transitionType,
          estimatedDurationMs: s.estimatedDurationMs,
          actualAudioDurationMs: s.actualAudioDurationMs,
          assetRequirements: s.assetRequirements,
        })),
        { session }
      );

      // Copy unaffected SceneAsset bindings
      const bindingsToClone =
        effectiveStart === 'render'
          ? prevBindings
          : effectiveStart === 'voice_scene'
            ? prevBindings.filter((b) => b.role !== 'voiceover')
            : prevBindings.filter((b) => b.role !== 'primary_visual');

      if (bindingsToClone.length > 0) {
        await SceneAssetModel.insertMany(
          bindingsToClone.map((b) => ({
            jobId: job._id,
            rewindEpoch: newRewindEpoch,
            sceneIndex: b.sceneIndex,
            assetId: b.assetId,
            assetKey: b.assetKey,
            role: b.role,
            sortOrder: b.sortOrder,
            clipStartMs: b.clipStartMs,
            clipDurationMs: b.clipDurationMs,
          })),
          { session }
        );
      }
    }

    await JobModel.updateOne(
      { _id: job._id },
      {
        $set: {
          rewindEpoch: newRewindEpoch,
          status: 'queued',
          currentStage: effectiveStart === 'voice_scene' || effectiveStart === 'visual_scene' ? 'assets_parallel' : effectiveStart,
          lastError: undefined,
          'researchBrief.revisionInstructions': params.revisionInstructions,
          'researchBrief.reusedResearch': true,
        },
      },
      { session }
    );

    const dispatchUnits: Array<{ stageName: StageName; workUnitKey: string; sceneIndex?: number }> = [];
    if (effectiveStart === 'script' || effectiveStart === 'render') {
      dispatchUnits.push({ stageName: effectiveStart, workUnitKey: 'main' });
    } else {
      for (const s of prevScenes) {
        dispatchUnits.push({
          stageName: effectiveStart,
          workUnitKey: s.sceneId,
          sceneIndex: s.sceneIndex,
        });
      }
      // Create completed stub StageRuns for the reused sibling scene stage so the join barrier passes cleanly
      const reusedSibling: StageName = effectiveStart === 'voice_scene' ? 'visual_scene' : 'voice_scene';
      await WorkflowStageRunModel.insertMany(
        prevScenes.map((s) => ({
          jobId: job._id,
          rewindEpoch: newRewindEpoch,
          stageName: reusedSibling,
          workUnitKey: s.sceneId,
          sceneIndex: s.sceneIndex,
          status: 'completed',
          attempt: 1,
          maxAttempts: 3,
          completedAt: new Date(),
          idempotencyKey: `${runIdStr}:${newRewindEpoch}:${reusedSibling}:${s.sceneId}`,
          outputRef: { reusedFromEpoch: prevRewindEpoch },
        })),
        { session }
      );
    }

    let firstStageRunId: Types.ObjectId | undefined;
    for (const unit of dispatchUnits) {
      const [stageRun] = await WorkflowStageRunModel.create(
        [
          {
            jobId: job._id,
            rewindEpoch: newRewindEpoch,
            stageName: unit.stageName,
            workUnitKey: unit.workUnitKey,
            sceneIndex: unit.sceneIndex,
            status: 'queued',
            attempt: 0,
            maxAttempts: 3,
            idempotencyKey: `${runIdStr}:${newRewindEpoch}:${unit.stageName}:${unit.workUnitKey}`,
          },
        ],
        { session }
      );
      if (!firstStageRunId) firstStageRunId = stageRun!._id;

      const eventId = `evt_${job._id.toString()}_regen_${newRewindEpoch}_${unit.stageName}_${unit.workUnitKey}`;
      await OutboxEventModel.create(
        [
          {
            eventId,
            jobId: job._id,
            stageRunId: stageRun!._id,
            eventType: 'stage.dispatch',
            status: 'pending',
            payload: {
              eventId,
              jobId: job._id.toString(),
              runId: runIdStr,
              stageRunId: stageRun!._id.toString(),
              stageName: unit.stageName,
              workUnitKey: unit.workUnitKey,
              rewindEpoch: newRewindEpoch,
            },
          },
        ],
        { session }
      );
    }

    await WorkflowEventModel.create(
      [
        {
          jobId: job._id,
          stageRunId: firstStageRunId,
          stageName: 'telegram_approval',
          workUnitKey: 'main',
          eventType: 'video.regeneration_requested',
          actor: params.actor,
          payload: {
            newRewindEpoch,
            nextVersion,
            startStage: effectiveStart,
            revisionInstructions: params.revisionInstructions,
          },
        },
      ],
      { session }
    );

    return { jobRunId: runIdStr, newRewindEpoch, nextVersion, startStage: effectiveStart };
  });

  await recordOperatorFeedback(
    res.jobRunId,
    `[REGENERATE v${res.nextVersion} from ${res.startStage}] ${params.revisionInstructions}`
  ).catch(() => undefined);

  return res;
}

async function findApprovalByIdentifier(id: string): Promise<ITelegramApproval | null> {
  const byApprovalId = await TelegramApprovalModel.findOne({ approvalId: id });
  if (byApprovalId) return byApprovalId;
  if (Types.ObjectId.isValid(id)) {
    return TelegramApprovalModel.findById(new Types.ObjectId(id));
  }
  return null;
}

async function editOriginalApprovalMessage(params: {
  client: TelegramClient;
  cb: TelegramCallbackQuery;
  statusBannerHtml: string;
}): Promise<void> {
  const msg = params.cb.message;
  if (!msg) return;
  const chatId = String(msg.chat.id);

  if (msg.caption !== undefined) {
    const base = escapeTelegramHtml(msg.caption).slice(0, TELEGRAM_MAX_CAPTION_LENGTH - 180);
    const updatedCaption = `${base}\n\n${params.statusBannerHtml}`.slice(0, TELEGRAM_MAX_CAPTION_LENGTH);
    await params.client
      .editMessageCaption({
        chatId,
        messageId: msg.message_id,
        caption: updatedCaption,
        parseMode: 'HTML',
        inlineKeyboard: [],
      })
      .catch(async () => {
        await params.client.editMessageReplyMarkup(chatId, msg.message_id, []).catch(() => undefined);
      });
    return;
  }

  if (msg.text !== undefined) {
    const base = escapeTelegramHtml(msg.text).slice(0, TELEGRAM_MAX_MESSAGE_LENGTH - 220);
    const updatedText = `${base}\n\n${params.statusBannerHtml}`.slice(0, TELEGRAM_MAX_MESSAGE_LENGTH);
    await params.client
      .editMessageText({
        chatId,
        messageId: msg.message_id,
        text: updatedText,
        parseMode: 'HTML',
        inlineKeyboard: [],
      })
      .catch(async () => {
        await params.client.editMessageReplyMarkup(chatId, msg.message_id, []).catch(() => undefined);
      });
    return;
  }

  await params.client.editMessageReplyMarkup(chatId, msg.message_id, []).catch(() => undefined);
}

/**
 * Processes Telegram inline button callbacks (`ytf:app:<id>`, `ytf:rej:<id>`, `ytf:reg:<id>`,
 * `ytf:topapp:<topicId>`, `ytf:toprej:<topicId>`) with strict single-admin private chat verification,
 * message/version binding, and atomic state transitions.
 */
export async function handleApprovalCallbackQuery(params: {
  env: AppEnv;
  client: TelegramClient;
  cb: TelegramCallbackQuery;
}): Promise<{ handled: boolean; action: string }> {
  const { env, client, cb } = params;

  const auth = authorizePrivateAdminCallback(cb, env);
  if (!auth.authorized) {
    await client
      .answerCallbackQuery(cb.id, 'Unauthorized: private admin chat required.', true)
      .catch(() => undefined);
    return { handled: true, action: `unauthorized_callback:${auth.reason}` };
  }

  const chatId = auth.chatId!;
  const userId = auth.userId!;
  const parts = (cb.data ?? '').split(':');
  if (parts[0] !== 'ytf' || parts.length !== 3) {
    await client.answerCallbackQuery(cb.id, 'Unknown action.');
    return { handled: false, action: 'unknown_callback' };
  }

  const [, verb, targetId] = parts;
  if (!targetId) {
    await client.answerCallbackQuery(cb.id, 'Missing target ID.');
    return { handled: false, action: 'invalid_id' };
  }

  // Handle sensitive topic approvals (Politics / World News)
  if (verb === 'topapp' || verb === 'toprej') {
    if (!Types.ObjectId.isValid(targetId)) {
      await client.answerCallbackQuery(cb.id, 'Invalid topic ID.');
      return { handled: true, action: 'invalid_topic_id' };
    }
    const topic = await TopicModel.findById(targetId);
    if (!topic) {
      await client.answerCallbackQuery(cb.id, 'Topic not found.');
      return { handled: true, action: 'missing_topic' };
    }
    if (topic.approvalState !== 'awaiting_approval' && topic.status !== 'awaiting_approval') {
      await client.answerCallbackQuery(cb.id, `Topic already ${topic.approvalState ?? topic.status}.`);
      return { handled: true, action: 'topic_already_decided' };
    }

    if (verb === 'topapp') {
      await approveTopic(targetId, `telegram:${userId}`);
      await client.answerCallbackQuery(cb.id, 'Topic approved and queued!');
      await editOriginalApprovalMessage({
        client,
        cb,
        statusBannerHtml: `<b>STATUS: TOPIC APPROVED</b> by admin (queued for production)`,
      });
      await client.sendMessage({
        chatId,
        text: `✅ Approved topic: <b>${escapeTelegramHtml(topic.title)}</b>\nIt is now queued for Shorts production.`,
        parseMode: 'HTML',
      });
      return { handled: true, action: 'topic_approved' };
    } else {
      await rejectTopic(targetId, `Rejected by Telegram admin ${userId}`);
      await client.answerCallbackQuery(cb.id, 'Topic rejected.');
      await editOriginalApprovalMessage({
        client,
        cb,
        statusBannerHtml: `<b>STATUS: TOPIC REJECTED</b> by admin`,
      });
      await client.sendMessage({
        chatId,
        text: `❌ Rejected topic: <b>${escapeTelegramHtml(topic.title)}</b>.`,
        parseMode: 'HTML',
      });
      return { handled: true, action: 'topic_rejected' };
    }
  }

  // Video approval callbacks
  const existing = await findApprovalByIdentifier(targetId);
  if (!existing) {
    await client.answerCallbackQuery(cb.id, 'Unknown or expired approval record.');
    return { handled: true, action: 'missing_approval' };
  }

  if (existing.callbackIdempotencyKeys.includes(cb.id)) {
    await client.answerCallbackQuery(cb.id, `Already processed (${existing.status}).`);
    return { handled: true, action: 'duplicate_callback_ignored' };
  }

  // Verify the callback came from the exact Telegram message & chat bound to this approval
  if (
    existing.telegramChatId !== chatId ||
    (existing.telegramMessageId !== undefined && cb.message?.message_id !== existing.telegramMessageId)
  ) {
    await client.answerCallbackQuery(cb.id, 'Stale or mismatched approval message.');
    return { handled: true, action: 'stale_approval_callback' };
  }

  // Verify the associated VideoVersion still exists and matches
  const vv = await VideoVersionModel.findById(existing.videoVersionId).lean();
  if (!vv) {
    await client.answerCallbackQuery(cb.id, 'Associated VideoVersion no longer exists.');
    return { handled: true, action: 'stale_approval_callback' };
  }

  if (existing.status !== 'awaiting_approval') {
    await client.answerCallbackQuery(
      cb.id,
      `Decision already locked: ${existing.status}. Auto-publish disabled.`
    );
    return { handled: true, action: 'already_decided' };
  }

  const now = new Date();

  if (verb === 'app') {
    const updated = await TelegramApprovalModel.findOneAndUpdate(
      {
        _id: existing._id,
        status: 'awaiting_approval',
        callbackIdempotencyKeys: { $ne: cb.id },
      },
      {
        $set: {
          status: 'approved_ready_for_manual_publish',
          decidedByTelegramId: userId,
          actedAt: now,
          autoPublishBlocked: true,
        },
        $addToSet: { callbackIdempotencyKeys: cb.id },
        $push: {
          approvalHistory: {
            action: 'approved',
            status: 'approved_ready_for_manual_publish',
            actor: `telegram:${userId}`,
            timestamp: now,
            callbackQueryId: cb.id,
            note: 'Approved for manual YouTube publishing; auto-publish remains disabled.',
          },
        },
      },
      { returnDocument: 'after' }
    );
    if (!updated) {
      await client.answerCallbackQuery(cb.id, 'Decision already recorded.');
      return { handled: true, action: 'duplicate_callback_ignored' };
    }

    await VideoVersionModel.updateOne(
      { _id: updated.videoVersionId },
      {
        $set: {
          approvalStatus: 'approved_ready_for_manual_publish',
          approvedBy: `telegram:${userId}`,
          approvedAt: now,
        },
      }
    );
    await WorkflowEventModel.create({
      jobId: updated.jobId,
      stageName: 'telegram_approval',
      eventType: 'video.approved_ready_for_manual_publish',
      actor: `telegram:${userId}`,
      payload: {
        approvalId: updated.approvalId,
        videoVersionId: updated.videoVersionId.toString(),
        autoPublishEnabled: false,
      },
    });

    await client.answerCallbackQuery(cb.id, 'Approved! Ready for manual YouTube upload.');
    await editOriginalApprovalMessage({
      client,
      cb,
      statusBannerHtml: `<b>STATUS: APPROVED_READY_FOR_MANUAL_PUBLISH</b>\nAuto-publish to YouTube: DISABLED.`,
    });
    await client.sendMessage({
      chatId,
      text:
        `✅ Approved <code>${escapeTelegramHtml(updated.runId)}</code> (v${updated.versionNumber}).\n` +
        `Status: <b>approved_ready_for_manual_publish</b>\n` +
        `B2 Master: <code>${escapeTelegramHtml(updated.b2MasterKey)}</code>\n` +
        `The Short is ready for manual YouTube publishing. Automatic publishing remains disabled.`,
      parseMode: 'HTML',
    });
    return { handled: true, action: 'approved_ready_for_manual_publish' };
  }

  if (verb === 'rej') {
    const updated = await TelegramApprovalModel.findOneAndUpdate(
      {
        _id: existing._id,
        status: 'awaiting_approval',
        callbackIdempotencyKeys: { $ne: cb.id },
      },
      {
        $set: {
          status: 'rejected',
          decidedByTelegramId: userId,
          actedAt: now,
          awaitingRejectionReasonFromChatId: chatId,
        },
        $addToSet: { callbackIdempotencyKeys: cb.id },
        $push: {
          approvalHistory: {
            action: 'rejected',
            status: 'rejected',
            actor: `telegram:${userId}`,
            timestamp: now,
            callbackQueryId: cb.id,
          },
        },
      },
      { returnDocument: 'after' }
    );
    if (!updated) {
      await client.answerCallbackQuery(cb.id, 'Decision already recorded.');
      return { handled: true, action: 'duplicate_callback_ignored' };
    }

    await VideoVersionModel.updateOne(
      { _id: updated.videoVersionId },
      { $set: { approvalStatus: 'rejected' } }
    );
    await WorkflowEventModel.create({
      jobId: updated.jobId,
      stageName: 'telegram_approval',
      eventType: 'video.rejected',
      actor: `telegram:${userId}`,
      payload: {
        approvalId: updated.approvalId,
        videoVersionId: updated.videoVersionId.toString(),
      },
    });
    await recordOperatorFeedback(updated.runId, '[TELEGRAM_REJECT] Rejected by admin').catch(() => undefined);

    await client.answerCallbackQuery(cb.id, 'Video rejected.');
    await editOriginalApprovalMessage({
      client,
      cb,
      statusBannerHtml: `<b>STATUS: REJECTED</b>\nNo automatic regeneration triggered.`,
    });
    await client.sendMessage({
      chatId,
      text:
        `❌ Rejected <code>${escapeTelegramHtml(updated.runId)}</code> (v${updated.versionNumber}).\n` +
        `Reply with an optional rejection reason, or send <code>/skip</code> to leave it blank.`,
      parseMode: 'HTML',
    });
    return { handled: true, action: 'rejected' };
  }

  if (verb === 'reg') {
    const approvedSibling = await VideoVersionModel.findOne({
      jobId: existing.jobId,
      approvalStatus: 'approved_ready_for_manual_publish',
    }).lean();
    if (approvedSibling) {
      await client.answerCallbackQuery(
        cb.id,
        `Cannot regenerate over approved v${approvedSibling.version}.`,
        true
      );
      return { handled: true, action: 'approved_version_protected' };
    }

    const updated = await TelegramApprovalModel.findOneAndUpdate(
      {
        _id: existing._id,
        status: 'awaiting_approval',
        callbackIdempotencyKeys: { $ne: cb.id },
      },
      {
        $set: {
          status: 'revision_requested',
          decidedByTelegramId: userId,
          actedAt: now,
          awaitingRevisionInputFromChatId: chatId,
        },
        $addToSet: { callbackIdempotencyKeys: cb.id },
        $push: {
          approvalHistory: {
            action: 'revision_requested',
            status: 'revision_requested',
            actor: `telegram:${userId}`,
            timestamp: now,
            callbackQueryId: cb.id,
          },
        },
      },
      { returnDocument: 'after' }
    );
    if (!updated) {
      await client.answerCallbackQuery(cb.id, 'Decision already recorded.');
      return { handled: true, action: 'duplicate_callback_ignored' };
    }

    await VideoVersionModel.updateOne(
      { _id: updated.videoVersionId },
      { $set: { approvalStatus: 'revision_requested' } }
    );
    await WorkflowEventModel.create({
      jobId: updated.jobId,
      stageName: 'telegram_approval',
      eventType: 'video.revision_requested',
      actor: `telegram:${userId}`,
      payload: {
        approvalId: updated.approvalId,
        videoVersionId: updated.videoVersionId.toString(),
      },
    });

    await client.answerCallbackQuery(cb.id, 'Please reply with what should be changed.');
    await editOriginalApprovalMessage({
      client,
      cb,
      statusBannerHtml: `<b>STATUS: REVISION REQUESTED</b>\nWaiting for revision instructions.`,
    });
    await client.sendMessage({
      chatId,
      text:
        `🔄 Revision requested for <code>${escapeTelegramHtml(updated.runId)}</code> (v${updated.versionNumber}).\n` +
        `Reply with what should be changed (or send <code>/revise ${escapeTelegramHtml(updated.runId)} &lt;instructions&gt;</code>).`,
      parseMode: 'HTML',
    });
    return { handled: true, action: 'awaiting_revision_instructions' };
  }

  await client.answerCallbackQuery(cb.id, 'Unknown callback action.');
  return { handled: false, action: 'unknown_callback' };
}

/**
 * Handles follow-up text replies from the authorized admin for pending REGENERATE instructions
 * or optional REJECT reasons.
 */
export async function handlePendingApprovalTextReply(params: {
  msg: TelegramMessage;
  chatId: string;
  userId: string;
  text: string;
  client: TelegramClient;
}): Promise<{ handled: boolean; action: string }> {
  const { msg, chatId, userId, text, client } = params;

  // 1. Check pending REGENERATE revision instructions first
  const pendingRev = await TelegramApprovalModel.findOne({
    awaitingRevisionInputFromChatId: chatId,
    telegramChatId: chatId,
    status: 'revision_requested',
  }).sort({ updatedAt: -1 });

  if (pendingRev) {
    // Validate reply belongs to this request if user used Telegram's reply-to feature on a video message
    if (
      msg.reply_to_message &&
      pendingRev.telegramMessageId &&
      msg.reply_to_message.caption &&
      !msg.reply_to_message.caption.includes(pendingRev.runId) &&
      msg.reply_to_message.message_id !== pendingRev.telegramMessageId
    ) {
      await client.sendMessage({
        chatId,
        text: `Please reply directly to the pending regeneration prompt for <code>${escapeTelegramHtml(pendingRev.runId)}</code>, or use <code>/revise ${escapeTelegramHtml(pendingRev.runId)} &lt;instructions&gt;</code>.`,
        parseMode: 'HTML',
      });
      return { handled: true, action: 'revision_reply_mismatch' };
    }

    const claimed = await TelegramApprovalModel.findOneAndUpdate(
      {
        _id: pendingRev._id,
        awaitingRevisionInputFromChatId: chatId,
        status: 'revision_requested',
      },
      {
        $set: {
          revisionInstructions: text,
          awaitingRevisionInputFromChatId: undefined,
        },
        $push: {
          approvalHistory: {
            action: 'revision_instructions_received',
            status: 'revision_requested',
            actor: `telegram:${userId}`,
            timestamp: new Date(),
            note: text,
          },
        },
      },
      { returnDocument: 'after' }
    );

    if (!claimed) {
      return { handled: false, action: 'revision_already_claimed' };
    }

    const regen = await triggerVideoRegeneration({
      jobId: claimed.jobId,
      revisionInstructions: text,
      actor: `telegram:${userId}`,
    });

    await client.sendMessage({
      chatId,
      text:
        `🔄 Triggered regeneration for <code>${escapeTelegramHtml(regen.jobRunId)}</code> -> <b>VideoVersion v${regen.nextVersion}</b>\n` +
        `• Starting stage: <code>${escapeTelegramHtml(regen.startStage)}</code> (reusing valid research &amp; unaffected assets)\n` +
        `• Instructions: ${escapeTelegramHtml(text)}`,
      parseMode: 'HTML',
    });
    return { handled: true, action: 'regeneration_triggered' };
  }

  // 2. Check pending optional REJECT reason
  const pendingRej = await TelegramApprovalModel.findOne({
    awaitingRejectionReasonFromChatId: chatId,
    telegramChatId: chatId,
    status: 'rejected',
  }).sort({ updatedAt: -1 });

  if (pendingRej) {
    if (text === '/skip') {
      await TelegramApprovalModel.updateOne(
        { _id: pendingRej._id },
        { $set: { awaitingRejectionReasonFromChatId: undefined } }
      );
      await client.sendMessage({
        chatId,
        text: `👍 Rejection finalized for <code>${escapeTelegramHtml(pendingRej.runId)}</code> (no reason added).`,
        parseMode: 'HTML',
      });
      return { handled: true, action: 'rejection_reason_skipped' };
    }

    await TelegramApprovalModel.updateOne(
      { _id: pendingRej._id },
      {
        $set: {
          rejectionReason: text,
          awaitingRejectionReasonFromChatId: undefined,
        },
        $push: {
          approvalHistory: {
            action: 'rejection_reason_recorded',
            status: 'rejected',
            actor: `telegram:${userId}`,
            timestamp: new Date(),
            note: text,
          },
        },
      }
    );

    await recordOperatorFeedback(pendingRej.runId, `[TELEGRAM_REJECT_REASON] ${text}`).catch(() => undefined);

    await client.sendMessage({
      chatId,
      text: `📝 Saved rejection reason for <code>${escapeTelegramHtml(pendingRej.runId)}</code> (v${pendingRej.versionNumber}): ${escapeTelegramHtml(text)}`,
      parseMode: 'HTML',
    });
    return { handled: true, action: 'rejection_reason_saved' };
  }

  return { handled: false, action: 'no_pending_reply' };
}
