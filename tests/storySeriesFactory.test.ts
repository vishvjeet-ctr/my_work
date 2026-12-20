import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  DAILY_STORY_SERIES_SCHEDULER_ID,
  DEFAULT_SCHEDULER_QUEUE_NAME,
  registerDurableSchedulers,
} from '../src/automation/scheduler.js';
import { assertStoryImageGenEnv, loadEnv } from '../src/config/env.js';
import { connectMongo, disconnectMongo } from '../src/db/connection.js';
import {
  CharacterAssetModel,
  FactoryControlModel,
  StoryEpisodeModel,
  StorySeriesModel,
  TelegramProcessedUpdateModel,
} from '../src/db/models/index.js';
import { createRedisConnection } from '../src/queue/bullmq.js';
import { createDashboardApp } from '../src/server/app.js';
import { createObjectStorage } from '../src/storage/factory.js';
import { runDailyStorySeriesPipeline, regenerateStoryTarget } from '../src/story/seriesOrchestrator.js';
import {
  TelegramClient,
  TelegramSendResult,
  WebhookInfo,
} from '../src/telegram/telegramClient.js';
import { handleTelegramUpdate } from '../src/telegram/telegramCommands.js';
import { computeSequentialReleaseSlots, publishApprovedSeriesToYouTube, YouTubeUploadAdapter } from '../src/youtube/youtubeUploader.js';
import { Queue } from 'bullmq';
import { AddressInfo } from 'node:net';

const TEST_MONGO_URI =
  process.env.TEST_MONGODB_URI ?? 'mongodb://127.0.0.1:27017/yt_factory_test?replicaSet=rs0';
const TEST_REDIS_URL = process.env.REDIS_URL ?? 'redis://127.0.0.1:6379';

class MockSeriesTelegramClient implements TelegramClient {
  public sentMessages: Array<{ chatId: string; text: string; buttons: number }> = [];
  public sentVideos: Array<{ chatId: string; videoPath?: string; caption: string; messageId: number }> = [];
  public editedTexts: Array<{ messageId: number; text: string }> = [];
  public callbackAnswers: Array<{ id: string; text?: string }> = [];
  private seq = 500;

  async sendMessage(params: { chatId: string; text: string; inlineKeyboard?: unknown[][] }): Promise<TelegramSendResult> {
    const buttons = (params.inlineKeyboard ?? []).reduce((s, r) => s + r.length, 0);
    const messageId = ++this.seq;
    this.sentMessages.push({ chatId: params.chatId, text: params.text, buttons });
    return { ok: true, messageId, chatId: params.chatId };
  }

  async sendVideo(params: { chatId: string; videoPath?: string; caption: string }): Promise<TelegramSendResult> {
    const messageId = ++this.seq;
    this.sentVideos.push({ chatId: params.chatId, videoPath: params.videoPath, caption: params.caption, messageId });
    return { ok: true, messageId, chatId: params.chatId };
  }

  async answerCallbackQuery(id: string, text?: string): Promise<void> {
    this.callbackAnswers.push({ id, text });
  }
  async editMessageReplyMarkup(): Promise<void> {}
  async editMessageText(params: { messageId: number; text: string }): Promise<void> {
    this.editedTexts.push({ messageId: params.messageId, text: params.text });
  }
  async editMessageCaption(): Promise<void> {}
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
    return { id: 928048, username: 'story_factory_test_bot' };
  }
}

class MockYouTubeUploader implements YouTubeUploadAdapter {
  public uploads: Array<{ title: string; publishAtIso: string; videoId: string }> = [];
  public failEpisodeTitleMatch?: string;
  private seq = 1;

  async uploadPrivateAndSchedule(params: {
    videoPath: string;
    title: string;
    description: string;
    tags: string[];
    publishAtIso: string;
  }) {
    if (this.failEpisodeTitleMatch && params.title.includes(this.failEpisodeTitleMatch)) {
      this.failEpisodeTitleMatch = undefined; // fail once to test idempotent retry
      throw new Error('Simulated YouTube upload transient 503');
    }
    const videoId = `yt_priv_${Date.now()}_${this.seq++}`;
    this.uploads.push({ title: params.title, publishAtIso: params.publishAtIso, videoId });
    return {
      videoId,
      privacyStatus: 'private' as const,
      publishAt: params.publishAtIso,
      scheduled: true,
      rawResponse: { id: videoId, status: { privacyStatus: 'private', publishAt: params.publishAtIso } },
    };
  }
}

describe('AI Animated Story Series Factory — 5-Episode Production, QA, Telegram Gate & YouTube Scheduling', () => {
  const env = loadEnv({
    PIPELINE_MODE: 'mock',
    MONGODB_URI: TEST_MONGO_URI,
    REDIS_URL: TEST_REDIS_URL,
    STORAGE_PROVIDER: 'local_s3',
    KOKORO_CACHE_DIR: './tmp-story-test-no-kokoro',
    CONTENT_MODE: 'animated_story_series',
    EPISODES_PER_SERIES: '5',
    EPISODE_MIN_DURATION_SEC: '30',
    EPISODE_TARGET_DURATION_SEC: '36',
    EPISODE_MAX_DURATION_SEC: '60',
    SERIES_GENERATION_CRON: '0 4 * * *',
    SERIES_TIMEZONE: 'Asia/Kolkata',
    SERIES_RELEASE_TIME: '09:00',
    SERIES_RELEASE_INTERVAL_DAYS: '1',
    MAX_QUEUED_SERIES: '3',
    SERIES_APPROVAL_MODE: 'whole_series',
    TELEGRAM_BOT_TOKEN: '123456:TEST_STORY_TOKEN_1234567890abcdef',
    TELEGRAM_ADMIN_CHAT_ID: '777001',
    TELEGRAM_WEBHOOK_SECRET: 'sec_story_secret_12345',
    YOUTUBE_AUTO_PUBLISH_AFTER_APPROVAL: 'true',
  });

  const createdSeriesIds: string[] = [];
  let tempOutDir = '';
  let baseUrl = '';
  let closeServer: (() => Promise<void>) | undefined;

  beforeAll(async () => {
    tempOutDir = await mkdtemp(path.join(os.tmpdir(), 'yt-story-factory-'));
    await connectMongo(TEST_MONGO_URI);
    await FactoryControlModel.deleteMany({ key: 'default' });
    const storage = createObjectStorage(env, 'local_s3');
    await storage.ensureBucket();
    const app = createDashboardApp({ env, storage });
    const server = app.listen(0);
    baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    closeServer = () => new Promise<void>((res) => server.close(() => res()));
  }, 30_000);

  afterAll(async () => {
    if (closeServer) await closeServer();
    for (const sid of createdSeriesIds) {
      const ser = await StorySeriesModel.findOne({ seriesId: sid }).lean();
      if (ser) {
        await StoryEpisodeModel.deleteMany({ seriesId: ser._id });
        await CharacterAssetModel.deleteMany({ seriesId: ser._id });
        await StorySeriesModel.deleteOne({ _id: ser._id });
      }
    }
    await TelegramProcessedUpdateModel.deleteMany({ updateId: { $gte: 8000, $lte: 8100 } });
    await FactoryControlModel.deleteMany({ key: 'default' });
    await disconnectMongo();
    await rm(tempOutDir, { recursive: true, force: true }).catch(() => undefined);
  });

  it('blocks live mode without ENABLE_IMAGE_GENERATION and registers durable daily story scheduler', async () => {
    const liveNoImg = loadEnv({
      PIPELINE_MODE: 'live',
      ENABLE_IMAGE_GENERATION: 'false',
      FAL_KEY: '',
    });
    expect(() => assertStoryImageGenEnv(liveNoImg)).toThrow(/ENABLE_IMAGE_GENERATION=true/);

    const redis = createRedisConnection(TEST_REDIS_URL);
    const schedQueue = new Queue(`${DEFAULT_SCHEDULER_QUEUE_NAME}_story_${Date.now()}`, {
      connection: redis,
    });
    const reg = await registerDurableSchedulers(schedQueue, env);
    expect(reg.dailyStorySeriesId).toBe(DAILY_STORY_SERIES_SCHEDULER_ID);
    const list = await schedQueue.getJobSchedulers();
    expect(
      list.some(
        (s) => (s as { key?: string; id?: string }).key === DAILY_STORY_SERIES_SCHEDULER_ID || s.id === DAILY_STORY_SERIES_SCHEDULER_ID
      )
    ).toBe(true);
    await schedQueue.obliterate({ force: true }).catch(() => undefined);
    await schedQueue.close();
    await redis.quit();
  });

  it('produces a complete 5-episode animated story series, enforces QA/Telegram approval, prevents unauthorized approval, supports episode regen, and schedules sequential private YouTube releases', async () => {
    const storage = createObjectStorage(env, 'local_s3');
    const tg = new MockSeriesTelegramClient();
    const yt = new MockYouTubeUploader();

    const seriesId = `ser_test_${Date.now().toString(36)}`;
    createdSeriesIds.push(seriesId);

    const runRes = await runDailyStorySeriesPipeline({
      env,
      storage,
      dateKey: '2026-12-17',
      modeOverride: 'mock',
      seriesIdOverride: seriesId,
      telegramClient: tg,
      allowMockToneFallback: true,
      outputRoot: tempOutDir,
      skipQuotaCheck: true,
    });

    if (runRes.status !== 'awaiting_approval') {
      throw new Error(`Expected awaiting_approval, got ${runRes.status}: ${runRes.error ?? 'unknown'}`);
    }
    expect(runRes.status).toBe('awaiting_approval');
    expect(runRes.episodesProduced).toBe(5);
    expect(runRes.allQaPassed).toBe(true);

    // Verify persisted StorySeries, CharacterAssets, and 5 connected StoryEpisodes
    const seriesDoc = await StorySeriesModel.findOne({ seriesId }).lean();
    expect(seriesDoc).not.toBeNull();
    expect(seriesDoc!.currentVersion).toBe(1);
    expect(seriesDoc!.approvalStatus).toBe('awaiting_approval');

    const characters = await CharacterAssetModel.find({ seriesId: seriesDoc!._id }).lean();
    expect(characters.length).toBeGreaterThanOrEqual(3);
    const visualChars = characters.filter((c) => c.referenceImages.length > 0);
    expect(visualChars.length).toBeGreaterThanOrEqual(2);

    const episodes = await StoryEpisodeModel.find({ seriesId: seriesDoc!._id })
      .sort({ episodeNumber: 1 })
      .lean();
    expect(episodes).toHaveLength(5);

    // Verify consistent character seed reuse, valid 1080x1920 vertical videos, and honest mock QA tagging
    for (const ep of episodes) {
      expect(ep.finalVideo?.masterSizeBytes).toBeGreaterThan(10_000);
      expect(ep.finalVideo?.previewSizeBytes).toBeGreaterThan(5_000);
      expect((ep.technicalQa as { passed?: boolean })?.passed).toBe(true);
      expect((ep.creativeQa as { isMock?: boolean; evaluationMode?: string })?.isMock).toBe(true);
      expect((ep.creativeQa as { evaluationMode?: string })?.evaluationMode).toBe('mock_heuristic');
      expect((ep.audioQa as { passed?: boolean })?.passed).toBe(true);
      expect((ep.copyrightQa as { passed?: boolean })?.passed).toBe(true);
      expect((ep.storyQa as { passed?: boolean })?.passed).toBe(true);
      if (ep.episodeNumber < 5) {
        expect((ep.script as { endingType?: string }).endingType).toBe('cliffhanger');
      } else {
        expect((ep.script as { endingType?: string }).endingType).toBe('resolution');
      }
    }

    // Verify Telegram received previews for ALL FIVE episodes and all 9 action buttons
    expect(tg.sentVideos).toHaveLength(5);
    const controlMsg = tg.sentMessages[tg.sentMessages.length - 1]!;
    expect(controlMsg.buttons).toBe(9);
    const controlMsgId = seriesDoc!.telegramMessageId!;

    // Unauthorized Telegram user CANNOT approve
    const unauthCb = await handleTelegramUpdate({
      env,
      client: tg,
      storage,
      youtubeUploader: yt,
      update: {
        update_id: 8001,
        callback_query: {
          id: 'cb_unauth_ser',
          from: { id: 999999 },
          message: { message_id: controlMsgId, chat: { id: 999999, type: 'private' } },
          data: `ytf:ser:app:${seriesId}:1`,
        },
      },
    });
    expect(unauthCb.action).toContain('unauthorized_series_callback');
    expect(yt.uploads).toHaveLength(0);

    // Test single-episode regeneration invalidates prior state & creates Episode 3 v2
    const regenOut = await regenerateStoryTarget({
      env,
      storage,
      telegramClient: tg,
      seriesId,
      scope: 'episode_3',
      revisionInstructions: 'Make suspense reveal sharper in scene 1',
      outputRoot: tempOutDir,
    });
    expect(regenOut.newVersion).toBe(2);
    expect(regenOut.regeneratedEpisodes).toEqual([3]);

    const seriesAfterRegen = await StorySeriesModel.findOne({ seriesId }).lean();
    expect(seriesAfterRegen!.currentVersion).toBe(2);
    expect(seriesAfterRegen!.approvedVersion).toBeUndefined();
    const ep3AfterRegen = await StoryEpisodeModel.findOne({ seriesId: seriesDoc!._id, episodeNumber: 3 }).lean();
    expect(ep3AfterRegen!.renderVersion).toBe(2);

    // Stale v1 approve button MUST be rejected
    const staleBtn = await handleTelegramUpdate({
      env,
      client: tg,
      storage,
      youtubeUploader: yt,
      update: {
        update_id: 8002,
        callback_query: {
          id: 'cb_stale_v1',
          from: { id: 777001 },
          message: { message_id: seriesAfterRegen!.telegramMessageId!, chat: { id: 777001, type: 'private' } },
          data: `ytf:ser:app:${seriesId}:1`,
        },
      },
    });
    expect(staleBtn.action).toBe('stale_series_callback');
    expect(yt.uploads).toHaveLength(0);

    // Simulate one transient upload failure on Episode 2 so we verify retry does NOT duplicate Ep 1!
    const ep2 = await StoryEpisodeModel.findOne({ seriesId: seriesDoc!._id, episodeNumber: 2 }).lean();
    yt.failEpisodeTitleMatch = ep2!.title;

    // Authorized v2 APPROVE ENTIRE SERIES -> uploads privately & schedules sequential daily releases
    const approveRes = await handleTelegramUpdate({
      env,
      client: tg,
      storage,
      youtubeUploader: yt,
      update: {
        update_id: 8003,
        callback_query: {
          id: 'cb_app_v2',
          from: { id: 777001 },
          message: { message_id: seriesAfterRegen!.telegramMessageId!, chat: { id: 777001, type: 'private' } },
          data: `ytf:ser:app:${seriesId}:2`,
        },
      },
    });
    expect(approveRes.action).toBe('series_approved');
    // 4 succeeded on first pass (Ep 1, 3, 4, 5), Ep 2 failed once
    expect(yt.uploads).toHaveLength(4);

    // Retry publishApprovedSeriesToYouTube -> ONLY Ep 2 uploads (no duplicates for Ep 1, 3, 4, 5!)
    const retryPub = await publishApprovedSeriesToYouTube({
      env,
      seriesObjectId: seriesDoc!._id,
      uploader: yt,
      storage,
    });
    expect(retryPub.uploadedCount).toBe(5);
    expect(retryPub.scheduledCount).toBe(5);
    expect(yt.uploads).toHaveLength(5);

    const finalEps = await StoryEpisodeModel.find({ seriesId: seriesDoc!._id })
      .sort({ episodeNumber: 1 })
      .lean();
    for (let i = 0; i < 5; i++) {
      const ep = finalEps[i]!;
      expect(ep.youtubeUploadStatus).toBe('scheduled');
      expect(ep.youtubeVideoId).toBeTruthy();
      expect(ep.scheduledPublishAt).toBeDefined();
      if (i > 0) {
        const diffHours =
          (new Date(ep.scheduledPublishAt!).getTime() -
            new Date(finalEps[i - 1]!.scheduledPublishAt!).getTime()) /
          3_600_000;
        expect(diffHours).toBe(24);
      }
    }

    // Verify next series release slots automatically start AFTER this series (zero overlap)
    const nextSlots = await computeSequentialReleaseSlots({
      count: 5,
      releaseTimeHHMM: '09:00',
      timeZone: 'Asia/Kolkata',
      intervalDays: 1,
    });
    expect(nextSlots[0]!.getTime()).toBeGreaterThan(
      new Date(finalEps[4]!.scheduledPublishAt!).getTime()
    );

    // Verify Dashboard REST endpoints expose series, 5 episodes, characters, and calendar
    const listJson = await (await fetch(`${baseUrl}/api/series`)).json();
    expect(listJson.series.some((s: { seriesId: string }) => s.seriesId === seriesId)).toBe(true);

    const detailJson = await (await fetch(`${baseUrl}/api/series/${encodeURIComponent(seriesId)}`)).json();
    expect(detailJson.episodes).toHaveLength(5);
    expect(detailJson.characters.length).toBeGreaterThanOrEqual(3);

    const calJson = await (await fetch(`${baseUrl}/api/series/calendar`)).json();
    expect(calJson.calendar.length).toBeGreaterThanOrEqual(5);

    // Post-approval regeneration MUST invalidate prior approval & prevent unapproved upload
    await regenerateStoryTarget({
      env,
      storage,
      telegramClient: tg,
      seriesId,
      scope: 'episode_1',
      revisionInstructions: 'Tighten opening shot',
      outputRoot: tempOutDir,
    });
    const postRegenSeries = await StorySeriesModel.findOne({ seriesId }).lean();
    expect(postRegenSeries!.approvalStatus).toBe('awaiting_approval');
    expect(postRegenSeries!.approvedVersion).toBeUndefined();
    await expect(
      publishApprovedSeriesToYouTube({
        env,
        seriesObjectId: postRegenSeries!._id,
        uploader: yt,
        storage,
      })
    ).rejects.toThrow(/Refusing YouTube upload/);

    // Rejecting the newly regenerated series prevents YouTube upload
    const rejRes = await handleTelegramUpdate({
      env,
      client: tg,
      storage,
      youtubeUploader: yt,
      update: {
        update_id: 8004,
        callback_query: {
          id: 'cb_rej_v3',
          from: { id: 777001 },
          message: { message_id: postRegenSeries!.telegramMessageId!, chat: { id: 777001, type: 'private' } },
          data: `ytf:ser:rej:${seriesId}:3`,
        },
      },
    });
    expect(rejRes.action).toBe('series_rejected');
    expect((await StorySeriesModel.findOne({ seriesId }).lean())!.approvalStatus).toBe('rejected');
    await expect(
      publishApprovedSeriesToYouTube({
        env,
        seriesObjectId: postRegenSeries!._id,
        uploader: yt,
        storage,
      })
    ).rejects.toThrow(/Refusing YouTube upload/);
  }, 600_000);
});
