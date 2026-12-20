import { Job as BullJob, Queue, Worker } from 'bullmq';
import { Redis } from 'ioredis';
import { randomUUID } from 'node:crypto';
import { AppEnv } from '../config/env.js';
import { withMongoTransaction } from '../db/connection.js';
import {
  AgentDefinitionModel,
  FactoryControlModel,
  IStorySeries,
  IStoryStageRun,
  OutboxEventModel,
  StoryEpisodeModel,
  StorySeriesModel,
  StoryStageRunModel,
} from '../db/models/index.js';
import { resolveAgentIdForStage } from '../controlTower/agentRegistry.js';
import { runWithControlTowerContext } from '../controlTower/context.js';
import {
  describeStageAction,
  emitStageLifecycleEvent,
  recordWorkerHeartbeat,
  upsertAutomationRun,
} from '../controlTower/telemetryHooks.js';
import { DEFAULT_STORY_QUEUE_NAME, StoryStageDispatchPayload } from '../queue/bullmq.js';
import { createObjectStorage } from '../storage/factory.js';
import { ObjectStorageProvider } from '../storage/interfaces.js';
import { TelegramClient } from '../telegram/telegramClient.js';
import { logger } from '../utils/logger.js';
import {
  executeStoryStage,
  maybeAdvanceSeriesAfterEpisodeTerminal,
} from './storyStageExecutors.js';
import { insertStoryStageAndOutbox } from './storyWorkflow.js';

export interface StoryStageWorkerOptions {
  env: AppEnv;
  storage?: ObjectStorageProvider;
  redisConnection: Redis;
  queueName?: string;
  workerId?: string;
  concurrency?: number;
  leaseMs?: number;
  heartbeatMs?: number;
  outputsRoot?: string;
  allowMockToneFallback?: boolean;
  telegramClient?: TelegramClient;
  beforeStageCommit?: (stageRun: IStoryStageRun, series: IStorySeries) => Promise<void> | void;
}

/**
 * Durable BullMQ worker executing StorySeries and StoryEpisode stages with MongoDB leases,
 * heartbeats, fencing tokens, checkpoint recovery, and per-episode failure isolation.
 */
export class StoryStageWorker {
  readonly workerId: string;
  readonly worker: Worker<StoryStageDispatchPayload>;
  private readonly leaseMs: number;
  private readonly heartbeatMs: number;

  constructor(private readonly options: StoryStageWorkerOptions) {
    this.workerId = options.workerId ?? `story_worker_${randomUUID().slice(0, 8)}`;
    this.leaseMs = options.leaseMs ?? options.env.WORKER_LEASE_MS;
    this.heartbeatMs = options.heartbeatMs ?? options.env.WORKER_HEARTBEAT_MS;

    this.worker = new Worker<StoryStageDispatchPayload>(
      options.queueName ?? DEFAULT_STORY_QUEUE_NAME,
      async (bullJob) => this.processBullJob(bullJob),
      {
        connection: options.redisConnection,
        concurrency: options.concurrency ?? options.env.STORY_WORKER_CONCURRENCY,
        lockDuration: Math.max(120_000, this.leaseMs),
        stalledInterval: Math.max(60_000, this.leaseMs),
      }
    );

    this.worker.on('error', (err) => {
      logger.error({ workerId: this.workerId, err: err.message }, 'BullMQ StoryStageWorker error');
    });
  }

  async close(force = false): Promise<void> {
    await this.worker.close(force);
    logger.info({ workerId: this.workerId, force }, 'StoryStageWorker closed');
  }

  private async processBullJob(bullJob: BullJob<StoryStageDispatchPayload>): Promise<void> {
    const { storyStageRunId, seriesId, stageName, workUnitKey } = bullJob.data;
    const now = new Date();
    const leaseToken = randomUUID();
    const leaseExpiresAt = new Date(now.getTime() + this.leaseMs);

    const existing = await StoryStageRunModel.findById(storyStageRunId);
    if (!existing) {
      logger.warn({ workerId: this.workerId, storyStageRunId, seriesId }, 'StoryStageRun missing in MongoDB; ignoring');
      return;
    }

    if (
      existing.status === 'completed' ||
      existing.status === 'superseded' ||
      existing.status === 'dead_letter'
    ) {
      logger.info(
        { workerId: this.workerId, seriesId, stageName, workUnitKey, status: existing.status },
        'Ignoring duplicate story queue delivery (stage already terminal)'
      );
      return;
    }

    // Enforce emergency stop & agent disable/pause gate cleanly while preserving checkpoints
    const agentId = resolveAgentIdForStage(stageName);
    const [ctrl, agentDef] = await Promise.all([
      FactoryControlModel.findOne({ key: 'default' }).select('emergencyStop').lean(),
      AgentDefinitionModel.findOne({ agentId }).select('enabled paused').lean(),
    ]);
    if (ctrl?.emergencyStop || (agentDef && (!agentDef.enabled || agentDef.paused))) {
      logger.warn(
        { workerId: this.workerId, seriesId, stageName, agentId },
        'Story stage claim skipped: emergency stop active or agent paused/disabled'
      );
      return;
    }

    // Atomic Lease Claim: guarantees two workers can NEVER run the same stage+episode+version simultaneously
    const claimed = await StoryStageRunModel.findOneAndUpdate(
      {
        _id: existing._id,
        status: { $in: ['queued', 'leased', 'running', 'failed'] },
        $or: [{ leaseExpiresAt: null }, { leaseExpiresAt: { $lte: now } }],
      },
      {
        $set: {
          status: 'running',
          workerId: this.workerId,
          leaseToken,
          leaseExpiresAt,
          lastHeartbeatAt: now,
          startedAt: existing.startedAt ?? now,
          errorMessage: undefined,
        },
        $inc: { attempt: 1 },
      },
      { returnDocument: 'after' }
    );

    if (!claimed) {
      logger.info(
        { workerId: this.workerId, seriesId, stageName, workUnitKey },
        'Story stage lease already held by another active worker; skipping'
      );
      return;
    }

    const series = await StorySeriesModel.findById(claimed.seriesObjectId);
    if (!series || series.productionStatus === 'paused') {
      if (!series) {
        await StoryStageRunModel.updateOne(
          { _id: claimed._id, leaseToken },
          { $set: { status: 'superseded', leaseToken: null, leaseExpiresAt: null, workerId: null } }
        );
        return;
      }
    }

    const episodeChildRunId = claimed.episodeNumber
      ? `${seriesId}_ep${claimed.episodeNumber}`
      : undefined;
    const expectedEpisodes =
      ((series.theme as { requestedEpisodesCount?: number } | undefined)?.requestedEpisodesCount) ??
      ((series.storyBible as { fiveEpisodeMap?: unknown[] } | undefined)?.fiveEpisodeMap?.length) ??
      this.options.env.EPISODES_PER_SERIES;
    const totalSeriesStages = 7 + expectedEpisodes * 6;
    const completedSeriesStages = await StoryStageRunModel.countDocuments({
      seriesObjectId: series._id,
      status: 'completed',
    }).catch(() => 0);

    await upsertAutomationRun({
      runId: seriesId,
      workflowId: 'animated_story_series',
      workflowName:
        series.title && !series.title.startsWith('Story Series (')
          ? series.title
          : 'AI Animated Story Production',
      platform: 'youtube',
      triggerType: series.mode === 'live' ? 'manual' : 'worker',
      status: 'RUNNING',
      currentStage: claimed.stageName,
      currentAction: describeStageAction(claimed.stageName, claimed.workUnitKey, 'started'),
      assignedAgentId: agentId,
      totalStages: totalSeriesStages,
      completedStages: completedSeriesStages,
      sourceModel: 'StorySeries',
      sourceRefId: String(series._id),
    }).catch(() => undefined);

    if (episodeChildRunId) {
      await upsertAutomationRun({
        runId: episodeChildRunId,
        parentRunId: seriesId,
        workflowId: 'animated_story_episode',
        workflowName: `Story Episode ${claimed.episodeNumber}`,
        platform: 'youtube',
        triggerType: 'worker',
        status: 'RUNNING',
        currentStage: claimed.stageName,
        currentAction: describeStageAction(claimed.stageName, claimed.workUnitKey, 'started'),
        assignedAgentId: agentId,
        totalStages: 6,
      }).catch(() => undefined);
    }

    const stageStartedMs = Date.now();
    await recordWorkerHeartbeat({
      workerId: this.workerId,
      role: 'story_stage_worker',
      queueName: this.options.queueName ?? DEFAULT_STORY_QUEUE_NAME,
      activeRunIds: [seriesId],
    }).catch(() => undefined);
    await emitStageLifecycleEvent({
      runId: episodeChildRunId ?? seriesId,
      parentRunId: episodeChildRunId ? seriesId : undefined,
      workflowId: episodeChildRunId ? 'animated_story_episode' : 'animated_story_series',
      workflowName: episodeChildRunId ? `Story Episode ${claimed.episodeNumber}` : 'AI Animated Story Series (5-Episode)',
      stageName: claimed.stageName,
      workUnitKey: claimed.workUnitKey,
      workerId: this.workerId,
      phase: 'started',
      attempt: claimed.attempt,
    }).catch(() => undefined);

    let leaseLost = false;
    const heartbeatTimer = setInterval(() => {
      void (async () => {
        try {
          const hbNow = new Date();
          const res = await StoryStageRunModel.updateOne(
            { _id: claimed._id, leaseToken, status: 'running' },
            {
              $set: {
                lastHeartbeatAt: hbNow,
                leaseExpiresAt: new Date(hbNow.getTime() + this.leaseMs),
              },
            }
          );
          await recordWorkerHeartbeat({
            workerId: this.workerId,
            role: 'story_stage_worker',
            queueName: this.options.queueName ?? DEFAULT_STORY_QUEUE_NAME,
            activeRunIds: [seriesId],
          });
          if (res.matchedCount === 0) {
            leaseLost = true;
          }
        } catch (err) {
          logger.warn({ workerId: this.workerId, err }, 'Story stage heartbeat update failed');
        }
      })();
    }, this.heartbeatMs);

    try {
      const storage = this.options.storage ?? createObjectStorage(this.options.env);
      await runWithControlTowerContext(
        {
          runId: episodeChildRunId ?? seriesId,
          parentRunId: episodeChildRunId ? seriesId : undefined,
          workflowId: episodeChildRunId ? 'animated_story_episode' : 'animated_story_series',
          stageId: `${claimed.stageName}:${claimed.workUnitKey}`,
          agentId,
          workerId: this.workerId,
          correlationId: seriesId,
        },
        () =>
          executeStoryStage(claimed, series, {
            env: this.options.env,
            storage,
            workerId: this.workerId,
            leaseToken,
            outputRoot: this.options.outputsRoot ?? 'outputs',
            allowMockToneFallback: this.options.allowMockToneFallback,
            telegramClient: this.options.telegramClient,
            beforeStageCommit: async (sr, ser) => {
              if (leaseLost) {
                throw new Error(`Lease lost during ${sr.stageName}:${sr.workUnitKey}`);
              }
              if (this.options.beforeStageCommit) {
                await this.options.beforeStageCommit(sr, ser);
              }
            },
          })
      );
      await emitStageLifecycleEvent({
        runId: episodeChildRunId ?? seriesId,
        parentRunId: episodeChildRunId ? seriesId : undefined,
        workflowId: episodeChildRunId ? 'animated_story_episode' : 'animated_story_series',
        workflowName: episodeChildRunId
          ? `Story Episode ${claimed.episodeNumber}`
          : series.title && !series.title.startsWith('Story Series (')
            ? series.title
            : 'AI Animated Story Production',
        stageName: claimed.stageName,
        workUnitKey: claimed.workUnitKey,
        workerId: this.workerId,
        phase: 'completed',
        attempt: claimed.attempt,
        durationMs: Date.now() - stageStartedMs,
      }).catch(() => undefined);

      // Keep parent series run progress & live agent attribution current on episode stages too
      const completedNow = await StoryStageRunModel.countDocuments({
        seriesObjectId: series._id,
        status: 'completed',
      }).catch(() => completedSeriesStages + 1);
      await upsertAutomationRun({
        runId: seriesId,
        workflowId: 'animated_story_series',
        workflowName:
          series.title && !series.title.startsWith('Story Series (')
            ? series.title
            : 'AI Animated Story Production',
        platform: 'youtube',
        triggerType: series.mode === 'live' ? 'manual' : 'worker',
        status: claimed.stageName === 'telegram_dispatch' ? 'WAITING_FOR_APPROVAL' : 'RUNNING',
        currentStage: claimed.stageName,
        currentAction: describeStageAction(claimed.stageName, claimed.workUnitKey, 'completed'),
        assignedAgentId: agentId,
        totalStages: totalSeriesStages,
        completedStages: completedNow,
      }).catch(() => undefined);
    } catch (err) {
      await emitStageLifecycleEvent({
        runId: episodeChildRunId ?? seriesId,
        parentRunId: episodeChildRunId ? seriesId : undefined,
        workflowId: episodeChildRunId ? 'animated_story_episode' : 'animated_story_series',
        workflowName: episodeChildRunId ? `Story Episode ${claimed.episodeNumber}` : 'AI Animated Story Series (5-Episode)',
        stageName: claimed.stageName,
        workUnitKey: claimed.workUnitKey,
        workerId: this.workerId,
        phase: 'failed',
        attempt: claimed.attempt,
        durationMs: Date.now() - stageStartedMs,
        error: err,
      }).catch(() => undefined);
      const errorMsg = err instanceof Error ? err.message : String(err);
      const exhausted = claimed.attempt >= claimed.maxAttempts;

      if (exhausted) {
        await upsertAutomationRun({
          runId: seriesId,
          workflowId: 'animated_story_series',
          workflowName:
            series.title && !series.title.startsWith('Story Series (')
              ? series.title
              : 'AI Animated Story Production',
          platform: 'youtube',
          triggerType: series.mode === 'live' ? 'manual' : 'worker',
          status: 'FAILED',
          currentStage: claimed.stageName,
          currentAction: describeStageAction(claimed.stageName, claimed.workUnitKey, 'failed'),
          assignedAgentId: agentId,
          lastError: errorMsg.slice(0, 400),
          completedAt: new Date(),
        }).catch(() => undefined);
        if (episodeChildRunId) {
          await upsertAutomationRun({
            runId: episodeChildRunId,
            parentRunId: seriesId,
            workflowId: 'animated_story_episode',
            workflowName: `Story Episode ${claimed.episodeNumber}`,
            platform: 'youtube',
            triggerType: 'worker',
            status: 'FAILED',
            currentStage: claimed.stageName,
            currentAction: describeStageAction(claimed.stageName, claimed.workUnitKey, 'failed'),
            assignedAgentId: agentId,
            lastError: errorMsg.slice(0, 400),
            completedAt: new Date(),
          }).catch(() => undefined);
        }
      }

      await withMongoTransaction(async (session) => {
        await StoryStageRunModel.updateOne(
          { _id: claimed._id, leaseToken },
          {
            $set: {
              status: exhausted ? 'dead_letter' : 'failed',
              errorMessage: errorMsg,
              leaseToken: null,
              leaseExpiresAt: null,
              workerId: null,
            },
          },
          { session }
        );

        if (exhausted) {
          if (claimed.episodeNumber) {
            await StoryEpisodeModel.updateOne(
              { seriesId: claimed.seriesObjectId, episodeNumber: claimed.episodeNumber },
              { $set: { productionStatus: 'failed', lastError: errorMsg } },
              { session }
            );
          } else {
            await StorySeriesModel.updateOne(
              { _id: claimed.seriesObjectId },
              { $set: { productionStatus: 'failed', lastError: errorMsg } },
              { session }
            );
          }
        }
      });

      if (exhausted) {
        logger.error(
          { workerId: this.workerId, seriesId, stageName, workUnitKey, err: errorMsg },
          'Story stage exhausted attempts -> DEAD LETTER'
        );
        if (claimed.episodeNumber) {
          await maybeAdvanceSeriesAfterEpisodeTerminal(claimed.seriesObjectId).catch(() => undefined);
        }
        return;
      }

      throw err;
    } finally {
      clearInterval(heartbeatTimer);
    }
  }
}

export interface StoryLeaseReclaimerOptions {
  queue?: Queue<StoryStageDispatchPayload>;
  pollIntervalMs?: number;
  orphanQueueAgeMs?: number;
  reclaimerId?: string;
}

/**
 * Recovers expired StoryStageRun leases from crashed workers and orphaned queued tasks missing in Redis
 * back into Transactional Outbox events without regenerating already-completed stages or episodes.
 */
export class StoryLeaseReclaimer {
  private readonly reclaimerId: string;
  private readonly pollIntervalMs: number;
  private readonly orphanQueueAgeMs: number;
  private timer: NodeJS.Timeout | null = null;
  private running = false;
  private inTick = false;

  constructor(private readonly options: StoryLeaseReclaimerOptions = {}) {
    this.reclaimerId = options.reclaimerId ?? `story_reclaimer_${randomUUID().slice(0, 8)}`;
    this.pollIntervalMs = options.pollIntervalMs ?? 2000;
    this.orphanQueueAgeMs = options.orphanQueueAgeMs ?? 10_000;
  }

  start(): void {
    if (this.running) return;
    this.running = true;
    this.timer = setInterval(() => {
      void this.reclaimOnce();
    }, this.pollIntervalMs);
    logger.info({ reclaimerId: this.reclaimerId, pollIntervalMs: this.pollIntervalMs }, 'StoryLeaseReclaimer started');
  }

  async stop(): Promise<void> {
    this.running = false;
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    while (this.inTick) {
      await new Promise((r) => setTimeout(r, 25));
    }
    logger.info({ reclaimerId: this.reclaimerId }, 'StoryLeaseReclaimer stopped');
  }

  async reclaimOnce(): Promise<{
    leasesRecovered: number;
    deadLettered: number;
    redisOrphansRecovered: number;
  }> {
    if (this.inTick) {
      return { leasesRecovered: 0, deadLettered: 0, redisOrphansRecovered: 0 };
    }
    this.inTick = true;
    let leasesRecovered = 0;
    let deadLettered = 0;
    let redisOrphansRecovered = 0;

    try {
      const now = new Date();

      const expiredRuns = await StoryStageRunModel.find({
        status: { $in: ['leased', 'running'] },
        leaseExpiresAt: { $lte: now },
      }).limit(25);

      for (const stageRun of expiredRuns) {
        const outcome = await this.recoverSingleStageRun(stageRun, 'lease_expired');
        if (outcome === 'requeued') leasesRecovered++;
        if (outcome === 'dead_letter') deadLettered++;
      }

      if (this.options.queue) {
        const cutoff = new Date(now.getTime() - this.orphanQueueAgeMs);
        const queuedRuns = await StoryStageRunModel.find({
          status: 'queued',
          updatedAt: { $lte: cutoff },
        }).limit(25);

        for (const stageRun of queuedRuns) {
          const pendingOutbox = await OutboxEventModel.findOne({
            storyStageRunId: stageRun._id,
            status: { $in: ['pending', 'processing'] },
          });
          if (pendingOutbox) continue;

          const latestOutbox = await OutboxEventModel.findOne({
            storyStageRunId: stageRun._id,
          }).sort({ createdAt: -1 });
          if (!latestOutbox) continue;

          const existingBullJob = await this.options.queue.getJob(latestOutbox.eventId);
          if (existingBullJob) {
            const state = await existingBullJob.getState();
            if (['waiting', 'active', 'delayed', 'prioritized'].includes(state)) {
              continue;
            }
          }

          const outcome = await this.recoverSingleStageRun(stageRun, 'redis_orphan_reconciled');
          if (outcome === 'requeued') redisOrphansRecovered++;
        }
      }
    } finally {
      this.inTick = false;
    }

    return { leasesRecovered, deadLettered, redisOrphansRecovered };
  }

  private async recoverSingleStageRun(
    stageRun: IStoryStageRun,
    reason: string
  ): Promise<'requeued' | 'dead_letter' | 'skipped'> {
    const now = new Date();

    if (stageRun.attempt >= stageRun.maxAttempts) {
      const deadRes = await StoryStageRunModel.updateOne(
        { _id: stageRun._id, status: { $in: ['leased', 'running', 'queued'] } },
        {
          $set: {
            status: 'dead_letter',
            workerId: null,
            leaseToken: null,
            leaseExpiresAt: null,
            errorMessage: `Exceeded max attempts (${stageRun.maxAttempts}) during ${reason}`,
          },
        }
      );
      if (deadRes.modifiedCount === 0) return 'skipped';

      if (stageRun.episodeNumber) {
        await StoryEpisodeModel.updateOne(
          { seriesId: stageRun.seriesObjectId, episodeNumber: stageRun.episodeNumber },
          { $set: { productionStatus: 'failed', lastError: `Dead-lettered at ${stageRun.stageName} (${reason})` } }
        );
        await maybeAdvanceSeriesAfterEpisodeTerminal(stageRun.seriesObjectId).catch(() => undefined);
      } else {
        await StorySeriesModel.updateOne(
          { _id: stageRun.seriesObjectId },
          { $set: { productionStatus: 'failed', lastError: `Dead-lettered at ${stageRun.stageName} (${reason})` } }
        );
      }
      return 'dead_letter';
    }

    let recovered = false;
    await withMongoTransaction(async (session) => {
      const upd = await StoryStageRunModel.updateOne(
        { _id: stageRun._id, status: { $in: ['leased', 'running', 'queued'] } },
        {
          $set: {
            status: 'queued',
            workerId: null,
            leaseToken: null,
            leaseExpiresAt: null,
          },
          $inc: { stageVersion: 1 },
        },
        { session }
      );
      if (upd.matchedCount === 0) return;

      const eventId = `st_rec_${stageRun.seriesId}_${stageRun.stageName}_${stageRun.workUnitKey}_${randomUUID().slice(0, 8)}`;
      const payload: StoryStageDispatchPayload = {
        eventId,
        seriesObjectId: stageRun.seriesObjectId.toString(),
        seriesId: stageRun.seriesId,
        storyStageRunId: stageRun._id.toString(),
        stageName: stageRun.stageName,
        workUnitKey: stageRun.workUnitKey,
        episodeNumber: stageRun.episodeNumber,
        renderVersion: stageRun.renderVersion,
        stageVersion: (stageRun.stageVersion ?? 0) + 1,
      };

      await OutboxEventModel.create(
        [
          {
            eventId,
            eventType: `story.${stageRun.stageName}.recovery`,
            targetQueue: DEFAULT_STORY_QUEUE_NAME,
            seriesObjectId: stageRun.seriesObjectId,
            storyStageRunId: stageRun._id,
            payload: payload as unknown as Record<string, unknown>,
            status: 'pending',
            availableAt: now,
          },
        ],
        { session }
      );
      recovered = true;
    });

    if (!recovered) return 'skipped';
    logger.warn(
      { seriesId: stageRun.seriesId, stageName: stageRun.stageName, workUnitKey: stageRun.workUnitKey, reason },
      'Recovered expired/orphaned story stage run via Transactional Outbox'
    );
    return 'requeued';
  }
}

void insertStoryStageAndOutbox;
