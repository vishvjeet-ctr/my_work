import { Queue, Worker } from 'bullmq';
import { Redis } from 'ioredis';
import { createPipelineAdapters } from '../adapters/factory.js';
import { YouTubeResearchAdapter } from '../adapters/youtube/youtubeResearch.js';
import { AppEnv, isTelegramEnabled } from '../config/env.js';
import { FactoryControlModel, JobModel, StorySeriesModel, TopicModel } from '../db/models/index.js';
import { enqueueTopicById, runMultiCategoryTrendRadar } from '../research/trendRadar.js';
import { createObjectStorage } from '../storage/factory.js';
import { ObjectStorageProvider } from '../storage/interfaces.js';
import { runDailyStorySeriesPipeline } from '../story/seriesOrchestrator.js';
import { enqueueDailyStorySeriesJob } from '../story/storyWorkflow.js';
import { HttpTelegramClient } from '../telegram/telegramClient.js';
import { sendTopicApprovalRequestToTelegram } from '../telegram/telegramNotifier.js';
import { ensureFactoryControl, getConfiguredAdminChatId } from '../telegram/telegramSetup.js';
import { logger } from '../utils/logger.js';
import { UsageTracker } from '../utils/usageTracker.js';

export const DEFAULT_SCHEDULER_QUEUE_NAME = 'yt-factory-scheduler';
export const TREND_SCAN_SCHEDULER_ID = 'scheduler:trend_scan';
export const DAILY_SHORT_SCHEDULER_ID = 'scheduler:daily_short';
export const DAILY_STORY_SERIES_SCHEDULER_ID = 'scheduler:daily_story_series';

export interface SchedulerJobPayload {
  task: 'trend_scan' | 'daily_short' | 'daily_story_series';
}

/**
 * Formats a Date into `YYYY-MM-DD` in the configured IANA timezone (default `Asia/Kolkata`).
 */
export function getLocalDateKey(date: Date, timeZone: string): string {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(date);
  const y = parts.find((p) => p.type === 'year')?.value ?? '2026';
  const m = parts.find((p) => p.type === 'month')?.value ?? '01';
  const d = parts.find((p) => p.type === 'day')?.value ?? '01';
  return `${y}-${m}-${d}`;
}

function normalizeTitleKey(title: string): string {
  return title.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
}

/**
 * Runs scheduled Trend Radar discovery across enabled categories.
 */
export async function executeScheduledTrendScan(env: AppEnv): Promise<{
  skippedPaused: boolean;
  discoveredCount: number;
}> {
  const ctrl = await ensureFactoryControl(env);
  if (ctrl?.paused || ctrl?.emergencyStop) {
    logger.info('Scheduled trend scan skipped because factory automation is paused or emergency-stopped.');
    return { skippedPaused: true, discoveredCount: 0 };
  }

  const effectiveEnv = { ...env, PIPELINE_MODE: env.PIPELINE_MODE };
  const tracker = new UsageTracker(effectiveEnv.MAX_JOB_COST_USD, 0);
  const adapters = createPipelineAdapters(effectiveEnv, tracker, true);
  const youtubeAdapter = new YouTubeResearchAdapter({
    mode: effectiveEnv.PIPELINE_MODE,
    youtubeApiKey: effectiveEnv.YOUTUBE_API_KEY,
    searchAdapter: adapters.search,
    usageTracker: tracker,
  });

  const report = await runMultiCategoryTrendRadar({
    mode: effectiveEnv.PIPELINE_MODE,
    forceRefresh: false,
    maxTopicsPerCategory: 2,
    llm: adapters.llm,
    searchAdapter: adapters.search,
    youtubeAdapter,
    usageTracker: tracker,
  });

  await FactoryControlModel.updateOne(
    { key: 'default' },
    { $set: { lastTrendScanAt: new Date() } }
  );

  // Notify single admin in Telegram for any sensitive topics (e.g. politics, world_news) awaiting approval
  if (isTelegramEnabled(env) && getConfiguredAdminChatId(env)) {
    const awaitingTopicIds = report.categories
      .flatMap((c) => c.topicsSaved)
      .filter((t) => t.status === 'awaiting_approval' || t.approvalState === 'awaiting_approval')
      .map((t) => t.topicId);

    if (awaitingTopicIds.length > 0) {
      const tgClient = new HttpTelegramClient(env.TELEGRAM_BOT_TOKEN!);
      for (const topicId of awaitingTopicIds) {
        await sendTopicApprovalRequestToTelegram({ env, client: tgClient, topicId }).catch((err) => {
          logger.warn({ topicId, err: String(err) }, 'Non-fatal error dispatching topic approval to Telegram');
        });
      }
    }
  }

  const discoveredCount = report.categories.reduce(
    (sum, c) => sum + c.topicsSaved.length,
    0
  );
  return { skippedPaused: false, discoveredCount };
}

/**
 * Executes the daily automated Short selection and enqueue flow safely:
 * - Respects /pause
 * - Enforces dailyTargetCount per calendar date in Asia/Kolkata atomically
 * - Excludes awaiting_approval / rejected topics and any topic already produced
 * - Never auto-publishes to YouTube
 */
export async function executeScheduledDailyShort(
  env: AppEnv,
  options?: { now?: Date; forceScan?: boolean; modeOverride?: 'mock' | 'live' }
): Promise<{
  status: 'enqueued' | 'skipped_paused' | 'skipped_daily_quota_met' | 'no_eligible_topic';
  dateKey: string;
  runId?: string;
  topicId?: string;
  topicTitle?: string;
}> {
  const now = options?.now ?? new Date();
  const mode = options?.modeOverride ?? env.PIPELINE_MODE;
  const ctrl = await ensureFactoryControl(env);
  const tz = ctrl?.timezone ?? env.DAILY_TIMEZONE;
  const dateKey = getLocalDateKey(now, tz);

  if (ctrl?.paused || ctrl?.emergencyStop) {
    return { status: 'skipped_paused', dateKey };
  }

  const targetCount = ctrl?.dailyTargetCount ?? env.DAILY_SHORTS_TARGET;
  const countField = `dailyRunCounts.${dateKey}`;

  // Atomic quota check-and-increment in MongoDB to survive duplicate BullMQ scheduler ticks
  const slotClaimed = await FactoryControlModel.findOneAndUpdate(
    {
      key: 'default',
      paused: false,
      emergencyStop: { $ne: true },
      $or: [
        { [countField]: { $exists: false } },
        { [countField]: { $lt: targetCount } },
      ],
    },
    {
      $inc: { [countField]: 1 },
      $set: { lastDailyGenerationAt: now },
    },
    { returnDocument: 'after' }
  );

  if (!slotClaimed) {
    return { status: 'skipped_daily_quota_met', dateKey };
  }

  try {
    if (options?.forceScan ?? true) {
      await executeScheduledTrendScan({ ...env, PIPELINE_MODE: mode }).catch((err) => {
        logger.warn({ err: String(err) }, 'Pre-daily trend scan encountered non-fatal error');
      });
    }

    const [eligibleTopics, existingJobs, coveredTopics] = await Promise.all([
      TopicModel.find({
        status: 'queued',
        approvalState: { $nin: ['awaiting_approval', 'rejected'] },
      })
        .sort({ 'explainableScore.overall': -1, updatedAt: -1 })
        .limit(40)
        .lean(),
      JobModel.find({})
        .select('topicId topicSnapshot.topic')
        .lean(),
      TopicModel.find({ status: { $in: ['in_progress', 'completed'] } })
        .select('_id title')
        .lean(),
    ]);

    const usedTopicIds = new Set([
      ...existingJobs.map((j) => j.topicId.toString()),
      ...coveredTopics.map((t) => t._id.toString()),
    ]);
    const usedTitleKeys = new Set(
      [
        ...existingJobs.map((j) => normalizeTitleKey(j.topicSnapshot?.topic ?? '')),
        ...coveredTopics.map((t) => normalizeTitleKey(t.title ?? '')),
      ].filter(Boolean)
    );

    const chosen = eligibleTopics.find(
      (t) =>
        !usedTopicIds.has(t._id.toString()) &&
        !usedTitleKeys.has(normalizeTitleKey(t.title))
    );

    if (!chosen) {
      await FactoryControlModel.updateOne({ key: 'default' }, { $inc: { [countField]: -1 } });
      return { status: 'no_eligible_topic', dateKey };
    }

    const runId = `daily_${dateKey.replace(/-/g, '')}_${chosen._id.toString().slice(-6)}`;
    const enqueued = await enqueueTopicById(chosen._id.toString(), {
      mode,
      runId,
      durationSec: 30,
      maxBudgetUsd: env.MAX_JOB_COST_USD,
    });

    return {
      status: 'enqueued',
      dateKey,
      runId: enqueued.job.runId,
      topicId: chosen._id.toString(),
      topicTitle: chosen.title,
    };
  } catch (err) {
    await FactoryControlModel.updateOne({ key: 'default' }, { $inc: { [countField]: -1 } }).catch(() => undefined);
    throw err;
  }
}

/**
 * Thin scheduler tick for the daily 5-episode animated story series:
 * checks /pause, enforces DAILY_SERIES_TARGET and MAX_QUEUED_SERIES, creates the StorySeries,
 * and atomically enqueues the initial `story_research` stage via Transactional Outbox.
 * Never performs image generation, TTS, or FFmpeg rendering inside the scheduler.
 */
export async function executeScheduledDailyStorySeries(
  env: AppEnv,
  options?: {
    now?: Date;
    modeOverride?: 'mock' | 'live';
    storage?: ObjectStorageProvider;
    seriesIdOverride?: string;
    episodesCount?: number;
  }
) {
  const now = options?.now ?? new Date();
  const ctrl = await ensureFactoryControl(env);
  const tz = env.SERIES_TIMEZONE || ctrl?.timezone || env.DAILY_TIMEZONE;
  const dateKey = getLocalDateKey(now, tz);

  if (ctrl?.paused || ctrl?.emergencyStop) {
    return { status: 'skipped_paused' as const, dateKey };
  }

  const dailyCount = await StorySeriesModel.countDocuments({
    dateKey,
    productionStatus: { $nin: ['failed', 'rejected'] },
  });
  if (dailyCount >= env.DAILY_SERIES_TARGET) {
    return { status: 'skipped_daily_quota_met' as const, dateKey };
  }

  const queuedCount = await StorySeriesModel.countDocuments({
    approvalStatus: { $in: ['not_ready', 'awaiting_approval', 'regeneration_required'] },
  });
  if (queuedCount >= env.MAX_QUEUED_SERIES) {
    return { status: 'skipped_queue_limit' as const, dateKey };
  }

  const mode = options?.modeOverride ?? env.PIPELINE_MODE;
  const enq = await enqueueDailyStorySeriesJob({
    env,
    dateKey,
    mode,
    seriesIdOverride: options?.seriesIdOverride,
    episodesCount: options?.episodesCount,
    ...(options?.episodesCount === 1 ? { maxBudgetUsd: env.MAX_JOB_COST_USD } : {}),
  });

  return {
    status: 'enqueued' as const,
    dateKey,
    seriesId: enq.series.seriesId,
    initialStageRunId: enq.initialStageRunId,
    outboxEventId: enq.outboxEventId,
  };
}

void runDailyStorySeriesPipeline;

/**
 * Registers durable BullMQ repeatable Job Schedulers (`scheduler:trend_scan`, `scheduler:daily_short`,
 * and `scheduler:daily_story_series`) backed by Redis so schedules survive Node/Docker restarts cleanly.
 */
export async function registerDurableSchedulers(
  schedulerQueue: Queue<SchedulerJobPayload>,
  env: AppEnv
): Promise<{ trendScanId: string; dailyShortId: string; dailyStorySeriesId: string }> {
  const ctrl = await ensureFactoryControl(env);
  const scanMinutes = ctrl?.trendScanIntervalMinutes ?? env.TREND_SCAN_INTERVAL_MIN;
  const cron = ctrl?.dailyScheduleCron ?? env.DAILY_SCHEDULE_CRON;
  const tz = ctrl?.timezone ?? env.DAILY_TIMEZONE;

  await schedulerQueue.upsertJobScheduler(
    TREND_SCAN_SCHEDULER_ID,
    { every: scanMinutes * 60 * 1000 },
    { name: 'trend_scan', data: { task: 'trend_scan' } }
  );

  await schedulerQueue.upsertJobScheduler(
    DAILY_SHORT_SCHEDULER_ID,
    { pattern: cron, tz },
    { name: 'daily_short', data: { task: 'daily_short' } }
  );

  await schedulerQueue.upsertJobScheduler(
    DAILY_STORY_SERIES_SCHEDULER_ID,
    { pattern: env.SERIES_GENERATION_CRON, tz: env.SERIES_TIMEZONE },
    { name: 'daily_story_series', data: { task: 'daily_story_series' } }
  );

  return {
    trendScanId: TREND_SCAN_SCHEDULER_ID,
    dailyShortId: DAILY_SHORT_SCHEDULER_ID,
    dailyStorySeriesId: DAILY_STORY_SERIES_SCHEDULER_ID,
  };
}

/**
 * Starts the BullMQ Worker that executes recurring scheduler ticks (`trend_scan`, `daily_short`, `daily_story_series`).
 */
export function startSchedulerWorker(params: {
  redisConnection: Redis;
  env: AppEnv;
  queueName?: string;
}): Worker<SchedulerJobPayload> {
  const queueName = params.queueName ?? DEFAULT_SCHEDULER_QUEUE_NAME;
  return new Worker<SchedulerJobPayload>(
    queueName,
    async (job) => {
      if (job.data.task === 'trend_scan') {
        return executeScheduledTrendScan(params.env);
      }
      if (job.data.task === 'daily_short') {
        if (params.env.CONTENT_MODE === 'animated_story_series') {
          return { skippedSingleShortInStoryMode: true };
        }
        return executeScheduledDailyShort(params.env);
      }
      if (job.data.task === 'daily_story_series') {
        if (params.env.CONTENT_MODE !== 'animated_story_series') {
          return { skippedStorySeriesInSingleMode: true };
        }
        return executeScheduledDailyStorySeries(params.env);
      }
      return { ignored: true };
    },
    {
      connection: params.redisConnection,
      concurrency: 1,
    }
  );
}
