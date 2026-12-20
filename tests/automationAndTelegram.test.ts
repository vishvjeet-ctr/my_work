import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { Queue } from 'bullmq';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  DAILY_SHORT_SCHEDULER_ID,
  DEFAULT_SCHEDULER_QUEUE_NAME,
  executeScheduledDailyShort,
  getLocalDateKey,
  registerDurableSchedulers,
  TREND_SCAN_SCHEDULER_ID,
} from '../src/automation/scheduler.js';
import { loadEnv } from '../src/config/env.js';
import { connectMongo, disconnectMongo } from '../src/db/connection.js';
import {
  FactoryControlModel,
  JobModel,
  OutboxEventModel,
  SceneAssetModel,
  SceneModel,
  ScriptModel,
  TelegramApprovalModel,
  TelegramProcessedUpdateModel,
  TopicModel,
  VideoLearningModel,
  VideoVersionModel,
  WorkflowStageRunModel,
} from '../src/db/models/index.js';
import { createRedisConnection } from '../src/queue/bullmq.js';
import { createDashboardApp } from '../src/server/app.js';
import { createObjectStorage } from '../src/storage/factory.js';
import { triggerVideoRegeneration } from '../src/telegram/telegramApproval.js';
import {
  TelegramClient,
  TelegramSendResult,
  TelegramUpdate,
  WebhookInfo,
} from '../src/telegram/telegramClient.js';
import { handleTelegramUpdate } from '../src/telegram/telegramCommands.js';
import {
  retryTelegramApprovalDelivery,
  sendTopicApprovalRequestToTelegram,
  sendVideoApprovalToTelegram,
} from '../src/telegram/telegramNotifier.js';

const TEST_MONGO_URI =
  process.env.TEST_MONGODB_URI ?? 'mongodb://127.0.0.1:27017/yt_factory_test?replicaSet=rs0';
const TEST_REDIS_URL = process.env.REDIS_URL ?? 'redis://127.0.0.1:6379';

class FakeTelegramClient implements TelegramClient {
  public sentMessages: Array<{ chatId: string; text: string }> = [];
  public sentVideos: Array<{ chatId: string; videoPath?: string; caption: string; buttons: number; messageId: number }> = [];
  public editedCaptions: Array<{ chatId: string; messageId: number; caption: string }> = [];
  public editedTexts: Array<{ chatId: string; messageId: number; text: string }> = [];
  public callbackAnswers: Array<{ id: string; text?: string }> = [];
  public failNextSendVideo = false;
  private msgSeq = 100;

  async sendMessage(params: { chatId: string; text: string }): Promise<TelegramSendResult> {
    this.sentMessages.push({ chatId: params.chatId, text: params.text });
    return { ok: true, messageId: ++this.msgSeq, chatId: params.chatId };
  }

  async sendVideo(params: {
    chatId: string;
    videoPath?: string;
    caption: string;
    inlineKeyboard?: unknown[][];
  }): Promise<TelegramSendResult> {
    if (this.failNextSendVideo) {
      this.failNextSendVideo = false;
      throw new Error('Telegram API temporary 502 error');
    }
    const buttons = (params.inlineKeyboard ?? []).reduce((s, r) => s + r.length, 0);
    const messageId = ++this.msgSeq;
    this.sentVideos.push({
      chatId: params.chatId,
      videoPath: params.videoPath,
      caption: params.caption,
      buttons,
      messageId,
    });
    return { ok: true, messageId, chatId: params.chatId };
  }

  async answerCallbackQuery(callbackQueryId: string, text?: string): Promise<void> {
    this.callbackAnswers.push({ id: callbackQueryId, text });
  }

  async editMessageReplyMarkup(): Promise<void> {}

  async editMessageText(params: { chatId: string; messageId: number; text: string }): Promise<void> {
    this.editedTexts.push({ chatId: params.chatId, messageId: params.messageId, text: params.text });
  }

  async editMessageCaption(params: { chatId: string; messageId: number; caption: string }): Promise<void> {
    this.editedCaptions.push({ chatId: params.chatId, messageId: params.messageId, caption: params.caption });
  }

  async setWebhook() {
    return { ok: true };
  }
  async getWebhookInfo(): Promise<WebhookInfo> {
    return { url: '', has_custom_certificate: false, pending_update_count: 0 };
  }
  async deleteWebhook() {
    return { ok: true };
  }
  async getUpdates() {
    return [];
  }
  async getMe() {
    return { id: 999999, username: 'yt_factory_test_bot' };
  }
}

describe('Single-Admin Telegram Automation, Webhook, Approval State Machine & Scheduler Integration', () => {
  const env = loadEnv({
    PIPELINE_MODE: 'mock',
    MONGODB_URI: TEST_MONGO_URI,
    REDIS_URL: TEST_REDIS_URL,
    STORAGE_PROVIDER: 'local_s3',
    DAILY_TIMEZONE: 'Asia/Kolkata',
    DAILY_SCHEDULE_CRON: '0 9 * * *',
    DAILY_SHORTS_TARGET: '1',
    TREND_SCAN_INTERVAL_MIN: '120',
    TELEGRAM_BOT_TOKEN: '123456:TEST_TOKEN_DO_NOT_USE_1234567890',
    TELEGRAM_ADMIN_CHAT_ID: '777001',
    TELEGRAM_WEBHOOK_SECRET: 'sec_test_xyz_123456',
  });

  const createdTopicIds: string[] = [];
  const createdJobIds: string[] = [];
  const createdUpdateIds: number[] = [];
  let tempDir = '';
  let samplePreviewPath = '';
  let baseUrl = '';
  let closeServer: (() => Promise<void>) | undefined;

  beforeAll(async () => {
    tempDir = await mkdtemp(path.join(os.tmpdir(), 'yt-tg-int-'));
    samplePreviewPath = path.join(tempDir, 'preview.mp4');
    await writeFile(samplePreviewPath, Buffer.alloc(16 * 1024, 1));

    await connectMongo(TEST_MONGO_URI);
    await FactoryControlModel.deleteMany({ key: 'default' });
    const storage = createObjectStorage(env, 'local_s3');
    const app = createDashboardApp({ env, storage });
    const server = app.listen(0);
    baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    closeServer = () => new Promise<void>((res) => server.close(() => res()));
  });

  afterAll(async () => {
    if (closeServer) await closeServer();
    for (const jId of createdJobIds) {
      await TelegramApprovalModel.deleteMany({ jobId: jId });
      await VideoVersionModel.deleteMany({ jobId: jId });
      await VideoLearningModel.deleteMany({ jobId: jId });
      await ScriptModel.deleteMany({ jobId: jId });
      await SceneModel.deleteMany({ jobId: jId });
      await SceneAssetModel.deleteMany({ jobId: jId });
      await WorkflowStageRunModel.deleteMany({ jobId: jId });
      await OutboxEventModel.deleteMany({ jobId: jId });
      await JobModel.deleteMany({ _id: jId });
    }
    if (createdTopicIds.length > 0) {
      await TopicModel.deleteMany({ _id: { $in: createdTopicIds } });
    }
    if (createdUpdateIds.length > 0) {
      await TelegramProcessedUpdateModel.deleteMany({ updateId: { $in: createdUpdateIds } });
    }
    await FactoryControlModel.deleteMany({ key: 'default' });
    await disconnectMongo();
    await rm(tempDir, { recursive: true, force: true }).catch(() => undefined);
  });

  it('registers idempotent BullMQ schedulers, enforces daily quota, pause/resume, and topic approval gating', async () => {
    const redis = createRedisConnection(TEST_REDIS_URL);
    const schedQueue = new Queue(`${DEFAULT_SCHEDULER_QUEUE_NAME}_test_${Date.now()}`, {
      connection: redis,
    });
    const reg1 = await registerDurableSchedulers(schedQueue, env);
    const reg2 = await registerDurableSchedulers(schedQueue, env);
    expect(reg1.trendScanId).toBe(TREND_SCAN_SCHEDULER_ID);
    expect(reg2.dailyShortId).toBe(DAILY_SHORT_SCHEDULER_ID);

    const jobSchedulers = await schedQueue.getJobSchedulers();
    const dailyScheds = jobSchedulers.filter(
      (s) => (s as { key?: string; id?: string }).key === DAILY_SHORT_SCHEDULER_ID || s.id === DAILY_SHORT_SCHEDULER_ID
    );
    expect(dailyScheds).toHaveLength(1);
    await schedQueue.obliterate({ force: true }).catch(() => undefined);
    await schedQueue.close();
    await redis.quit();

    const gatedPolitics = await TopicModel.create({
      title: `Gated Politics Topic ${Date.now()}`,
      categoryKey: 'politics',
      audience: 'voters',
      language: 'en',
      targetDurationSec: 30,
      narrationStyle: 'neutral',
      source: 'manual',
      status: 'awaiting_approval',
      approvalState: 'awaiting_approval',
    });
    const eligibleTech = await TopicModel.create({
      title: `Eligible Daily Tech Topic ${Date.now()}`,
      categoryKey: 'technology_ai',
      audience: 'developers',
      language: 'en',
      targetDurationSec: 30,
      narrationStyle: 'analytical',
      source: 'manual',
      status: 'queued',
      approvalState: 'not_required',
      explainableScore: {
        overall: 99,
        freshness: 95,
        growthVelocity: null,
        crossSourceConfirmation: 90,
        sourceReliability: 95,
        audienceRelevance: 98,
        engagementSignals: null,
        competition: 80,
        shortsPotential: 95,
        velocityReason: 'single snapshot',
      },
    });
    createdTopicIds.push(gatedPolitics._id.toString(), eligibleTech._id.toString());

    const tg = new FakeTelegramClient();
    const topicNotify1 = await sendTopicApprovalRequestToTelegram({
      env,
      client: tg,
      topicId: gatedPolitics._id.toString(),
    });
    const topicNotify2 = await sendTopicApprovalRequestToTelegram({
      env,
      client: tg,
      topicId: gatedPolitics._id.toString(),
    });
    expect(topicNotify1.sent).toBe(true);
    expect(topicNotify2.sent).toBe(false); // Never notify twice for same topic

    const fixedNow = new Date('2026-12-15T03:35:00.000Z');
    expect(getLocalDateKey(fixedNow, 'Asia/Kolkata')).toBe('2026-12-15');

    const run1 = await executeScheduledDailyShort(env, { now: fixedNow, forceScan: false });
    expect(run1.status).toBe('enqueued');
    expect(run1.topicId).toBe(eligibleTech._id.toString());
    if (run1.runId) {
      const j = await JobModel.findOne({ runId: run1.runId }).lean();
      if (j) createdJobIds.push(j._id.toString());
    }

    const run2 = await executeScheduledDailyShort(env, { now: fixedNow, forceScan: false });
    expect(run2.status).toBe('skipped_daily_quota_met');

    createdUpdateIds.push(1001, 1002);
    await handleTelegramUpdate({
      env,
      client: tg,
      update: { update_id: 1001, message: { message_id: 10, from: { id: 777001 }, chat: { id: 777001, type: 'private' }, text: '/pause' } },
    });
    const nextDay = new Date('2026-12-16T03:35:00.000Z');
    expect((await executeScheduledDailyShort(env, { now: nextDay, forceScan: false })).status).toBe('skipped_paused');

    await handleTelegramUpdate({
      env,
      client: tg,
      update: { update_id: 1002, message: { message_id: 11, from: { id: 777001 }, chat: { id: 777001, type: 'private' }, text: '/resume' } },
    });
    const afterResume = await executeScheduledDailyShort(env, { now: nextDay, forceScan: false });
    expect(afterResume.topicId).not.toBe(eligibleTech._id.toString());
    expect(afterResume.topicId).not.toBe(gatedPolitics._id.toString());
  });

  it('enforces single-admin auth, webhook secret, video delivery, retry, APPROVE, REJECT, and REGENERATE', async () => {
    const tg = new FakeTelegramClient();
    const storage = createObjectStorage(env, 'local_s3');

    // Mock headObject & downloadFile for storage verification without network B2 dependency
    let b2Healthy = true;
    storage.headObject = async (key: string) =>
      b2Healthy ? { exists: true, sizeBytes: key.includes('master') ? 5_000_000 : 900_000 } : { exists: false, sizeBytes: 0 };
    storage.downloadFile = async (_key: string, destPath: string) => {
      const { copyFile } = await import('node:fs/promises');
      await copyFile(samplePreviewPath, destPath);
      return 16 * 1024;
    };

    // Webhook secret validation
    const badHook = await fetch(`${baseUrl}/api/telegram/webhook`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-telegram-bot-api-secret-token': 'wrong' },
      body: JSON.stringify({ update_id: 2000 }),
    });
    expect(badHook.status).toBe(401);

    // Unauthorized private chat, wrong sender, and group chat rejections
    createdUpdateIds.push(2001, 2002, 2003, 2004, 2005, 2006, 2007, 2008);
    expect(
      (
        await handleTelegramUpdate({
          env,
          client: tg,
          update: {
            update_id: 2001,
            message: { message_id: 12, from: { id: 999999 }, chat: { id: 999999, type: 'private' }, text: '/status' },
          },
        })
      ).action
    ).toContain('unauthorized_message');

    expect(
      (
        await handleTelegramUpdate({
          env,
          client: tg,
          update: {
            update_id: 2002,
            message: { message_id: 13, from: { id: 999999 }, chat: { id: 777001, type: 'private' }, text: '/status' },
          },
        })
      ).action
    ).toBe('unauthorized_message:unauthorized_sender_id');

    expect(
      (
        await handleTelegramUpdate({
          env,
          client: tg,
          update: {
            update_id: 2003,
            message: { message_id: 14, from: { id: 777001 }, chat: { id: -100123, type: 'group' }, text: '/status' },
          },
        })
      ).action
    ).toBe('unauthorized_message:non_private_chat_rejected');

    // Authorized admin commands: /start, /whoami, /help, /pending, /status
    let uSeq = 2004;
    for (const cmd of ['/start', '/whoami', '/help', '/pending', '/status']) {
      const r = await handleTelegramUpdate({
        env,
        client: tg,
        update: {
          update_id: uSeq++,
          message: {
            message_id: 20 + uSeq,
            from: { id: 777001, username: 'admin_user' },
            chat: { id: 777001, type: 'private' },
            text: cmd,
          },
        },
      });
      expect(r.handled).toBe(true);
    }

    const t1 = await TopicModel.create({
      title: `Telegram Approve Test ${Date.now()}`,
      categoryKey: 'technology_ai',
      audience: 'builders',
      language: 'en',
      targetDurationSec: 30,
      narrationStyle: 'analytical',
      source: 'manual',
      status: 'completed',
      approvalState: 'not_required',
    });
    createdTopicIds.push(t1._id.toString());

    const j1 = await JobModel.create({
      runId: `tg_app_${Date.now()}`,
      topicId: t1._id,
      mode: 'mock',
      status: 'completed',
      currentStage: 'qa',
      totalCostUsd: 0.0142,
      topicSnapshot: {
        topic: t1.title,
        audience: 'builders',
        language: 'en',
        targetDurationSec: 30,
        narrationStyle: 'analytical',
        aspectRatio: '9:16',
        categoryKey: 'technology_ai',
      },
    });
    createdJobIds.push(j1._id.toString());

    const vv1 = await VideoVersionModel.create({
      jobId: j1._id,
      rewindEpoch: 0,
      version: 1,
      videoTitle: 'Why Queue Fencing Matters',
      descriptionText: 'Desc',
      storageProvider: 'local_s3',
      storageBucket: storage.bucket,
      masterKey: `youtube-factory/videos/${j1.runId}/master.mp4`,
      previewKey: `youtube-factory/previews/${j1.runId}/preview.mp4`,
      masterR2Bucket: 'syatemWork',
      masterR2Key: `youtube-factory/videos/${j1.runId}/master.mp4`,
      previewR2Key: `youtube-factory/previews/${j1.runId}/preview.mp4`,
      thumbnailR2Key: 't.png',
      subtitlesR2Key: 's.ass',
      disclosureSummary: { suggestedContainsSyntheticMedia: false, reasons: [], operatorOverrideAllowed: true },
      qaPassed: true,
      creativeQaReport: { passed: true, overallScore: 91, summary: 'Clear hook and crisp motion' },
      masterDurationMs: 29400,
      masterSizeBytes: 5000000,
      previewSizeBytes: 900000,
    });

    // B2 failure prevents Telegram delivery cleanly
    b2Healthy = false;
    await expect(
      sendVideoApprovalToTelegram({
        env,
        client: tg,
        jobId: j1._id,
        videoVersionId: vv1._id,
        previewLocalPath: samplePreviewPath,
        storage,
      })
    ).rejects.toThrow(/B2 object verification failed/);
    b2Healthy = true;

    // Telegram API failure records delivery_failed without deleting B2 master, then retry succeeds
    tg.failNextSendVideo = true;
    const failedDeliv = await sendVideoApprovalToTelegram({
      env,
      client: tg,
      jobId: j1._id,
      videoVersionId: vv1._id,
      previewLocalPath: samplePreviewPath,
      storage,
    });
    expect(failedDeliv!.status).toBe('delivery_failed');

    const retried = await retryTelegramApprovalDelivery({
      approvalId: failedDeliv!.approvalId,
      env,
      client: tg,
      storage,
    });
    expect(retried.status).toBe('awaiting_approval');
    expect(retried.telegramMessageId).toBeDefined();
    expect(tg.sentVideos).toHaveLength(1);
    expect(tg.sentVideos[0]!.caption).toContain('AI SHORTS FACTORY — VIDEO READY');
    expect(tg.sentVideos[0]!.buttons).toBe(3);

    // Duplicate notification prevention
    const dupSend = await sendVideoApprovalToTelegram({
      env,
      client: tg,
      jobId: j1._id,
      videoVersionId: vv1._id,
      previewLocalPath: samplePreviewPath,
      storage,
    });
    expect(dupSend!.approvalId).toBe(retried.approvalId);
    expect(tg.sentVideos).toHaveLength(1);

    // Pending approval survives restart (re-fetch from MongoDB)
    const persisted = await TelegramApprovalModel.findOne({ approvalId: retried.approvalId }).lean();
    expect(persisted?.status).toBe('awaiting_approval');

    // Stale callback (wrong message_id) rejected
    createdUpdateIds.push(2019, 2020, 2021, 2022);
    const staleRes = await handleTelegramUpdate({
      env,
      client: tg,
      update: {
        update_id: 2019,
        callback_query: {
          id: 'cb_stale_msg',
          from: { id: 777001 },
          message: { message_id: 99999, chat: { id: 777001, type: 'private' }, caption: 'stale' },
          data: `ytf:app:${retried.approvalId}`,
        },
      },
    });
    expect(staleRes.action).toBe('stale_approval_callback');

    // Authorized APPROVE -> approved_ready_for_manual_publish & edits original message
    const appUpdate: TelegramUpdate = {
      update_id: 2020,
      callback_query: {
        id: 'cb_app_1',
        from: { id: 777001 },
        message: {
          message_id: retried.telegramMessageId!,
          chat: { id: 777001, type: 'private' },
          caption: tg.sentVideos[0]!.caption,
        },
        data: `ytf:app:${retried.approvalId}`,
      },
    };
    const appRes = await handleTelegramUpdate({ env, client: tg, update: appUpdate });
    expect(appRes.action).toBe('approved_ready_for_manual_publish');
    expect(tg.editedCaptions.some((e) => e.messageId === retried.telegramMessageId)).toBe(true);

    // Replay same update_id -> idempotently ignored
    const replayUpdate = await handleTelegramUpdate({ env, client: tg, update: appUpdate });
    expect(replayUpdate.action).toBe('duplicate_update_ignored');

    // Duplicate callback_query id on new update_id -> idempotently ignored
    const replayCb = await handleTelegramUpdate({
      env,
      client: tg,
      update: { ...appUpdate, update_id: 2021 },
    });
    expect(replayCb.action).toBe('duplicate_callback_ignored');

    // Late REJECT on already approved record -> refused
    const lateReject = await handleTelegramUpdate({
      env,
      client: tg,
      update: {
        update_id: 2022,
        callback_query: {
          id: 'cb_late_rej',
          from: { id: 777001 },
          message: { message_id: retried.telegramMessageId!, chat: { id: 777001, type: 'private' } },
          data: `ytf:rej:${retried.approvalId}`,
        },
      },
    });
    expect(lateReject.action).toBe('already_decided');

    expect((await VideoVersionModel.findById(vv1._id).lean())!.approvalStatus).toBe(
      'approved_ready_for_manual_publish'
    );

    // Dashboard cannot bypass Telegram admin approval
    const dashBypass = await fetch(`${baseUrl}/api/jobs/${encodeURIComponent(j1.runId)}/video-decision`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ decision: 'approved_for_manual_publish', notes: 'bypass' }),
    });
    expect(dashBypass.status).toBe(403);

    // Never overwrite approved VideoVersion
    await expect(
      triggerVideoRegeneration({
        jobId: j1._id,
        revisionInstructions: 'Should fail',
        actor: 'test',
      })
    ).rejects.toThrow(/approved VideoVersion/);

    // Test REJECT with optional reason + REGENERATE workflow on second job
    const j2 = await JobModel.create({
      runId: `tg_regen_${Date.now()}`,
      topicId: t1._id,
      mode: 'mock',
      status: 'completed',
      currentStage: 'qa',
      rewindEpoch: 0,
      topicSnapshot: {
        topic: t1.title,
        audience: 'builders',
        language: 'en',
        targetDurationSec: 30,
        narrationStyle: 'analytical',
        aspectRatio: '9:16',
        categoryKey: 'technology_ai',
      },
    });
    createdJobIds.push(j2._id.toString());

    const vv2 = await VideoVersionModel.create({
      jobId: j2._id,
      rewindEpoch: 0,
      version: 1,
      videoTitle: 'Initial Draft v1',
      descriptionText: 'Desc',
      storageProvider: 'local_s3',
      storageBucket: storage.bucket,
      masterKey: `youtube-factory/videos/${j2.runId}/master.mp4`,
      previewKey: `youtube-factory/previews/${j2.runId}/preview.mp4`,
      masterR2Bucket: 'syatemWork',
      masterR2Key: `youtube-factory/videos/${j2.runId}/master.mp4`,
      previewR2Key: `youtube-factory/previews/${j2.runId}/preview.mp4`,
      thumbnailR2Key: 't.png',
      subtitlesR2Key: 's.ass',
      disclosureSummary: { suggestedContainsSyntheticMedia: false, reasons: [], operatorOverrideAllowed: true },
      qaPassed: true,
      creativeQaReport: { passed: true },
      masterDurationMs: 28900,
      masterSizeBytes: 4000000,
      previewSizeBytes: 800000,
    });

    const app2 = await sendVideoApprovalToTelegram({
      env,
      client: tg,
      jobId: j2._id,
      videoVersionId: vv2._id,
      previewLocalPath: samplePreviewPath,
      storage,
    });

    createdUpdateIds.push(2030, 2031, 2032, 2033);
    const rejRes = await handleTelegramUpdate({
      env,
      client: tg,
      update: {
        update_id: 2030,
        callback_query: {
          id: 'cb_rej_2',
          from: { id: 777001 },
          message: { message_id: app2!.telegramMessageId!, chat: { id: 777001, type: 'private' } },
          data: `ytf:rej:${app2!.approvalId}`,
        },
      },
    });
    expect(rejRes.action).toBe('rejected');

    // Optional rejection reason saved via reply
    const reasonRes = await handleTelegramUpdate({
      env,
      client: tg,
      update: {
        update_id: 2031,
        message: {
          message_id: 501,
          from: { id: 777001 },
          chat: { id: 777001, type: 'private' },
          text: 'Opening pacing felt too slow.',
        },
      },
    });
    expect(reasonRes.action).toBe('rejection_reason_saved');
    const app2AfterRej = await TelegramApprovalModel.findById(app2!._id).lean();
    expect(app2AfterRej?.rejectionReason).toBe('Opening pacing felt too slow.');

    // Now test REGENERATE button -> prompts for instructions -> text reply triggers v2 cleanly
    const vv2Draft = await VideoVersionModel.create({
      jobId: j2._id,
      rewindEpoch: 0,
      version: 99,
      videoTitle: 'Draft before regen',
      descriptionText: 'Desc',
      storageProvider: 'local_s3',
      storageBucket: storage.bucket,
      masterKey: `youtube-factory/videos/${j2.runId}/master_d.mp4`,
      previewKey: `youtube-factory/previews/${j2.runId}/preview_d.mp4`,
      masterR2Bucket: 'syatemWork',
      masterR2Key: `youtube-factory/videos/${j2.runId}/master_d.mp4`,
      previewR2Key: `youtube-factory/previews/${j2.runId}/preview_d.mp4`,
      thumbnailR2Key: 't.png',
      subtitlesR2Key: 's.ass',
      disclosureSummary: { suggestedContainsSyntheticMedia: false, reasons: [], operatorOverrideAllowed: true },
      qaPassed: true,
      creativeQaReport: { passed: true },
      masterDurationMs: 28900,
      masterSizeBytes: 4000000,
      previewSizeBytes: 800000,
    });
    const app3 = await sendVideoApprovalToTelegram({
      env,
      client: tg,
      jobId: j2._id,
      videoVersionId: vv2Draft._id,
      previewLocalPath: samplePreviewPath,
      storage,
    });

    const regBtnRes = await handleTelegramUpdate({
      env,
      client: tg,
      update: {
        update_id: 2032,
        callback_query: {
          id: 'cb_reg_3',
          from: { id: 777001 },
          message: { message_id: app3!.telegramMessageId!, chat: { id: 777001, type: 'private' } },
          data: `ytf:reg:${app3!.approvalId}`,
        },
      },
    });
    expect(regBtnRes.action).toBe('awaiting_revision_instructions');

    const regReplyRes = await handleTelegramUpdate({
      env,
      client: tg,
      update: {
        update_id: 2033,
        message: {
          message_id: 505,
          from: { id: 777001 },
          chat: { id: 777001, type: 'private' },
          text: 'Tighten opening hook to 10 words and add concrete benchmark stat',
        },
      },
    });
    expect(regReplyRes.action).toBe('regeneration_triggered');

    const j2Updated = await JobModel.findById(j2._id).lean();
    expect(j2Updated!.rewindEpoch).toBe(1);
    expect(j2Updated!.status).toBe('queued');
    expect((j2Updated!.researchBrief as { revisionInstructions?: string })?.revisionInstructions).toContain(
      'Tighten opening hook'
    );

    // Dashboard Telegram status & approvals inspection APIs
    const tgStatusRes = await (await fetch(`${baseUrl}/api/telegram/status`)).json();
    expect(tgStatusRes.telegramConfigured).toBe(true);
    expect(tgStatusRes.adminChatConfigured).toBe(true);
    expect(tgStatusRes.autoPublishEnabled).toBe(false);
    expect(tgStatusRes.counts.approved).toBeGreaterThanOrEqual(1);

    const tgListRes = await (await fetch(`${baseUrl}/api/telegram/approvals`)).json();
    expect(tgListRes.approvals.length).toBeGreaterThanOrEqual(2);
  });
});
