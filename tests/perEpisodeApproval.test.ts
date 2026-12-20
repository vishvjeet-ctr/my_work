import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { loadEnv } from '../src/config/env.js';
import { connectMongo, disconnectMongo } from '../src/db/connection.js';
import {
  CharacterAssetModel,
  StoryEpisodeModel,
  StorySeriesModel,
  TelegramProcessedUpdateModel,
} from '../src/db/models/index.js';
import { createObjectStorage } from '../src/storage/factory.js';
import { regenerateStoryTarget } from '../src/story/seriesOrchestrator.js';
import {
  InlineKeyboardButton,
  TelegramClient,
  TelegramSendResult,
  WebhookInfo,
} from '../src/telegram/telegramClient.js';
import { handleTelegramUpdate } from '../src/telegram/telegramCommands.js';
import { sendStorySeriesReviewToTelegram } from '../src/telegram/telegramSeries.js';
import {
  publishApprovedEpisodeToYouTube,
  YouTubeUploadAdapter,
} from '../src/youtube/youtubeUploader.js';

const TEST_MONGO_URI =
  process.env.TEST_MONGODB_URI ?? 'mongodb://127.0.0.1:27017/yt_factory_test?replicaSet=rs0';

class MockPerEpisodeTelegramClient implements TelegramClient {
  public sentMessages: Array<{ chatId: string; text: string; messageId: number; inlineKeyboard?: InlineKeyboardButton[][] }> = [];
  public sentVideos: Array<{
    chatId: string;
    videoPath?: string;
    caption: string;
    messageId: number;
    inlineKeyboard?: InlineKeyboardButton[][];
  }> = [];
  public editedCaptions: Array<{ messageId: number; caption: string; buttons: number }> = [];
  public editedTexts: Array<{ messageId: number; text: string; buttons: number }> = [];
  public callbackAnswers: Array<{ id: string; text?: string; showAlert?: boolean }> = [];
  private seq = 1000;

  async sendMessage(params: {
    chatId: string;
    text: string;
    inlineKeyboard?: InlineKeyboardButton[][];
  }): Promise<TelegramSendResult> {
    const messageId = ++this.seq;
    this.sentMessages.push({
      chatId: params.chatId,
      text: params.text,
      messageId,
      inlineKeyboard: params.inlineKeyboard,
    });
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

  async answerCallbackQuery(id: string, text?: string, showAlert?: boolean): Promise<void> {
    this.callbackAnswers.push({ id, text, showAlert });
  }
  async editMessageReplyMarkup(): Promise<void> {}
  async editMessageText(params: {
    messageId: number;
    text: string;
    inlineKeyboard?: InlineKeyboardButton[][];
  }): Promise<void> {
    const buttons = (params.inlineKeyboard ?? []).reduce((s, r) => s + r.length, 0);
    this.editedTexts.push({ messageId: params.messageId, text: params.text, buttons });
  }
  async editMessageCaption(params: {
    messageId: number;
    caption: string;
    inlineKeyboard?: InlineKeyboardButton[][];
  }): Promise<void> {
    const buttons = (params.inlineKeyboard ?? []).reduce((s, r) => s + r.length, 0);
    this.editedCaptions.push({ messageId: params.messageId, caption: params.caption, buttons });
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
    return { id: 928048, username: 'story_per_ep_test_bot' };
  }
}

class MockPerEpisodeYouTubeUploader implements YouTubeUploadAdapter {
  public uploads: Array<{ title: string; publishAtIso: string; videoId: string }> = [];
  public failTitleMatchOnce?: string;
  private seq = 1;

  async uploadPrivateAndSchedule(params: {
    videoPath: string;
    title: string;
    description: string;
    tags: string[];
    publishAtIso: string;
  }) {
    if (this.failTitleMatchOnce && params.title.includes(this.failTitleMatchOnce)) {
      this.failTitleMatchOnce = undefined;
      throw new Error('Simulated YouTube 503 during independent episode upload');
    }
    const videoId = `yt_ep_${Date.now()}_${this.seq++}`;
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

function buildSeedScenes(epNumber: number) {
  return Array.from({ length: 5 }, (_, sIdx) => ({
    sceneId: `ep${epNumber}_sc${sIdx + 1}`,
    sceneIndex: sIdx,
    durationTargetSec: 7,
    locationId: 'loc_baoli',
    characterIds: ['char_aarav', 'char_meera'],
    shotType: sIdx === 0 ? 'wide_establishing' : 'medium',
    cameraAngle: 'eye_level',
    cameraMovement: sIdx % 2 === 0 ? 'pan_right' : 'tilt_up',
    action: `Ep ${epNumber} scene ${sIdx + 1} investigative beat`,
    emotion: 'curious',
    backgroundDescription: 'Rain-slicked ancient stone stepwell at twilight with warm lantern reflections',
    foregroundElements: 'Mist and carved pillars',
    visualPrompt: `2D animated Indian mystery scene Ep ${epNumber} shot ${sIdx + 1}`,
    useBangMotionCard: false,
    motionNotes: 'Layered foreground pan with mist drift',
    transitionType: 'crossfade',
    lightingAtmosphere: 'rain',
    musicCue: epNumber === 5 && sIdx >= 3 ? 'resolution_warm' : 'mystery_tension',
    sfxCues: sIdx === 0 ? ['rain_ambience'] : ['footsteps'],
    dialogueLines: [
      {
        speakerId: sIdx % 2 === 0 ? 'char_aarav' : 'char_meera',
        speakerName: sIdx % 2 === 0 ? 'Aarav' : 'Meera',
        voiceArchetype: sIdx % 2 === 0 ? 'male_lead' : 'female_lead',
        textHindi: `कड़ी ${epNumber} दृश्य ${sIdx + 1} में रहस्य और गहराता है।`,
        phoneticTextForTts: `Kadi ${epNumber} drishya ${sIdx + 1} mein rahasya aur gehrata hai.`,
        emotion: 'tense',
        subtitleText: `कड़ी ${epNumber} दृश्य ${sIdx + 1} में रहस्य और गहराता है।`,
      },
    ],
  }));
}

describe('Phase A — Independent Per-Episode Approval, Regeneration & Sequential YouTube Publishing', () => {
  const env = loadEnv({
    PIPELINE_MODE: 'mock',
    MONGODB_URI: TEST_MONGO_URI,
    STORAGE_PROVIDER: 'local_s3',
    KOKORO_CACHE_DIR: './tmp-story-test-no-kokoro',
    CONTENT_MODE: 'animated_story_series',
    EPISODES_PER_SERIES: '5',
    EPISODE_MIN_DURATION_SEC: '30',
    EPISODE_TARGET_DURATION_SEC: '35',
    EPISODE_MAX_DURATION_SEC: '60',
    SERIES_TIMEZONE: 'Asia/Kolkata',
    SERIES_RELEASE_TIME: '09:00',
    SERIES_RELEASE_INTERVAL_DAYS: '1',
    TELEGRAM_BOT_TOKEN: '123456:TEST_PER_EP_TOKEN_1234567890abcd',
    TELEGRAM_ADMIN_CHAT_ID: '888002',
    TELEGRAM_WEBHOOK_SECRET: 'sec_per_ep_secret_12345',
    YOUTUBE_AUTO_PUBLISH_AFTER_APPROVAL: 'true',
  });

  const createdSeriesIds: string[] = [];
  let tempDir = '';

  beforeAll(async () => {
    tempDir = await mkdtemp(path.join(os.tmpdir(), 'yt-per-ep-'));
    await connectMongo(TEST_MONGO_URI);
  });

  afterAll(async () => {
    for (const sid of createdSeriesIds) {
      const ser = await StorySeriesModel.findOne({ seriesId: sid }).lean();
      if (ser) {
        await StoryEpisodeModel.deleteMany({ seriesId: ser._id });
        await CharacterAssetModel.deleteMany({ seriesId: ser._id });
        await StorySeriesModel.deleteOne({ _id: ser._id });
      }
      await rm(path.resolve('outputs', 'series', sid), { recursive: true, force: true }).catch(() => undefined);
    }
    await TelegramProcessedUpdateModel.deleteMany({ updateId: { $gte: 9000, $lte: 9200 } });
    await disconnectMongo();
    await rm(tempDir, { recursive: true, force: true }).catch(() => undefined);
  });

  it('defaults SERIES_APPROVAL_MODE to per_episode and enforces independent atomic approvals, isolation during regen, and sequential publishing only of approved episodes', async () => {
    expect(env.SERIES_APPROVAL_MODE).toBe('per_episode');

    const storage = createObjectStorage(env, 'local_s3');
    await storage.ensureBucket();
    const tg = new MockPerEpisodeTelegramClient();
    const yt = new MockPerEpisodeYouTubeUploader();

    const seriesId = `ser_perep_${Date.now().toString(36)}`;
    createdSeriesIds.push(seriesId);

    const previewPath = path.join(tempDir, 'preview.mp4');
    const masterPath = path.join(tempDir, 'master.mp4');
    const refPng = path.join(tempDir, 'ref.png');
    await writeFile(previewPath, Buffer.alloc(16_000, 1));
    await writeFile(masterPath, Buffer.alloc(24_000, 2));
    await writeFile(
      refPng,
      Buffer.from(
        'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+X2S0AAAAASUVORK5CYII=',
        'base64'
      )
    );

    const storyBible = {
      seriesTitle: 'रहस्यमयी घड़ी',
      englishTitle: 'The Secret Clock',
      oneLineConcept: 'Five connected clues hidden inside an old brass pocket watch.',
      detailedPremise: 'Aarav and Meera trace five nightly chimes across a hill town.',
      genre: 'Mystery',
      tone: 'Atmospheric suspense',
      targetAudience: 'Hindi Shorts story viewers',
      mainMysteryOrConflict: 'Who rewinds the silent tower clock every midnight?',
      threeActArc: {
        beginning: 'Aarav finds a ticking key in Ep 1.',
        middle: 'Meera uncovers hidden letters in Ep 2-4.',
        ending: 'The clockmaker truth resolves in Ep 5.',
      },
      characters: [
        {
          characterId: 'char_aarav',
          name: 'Aarav',
          role: 'Protagonist',
          fullAppearanceDescription: 'Young South Asian investigator in mustard jacket',
          faceAndBodyProportions: 'Lean animated build',
          hairstyle: 'Wavy dark hair',
          clothesAndAccessories: 'Mustard jacket and brass compass',
          personality: 'Curious and persistent',
          motivations: 'Find his missing grandfather',
          voiceDescription: 'Warm Hindi male lead voice',
          voiceArchetype: 'male_lead',
          expressionStates: ['curious', 'determined', 'shocked'],
        },
        {
          characterId: 'char_meera',
          name: 'Meera',
          role: 'Partner',
          fullAppearanceDescription: 'Young archivist in emerald scarf',
          faceAndBodyProportions: 'Expressive animated proportions',
          hairstyle: 'Braided hair',
          clothesAndAccessories: 'Emerald scarf and satchel',
          personality: 'Sharp and observant',
          motivations: 'Protect town archives',
          voiceDescription: 'Clear expressive female voice',
          voiceArchetype: 'female_lead',
          expressionStates: ['focused', 'worried', 'relieved'],
        },
      ],
      locations: [
        {
          locationId: 'loc_baoli',
          name: 'Old Stepwell',
          fullAppearanceDescription: 'Carved stone arches with warm oil lanterns',
          lightingAndMood: 'Twilight mist',
          timeOfDay: 'Night',
        },
      ],
      visualStyleLock: {
        artStyle: '2D cinematic animated illustration',
        stylePromptPrefix: 'Clean cel-shaded 2D animated mystery illustration,',
        negativePrompt: 'photorealistic, blurry, deformed face',
        colourPaletteHexes: ['#0d1b2a', '#f2a93b', '#2a9d8f'],
        lightingDirection: 'Warm key light against cool twilight',
      },
      recurringProps: [
        {
          propId: 'prop_watch',
          name: 'Brass Watch',
          description: 'Engraved heirloom pocket watch',
          significance: 'Tracks every episode clue',
        },
      ],
      storyRules: ['Always protect identity', 'Maintain costume consistency', 'End Ep 1-4 on cliffhangers'],
      fiveEpisodeMap: [1, 2, 3, 4, 5].map((n) => ({
        episodeNumber: n,
        title: `Episode ${n} Title`,
        objective: `Advance mystery stage ${n}`,
        keyEvents: [`Clue ${n} discovered`, `Reveal ${n}`],
        endingType: n === 5 ? 'resolution' : 'cliffhanger',
        endingSummary: n === 5 ? 'Full mystery resolved' : `Cliffhanger after clue ${n}`,
      })),
      originalityReport: {
        isOriginal: true,
        inspirationSummary: 'Original test concept',
        antiCopyChecks: ['No copyrighted IP', 'No real person allegations'],
        copyrightRisk: 'low',
      },
    };

    const seriesDoc = await StorySeriesModel.create({
      seriesId,
      dateKey: '2026-12-17',
      mode: 'mock',
      title: storyBible.seriesTitle,
      englishTitle: storyBible.englishTitle,
      language: 'hi',
      theme: { domain: 'mystery_supernatural', themeTitle: 'Clocktower Mystery', overallScore: 95 },
      researchSources: [],
      researchTimestamp: new Date(),
      originalityReport: storyBible.originalityReport,
      storyBible,
      visualStyleLock: storyBible.visualStyleLock,
      characterReferences: ['char_aarav', 'char_meera'],
      currentVersion: 1,
      approvalMode: 'per_episode',
      productionStatus: 'qa_pending',
      approvalStatus: 'not_ready',
      totalEstimatedCost: 0.6,
      totalActualCost: 0.45,
      maxBudgetUsd: 5.0,
    });

    await CharacterAssetModel.create([
      {
        characterId: 'char_aarav',
        seriesId: seriesDoc._id,
        seriesKey: seriesId,
        name: 'Aarav',
        role: 'Protagonist',
        description: storyBible.characters[0]!,
        referenceImages: [
          {
            angleOrExpression: 'front_sheet',
            localPath: refPng,
            prompt: 'Aarav sheet',
            seed: 101,
            checksumSha256: 'abc1',
          },
        ],
        voiceProfile: {
          voiceProfileKey: 'story_male_lead',
          kokoroVoiceId: 'am_puck',
          speakingRate: 1.05,
          pitchShiftSemitones: 0.4,
          voiceDescription: 'Male lead',
        },
        visualConsistencyData: {
          fixedSeed: 101,
          styleLockPrompt: storyBible.visualStyleLock.stylePromptPrefix,
          negativePrompt: storyBible.visualStyleLock.negativePrompt,
          paletteHexes: storyBible.visualStyleLock.colourPaletteHexes,
          expressionStates: ['curious', 'determined', 'shocked'],
        },
      },
      {
        characterId: 'char_meera',
        seriesId: seriesDoc._id,
        seriesKey: seriesId,
        name: 'Meera',
        role: 'Partner',
        description: storyBible.characters[1]!,
        referenceImages: [
          {
            angleOrExpression: 'front_sheet',
            localPath: refPng,
            prompt: 'Meera sheet',
            seed: 202,
            checksumSha256: 'abc2',
          },
        ],
        voiceProfile: {
          voiceProfileKey: 'story_female_lead',
          kokoroVoiceId: 'af_heart',
          speakingRate: 1.02,
          pitchShiftSemitones: 0.2,
          voiceDescription: 'Female lead',
        },
        visualConsistencyData: {
          fixedSeed: 202,
          styleLockPrompt: storyBible.visualStyleLock.stylePromptPrefix,
          negativePrompt: storyBible.visualStyleLock.negativePrompt,
          paletteHexes: storyBible.visualStyleLock.colourPaletteHexes,
          expressionStates: ['focused', 'worried', 'relieved'],
        },
      },
    ]);

    const epDocs = [];
    for (let n = 1; n <= 5; n++) {
      const ep = await StoryEpisodeModel.create({
        episodeId: `ep_${seriesId}_${n}`,
        seriesId: seriesDoc._id,
        seriesKey: seriesId,
        episodeNumber: n,
        title: `Episode ${n} Title`,
        synopsis: `Mystery episode ${n} synopsis`,
        script: {
          episodeNumber: n,
          title: `Episode ${n} Title`,
          englishTitle: `Episode ${n}`,
          synopsis: `Mystery episode ${n} synopsis`,
          openingHook: `Episode ${n} urgent opening hook`,
          episodeObjective: `Uncover stage ${n}`,
          retentionBeats: ['0:03 hook', '0:30 twist'],
          endingBeat: n === 5 ? 'Final answer unlocked' : `Cliffhanger ${n}`,
          endingType: n === 5 ? 'resolution' : 'cliffhanger',
          thumbnailConcept: `Dramatic frame Ep ${n}`,
          youtubeMetadata: {
            title: `Clock Mystery Ep ${n}/5`,
            description: `Episode ${n} Hindi animated story`,
            tags: ['hindi', 'story', 'shorts'],
          },
          scenes: buildSeedScenes(n),
        },
        sceneBreakdown: buildSeedScenes(n),
        finalVideo: {
          masterLocalPath: masterPath,
          previewLocalPath: previewPath,
          storageProvider: 'local_s3',
          storageBucket: env.R2_BUCKET,
          masterKey: `stories/${seriesId}/ep${n}/master.mp4`,
          previewKey: `stories/${seriesId}/ep${n}/preview.mp4`,
          masterSizeBytes: 24_000,
          previewSizeBytes: 16_000,
          checksumSha256: 'deadbeef',
        },
        duration: 35,
        technicalQa: { passed: true, isMock: false, evaluationType: 'automated_technical' },
        creativeQa: { passed: true, isMock: true, evaluationMode: 'mock_heuristic', score: 90 },
        storyQa: { passed: true, isMock: true, evaluationType: 'mock_heuristic' },
        audioQa: { passed: true },
        copyrightQa: { passed: true },
        renderVersion: 1,
        approvalStatus: 'pending',
        productionStatus: 'qa_passed',
        youtubeUploadStatus: 'not_uploaded',
      });
      epDocs.push(ep);
    }
    await StorySeriesModel.updateOne(
      { _id: seriesDoc._id },
      { $set: { episodeIds: epDocs.map((e) => e._id) } }
    );

    // 1. Deliver all 5 previews with independent per-episode buttons
    await sendStorySeriesReviewToTelegram({
      env,
      client: tg,
      series: (await StorySeriesModel.findById(seriesDoc._id))!,
      episodes: await StoryEpisodeModel.find({ seriesId: seriesDoc._id }).sort({ episodeNumber: 1 }),
      storage,
    });

    expect(tg.sentVideos).toHaveLength(5);
    for (let i = 0; i < 5; i++) {
      const flatButtons = (tg.sentVideos[i]!.inlineKeyboard ?? []).flat();
      expect(flatButtons.map((b) => b.callback_data)).toEqual([
        `ytf:ep:app:${seriesId}:${i + 1}:1`,
        `ytf:ep:rej:${seriesId}:${i + 1}:1`,
        `ytf:ep:reg:${seriesId}:${i + 1}:1`,
      ]);
    }

    const ep1Sent = (await StoryEpisodeModel.findOne({ seriesId: seriesDoc._id, episodeNumber: 1 }))!;
    const ep2Sent = (await StoryEpisodeModel.findOne({ seriesId: seriesDoc._id, episodeNumber: 2 }))!;
    const ep3Sent = (await StoryEpisodeModel.findOne({ seriesId: seriesDoc._id, episodeNumber: 3 }))!;
    const ep4Sent = (await StoryEpisodeModel.findOne({ seriesId: seriesDoc._id, episodeNumber: 4 }))!;
    const ep5Sent = (await StoryEpisodeModel.findOne({ seriesId: seriesDoc._id, episodeNumber: 5 }))!;

    // 2. Reject unauthorized private chat & group chat callbacks
    const unauth = await handleTelegramUpdate({
      env,
      client: tg,
      storage,
      youtubeUploader: yt,
      update: {
        update_id: 9001,
        callback_query: {
          id: 'cb_unauth',
          from: { id: 999999 },
          message: { message_id: ep1Sent.telegramMessageId!, chat: { id: 999999, type: 'private' } },
          data: `ytf:ep:app:${seriesId}:1:1`,
        },
      },
    });
    expect(unauth.action).toContain('unauthorized_episode_callback');
    expect(yt.uploads).toHaveLength(0);

    // 3. Unapproved episode MUST NOT upload to YouTube
    await expect(
      publishApprovedEpisodeToYouTube({ env, episodeObjectId: ep2Sent._id, uploader: yt })
    ).rejects.toThrow(/approval is missing/);

    // 4. Approve ONLY Episode 1 -> publishes ONLY Ep 1 privately, schedules slot 1, keeps Ep 2-5 pending
    const app1 = await handleTelegramUpdate({
      env,
      client: tg,
      storage,
      youtubeUploader: yt,
      update: {
        update_id: 9002,
        callback_query: {
          id: 'cb_app_ep1',
          from: { id: 888002 },
          message: { message_id: ep1Sent.telegramMessageId!, caption: 'Ep 1', chat: { id: 888002, type: 'private' } },
          data: `ytf:ep:app:${seriesId}:1:1`,
        },
      },
    });
    expect(app1.action).toBe('episode_approved:1');
    expect(yt.uploads).toHaveLength(1);

    const ep1After = (await StoryEpisodeModel.findById(ep1Sent._id).lean())!;
    expect(ep1After.approvalStatus).toBe('approved');
    expect(ep1After.approvedVersion).toBe(1);
    expect(ep1After.youtubeUploadStatus).toBe('scheduled');
    expect(ep1After.scheduledPublishAt).toBeDefined();
    expect(ep1After.approvalHistory).toHaveLength(1);

    const serAfterEp1 = (await StorySeriesModel.findById(seriesDoc._id).lean())!;
    expect(serAfterEp1.approvalStatus).toBe('partially_approved');
    expect(serAfterEp1.productionStatus).toBe('partially_scheduled');

    // Duplicate callback query on Ep 1 must be rejected cleanly
    const dup1 = await handleTelegramUpdate({
      env,
      client: tg,
      storage,
      youtubeUploader: yt,
      skipUpdateDeduplication: true,
      update: {
        update_id: 9003,
        callback_query: {
          id: 'cb_app_ep1',
          from: { id: 888002 },
          message: { message_id: ep1Sent.telegramMessageId!, chat: { id: 888002, type: 'private' } },
          data: `ytf:ep:app:${seriesId}:1:1`,
        },
      },
    });
    expect(dup1.action).toBe('duplicate_episode_callback');
    expect(yt.uploads).toHaveLength(1);

    // 5. Reject Episode 3 + supply reason -> must NOT block Episode 2 approval & scheduling
    const rej3 = await handleTelegramUpdate({
      env,
      client: tg,
      storage,
      youtubeUploader: yt,
      update: {
        update_id: 9004,
        callback_query: {
          id: 'cb_rej_ep3',
          from: { id: 888002 },
          message: { message_id: ep3Sent.telegramMessageId!, caption: 'Ep 3', chat: { id: 888002, type: 'private' } },
          data: `ytf:ep:rej:${seriesId}:3:1`,
        },
      },
    });
    expect(rej3.action).toBe('episode_rejected:3');

    const rejReasonReply = await handleTelegramUpdate({
      env,
      client: tg,
      storage,
      update: {
        update_id: 9005,
        message: {
          message_id: 3001,
          from: { id: 888002 },
          chat: { id: 888002, type: 'private' },
          text: 'Audio pacing felt rushed in Ep 3 climax',
        },
      },
    });
    expect(rejReasonReply.action).toBe('episode_rejection_reason_handled:3');

    const ep3After = (await StoryEpisodeModel.findById(ep3Sent._id).lean())!;
    expect(ep3After.approvalStatus).toBe('rejected');
    expect(ep3After.rejectionReason).toContain('Audio pacing felt rushed');
    expect(ep3After.youtubeUploadStatus).toBe('not_uploaded');

    // Approve Ep 2 after Ep 3 rejection -> must succeed & schedule cleanly +24h after Ep 1
    const app2 = await handleTelegramUpdate({
      env,
      client: tg,
      storage,
      youtubeUploader: yt,
      update: {
        update_id: 9006,
        callback_query: {
          id: 'cb_app_ep2',
          from: { id: 888002 },
          message: { message_id: ep2Sent.telegramMessageId!, caption: 'Ep 2', chat: { id: 888002, type: 'private' } },
          data: `ytf:ep:app:${seriesId}:2:1`,
        },
      },
    });
    expect(app2.action).toBe('episode_approved:2');
    expect(yt.uploads).toHaveLength(2);
    const ep2After = (await StoryEpisodeModel.findById(ep2Sent._id).lean())!;
    const gap12Hours =
      (new Date(ep2After.scheduledPublishAt!).getTime() - new Date(ep1After.scheduledPublishAt!).getTime()) /
      3_600_000;
    expect(gap12Hours).toBe(24);

    // 6. Concurrent approval race + transient YouTube 503 retry idempotency on Ep 4
    yt.failTitleMatchOnce = 'Episode 4';
    const [r4a, r4b] = await Promise.all([
      handleTelegramUpdate({
        env,
        client: tg,
        storage,
        youtubeUploader: yt,
        update: {
          update_id: 9007,
          callback_query: {
            id: 'cb_app_ep4_a',
            from: { id: 888002 },
            message: { message_id: ep4Sent.telegramMessageId!, caption: 'Ep 4', chat: { id: 888002, type: 'private' } },
            data: `ytf:ep:app:${seriesId}:4:1`,
          },
        },
      }),
      handleTelegramUpdate({
        env,
        client: tg,
        storage,
        youtubeUploader: yt,
        update: {
          update_id: 9008,
          callback_query: {
            id: 'cb_app_ep4_b',
            from: { id: 888002 },
            message: { message_id: ep4Sent.telegramMessageId!, caption: 'Ep 4', chat: { id: 888002, type: 'private' } },
            data: `ytf:ep:app:${seriesId}:4:1`,
          },
        },
      }),
    ]);
    expect([r4a.action, r4b.action]).toContain('episode_approved:4');
    const ep4Loser = r4a.action === 'episode_approved:4' ? r4b.action : r4a.action;
    expect(['duplicate_episode_callback', 'episode_already_decided']).toContain(ep4Loser);

    // Ep 4 upload failed once cleanly; retrying publishes ONLY Ep 4 to Day +3 without duplicating Ep 1 or Ep 2
    const retry4 = await publishApprovedEpisodeToYouTube({
      env,
      episodeObjectId: ep4Sent._id,
      uploader: yt,
    });
    expect(retry4.status).toBe('scheduled');
    expect(yt.uploads).toHaveLength(3);
    const ep4After = (await StoryEpisodeModel.findById(ep4Sent._id).lean())!;
    const gap24Hours =
      (new Date(ep4After.scheduledPublishAt!).getTime() - new Date(ep2After.scheduledPublishAt!).getTime()) /
      3_600_000;
    expect(gap24Hours).toBe(24);

    // 7. Regenerate Episode 5 via Telegram -> must invalidate Ep 5 v1 button, NEVER touch Ep 1/2/3/4
    const reg5 = await handleTelegramUpdate({
      env,
      client: tg,
      storage,
      update: {
        update_id: 9009,
        callback_query: {
          id: 'cb_reg_ep5',
          from: { id: 888002 },
          message: { message_id: ep5Sent.telegramMessageId!, caption: 'Ep 5', chat: { id: 888002, type: 'private' } },
          data: `ytf:ep:reg:${seriesId}:5:1`,
        },
      },
    });
    expect(reg5.action).toBe('awaiting_episode_revision:5');

    // Guard: regenerating already-approved Ep 1 directly must be refused
    await expect(
      regenerateStoryTarget({
        env,
        storage,
        telegramClient: tg,
        seriesId,
        scope: 'episode_1',
        revisionInstructions: 'Attempt overwrite',
        outputRoot: tempDir,
      })
    ).rejects.toThrow(/Refusing to overwrite already-approved Episode 1/);

    // Reply revision instructions for Ep 5 -> renders Ep 5 v2 & sends ONLY Ep 5 v2 to Telegram
    const videosBeforeRegen5 = tg.sentVideos.length;
    const revReply = await handleTelegramUpdate({
      env,
      client: tg,
      storage,
      update: {
        update_id: 9010,
        message: {
          message_id: 3002,
          from: { id: 888002 },
          chat: { id: 888002, type: 'private' },
          text: 'Sharpen final clocktower reveal for Ep 5',
        },
      },
    });
    expect(revReply.action).toBe('episode_regeneration_triggered:5');
    expect(tg.sentVideos).toHaveLength(videosBeforeRegen5 + 1);

    const ep5V2 = (await StoryEpisodeModel.findById(ep5Sent._id).lean())!;
    expect(ep5V2.renderVersion).toBe(2);
    expect(ep5V2.approvalStatus).toBe('awaiting_approval');
    expect(ep5V2.approvedVersion).toBeUndefined();
    expect(ep5V2.telegramMessageId).not.toBe(ep5Sent.telegramMessageId);

    // Ep 1, 2, 4 remain approved & scheduled with unchanged timestamps and video IDs; Ep 3 remains rejected!
    const ep1Unchanged = (await StoryEpisodeModel.findById(ep1Sent._id).lean())!;
    const ep2Unchanged = (await StoryEpisodeModel.findById(ep2Sent._id).lean())!;
    const ep3Unchanged = (await StoryEpisodeModel.findById(ep3Sent._id).lean())!;
    const ep4Unchanged = (await StoryEpisodeModel.findById(ep4Sent._id).lean())!;
    expect(ep1Unchanged.youtubeVideoId).toBe(ep1After.youtubeVideoId);
    expect(ep2Unchanged.youtubeVideoId).toBe(ep2After.youtubeVideoId);
    expect(ep4Unchanged.youtubeVideoId).toBe(ep4After.youtubeVideoId);
    expect(ep3Unchanged.approvalStatus).toBe('rejected');

    // Old v1 button for Ep 5 MUST be rejected as stale
    const stale5 = await handleTelegramUpdate({
      env,
      client: tg,
      storage,
      youtubeUploader: yt,
      update: {
        update_id: 9011,
        callback_query: {
          id: 'cb_stale_ep5_v1',
          from: { id: 888002 },
          message: { message_id: ep5Sent.telegramMessageId!, chat: { id: 888002, type: 'private' } },
          data: `ytf:ep:app:${seriesId}:5:1`,
        },
      },
    });
    expect(stale5.action).toBe('stale_episode_callback');
    expect(yt.uploads).toHaveLength(3);

    // New v2 button for Ep 5 approves v2 and schedules Day +4 without blocking on rejected Ep 3
    const app5v2 = await handleTelegramUpdate({
      env,
      client: tg,
      storage,
      youtubeUploader: yt,
      update: {
        update_id: 9012,
        callback_query: {
          id: 'cb_app_ep5_v2',
          from: { id: 888002 },
          message: { message_id: ep5V2.telegramMessageId!, caption: 'Ep 5 v2', chat: { id: 888002, type: 'private' } },
          data: `ytf:ep:app:${seriesId}:5:2`,
        },
      },
    });
    expect(app5v2.action).toBe('episode_approved:5');
    expect(yt.uploads).toHaveLength(4); // Ep 1, Ep 2, Ep 4, Ep 5 ONLY (Ep 3 stays rejected!)
  }, 120_000);
});
