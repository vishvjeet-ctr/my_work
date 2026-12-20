import { once } from 'node:events';
import http from 'node:http';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { AppEnv, loadEnv } from '../src/config/env.js';
import {
  buildCanonicalAgentSeeds,
  buildEnrichedAgentProfiles,
  resolveAgentIdForStage,
} from '../src/controlTower/agentRegistry.js';
import { signSessionCookieValue, verifySessionCookieValue } from '../src/controlTower/auth.js';
import { runWithControlTowerContext } from '../src/controlTower/context.js';
import { classifyControlTowerError } from '../src/controlTower/errorClassifier.js';
import { controlTowerBus } from '../src/controlTower/eventBus.js';
import { syncAndVerifyPlatforms } from '../src/controlTower/platformRegistry.js';
import { redactSignedUrl, sanitizeForControlTower } from '../src/controlTower/redactor.js';
import {
  describeStageAction,
  emitStageLifecycleEvent,
  recordToolCallEvent,
} from '../src/controlTower/telemetryHooks.js';
import { resolveMediaBinaries } from '../src/utils/binaryPaths.js';
import { runBinary } from '../src/utils/processRunner.js';
import { connectMongo, disconnectMongo } from '../src/db/connection.js';
import {
  AgentDefinitionModel,
  AuditEventModel,
  AutomationRunModel,
  ExecutionEventModel,
  FactoryControlModel,
  PlatformConnectionModel,
  ProviderUsageLogModel,
  StoryEpisodeModel,
  StorySeriesModel,
  StoryStageRunModel,
  SystemHeartbeatModel,
  ToolCallRecordModel,
} from '../src/db/models/index.js';
import { createDashboardApp } from '../src/server/app.js';
import { ObjectStorageProvider } from '../src/storage/interfaces.js';

const TEST_MONGO_URI =
  process.env.TEST_MONGODB_URI_CT ?? 'mongodb://127.0.0.1:27017/yt_factory_test_ct?replicaSet=rs0';

function createStubStorage(): ObjectStorageProvider {
  return {
    providerName: 'b2',
    bucket: 'test-private-bucket',
    uploadFile: async (_localPath, key) => ({
      bucket: 'test-private-bucket',
      key,
      sizeBytes: 128,
      checksumSha256: 'abc',
      provider: 'b2',
    }),
    downloadFile: async () => undefined,
    headObject: async () => ({ exists: true, sizeBytes: 128 }),
    deleteObject: async () => undefined,
    getPresignedDownloadUrl: async (key) =>
      `https://s3.us-east-005.backblazeb2.com/test-private-bucket/${key}?X-Amz-Signature=deadbeef`,
  };
}

describe('AI Agent Control Tower', () => {
  let env: AppEnv;
  let server: http.Server;
  let baseUrl: string;

  beforeAll(async () => {
    await connectMongo(TEST_MONGO_URI);
    env = loadEnv({
      NODE_ENV: 'test',
      PIPELINE_MODE: 'mock',
      MONGODB_URI: TEST_MONGO_URI,
      STORAGE_PROVIDER: 'r2',
      CONTROL_TOWER_ADMIN_TOKEN: '',
      TELEGRAM_BOT_TOKEN: '',
      YOUTUBE_CLIENT_ID: '',
      YOUTUBE_CLIENT_SECRET: '',
      YOUTUBE_REFRESH_TOKEN: '',
    });

    const app = createDashboardApp({ env, storage: createStubStorage() });
    server = app.listen(0);
    await once(server, 'listening');
    const addr = server.address();
    if (!addr || typeof addr === 'string') throw new Error('Expected numeric server port');
    baseUrl = `http://127.0.0.1:${addr.port}`;
  });

  beforeEach(async () => {
    await Promise.all([
      AgentDefinitionModel.deleteMany({}),
      AutomationRunModel.deleteMany({}),
      ExecutionEventModel.deleteMany({}),
      ToolCallRecordModel.deleteMany({}),
      AuditEventModel.deleteMany({}),
      FactoryControlModel.deleteMany({}),
      PlatformConnectionModel.deleteMany({}),
      ProviderUsageLogModel.deleteMany({}),
      StoryEpisodeModel.deleteMany({}),
      StorySeriesModel.deleteMany({}),
      StoryStageRunModel.deleteMany({}),
      SystemHeartbeatModel.deleteMany({}),
    ]);
  });

  afterAll(async () => {
    await controlTowerBus.close();
    if (server) {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
    await disconnectMongo();
  });

  it('redacts API keys, Bearer headers, Telegram bot tokens, and B2 presigned signatures', () => {
    const raw = {
      authorization: 'Bearer super-secret-jwt-value',
      refresh_token: '1//09abcdef',
      nested: {
        gemini: 'Key AIzaSyDummySecretKey123456789012345',
        tg: 'Failed calling https://api.telegram.org/bot1234567:ABCDEFGHIJKLMNOpqrstuvwxyz12345/sendMessage',
        signedUrl:
          'https://s3.us-east-005.backblazeb2.com/bucket/preview.mp4?X-Amz-Algorithm=AWS4-HMAC-SHA256&X-Amz-Signature=secret123',
      },
    };
    const cleaned = sanitizeForControlTower(raw);
    const json = JSON.stringify(cleaned);
    expect(json).not.toContain('super-secret-jwt-value');
    expect(json).not.toContain('1//09abcdef');
    expect(json).not.toContain('AIzaSyDummySecretKey123456789012345');
    expect(json).not.toContain('1234567:ABCDEFGHIJKLMNOpqrstuvwxyz12345');
    expect(json).not.toContain('secret123');
    expect(redactSignedUrl(raw.nested.signedUrl)).toContain('[PRESIGNED_PARAMS_REDACTED]');
  });

  it('classifies failures into actionable error categories with non-retryable guards', () => {
    expect(classifyControlTowerError(new Error('HTTP 401 unauthorized invalid_grant')).classification).toBe('AUTH_ERROR');
    expect(classifyControlTowerError(new Error('HTTP 401 unauthorized')).retryable).toBe(false);
    expect(classifyControlTowerError(new Error('Cloudflare Neurons daily quota exceeded')).classification).toBe('QUOTA_EXCEEDED');
    expect(classifyControlTowerError(new Error('HTTP 429 Too Many Requests rate limit')).classification).toBe('RATE_LIMIT');
    expect(classifyControlTowerError(new Error('FFmpeg libx264 codec failed')).classification).toBe('MEDIA_RENDER_ERROR');
    expect(classifyControlTowerError(new Error('Technical QA failed: silent section detected')).classification).toBe('QA_FAILED');
    expect(classifyControlTowerError(new Error('Worker lease expired / reclaimed')).classification).toBe('WORKER_CRASHED');
  });

  it('computes honest reliability scores and prevents small-sample overconfidence', async () => {
    const now = new Date();
    const series = await StorySeriesModel.create({
      seriesId: 'series_ct_1',
      dateKey: '2026-12-17',
      mode: 'mock',
      title: 'Test Series',
      englishTitle: 'Test Series',
      language: 'hi',
      theme: {},
      researchSources: [],
      researchTimestamp: now,
      originalityReport: {},
      storyBible: {},
      visualStyleLock: {},
      characterReferences: [],
      episodeIds: [],
      currentVersion: 1,
      approvalMode: 'per_episode',
      productionStatus: 'producing_episodes',
      approvalStatus: 'not_ready',
      approvalHistory: [],
      callbackIdempotencyKeys: [],
      totalEstimatedCost: 0,
      totalActualCost: 0,
      maxBudgetUsd: 2,
    });

    // Insert 2 stages for image_generation_agent (< 3 sample threshold -> insufficient score)
    await StoryStageRunModel.create([
      {
        seriesObjectId: series._id,
        seriesId: series.seriesId,
        episodeNumber: 1,
        renderVersion: 1,
        stageName: 'episode_images',
        workUnitKey: 'ep1',
        stageVersion: 0,
        status: 'completed',
        attempt: 1,
        maxAttempts: 3,
        idempotencyKey: 'k1',
        startedAt: new Date(now.getTime() - 2000),
        completedAt: now,
      },
      {
        seriesObjectId: series._id,
        seriesId: series.seriesId,
        episodeNumber: 2,
        renderVersion: 1,
        stageName: 'episode_images',
        workUnitKey: 'ep2',
        stageVersion: 0,
        status: 'completed',
        attempt: 1,
        maxAttempts: 3,
        idempotencyKey: 'k2',
        startedAt: new Date(now.getTime() - 1000),
        completedAt: now,
      },
    ]);

    const profiles = await buildEnrichedAgentProfiles(env, 30);
    const imgAgent = profiles.find((a) => a.agentId === 'image_generation_agent')!;
    expect(imgAgent.metrics.totalExecutions).toBe(2);
    expect(imgAgent.reliability.score).toBeNull();
    expect(imgAgent.reliability.confidence).toBe('low');

    // Add 1 more stage + 1 failure -> 4 sample size -> non-null score < 100
    await StoryStageRunModel.create([
      {
        seriesObjectId: series._id,
        seriesId: series.seriesId,
        episodeNumber: 3,
        renderVersion: 1,
        stageName: 'episode_images',
        workUnitKey: 'ep3',
        stageVersion: 0,
        status: 'completed',
        attempt: 1,
        maxAttempts: 3,
        idempotencyKey: 'k3',
        startedAt: new Date(now.getTime() - 1200),
        completedAt: now,
      },
      {
        seriesObjectId: series._id,
        seriesId: series.seriesId,
        episodeNumber: 4,
        renderVersion: 1,
        stageName: 'episode_images',
        workUnitKey: 'ep4',
        stageVersion: 0,
        status: 'failed',
        attempt: 2,
        maxAttempts: 3,
        idempotencyKey: 'k4',
        startedAt: new Date(now.getTime() - 500),
        completedAt: now,
      },
    ]);

    const updatedProfiles = await buildEnrichedAgentProfiles(env, 30);
    const imgUpdated = updatedProfiles.find((a) => a.agentId === 'image_generation_agent')!;
    expect(imgUpdated.metrics.totalExecutions).toBe(4);
    expect(imgUpdated.reliability.score).not.toBeNull();
    expect(imgUpdated.reliability.score!).toBeLessThan(100);
    expect(imgUpdated.reliability.distinctMetrics.workflowStageCompletionRate).toBe(75);
  });

  it('deduplicates events, persists to Mongo, and supports SSE + Last-Event-ID replay', async () => {
    const first = await controlTowerBus.publish({
      eventId: 'dedup_evt_1',
      eventType: 'stage.started',
      severity: 'INFO',
      runId: 'run_sse_1',
      agentId: 'story_writer_agent',
      outputSummary: 'Started story_bible',
    });
    const dup = await controlTowerBus.publish({
      eventId: 'dedup_evt_1',
      eventType: 'stage.started',
      severity: 'INFO',
      runId: 'run_sse_1',
      agentId: 'story_writer_agent',
      outputSummary: 'Started story_bible',
    });
    expect(dup.sequence).toBe(first.sequence);

    const second = await controlTowerBus.publish({
      eventId: 'dedup_evt_2',
      eventType: 'tool.failed',
      severity: 'ERROR',
      runId: 'run_sse_1',
      agentId: 'image_generation_agent',
      errorMessage: 'Request failed with token AIzaSecretShouldNeverAppear1234567890',
    });

    const persistedCount = await ExecutionEventModel.countDocuments({ runId: 'run_sse_1' });
    expect(persistedCount).toBe(2);

    const replay = await controlTowerBus.getReplaySince(first.sequence);
    expect(replay.some((e) => e.eventId === second.eventId)).toBe(true);
    expect(replay.find((e) => e.eventId === second.eventId)?.errorMessage).toContain('[REDACTED_GEMINI_KEY]');

    // Test real SSE HTTP stream replay via Last-Event-ID header
    const abort = new AbortController();
    const sseRes = await fetch(`${baseUrl}/api/control-tower/events/stream?runId=run_sse_1`, {
      headers: { 'Last-Event-ID': String(first.sequence) },
      signal: abort.signal,
    });
    expect(sseRes.status).toBe(200);
    expect(sseRes.headers.get('content-type')).toContain('text/event-stream');

    const reader = sseRes.body!.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    while (!buffer.includes('event: connected')) {
      const chunk = await reader.read();
      if (chunk.done) break;
      buffer += decoder.decode(chunk.value, { stream: true });
    }
    abort.abort();
    expect(buffer).toContain('dedup_evt_2');
    expect(buffer).not.toContain('AIzaSecretShouldNeverAppear1234567890');
  });

  it('serves overview, run trace, agent config, approvals, platforms, CSV usage, emergency stop, and audit endpoints', async () => {
    await emitStageLifecycleEvent({
      runId: 'series_api_1',
      workflowId: 'animated_story_series',
      workflowName: 'AI Animated Story Series (5-Episode)',
      stageName: 'story_bible',
      workUnitKey: 'bible',
      workerId: 'worker_1',
      phase: 'started',
    });
    await recordToolCallEvent({
      runId: 'series_api_1',
      agentId: 'story_writer_agent',
      provider: 'gemini',
      modelName: 'gemini-3.8-flash',
      toolName: 'generateStoryBible',
      sanitizedInput: { apiKey: 'AIzaShouldScrub123456789012345', theme: 'Railway Mystery' },
      durationMs: 420,
      costUsd: 0.012,
      status: 'completed',
    });
    await ProviderUsageLogModel.create({
      jobId: new StorySeriesModel()._id,
      stage: 'story_bible',
      provider: 'gemini',
      operation: 'generateStoryBible',
      modelId: 'gemini-3.8-flash',
      unitType: 'tokens',
      inputUnits: 1200,
      outputUnits: 800,
      estimatedCostUsd: 0.012,
      computeTimeMs: 420,
      isRetry: false,
      isMock: false,
      recordedAt: new Date(),
    });

    // Overview
    const ovRes = await fetch(`${baseUrl}/api/control-tower/overview?range=24h`);
    expect(ovRes.status).toBe(200);
    const ov = await ovRes.json();
    expect(ov.kpis.configuredAgents).toBe(12);
    expect(ov.topology3d.nodes.length).toBe(12);
    expect(ov.kpis.todaySpendUsd).toBeCloseTo(0.012, 4);

    // Agent config validation + audit
    const badCfg = await fetch(`${baseUrl}/api/control-tower/agents/story_writer_agent/config`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ concurrency: 99 }),
    });
    expect(badCfg.status).toBe(400);

    const okCfg = await fetch(`${baseUrl}/api/control-tower/agents/story_writer_agent/pause`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ reason: 'Checking queue backpressure' }),
    });
    expect(okCfg.status).toBe(200);
    const okCfgJson = await okCfg.json();
    expect(okCfgJson.agent.paused).toBe(true);

    // Run trace + JSON export + redaction verification
    const traceRes = await fetch(`${baseUrl}/api/control-tower/runs/series_api_1/trace`);
    expect(traceRes.status).toBe(200);
    const traceJson = await traceRes.json();
    expect(traceJson.toolCalls.length).toBe(1);
    expect(JSON.stringify(traceJson)).not.toContain('AIzaShouldScrub123456789012345');

    // Approval center version check & atomic transition
    const parentSeries = await StorySeriesModel.create({
      seriesId: 'series_app_1',
      dateKey: '2026-12-17',
      mode: 'mock',
      title: 'Approval Test',
      englishTitle: 'Approval Test',
      language: 'hi',
      theme: {},
      researchSources: [],
      researchTimestamp: new Date(),
      originalityReport: {},
      storyBible: {},
      visualStyleLock: {},
      characterReferences: [],
      episodeIds: [],
      currentVersion: 1,
      approvalMode: 'per_episode',
      productionStatus: 'awaiting_approval',
      approvalStatus: 'awaiting_approval',
      approvalHistory: [],
      callbackIdempotencyKeys: [],
      totalEstimatedCost: 0,
      totalActualCost: 0,
      maxBudgetUsd: 2,
    });
    await StoryEpisodeModel.create({
      episodeId: 'series_app_1_ep1',
      seriesId: parentSeries._id,
      seriesKey: 'series_app_1',
      episodeNumber: 1,
      title: 'Ep 1',
      synopsis: 'Test',
      script: {},
      sceneBreakdown: [],
      visualAssets: [],
      audioAssets: [],
      duration: 90,
      renderVersion: 2,
      approvalStatus: 'awaiting_approval',
      approvalHistory: [],
      callbackIdempotencyKeys: [],
      productionStatus: 'ready_for_review',
      youtubeUploadStatus: 'not_uploaded',
      scheduledPublishDayOffset: 0,
      createdAt: new Date(),
      updatedAt: new Date(),
    });

    // Stale version fails 409
    const staleApp = await fetch(`${baseUrl}/api/control-tower/approvals/episode/series_app_1_ep1/decision`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'approve', version: 1 }),
    });
    expect(staleApp.status).toBe(409);

    // Matching version succeeds 200
    const goodApp = await fetch(`${baseUrl}/api/control-tower/approvals/episode/series_app_1_ep1/decision`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'approve', version: 2 }),
    });
    expect(goodApp.status).toBe(200);

    // Cannot regenerate over approved version
    const regenApproved = await fetch(`${baseUrl}/api/control-tower/approvals/episode/series_app_1_ep1/decision`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'regenerate', version: 2, instructions: 'Change hero' }),
    });
    expect(regenApproved.status).toBe(409);

    // Platforms honest reporting (YouTube + unconfigured adapters)
    const platforms = await syncAndVerifyPlatforms(env, { checkLiveYouTube: false });
    expect(platforms.find((p) => p.platformId === 'youtube')?.status).toBe('not_configured');
    expect(platforms.find((p) => p.platformId === 'linkedin')?.status).toBe('disabled');

    // CSV Usage Export
    const csvRes = await fetch(`${baseUrl}/api/control-tower/usage?range=30d&format=csv`);
    expect(csvRes.status).toBe(200);
    expect(csvRes.headers.get('content-type')).toContain('text/csv');
    expect(await csvRes.text()).toContain('gemini-3.8-flash');

    // Emergency stop & reset
    const estopRes = await fetch(`${baseUrl}/api/control-tower/emergency-stop`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ reason: 'Automated safety test' }),
    });
    expect(estopRes.status).toBe(200);
    const estopJson = await estopRes.json();
    expect(estopJson.emergencyStop).toBe(true);

    const runAfterStop = await AutomationRunModel.findOne({ runId: 'series_api_1' }).lean();
    expect(runAfterStop?.status).toBe('PAUSED');

    const auditRes = await fetch(`${baseUrl}/api/control-tower/audit?limit=20`);
    const auditJson = await auditRes.json();
    expect(auditJson.audits.some((a: { action: string }) => a.action === 'system.emergency_stop')).toBe(true);
    expect(auditJson.audits.some((a: { action: string }) => a.action === 'approval.episode.approve')).toBe(true);
  });

  it('enforces Control Tower admin token, session cookie, expiration, and CSRF checks', async () => {
    const securedEnv = loadEnv({
      NODE_ENV: 'test',
      PIPELINE_MODE: 'mock',
      MONGODB_URI: TEST_MONGO_URI,
      CONTROL_TOWER_ADMIN_TOKEN: 'ct-secret-admin-pass-123',
      CONTROL_TOWER_SESSION_SECRET: 'ct-hmac-signing-key-xyz',
    });
    const securedApp = createDashboardApp({ env: securedEnv, storage: createStubStorage() });
    const secServer = securedApp.listen(0);
    await once(secServer, 'listening');
    const secAddr = secServer.address();
    if (!secAddr || typeof secAddr === 'string') throw new Error('Expected port');
    const secUrl = `http://127.0.0.1:${secAddr.port}`;

    try {
      const unauth = await fetch(`${secUrl}/api/control-tower/overview`);
      expect(unauth.status).toBe(401);

      const unauthMut = await fetch(`${secUrl}/api/control-tower/emergency-stop`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: '{}',
      });
      expect(unauthMut.status).toBe(401);

      const badLogin = await fetch(`${secUrl}/api/control-tower/auth/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ token: 'wrong' }),
      });
      expect(badLogin.status).toBe(401);

      const okLogin = await fetch(`${secUrl}/api/control-tower/auth/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ token: 'ct-secret-admin-pass-123' }),
      });
      expect(okLogin.status).toBe(200);
      const setCookie = okLogin.headers.get('set-cookie') ?? '';
      expect(setCookie).toContain('ct_session=');
      expect(setCookie).toContain('HttpOnly');
      const cookiePair = setCookie.split(';')[0]!;

      const cookieOk = await fetch(`${secUrl}/api/control-tower/health`, {
        headers: { Cookie: cookiePair },
      });
      expect(cookieOk.status).toBe(200);

      // Cross-origin CSRF attempt rejected with 403
      const csrfBlocked = await fetch(`${secUrl}/api/control-tower/emergency-stop`, {
        method: 'POST',
        headers: {
          Cookie: cookiePair,
          Origin: 'https://evil.example.com',
          'Content-Type': 'application/json',
        },
        body: '{}',
      });
      expect(csrfBlocked.status).toBe(403);

      // Expired HMAC cookie rejected (8 days old > 7-day TTL)
      const expiredCookieVal = signSessionCookieValue(
        securedEnv,
        Date.now() - 8 * 24 * 60 * 60 * 1000
      );
      expect(verifySessionCookieValue(securedEnv, expiredCookieVal)).toBe(false);
      const expiredRes = await fetch(`${secUrl}/api/control-tower/overview`, {
        headers: { Cookie: `ct_session=${encodeURIComponent(expiredCookieVal)}` },
      });
      expect(expiredRes.status).toBe(401);

      const bearerOk = await fetch(`${secUrl}/api/control-tower/health`, {
        headers: { Authorization: 'Bearer ct-secret-admin-pass-123' },
      });
      expect(bearerOk.status).toBe(200);
    } finally {
      await new Promise<void>((resolve) => secServer.close(() => resolve()));
    }
  });

  it('instruments local binary boundary (ffprobe) cleanly with async telemetry context and unavailable-cost honesty', async () => {
    const { ffprobePath } = resolveMediaBinaries(env);
    await runWithControlTowerContext(
      {
        runId: 'test_boundary_ctx_1',
        parentRunId: 'parent_series_ctx_1',
        workflowId: 'animated_story_episode',
        stageId: 'episode_qa:ep1',
        agentId: 'qa_agent',
      },
      async () => {
        const res = await runBinary(ffprobePath, ['-version'], 10_000);
        expect(res.exitCode).toBe(0);

        const failRes = await runBinary(ffprobePath, ['-hide_banner', 'nonexistent_file_xyz.mp4'], 10_000);
        expect(failRes.exitCode).not.toBe(0);
      }
    );

    const calls = await ToolCallRecordModel.find({ runId: 'test_boundary_ctx_1' }).sort({ createdAt: 1 }).lean();
    expect(calls.length).toBe(2);
    expect(calls[0]?.provider).toBe('ffprobe');
    expect(calls[0]?.agentId).toBe('qa_agent');
    expect(calls[0]?.parentRunId).toBe('parent_series_ctx_1');
    expect(calls[0]?.status).toBe('completed');
    expect(calls[1]?.status).toBe('failed');
    expect(calls[1]?.costUsd).toBeNull();
    expect(calls[1]?.costAvailable).toBe(false);
    expect(calls[1]?.errorClassification).toBeDefined();
  });

  it('serves 3D Virtual Office state with real agent statuses, workflow trails, inspector details, department controls, and dynamic LinkedIn extensibility', async () => {
    // 1. Seed a real parent run, stage transitions across 2 agents, a failure on qa_agent, and an episode awaiting approval
    await emitStageLifecycleEvent({
      runId: 'office_run_1',
      workflowId: 'animated_story_series',
      workflowName: 'Story Series Run',
      stageName: 'story_research',
      workUnitKey: 'main',
      workerId: 'w_1',
      phase: 'completed',
    });
    await emitStageLifecycleEvent({
      runId: 'office_run_1',
      workflowId: 'animated_story_series',
      workflowName: 'Story Series Run',
      stageName: 'episode_images',
      workUnitKey: 'ep1',
      workerId: 'w_1',
      phase: 'started',
    });
    await controlTowerBus.publish({
      eventType: 'tool.failed',
      severity: 'ERROR',
      runId: 'office_run_1',
      agentId: 'qa_agent',
      errorClassification: 'QA_FAILED',
      errorMessage: 'Frame blackdetect failed in Ep1',
    });

    const ser = await StorySeriesModel.create({
      seriesId: 'office_series_app',
      dateKey: '2026-12-17',
      mode: 'mock',
      title: 'Office Gate',
      englishTitle: 'Office Gate',
      language: 'hi',
      theme: {},
      researchSources: [],
      researchTimestamp: new Date(),
      originalityReport: {},
      storyBible: {},
      visualStyleLock: {},
      characterReferences: [],
      episodeIds: [],
      currentVersion: 1,
      approvalMode: 'per_episode',
      productionStatus: 'awaiting_approval',
      approvalStatus: 'awaiting_approval',
      approvalHistory: [],
      callbackIdempotencyKeys: [],
      totalEstimatedCost: 0,
      totalActualCost: 0,
      maxBudgetUsd: 2,
    });
    await StoryEpisodeModel.create({
      episodeId: 'office_series_app_ep1',
      seriesId: ser._id,
      seriesKey: 'office_series_app',
      episodeNumber: 1,
      title: 'Ep 1 Gate',
      synopsis: 'Gate test',
      script: {},
      sceneBreakdown: [],
      visualAssets: [],
      audioAssets: [],
      duration: 90,
      renderVersion: 1,
      approvalStatus: 'awaiting_approval',
      approvalHistory: [],
      callbackIdempotencyKeys: [],
      productionStatus: 'ready_for_review',
      youtubeUploadStatus: 'not_uploaded',
      scheduledPublishDayOffset: 0,
      createdAt: new Date(),
      updatedAt: new Date(),
    });

    // Insert a dynamic future LinkedIn agent without frontend modifications
    await AgentDefinitionModel.create({
      agentId: 'linkedin_publisher_agent',
      name: 'LinkedIn Publisher Agent',
      description: 'Future LinkedIn post scheduling employee',
      role: 'LinkedIn Distribution',
      platform: 'linkedin',
      workflowKey: 'linkedin_content',
      stageNames: ['linkedin_publish'],
      provider: 'linkedin',
      modelName: 'oauth-v2',
      queueName: 'yt-factory-story',
      permissions: ['write:linkedin_post'],
      concurrency: 1,
      timeoutMs: 60000,
      maxRetries: 2,
      costLimitUsd: 0.5,
      enabled: true,
      paused: false,
    });

    const officeRes = await fetch(`${baseUrl}/api/control-tower/office/state`);
    expect(officeRes.status).toBe(200);
    const office = await officeRes.json();

    expect(office.departments.length).toBe(5);
    const imgEmp = office.employees.find((e: { agentId: string }) => e.agentId === 'image_generation_agent');
    const qaEmp = office.employees.find((e: { agentId: string }) => e.agentId === 'qa_agent');
    const tgEmp = office.employees.find((e: { agentId: string }) => e.agentId === 'telegram_approval_agent');
    const liEmp = office.employees.find((e: { agentId: string }) => e.agentId === 'linkedin_publisher_agent');
    const ytEmp = office.employees.find((e: { agentId: string }) => e.agentId === 'youtube_upload_agent');

    expect(imgEmp.officeState).toBe('RUNNING');
    expect(qaEmp.officeState).toBe('FAILED');
    expect(tgEmp.officeState).toBe('WAITING_FOR_APPROVAL');
    expect(liEmp).toBeDefined();
    expect(liEmp.department).toBe('distribution');
    expect(liEmp.officeState).toBe('IDLE');
    expect(ytEmp.officeState).toBe('IDLE');

    // Real workflow trail between trend_research_agent -> image_generation_agent -> qa_agent
    expect(
      office.workflowConnections.some(
        (c: { fromAgentId: string; toAgentId: string }) =>
          c.fromAgentId === 'trend_research_agent' && c.toAgentId === 'image_generation_agent'
      )
    ).toBe(true);

    // Employee inspector returns real telemetry
    const inspRes = await fetch(`${baseUrl}/api/control-tower/agents/qa_agent/inspector`);
    expect(inspRes.status).toBe(200);
    const insp = await inspRes.json();
    expect(insp.failures.length).toBe(1);
    expect(insp.department).toBe('production');

    // Department toggle pauses all agents in distribution & audits it
    const deptPause = await fetch(`${baseUrl}/api/control-tower/departments/distribution/toggle`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ enabled: false }),
    });
    expect(deptPause.status).toBe(200);
    const officeAfterDept = await (await fetch(`${baseUrl}/api/control-tower/office/state`)).json();
    expect(
      officeAfterDept.employees.find((e: { agentId: string }) => e.agentId === 'youtube_upload_agent').officeState
    ).toBe('PAUSED');

    // Stop active task on image_generation_agent
    const stopRes = await fetch(`${baseUrl}/api/control-tower/agents/image_generation_agent/stop-task`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{}',
    });
    expect(stopRes.status).toBe(200);
    const stopJson = await stopRes.json();
    expect(stopJson.stoppedCount).toBe(1);
  });

  it('9. Maps all 12 registered agents across story production stages with human-readable live UI actions', async () => {
    const seeds = buildCanonicalAgentSeeds(env);
    expect(seeds).toHaveLength(12);

    const storyStagePipeline = [
      'story_research',
      'trend_analysis',
      'story_bible',
      'fact_check',
      'character_refs',
      'episode_scene_plan',
      'episode_images',
      'episode_audio',
      'episode_animation',
      'episode_render',
      'episode_qa',
      'series_continuity_qa',
      'telegram_dispatch',
      'youtube_upload',
    ];

    const coveredAgents = new Set(storyStagePipeline.map((s) => resolveAgentIdForStage(s)));
    for (const seed of seeds) {
      expect(coveredAgents.has(seed.agentId)).toBe(true);
    }

    expect(describeStageAction('trend_analysis', 'main', 'started')).toContain('Scoring');
    expect(describeStageAction('fact_check', 'main', 'started')).toContain('Verifying');
    expect(describeStageAction('episode_audio', 'ep1_v1', 'started')).toContain('Hindi narration');
  });
});
