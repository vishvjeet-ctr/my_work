import { Job as BullJob, Worker } from 'bullmq';
import { Redis } from 'ioredis';
import { randomUUID } from 'node:crypto';
import { AppEnv } from '../config/env.js';
import { withMongoTransaction } from '../db/connection.js';
import {
  AgentDefinitionModel,
  FactoryControlModel,
  IJob,
  IWorkflowStageRun,
  JobModel,
  WorkflowEventModel,
  WorkflowStageRunModel,
} from '../db/models/index.js';
import { resolveAgentIdForStage } from '../controlTower/agentRegistry.js';
import { runWithControlTowerContext } from '../controlTower/context.js';
import { emitStageLifecycleEvent, recordWorkerHeartbeat } from '../controlTower/telemetryHooks.js';
import { DEFAULT_STAGE_QUEUE_NAME, StageDispatchPayload } from '../queue/bullmq.js';
import { createObjectStorage } from '../storage/factory.js';
import { ObjectStorageProvider } from '../storage/interfaces.js';
import { logger } from '../utils/logger.js';
import { executeWorkflowStage } from './stageExecutors.js';

export interface StageWorkerOptions {
  env: AppEnv;
  storage?: ObjectStorageProvider;
  /** @deprecated Prefer `storage`; preserved for backward compatibility with R2 callers. */
  r2?: ObjectStorageProvider;
  redisConnection: Redis;
  queueName?: string;
  workerId?: string;
  concurrency?: number;
  leaseMs?: number;
  heartbeatMs?: number;
  outputsRoot?: string;
  sampleDir?: string;
  allowMockToneFallback?: boolean;
  beforeStageCommit?: (stageRun: IWorkflowStageRun, job: IJob) => Promise<void> | void;
}

/**
 * BullMQ worker executing idempotent workflow stage tasks guarded by MongoDB leases,
 * fencing tokens, heartbeats, and dead-letter exhaustion policies.
 */
export class WorkflowStageWorker {
  readonly workerId: string;
  readonly worker: Worker<StageDispatchPayload>;
  private readonly leaseMs: number;
  private readonly heartbeatMs: number;

  constructor(private readonly options: StageWorkerOptions) {
    this.workerId = options.workerId ?? `worker_${randomUUID().slice(0, 8)}`;
    this.leaseMs = options.leaseMs ?? options.env.WORKER_LEASE_MS;
    this.heartbeatMs = options.heartbeatMs ?? options.env.WORKER_HEARTBEAT_MS;

    this.worker = new Worker<StageDispatchPayload>(
      options.queueName ?? DEFAULT_STAGE_QUEUE_NAME,
      async (bullJob) => this.processBullJob(bullJob),
      {
        connection: options.redisConnection,
        concurrency: options.concurrency ?? 3,
        lockDuration: Math.max(120_000, this.leaseMs),
        stalledInterval: Math.max(60_000, this.leaseMs),
      }
    );

    this.worker.on('error', (err) => {
      logger.error({ workerId: this.workerId, err: err.message }, 'BullMQ Worker error');
    });
  }

  async close(force = false): Promise<void> {
    await this.worker.close(force);
    logger.info({ workerId: this.workerId, force }, 'WorkflowStageWorker closed');
  }

  private async processBullJob(bullJob: BullJob<StageDispatchPayload>): Promise<void> {
    const { stageRunId, runId, stageName, workUnitKey } = bullJob.data;
    const now = new Date();
    const leaseToken = randomUUID();
    const leaseExpiresAt = new Date(now.getTime() + this.leaseMs);

    // 1. Idempotency pre-check against durable MongoDB state
    const existing = await WorkflowStageRunModel.findById(stageRunId);
    if (!existing) {
      logger.warn({ workerId: this.workerId, stageRunId, runId }, 'StageRun missing in MongoDB; ignoring dispatch');
      return;
    }

    if (
      existing.status === 'completed' ||
      existing.status === 'superseded' ||
      existing.status === 'dead_letter'
    ) {
      await WorkflowEventModel.create({
        jobId: existing.jobId,
        stageRunId: existing._id,
        stageName: existing.stageName,
        workUnitKey: existing.workUnitKey,
        eventType: 'stage.duplicate_ignored',
        actor: this.workerId,
        payload: { bullJobId: bullJob.id, existingStatus: existing.status },
      });
      logger.info(
        { workerId: this.workerId, runId, stageName, workUnitKey, status: existing.status },
        'Ignoring duplicate queue delivery (stage already terminal)'
      );
      return;
    }

    // Check global emergency stop & agent pause/disable gate before claiming queued jobs
    const agentId = resolveAgentIdForStage(stageName);
    const [ctrl, agentDef] = await Promise.all([
      FactoryControlModel.findOne({ key: 'default' }).select('emergencyStop').lean(),
      AgentDefinitionModel.findOne({ agentId }).select('enabled paused').lean(),
    ]);
    if (ctrl?.emergencyStop || (agentDef && (!agentDef.enabled || agentDef.paused))) {
      await emitStageLifecycleEvent({
        runId,
        workflowId: 'legacy_shorts_factory',
        workflowName: 'AI YouTube Shorts Factory',
        stageName,
        workUnitKey,
        workerId: this.workerId,
        phase: 'duplicate_ignored',
      }).catch(() => undefined);
      logger.warn(
        { workerId: this.workerId, runId, stageName, agentId },
        'Stage claim skipped: emergency stop active or agent paused/disabled'
      );
      return;
    }

    // 2. Atomic Lease Claim (requires unlocked stage OR expired abandoned lease)
    const claimed = await WorkflowStageRunModel.findOneAndUpdate(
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
        { workerId: this.workerId, runId, stageName, workUnitKey },
        'Stage lease already held by active worker; skipping'
      );
      return;
    }

    const job = await JobModel.findById(claimed.jobId);
    if (!job || job.status === 'cancelled') {
      await WorkflowStageRunModel.updateOne(
        { _id: claimed._id, leaseToken },
        { $set: { status: 'superseded', leaseToken: null, leaseExpiresAt: null } }
      );
      return;
    }

    await WorkflowEventModel.create({
      jobId: job._id,
      stageRunId: claimed._id,
      stageName: claimed.stageName,
      workUnitKey: claimed.workUnitKey,
      eventType: 'stage.leased',
      actor: this.workerId,
      payload: { attempt: claimed.attempt, leaseToken, bullJobId: bullJob.id },
    });

    const stageStartedMs = Date.now();
    await recordWorkerHeartbeat({
      workerId: this.workerId,
      role: 'shorts_stage_worker',
      queueName: this.options.queueName ?? DEFAULT_STAGE_QUEUE_NAME,
      activeRunIds: [runId],
    }).catch(() => undefined);
    await emitStageLifecycleEvent({
      runId,
      workflowId: 'legacy_shorts_factory',
      workflowName: 'AI YouTube Shorts Factory',
      stageName: claimed.stageName,
      workUnitKey: claimed.workUnitKey,
      workerId: this.workerId,
      phase: 'started',
      attempt: claimed.attempt,
    }).catch(() => undefined);

    // 3. Background Heartbeat Timer
    let leaseLost = false;
    const heartbeatTimer = setInterval(() => {
      void (async () => {
        try {
          const hbNow = new Date();
          const res = await WorkflowStageRunModel.updateOne(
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
            role: 'shorts_stage_worker',
            queueName: this.options.queueName ?? DEFAULT_STAGE_QUEUE_NAME,
            activeRunIds: [runId],
          });
          if (res.matchedCount === 0) {
            leaseLost = true;
          }
        } catch (err) {
          logger.warn({ workerId: this.workerId, err }, 'Heartbeat update failed');
        }
      })();
    }, this.heartbeatMs);

    try {
      const storage = this.options.storage ?? this.options.r2 ?? createObjectStorage(this.options.env);
      await runWithControlTowerContext(
        {
          runId,
          workflowId: 'legacy_shorts_factory',
          stageId: `${claimed.stageName}:${claimed.workUnitKey}`,
          agentId,
          workerId: this.workerId,
          correlationId: runId,
        },
        () =>
          executeWorkflowStage(claimed, job, {
            env: this.options.env,
            storage,
            workerId: this.workerId,
            leaseToken,
            outputsRoot: this.options.outputsRoot ?? 'outputs',
            sampleDir: this.options.sampleDir ?? 'assets/sample',
            allowMockToneFallback: this.options.allowMockToneFallback,
            beforeStageCommit: async (sr, jb) => {
              if (leaseLost) {
                throw new Error(`Lease lost during execution of ${sr.stageName}:${sr.workUnitKey}`);
              }
              if (this.options.beforeStageCommit) {
                await this.options.beforeStageCommit(sr, jb);
              }
            },
          })
      );
      await emitStageLifecycleEvent({
        runId,
        workflowId: 'legacy_shorts_factory',
        workflowName: 'AI YouTube Shorts Factory',
        stageName: claimed.stageName,
        workUnitKey: claimed.workUnitKey,
        workerId: this.workerId,
        phase: 'completed',
        attempt: claimed.attempt,
        durationMs: Date.now() - stageStartedMs,
      }).catch(() => undefined);
    } catch (err) {
      await emitStageLifecycleEvent({
        runId,
        workflowId: 'legacy_shorts_factory',
        workflowName: 'AI YouTube Shorts Factory',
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

      await withMongoTransaction(async (session) => {
        await WorkflowStageRunModel.updateOne(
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

        await WorkflowEventModel.create(
          [
            {
              jobId: job._id,
              stageRunId: claimed._id,
              stageName: claimed.stageName,
              workUnitKey: claimed.workUnitKey,
              eventType: exhausted ? 'stage.dead_lettered' : 'stage.failed',
              actor: this.workerId,
              payload: { attempt: claimed.attempt, error: errorMsg },
            },
          ],
          { session }
        );

        if (exhausted) {
          await JobModel.updateOne(
            { _id: job._id },
            { $set: { status: 'dead_letter', lastError: errorMsg } },
            { session }
          );
        }
      });

      if (exhausted) {
        logger.error({ workerId: this.workerId, runId, stageName, workUnitKey, err: errorMsg }, 'Stage exhausted -> DEAD LETTER');
        return; // Do not trigger further BullMQ retries once dead-lettered cleanly
      }
      throw err;
    } finally {
      clearInterval(heartbeatTimer);
    }
  }
}
