import { Queue } from 'bullmq';
import { randomUUID } from 'node:crypto';
import { withMongoTransaction } from '../db/connection.js';
import {
  IWorkflowStageRun,
  JobModel,
  OutboxEventModel,
  WorkflowEventModel,
  WorkflowStageRunModel,
} from '../db/models/index.js';
import { StageDispatchPayload } from '../queue/bullmq.js';
import { logger } from '../utils/logger.js';

export interface LeaseReclaimerOptions {
  queue?: Queue<StageDispatchPayload>;
  pollIntervalMs?: number;
  orphanQueueAgeMs?: number;
  reclaimerId?: string;
}

/**
 * Recovers abandoned stage leases (after worker crashes) and reconciles queued stages missing from Redis
 * (after Redis restarts/flushes) back into Transactional Outbox events cleanly.
 */
export class LeaseReclaimer {
  private readonly reclaimerId: string;
  private readonly pollIntervalMs: number;
  private readonly orphanQueueAgeMs: number;
  private timer: NodeJS.Timeout | null = null;
  private running = false;
  private inTick = false;

  constructor(private readonly options: LeaseReclaimerOptions = {}) {
    this.reclaimerId = options.reclaimerId ?? `reclaimer_${randomUUID().slice(0, 8)}`;
    this.pollIntervalMs = options.pollIntervalMs ?? 2000;
    this.orphanQueueAgeMs = options.orphanQueueAgeMs ?? 10_000;
  }

  start(): void {
    if (this.running) return;
    this.running = true;
    this.timer = setInterval(() => {
      void this.reclaimOnce();
    }, this.pollIntervalMs);
    logger.info({ reclaimerId: this.reclaimerId, pollIntervalMs: this.pollIntervalMs }, 'LeaseReclaimer started');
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
    logger.info({ reclaimerId: this.reclaimerId }, 'LeaseReclaimer stopped');
  }

  /**
   * Scans MongoDB for expired leases and orphaned queued stages; returns count of recovered items.
   */
  async reclaimOnce(): Promise<{ leasesRecovered: number; deadLettered: number; redisOrphansRecovered: number }> {
    if (this.inTick) {
      return { leasesRecovered: 0, deadLettered: 0, redisOrphansRecovered: 0 };
    }
    this.inTick = true;

    let leasesRecovered = 0;
    let deadLettered = 0;
    let redisOrphansRecovered = 0;

    try {
      const now = new Date();

      // 1. Recover expired leases from crashed workers (plus failed stages waiting on backoff outside BullMQ)
      const expiredRuns = await WorkflowStageRunModel.find({
        status: { $in: ['leased', 'running'] },
        leaseExpiresAt: { $lte: now },
      }).limit(25);

      for (const stageRun of expiredRuns) {
        const outcome = await this.recoverSingleStageRun(stageRun, 'lease_expired');
        if (outcome === 'requeued') leasesRecovered++;
        if (outcome === 'dead_letter') deadLettered++;
      }

      // 2. Reconcile orphaned 'queued' stages whose BullMQ entry disappeared (e.g. Redis restart / FLUSHDB)
      if (this.options.queue) {
        const cutoff = new Date(now.getTime() - this.orphanQueueAgeMs);
        const queuedRuns = await WorkflowStageRunModel.find({
          status: 'queued',
          updatedAt: { $lte: cutoff },
        }).limit(25);

        for (const stageRun of queuedRuns) {
          const pendingOutbox = await OutboxEventModel.findOne({
            stageRunId: stageRun._id,
            status: { $in: ['pending', 'processing'] },
          });
          if (pendingOutbox) continue;

          const latestOutbox = await OutboxEventModel.findOne({ stageRunId: stageRun._id }).sort({
            createdAt: -1,
          });
          if (!latestOutbox) continue;

          const existingBullJob = await this.options.queue.getJob(latestOutbox.eventId);
          if (existingBullJob) {
            const state = await existingBullJob.getState();
            if (state === 'waiting' || state === 'active' || state === 'delayed' || state === 'prioritized') {
              continue;
            }
          }

          // Redis no longer holds this queued job — re-emit a fresh OutboxEvent from durable MongoDB truth!
          const outcome = await this.recoverSingleStageRun(stageRun, 'redis_orphan_reconciled');
          if (outcome === 'requeued') redisOrphansRecovered++;
        }
      }

      return { leasesRecovered, deadLettered, redisOrphansRecovered };
    } finally {
      this.inTick = false;
    }
  }

  private async recoverSingleStageRun(
    stageRun: IWorkflowStageRun,
    reason: 'lease_expired' | 'redis_orphan_reconciled'
  ): Promise<'requeued' | 'dead_letter' | 'skipped'> {
    return withMongoTransaction(async (session) => {
      const fresh = await WorkflowStageRunModel.findById(stageRun._id).session(session);
      if (!fresh) return 'skipped';

      if (reason === 'lease_expired') {
        if (!['leased', 'running'].includes(fresh.status) || !fresh.leaseExpiresAt || fresh.leaseExpiresAt > new Date()) {
          return 'skipped';
        }
      } else if (fresh.status !== 'queued') {
        return 'skipped';
      }

      const job = await JobModel.findById(fresh.jobId).session(session);
      if (!job || job.status === 'cancelled' || job.status === 'completed') {
        return 'skipped';
      }

      const exhausted = reason === 'lease_expired' && fresh.attempt >= fresh.maxAttempts;
      if (exhausted) {
        const msg = `Stage ${fresh.stageName}:${fresh.workUnitKey} exceeded maxAttempts (${fresh.maxAttempts}) after lease expiration.`;
        await WorkflowStageRunModel.updateOne(
          { _id: fresh._id },
          {
            $set: {
              status: 'dead_letter',
              workerId: null,
              leaseToken: null,
              leaseExpiresAt: null,
              errorMessage: msg,
            },
          },
          { session }
        );
        await JobModel.updateOne(
          { _id: job._id },
          { $set: { status: 'dead_letter', lastError: msg } },
          { session }
        );
        await WorkflowEventModel.create(
          [
            {
              jobId: job._id,
              stageRunId: fresh._id,
              stageName: fresh.stageName,
              workUnitKey: fresh.workUnitKey,
              eventType: 'stage.dead_lettered_reclaimer',
              actor: this.reclaimerId,
              payload: { reason, attempt: fresh.attempt },
            },
          ],
          { session }
        );
        return 'dead_letter';
      }

      await WorkflowStageRunModel.updateOne(
        { _id: fresh._id },
        {
          $set: {
            status: 'queued',
            workerId: null,
            leaseToken: null,
            leaseExpiresAt: null,
          },
        },
        { session }
      );

      const outboxEventId = randomUUID();
      const payload: StageDispatchPayload = {
        eventId: outboxEventId,
        jobId: job._id.toString(),
        runId: job.runId,
        stageRunId: fresh._id.toString(),
        stageName: fresh.stageName,
        workUnitKey: fresh.workUnitKey,
        rewindEpoch: fresh.rewindEpoch,
      };

      await OutboxEventModel.create(
        [
          {
            eventId: outboxEventId,
            eventType: 'stage.dispatch',
            jobId: job._id,
            stageRunId: fresh._id,
            payload: payload as unknown as Record<string, unknown>,
            status: 'pending',
            availableAt: new Date(),
          },
        ],
        { session }
      );

      await WorkflowEventModel.create(
        [
          {
            jobId: job._id,
            stageRunId: fresh._id,
            stageName: fresh.stageName,
            workUnitKey: fresh.workUnitKey,
            eventType: reason === 'lease_expired' ? 'stage.lease_recovered' : 'stage.redis_orphan_recovered',
            actor: this.reclaimerId,
            payload: { newOutboxEventId: outboxEventId, attempt: fresh.attempt },
          },
        ],
        { session }
      );

      logger.info(
        { reclaimerId: this.reclaimerId, runId: job.runId, stageName: fresh.stageName, workUnitKey: fresh.workUnitKey, reason },
        'Recovered workflow stage run cleanly'
      );
      return 'requeued';
    });
  }
}
