import { existsSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Types } from 'mongoose';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { loadEnv, resolveR2Endpoint } from '../src/config/env.js';
import { connectMongo, disconnectMongo, withMongoTransaction } from '../src/db/connection.js';
import {
  AssetModel,
  JobModel,
  OutboxEventModel,
  SceneAssetModel,
  SceneModel,
  ScriptModel,
  TopicModel,
  VideoVersionModel,
  WorkflowEventModel,
  WorkflowStageRunModel,
} from '../src/db/models/index.js';
import { createRedisConnection, createStageQueue } from '../src/queue/bullmq.js';
import { R2StorageAdapter } from '../src/storage/r2Storage.js';
import { LeaseReclaimer } from '../src/worker/leaseReclaimer.js';
import { WorkflowStageWorker } from '../src/worker/stageWorker.js';
import { enqueueWorkflowJob, getJobDetails } from '../src/workflow/orchestrator.js';
import { OutboxRelay } from '../src/workflow/outboxRelay.js';

const TEST_MONGO_URI = 'mongodb://127.0.0.1:27017/yt_factory_test?replicaSet=rs0';
const TEST_REDIS_URL = 'redis://127.0.0.1:6379/1';
const TEST_BUCKET = 'yt-factory-test';

async function waitForJobTerminal(runId: string, timeoutMs = 180_000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const job = await JobModel.findOne({ runId }).lean();
    if (job && ['completed', 'failed', 'dead_letter', 'cancelled'].includes(job.status)) {
      return job;
    }
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error(`Timed out waiting for job "${runId}" to reach terminal state`);
}

describe('Phase 2 Persistent Workflow Engine (MongoDB rs0 + Outbox + BullMQ + R2 + Recovery)', () => {
  const env = loadEnv({
    PIPELINE_MODE: 'mock',
    MONGODB_URI: TEST_MONGO_URI,
    REDIS_URL: TEST_REDIS_URL,
    R2_BUCKET: TEST_BUCKET,
    WORKER_LEASE_MS: '60000',
    WORKER_HEARTBEAT_MS: '15000',
    OUTBOX_POLL_MS: '100',
    RECLAIMER_POLL_MS: '300',
  });

  const infraFaultEnv = loadEnv({
    PIPELINE_MODE: 'mock',
    MONGODB_URI: TEST_MONGO_URI,
    REDIS_URL: TEST_REDIS_URL,
    R2_BUCKET: TEST_BUCKET,
    KOKORO_CACHE_DIR: './tmp-infra-fault-empty-kokoro',
    WORKER_LEASE_MS: '60000',
    WORKER_HEARTBEAT_MS: '15000',
    OUTBOX_POLL_MS: '100',
    RECLAIMER_POLL_MS: '300',
  });

  const r2 = new R2StorageAdapter({
    endpoint: resolveR2Endpoint(env),
    region: env.R2_REGION,
    bucket: TEST_BUCKET,
    accessKeyId: env.R2_ACCESS_KEY_ID,
    secretAccessKey: env.R2_SECRET_ACCESS_KEY,
    forcePathStyle: env.R2_FORCE_PATH_STYLE,
  });

  let queueRedis = createRedisConnection(TEST_REDIS_URL);
  let workerRedis = createRedisConnection(TEST_REDIS_URL);
  let tempRoot = '';
  let testSeq = 0;

  beforeAll(async () => {
    tempRoot = await mkdtemp(path.join(os.tmpdir(), 'yt-p2-test-'));
    await connectMongo(TEST_MONGO_URI);
    await r2.ensureBucket();
  }, 30_000);

  beforeEach(async () => {
    await Promise.all([
      TopicModel.deleteMany({}),
      JobModel.deleteMany({}),
      WorkflowStageRunModel.deleteMany({}),
      WorkflowEventModel.deleteMany({}),
      OutboxEventModel.deleteMany({}),
      ScriptModel.deleteMany({}),
      SceneModel.deleteMany({}),
      AssetModel.deleteMany({}),
      SceneAssetModel.deleteMany({}),
      VideoVersionModel.deleteMany({}),
      queueRedis.flushdb(),
    ]);
  });

  afterAll(async () => {
    await queueRedis.quit().catch(() => undefined);
    await workerRedis.quit().catch(() => undefined);
    await disconnectMongo().catch(() => undefined);
    if (tempRoot) {
      await rm(tempRoot, { recursive: true, force: true }).catch(() => undefined);
    }
  });

  it('enforces MongoDB replica set transaction rollbacks and parallel scene partial unique indexes', async () => {
    const jobId = new Types.ObjectId();

    // 1. Verify ACID transaction rollback leaves zero partial documents
    await expect(
      withMongoTransaction(async (session) => {
        await TopicModel.create([{ title: 'Rollback Topic', targetDurationSec: 60 }], { session });
        throw new Error('Simulated crash mid-transaction');
      })
    ).rejects.toThrow(/Simulated crash mid-transaction/);
    expect(await TopicModel.countDocuments({})).toBe(0);

    // 2. Parallel scene runs for distinct workUnitKey values (scene_001 & scene_002) MUST be allowed concurrently
    await WorkflowStageRunModel.create([
      {
        jobId,
        stageName: 'voice_scene',
        workUnitKey: 'scene_001',
        sceneIndex: 0,
        rewindEpoch: 0,
        status: 'running',
        attempt: 1,
        maxAttempts: 3,
        idempotencyKey: 'txtest:0:voice_scene:scene_001',
      },
      {
        jobId,
        stageName: 'voice_scene',
        workUnitKey: 'scene_002',
        sceneIndex: 1,
        rewindEpoch: 0,
        status: 'running',
        attempt: 1,
        maxAttempts: 3,
        idempotencyKey: 'txtest:0:voice_scene:scene_002',
      },
    ]);

    // 3. Duplicate active run for the SAME (jobId, stageName, workUnitKey) MUST be rejected by uniq_active_stage_work_unit
    await expect(
      WorkflowStageRunModel.create({
        jobId,
        stageName: 'voice_scene',
        workUnitKey: 'scene_001',
        sceneIndex: 0,
        rewindEpoch: 0,
        status: 'queued',
        attempt: 0,
        maxAttempts: 3,
        idempotencyKey: 'txtest:0:voice_scene:scene_001:dup',
      })
    ).rejects.toThrow(/E11000/);
  });

  it('runs complete mock workflow through MongoDB, Outbox, BullMQ, Kokoro, R2, FFmpeg, and QA', async () => {
    const qName = `p2_happy_${++testSeq}_${Date.now()}`;
    const queue = createStageQueue(queueRedis, qName);
    const relay = new OutboxRelay({ queue, pollIntervalMs: 80 });
    const reclaimer = new LeaseReclaimer({ queue, pollIntervalMs: 250 });
    const worker = new WorkflowStageWorker({
      env,
      r2,
      redisConnection: workerRedis,
      queueName: qName,
      concurrency: 3,
      outputsRoot: path.join(tempRoot, qName),
    });

    relay.start();
    reclaimer.start();

    try {
      const { job } = await enqueueWorkflowJob(
        {
          topic: 'How Transactional Outboxes Prevent Lost Video Jobs',
          goal: 'Verify full Phase 2 mock persistence pipeline',
          audience: 'backend engineers',
          language: 'en',
          targetDurationSec: 45,
          narrationStyle: 'concise technical explainer',
        },
        { mode: 'mock', runId: `happy_${Date.now()}`, maxBudgetUsd: 2.0 }
      );

      const finalJob = await waitForJobTerminal(job.runId, 300_000);
      expect(finalJob.status).toBe('completed');
      expect(finalJob.totalCostUsd).toBe(0);
      expect(finalJob.outputSummary?.qaPassed).toBe(true);
      expect(finalJob.outputSummary?.masterR2Key).toBeTruthy();
      expect(finalJob.outputSummary?.previewR2Key).toBeTruthy();

      const details = await getJobDetails(job.runId);
      expect(details).not.toBeNull();
      expect(details!.videoVersion?.qaPassed).toBe(true);
      expect(details!.assets.length).toBeGreaterThanOrEqual(5);

      // Verify all assets and final renders exist physically inside R2/RustFS
      for (const a of details!.assets) {
        expect(a.r2Key).toBeTruthy();
        const head = await r2.headObject(a.r2Key!);
        expect(head.exists).toBe(true);
        expect(head.sizeBytes).toBeGreaterThan(0);
      }
      const masterHead = await r2.headObject(details!.videoVersion!.masterR2Key);
      expect(masterHead.exists).toBe(true);
      expect(masterHead.sizeBytes).toBeGreaterThan(10_000);
    } finally {
      await reclaimer.stop();
      await relay.stop();
      await worker.close();
      await queue.close();
    }
  }, 320_000);

  it('recovers from Outbox Relay crash and neutralizes duplicate BullMQ job deliveries idempotently', async () => {
    const qName = `p2_outbox_dup_${++testSeq}_${Date.now()}`;
    const queue = createStageQueue(queueRedis, qName);

    let crashOnce = true;
    const crashingRelay = new OutboxRelay({
      queue,
      pollIntervalMs: 80,
      leaseMs: 400,
      beforeMarkDispatched: async () => {
        if (crashOnce) {
          crashOnce = false;
          throw new Error('Simulated OutboxRelay process crash before marking dispatched');
        }
      },
    });

    const { job, initialStageRunId } = await enqueueWorkflowJob(
      {
        topic: 'Testing Outbox Crash And Duplicate BullMQ Idempotency',
        audience: 'engineers',
        language: 'en',
        targetDurationSec: 40,
        narrationStyle: 'clear technical',
      },
      { mode: 'mock', runId: `dup_${Date.now()}` }
    );

    // 1. Relay publishes to BullMQ, then crashes BEFORE marking OutboxEvent dispatched!
    await crashingRelay.tick();
    const crashedOutbox = await OutboxEventModel.findOne({ jobId: job._id });
    expect(crashedOutbox?.status).not.toBe('dispatched');

    // 2. Wait for relay lease expiry and let a fresh relay tick -> re-publishes cleanly
    await new Promise((r) => setTimeout(r, 500));
    const healthyRelay = new OutboxRelay({ queue, pollIntervalMs: 80 });
    const reclaimer = new LeaseReclaimer({ queue, pollIntervalMs: 300 });
    const worker = new WorkflowStageWorker({
      env: infraFaultEnv,
      r2,
      redisConnection: workerRedis,
      queueName: qName,
      concurrency: 3,
      outputsRoot: path.join(tempRoot, qName),
      allowMockToneFallback: true,
    });

    healthyRelay.start();
    reclaimer.start();

    try {
      const finalJob = await waitForJobTerminal(job.runId, 180_000);
      expect(finalJob.status).toBe('completed');

      // 3. Inject an explicit duplicate BullMQ delivery for already-completed 'script' stage
      await queue.add('stage.dispatch', {
        eventId: `manual_dup_${Date.now()}`,
        jobId: job._id.toString(),
        runId: job.runId,
        stageRunId: initialStageRunId,
        stageName: 'script',
        workUnitKey: 'main',
        rewindEpoch: 0,
      });

      await new Promise((r) => setTimeout(r, 800));

      const dupIgnoredEvents = await WorkflowEventModel.countDocuments({
        jobId: job._id,
        eventType: 'stage.duplicate_ignored',
      });
      expect(dupIgnoredEvents).toBeGreaterThanOrEqual(1);
      expect(await ScriptModel.countDocuments({ jobId: job._id })).toBe(1);
    } finally {
      await reclaimer.stop();
      await healthyRelay.stop();
      await worker.close();
      await queue.close();
    }
  }, 200_000);

  it('recovers automatically from mid-pipeline worker crash + lost local scratch via LeaseReclaimer & R2 hydration', async () => {
    const qName = `p2_crash_${++testSeq}_${Date.now()}`;
    const outs = path.join(tempRoot, qName);
    const queue = createStageQueue(queueRedis, qName);
    const relay = new OutboxRelay({ queue, pollIntervalMs: 80 });

    let workerACrashed = false;
    let crashedStageRunId = '';
    const workerA = new WorkflowStageWorker({
      env: infraFaultEnv,
      r2,
      redisConnection: workerRedis,
      queueName: qName,
      concurrency: 1,
      outputsRoot: outs,
      allowMockToneFallback: true,
      beforeStageCommit: async (stageRun) => {
        if (
          !workerACrashed &&
          (stageRun.stageName === 'voice_scene' || stageRun.stageName === 'visual_scene')
        ) {
          const doneScenes = await WorkflowStageRunModel.countDocuments({
            jobId: stageRun.jobId,
            status: 'completed',
            stageName: { $in: ['voice_scene', 'visual_scene'] },
          });
          if (doneScenes >= 2) {
            workerACrashed = true;
            crashedStageRunId = stageRun._id.toString();
            throw new Error(`Simulated hard worker crash before committing ${stageRun.stageName}:${stageRun.workUnitKey}`);
          }
        }
      },
    });

    relay.start();

    const { job } = await enqueueWorkflowJob(
      {
        topic: 'Surviving Worker Crashes Mid-Render With R2 State',
        audience: 'architects',
        language: 'en',
        targetDurationSec: 40,
        narrationStyle: 'clear explainer',
      },
      { mode: 'mock', runId: `crash_${Date.now()}` }
    );

    // Wait until Worker A hits the simulated crash on sceneIndex === 1
    const waitStart = Date.now();
    while (!workerACrashed && Date.now() - waitStart < 90_000) {
      await new Promise((r) => setTimeout(r, 200));
    }
    expect(workerACrashed).toBe(true);

    // Shut down Worker A after it aborts mid-commit, then simulate an abandoned 'running' expired lease on the crashed scene
    await workerA.close();
    await new Promise((r) => setTimeout(r, 200));

    await WorkflowStageRunModel.updateOne(
      { _id: new Types.ObjectId(crashedStageRunId) },
      {
        $set: {
          status: 'running',
          workerId: 'dead_worker_a',
          leaseToken: 'stale_token',
          leaseExpiresAt: new Date(Date.now() - 5000),
        },
      }
    );

    const completedBeforeRecovery = await WorkflowStageRunModel.find({
      jobId: job._id,
      status: 'completed',
      stageName: { $in: ['voice_scene', 'visual_scene'] },
    }).lean();
    expect(completedBeforeRecovery.length).toBeGreaterThanOrEqual(2);

    // Delete ALL local audio/visual files on disk so Worker B MUST hydrate completed R2 assets!
    if (existsSync(path.join(outs, 'audio', job.runId))) {
      await rm(path.join(outs, 'audio', job.runId), { recursive: true, force: true });
    }
    if (existsSync(path.join(outs, 'visuals', job.runId))) {
      await rm(path.join(outs, 'visuals', job.runId), { recursive: true, force: true });
    }

    const reclaimer = new LeaseReclaimer({ queue, pollIntervalMs: 200 });
    const recovered = await reclaimer.reclaimOnce();
    expect(recovered.leasesRecovered).toBeGreaterThanOrEqual(1);

    const leaseEvents = await WorkflowEventModel.countDocuments({
      jobId: job._id,
      eventType: 'stage.lease_recovered',
    });
    expect(leaseEvents).toBeGreaterThanOrEqual(1);

    // Start fresh Worker B on a clean Redis worker connection
    const workerBRedis = createRedisConnection(TEST_REDIS_URL);
    const workerB = new WorkflowStageWorker({
      env: infraFaultEnv,
      r2,
      redisConnection: workerBRedis,
      queueName: qName,
      concurrency: 3,
      outputsRoot: outs,
      allowMockToneFallback: true,
    });
    reclaimer.start();

    try {
      const finalJob = await waitForJobTerminal(job.runId, 180_000);
      expect(finalJob.status).toBe('completed');
      expect(finalJob.outputSummary?.qaPassed).toBe(true);
      // Confirm already-completed scenes were NEVER regenerated after recovery (still attempt === 1)
      for (const prev of completedBeforeRecovery) {
        const afterDoc = await WorkflowStageRunModel.findById(prev._id);
        expect(afterDoc?.attempt).toBe(1);
      }
    } finally {
      await reclaimer.stop();
      await relay.stop();
      await workerB.close();
      await workerBRedis.quit();
      await queue.close();
    }
  }, 220_000);

  it('reconciles orphaned queued stages from MongoDB truth after Redis queue loss (FLUSHDB)', async () => {
    const qName = `p2_redis_${++testSeq}_${Date.now()}`;
    const queue = createStageQueue(queueRedis, qName);
    const relay = new OutboxRelay({ queue, pollIntervalMs: 80 });

    const { job } = await enqueueWorkflowJob(
      {
        topic: 'Reconciling BullMQ Queue State After Redis Flush',
        audience: 'engineers',
        language: 'en',
        targetDurationSec: 40,
        narrationStyle: 'clear technical',
      },
      { mode: 'mock', runId: `redis_rec_${Date.now()}` }
    );

    // Dispatch to Redis, then simulate Redis losing volatile queue keys
    await relay.tick();
    const outboxAfterDispatch = await OutboxEventModel.findOne({ jobId: job._id });
    expect(outboxAfterDispatch?.status).toBe('dispatched');

    await queueRedis.flushdb();

    // Backdate updatedAt slightly so orphan threshold triggers immediately
    await WorkflowStageRunModel.updateOne(
      { jobId: job._id, stageName: 'script' },
      { $set: { updatedAt: new Date(Date.now() - 20_000) } },
      { timestamps: false }
    );

    const reclaimer = new LeaseReclaimer({ queue, pollIntervalMs: 250, orphanQueueAgeMs: 1000 });
    const rec = await reclaimer.reclaimOnce();
    expect(rec.redisOrphansRecovered).toBe(1);

    const recEvents = await WorkflowEventModel.countDocuments({
      jobId: job._id,
      eventType: 'stage.redis_orphan_recovered',
    });
    expect(recEvents).toBe(1);

    const worker = new WorkflowStageWorker({
      env: infraFaultEnv,
      r2,
      redisConnection: workerRedis,
      queueName: qName,
      concurrency: 3,
      outputsRoot: path.join(tempRoot, qName),
      allowMockToneFallback: true,
    });
    relay.start();
    reclaimer.start();

    try {
      const finalJob = await waitForJobTerminal(job.runId, 180_000);
      expect(finalJob.status).toBe('completed');
    } finally {
      await reclaimer.stop();
      await relay.stop();
      await worker.close();
      await queue.close();
    }
  }, 200_000);
});
