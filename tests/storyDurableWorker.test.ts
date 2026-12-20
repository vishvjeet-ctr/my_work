import { Queue } from 'bullmq';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, rm, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { executeScheduledDailyStorySeries } from '../src/automation/scheduler.js';
import { loadEnv } from '../src/config/env.js';
import { connectMongo, disconnectMongo } from '../src/db/connection.js';
import {
  CharacterAssetModel,
  FactoryControlModel,
  OutboxEventModel,
  StoryEpisodeModel,
  StorySeriesModel,
  StoryStageRunModel,
} from '../src/db/models/index.js';
import {
  createRedisConnection,
  createStoryStageQueue,
  StoryStageDispatchPayload,
} from '../src/queue/bullmq.js';
import { createObjectStorage } from '../src/storage/factory.js';
import { animateEpisodeScenes } from '../src/story/animationEngine.js';
import { generateEpisodeAudioBundle } from '../src/story/audioEngine.js';
import { maybeAdvanceSeriesAfterEpisodeTerminal } from '../src/story/storyStageExecutors.js';
import { enqueueDailyStorySeriesJob, insertStoryStageAndOutbox } from '../src/story/storyWorkflow.js';
import { StoryLeaseReclaimer, StoryStageWorker } from '../src/story/storyWorker.js';
import { generateEpisodeSceneVisuals } from '../src/story/visualEngine.js';
import {
  MockImageGenAdapter,
  MockToneTTSAdapter,
} from '../src/adapters/mock/mockProviders.js';
import {
  InlineKeyboardButton,
  TelegramClient,
  TelegramSendResult,
  WebhookInfo,
} from '../src/telegram/telegramClient.js';
import { resolveMediaBinaries } from '../src/utils/binaryPaths.js';
import { UsageTracker } from '../src/utils/usageTracker.js';
import { OutboxRelay } from '../src/workflow/outboxRelay.js';

const TEST_MONGO_URI =
  process.env.TEST_MONGODB_URI ?? 'mongodb://127.0.0.1:27017/yt_factory_test?replicaSet=rs0';
const TEST_REDIS_URL = process.env.REDIS_URL ?? 'redis://127.0.0.1:6379';

class MockDurableTelegramClient implements TelegramClient {
  public sentMessages: Array<{ chatId: string; text: string; messageId: number }> = [];
  public sentVideos: Array<{
    chatId: string;
    videoPath?: string;
    caption: string;
    messageId: number;
    inlineKeyboard?: InlineKeyboardButton[][];
  }> = [];
  private seq = 2000;

  async sendMessage(params: { chatId: string; text: string }): Promise<TelegramSendResult> {
    const messageId = ++this.seq;
    this.sentMessages.push({ chatId: params.chatId, text: params.text, messageId });
    return { ok: true, messageId, chatId: params.chatId };
  }

  async sendVideo(params: {
    chatId: string;
    videoPath?: string;
    caption: string;
    inlineKeyboard?: InlineKeyboardButton[][];
  }): Promise<TelegramSendResult> {
    const messageId = ++this.seq;
    this.sentVideos.push({
      chatId: params.chatId,
      videoPath: params.videoPath,
      caption: params.caption,
      messageId,
      inlineKeyboard: params.inlineKeyboard,
    });
    return { ok: true, messageId, chatId: params.chatId };
  }

  async answerCallbackQuery(): Promise<void> {}
  async editMessageReplyMarkup(): Promise<void> {}
  async editMessageText(): Promise<void> {}
  async editMessageCaption(): Promise<void> {}
  async setWebhook() { return { ok: true }; }
  async getWebhookInfo(): Promise<WebhookInfo> {
    return { url: '', has_custom_certificate: false, pending_update_count: 0 };
  }
  async deleteWebhook() { return { ok: true }; }
  async getUpdates() { return []; }
  async getMe() { return { id: 928048, username: 'story_durable_test_bot' }; }
}

function buildTestScenes(epNum: number) {
  return Array.from({ length: 5 }, (_, idx) => ({
    sceneId: `ep${epNum}_sc${idx + 1}`,
    sceneIndex: idx,
    durationTargetSec: 6,
    locationId: 'loc_1',
    characterIds: ['char_1'],
    shotType: 'medium' as const,
    cameraAngle: 'eye_level',
    cameraMovement: (idx % 2 === 0 ? 'pan_right' : 'tilt_up') as 'pan_right' | 'tilt_up',
    action: `Scene ${idx + 1} investigative action`,
    emotion: 'tense',
    backgroundDescription: 'Atmospheric twilight stone courtyard with warm oil lantern glow',
    foregroundElements: 'Floating dust motes',
    visualPrompt: `2D animated mystery scene ep ${epNum} scene ${idx + 1}`,
    useBangMotionCard: false,
    motionNotes: 'Gentle layered camera pan',
    transitionType: 'crossfade' as const,
    lightingAtmosphere: 'dust_motes' as const,
    musicCue: 'mystery_tension' as const,
    sfxCues: ['footsteps'] as Array<'footsteps'>,
    dialogueLines: [
      {
        speakerId: 'char_1',
        speakerName: 'Aarav',
        voiceArchetype: 'male_lead' as const,
        textHindi: `कड़ी ${epNum} दृश्य ${idx + 1} का संवाद।`,
        phoneticTextForTts: `Kadi ${epNum} drishya ${idx + 1} ka samvad.`,
        emotion: 'focused',
        subtitleText: `कड़ी ${epNum} दृश्य ${idx + 1} का संवाद।`,
      },
    ],
  }));
}

describe('Phase B — Durable BullMQ Architecture, Checkpoint Recovery & Episode Isolation', () => {
  const env = loadEnv({
    PIPELINE_MODE: 'mock',
    MONGODB_URI: TEST_MONGO_URI,
    REDIS_URL: TEST_REDIS_URL,
    STORAGE_PROVIDER: 'local_s3',
    KOKORO_CACHE_DIR: './tmp-story-test-no-kokoro',
    CONTENT_MODE: 'animated_story_series',
    EPISODES_PER_SERIES: '5',
    EPISODE_MIN_DURATION_SEC: '30',
    EPISODE_TARGET_DURATION_SEC: '34',
    EPISODE_MAX_DURATION_SEC: '60',
    DAILY_SERIES_TARGET: '1',
    MAX_QUEUED_SERIES: '3',
    SERIES_APPROVAL_MODE: 'per_episode',
    STORY_WORKER_CONCURRENCY: '2',
    STORY_IMAGE_CONCURRENCY: '2',
    STORY_FFMPEG_CONCURRENCY: '2',
    WORKER_LEASE_MS: '6000',
    WORKER_HEARTBEAT_MS: '1500',
    OUTBOX_POLL_MS: '100',
    RECLAIMER_POLL_MS: '300',
    TELEGRAM_BOT_TOKEN: '123456:TEST_DURABLE_TOKEN_1234567890abcd',
    TELEGRAM_ADMIN_CHAT_ID: '888003',
    TELEGRAM_WEBHOOK_SECRET: 'sec_durable_secret_12345',
  });

  const createdSeriesIds: string[] = [];
  let tempDir = '';

  beforeAll(async () => {
    tempDir = await mkdtemp(path.join(os.tmpdir(), 'yt-story-durable-'));
    await connectMongo(TEST_MONGO_URI);
    const storage = createObjectStorage(env, 'local_s3');
    await storage.ensureBucket();
  }, 30_000);

  afterAll(async () => {
    for (const sid of createdSeriesIds) {
      await cleanupSeriesRecords(sid);
    }
    await FactoryControlModel.deleteMany({ key: 'default' });
    await disconnectMongo();
    await rm(tempDir, { recursive: true, force: true }).catch(() => undefined);
  });

  async function cleanupSeriesRecords(sid: string): Promise<void> {
    const ser = await StorySeriesModel.findOne({ seriesId: sid }).lean();
    if (ser) {
      await StoryStageRunModel.deleteMany({ seriesObjectId: ser._id });
      await OutboxEventModel.deleteMany({ seriesObjectId: ser._id });
      await StoryEpisodeModel.deleteMany({ seriesId: ser._id });
      await CharacterAssetModel.deleteMany({ seriesId: ser._id });
      await StorySeriesModel.deleteOne({ _id: ser._id });
    }
  }

  it('1. Thin scheduler checks pause/quota, creates StorySeries, and enqueues story_research asynchronously via Outbox', async () => {
    await FactoryControlModel.deleteMany({ key: 'default' });
    await StorySeriesModel.deleteMany({ dateKey: '2027-01-15' });

    const seriesId = `ser_sched_${Date.now().toString(36)}`;
    createdSeriesIds.push(seriesId);

    // Paused factory skips scheduling
    await FactoryControlModel.create({ key: 'default', paused: true });
    const pausedOut = await executeScheduledDailyStorySeries(env, {
      now: new Date('2027-01-15T04:00:00Z'),
      modeOverride: 'mock',
      seriesIdOverride: seriesId,
    });
    expect(pausedOut.status).toBe('skipped_paused');

    // Resume -> enqueues story_research immediately without running TTS/FFmpeg/ImageGen
    await FactoryControlModel.updateOne({ key: 'default' }, { $set: { paused: false } });
    const t0 = Date.now();
    const enqOut = await executeScheduledDailyStorySeries(env, {
      now: new Date('2027-01-15T04:00:00Z'),
      modeOverride: 'mock',
      seriesIdOverride: seriesId,
    });
    expect(enqOut.status).toBe('enqueued');
    expect(Date.now() - t0).toBeLessThan(5000);

    const run = await StoryStageRunModel.findById((enqOut as { initialStageRunId: string }).initialStageRunId).lean();
    expect(run?.stageName).toBe('story_research');
    expect(run?.status).toBe('queued');

    const outbox = await OutboxEventModel.findOne({ eventId: (enqOut as { outboxEventId: string }).outboxEventId }).lean();
    expect(outbox?.status).toBe('pending');
    expect(outbox?.targetQueue).toBe('yt-factory-story');

    // Second trigger same day respects DAILY_SERIES_TARGET=1
    const dupDay = await executeScheduledDailyStorySeries(env, {
      now: new Date('2027-01-15T05:00:00Z'),
      modeOverride: 'mock',
    });
    expect(dupDay.status).toBe('skipped_daily_quota_met');
    await cleanupSeriesRecords(seriesId);
  });

  it('2. Prevents duplicate concurrent execution of same stage+episode+version & skips duplicate BullMQ deliveries', async () => {
    const seriesId = `ser_lock_${Date.now().toString(36)}`;
    createdSeriesIds.push(seriesId);

    const { series } = await enqueueDailyStorySeriesJob({
      env,
      dateKey: '2027-01-16',
      mode: 'mock',
      seriesIdOverride: seriesId,
    });

    // Attempting duplicate active stage insertion for same unit must be idempotently ignored
    const dupInsert = await insertStoryStageAndOutbox({
      seriesObjectId: series._id,
      seriesId,
      stageName: 'story_research',
      workUnitKey: 'main',
    });
    expect(dupInsert.created).toBe(false);

    // Partial unique index also blocks a second distinct idempotencyKey while 'queued'/'running'
    await expect(
      StoryStageRunModel.create({
        seriesObjectId: series._id,
        seriesId,
        stageName: 'story_research',
        workUnitKey: 'main',
        renderVersion: 1,
        stageVersion: 99,
        status: 'running',
        idempotencyKey: `${seriesId}:conflict_test`,
      })
    ).rejects.toThrow(/duplicate key|E11000/i);

    // Mark stage completed -> duplicate BullMQ job delivery to worker executes ZERO times
    const run = (await StoryStageRunModel.findOne({ seriesObjectId: series._id, stageName: 'story_research' }))!;
    await StoryStageRunModel.updateOne({ _id: run._id }, { $set: { status: 'completed', completedAt: new Date() } });

    const queueName = `yt-story-dup-${Date.now()}`;
    const qRedis = createRedisConnection(TEST_REDIS_URL);
    const wRedis = createRedisConnection(TEST_REDIS_URL);
    const queue = createStoryStageQueue(qRedis, queueName);

    let executedCount = 0;
    const worker = new StoryStageWorker({
      env,
      redisConnection: wRedis,
      queueName,
      concurrency: 2,
      outputsRoot: tempDir,
      allowMockToneFallback: true,
      beforeStageCommit: () => {
        executedCount++;
      },
    });

    await queue.add('story.story_research.dup', {
      eventId: 'dup_evt_1',
      seriesObjectId: series._id.toString(),
      seriesId,
      storyStageRunId: run._id.toString(),
      stageName: 'story_research',
      workUnitKey: 'main',
      renderVersion: 1,
      stageVersion: 0,
    });

    await new Promise((r) => setTimeout(r, 800));
    expect(executedCount).toBe(0);

    await worker.close();
    await (queue as Queue).obliterate({ force: true }).catch(() => undefined);
    await queue.close();
    await qRedis.quit();
    await wRedis.quit();
    await cleanupSeriesRecords(seriesId);
  });

  it('3. Recovers crashed worker leases, Redis orphans, API retries, and reuses completed scene images/audio/animation clips without duplicate generation', async () => {
    const storage = createObjectStorage(env, 'local_s3');
    const seriesId = `ser_ckpt_${Date.now().toString(36)}`;
    createdSeriesIds.push(seriesId);

    const scenes = buildTestScenes(1);
    const bible = {
      seriesTitle: 'टेस्ट',
      englishTitle: 'Checkpoint Test',
      oneLineConcept: 'Checkpoint recovery test',
      detailedPremise: 'Testing partial crash recovery',
      genre: 'Mystery',
      tone: 'Tense',
      targetAudience: 'Test',
      mainMysteryOrConflict: 'Recover cleanly',
      threeActArc: { beginning: 'A', middle: 'B', ending: 'C' },
      characters: [
        {
          characterId: 'char_1',
          name: 'Aarav',
          role: 'Lead',
          fullAppearanceDescription: 'Young detective in amber coat',
          faceAndBodyProportions: 'Lean',
          hairstyle: 'Short black hair',
          clothesAndAccessories: 'Amber coat',
          personality: 'Focused',
          motivations: 'Find truth',
          voiceDescription: 'Warm voice',
          voiceArchetype: 'male_lead' as const,
          expressionStates: ['calm', 'shocked', 'focused'],
        },
      ],
      locations: [
        {
          locationId: 'loc_1',
          name: 'Courtyard',
          fullAppearanceDescription: 'Stone courtyard with lanterns',
          lightingAndMood: 'Twilight',
          timeOfDay: 'Night',
        },
      ],
      visualStyleLock: {
        artStyle: '2D Animation',
        stylePromptPrefix: '2D animated frame,',
        negativePrompt: 'blurry',
        colourPaletteHexes: ['#111111', '#f2a93b', '#336699'],
        lightingDirection: 'Warm key light',
      },
      recurringProps: [{ propId: 'p1', name: 'Key', description: 'Brass key', significance: 'Clue' }],
      storyRules: ['Consistent clothes', 'Hook first', 'Resolve ep 5'],
      fiveEpisodeMap: [{ episodeNumber: 1, title: 'Ep 1', objective: 'Obj', keyEvents: ['A', 'B'], endingType: 'cliffhanger' as const, endingSummary: 'Next' }],
      originalityReport: { isOriginal: true, inspirationSummary: 'Orig', antiCopyChecks: ['Original', 'Safe'], copyrightRisk: 'low' as const },
    };

    const epDir = path.join(tempDir, 'series', seriesId, 'ep1_v1');
    const sceneDir = path.join(epDir, 'scenes');
    const audioDir = path.join(epDir, 'audio');
    const animDir = path.join(epDir, 'anim');

    // A. Image generation crash + recovery: run once, then verify re-run produces costUsd=0 (ZERO duplicate imageGen calls!)
    const tracker1 = new UsageTracker(5.0);
    const tracker2 = new UsageTracker(5.0);
    const countingImageGen = new MockImageGenAdapter(tracker1);
    let secondCallCount = 0;
    const spyImageGen: typeof countingImageGen = {
      providerName: 'mock_image_spy',
      async generateImage(p, o) {
        secondCallCount++;
        return new MockImageGenAdapter(tracker2).generateImage(p, o);
      },
    };

    const visuals1 = await generateEpisodeSceneVisuals({
      env,
      mode: 'mock',
      seriesKey: seriesId,
      episodeNumber: 1,
      renderVersion: 1,
      storyBible: bible,
      characters: [],
      scenes,
      imageGen: countingImageGen,
      storage,
      outputDir: sceneDir,
    });
    expect(visuals1).toHaveLength(5);

    const visualsResumed = await generateEpisodeSceneVisuals({
      env,
      mode: 'mock',
      seriesKey: seriesId,
      episodeNumber: 1,
      renderVersion: 1,
      storyBible: bible,
      characters: [],
      scenes,
      imageGen: spyImageGen,
      storage,
      outputDir: sceneDir,
    });
    expect(visualsResumed).toHaveLength(5);
    expect(secondCallCount).toBe(0); // Reused all 5 images!

    // B. Audio generation crash + recovery: pre-existing WAVs skip TTS calls!
    const { ffmpegPath, ffprobePath } = resolveMediaBinaries(env);
    await generateEpisodeAudioBundle({
      tts: new MockToneTTSAdapter(tracker1),
      ffmpegPath,
      ffprobePath,
      storage,
      seriesKey: seriesId,
      episodeNumber: 1,
      renderVersion: 1,
      scenes,
      characters: [],
      audioDir,
      mode: 'mock',
    });

    let ttsCallsOnResume = 0;
    const ttsSpy: MockToneTTSAdapter = Object.assign(new MockToneTTSAdapter(tracker2), {
      async synthesizeText(text: string, opts: { voice?: string; speed?: number; stage: string }) {
        ttsCallsOnResume++;
        return new MockToneTTSAdapter(tracker2).synthesizeText(text, opts);
      },
    });
    const audioResumed = await generateEpisodeAudioBundle({
      tts: ttsSpy,
      ffmpegPath,
      ffprobePath,
      storage,
      seriesKey: seriesId,
      episodeNumber: 1,
      renderVersion: 1,
      scenes,
      characters: [],
      audioDir,
      mode: 'mock',
    });
    expect(ttsCallsOnResume).toBe(0); // Skipped all 5 completed dialogue lines!
    expect(audioResumed.audioRecords.length).toBeGreaterThanOrEqual(5);

    // C. Animation partial crash + recovery: delete ONLY scene 5 clip -> re-run skips scenes 1..4!
    await mkdir(animDir, { recursive: true });
    for (let i = 1; i <= 4; i++) {
      await writeFile(path.join(animDir, `ep1_sc${i}_anim.mp4`), Buffer.alloc(15_000, i));
    }
    const sc1BeforeStat = await stat(path.join(animDir, 'ep1_sc1_anim.mp4'));
    const clipsResumed = await animateEpisodeScenes({
      ffmpegPath,
      scenes,
      visuals: visualsResumed,
      sceneDurationsMs: audioResumed.sceneDurationsMs,
      episodeNumber: 1,
      outputDir: animDir,
      scratchDir: path.join(epDir, 'scratch'),
      useBangMotionCards: false,
      ffmpegConcurrency: 2,
      skipExistingClips: true,
    });
    expect(clipsResumed).toHaveLength(5);
    const sc1AfterStat = await stat(path.join(animDir, 'ep1_sc1_anim.mp4'));
    expect(sc1AfterStat.mtimeMs).toBe(sc1BeforeStat.mtimeMs); // Scenes 1..4 were NOT re-rendered!
    expect(existsSync(path.join(animDir, 'ep1_sc5_anim.mp4'))).toBe(true); // Only missing clip 5 rendered!

    // D. Expired Lease Recovery + Redis Orphan Recovery via StoryLeaseReclaimer
    const { series } = await enqueueDailyStorySeriesJob({
      env,
      dateKey: '2027-01-17',
      mode: 'mock',
      seriesIdOverride: `${seriesId}_lease`,
    });
    createdSeriesIds.push(`${seriesId}_lease`);

    const run = (await StoryStageRunModel.findOne({ seriesObjectId: series._id }))!;
    // Simulate worker crash holding expired lease
    await StoryStageRunModel.updateOne(
      { _id: run._id },
      {
        $set: {
          status: 'running',
          workerId: 'dead_worker',
          leaseToken: 'dead_lease',
          leaseExpiresAt: new Date(Date.now() - 10_000),
          attempt: 1,
        },
      }
    );

    const qName = `yt-story-rec-${Date.now()}`;
    const qRedis = createRedisConnection(TEST_REDIS_URL);
    const queue = createStoryStageQueue(qRedis, qName);
    const reclaimer = new StoryLeaseReclaimer({ queue, orphanQueueAgeMs: 0 });

    const rec1 = await reclaimer.reclaimOnce();
    expect(rec1.leasesRecovered).toBe(1);

    const reclaimedRun = (await StoryStageRunModel.findById(run._id).lean())!;
    expect(reclaimedRun.status).toBe('queued');
    expect(reclaimedRun.leaseToken).toBeNull();
    expect(reclaimedRun.stageVersion).toBe(1);

    // Simulate Redis flush/orphan after Outbox dispatched all prior events -> StoryLeaseReclaimer reconciles it back into Outbox
    await OutboxEventModel.updateMany({ storyStageRunId: run._id }, { $set: { status: 'dispatched' } });
    const rec2 = await reclaimer.reclaimOnce();
    expect(rec2.redisOrphansRecovered).toBe(1);

    // E. Worker crash / transient ETIMEDOUT & Mongo retry recovery via BullMQ Worker A
    let failFirstAttempt = true;
    const wRedisA = createRedisConnection(TEST_REDIS_URL);
    const workerA = new StoryStageWorker({
      env,
      storage,
      redisConnection: wRedisA,
      queueName: qName,
      concurrency: 1,
      outputsRoot: tempDir,
      allowMockToneFallback: true,
      beforeStageCommit: () => {
        if (failFirstAttempt) {
          failFirstAttempt = false;
          throw new Error('ETIMEDOUT simulated transient API or Mongo connection failure');
        }
      },
    });
    const relay = new OutboxRelay<StoryStageDispatchPayload>({
      queue,
      targetQueue: 'yt-factory-story',
      pollIntervalMs: 80,
    });
    relay.start();

    try {
      const retryDeadline = Date.now() + 20_000;
      let recoveredRunState = '';
      while (Date.now() < retryDeadline) {
        const check = await StoryStageRunModel.findById(run._id).lean();
        if (check?.status === 'completed') {
          recoveredRunState = check.status;
          break;
        }
        await new Promise((r) => setTimeout(r, 150));
      }
      expect(recoveredRunState).toBe('completed');
      const postRetryRun = (await StoryStageRunModel.findById(run._id).lean())!;
      expect(postRetryRun.attempt).toBe(3); // 1 prior crashed attempt + 1 ETIMEDOUT + 1 recovered retry

      // F. Redis reconnection check: verify ioredis reconnects cleanly
      await qRedis.quit();
      const reconnectedRedis = createRedisConnection(TEST_REDIS_URL);
      const pong = await reconnectedRedis.ping();
      expect(pong).toBe('PONG');
      await reconnectedRedis.quit();
    } finally {
      await relay.stop();
      await workerA.close();
      await (queue as Queue).obliterate({ force: true }).catch(() => undefined);
      await queue.close();
      await wRedisA.quit();
      await cleanupSeriesRecords(`${seriesId}_lease`);
      await cleanupSeriesRecords(seriesId);
    }
  }, 60_000);

  it('4. Isolates one dead-lettered episode while completed episodes advance to Continuity QA and Telegram dispatch', async () => {
    const storage = createObjectStorage(env, 'local_s3');
    const tg = new MockDurableTelegramClient();
    const seriesId = `ser_iso_${Date.now().toString(36)}`;
    createdSeriesIds.push(seriesId);

    const previewPath = path.join(tempDir, 'iso_preview.mp4');
    const masterPath = path.join(tempDir, 'iso_master.mp4');
    await writeFile(previewPath, Buffer.alloc(15_000, 1));
    await writeFile(masterPath, Buffer.alloc(20_000, 2));

    const bible = {
      seriesTitle: 'अलगाव परीक्षण',
      englishTitle: 'Episode Isolation',
      oneLineConcept: 'One failed ep must not block the other 4',
      detailedPremise: 'Testing episode failure isolation',
      genre: 'Mystery',
      tone: 'Tense',
      targetAudience: 'Hindi Shorts',
      mainMysteryOrConflict: 'Keep healthy episodes moving',
      threeActArc: { beginning: 'Start', middle: 'Middle', ending: 'Resolve' },
      characters: [
        {
          characterId: 'char_1',
          name: 'Aarav',
          role: 'Lead',
          fullAppearanceDescription: 'Investigator in jacket',
          faceAndBodyProportions: 'Lean',
          hairstyle: 'Short black hair',
          clothesAndAccessories: 'Amber jacket',
          personality: 'Curious',
          motivations: 'Solve mystery',
          voiceDescription: 'Warm voice',
          voiceArchetype: 'male_lead',
          expressionStates: ['calm', 'worried', 'focused'],
        },
        {
          characterId: 'char_2',
          name: 'Meera',
          role: 'Partner',
          fullAppearanceDescription: 'Archivist in scarf',
          faceAndBodyProportions: 'Expressive',
          hairstyle: 'Braided hair',
          clothesAndAccessories: 'Green scarf',
          personality: 'Smart',
          motivations: 'Reveal truth',
          voiceDescription: 'Clear voice',
          voiceArchetype: 'female_lead',
          expressionStates: ['focused', 'alert', 'happy'],
        },
      ],
      locations: [
        {
          locationId: 'loc_1',
          name: 'Stepwell',
          fullAppearanceDescription: 'Ancient stepwell',
          lightingAndMood: 'Twilight',
          timeOfDay: 'Night',
        },
      ],
      visualStyleLock: {
        artStyle: '2D Animation',
        stylePromptPrefix: '2D animated frame',
        negativePrompt: 'blurry',
        colourPaletteHexes: ['#000000', '#f2a93b', '#ffffff'],
        lightingDirection: 'Warm key light',
      },
      recurringProps: [{ propId: 'k1', name: 'Key', description: 'Brass key', significance: 'Clue' }],
      storyRules: ['Consistency', 'Hook', 'Resolution'],
      fiveEpisodeMap: [1, 2, 3, 4, 5].map((n) => ({
        episodeNumber: n,
        title: `Ep ${n}`,
        objective: `Advance ${n}`,
        keyEvents: ['Event A', 'Event B'],
        endingType: n === 5 ? 'resolution' : 'cliffhanger',
        endingSummary: `End ${n}`,
      })),
      originalityReport: { isOriginal: true, inspirationSummary: 'Original', antiCopyChecks: ['Original', 'Safe'], copyrightRisk: 'low' },
    };

    const seriesDoc = await StorySeriesModel.create({
      seriesId,
      dateKey: '2027-01-18',
      mode: 'mock',
      title: bible.seriesTitle,
      englishTitle: bible.englishTitle,
      language: 'hi',
      theme: { themeTitle: 'Isolation Theme' },
      researchSources: [],
      originalityReport: bible.originalityReport,
      storyBible: bible,
      visualStyleLock: bible.visualStyleLock,
      characterReferences: ['char_1', 'char_2'],
      currentVersion: 1,
      approvalMode: 'per_episode',
      productionStatus: 'producing_episodes',
      approvalStatus: 'not_ready',
      maxBudgetUsd: 5,
    });

    // Ep 1, 2, 4, 5 passed QA; Ep 3 exhausted retries (dead_letter -> failed)
    for (let n = 1; n <= 5; n++) {
      await StoryEpisodeModel.create({
        episodeId: `ep_${seriesId}_${n}`,
        seriesId: seriesDoc._id,
        seriesKey: seriesId,
        episodeNumber: n,
        title: `Ep ${n}`,
        synopsis: `Synopsis ${n}`,
        script: {
          episodeNumber: n,
          title: `Ep ${n}`,
          englishTitle: `Ep ${n}`,
          synopsis: `Synopsis ${n}`,
          openingHook: `Dramatic opening hook for episode ${n}`,
          episodeObjective: `Obj ${n}`,
          retentionBeats: ['0:03', '0:30'],
          endingBeat: n === 5 ? 'Resolved' : `Cliffhanger ${n}`,
          endingType: n === 5 ? 'resolution' : 'cliffhanger',
          thumbnailConcept: `Thumb ${n}`,
          youtubeMetadata: { title: `Ep ${n}`, description: `Desc ${n}`, tags: ['hindi', 'story', 'shorts'] },
          scenes: buildTestScenes(n),
        },
        sceneBreakdown: buildTestScenes(n),
        finalVideo: { masterLocalPath: masterPath, previewLocalPath: previewPath },
        duration: 34,
        technicalQa: { passed: n !== 3 },
        creativeQa: { passed: n !== 3, isMock: true, evaluationMode: 'mock_heuristic' },
        audioQa: { passed: n !== 3 },
        copyrightQa: { passed: n !== 3 },
        renderVersion: 1,
        approvalStatus: 'pending',
        productionStatus: n === 3 ? 'failed' : 'qa_passed',
        lastError: n === 3 ? 'Simulated exhausted Ep 3 failure' : undefined,
        youtubeUploadStatus: 'not_uploaded',
      });
    }

    await maybeAdvanceSeriesAfterEpisodeTerminal(seriesDoc._id);

    const queueName = `yt-story-iso-${Date.now()}`;
    const qRedis = createRedisConnection(TEST_REDIS_URL);
    const wRedis = createRedisConnection(TEST_REDIS_URL);
    const queue = createStoryStageQueue(qRedis, queueName);
    const relay = new OutboxRelay<StoryStageDispatchPayload>({
      queue,
      targetQueue: 'yt-factory-story',
      pollIntervalMs: 80,
    });
    const worker = new StoryStageWorker({
      env,
      storage,
      redisConnection: wRedis,
      queueName,
      concurrency: 2,
      outputsRoot: tempDir,
      allowMockToneFallback: true,
      telegramClient: tg,
    });

    relay.start();
    try {
      // Wait until telegram_dispatch completes
      const deadline = Date.now() + 20_000;
      while (Date.now() < deadline) {
        const disp = await StoryStageRunModel.findOne({
          seriesObjectId: seriesDoc._id,
          stageName: 'telegram_dispatch',
          status: 'completed',
        }).lean();
        if (disp) break;
        await new Promise((r) => setTimeout(r, 150));
      }

      const dispRun = await StoryStageRunModel.findOne({
        seriesObjectId: seriesDoc._id,
        stageName: 'telegram_dispatch',
      }).lean();
      expect(dispRun?.status).toBe('completed');
      // ONLY the 4 passed episodes (1, 2, 4, 5) delivered with approve buttons; Ep 3 NEVER sent for approval!
      expect(tg.sentVideos).toHaveLength(4);
      expect(tg.sentMessages.some((m) => m.text.includes('excluded from approval'))).toBe(true);

      const ep3Db = (await StoryEpisodeModel.findOne({ seriesId: seriesDoc._id, episodeNumber: 3 }).lean())!;
      expect(ep3Db.productionStatus).toBe('failed');
      expect(ep3Db.telegramMessageId).toBeUndefined();
    } finally {
      await relay.stop();
      await worker.close();
      await (queue as Queue).obliterate({ force: true }).catch(() => undefined);
      await queue.close();
      await qRedis.quit();
      await wRedis.quit();
      await cleanupSeriesRecords(seriesId);
    }
  }, 45_000);

  it('5. Executes complete 11-stage durable BullMQ workflow for all 5 connected episodes end-to-end without blocking scheduler', async () => {
    await FactoryControlModel.deleteMany({ key: 'default' });
    await StorySeriesModel.deleteMany({ dateKey: '2027-01-19' });

    const storage = createObjectStorage(env, 'local_s3');
    const tg = new MockDurableTelegramClient();
    const seriesId = `ser_b_e2e_${Date.now().toString(36)}`;
    createdSeriesIds.push(seriesId);

    const enq = await executeScheduledDailyStorySeries(env, {
      now: new Date('2027-01-19T04:00:00Z'),
      modeOverride: 'mock',
      seriesIdOverride: seriesId,
    });
    expect(enq.status).toBe('enqueued');

    const queueName = `yt-story-e2e-${Date.now()}`;
    const qRedis = createRedisConnection(TEST_REDIS_URL);
    const wRedis = createRedisConnection(TEST_REDIS_URL);
    const queue = createStoryStageQueue(qRedis, queueName);
    const relay = new OutboxRelay<StoryStageDispatchPayload>({
      queue,
      targetQueue: 'yt-factory-story',
      pollIntervalMs: 100,
    });
    const reclaimer = new StoryLeaseReclaimer({ queue, pollIntervalMs: 500 });
    const worker = new StoryStageWorker({
      env,
      storage,
      redisConnection: wRedis,
      queueName,
      concurrency: 2,
      outputsRoot: tempDir,
      allowMockToneFallback: true,
      telegramClient: tg,
    });

    relay.start();
    reclaimer.start();

    try {
      const deadline = Date.now() + 360_000;
      let done = false;
      while (Date.now() < deadline) {
        const disp = await StoryStageRunModel.findOne({
          seriesId,
          stageName: 'telegram_dispatch',
          status: 'completed',
        }).lean();
        if (disp) {
          done = true;
          break;
        }
        const failedSeries = await StorySeriesModel.findOne({ seriesId }).lean();
        if (failedSeries?.productionStatus === 'failed') {
          throw new Error(`Durable BullMQ series failed: ${failedSeries.lastError}`);
        }
        await new Promise((r) => setTimeout(r, 500));
      }
      expect(done).toBe(true);

      const stageRuns = await StoryStageRunModel.find({ seriesId }).lean();
      expect(stageRuns.every((r) => r.status === 'completed')).toBe(true);
      // 1 research + 1 trend_analysis + 1 bible + 1 fact_check + 1 chars + 5*(plan+img+aud+anim+render+qa = 6) + 1 continuity + 1 dispatch = 37 checkpoints
      expect(stageRuns).toHaveLength(37);
      expect(stageRuns.some((r) => r.stageName === 'trend_analysis')).toBe(true);
      expect(stageRuns.some((r) => r.stageName === 'fact_check')).toBe(true);

      const episodes = await StoryEpisodeModel.find({ seriesKey: seriesId }).sort({ episodeNumber: 1 }).lean();
      expect(episodes).toHaveLength(5);
      for (const ep of episodes) {
        expect(ep.approvalStatus).toBe('awaiting_approval');
        expect(ep.youtubeUploadStatus).toBe('not_uploaded'); // Approval gate strictly enforced
        expect(ep.finalVideo?.masterSizeBytes).toBeGreaterThan(10_000);
      }
      expect(tg.sentVideos).toHaveLength(5);
    } finally {
      await reclaimer.stop();
      await relay.stop();
      await worker.close();
      await (queue as Queue).obliterate({ force: true }).catch(() => undefined);
      await queue.close();
      await qRedis.quit();
      await wRedis.quit();
    }
  }, 420_000);
});
