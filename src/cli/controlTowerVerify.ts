import { loadEnv, isTelegramEnabled, isYouTubeOAuthConfigured } from '../config/env.js';
import { runWithControlTowerContext } from '../controlTower/context.js';
import { controlTowerBus } from '../controlTower/eventBus.js';
import { syncAndVerifyPlatforms } from '../controlTower/platformRegistry.js';
import {
  emitStageLifecycleEvent,
  recordActiveBoundaryCall,
  upsertAutomationRun,
} from '../controlTower/telemetryHooks.js';
import { HackerNewsTrendAdapter } from '../adapters/trends/hackerNews.js';
import { connectMongo, disconnectMongo } from '../db/connection.js';
import { AutomationRunModel, ExecutionEventModel, ToolCallRecordModel } from '../db/models/index.js';
import { createRedisConnection } from '../queue/bullmq.js';
import { createObjectStorage } from '../storage/factory.js';
import { HttpTelegramClient } from '../telegram/telegramClient.js';
import { resolveMediaBinaries } from '../utils/binaryPaths.js';
import { runBinary } from '../utils/processRunner.js';
import { verifyYouTubeChannelReadOnly } from '../youtube/youtubeUploader.js';

/**
 * Executes a single clearly labeled, safe, read-only Control Tower health-check run
 * using only free/read-only endpoints and local binaries (zero video generation,
 * zero YouTube uploads, and zero paid API calls).
 */
async function main(): Promise<void> {
  const env = loadEnv();
  await connectMongo(env.MONGODB_URI);

  const redisPub = createRedisConnection(env.REDIS_URL);
  controlTowerBus.attachRedis(redisPub);

  const ts = Date.now();
  const runId = `test_healthcheck_${ts}`;
  const childRunId = `${runId}_child_verify`;

  try {
    await upsertAutomationRun({
      runId,
      workflowId: 'animated_story_series',
      workflowName: '[CONTROLLED TEST] Read-Only Telemetry Health Check',
      platform: 'youtube',
      triggerType: 'healthcheck_verification',
      status: 'RUNNING',
      currentStage: 'trend_research',
      currentAction: 'Running safe read-only adapter boundary probes (no paid APIs, no uploads)',
      assignedAgentId: 'trend_research_agent',
      totalStages: 5,
      completedStages: 0,
      metadata: { controlledTest: true, readOnly: true },
    });

    await upsertAutomationRun({
      runId: childRunId,
      parentRunId: runId,
      workflowId: 'control_tower_probe',
      workflowName: '[CONTROLLED TEST] Read-Only Boundary Child Probe',
      platform: 'youtube',
      triggerType: 'healthcheck_verification',
      status: 'RUNNING',
      currentStage: 'episode_qa',
      assignedAgentId: 'qa_agent',
      totalStages: 2,
      completedStages: 0,
      metadata: { controlledTest: true, parentRunId: runId },
    });

    // 1. Trend Research (Free live HackerNews read-only feed)
    await emitStageLifecycleEvent({
      runId,
      workflowId: 'animated_story_series',
      workflowName: '[CONTROLLED TEST] Read-Only Telemetry Health Check',
      stageName: 'story_research',
      workUnitKey: 'healthcheck',
      workerId: 'healthcheck_cli',
      phase: 'started',
    });
    const hn = new HackerNewsTrendAdapter('live');
    const hnItems = await runWithControlTowerContext(
      {
        runId,
        workflowId: 'animated_story_series',
        stageId: 'story_research:healthcheck',
        agentId: 'trend_research_agent',
      },
      () =>
        hn.discover({
          categoryKey: 'technology_ai',
          query: 'AI',
          keywords: ['AI', 'agent'],
          maxResults: 3,
        })
    );
    await emitStageLifecycleEvent({
      runId,
      workflowId: 'animated_story_series',
      workflowName: '[CONTROLLED TEST] Read-Only Telemetry Health Check',
      stageName: 'story_research',
      workUnitKey: 'healthcheck',
      workerId: 'healthcheck_cli',
      phase: 'completed',
      artifactRefs: { sampleHeadline: hnItems[0]?.title ?? null, count: hnItems.length },
    });

    // 2. FFmpeg / FFprobe local binary check + controlled error probe under child run
    const { ffmpegPath, ffprobePath } = resolveMediaBinaries(env);
    await emitStageLifecycleEvent({
      runId: childRunId,
      parentRunId: runId,
      workflowId: 'control_tower_probe',
      workflowName: '[CONTROLLED TEST] Read-Only Boundary Child Probe',
      stageName: 'episode_render',
      workUnitKey: 'healthcheck_binary',
      workerId: 'healthcheck_cli',
      phase: 'started',
    });
    await runWithControlTowerContext(
      {
        runId: childRunId,
        parentRunId: runId,
        workflowId: 'control_tower_probe',
        stageId: 'episode_render:healthcheck_binary',
        agentId: 'rendering_agent',
      },
      async () => {
        await runBinary(ffmpegPath, ['-version'], 10_000);
        await runBinary(ffprobePath, ['-version'], 10_000);
      }
    );
    await emitStageLifecycleEvent({
      runId: childRunId,
      parentRunId: runId,
      workflowId: 'control_tower_probe',
      workflowName: '[CONTROLLED TEST] Read-Only Boundary Child Probe',
      stageName: 'episode_render',
      workUnitKey: 'healthcheck_binary',
      workerId: 'healthcheck_cli',
      phase: 'completed',
    });

    // Controlled error failure probe (safe missing local probe file)
    await emitStageLifecycleEvent({
      runId: childRunId,
      parentRunId: runId,
      workflowId: 'control_tower_probe',
      workflowName: '[CONTROLLED TEST] Read-Only Boundary Child Probe',
      stageName: 'episode_qa',
      workUnitKey: 'controlled_error_probe',
      workerId: 'healthcheck_cli',
      phase: 'started',
    });
    await runWithControlTowerContext(
      {
        runId: childRunId,
        parentRunId: runId,
        workflowId: 'control_tower_probe',
        stageId: 'episode_qa:controlled_error_probe',
        agentId: 'qa_agent',
      },
      async () => {
        const probeErrRes = await runBinary(
          ffprobePath,
          ['-v', 'error', 'controlled_test_missing_probe.mp4'],
          10_000
        );
        if (probeErrRes.exitCode !== 0) {
          await recordActiveBoundaryCall({
            provider: 'ffprobe',
            modelName: 'local-binary',
            toolName: 'controlled_error_probe',
            startedAt: new Date(),
            status: 'failed',
            inputSummary: '[CONTROLLED TEST] Missing file QA check',
            outputSummary: 'Controlled test failure captured as expected',
            costUsd: null,
            costAvailable: false,
            error: new Error('QA failed: controlled test probe missing file check'),
          });
        }
      }
    );
    await emitStageLifecycleEvent({
      runId: childRunId,
      parentRunId: runId,
      workflowId: 'control_tower_probe',
      workflowName: '[CONTROLLED TEST] Read-Only Boundary Child Probe',
      stageName: 'episode_qa',
      workUnitKey: 'controlled_error_probe',
      workerId: 'healthcheck_cli',
      phase: 'failed',
      error: new Error('Controlled test QA failure triggered cleanly for verification'),
    });

    // 3. Backblaze B2 read-only HEAD probe
    const storage = createObjectStorage(env);
    await runWithControlTowerContext(
      {
        runId,
        workflowId: 'animated_story_series',
        stageId: 'b2_head_probe',
        agentId: 'rendering_agent',
      },
      async () => {
        const b2Start = new Date();
        const head = await storage.headObject('youtube-factory/control-tower-healthcheck-nonexistent.txt');
        await recordActiveBoundaryCall({
          provider: storage.providerName,
          modelName: 's3-compatible',
          toolName: 'headObject_probe',
          startedAt: b2Start,
          status: 'completed',
          inputSummary: `Read-only B2 HEAD on bucket ${storage.bucket}`,
          outputSummary: `B2 HEAD responded cleanly (exists=${head.exists})`,
          usage: { exists: head.exists },
          costUsd: null,
          costAvailable: false,
        });
      }
    );

    // 4. Telegram read-only getMe + getWebhookInfo probe
    if (isTelegramEnabled(env)) {
      const tg = new HttpTelegramClient(env.TELEGRAM_BOT_TOKEN!);
      await runWithControlTowerContext(
        {
          runId,
          workflowId: 'animated_story_series',
          stageId: 'telegram_readonly_probe',
          agentId: 'telegram_approval_agent',
        },
        async () => {
          await tg.getMe();
          await tg.getWebhookInfo();
        }
      );
    }

    // 5. YouTube read-only OAuth channel verification (no upload)
    if (isYouTubeOAuthConfigured(env)) {
      await runWithControlTowerContext(
        {
          runId,
          workflowId: 'animated_story_series',
          stageId: 'youtube_readonly_probe',
          agentId: 'youtube_upload_agent',
        },
        async () => {
          await verifyYouTubeChannelReadOnly(env);
          await syncAndVerifyPlatforms(env, { checkLiveYouTube: true });
        }
      );
    }

    await upsertAutomationRun({
      runId: childRunId,
      parentRunId: runId,
      workflowId: 'control_tower_probe',
      workflowName: '[CONTROLLED TEST] Read-Only Boundary Child Probe',
      platform: 'youtube',
      triggerType: 'healthcheck_verification',
      status: 'COMPLETED',
      currentStage: 'episode_qa',
      completedStages: 2,
      completedAt: new Date(),
    });

    await upsertAutomationRun({
      runId,
      workflowId: 'animated_story_series',
      workflowName: '[CONTROLLED TEST] Read-Only Telemetry Health Check',
      platform: 'youtube',
      triggerType: 'healthcheck_verification',
      status: 'COMPLETED',
      currentStage: 'complete',
      completedStages: 5,
      completedAt: new Date(),
    });

    const [eventCount, toolCallCount, runDoc] = await Promise.all([
      ExecutionEventModel.countDocuments({ runId: { $in: [runId, childRunId] } }),
      ToolCallRecordModel.countDocuments({ runId: { $in: [runId, childRunId] } }),
      AutomationRunModel.findOne({ runId }).lean(),
    ]);

    console.log(
      JSON.stringify(
        {
          ok: true,
          runId,
          childRunId,
          childRunIdsRecordedOnParent: runDoc?.childRunIds ?? [],
          executionEventsPersisted: eventCount,
          toolCallsPersisted: toolCallCount,
          paidApisInvoked: 0,
          videosGenerated: 0,
          youtubeUploads: 0,
        },
        null,
        2
      )
    );
  } finally {
    await controlTowerBus.close().catch(() => undefined);
    await redisPub.quit().catch(() => undefined);
    await disconnectMongo();
  }
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
});
