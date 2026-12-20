import { existsSync } from 'node:fs';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { Types } from 'mongoose';
import { createPipelineAdapters } from '../adapters/factory.js';
import { MockImageGenAdapter } from '../adapters/mock/mockProviders.js';
import { AppEnv, assertStoryImageGenEnv, isTelegramEnabled } from '../config/env.js';
import { withMongoTransaction } from '../db/connection.js';
import {
  CharacterAssetModel,
  IStorySeries,
  IStoryStageRun,
  StoryEpisodeModel,
  StorySeriesModel,
  StoryStageRunModel,
} from '../db/models/index.js';
import { ObjectStorageProvider } from '../storage/interfaces.js';
import { ObjectKeys } from '../storage/objectKeys.js';
import { HttpTelegramClient, TelegramClient } from '../telegram/telegramClient.js';
import { sendStorySeriesReviewToTelegram } from '../telegram/telegramSeries.js';
import { getConfiguredAdminChatId } from '../telegram/telegramSetup.js';
import { SubtitleCue } from '../types/pipeline.js';
import { resolveMediaBinaries } from '../utils/binaryPaths.js';
import { logger } from '../utils/logger.js';
import { UsageTracker } from '../utils/usageTracker.js';
import { animateEpisodeScenes, AnimatedSceneClipResult } from './animationEngine.js';
import { EpisodeAudioBundle, EpisodeAudioTrackRecord, generateEpisodeAudioBundle } from './audioEngine.js';
import { EpisodeRenderOutput, renderStoryEpisode } from './episodeRenderer.js';
import {
  EpisodeScriptPackage,
  generateSingleEpisodeScript,
  generateStoryBibleOnly,
  StoryBible,
  verifyStoryFactAndOriginality,
} from './storyIntelligence.js';
import { runEpisodeQaSuite, runSeriesStoryQa } from './storyQa.js';
import { insertStoryStageAndOutbox } from './storyWorkflow.js';
import {
  collectCandidateSignals,
  scoreAndSelectStoryTheme,
  ThemeSourceEvidence,
  TrendToStorySelectionResult,
} from './trendToStory.js';
import {
  GeneratedSceneVisualRecord,
  generateCharacterReferenceSheets,
  generateEpisodeSceneVisuals,
} from './visualEngine.js';

export interface StoryStageExecutionContext {
  env: AppEnv;
  storage: ObjectStorageProvider;
  workerId: string;
  leaseToken: string;
  outputRoot: string;
  allowMockToneFallback?: boolean;
  telegramClient?: TelegramClient;
  beforeStageCommit?: (stageRun: IStoryStageRun, series: IStorySeries) => Promise<void> | void;
}

interface SerializedAudioArtifact {
  speechPerScenePaths: Array<[string, string]>;
  sceneDurationsMs: Array<[string, number]>;
  subtitleCues: SubtitleCue[];
  totalSpeechDurationMs: number;
  sfxTracks: Array<{ sceneId: string; startMs: number; path: string; cue: string }>;
  musicStemPath: string;
  audioRecords: EpisodeAudioTrackRecord[];
}

async function markStageCompletedAtomically(params: {
  stageRun: IStoryStageRun;
  artifactRefs: Record<string, unknown>;
  additionalCostUsd: number;
  nextStages?: Array<{
    stageName: Parameters<typeof insertStoryStageAndOutbox>[0]['stageName'];
    workUnitKey: string;
    episodeNumber?: number;
    renderVersion?: number;
  }>;
}): Promise<void> {
  const { stageRun, artifactRefs, additionalCostUsd, nextStages = [] } = params;
  await withMongoTransaction(async (session) => {
    const upd = await StoryStageRunModel.updateOne(
      {
        _id: stageRun._id,
        leaseToken: stageRun.leaseToken,
        status: 'running',
      },
      {
        $set: {
          status: 'completed',
          artifactRefs,
          completedAt: new Date(),
          leaseToken: null,
          leaseExpiresAt: null,
          workerId: null,
        },
      },
      { session }
    );
    if (upd.matchedCount === 0) {
      throw new Error(`Fencing mismatch committing ${stageRun.stageName}:${stageRun.workUnitKey}`);
    }

    if (additionalCostUsd > 0) {
      await StorySeriesModel.updateOne(
        { _id: stageRun.seriesObjectId },
        { $inc: { totalActualCost: Number(additionalCostUsd.toFixed(4)) } },
        { session }
      );
    }

    for (const next of nextStages) {
      await insertStoryStageAndOutbox({
        session,
        seriesObjectId: stageRun.seriesObjectId,
        seriesId: stageRun.seriesId,
        stageName: next.stageName,
        workUnitKey: next.workUnitKey,
        episodeNumber: next.episodeNumber,
        renderVersion: next.renderVersion ?? stageRun.renderVersion,
        stageVersion: 0,
      });
    }
  });
}

async function getCompletedStageArtifacts<T>(
  seriesObjectId: Types.ObjectId,
  stageName: IStoryStageRun['stageName'],
  workUnitKey: string
): Promise<T> {
  const run = await StoryStageRunModel.findOne({
    seriesObjectId,
    stageName,
    workUnitKey,
    status: 'completed',
  }).lean();
  if (!run?.artifactRefs) {
    throw new Error(`Missing completed predecessor checkpoint ${stageName}:${workUnitKey}`);
  }
  return run.artifactRefs as unknown as T;
}

/**
 * Checks whether all episodes of a series have reached terminal execution state (qa_passed, qa_failed,
 * failed, or dead_letter), and if eligible, atomically enqueues Stage 10 (`series_continuity_qa`).
 * Ensures one failed episode NEVER blocks or invalidates completed episodes in `per_episode` mode.
 */
export async function maybeAdvanceSeriesAfterEpisodeTerminal(
  seriesObjectId: Types.ObjectId
): Promise<void> {
  const series = await StorySeriesModel.findById(seriesObjectId);
  if (!series) return;

  const expectedCount =
    ((series.storyBible as { fiveEpisodeMap?: unknown[] })?.fiveEpisodeMap?.length) ?? 5;
  const [episodes, deadEpisodeRuns] = await Promise.all([
    StoryEpisodeModel.find({ seriesId: series._id }).lean(),
    StoryStageRunModel.find({
      seriesObjectId: series._id,
      episodeNumber: { $ne: null },
      status: 'dead_letter',
    }).lean(),
  ]);

  const deadEpNums = new Set(deadEpisodeRuns.map((r) => r.episodeNumber!));
  const terminalEpNums = new Set<number>(deadEpNums);
  let qaPassedCount = 0;

  for (const ep of episodes) {
    if (['qa_passed', 'qa_failed', 'failed', 'ready_for_review', 'approved', 'rejected'].includes(ep.productionStatus)) {
      terminalEpNums.add(ep.episodeNumber);
      if (ep.productionStatus === 'qa_passed' || ep.productionStatus === 'ready_for_review' || ep.productionStatus === 'approved') {
        qaPassedCount++;
      }
    }
  }

  if (terminalEpNums.size < expectedCount) {
    return;
  }

  const allPassed = qaPassedCount === expectedCount;
  const canProceedPartial = series.approvalMode === 'per_episode' && qaPassedCount >= 1;

  if (!allPassed && !canProceedPartial) {
    await StorySeriesModel.updateOne(
      { _id: series._id },
      { $set: { productionStatus: 'failed', lastError: 'All episodes failed QA or execution.' } }
    );
    return;
  }

  try {
    await withMongoTransaction(async (session) => {
      await insertStoryStageAndOutbox({
        session,
        seriesObjectId: series._id,
        seriesId: series.seriesId,
        stageName: 'series_continuity_qa',
        workUnitKey: 'main',
        renderVersion: series.currentVersion,
        stageVersion: 0,
      });
    });
  } catch (err) {
    const code = (err as { code?: number }).code;
    if (code === 11000 || /duplicate|aborted/i.test(String(err))) {
      return; // Another episode completing QA concurrently already scheduled series_continuity_qa
    }
    throw err;
  }
}

/**
 * Executes one checkpointed StoryStageRun inside a Worker lease with artifact persistence,
 * fencing check, and outbox scheduling of dependent stages.
 */
export async function executeStoryStage(
  stageRun: IStoryStageRun,
  series: IStorySeries,
  ctx: StoryStageExecutionContext
): Promise<void> {
  const mode = series.mode;
  const effectiveEnv: AppEnv = { ...ctx.env, PIPELINE_MODE: mode };
  if (mode === 'live') {
    assertStoryImageGenEnv(effectiveEnv);
  }

  const tracker = new UsageTracker(series.maxBudgetUsd, series.totalActualCost);
  const adapters = createPipelineAdapters(
    effectiveEnv,
    tracker,
    ctx.allowMockToneFallback ?? mode === 'mock'
  );
  const imageGen = adapters.imageGen ?? (mode === 'mock' ? new MockImageGenAdapter(tracker) : null);
  const { ffmpegPath, ffprobePath } = resolveMediaBinaries(effectiveEnv);
  const outputRoot = path.resolve(ctx.outputRoot);

  // 1. Story Research & Signal Discovery (Trend Research Agent)
  if (stageRun.stageName === 'story_research') {
    const priorSeries = await StorySeriesModel.find({ _id: { $ne: series._id } })
      .sort({ createdAt: -1 })
      .limit(15)
      .select('title englishTitle theme')
      .lean();
    const avoidThemes = priorSeries
      .map((s) => String((s.theme as { themeTitle?: string })?.themeTitle ?? s.englishTitle ?? ''))
      .filter(Boolean);

    const researchTimestamp = new Date();
    const researchSources = await collectCandidateSignals({
      mode,
      searchAdapter: adapters.search,
    });

    await StorySeriesModel.updateOne(
      { _id: series._id },
      {
        $set: {
          researchSources: researchSources as unknown as Array<Record<string, unknown>>,
          researchTimestamp,
          productionStatus: 'researching',
        },
      }
    );

    if (ctx.beforeStageCommit) await ctx.beforeStageCommit(stageRun, series);
    await markStageCompletedAtomically({
      stageRun,
      artifactRefs: { researchSources, researchTimestamp, avoidThemes },
      additionalCostUsd: tracker.getNewCostUsd(),
      nextStages: [{ stageName: 'trend_analysis', workUnitKey: 'main' }],
    });
    return;
  }

  // 2. Trend Analysis & Concept Selection (Trend Analysis Agent)
  if (stageRun.stageName === 'trend_analysis') {
    const researchCkpt = await getCompletedStageArtifacts<{
      researchSources: ThemeSourceEvidence[];
      researchTimestamp: string | Date;
      avoidThemes?: string[];
    }>(series._id, 'story_research', 'main');

    const themeSel = await scoreAndSelectStoryTheme({
      mode,
      llm: adapters.llm,
      researchSources: researchCkpt.researchSources,
      researchTimestamp: new Date(researchCkpt.researchTimestamp),
      language: series.language,
      avoidThemes: researchCkpt.avoidThemes ?? [],
    });

    const requestedEpisodesCount = (series.theme as { requestedEpisodesCount?: number } | undefined)
      ?.requestedEpisodesCount;

    await StorySeriesModel.updateOne(
      { _id: series._id },
      {
        $set: {
          theme: {
            ...themeSel.selectedTheme,
            whySelected: themeSel.whySelected,
            candidates: themeSel.candidates,
            ...(requestedEpisodesCount ? { requestedEpisodesCount } : {}),
          },
          researchSources: themeSel.researchSources as unknown as Array<Record<string, unknown>>,
          researchTimestamp: themeSel.researchTimestamp,
          originalityReport: { originalitySummary: themeSel.originalitySummary },
          productionStatus: 'generating_bible',
        },
      }
    );

    const reportKey = ObjectKeys.storyResearchReport(series.seriesId);
    const reportBuf = Buffer.from(
      JSON.stringify(
        {
          seriesId: series.seriesId,
          researchTimestamp: themeSel.researchTimestamp,
          selectedTheme: themeSel.selectedTheme,
          whySelected: themeSel.whySelected,
          originalitySummary: themeSel.originalitySummary,
          candidates: themeSel.candidates,
          researchSources: themeSel.researchSources,
        },
        null,
        2
      ),
      'utf8'
    );
    await ctx.storage.uploadBuffer(reportBuf, reportKey, 'application/json; charset=utf-8', 'research-report.json');
    await ctx.storage.headObject(reportKey);

    if (ctx.beforeStageCommit) await ctx.beforeStageCommit(stageRun, series);
    await markStageCompletedAtomically({
      stageRun,
      artifactRefs: { themeSelection: themeSel, researchReportKey: reportKey },
      additionalCostUsd: tracker.getNewCostUsd(),
      nextStages: [{ stageName: 'story_bible', workUnitKey: 'main' }],
    });
    return;
  }

  // 3. Story Bible & Episode Arc Planning (Story Writer Agent)
  if (stageRun.stageName === 'story_bible') {
    let themeSelection: TrendToStorySelectionResult | undefined;
    const analysisRun = await StoryStageRunModel.findOne({
      seriesObjectId: series._id,
      stageName: 'trend_analysis',
      workUnitKey: 'main',
      status: 'completed',
    }).lean();
    if (analysisRun?.artifactRefs && (analysisRun.artifactRefs as { themeSelection?: TrendToStorySelectionResult }).themeSelection) {
      themeSelection = (analysisRun.artifactRefs as { themeSelection: TrendToStorySelectionResult }).themeSelection;
    } else {
      const legacyCkpt = await getCompletedStageArtifacts<{ themeSelection: TrendToStorySelectionResult }>(
        series._id,
        'story_research',
        'main'
      );
      themeSelection = legacyCkpt.themeSelection;
    }

    const requestedEpisodesCount = (series.theme as { requestedEpisodesCount?: number } | undefined)
      ?.requestedEpisodesCount;
    const episodesPerSeries = requestedEpisodesCount ?? effectiveEnv.EPISODES_PER_SERIES;

    const storyBible = await generateStoryBibleOnly({
      mode,
      llm: adapters.llm,
      themeSelection,
      episodesPerSeries,
      language: series.language,
    });

    const bibleKey = ObjectKeys.storyBible(series.seriesId);
    await ctx.storage.uploadBuffer(
      Buffer.from(JSON.stringify(storyBible, null, 2), 'utf8'),
      bibleKey,
      'application/json; charset=utf-8',
      'story-bible.json'
    );

    await StorySeriesModel.updateOne(
      { _id: series._id },
      {
        $set: {
          title: storyBible.seriesTitle,
          englishTitle: storyBible.englishTitle,
          storyBible,
          visualStyleLock: storyBible.visualStyleLock,
          originalityReport: storyBible.originalityReport,
          characterReferences: storyBible.characters.map((c) => c.characterId),
          productionStatus: 'generating_bible',
        },
      }
    );

    if (ctx.beforeStageCommit) await ctx.beforeStageCommit(stageRun, series);
    await markStageCompletedAtomically({
      stageRun,
      artifactRefs: { bibleKey, storyBible, themeSelection },
      additionalCostUsd: tracker.getNewCostUsd(),
      nextStages: [{ stageName: 'fact_check', workUnitKey: 'main' }],
    });
    return;
  }

  // 4. Story Fact Check, Anti-Copy & Policy Gate (Fact Checking Agent)
  if (stageRun.stageName === 'fact_check') {
    const bibleCkpt = await getCompletedStageArtifacts<{
      storyBible: StoryBible;
      themeSelection: TrendToStorySelectionResult;
    }>(series._id, 'story_bible', 'main');

    const factReport = await verifyStoryFactAndOriginality({
      mode,
      llm: adapters.llm,
      storyBible: bibleCkpt.storyBible,
      themeSelection: bibleCkpt.themeSelection,
    });

    if (!factReport.passed) {
      throw new Error(`Fact check gate failed: ${factReport.issues.join('; ') || 'originality check failed'}`);
    }

    await StorySeriesModel.updateOne(
      { _id: series._id },
      {
        $set: {
          originalityReport: {
            ...bibleCkpt.storyBible.originalityReport,
            factCheck: factReport,
          },
          productionStatus: 'generating_characters',
        },
      }
    );

    if (ctx.beforeStageCommit) await ctx.beforeStageCommit(stageRun, series);
    await markStageCompletedAtomically({
      stageRun,
      artifactRefs: { factReport },
      additionalCostUsd: tracker.getNewCostUsd(),
      nextStages: [{ stageName: 'character_refs', workUnitKey: 'main' }],
    });
    return;
  }

  // 5. Character Reference Sheet Generation -> Fans out independent Episode workflows
  if (stageRun.stageName === 'character_refs') {
    const storyBible = series.storyBible as unknown as StoryBible;
    const charDir = path.join(outputRoot, 'series', series.seriesId, 'characters');
    const characters = await generateCharacterReferenceSheets({
      env: effectiveEnv,
      mode,
      seriesObjectId: series._id,
      seriesKey: series.seriesId,
      storyBible,
      imageGen,
      storage: ctx.storage,
      outputDir: charDir,
    });

    await StorySeriesModel.updateOne(
      { _id: series._id },
      { $set: { productionStatus: 'producing_episodes' } }
    );

    if (ctx.beforeStageCommit) await ctx.beforeStageCommit(stageRun, series);
    const requestedEpisodesCount = (series.theme as { requestedEpisodesCount?: number } | undefined)
      ?.requestedEpisodesCount;
    const totalEpisodes =
      storyBible.fiveEpisodeMap?.length || requestedEpisodesCount || effectiveEnv.EPISODES_PER_SERIES;
    const epPlanStages = Array.from({ length: totalEpisodes }, (_, idx) => {
      const epNum = idx + 1;
      return {
        stageName: 'episode_scene_plan' as const,
        workUnitKey: `ep${epNum}_v${series.currentVersion}`,
        episodeNumber: epNum,
        renderVersion: series.currentVersion,
      };
    });

    await markStageCompletedAtomically({
      stageRun,
      artifactRefs: {
        characterIds: characters.map((c) => c.characterId),
        charDir,
      },
      additionalCostUsd: tracker.getNewCostUsd(),
      nextStages: epPlanStages,
    });
    return;
  }

  // 10. Series Continuity QA (series-level stage; runs before episodeNumber guard)
  if (stageRun.stageName === 'series_continuity_qa') {
    const storyBible = series.storyBible as unknown as StoryBible;
    const allEps = await StoryEpisodeModel.find({ seriesId: series._id }).sort({ episodeNumber: 1 });
    const passedPkgs = allEps
      .filter((e) => e.productionStatus === 'qa_passed')
      .map((e) => e.script as unknown as EpisodeScriptPackage);

    if (passedPkgs.length === 0) {
      throw new Error(`No qa_passed episodes available for Story Continuity QA in ${series.seriesId}`);
    }

    const storyQa = await runSeriesStoryQa({
      mode,
      llm: adapters.llm,
      storyBible,
      episodes: passedPkgs,
    });

    await StoryEpisodeModel.updateMany({ seriesId: series._id }, { $set: { storyQa } });
    await StorySeriesModel.updateOne(
      { _id: series._id },
      {
        $set: {
          'storyBible.storyQa': storyQa,
          productionStatus: storyQa.passed ? 'qa_pending' : 'failed',
          ...(storyQa.passed ? {} : { lastError: `Story QA failed: ${storyQa.defects.join('; ')}` }),
        },
      }
    );

    if (!storyQa.passed) {
      throw new Error(`Series Continuity QA failed: ${storyQa.defects.join('; ')}`);
    }

    if (ctx.beforeStageCommit) await ctx.beforeStageCommit(stageRun, series);
    await markStageCompletedAtomically({
      stageRun,
      artifactRefs: { storyQa },
      additionalCostUsd: tracker.getNewCostUsd(),
      nextStages: [{ stageName: 'telegram_dispatch', workUnitKey: 'main' }],
    });
    return;
  }

  // 11. Telegram Preview Dispatch (series-level stage; runs before episodeNumber guard)
  if (stageRun.stageName === 'telegram_dispatch') {
    const allEps = await StoryEpisodeModel.find({ seriesId: series._id }).sort({ episodeNumber: 1 });
    const passedEps = allEps.filter((e) => e.productionStatus === 'qa_passed');
    const failedEps = allEps.filter((e) => e.productionStatus !== 'qa_passed');

    const adminChatId = getConfiguredAdminChatId(effectiveEnv);
    const tgClient =
      ctx.telegramClient ??
      (isTelegramEnabled(effectiveEnv) && adminChatId
        ? new HttpTelegramClient(effectiveEnv.TELEGRAM_BOT_TOKEN!)
        : undefined);

    if (tgClient && passedEps.length > 0) {
      await sendStorySeriesReviewToTelegram({
        env: effectiveEnv,
        client: tgClient,
        series,
        episodes: passedEps,
        storage: ctx.storage,
      });

      // Clean temporary local media once B2 cloud uploads & Telegram preview upload succeed
      if (mode === 'live') {
        let allMastersInCloud = true;
        for (const ep of passedEps) {
          const masterKey = ep.finalVideo?.masterKey;
          if (!masterKey) {
            allMastersInCloud = false;
            break;
          }
          const head = await ctx.storage.headObject(masterKey).catch(() => ({ exists: false }));
          if (!head.exists) {
            allMastersInCloud = false;
            break;
          }
        }
        if (allMastersInCloud) {
          await rm(path.join(outputRoot, 'series', series.seriesId), { recursive: true, force: true }).catch(
            () => undefined
          );
        }
      }

      if (failedEps.length > 0 && adminChatId) {
        const failedSummary = failedEps
          .map((f) => `Ep ${f.episodeNumber} (${f.productionStatus}: ${f.lastError ?? 'error'})`)
          .join('; ');
        await tgClient
          .sendMessage({
            chatId: adminChatId,
            text: `⚠️ Note for <code>${series.seriesId}</code>: ${failedEps.length} episode(s) failed and were excluded from approval: ${failedSummary}`,
            parseMode: 'HTML',
          })
          .catch(() => undefined);
      }
    } else if (!isTelegramEnabled(effectiveEnv) || !adminChatId) {
      // Allow local offline pipelines without Telegram credentials to still reach awaiting_approval cleanly
      await StorySeriesModel.updateOne(
        { _id: series._id },
        { $set: { approvalStatus: 'awaiting_approval', productionStatus: 'awaiting_approval' } }
      );
      await StoryEpisodeModel.updateMany(
        { _id: { $in: passedEps.map((e) => e._id) } },
        { $set: { approvalStatus: 'awaiting_approval', productionStatus: 'ready_for_review' } }
      );
    }

    if (ctx.beforeStageCommit) await ctx.beforeStageCommit(stageRun, series);
    await markStageCompletedAtomically({
      stageRun,
      artifactRefs: {
        dispatchedEpisodes: passedEps.map((e) => e.episodeNumber),
        excludedFailedEpisodes: failedEps.map((e) => e.episodeNumber),
      },
      additionalCostUsd: 0,
    });
    logger.info(
      { seriesId: series.seriesId, dispatchedCount: passedEps.length, failedCount: failedEps.length },
      'Story series Telegram dispatch stage completed'
    );
    return;
  }

  // Stages 4..9 operate on an independent episode
  const episodeNumber = stageRun.episodeNumber;
  if (!episodeNumber) {
    throw new Error(`Stage ${stageRun.stageName} requires episodeNumber`);
  }
  const renderVersion = stageRun.renderVersion ?? 1;
  const epWorkKey = stageRun.workUnitKey;
  const epBaseDir = path.join(outputRoot, 'series', series.seriesId, `ep${episodeNumber}_v${renderVersion}`);
  await mkdir(epBaseDir, { recursive: true });

  // 4. Episode Scene Planning
  if (stageRun.stageName === 'episode_scene_plan') {
    const storyBible = series.storyBible as unknown as StoryBible;
    const epPkg = await generateSingleEpisodeScript({
      mode,
      llm: adapters.llm,
      storyBible,
      episodeNumber,
      targetDurationSec: effectiveEnv.EPISODE_TARGET_DURATION_SEC,
      minDurationSec: effectiveEnv.EPISODE_MIN_DURATION_SEC,
      maxDurationSec: effectiveEnv.EPISODE_MAX_DURATION_SEC,
    });

    const epId = `ep_${series.seriesId}_${episodeNumber}`;
    const epDoc = await StoryEpisodeModel.findOneAndUpdate(
      { seriesId: series._id, episodeNumber },
      {
        $setOnInsert: {
          episodeId: epId,
          seriesId: series._id,
          seriesKey: series.seriesId,
          episodeNumber,
          approvalStatus: 'pending',
          youtubeUploadStatus: 'not_uploaded',
        },
        $set: {
          title: epPkg.title,
          synopsis: epPkg.synopsis,
          recap: epPkg.recap,
          script: epPkg,
          sceneBreakdown: epPkg.scenes,
          renderVersion,
          productionStatus: 'producing',
        },
      },
      { upsert: true, returnDocument: 'after' }
    );

    await StorySeriesModel.updateOne(
      { _id: series._id },
      { $addToSet: { episodeIds: epDoc!._id } }
    );

    const screenplayKey = ObjectKeys.episodeScreenplay(series.seriesId, episodeNumber, renderVersion);
    await ctx.storage.uploadBuffer(
      Buffer.from(JSON.stringify(epPkg, null, 2), 'utf8'),
      screenplayKey,
      'application/json; charset=utf-8',
      'screenplay.json'
    );
    await ctx.storage.headObject(screenplayKey);

    if (ctx.beforeStageCommit) await ctx.beforeStageCommit(stageRun, series);
    await markStageCompletedAtomically({
      stageRun,
      artifactRefs: { episodeId: epDoc!.episodeId, screenplayKey, epPkg },
      additionalCostUsd: tracker.getNewCostUsd(),
      nextStages: [
        {
          stageName: 'episode_images',
          workUnitKey: epWorkKey,
          episodeNumber,
          renderVersion,
        },
      ],
    });
    return;
  }

  // Load episode + characters for Stages 5..9
  const epDoc = await StoryEpisodeModel.findOne({ seriesId: series._id, episodeNumber });
  if (!epDoc) {
    throw new Error(`Missing StoryEpisode document for ${series.seriesId} Ep ${episodeNumber}`);
  }
  const epPkg = epDoc.script as unknown as EpisodeScriptPackage;
  const storyBible = series.storyBible as unknown as StoryBible;
  const characters = await CharacterAssetModel.find({ seriesId: series._id });

  // 5. Episode Image Generation (checkpoint-resumable per scene image)
  if (stageRun.stageName === 'episode_images') {
    const visuals = await generateEpisodeSceneVisuals({
      env: effectiveEnv,
      mode,
      seriesKey: series.seriesId,
      episodeNumber,
      renderVersion,
      storyBible,
      characters,
      scenes: epPkg.scenes,
      imageGen,
      storage: ctx.storage,
      outputDir: path.join(epBaseDir, 'scenes'),
      ffmpegPath,
    });

    await StoryEpisodeModel.updateOne(
      { _id: epDoc._id },
      { $set: { visualAssets: visuals } }
    );

    if (ctx.beforeStageCommit) await ctx.beforeStageCommit(stageRun, series);
    await markStageCompletedAtomically({
      stageRun,
      artifactRefs: { visuals },
      additionalCostUsd: tracker.getNewCostUsd(),
      nextStages: [
        {
          stageName: 'episode_audio',
          workUnitKey: epWorkKey,
          episodeNumber,
          renderVersion,
        },
      ],
    });
    return;
  }

  // 6. Episode Narration & Audio Generation
  if (stageRun.stageName === 'episode_audio') {
    const audioBundle = await generateEpisodeAudioBundle({
      tts: adapters.tts,
      ffmpegPath,
      ffprobePath,
      storage: ctx.storage,
      seriesKey: series.seriesId,
      episodeNumber,
      renderVersion,
      scenes: epPkg.scenes,
      characters,
      audioDir: path.join(epBaseDir, 'audio'),
      mode,
    });

    const serializedAudio: SerializedAudioArtifact = {
      speechPerScenePaths: Array.from(audioBundle.speechPerScenePaths.entries()),
      sceneDurationsMs: Array.from(audioBundle.sceneDurationsMs.entries()),
      subtitleCues: audioBundle.subtitleCues,
      totalSpeechDurationMs: audioBundle.totalSpeechDurationMs,
      sfxTracks: audioBundle.sfxTracks,
      musicStemPath: audioBundle.musicStemPath,
      audioRecords: audioBundle.audioRecords,
    };

    await StoryEpisodeModel.updateOne(
      { _id: epDoc._id },
      {
        $set: {
          audioAssets: audioBundle.audioRecords,
          duration: Number((audioBundle.totalSpeechDurationMs / 1000).toFixed(2)),
        },
      }
    );

    if (ctx.beforeStageCommit) await ctx.beforeStageCommit(stageRun, series);
    await markStageCompletedAtomically({
      stageRun,
      artifactRefs: { serializedAudio },
      additionalCostUsd: tracker.getNewCostUsd(),
      nextStages: [
        {
          stageName: 'episode_animation',
          workUnitKey: epWorkKey,
          episodeNumber,
          renderVersion,
        },
      ],
    });
    return;
  }

  // 7. Episode Animation (checkpoint-resumable per scene clip, bounded FFmpeg concurrency)
  if (stageRun.stageName === 'episode_animation') {
    const [{ visuals }, { serializedAudio }] = await Promise.all([
      getCompletedStageArtifacts<{ visuals: GeneratedSceneVisualRecord[] }>(
        series._id,
        'episode_images',
        epWorkKey
      ),
      getCompletedStageArtifacts<{ serializedAudio: SerializedAudioArtifact }>(
        series._id,
        'episode_audio',
        epWorkKey
      ),
    ]);

    // Ensure scene visual files and character reference sheets exist on disk
    for (const v of visuals) {
      if (!existsSync(v.localPath) && v.storageKey) {
        await mkdir(path.dirname(v.localPath), { recursive: true });
        await ctx.storage.downloadFile(v.storageKey, v.localPath);
      }
    }
    for (const ch of characters) {
      const ref = ch.referenceImages?.[0];
      if (ref?.localPath && !existsSync(ref.localPath) && ref.storageKey) {
        await mkdir(path.dirname(ref.localPath), { recursive: true });
        await ctx.storage.downloadFile(ref.storageKey, ref.localPath);
      }
    }

    const clips = await animateEpisodeScenes({
      ffmpegPath,
      scenes: epPkg.scenes,
      visuals,
      sceneDurationsMs: new Map(serializedAudio.sceneDurationsMs),
      episodeNumber,
      outputDir: path.join(epBaseDir, 'anim'),
      scratchDir: path.join(epBaseDir, 'scratch'),
      fps: 30,
      useBangMotionCards: mode === 'live',
      useArticulatedPuppet: mode === 'live',
      characters,
      audioRecords: serializedAudio.audioRecords,
      ffmpegConcurrency: effectiveEnv.STORY_FFMPEG_CONCURRENCY,
      skipExistingClips: true,
    });

    for (const clip of clips) {
      if (existsSync(clip.mp4Path)) {
        const clipKey = ObjectKeys.episodeAnimClip(series.seriesId, episodeNumber, renderVersion, clip.sceneId);
        await ctx.storage.uploadFile(clip.mp4Path, clipKey, 'video/mp4');
        await ctx.storage.headObject(clipKey);
      }
    }

    if (ctx.beforeStageCommit) await ctx.beforeStageCommit(stageRun, series);
    await markStageCompletedAtomically({
      stageRun,
      artifactRefs: { clips },
      additionalCostUsd: tracker.getNewCostUsd(),
      nextStages: [
        {
          stageName: 'episode_render',
          workUnitKey: epWorkKey,
          episodeNumber,
          renderVersion,
        },
      ],
    });
    return;
  }

  // 8. Episode Rendering
  if (stageRun.stageName === 'episode_render') {
    const [{ visuals }, { serializedAudio }, { clips }] = await Promise.all([
      getCompletedStageArtifacts<{ visuals: GeneratedSceneVisualRecord[] }>(
        series._id,
        'episode_images',
        epWorkKey
      ),
      getCompletedStageArtifacts<{ serializedAudio: SerializedAudioArtifact }>(
        series._id,
        'episode_audio',
        epWorkKey
      ),
      getCompletedStageArtifacts<{ clips: AnimatedSceneClipResult[] }>(
        series._id,
        'episode_animation',
        epWorkKey
      ),
    ]);

    const audioBundle: EpisodeAudioBundle = {
      speechPerScenePaths: new Map(serializedAudio.speechPerScenePaths),
      sceneDurationsMs: new Map(serializedAudio.sceneDurationsMs),
      subtitleCues: serializedAudio.subtitleCues,
      totalSpeechDurationMs: serializedAudio.totalSpeechDurationMs,
      sfxTracks: serializedAudio.sfxTracks,
      musicStemPath: serializedAudio.musicStemPath,
      audioRecords: serializedAudio.audioRecords,
    };

    const renderOut = await renderStoryEpisode({
      ffmpegPath,
      seriesKey: series.seriesId,
      episode: epPkg,
      renderVersion,
      clips,
      visuals,
      audioBundle,
      storage: ctx.storage,
      outputRoot,
    });

    await StoryEpisodeModel.updateOne(
      { _id: epDoc._id },
      {
        $set: {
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
          productionStatus: 'rendered',
        },
      }
    );

    if (ctx.beforeStageCommit) await ctx.beforeStageCommit(stageRun, series);
    await markStageCompletedAtomically({
      stageRun,
      artifactRefs: { renderOut },
      additionalCostUsd: tracker.getNewCostUsd(),
      nextStages: [
        {
          stageName: 'episode_qa',
          workUnitKey: epWorkKey,
          episodeNumber,
          renderVersion,
        },
      ],
    });
    return;
  }

  // 9. Episode Technical, Creative, Audio & Copyright QA
  if (stageRun.stageName === 'episode_qa') {
    const [{ visuals }, { serializedAudio }, { clips }, { renderOut }] = await Promise.all([
      getCompletedStageArtifacts<{ visuals: GeneratedSceneVisualRecord[] }>(
        series._id,
        'episode_images',
        epWorkKey
      ),
      getCompletedStageArtifacts<{ serializedAudio: SerializedAudioArtifact }>(
        series._id,
        'episode_audio',
        epWorkKey
      ),
      getCompletedStageArtifacts<{ clips: AnimatedSceneClipResult[] }>(
        series._id,
        'episode_animation',
        epWorkKey
      ),
      getCompletedStageArtifacts<{ renderOut: EpisodeRenderOutput }>(
        series._id,
        'episode_render',
        epWorkKey
      ),
    ]);

    const audioBundle: EpisodeAudioBundle = {
      speechPerScenePaths: new Map(serializedAudio.speechPerScenePaths),
      sceneDurationsMs: new Map(serializedAudio.sceneDurationsMs),
      subtitleCues: serializedAudio.subtitleCues,
      totalSpeechDurationMs: serializedAudio.totalSpeechDurationMs,
      sfxTracks: serializedAudio.sfxTracks,
      musicStemPath: serializedAudio.musicStemPath,
      audioRecords: serializedAudio.audioRecords,
    };

    const qa = await runEpisodeQaSuite({
      ffmpegPath,
      ffprobePath,
      mode,
      llm: adapters.llm,
      seriesKey: series.seriesId,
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

    await StoryEpisodeModel.updateOne(
      { _id: epDoc._id },
      {
        $set: {
          technicalQa: qa.technicalQa,
          creativeQa: qa.creativeQa,
          audioQa: qa.audioQa,
          copyrightQa: qa.copyrightQa,
          productionStatus: qa.overallPassed ? 'qa_passed' : 'qa_failed',
          ...(qa.overallPassed ? {} : { lastError: 'Episode QA failed' }),
        },
      }
    );

    const contactSheetKey = ObjectKeys.episodeContactSheet(series.seriesId, episodeNumber, renderVersion);
    const contactSheetPath = (qa.creativeQa as { contactSheetPath?: string } | undefined)?.contactSheetPath;
    if (typeof contactSheetPath === 'string' && existsSync(contactSheetPath)) {
      await ctx.storage.uploadFile(contactSheetPath, contactSheetKey, 'image/png');
      await ctx.storage.headObject(contactSheetKey);
    }
    const qaReportKey = ObjectKeys.episodeQaReport(series.seriesId, episodeNumber, renderVersion);
    await ctx.storage.uploadBuffer(
      Buffer.from(JSON.stringify(qa, null, 2), 'utf8'),
      qaReportKey,
      'application/json; charset=utf-8',
      'qa-report.json'
    );
    await ctx.storage.headObject(qaReportKey);

    if (ctx.beforeStageCommit) await ctx.beforeStageCommit(stageRun, series);
    await markStageCompletedAtomically({
      stageRun,
      artifactRefs: { qaOverallPassed: qa.overallPassed, contactSheetKey, qaReportKey },
      additionalCostUsd: tracker.getNewCostUsd(),
    });

    await maybeAdvanceSeriesAfterEpisodeTerminal(series._id);
    return;
  }
}
