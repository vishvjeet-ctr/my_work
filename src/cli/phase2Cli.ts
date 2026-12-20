import { createPipelineAdapters } from '../adapters/factory.js';
import { YouTubeResearchAdapter } from '../adapters/youtube/youtubeResearch.js';
import { loadEnv } from '../config/env.js';
import { connectMongo, disconnectMongo, withMongoTransaction } from '../db/connection.js';
import { AssetModel, JobModel, TopicModel, VideoVersionModel } from '../db/models/index.js';
import {
  createRedisConnection,
  createStageQueue,
  createStoryStageQueue,
  DEFAULT_STAGE_QUEUE_NAME,
  DEFAULT_STORY_QUEUE_NAME,
  StoryStageDispatchPayload,
} from '../queue/bullmq.js';
import { buildPriorVideoLearningsContext, recordOperatorFeedback } from '../research/videoMemory.js';
import { discoverTrendingTopics } from '../research/trendAgent.js';
import {
  approveTopic,
  enqueueTopicById,
  listTopicsByView,
  rejectTopic,
  runMultiCategoryTrendRadar,
  TopicViewFilter,
} from '../research/trendRadar.js';
import { generateCategoryShortsScript } from '../pipeline/scriptwriter.js';
import { UsageTracker } from '../utils/usageTracker.js';
import { createObjectStorage } from '../storage/factory.js';
import { computeFileSha256, StorageProviderName } from '../storage/interfaces.js';
import { migrateR2AssetsToB2 } from '../storage/migration.js';
import { ObjectKeys } from '../storage/objectKeys.js';
import { headRecordObject } from '../storage/retriever.js';
import { resolveMediaBinaries } from '../utils/binaryPaths.js';
import { logger } from '../utils/logger.js';
import { enqueueWorkflowJob, getJobDetails, seedJobFromPhase1Run } from '../workflow/orchestrator.js';
import { OutboxRelay } from '../workflow/outboxRelay.js';
import { LeaseReclaimer } from '../worker/leaseReclaimer.js';
import { WorkflowStageWorker } from '../worker/stageWorker.js';

function parseArgs(argv: string[]): { command: string; flags: Map<string, string> } {
  const command = argv[0] && !argv[0].startsWith('--') ? argv[0] : 'help';
  const flags = new Map<string, string>();
  for (let i = command === 'help' ? 0 : 1; i < argv.length; i++) {
    const token = argv[i];
    if (token?.startsWith('--')) {
      const next = argv[i + 1];
      if (next && !next.startsWith('--')) {
        flags.set(token.slice(2), next);
        i++;
      } else {
        flags.set(token.slice(2), 'true');
      }
    }
  }
  return { command, flags };
}

async function main(): Promise<void> {
  const { command, flags } = parseArgs(process.argv.slice(2));
  const envOverrides: Partial<NodeJS.ProcessEnv> = {};
  if (flags.get('mode')) envOverrides.PIPELINE_MODE = flags.get('mode');
  if (flags.get('mongoUri')) envOverrides.MONGODB_URI = flags.get('mongoUri');
  if (flags.get('redisUrl')) envOverrides.REDIS_URL = flags.get('redisUrl');
  if (flags.get('storage')) envOverrides.STORAGE_PROVIDER = flags.get('storage');
  const env = loadEnv(envOverrides);

  const storage = createObjectStorage(
    env,
    flags.get('storage') as StorageProviderName | undefined
  );

  if (command === 'help') {
    console.log(`AI YouTube Factory — Phase 2 Persistent Workflow CLI
Commands:
  enqueue --topic "..." [--mode mock|live] [--duration 60] [--runId my_run]
  research-discover --niche "..." [--mode mock|live] [--duration 75] [--maxCandidates 3] [--enqueue true|false] [--runId my_run]
  radar-discover [--category <key>] [--mode mock|live] [--force true|false] [--maxPerCategory 3]
  topics-list [--view trending|breaking|rising|top|recent|recommended|awaiting_approval|rejected] [--category <key>]
  topic-show --topicId <id>
  topic-approve --topicId <id> [--actor operator]
  topic-reject --topicId <id> [--reason "..."]
  topic-enqueue --topicId <id> [--duration 30] [--mode mock|live] [--runId <runId>]
  shorts-script [--topicId <id> | --topic "..."] [--category technology_ai] [--language en|hi|hinglish] [--duration 30] [--mode mock|live]
  feedback --runId <runId> --note "..."
  seed-live [--sourceRunId live_ai_agents_001] [--targetRunId p2_live_001] [--storage r2|b2|local_s3]
  status --runId <runId>
  scheduler-trigger [--mode mock|live] [--scan true|false]
  series-trigger [--mode mock|live]
  telegram-set-webhook [--url https://...]
  list
  worker [--concurrency 3] [--onceRunId <runId>] [--storage r2|b2|local_s3]
  migrate-r2-to-b2 [--dry-run] [--runId <runId>]
  storage-check`);
    return;
  }

  await connectMongo(env.MONGODB_URI);

  if (command === 'enqueue') {
    const topic = flags.get('topic') ?? 'How Distributed Video Pipelines Recover From Failures';
    const mode = (flags.get('mode') as 'mock' | 'live') ?? env.PIPELINE_MODE;
    const duration = Number(flags.get('duration') ?? '60');
    const runId = flags.get('runId');

    const res = await enqueueWorkflowJob(
      {
        topic,
        goal: flags.get('goal'),
        audience: flags.get('audience') ?? 'software engineers and builders',
        language: 'en',
        targetDurationSec: duration,
        narrationStyle: flags.get('style') ?? 'clear, engaging documentary narration',
      },
      { mode, runId, maxBudgetUsd: env.MAX_JOB_COST_USD, actor: 'phase2-cli' }
    );

    console.log(
      JSON.stringify(
        {
          enqueued: true,
          runId: res.job.runId,
          jobId: res.job._id.toString(),
          mode: res.job.mode,
          initialStageRunId: res.initialStageRunId,
          outboxEventId: res.outboxEventId,
        },
        null,
        2
      )
    );
    await disconnectMongo();
    return;
  }

  if (command === 'seed-live') {
    const sourceRunId = flags.get('sourceRunId') ?? 'live_ai_agents_001';
    const targetRunId = flags.get('targetRunId');
    const outputsRoot = flags.get('outDir') ?? 'outputs';
    const { ffprobePath } = resolveMediaBinaries(env);

    const res = await seedJobFromPhase1Run({
      sourceRunId,
      targetRunId,
      outputsRoot,
      ffprobePath,
      storage,
      actor: 'phase2-cli',
    });

    console.log(
      JSON.stringify(
        {
          seeded: true,
          sourceRunId,
          storageProvider: storage.providerName,
          storageBucket: storage.bucket,
          runId: res.job.runId,
          jobId: res.job._id.toString(),
          uploadedAssetsCount: res.uploadedAssetsCount,
          renderStageRunId: res.renderStageRunId,
        },
        null,
        2
      )
    );
    await disconnectMongo();
    return;
  }

  if (command === 'migrate-r2-to-b2') {
    const dryRun = flags.get('dry-run') === 'true';
    const runId = flags.get('runId');
    const report = await migrateR2AssetsToB2(env, { dryRun, runId });
    console.log(JSON.stringify(report, null, 2));
    await disconnectMongo();
    if (report.errors.length > 0) process.exitCode = 1;
    return;
  }

  if (command === 'storage-check') {
    const { mkdtemp, rm, writeFile } = await import('node:fs/promises');
    const os = await import('node:os');
    const path = await import('node:path');

    const redis = createRedisConnection(env.REDIS_URL);
    const redisPing = await redis.ping();
    await redis.quit();

    // Verify MongoDB replica-set read + transaction support from this runtime (host or container)
    const txOk = await withMongoTransaction(async (session) => {
      const count = await JobModel.countDocuments({}).session(session);
      return count >= 0;
    });

    // Inspect mixed R2 + B2 records without crossing providers
    const r2Job = await JobModel.findOne({ runId: 'p2_live_ai_agents_001' }).lean();
    const b2Job = await JobModel.findOne({ runId: 'b2_e2e_smoke_001' }).lean();
    let r2MasterCheck: Record<string, unknown> | null = null;
    let b2MasterCheck: Record<string, unknown> | null = null;

    if (b2Job) {
      const vvB2 = await VideoVersionModel.findOne({ jobId: b2Job._id }).lean();
      if (vvB2) {
        const res = await headRecordObject(env, vvB2, vvB2.masterKey ?? vvB2.masterR2Key);
        b2MasterCheck = { provider: res.providerName, bucket: res.bucket, exists: res.head.exists, sizeBytes: res.head.sizeBytes };
      }
    }
    if (r2Job && env.R2_ENDPOINT) {
      const aR2 = await AssetModel.findOne({ jobId: r2Job._id }).lean();
      if (aR2) {
        try {
          const res = await headRecordObject(env, aR2);
          r2MasterCheck = { provider: res.providerName, bucket: res.bucket, exists: res.head.exists, sizeBytes: res.head.sizeBytes };
        } catch (err) {
          r2MasterCheck = { error: err instanceof Error ? err.message : String(err) };
        }
      }
    }

    // Roundtrip live active-provider (B2) upload + head + download + SHA-256 + delete from inside runtime
    await storage.ensureBucket();
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'yt-storage-check-'));
    const probeKey = ObjectKeys.subtitles(`runtime_check_${Date.now()}`, '.ass');
    const probeSrc = path.join(tmpDir, 'probe.ass');
    const probeDest = path.join(tmpDir, 'probe_dl.ass');
    await writeFile(probeSrc, '[Script Info]\nTitle: Runtime Check\n', 'utf8');
    const srcSha = await computeFileSha256(probeSrc);

    const up = await storage.uploadFile(probeSrc, probeKey, 'text/plain; charset=utf-8');
    const head = await storage.headObject(probeKey);
    await storage.downloadFile(probeKey, probeDest);
    const dlSha = await computeFileSha256(probeDest);
    await storage.deleteObject(probeKey);
    await rm(tmpDir, { recursive: true, force: true });

    console.log(
      JSON.stringify(
        {
          storageProviderConfigured: env.STORAGE_PROVIDER,
          activeAdapter: storage.providerName,
          activeBucket: storage.bucket,
          redisPing,
          mongoReplicaTxOk: txOk,
          roundtripOk: up.checksumSha256 === srcSha && dlSha === srcSha && head.exists,
          b2ExistingRecordHead: b2MasterCheck,
          r2ExistingRecordHead: r2MasterCheck,
        },
        null,
        2
      )
    );
    await disconnectMongo();
    return;
  }

  if (command === 'status') {
    const runId = flags.get('runId');
    if (!runId) {
      throw new Error('Missing --runId for status command');
    }
    const details = await getJobDetails(runId);
    console.log(JSON.stringify(details, null, 2));
    await disconnectMongo();
    return;
  }

  if (command === 'list') {
    const jobs = await JobModel.find({})
      .sort({ createdAt: -1 })
      .limit(20)
      .select('runId mode status currentStage totalCostUsd outputSummary createdAt updatedAt')
      .lean();
    console.log(JSON.stringify(jobs, null, 2));
    await disconnectMongo();
    return;
  }

  if (command === 'research-discover') {
    const niche = flags.get('niche') ?? 'AI agents and reliable cloud automation';
    const mode = (flags.get('mode') as 'mock' | 'live') ?? env.PIPELINE_MODE;
    const duration = Number(flags.get('duration') ?? '75');
    const maxCandidates = Number(flags.get('maxCandidates') ?? '3');
    const autoEnqueue = flags.get('enqueue') === 'true';
    const runId = flags.get('runId');
    const effectiveEnv = { ...env, PIPELINE_MODE: mode };

    const { UsageTracker } = await import('../utils/usageTracker.js');
    const tracker = new UsageTracker(effectiveEnv.MAX_JOB_COST_USD, 0);
    const adapters = createPipelineAdapters(effectiveEnv, tracker, true);
    const youtubeAdapter = new YouTubeResearchAdapter({
      mode,
      youtubeApiKey: effectiveEnv.YOUTUBE_API_KEY,
      searchAdapter: adapters.search,
    });

    const result = await discoverTrendingTopics({
      niche,
      mode,
      llm: adapters.llm,
      searchAdapter: adapters.search,
      youtubeAdapter,
      targetDurationSec: duration,
      audience: flags.get('audience') ?? 'software engineers and AI builders',
      narrationStyle: flags.get('style') ?? 'crisp, high-retention systems explainer',
      maxCandidates,
      autoEnqueue,
      runId,
      maxBudgetUsd: effectiveEnv.MAX_JOB_COST_USD,
    });

    console.log(
      JSON.stringify(
        {
          niche: result.niche,
          mode: result.mode,
          youtubeDataOrigin: result.youtubeDataOrigin,
          estimatedResearchCostUsd: tracker.getNewCostUsd(),
          learnedFromRunIds: result.priorLearnings.learnedFromRunIds,
          avoidStockQueries: result.priorLearnings.avoidStockQueries,
          youtubeVideosAnalyzed: result.youtubeVideosAnalyzed.map((v) => ({
            videoId: v.videoId,
            title: v.title,
            channelName: v.channelName,
            viewCount: v.viewCount,
            url: v.url,
            dataOrigin: v.dataOrigin,
          })),
          candidates: result.candidates.map((c) => ({
            topicId: c.topicId,
            topic: c.topic,
            scores: c.scores,
            hookIdea: c.hookIdea,
            contentGap: c.contentGap,
          })),
          skippedDuplicates: result.skippedDuplicates,
          enqueuedJob: result.enqueuedJob ?? null,
        },
        null,
        2
      )
    );
    await disconnectMongo();
    return;
  }

  if (command === 'feedback') {
    const runId = flags.get('runId');
    const note = flags.get('note');
    if (!runId || !note) {
      throw new Error('Both --runId and --note are required for feedback command');
    }
    const learning = await recordOperatorFeedback(runId, note);
    console.log(
      JSON.stringify(
        {
          updated: true,
          runId: learning.runId,
          operatorFeedback: learning.operatorFeedback,
          improvementsForNextVideo: learning.improvementsForNextVideo,
        },
        null,
        2
      )
    );
    await disconnectMongo();
    return;
  }

  if (command === 'radar-discover') {
    const mode = (flags.get('mode') as 'mock' | 'live') ?? env.PIPELINE_MODE;
    const categoryKey = flags.get('category');
    const forceRefresh = flags.get('force') === 'true';
    const maxTopicsPerCategory = Number(flags.get('maxPerCategory') ?? '3');
    const effectiveEnv = { ...env, PIPELINE_MODE: mode };
    const { UsageTracker } = await import('../utils/usageTracker.js');
    const tracker = new UsageTracker(effectiveEnv.MAX_JOB_COST_USD, 0);
    const adapters = createPipelineAdapters(effectiveEnv, tracker, true);
    const youtubeAdapter = new YouTubeResearchAdapter({
      mode,
      youtubeApiKey: effectiveEnv.YOUTUBE_API_KEY,
      searchAdapter: adapters.search,
      usageTracker: tracker,
    });

    const report = await runMultiCategoryTrendRadar({
      mode,
      categoryKey,
      forceRefresh,
      maxTopicsPerCategory,
      llm: adapters.llm,
      searchAdapter: adapters.search,
      youtubeAdapter,
      usageTracker: tracker,
    });

    console.log(JSON.stringify({ ...report, estimatedCostUsd: tracker.getNewCostUsd() }, null, 2));
    await disconnectMongo();
    return;
  }

  if (command === 'topics-list') {
    const view = (flags.get('view') as TopicViewFilter) ?? 'trending';
    const category = flags.get('category');
    const topics = await listTopicsByView(view, category);
    console.log(JSON.stringify(topics, null, 2));
    await disconnectMongo();
    return;
  }

  if (command === 'topic-show') {
    const topicId = flags.get('topicId');
    if (!topicId) throw new Error('Missing --topicId');
    const topic = await TopicModel.findById(topicId).lean();
    if (!topic) throw new Error(`Topic not found: ${topicId}`);
    console.log(JSON.stringify(topic, null, 2));
    await disconnectMongo();
    return;
  }

  if (command === 'topic-approve') {
    const topicId = flags.get('topicId');
    if (!topicId) throw new Error('Missing --topicId');
    const actor = flags.get('actor') ?? 'operator';
    const updated = await approveTopic(topicId, actor);
    console.log(JSON.stringify({ approved: true, topicId: updated._id.toString(), status: updated.status, approvalState: updated.approvalState }, null, 2));
    await disconnectMongo();
    return;
  }

  if (command === 'topic-reject') {
    const topicId = flags.get('topicId');
    if (!topicId) throw new Error('Missing --topicId');
    const reason = flags.get('reason') ?? 'Rejected by operator';
    const updated = await rejectTopic(topicId, reason);
    console.log(JSON.stringify({ rejected: true, topicId: updated._id.toString(), status: updated.status, approvalState: updated.approvalState }, null, 2));
    await disconnectMongo();
    return;
  }

  if (command === 'topic-enqueue') {
    const topicId = flags.get('topicId');
    if (!topicId) throw new Error('Missing --topicId');
    const mode = (flags.get('mode') as 'mock' | 'live') ?? env.PIPELINE_MODE;
    const durationSec = flags.get('duration') ? Number(flags.get('duration')) : undefined;
    const runId = flags.get('runId');
    const res = await enqueueTopicById(topicId, { mode, durationSec, runId, maxBudgetUsd: env.MAX_JOB_COST_USD });
    console.log(JSON.stringify({ enqueued: true, runId: res.job.runId, jobId: res.job._id.toString(), topic: res.job.topicSnapshot.topic }, null, 2));
    await disconnectMongo();
    return;
  }

  if (command === 'shorts-script') {
    const mode = (flags.get('mode') as 'mock' | 'live') ?? env.PIPELINE_MODE;
    const topicId = flags.get('topicId');
    const topicDoc = topicId ? await TopicModel.findById(topicId).lean() : null;
    if (topicId && !topicDoc) throw new Error(`Topic not found: ${topicId}`);

    const topicText = topicDoc?.title ?? flags.get('topic') ?? 'How Message Queues Prevent Duplicate AI Runs';
    const categoryKey = topicDoc?.categoryKey ?? flags.get('category') ?? 'technology_ai';
    const language = (flags.get('language') ?? topicDoc?.language ?? 'en') as 'en' | 'hi' | 'hinglish';
    const targetDurationSec = Number(flags.get('duration') ?? topicDoc?.targetDurationSec ?? 30);

    const effectiveEnv = { ...env, PIPELINE_MODE: mode };
    const tracker = new UsageTracker(effectiveEnv.MAX_JOB_COST_USD, 0);
    const adapters = createPipelineAdapters(effectiveEnv, tracker, true);
    const priorLearnings = await buildPriorVideoLearningsContext(5).catch(() => undefined);

    const res = await generateCategoryShortsScript(
      adapters.llm,
      {
        topic: topicText,
        goal: topicDoc?.goal ?? topicDoc?.suggestedShortsAngle,
        audience: topicDoc?.audience ?? `${categoryKey} YouTube Shorts viewers`,
        language,
        targetDurationSec,
        narrationStyle: topicDoc?.narrationStyle ?? 'crisp editorial explainer',
        categoryKey,
        aspectRatio: '9:16',
      },
      {
        researchBrief: topicDoc
          ? {
              categoryKey: topicDoc.categoryKey,
              hookIdea: topicDoc.hookIdea,
              sourceUrls: topicDoc.sourceUrls,
              suggestedShortsAngle: topicDoc.suggestedShortsAngle,
            }
          : undefined,
        priorLearnings,
      }
    );

    console.log(
      JSON.stringify(
        {
          mode,
          topic: topicText,
          categoryKey,
          voiceProfile: {
            key: res.voiceProfile.key,
            language: res.voiceProfile.language,
            speakingPaceWpm: res.voiceProfile.speakingPaceWpm,
          },
          hookReport: {
            isHeuristicOnly: res.hookReport.isHeuristicOnly,
            selectionReason: res.hookReport.selectionReason,
            topTwo: res.hookReport.topTwo,
            allFive: res.hookReport.candidates.map((c) => ({
              formulaName: c.formulaName,
              verdictScore: c.verdictScore,
              band: c.band,
              hook: c.hook,
            })),
          },
          durationEstimate: res.durationEstimate,
          script: res.script,
          estimatedCostUsd: tracker.getNewCostUsd(),
        },
        null,
        2
      )
    );
    await disconnectMongo();
    return;
  }

  if (command === 'web') {
    const { createDashboardApp } = await import('../server/app.js');
    const { controlTowerBus } = await import('../controlTower/eventBus.js');
    const { attachBullMqControlTowerTelemetry } = await import('../controlTower/telemetryHooks.js');
    const port = Number(flags.get('port') ?? process.env.PORT ?? '3100');

    const busPub = createRedisConnection(env.REDIS_URL);
    const busSub = createRedisConnection(env.REDIS_URL);
    const bullRedis = createRedisConnection(env.REDIS_URL);
    controlTowerBus.attachRedis(busPub, busSub);
    const bullTelemetry = attachBullMqControlTowerTelemetry(bullRedis);

    const app = createDashboardApp({ env, storage });
    const server = app.listen(port, () => {
      logger.info({ port, url: `http://127.0.0.1:${port}` }, 'AI Agent Control Tower listening');
    });
    const shutdownWeb = async () => {
      await bullTelemetry.close().catch(() => undefined);
      await controlTowerBus.close().catch(() => undefined);
      await Promise.all([busPub.quit(), busSub.quit(), bullRedis.quit()]).catch(() => undefined);
      await new Promise<void>((res) => server.close(() => res()));
      await disconnectMongo();
    };
    process.once('SIGINT', () => {
      void shutdownWeb().then(() => process.exit(0));
    });
    process.once('SIGTERM', () => {
      void shutdownWeb().then(() => process.exit(0));
    });
    return;
  }

  if (command === 'scheduler-trigger') {
    const { executeScheduledDailyShort } = await import('../automation/scheduler.js');
    const mode = flags.get('mode') === 'live' ? 'live' : flags.get('mode') === 'mock' ? 'mock' : undefined;
    const out = await executeScheduledDailyShort(env, {
      forceScan: flags.get('scan') !== 'false',
      modeOverride: mode,
    });
    console.log(JSON.stringify(out, null, 2));
    await disconnectMongo();
    return;
  }

  if (command === 'series-trigger') {
    const mode = flags.get('mode') === 'live' ? 'live' : flags.get('mode') === 'mock' ? 'mock' : undefined;
    const episodesFlag = flags.get('episodes') ? Number(flags.get('episodes')) : undefined;
    if (flags.get('sync') === 'true') {
      const { runDailyStorySeriesPipeline } = await import('../story/seriesOrchestrator.js');
      const { getLocalDateKey } = await import('../automation/scheduler.js');
      const dateKey = getLocalDateKey(new Date(), env.SERIES_TIMEZONE);
      const out = await runDailyStorySeriesPipeline({ env, storage, dateKey, modeOverride: mode });
      console.log(JSON.stringify(out, null, 2));
    } else {
      const { executeScheduledDailyStorySeries } = await import('../automation/scheduler.js');
      const out = await executeScheduledDailyStorySeries(env, {
        modeOverride: mode,
        storage,
        episodesCount: episodesFlag,
      });
      console.log(JSON.stringify(out, null, 2));
    }
    await disconnectMongo();
    return;
  }

  if (command === 'telegram-set-webhook') {
    const { setupTelegramWebhook } = await import('../telegram/telegramSetup.js');
    const res = await setupTelegramWebhook(env, flags.get('url'));
    console.log(JSON.stringify(res, null, 2));
    await disconnectMongo();
    return;
  }

  if (command === 'worker') {
    const { Queue } = await import('bullmq');
    const {
      DEFAULT_SCHEDULER_QUEUE_NAME,
      registerDurableSchedulers,
      startSchedulerWorker,
    } = await import('../automation/scheduler.js');
    const { StoryStageWorker, StoryLeaseReclaimer } = await import('../story/storyWorker.js');
    const concurrency = Number(flags.get('concurrency') ?? '3');
    const onceRunId = flags.get('onceRunId');
    const enableScheduler = flags.get('scheduler') !== 'false' && !onceRunId;

    const queueRedis = createRedisConnection(env.REDIS_URL);
    const workerRedis = createRedisConnection(env.REDIS_URL);
    const queue = createStageQueue(queueRedis, DEFAULT_STAGE_QUEUE_NAME);

    const storyQueueRedis = createRedisConnection(env.REDIS_URL);
    const storyWorkerRedis = createRedisConnection(env.REDIS_URL);
    const storyQueue = createStoryStageQueue(storyQueueRedis, DEFAULT_STORY_QUEUE_NAME);

    const schedulerRedis = createRedisConnection(env.REDIS_URL);
    const schedulerQueue = new Queue(DEFAULT_SCHEDULER_QUEUE_NAME, { connection: schedulerRedis });
    const telemetryPub = createRedisConnection(env.REDIS_URL);
    const { controlTowerBus } = await import('../controlTower/eventBus.js');
    controlTowerBus.attachRedis(telemetryPub);

    const outboxRelay = new OutboxRelay({
      queue,
      targetQueue: DEFAULT_STAGE_QUEUE_NAME,
      pollIntervalMs: env.OUTBOX_POLL_MS,
    });
    const reclaimer = new LeaseReclaimer({
      queue,
      pollIntervalMs: env.RECLAIMER_POLL_MS,
    });
    const stageWorker = new WorkflowStageWorker({
      env,
      storage,
      redisConnection: workerRedis,
      queueName: DEFAULT_STAGE_QUEUE_NAME,
      concurrency,
      allowMockToneFallback: flags.get('allowMockTone') === 'true',
    });

    const storyOutboxRelay = new OutboxRelay<StoryStageDispatchPayload>({
      queue: storyQueue,
      targetQueue: DEFAULT_STORY_QUEUE_NAME,
      pollIntervalMs: env.OUTBOX_POLL_MS,
    });
    const storyReclaimer = new StoryLeaseReclaimer({
      queue: storyQueue,
      pollIntervalMs: env.RECLAIMER_POLL_MS,
    });
    const storyWorker = new StoryStageWorker({
      env,
      storage,
      redisConnection: storyWorkerRedis,
      queueName: DEFAULT_STORY_QUEUE_NAME,
      concurrency: env.STORY_WORKER_CONCURRENCY,
      allowMockToneFallback: flags.get('allowMockTone') === 'true',
    });

    let schedulerWorker: ReturnType<typeof startSchedulerWorker> | undefined;
    let pollActive = false;
    let releasePollingLock: (() => Promise<void>) | undefined;
    let deliveryRetryTimer: NodeJS.Timeout | undefined;

    outboxRelay.start();
    reclaimer.start();
    storyOutboxRelay.start();
    storyReclaimer.start();

    if (enableScheduler) {
      await registerDurableSchedulers(schedulerQueue, env);
      schedulerWorker = startSchedulerWorker({
        redisConnection: createRedisConnection(env.REDIS_URL),
        env,
      });
    }

    if (!onceRunId && env.TELEGRAM_BOT_TOKEN?.trim()) {
      const { HttpTelegramClient, sanitizeTelegramErrorMessage } = await import('../telegram/telegramClient.js');
      const { retryDueTelegramDeliveries } = await import('../telegram/telegramNotifier.js');
      const tgClient = new HttpTelegramClient(env.TELEGRAM_BOT_TOKEN);

      // Periodic outbox-like retry sweep for delivery_failed approvals
      deliveryRetryTimer = setInterval(() => {
        void retryDueTelegramDeliveries({ env, client: tgClient, storage }).catch((err) => {
          logger.warn({ err: sanitizeTelegramErrorMessage(String(err)) }, 'Telegram delivery retry sweep error');
        });
      }, 60_000);

      // Explicit local polling only when webhook URL is unset AND Telegram reports no active webhook
      if (!env.TELEGRAM_WEBHOOK_PUBLIC_URL?.trim()) {
        const { handleTelegramUpdate } = await import('../telegram/telegramCommands.js');
        const { acquirePollingLock } = await import('../telegram/telegramSetup.js');

        let webhookActive = false;
        try {
          const whInfo = await tgClient.getWebhookInfo();
          webhookActive = Boolean(whInfo.url && whInfo.url.trim().length > 0);
          if (webhookActive) {
            logger.warn(
              { webhookUrl: whInfo.url },
              'Telegram webhook is active; skipping polling mode to avoid conflict.'
            );
          }
        } catch (err) {
          logger.warn(
            { err: sanitizeTelegramErrorMessage(String(err)) },
            'Could not verify Telegram webhook status; skipping automatic polling.'
          );
          webhookActive = true;
        }

        if (!webhookActive) {
          const lock = await acquirePollingLock();
          if (!lock.acquired) {
            logger.warn(
              { existingPid: lock.existingPid },
              'Another Telegram polling process is already running; skipping polling.'
            );
          } else {
            releasePollingLock = lock.release;
            pollActive = true;
            void (async () => {
              let offset: number | undefined;
              while (pollActive) {
                try {
                  const updates = await tgClient.getUpdates(offset, 15);
                  for (const u of updates) {
                    offset = u.update_id + 1;
                    await handleTelegramUpdate({ env, client: tgClient, update: u, storage });
                  }
                } catch (err) {
                  const msg = sanitizeTelegramErrorMessage(String(err));
                  if (/409|conflict/i.test(msg)) {
                    logger.error({ err: msg }, 'Telegram 409 polling conflict detected; stopping polling loop.');
                    pollActive = false;
                    break;
                  }
                  logger.warn({ err: msg }, 'Telegram polling tick error');
                  await new Promise((r) => setTimeout(r, 3000));
                }
              }
            })();
          }
        }
      }
    }

    const shutdown = async () => {
      logger.info('Shutting down Phase 2 worker runtime...');
      pollActive = false;
      if (deliveryRetryTimer) clearInterval(deliveryRetryTimer);
      if (releasePollingLock) await releasePollingLock();
      await reclaimer.stop();
      await outboxRelay.stop();
      await storyReclaimer.stop();
      await storyOutboxRelay.stop();
      if (schedulerWorker) await schedulerWorker.close();
      await schedulerQueue.close();
      await schedulerRedis.quit();
      await storyWorker.close();
      await storyQueue.close();
      await storyQueueRedis.quit();
      await storyWorkerRedis.quit();
      await stageWorker.close();
      await queue.close();
      await telemetryPub.quit().catch(() => undefined);
      await queueRedis.quit();
      await workerRedis.quit();
      await disconnectMongo();
    };

    if (onceRunId) {
      const timeoutMs = Number(flags.get('timeoutMs') ?? '600000');
      const started = Date.now();
      while (Date.now() - started < timeoutMs) {
        const job = await JobModel.findOne({ runId: onceRunId }).lean();
        if (job && ['completed', 'failed', 'dead_letter', 'cancelled'].includes(job.status)) {
          console.log(JSON.stringify(await getJobDetails(onceRunId), null, 2));
          await shutdown();
          if (job.status !== 'completed') process.exitCode = 1;
          return;
        }
        await new Promise((r) => setTimeout(r, 500));
      }
      await shutdown();
      throw new Error(`Timed out waiting for job ${onceRunId} completion`);
    }

    process.once('SIGINT', () => {
      void shutdown().then(() => process.exit(0));
    });
    process.once('SIGTERM', () => {
      void shutdown().then(() => process.exit(0));
    });
    return;
  }

  throw new Error(`Unknown command: ${command}`);
}

main().catch(async (err) => {
  logger.error({ err }, 'Phase 2 CLI error');
  await disconnectMongo().catch(() => undefined);
  process.exitCode = 1;
});
