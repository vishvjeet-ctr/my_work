import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { createPipelineAdapters } from '../adapters/factory.js';
import { MockImageGenAdapter } from '../adapters/mock/mockProviders.js';
import { AppEnv, assertStoryImageGenEnv, isTelegramEnabled } from '../config/env.js';
import {
  CharacterAssetModel,
  FactoryControlModel,
  IStoryEpisode,
  IStorySeries,
  StoryEpisodeModel,
  StorySeriesModel,
} from '../db/models/index.js';
import { ObjectStorageProvider } from '../storage/interfaces.js';
import { ObjectKeys } from '../storage/objectKeys.js';
import { resolveMediaBinaries } from '../utils/binaryPaths.js';
import { logger } from '../utils/logger.js';
import { UsageTracker } from '../utils/usageTracker.js';
import { HttpTelegramClient, sanitizeTelegramErrorMessage, TelegramClient } from '../telegram/telegramClient.js';
import { getConfiguredAdminChatId } from '../telegram/telegramSetup.js';
import { sendSingleEpisodeReviewToTelegram, sendStorySeriesReviewToTelegram } from '../telegram/telegramSeries.js';
import { syncSeriesAggregateStatuses } from './seriesState.js';
import { animateEpisodeScenes } from './animationEngine.js';
import { generateEpisodeAudioBundle } from './audioEngine.js';
import { renderStoryEpisode } from './episodeRenderer.js';
import {
  EpisodeScriptPackage,
  generateStoryBibleAndEpisodes,
  StoryBible,
} from './storyIntelligence.js';
import { runEpisodeQaSuite, runSeriesStoryQa } from './storyQa.js';
import { discoverAndSelectStoryTheme } from './trendToStory.js';
import { generateCharacterReferenceSheets, generateEpisodeSceneVisuals } from './visualEngine.js';

export interface SeriesPipelineRunResult {
  status: 'awaiting_approval' | 'skipped_paused' | 'skipped_daily_quota_met' | 'skipped_queue_limit' | 'failed';
  seriesId: string;
  episodesProduced: number;
  allQaPassed: boolean;
  totalCostUsd: number;
  error?: string;
}

async function notifyTelegramFailureAlert(
  env: AppEnv,
  client: TelegramClient | undefined,
  message: string
): Promise<void> {
  const adminChatId = getConfiguredAdminChatId(env);
  if (!isTelegramEnabled(env) || !adminChatId) return;
  const tg = client ?? new HttpTelegramClient(env.TELEGRAM_BOT_TOKEN!);
  await tg.sendMessage({ chatId: adminChatId, text: message, parseMode: 'HTML' }).catch(() => undefined);
}

/**
 * Executes the complete daily 5-Episode AI Animated Story Series Factory pipeline:
 * 1. Trend-to-Story selection (~8 themes scored)
 * 2. Story Intelligence Engine (StoryBible + 5 connected episode scripts)
 * 3. Character Reference Sheets (locked visual identity + voices)
 * 4. Per-episode Visuals -> Audio (Kokoro + SFX + Music) -> Animation -> Render -> B2 Upload -> 4-layer QA
 * 5. Series Story Continuity QA
 * 6. Dispatch complete 5-episode review package to single private Telegram admin
 */
export async function runDailyStorySeriesPipeline(params: {
  env: AppEnv;
  storage: ObjectStorageProvider;
  dateKey: string;
  modeOverride?: 'mock' | 'live';
  seriesIdOverride?: string;
  telegramClient?: TelegramClient;
  allowMockToneFallback?: boolean;
  outputRoot?: string;
  skipQuotaCheck?: boolean;
}): Promise<SeriesPipelineRunResult> {
  const { env, storage, dateKey } = params;
  const mode = params.modeOverride ?? env.PIPELINE_MODE;
  const outputRoot = path.resolve(params.outputRoot ?? 'outputs');
  const seriesId =
    params.seriesIdOverride ??
    `ser_${dateKey.replace(/-/g, '')}_${Date.now().toString(36).slice(-6)}`;

  // Check queued-series capacity guard (MAX_QUEUED_SERIES)
  const queuedCount = await StorySeriesModel.countDocuments({
    approvalStatus: { $in: ['not_ready', 'awaiting_approval', 'regeneration_required'] },
  });
  if (!params.skipQuotaCheck && queuedCount >= env.MAX_QUEUED_SERIES) {
    logger.warn({ queuedCount, limit: env.MAX_QUEUED_SERIES }, 'Paused new series generation: MAX_QUEUED_SERIES reached');
    return { status: 'skipped_queue_limit', seriesId, episodesProduced: 0, allQaPassed: false, totalCostUsd: 0 };
  }

  // Idempotency: prevent duplicate daily series for the same dateKey
  if (!params.skipQuotaCheck) {
    const existingForDay = await StorySeriesModel.findOne({
      dateKey,
      productionStatus: { $nin: ['failed', 'rejected'] },
    }).lean();
    if (existingForDay) {
      return {
        status: 'skipped_daily_quota_met',
        seriesId: existingForDay.seriesId,
        episodesProduced: existingForDay.episodeIds.length,
        allQaPassed: existingForDay.approvalStatus === 'awaiting_approval',
        totalCostUsd: existingForDay.totalActualCost,
      };
    }
  }

  const maxBudgetUsd = Math.max(env.MAX_JOB_COST_USD, 5.0);
  const tracker = new UsageTracker(maxBudgetUsd, 0);
  const effectiveEnv: AppEnv = { ...env, PIPELINE_MODE: mode };
  if (mode === 'live') {
    assertStoryImageGenEnv(effectiveEnv);
  }

  const adapters = createPipelineAdapters(
    effectiveEnv,
    tracker,
    params.allowMockToneFallback ?? mode === 'mock'
  );
  const imageGen = adapters.imageGen ?? (mode === 'mock' ? new MockImageGenAdapter(tracker) : null);
  const { ffmpegPath, ffprobePath } = resolveMediaBinaries(effectiveEnv);

  const priorSeries = await StorySeriesModel.find({}).sort({ createdAt: -1 }).limit(15).select('title englishTitle theme').lean();
  const avoidThemes = priorSeries
    .map((s) => String((s.theme as { themeTitle?: string })?.themeTitle ?? s.englishTitle ?? ''))
    .filter(Boolean);

  let seriesDoc: IStorySeries | null = null;

  try {
    // 1. Trend-to-Story Theme Selection
    const themeSel = await discoverAndSelectStoryTheme({
      mode,
      llm: adapters.llm,
      searchAdapter: adapters.search,
      language: 'hi',
      avoidThemes,
    });

    // 2. Story Intelligence Engine (StoryBible + 5 connected episodes)
    const { storyBible, episodes } = await generateStoryBibleAndEpisodes({
      mode,
      llm: adapters.llm,
      themeSelection: themeSel,
      episodesPerSeries: effectiveEnv.EPISODES_PER_SERIES,
      targetDurationSec: effectiveEnv.EPISODE_TARGET_DURATION_SEC,
      minDurationSec: effectiveEnv.EPISODE_MIN_DURATION_SEC,
      maxDurationSec: effectiveEnv.EPISODE_MAX_DURATION_SEC,
      language: 'hi',
    });

    // Persist StorySeries
    const bibleKey = ObjectKeys.storyBible(seriesId);
    await storage.uploadBuffer(
      Buffer.from(JSON.stringify(storyBible, null, 2), 'utf8'),
      bibleKey,
      'application/json; charset=utf-8',
      'story-bible.json'
    );

    seriesDoc = await StorySeriesModel.create({
      seriesId,
      dateKey,
      mode,
      title: storyBible.seriesTitle,
      englishTitle: storyBible.englishTitle,
      language: 'hi',
      theme: {
        ...themeSel.selectedTheme,
        whySelected: themeSel.whySelected,
        candidates: themeSel.candidates,
      },
      researchSources: themeSel.researchSources as unknown as Array<Record<string, unknown>>,
      researchTimestamp: themeSel.researchTimestamp,
      originalityReport: storyBible.originalityReport,
      storyBible,
      visualStyleLock: storyBible.visualStyleLock,
      characterReferences: storyBible.characters.map((c) => c.characterId),
      currentVersion: 1,
      approvalMode: effectiveEnv.SERIES_APPROVAL_MODE,
      productionStatus: 'generating_characters',
      approvalStatus: 'not_ready',
      totalEstimatedCost: Number((maxBudgetUsd * 0.5).toFixed(2)),
      totalActualCost: 0,
      maxBudgetUsd,
    });

    // 3. Permanent Character Reference Sheets
    const charDir = path.join(outputRoot, 'series', seriesId, 'characters');
    const characters = await generateCharacterReferenceSheets({
      env: effectiveEnv,
      mode,
      seriesObjectId: seriesDoc._id,
      seriesKey: seriesId,
      storyBible,
      imageGen,
      storage,
      outputDir: charDir,
    });

    await StorySeriesModel.updateOne(
      { _id: seriesDoc._id },
      { $set: { productionStatus: 'producing_episodes' } }
    );

    // 4. Produce all 5 episodes independently (bounded concurrency of 2)
    const seriesObjectId = seriesDoc._id;
    const episodeDocs: IStoryEpisode[] = [];
    let allEpQaPassed = true;

    const produceInitialEpisode = async (epPkg: (typeof episodes)[number]) => {
      const epId = `ep_${seriesId}_${epPkg.episodeNumber}`;
      const epBaseDir = path.join(outputRoot, 'series', seriesId, `ep${epPkg.episodeNumber}_v1`);
      await mkdir(epBaseDir, { recursive: true });

      const epDoc = await StoryEpisodeModel.create({
        episodeId: epId,
        seriesId: seriesObjectId,
        seriesKey: seriesId,
        episodeNumber: epPkg.episodeNumber,
        title: epPkg.title,
        synopsis: epPkg.synopsis,
        recap: epPkg.recap,
        script: epPkg,
        sceneBreakdown: epPkg.scenes,
        renderVersion: 1,
        approvalStatus: 'pending',
        productionStatus: 'producing',
        youtubeUploadStatus: 'not_uploaded',
      });

      try {
        const visuals = await generateEpisodeSceneVisuals({
          env: effectiveEnv,
          mode,
          seriesKey: seriesId,
          episodeNumber: epPkg.episodeNumber,
          renderVersion: 1,
          storyBible,
          characters,
          scenes: epPkg.scenes,
          imageGen,
          storage,
          outputDir: path.join(epBaseDir, 'scenes'),
        });

        const audioBundle = await generateEpisodeAudioBundle({
          tts: adapters.tts,
          ffmpegPath,
          ffprobePath,
          storage,
          seriesKey: seriesId,
          episodeNumber: epPkg.episodeNumber,
          renderVersion: 1,
          scenes: epPkg.scenes,
          characters,
          audioDir: path.join(epBaseDir, 'audio'),
          mode,
        });

        const clips = await animateEpisodeScenes({
          ffmpegPath,
          scenes: epPkg.scenes,
          visuals,
          sceneDurationsMs: audioBundle.sceneDurationsMs,
          episodeNumber: epPkg.episodeNumber,
          outputDir: path.join(epBaseDir, 'anim'),
          scratchDir: path.join(epBaseDir, 'scratch'),
          fps: 30,
          useBangMotionCards: mode === 'live',
        });

        const renderOut = await renderStoryEpisode({
          ffmpegPath,
          seriesKey: seriesId,
          episode: epPkg,
          renderVersion: 1,
          clips,
          visuals,
          audioBundle,
          storage,
          outputRoot,
        });

        const qa = await runEpisodeQaSuite({
          ffmpegPath,
          ffprobePath,
          mode,
          llm: adapters.llm,
          seriesKey: seriesId,
          episode: epPkg,
          renderOutput: renderOut,
          clips,
          visuals,
          audioBundle,
          subtitleCues: audioBundle.subtitleCues,
          characters,
          minDurationSec: mode === 'mock' ? undefined : effectiveEnv.EPISODE_MIN_DURATION_SEC,
          maxDurationSec: mode === 'mock' ? undefined : effectiveEnv.EPISODE_MAX_DURATION_SEC,
          outputRoot,
        });

        if (!qa.overallPassed) allEpQaPassed = false;

        const updatedEp = await StoryEpisodeModel.findByIdAndUpdate(
          epDoc._id,
          {
            $set: {
              visualAssets: visuals,
              audioAssets: audioBundle.audioRecords,
              thumbnail: {
                localPath: renderOut.thumbnailLocalPath,
                storageProvider: renderOut.storageProvider,
                storageBucket: renderOut.storageBucket,
                storageKey: renderOut.thumbnailKey,
                prompt: epPkg.thumbnailConcept,
              },
              finalVideo: {
                masterLocalPath: renderOut.masterLocalPath,
                previewLocalPath: renderOut.previewLocalPath,
                storageProvider: renderOut.storageProvider,
                storageBucket: renderOut.storageBucket,
                masterKey: renderOut.masterKey,
                previewKey: renderOut.previewKey,
                subtitlesKey: renderOut.subtitlesKey,
                masterSizeBytes: renderOut.masterSizeBytes,
                previewSizeBytes: renderOut.previewSizeBytes,
                checksumSha256: renderOut.masterChecksumSha256,
              },
              manifest: renderOut.manifest,
              duration: renderOut.durationSec,
              technicalQa: qa.technicalQa,
              creativeQa: qa.creativeQa,
              audioQa: qa.audioQa,
              copyrightQa: qa.copyrightQa,
              productionStatus: qa.overallPassed ? 'qa_passed' : 'qa_failed',
            },
          },
          { returnDocument: 'after' }
        );
        return updatedEp!;
      } catch (epErr) {
        allEpQaPassed = false;
        const msg = epErr instanceof Error ? epErr.message : String(epErr);
        await StoryEpisodeModel.findByIdAndUpdate(epDoc._id, {
          $set: { productionStatus: 'failed', lastError: msg },
        });
        throw epErr;
      }
    };

    const epConcurrency = 2;
    for (let i = 0; i < episodes.length; i += epConcurrency) {
      const batch = episodes.slice(i, i + epConcurrency);
      const batchResults = await Promise.all(batch.map((ep) => produceInitialEpisode(ep)));
      episodeDocs.push(...batchResults);
    }
    episodeDocs.sort((a, b) => a.episodeNumber - b.episodeNumber);

    // 5. Series-level Story Continuity QA
    const storyQa = await runSeriesStoryQa({
      mode,
      llm: adapters.llm,
      storyBible,
      episodes,
    });

    await StoryEpisodeModel.updateMany(
      { seriesId: seriesDoc._id },
      { $set: { storyQa } }
    );

    const totalCostUsd = Number(tracker.getNewCostUsd().toFixed(4));
    const overallSeriesPassed = allEpQaPassed && storyQa.passed;

    await StorySeriesModel.updateOne(
      { _id: seriesDoc._id },
      {
        $set: {
          episodeIds: episodeDocs.map((e) => e._id),
          totalActualCost: totalCostUsd,
          'storyBible.storyQa': storyQa,
          productionStatus: overallSeriesPassed ? 'qa_pending' : 'failed',
          ...(overallSeriesPassed ? {} : { lastError: `Story/Episode QA failed: ${storyQa.defects.join('; ')}` }),
        },
      }
    );

    if (!overallSeriesPassed) {
      const epFailReasons = episodeDocs
        .filter((e) => e.productionStatus !== 'qa_passed')
        .map((e) => `Ep${e.episodeNumber}: tech=${Boolean((e.technicalQa as { passed?: boolean })?.passed)}(${((e.technicalQa as { checks?: Array<{ name: string; passed: boolean }> })?.checks ?? []).filter((c) => !c.passed).map((c) => c.name).join(',')}) creative=${Boolean((e.creativeQa as { passed?: boolean })?.passed)} audio=${Boolean((e.audioQa as { passed?: boolean })?.passed)}(${((e.audioQa as { defects?: string[] })?.defects ?? []).join(',')}) copy=${Boolean((e.copyrightQa as { passed?: boolean })?.passed)}`)
        .join(' | ');
      const reasonStr = [epFailReasons, ...storyQa.defects].filter(Boolean).join(' ; ');
      logger.warn({ seriesId, reasonStr }, 'Story Series QA failed');
      await notifyTelegramFailureAlert(
        effectiveEnv,
        params.telegramClient,
        `❌ <b>Story Series QA Failed</b>: <code>${seriesId}</code>\nDefects: ${reasonStr || 'Episode QA check failed'}`
      );
      return {
        status: 'failed',
        seriesId,
        episodesProduced: episodeDocs.length,
        allQaPassed: false,
        totalCostUsd,
        error: reasonStr || 'One or more QA checks failed; blocked from Telegram approval.',
      };
    }

    // 6. Send complete 5-episode review package to single private Telegram admin
    const freshSeries = (await StorySeriesModel.findById(seriesDoc._id))!;
    const freshEpisodes = await StoryEpisodeModel.find({ seriesId: seriesDoc._id }).sort({ episodeNumber: 1 });

    if (isTelegramEnabled(effectiveEnv) && getConfiguredAdminChatId(effectiveEnv)) {
      const tgClient = params.telegramClient ?? new HttpTelegramClient(effectiveEnv.TELEGRAM_BOT_TOKEN!);
      await sendStorySeriesReviewToTelegram({
        env: effectiveEnv,
        client: tgClient,
        series: freshSeries,
        episodes: freshEpisodes,
        storage,
      });
    } else {
      await StorySeriesModel.updateOne(
        { _id: seriesDoc._id },
        { $set: { approvalStatus: 'awaiting_approval', productionStatus: 'awaiting_approval' } }
      );
    }

    await FactoryControlModel.updateOne(
      { key: 'default' },
      { $set: { lastDailyGenerationAt: new Date() } }
    );

    return {
      status: 'awaiting_approval',
      seriesId,
      episodesProduced: freshEpisodes.length,
      allQaPassed: true,
      totalCostUsd,
    };
  } catch (err) {
    const errMsg = sanitizeTelegramErrorMessage(err instanceof Error ? err.message : String(err));
    if (seriesDoc) {
      await StorySeriesModel.updateOne(
        { _id: seriesDoc._id },
        {
          $set: {
            productionStatus: 'failed',
            lastError: errMsg,
            totalActualCost: Number(tracker.getNewCostUsd().toFixed(4)),
          },
        }
      ).catch(() => undefined);
    }
    await notifyTelegramFailureAlert(
      effectiveEnv,
      params.telegramClient,
      `❌ <b>Story Series Pipeline Failed</b> (<code>${seriesId}</code>):\n${errMsg}`
    );
    throw err;
  }
}

/**
 * Regenerates either an entire StorySeries or a single episode (`episode_1`..`episode_5`)
 * as a new version (v+1), invalidating any prior approval until explicitly approved again.
 */
export async function regenerateStoryTarget(params: {
  env: AppEnv;
  storage: ObjectStorageProvider;
  telegramClient?: TelegramClient;
  seriesId: string;
  scope: string; // 'series' | 'episode_1' .. 'episode_5'
  revisionInstructions: string;
  outputRoot?: string;
}): Promise<{ seriesId: string; newVersion: number; regeneratedEpisodes: number[] }> {
  const series = await StorySeriesModel.findOne({ seriesId: params.seriesId });
  if (!series) {
    throw new Error(`StorySeries not found: ${params.seriesId}`);
  }

  const outputRoot = path.resolve(params.outputRoot ?? 'outputs');
  const mode = series.mode;
  const effectiveEnv: AppEnv = { ...params.env, PIPELINE_MODE: mode };
  const tracker = new UsageTracker(series.maxBudgetUsd, series.totalActualCost);
  const adapters = createPipelineAdapters(effectiveEnv, tracker, mode === 'mock');
  const imageGen = adapters.imageGen ?? (mode === 'mock' ? new MockImageGenAdapter(tracker) : null);
  const { ffmpegPath, ffprobePath } = resolveMediaBinaries(effectiveEnv);

  const isPerEpisode = (series.approvalMode ?? params.env.SERIES_APPROVAL_MODE) === 'per_episode';
  const existingEpisodes = await StoryEpisodeModel.find({ seriesId: series._id }).sort({ episodeNumber: 1 });

  const requestedEpNumbers =
    params.scope === 'series'
      ? existingEpisodes.map((e) => e.episodeNumber)
      : [Number(params.scope.split('_')[1] ?? '1')];

  if (isPerEpisode && params.scope !== 'series') {
    const targetEp = existingEpisodes.find((e) => e.episodeNumber === requestedEpNumbers[0]);
    if (!targetEp) {
      throw new Error(`Episode ${requestedEpNumbers[0]} not found in series ${series.seriesId}`);
    }
    if (targetEp.approvalStatus === 'approved') {
      throw new Error(
        `Refusing to overwrite already-approved Episode ${targetEp.episodeNumber} (v${targetEp.renderVersion}).`
      );
    }
  }

  // In per_episode mode, NEVER overwrite already-approved episodes or disturb their YouTube schedule!
  const targetEpNumbers = isPerEpisode
    ? requestedEpNumbers.filter((n) => {
        const ep = existingEpisodes.find((e) => e.episodeNumber === n);
        return ep && ep.approvalStatus !== 'approved';
      })
    : requestedEpNumbers;

  const newSeriesVersion = series.currentVersion + 1;
  if (!isPerEpisode) {
    // Legacy whole_series invalidation: bump series version & require whole-series re-approval
    await StorySeriesModel.updateOne(
      { _id: series._id },
      {
        $set: {
          currentVersion: newSeriesVersion,
          approvalStatus: 'not_ready',
          productionStatus: 'producing_episodes',
        },
        $unset: {
          approvedVersion: 1,
        },
      }
    );
  } else {
    // In per_episode mode, preserve StorySeries approvedVersion / existing episode approvals & schedules
    await StorySeriesModel.updateOne(
      { _id: series._id },
      { $set: { currentVersion: newSeriesVersion } }
    );
  }

  const storyBible = series.storyBible as unknown as StoryBible;
  const characters = await CharacterAssetModel.find({ seriesId: series._id });
  const updatedPackages: EpisodeScriptPackage[] = [];
  const regeneratedEpisodeIds: Array<typeof existingEpisodes[number]['_id']> = [];

  for (const epDoc of existingEpisodes) {
    const basePkg = epDoc.script as unknown as EpisodeScriptPackage;
    if (!targetEpNumbers.includes(epDoc.episodeNumber)) {
      updatedPackages.push(basePkg);
      continue;
    }

    const nextEpVersion = epDoc.renderVersion + 1;
    // Refine script with revision notes (in mock mode, append revision marker cleanly)
    const revisedPkg: EpisodeScriptPackage = {
      ...basePkg,
      synopsis: `${basePkg.synopsis} [Revised v${nextEpVersion}: ${params.revisionInstructions.slice(0, 80)}]`,
      scenes: basePkg.scenes.map((sc, idx) =>
        idx === 0
          ? {
              ...sc,
              motionNotes: `${sc.motionNotes}; revision=${params.revisionInstructions.slice(0, 60)}`,
            }
          : sc
      ),
    };
    updatedPackages.push(revisedPkg);

    const epBaseDir = path.join(outputRoot, 'series', series.seriesId, `ep${epDoc.episodeNumber}_v${nextEpVersion}`);
    await mkdir(epBaseDir, { recursive: true });
    await writeFile(path.join(epBaseDir, 'revision.txt'), params.revisionInstructions, 'utf8');

    const visuals = await generateEpisodeSceneVisuals({
      env: effectiveEnv,
      mode,
      seriesKey: series.seriesId,
      episodeNumber: epDoc.episodeNumber,
      renderVersion: nextEpVersion,
      storyBible,
      characters,
      scenes: revisedPkg.scenes,
      imageGen,
      storage: params.storage,
      outputDir: path.join(epBaseDir, 'scenes'),
      forceRegenerate: true,
    });

    const audioBundle = await generateEpisodeAudioBundle({
      tts: adapters.tts,
      ffmpegPath,
      ffprobePath,
      storage: params.storage,
      seriesKey: series.seriesId,
      episodeNumber: epDoc.episodeNumber,
      renderVersion: nextEpVersion,
      scenes: revisedPkg.scenes,
      characters,
      audioDir: path.join(epBaseDir, 'audio'),
      mode,
    });

    const clips = await animateEpisodeScenes({
      ffmpegPath,
      scenes: revisedPkg.scenes,
      visuals,
      sceneDurationsMs: audioBundle.sceneDurationsMs,
      episodeNumber: epDoc.episodeNumber,
      outputDir: path.join(epBaseDir, 'anim'),
      scratchDir: path.join(epBaseDir, 'scratch'),
      fps: 30,
      useBangMotionCards: mode === 'live',
    });

    const renderOut = await renderStoryEpisode({
      ffmpegPath,
      seriesKey: series.seriesId,
      episode: revisedPkg,
      renderVersion: nextEpVersion,
      clips,
      visuals,
      audioBundle,
      storage: params.storage,
      outputRoot,
    });

    const qa = await runEpisodeQaSuite({
      ffmpegPath,
      ffprobePath,
      mode,
      llm: adapters.llm,
      seriesKey: series.seriesId,
      episode: revisedPkg,
      renderOutput: renderOut,
      clips,
      visuals,
      audioBundle,
      subtitleCues: audioBundle.subtitleCues,
      characters,
      minDurationSec: mode === 'mock' ? undefined : effectiveEnv.EPISODE_MIN_DURATION_SEC,
      maxDurationSec: mode === 'mock' ? undefined : effectiveEnv.EPISODE_MAX_DURATION_SEC,
      outputRoot,
    });

    await StoryEpisodeModel.updateOne(
      { _id: epDoc._id },
      {
        $set: {
          renderVersion: nextEpVersion,
          approvalStatus: 'awaiting_approval',
          youtubeUploadStatus: 'not_uploaded',
          script: revisedPkg,
          visualAssets: visuals,
          audioAssets: audioBundle.audioRecords,
          thumbnail: {
            localPath: renderOut.thumbnailLocalPath,
            storageProvider: renderOut.storageProvider,
            storageBucket: renderOut.storageBucket,
            storageKey: renderOut.thumbnailKey,
            prompt: revisedPkg.thumbnailConcept,
          },
          finalVideo: {
            masterLocalPath: renderOut.masterLocalPath,
            previewLocalPath: renderOut.previewLocalPath,
            storageProvider: renderOut.storageProvider,
            storageBucket: renderOut.storageBucket,
            masterKey: renderOut.masterKey,
            previewKey: renderOut.previewKey,
            subtitlesKey: renderOut.subtitlesKey,
            masterSizeBytes: renderOut.masterSizeBytes,
            previewSizeBytes: renderOut.previewSizeBytes,
            checksumSha256: renderOut.masterChecksumSha256,
          },
          manifest: renderOut.manifest,
          duration: renderOut.durationSec,
          technicalQa: qa.technicalQa,
          creativeQa: qa.creativeQa,
          audioQa: qa.audioQa,
          copyrightQa: qa.copyrightQa,
          productionStatus: qa.overallPassed ? 'qa_passed' : 'qa_failed',
        },
        $unset: {
          approvedVersion: 1,
          youtubeVideoId: 1,
          scheduledPublishAt: 1,
          telegramMessageId: 1,
          callbackIdempotencyKeys: 1,
          awaitingInputFromChatId: 1,
          awaitingInputMode: 1,
        },
      }
    );
    regeneratedEpisodeIds.push(epDoc._id);
  }

  const storyQa = await runSeriesStoryQa({
    mode,
    llm: adapters.llm,
    storyBible,
    episodes: updatedPackages,
  });

  await StoryEpisodeModel.updateMany({ seriesId: series._id }, { $set: { storyQa } });
  await StorySeriesModel.updateOne(
    { _id: series._id },
    {
      $set: {
        totalActualCost: Number((series.totalActualCost + tracker.getNewCostUsd()).toFixed(4)),
        'storyBible.storyQa': storyQa,
      },
    }
  );

  if (isPerEpisode) {
    await syncSeriesAggregateStatuses(series._id);
  }

  const freshSeries = (await StorySeriesModel.findById(series._id))!;
  const freshEps = await StoryEpisodeModel.find({ seriesId: series._id }).sort({ episodeNumber: 1 });

  if (isTelegramEnabled(effectiveEnv) && getConfiguredAdminChatId(effectiveEnv)) {
    const tgClient = params.telegramClient ?? new HttpTelegramClient(effectiveEnv.TELEGRAM_BOT_TOKEN!);
    if (isPerEpisode) {
      // Send ONLY the newly regenerated episode(s) so other approved/pending episodes stay untouched
      for (const regenId of regeneratedEpisodeIds) {
        const regenEp = freshEps.find((e) => e._id.equals(regenId));
        if (regenEp) {
          await sendSingleEpisodeReviewToTelegram({
            env: effectiveEnv,
            client: tgClient,
            series: freshSeries,
            episode: regenEp,
            storage: params.storage,
            totalEpisodes: freshEps.length,
            attachEpisodeButtons: true,
          });
        }
      }
    } else {
      await sendStorySeriesReviewToTelegram({
        env: effectiveEnv,
        client: tgClient,
        series: freshSeries,
        episodes: freshEps,
        storage: params.storage,
      });
    }
  }

  return {
    seriesId: series.seriesId,
    newVersion: newSeriesVersion,
    regeneratedEpisodes: targetEpNumbers,
  };
}
