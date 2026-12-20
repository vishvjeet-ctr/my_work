import { randomUUID } from 'node:crypto';
import { ClientSession, Types } from 'mongoose';
import { AppEnv } from '../config/env.js';
import { withMongoTransaction } from '../db/connection.js';
import {
  IStorySeries,
  IStoryStageRun,
  OutboxEventModel,
  StorySeriesModel,
  StoryStageName,
  StoryStageRunModel,
} from '../db/models/index.js';
import { DEFAULT_STORY_QUEUE_NAME, StoryStageDispatchPayload } from '../queue/bullmq.js';

export function buildStoryStageIdempotencyKey(
  seriesId: string,
  stageName: StoryStageName,
  workUnitKey: string,
  stageVersion = 0
): string {
  return `${seriesId}:${stageName}:${workUnitKey}:sv${stageVersion}`;
}

/**
 * Atomically creates (or idempotently skips if duplicate) a StoryStageRun + OutboxEvent inside a session.
 */
export async function insertStoryStageAndOutbox(params: {
  session?: ClientSession;
  seriesObjectId: Types.ObjectId;
  seriesId: string;
  stageName: StoryStageName;
  workUnitKey: string;
  episodeNumber?: number;
  renderVersion?: number;
  stageVersion?: number;
  maxAttempts?: number;
  availableAt?: Date;
  artifactRefs?: Record<string, unknown>;
}): Promise<{ stageRun: IStoryStageRun | null; eventId: string | null; created: boolean }> {
  const {
    session,
    seriesObjectId,
    seriesId,
    stageName,
    workUnitKey,
    episodeNumber,
    renderVersion = 1,
    stageVersion = 0,
    maxAttempts = 3,
    availableAt = new Date(),
    artifactRefs,
  } = params;

  const idempotencyKey = buildStoryStageIdempotencyKey(seriesId, stageName, workUnitKey, stageVersion);
  const existing = await StoryStageRunModel.findOne({ idempotencyKey }).session(session ?? null);
  if (existing) {
    return { stageRun: existing, eventId: null, created: false };
  }

  const eventId = `st_evt_${seriesId}_${stageName}_${workUnitKey}_sv${stageVersion}_${randomUUID().slice(0, 8)}`;

  try {
    const [stageRun] = await StoryStageRunModel.create(
      [
        {
          seriesObjectId,
          seriesId,
          episodeNumber,
          renderVersion,
          stageName,
          workUnitKey,
          stageVersion,
          status: 'queued',
          attempt: 0,
          maxAttempts,
          idempotencyKey,
          artifactRefs,
        },
      ],
      session ? { session } : undefined
    );

    const payload: StoryStageDispatchPayload = {
      eventId,
      seriesObjectId: seriesObjectId.toString(),
      seriesId,
      storyStageRunId: stageRun!._id.toString(),
      stageName,
      workUnitKey,
      episodeNumber,
      renderVersion,
      stageVersion,
    };

    await OutboxEventModel.create(
      [
        {
          eventId,
          eventType: `story.${stageName}`,
          targetQueue: DEFAULT_STORY_QUEUE_NAME,
          seriesObjectId,
          storyStageRunId: stageRun!._id,
          payload: payload as unknown as Record<string, unknown>,
          status: 'pending',
          availableAt,
        },
      ],
      session ? { session } : undefined
    );

    return { stageRun: stageRun!, eventId, created: true };
  } catch (err) {
    const code = (err as { code?: number }).code;
    if (code === 11000) {
      if (session) {
        throw err; // Let outer replica-set transaction abort cleanly without double-writing inside session
      }
      const raceWinner = await StoryStageRunModel.findOne({ idempotencyKey }).session(null);
      return { stageRun: raceWinner, eventId: null, created: false };
    }
    throw err;
  }
}

/**
 * Enqueues a new daily 5-episode StorySeries atomically inside a MongoDB replica-set transaction:
 * creates StorySeries ('researching'), initial 'story_research' StoryStageRun, and Transactional OutboxEvent.
 * Never runs image generation, TTS, or FFmpeg synchronously.
 */
export async function enqueueDailyStorySeriesJob(params: {
  env: AppEnv;
  dateKey: string;
  mode: 'mock' | 'live';
  seriesIdOverride?: string;
  maxBudgetUsd?: number;
  episodesCount?: number;
}): Promise<{ series: IStorySeries; initialStageRunId: string; outboxEventId: string }> {
  const { env, dateKey, mode } = params;
  const seriesId =
    params.seriesIdOverride ??
    `ser_${dateKey.replace(/-/g, '')}_${Date.now().toString(36).slice(-6)}_${randomUUID().slice(0, 4)}`;
  const maxBudgetUsd = params.maxBudgetUsd ?? Math.max(env.MAX_JOB_COST_USD, 5.0);

  return withMongoTransaction(async (session) => {
    const [series] = await StorySeriesModel.create(
      [
        {
          seriesId,
          dateKey,
          mode,
          title: `Story Series (${dateKey})`,
          englishTitle: `Story Series (${dateKey})`,
          language: 'hi',
          theme: params.episodesCount ? { requestedEpisodesCount: params.episodesCount } : {},
          researchSources: [],
          researchTimestamp: new Date(),
          originalityReport: {},
          storyBible: {},
          visualStyleLock: {},
          characterReferences: [],
          episodeIds: [],
          currentVersion: 1,
          approvalMode: env.SERIES_APPROVAL_MODE,
          productionStatus: 'researching',
          approvalStatus: 'not_ready',
          totalEstimatedCost: Number((maxBudgetUsd * 0.5).toFixed(2)),
          totalActualCost: 0,
          maxBudgetUsd,
        },
      ],
      { session }
    );

    const out = await insertStoryStageAndOutbox({
      session,
      seriesObjectId: series!._id,
      seriesId,
      stageName: 'story_research',
      workUnitKey: 'main',
      renderVersion: 1,
      stageVersion: 0,
    });

    if (!out.stageRun || !out.eventId) {
      throw new Error(`Failed to enqueue initial story_research stage for ${seriesId}`);
    }

    return {
      series: series!,
      initialStageRunId: out.stageRun._id.toString(),
      outboxEventId: out.eventId,
    };
  });
}
