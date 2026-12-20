import { randomUUID } from 'node:crypto';
import os from 'node:os';
import { Queue } from 'bullmq';
import { Router, Request, Response, NextFunction } from 'express';
import { Redis } from 'ioredis';
import mongoose from 'mongoose';
import { z } from 'zod';
import { AppEnv, isTelegramEnabled, isYouTubeOAuthConfigured } from '../config/env.js';
import {
  AgentDefinitionModel,
  AssetModel,
  AuditEventModel,
  AutomationRunModel,
  ExecutionEventModel,
  FactoryControlModel,
  JobModel,
  PlatformConnectionModel,
  ProviderUsageLogModel,
  StoryEpisodeModel,
  StorySeriesModel,
  StoryStageRunModel,
  SystemHeartbeatModel,
  TelegramApprovalModel,
  ToolCallRecordModel,
  VideoVersionModel,
  WorkflowEventModel,
  WorkflowModel,
  WorkflowStageRunModel,
} from '../db/models/index.js';
import {
  createRedisConnection,
  DEFAULT_STAGE_QUEUE_NAME,
  DEFAULT_STORY_QUEUE_NAME,
} from '../queue/bullmq.js';
import { ObjectStorageProvider } from '../storage/interfaces.js';
import { syncSeriesAggregateStatuses } from '../story/seriesState.js';
import { insertStoryStageAndOutbox } from '../story/storyWorkflow.js';
import { HttpTelegramClient } from '../telegram/telegramClient.js';
import { retryTelegramApprovalDelivery } from '../telegram/telegramNotifier.js';
import { ensureFactoryControl, getTelegramWebhookStatus } from '../telegram/telegramSetup.js';
import { triggerVideoRegeneration } from '../telegram/telegramApproval.js';
import { computeNextCronRun, formatInTimeZone } from '../utils/cron.js';
import {
  buildEnrichedAgentProfiles,
  OFFICE_DEPARTMENTS,
  resolveAgentIdForStage,
  resolveDepartmentForAgent,
  syncCanonicalAgents,
} from './agentRegistry.js';
import {
  CONTROL_TOWER_COOKIE_NAME,
  createControlTowerAuthMiddleware,
  evaluateControlTowerRequestAuth,
  safeCompareStrings,
  signSessionCookieValue,
} from './auth.js';
import { classifyControlTowerError } from './errorClassifier.js';
import { controlTowerBus, ControlTowerStreamEvent } from './eventBus.js';
import { syncAndVerifyPlatforms } from './platformRegistry.js';
import { sanitizeForControlTower, sanitizeStringForControlTower } from './redactor.js';
import {
  recordAuditEvent,
  syncExistingRunsToControlTower,
} from './telemetryHooks.js';

export interface ControlTowerRouterDeps {
  env: AppEnv;
  storage: ObjectStorageProvider;
  redis?: Redis;
}

const BuiltInWorkflows = [
  {
    key: 'animated_story_series',
    name: 'AI Animated Story Series (5-Episode)',
    platform: 'youtube',
    description:
      'Daily autonomous trend-to-story studio generating one 5-episode connected Hindi animated series with Story Bible, character references, 2.5D compositing, QA gates, and per-episode Telegram approval.',
    triggerType: 'cron',
    scheduleCronKey: 'SERIES_GENERATION_CRON',
    budgetLimitUsd: 2.0,
    approvalRequired: true,
    nodes: [
      { id: 'story_research', label: 'Trend Research', agentId: 'trend_research_agent', x: 0, y: 0 },
      { id: 'trend_analysis', label: 'Concept Scoring', agentId: 'trend_analysis_agent', x: 1, y: 0 },
      { id: 'story_bible', label: 'Story Bible & Arc', agentId: 'story_writer_agent', x: 2, y: 0 },
      { id: 'fact_check', label: 'Fact & Anti-Copy Gate', agentId: 'fact_checking_agent', x: 3, y: 0 },
      { id: 'character_references', label: 'Character Refs', agentId: 'character_asset_agent', x: 4, y: 0 },
      { id: 'episode_scenes', label: 'Episode Scripts', agentId: 'story_writer_agent', x: 5, y: -1 },
      { id: 'episode_images', label: 'Scene Images', agentId: 'image_generation_agent', x: 6, y: -1 },
      { id: 'episode_audio', label: 'Hindi TTS & SFX', agentId: 'hindi_tts_agent', x: 6, y: 1 },
      { id: 'episode_animation', label: '2.5D Animation', agentId: 'animation_agent', x: 7, y: 0 },
      { id: 'episode_render', label: 'FFmpeg 1080x1920', agentId: 'rendering_agent', x: 8, y: 0 },
      { id: 'episode_qa', label: 'Tech + Vision QA', agentId: 'qa_agent', x: 9, y: 0 },
      { id: 'series_qa', label: 'Continuity QA', agentId: 'qa_agent', x: 10, y: 0 },
      { id: 'telegram_dispatch', label: 'Telegram Approval', agentId: 'telegram_approval_agent', x: 11, y: 0 },
      { id: 'youtube_upload', label: 'Private Scheduled Upload', agentId: 'youtube_upload_agent', x: 12, y: 0 },
    ],
    edges: [
      ['story_research', 'trend_analysis'],
      ['trend_analysis', 'story_bible'],
      ['story_bible', 'fact_check'],
      ['fact_check', 'character_references'],
      ['character_references', 'episode_scenes'],
      ['episode_scenes', 'episode_images'],
      ['episode_scenes', 'episode_audio'],
      ['episode_images', 'episode_animation'],
      ['episode_audio', 'episode_animation'],
      ['episode_animation', 'episode_render'],
      ['episode_render', 'episode_qa'],
      ['episode_qa', 'series_qa'],
      ['series_qa', 'telegram_dispatch'],
      ['telegram_dispatch', 'youtube_upload'],
    ],
  },
  {
    key: 'legacy_shorts_factory',
    name: 'AI YouTube Shorts Factory (Single Short)',
    platform: 'youtube',
    description:
      'Resumable single-Short production workflow with research, fact-checking, hook ranking, Bang Motion/FFmpeg rendering, QA, B2 storage, and Telegram single-admin approval.',
    triggerType: 'cron_and_manual',
    scheduleCronKey: 'DAILY_SCHEDULE_CRON',
    budgetLimitUsd: 2.0,
    approvalRequired: true,
    nodes: [
      { id: 'research', label: 'Topic Research', agentId: 'trend_research_agent', x: 0, y: 0 },
      { id: 'fact_check', label: 'Fact Verification', agentId: 'fact_checking_agent', x: 1, y: 0 },
      { id: 'script', label: 'Script & Hooks', agentId: 'story_writer_agent', x: 2, y: 0 },
      { id: 'storyboard', label: 'Storyboard', agentId: 'story_writer_agent', x: 3, y: 0 },
      { id: 'voice_scene', label: 'Kokoro Narration', agentId: 'hindi_tts_agent', x: 4, y: -1 },
      { id: 'visual_scene', label: 'Scene Visuals', agentId: 'image_generation_agent', x: 4, y: 1 },
      { id: 'scene_compile', label: 'Bang Motion', agentId: 'animation_agent', x: 5, y: 0 },
      { id: 'render', label: 'FFmpeg Render', agentId: 'rendering_agent', x: 6, y: 0 },
      { id: 'qa', label: 'Tech + Creative QA', agentId: 'qa_agent', x: 7, y: 0 },
      { id: 'upload', label: 'B2 Upload & Telegram', agentId: 'telegram_approval_agent', x: 8, y: 0 },
    ],
    edges: [
      ['research', 'fact_check'],
      ['fact_check', 'script'],
      ['script', 'storyboard'],
      ['storyboard', 'voice_scene'],
      ['storyboard', 'visual_scene'],
      ['voice_scene', 'scene_compile'],
      ['visual_scene', 'scene_compile'],
      ['scene_compile', 'render'],
      ['render', 'qa'],
      ['qa', 'upload'],
    ],
  },
];

function resolveRangeCutoff(range: unknown, fromParam?: unknown, toParam?: unknown): {
  from: Date;
  to: Date;
  label: string;
} {
  const now = new Date();
  if (range === 'custom' && typeof fromParam === 'string') {
    const parsedFrom = new Date(fromParam);
    const parsedTo = typeof toParam === 'string' ? new Date(toParam) : now;
    if (!Number.isNaN(parsedFrom.getTime())) {
      return {
        from: parsedFrom,
        to: Number.isNaN(parsedTo.getTime()) ? now : parsedTo,
        label: 'custom',
      };
    }
  }
  const hoursMap: Record<string, number> = {
    '1h': 1,
    '24h': 24,
    '7d': 24 * 7,
    '30d': 24 * 30,
  };
  const key = typeof range === 'string' && hoursMap[range] ? range : '24h';
  return {
    from: new Date(now.getTime() - hoursMap[key]! * 3600 * 1000),
    to: now,
    label: key,
  };
}

function getActor(req: Request): string {
  return (req as Request & { controlTowerActor?: string }).controlTowerActor ?? 'operator';
}

function wrap(fn: (req: Request, res: Response) => Promise<void>) {
  return (req: Request, res: Response, next: NextFunction) => {
    void fn(req, res).catch(next);
  };
}

async function queryQueueCountsSafely(
  redisUrl: string
): Promise<{ connected: boolean; storyQueue: Record<string, number>; stageQueue: Record<string, number> }> {
  let conn: Redis | null = null;
  try {
    conn = createRedisConnection(redisUrl);
    await Promise.race([
      conn.ping(),
      new Promise((_, reject) => setTimeout(() => reject(new Error('Redis timeout')), 1500)),
    ]);
    const storyQ = new Queue(DEFAULT_STORY_QUEUE_NAME, { connection: conn });
    const stageQ = new Queue(DEFAULT_STAGE_QUEUE_NAME, { connection: conn });
    const [storyCounts, stageCounts] = await Promise.all([
      storyQ.getJobCounts('waiting', 'active', 'delayed', 'failed', 'completed'),
      stageQ.getJobCounts('waiting', 'active', 'delayed', 'failed', 'completed'),
    ]);
    await Promise.all([storyQ.close(), stageQ.close()]);
    return { connected: true, storyQueue: storyCounts, stageQueue: stageCounts };
  } catch {
    return { connected: false, storyQueue: {}, stageQueue: {} };
  } finally {
    if (conn) {
      await conn.quit().catch(() => undefined);
    }
  }
}

export function createControlTowerRouter(deps: ControlTowerRouterDeps): Router {
  const { env, storage } = deps;
  const router = Router();
  router.use(createControlTowerAuthMiddleware(env));

  // --- Authentication Routes ---
  router.get('/auth/session', (req, res) => {
    res.json(evaluateControlTowerRequestAuth(req, env));
  });

  router.post('/auth/login', (req, res) => {
    const tokenInput = typeof req.body?.token === 'string' ? req.body.token.trim() : '';
    const configured = env.CONTROL_TOWER_ADMIN_TOKEN?.trim();
    if (!configured) {
      res.json({ authenticated: true, authRequired: false, actor: 'local-operator' });
      return;
    }
    if (!tokenInput || !safeCompareStrings(tokenInput, configured)) {
      res.status(401).json({ error: 'Invalid administrator token.', authenticated: false });
      return;
    }
    const cookieVal = signSessionCookieValue(env);
    res.cookie(CONTROL_TOWER_COOKIE_NAME, cookieVal, {
      httpOnly: true,
      sameSite: 'strict',
      secure: process.env.NODE_ENV === 'production',
      path: '/',
      maxAge: 7 * 24 * 60 * 60 * 1000,
    });
    res.json({ authenticated: true, authRequired: true, actor: 'control-tower-admin' });
  });

  router.post('/auth/logout', (_req, res) => {
    res.clearCookie(CONTROL_TOWER_COOKIE_NAME, { path: '/' });
    res.json({ authenticated: false });
  });

  // --- System Health & Infrastructure ---
  router.get(
    '/health',
    wrap(async (_req, res) => {
      const ctrl = await ensureFactoryControl(env);
      const mongoConnected = mongoose.connection.readyState === 1;
      const [queueInfo, heartbeats, platforms] = await Promise.all([
        queryQueueCountsSafely(env.REDIS_URL),
        SystemHeartbeatModel.find({}).sort({ lastHeartbeatAt: -1 }).limit(20).lean(),
        PlatformConnectionModel.find({}).select('platformId status lastHealthCheckAt').lean(),
      ]);

      const nowMs = Date.now();
      const workers = heartbeats.map((w) => {
        const ageSec = Math.max(0, Math.round((nowMs - new Date(w.lastHeartbeatAt).getTime()) / 1000));
        const liveStatus = ageSec <= 45 ? 'online' : ageSec <= 180 ? 'stale' : 'offline';
        return {
          workerId: w.workerId,
          role: w.role,
          queueName: w.queueName,
          hostname: w.hostname,
          pid: w.pid,
          cpuLoad: w.cpuLoad ?? null,
          memoryMb: w.memoryMb ?? null,
          activeRunIds: w.activeRunIds,
          ageSec,
          status: liveStatus,
          lastHeartbeatAt: w.lastHeartbeatAt,
        };
      });

      const onlineWorkers = workers.filter((w) => w.status === 'online').length;
      const telegramConfigured = isTelegramEnabled(env);
      let telegramConnected = false;
      if (telegramConfigured) {
        try {
          const st = await getTelegramWebhookStatus(env);
          telegramConnected = Boolean(st.botId);
        } catch {
          telegramConnected = false;
        }
      }

      res.json({
        status: ctrl?.emergencyStop ? 'EMERGENCY_STOPPED' : mongoConnected && queueInfo.connected ? 'OPERATIONAL' : 'DEGRADED',
        emergencyStop: Boolean(ctrl?.emergencyStop),
        emergencyStopReason: ctrl?.emergencyStopReason ?? null,
        emergencyStoppedAt: ctrl?.emergencyStoppedAt ?? null,
        automationPaused: Boolean(ctrl?.paused),
        mongodb: { connected: mongoConnected, readyState: mongoose.connection.readyState },
        redis: { connected: queueInfo.connected },
        queues: {
          story: queueInfo.storyQueue,
          shorts: queueInfo.stageQueue,
        },
        storage: {
          provider: storage.providerName,
          bucket: storage.bucket,
          publicAccessBlocked: true,
        },
        telegram: {
          configured: telegramConfigured,
          connected: telegramConnected,
        },
        youtube: platforms.find((p) => p.platformId === 'youtube') ?? {
          platformId: 'youtube',
          status: isYouTubeOAuthConfigured(env) ? 'not_checked' : 'not_configured',
        },
        workers: {
          onlineCount: onlineWorkers,
          totalKnown: workers.length,
          list: workers,
        },
        process: {
          hostname: os.hostname(),
          uptimeSec: Math.round(process.uptime()),
          memoryRssMb: Math.round(process.memoryUsage().rss / (1024 * 1024)),
          cpuLoad1m: Number((os.loadavg()[0] ?? 0).toFixed(2)),
        },
        syncedAt: new Date().toISOString(),
      });
    })
  );

  // --- Operational Overview ---
  router.get(
    '/overview',
    wrap(async (req, res) => {
      await syncExistingRunsToControlTower();
      const { from, to, label } = resolveRangeCutoff(req.query.range, req.query.from, req.query.to);
      const dayStart = new Date();
      dayStart.setHours(0, 0, 0, 0);
      const monthStart = new Date();
      monthStart.setDate(1);
      monthStart.setHours(0, 0, 0, 0);

      const [
        ctrl,
        agents,
        runsInRange,
        activeRuns,
        recentErrors,
        usageInRange,
        todayUsage,
        monthUsage,
        assetsAgg,
        episodesAgg,
        pendingEpisodes,
        pendingSeries,
        pendingLegacy,
        heartbeats,
        queueInfo,
      ] = await Promise.all([
        ensureFactoryControl(env),
        buildEnrichedAgentProfiles(env, 30),
        AutomationRunModel.find({ startedAt: { $gte: from, $lte: to } })
          .sort({ startedAt: -1 })
          .limit(100)
          .lean(),
        AutomationRunModel.find({
          status: { $in: ['QUEUED', 'RUNNING', 'WAITING', 'WAITING_FOR_APPROVAL', 'RETRYING'] },
        })
          .sort({ startedAt: -1 })
          .limit(20)
          .lean(),
        ExecutionEventModel.find({
          timestamp: { $gte: from, $lte: to },
          severity: { $in: ['ERROR', 'FATAL'] },
        })
          .sort({ timestamp: -1 })
          .limit(20)
          .lean(),
        ProviderUsageLogModel.aggregate([
          { $match: { recordedAt: { $gte: from, $lte: to }, isMock: false } },
          {
            $group: {
              _id: '$provider',
              requests: { $sum: 1 },
              inputUnits: { $sum: '$inputUnits' },
              outputUnits: { $sum: '$outputUnits' },
              costUsd: { $sum: '$estimatedCostUsd' },
            },
          },
        ]),
        ProviderUsageLogModel.aggregate([
          { $match: { recordedAt: { $gte: dayStart }, isMock: false } },
          { $group: { _id: null, total: { $sum: '$estimatedCostUsd' } } },
        ]),
        ProviderUsageLogModel.aggregate([
          { $match: { recordedAt: { $gte: monthStart }, isMock: false } },
          { $group: { _id: null, total: { $sum: '$estimatedCostUsd' } } },
        ]),
        AssetModel.aggregate([
          { $group: { _id: null, bytes: { $sum: '$sizeBytes' }, count: { $sum: 1 } } },
        ]),
        StoryEpisodeModel.aggregate([
          {
            $group: {
              _id: null,
              masterBytes: { $sum: { $ifNull: ['$finalVideo.masterSizeBytes', 0] } },
              previewBytes: { $sum: { $ifNull: ['$finalVideo.previewSizeBytes', 0] } },
              count: { $sum: 1 },
            },
          },
        ]),
        StoryEpisodeModel.countDocuments({ approvalStatus: 'awaiting_approval' }),
        StorySeriesModel.countDocuments({
          approvalMode: 'whole_series',
          approvalStatus: 'awaiting_approval',
        }),
        TelegramApprovalModel.countDocuments({ status: 'awaiting_approval' }),
        SystemHeartbeatModel.find({}).lean(),
        queryQueueCountsSafely(env.REDIS_URL),
      ]);

      const completedRuns = runsInRange.filter((r) => r.status === 'COMPLETED').length;
      const failedRuns = runsInRange.filter((r) => ['FAILED', 'DEAD_LETTER'].includes(r.status)).length;
      const terminalCount = completedRuns + failedRuns;
      const successRate =
        terminalCount > 0 ? Number(((completedRuns / terminalCount) * 100).toFixed(1)) : null;

      const queuedJobs =
        (queueInfo.storyQueue.waiting ?? 0) +
        (queueInfo.storyQueue.delayed ?? 0) +
        (queueInfo.stageQueue.waiting ?? 0) +
        (queueInfo.stageQueue.delayed ?? 0);
      const runningJobs =
        (queueInfo.storyQueue.active ?? 0) + (queueInfo.stageQueue.active ?? 0);

      const onlineWorkers = heartbeats.filter(
        (w) => Date.now() - new Date(w.lastHeartbeatAt).getTime() <= 45_000
      ).length;

      const storedBytes =
        (assetsAgg[0]?.bytes ?? 0) +
        (episodesAgg[0]?.masterBytes ?? 0) +
        (episodesAgg[0]?.previewBytes ?? 0);

      const activeAgentsCount = agents.filter((a) => a.metrics.runningExecutions > 0).length;

      // 3D Spatial Topology payload derived 100% from real DB agents & active runs
      const topology3d = {
        nodes: agents.map((a, idx) => ({
          id: a.agentId,
          label: a.name,
          role: a.role,
          platform: a.platform,
          provider: a.provider,
          enabled: a.enabled,
          paused: a.paused,
          runningCount: a.metrics.runningExecutions,
          totalCount: a.metrics.totalExecutions,
          failedCount: a.metrics.failedExecutions,
          costUsd: a.metrics.actualCostUsd,
          reliabilityScore: a.reliability.score,
          layer: idx,
          parentId: a.parentAgentId ?? null,
        })),
        edges: agents
          .filter((a) => Boolean(a.parentAgentId))
          .map((a) => ({ from: a.parentAgentId!, to: a.agentId })),
        activeRuns: activeRuns.map((r) => ({
          runId: r.runId,
          status: r.status,
          currentStage: r.currentStage,
          assignedAgentId: r.assignedAgentId,
          progressPct:
            r.totalStages > 0 ? Math.min(100, Math.round((r.completedStages / r.totalStages) * 100)) : 0,
        })),
      };

      res.json({
        range: { label, from: from.toISOString(), to: to.toISOString() },
        emergencyStop: Boolean(ctrl?.emergencyStop),
        paused: Boolean(ctrl?.paused),
        kpis: {
          activeAgents: activeAgentsCount,
          configuredAgents: agents.length,
          runningWorkflows: activeRuns.length,
          runningJobs,
          queuedJobs,
          completedExecutions: completedRuns,
          failedExecutions: failedRuns,
          successRate,
          pendingApprovals: pendingEpisodes + pendingSeries + pendingLegacy,
          todaySpendUsd: Number((todayUsage[0]?.total ?? 0).toFixed(4)),
          monthlySpendUsd: Number((monthUsage[0]?.total ?? 0).toFixed(4)),
          storageBytes: storedBytes,
          workersOnline: onlineWorkers,
          workersTotal: heartbeats.length,
        },
        agentActivity: agents.map((a) => ({
          agentId: a.agentId,
          name: a.name,
          provider: a.provider,
          modelName: a.modelName,
          enabled: a.enabled,
          paused: a.paused,
          runningExecutions: a.metrics.runningExecutions,
          totalExecutions: a.metrics.totalExecutions,
          avgLatencyMs: a.metrics.avgLatencyMs,
          actualCostUsd: a.metrics.actualCostUsd,
          lastExecutedAt: a.metrics.lastExecutedAt,
          lastError: a.metrics.lastError,
        })),
        workflowActivity: runsInRange.slice(0, 25),
        recentErrors: recentErrors.map((e) => sanitizeForControlTower(e)),
        providerUsage: usageInRange,
        infrastructure: {
          mongodbConnected: mongoose.connection.readyState === 1,
          redisConnected: queueInfo.connected,
          storyQueue: queueInfo.storyQueue,
          stageQueue: queueInfo.stageQueue,
          storageProvider: storage.providerName,
          bucket: storage.bucket,
          workers: heartbeats.map((w) => ({
            workerId: w.workerId,
            role: w.role,
            cpuLoad: w.cpuLoad ?? null,
            memoryMb: w.memoryMb ?? null,
            ageSec: Math.round((Date.now() - new Date(w.lastHeartbeatAt).getTime()) / 1000),
          })),
        },
        topology3d,
      });
    })
  );

  // --- Agent Fleet & Controls ---
  router.get(
    '/agents',
    wrap(async (req, res) => {
      const days = Math.min(90, Math.max(1, Number(req.query.days ?? 30) || 30));
      const agents = await buildEnrichedAgentProfiles(env, days);
      res.json({ agents });
    })
  );

  router.post('/agents/:agentId/:action', (req, res, next) => {
    const act = String(req.params.action);
    if (act === 'stop-task' || act === 'retry-failed') {
      next();
      return;
    }
    void (async () => {
      await syncCanonicalAgents(env);
      const agentId = String(req.params.agentId);
      const action = act;
      const agent = await AgentDefinitionModel.findOne({ agentId });
      if (!agent) {
        res.status(404).json({ error: `Agent not found: ${agentId}` });
        return;
      }

      const prevState = {
        enabled: agent.enabled,
        paused: agent.paused,
        concurrency: agent.concurrency,
        timeoutMs: agent.timeoutMs,
        maxRetries: agent.maxRetries,
        costLimitUsd: agent.costLimitUsd,
        configVersion: agent.configVersion,
      };

      const actor = getActor(req);
      if (action === 'pause') agent.paused = true;
      else if (action === 'resume') agent.paused = false;
      else if (action === 'disable') agent.enabled = false;
      else if (action === 'enable') agent.enabled = true;
      else if (action === 'config') {
        const schema = z.object({
          concurrency: z.coerce.number().int().min(1).max(20).optional(),
          timeoutMs: z.coerce.number().int().min(5000).max(600000).optional(),
          maxRetries: z.coerce.number().int().min(0).max(10).optional(),
          costLimitUsd: z.coerce.number().min(0).max(100).optional(),
        });
        const parsed = schema.parse(req.body ?? {});
        if (parsed.concurrency !== undefined) agent.concurrency = parsed.concurrency;
        if (parsed.timeoutMs !== undefined) agent.timeoutMs = parsed.timeoutMs;
        if (parsed.maxRetries !== undefined) agent.maxRetries = parsed.maxRetries;
        if (parsed.costLimitUsd !== undefined) agent.costLimitUsd = parsed.costLimitUsd;
        agent.configVersion += 1;
      } else {
        res.status(400).json({ error: `Unsupported agent action: ${action}` });
        return;
      }

      agent.updatedBy = actor;
      await agent.save();

      const newState = {
        enabled: agent.enabled,
        paused: agent.paused,
        concurrency: agent.concurrency,
        timeoutMs: agent.timeoutMs,
        maxRetries: agent.maxRetries,
        costLimitUsd: agent.costLimitUsd,
        configVersion: agent.configVersion,
      };

      await recordAuditEvent({
        actor,
        action: `agent.${action}`,
        targetType: 'agent',
        targetId: agentId,
        previousState: prevState,
        newState,
        reason: typeof req.body?.reason === 'string' ? req.body.reason : undefined,
        ip: req.ip,
      });

      res.json({ agent: agent.toObject() });
    })().catch(next);
  });

  // --- Live Runs & Run Inspector ---
  router.get(
    '/runs',
    wrap(async (req, res) => {
      await syncExistingRunsToControlTower();
      const page = Math.max(1, Number(req.query.page ?? 1) || 1);
      const limit = Math.min(100, Math.max(1, Number(req.query.limit ?? 25) || 25));
      const filter: Record<string, unknown> = {};
      if (typeof req.query.status === 'string' && req.query.status) filter.status = req.query.status;
      if (typeof req.query.platform === 'string' && req.query.platform) filter.platform = req.query.platform;
      if (typeof req.query.workflowId === 'string' && req.query.workflowId) filter.workflowId = req.query.workflowId;
      if (typeof req.query.q === 'string' && req.query.q.trim()) {
        const q = req.query.q.trim();
        filter.$or = [
          { runId: { $regex: q, $options: 'i' } },
          { currentAction: { $regex: q, $options: 'i' } },
          { workflowName: { $regex: q, $options: 'i' } },
        ];
      }

      const [runs, total] = await Promise.all([
        AutomationRunModel.find(filter)
          .sort({ startedAt: -1 })
          .skip((page - 1) * limit)
          .limit(limit)
          .lean(),
        AutomationRunModel.countDocuments(filter),
      ]);

      // Attach real checkpoint stage summaries for each run
      const runIds = runs.map((r) => r.runId);
      const [storyStages, legacyStages] = await Promise.all([
        StoryStageRunModel.find({ seriesId: { $in: runIds } })
          .select('seriesId stageName workUnitKey status attempt episodeNumber errorMessage')
          .lean(),
        JobModel.find({ runId: { $in: runIds } })
          .select('_id runId')
          .lean()
          .then(async (jobs) => {
            if (jobs.length === 0) return [];
            const idToRunId = new Map(jobs.map((j) => [j._id.toString(), j.runId]));
            const stages = await WorkflowStageRunModel.find({
              jobId: { $in: jobs.map((j) => j._id) },
            })
              .select('jobId stageName workUnitKey status attempt errorMessage')
              .lean();
            return stages.map((s) => ({
              ...s,
              runId: idToRunId.get(s.jobId.toString()) ?? '',
            }));
          }),
      ]);

      const enriched = runs.map((r) => {
        const stages =
          r.workflowId === 'animated_story_series'
            ? storyStages.filter((s) => s.seriesId === r.runId)
            : legacyStages.filter((s) => s.runId === r.runId);
        const completedCount = stages.filter((s) => s.status === 'completed').length;
        const activeCount = stages.filter((s) => s.status === 'running').length;
        const failedCount = stages.filter((s) => ['failed', 'dead_letter'].includes(s.status)).length;
        const totalStages = Math.max(stages.length, r.totalStages || 1);
        const progressPct =
          stages.length > 0
            ? Math.min(100, Math.round((completedCount / totalStages) * 100))
            : r.status === 'COMPLETED'
              ? 100
              : 0;

        return {
          ...r,
          progressPct,
          stageCounts: {
            total: stages.length,
            completed: completedCount,
            active: activeCount,
            failed: failedCount,
          },
          activeAgents: [...new Set(stages.filter((s) => s.status === 'running').map((s) => resolveAgentIdForStage(s.stageName)))],
        };
      });

      res.json({ runs: enriched, pagination: { page, limit, total } });
    })
  );

  router.get(
    '/runs/:runId/trace',
    wrap(async (req, res) => {
      const runId = String(req.params.runId);
      const run = await AutomationRunModel.findOne({ runId }).lean();
      if (!run) {
        res.status(404).json({ error: `Run not found: ${runId}` });
        return;
      }

      const [events, toolCalls, series, job] = await Promise.all([
        ExecutionEventModel.find({ runId }).sort({ sequence: 1, timestamp: 1 }).limit(500).lean(),
        ToolCallRecordModel.find({ runId }).sort({ createdAt: 1 }).limit(300).lean(),
        StorySeriesModel.findOne({ seriesId: runId }).lean(),
        JobModel.findOne({ runId }).lean(),
      ]);

      let stageCheckpoints: Array<Record<string, unknown>> = [];
      let legacyEvents: Array<Record<string, unknown>> = [];
      let childEpisodes: Array<Record<string, unknown>> = [];

      if (series) {
        const [stStages, eps] = await Promise.all([
          StoryStageRunModel.find({ seriesId: runId }).sort({ createdAt: 1 }).lean(),
          StoryEpisodeModel.find({ seriesId: series._id })
            .sort({ episodeNumber: 1 })
            .select(
              'episodeId episodeNumber title renderVersion approvalStatus productionStatus youtubeUploadStatus duration lastError finalVideo.previewKey'
            )
            .lean(),
        ]);
        stageCheckpoints = stStages.map((s) => ({
          id: s._id.toString(),
          stageName: s.stageName,
          agentId: resolveAgentIdForStage(s.stageName),
          workUnitKey: s.workUnitKey,
          episodeNumber: s.episodeNumber,
          status: s.status,
          attempt: s.attempt,
          maxAttempts: s.maxAttempts,
          workerId: s.workerId,
          startedAt: s.startedAt,
          completedAt: s.completedAt,
          lastError: s.errorMessage ? sanitizeStringForControlTower(s.errorMessage) : undefined,
          artifactRefs: sanitizeForControlTower(s.artifactRefs ?? {}),
        }));
        childEpisodes = eps as unknown as Array<Record<string, unknown>>;
      } else if (job) {
        const [wfStages, wfEvts] = await Promise.all([
          WorkflowStageRunModel.find({ jobId: job._id }).sort({ createdAt: 1 }).lean(),
          WorkflowEventModel.find({ jobId: job._id }).sort({ createdAt: 1 }).limit(200).lean(),
        ]);
        stageCheckpoints = wfStages.map((s) => ({
          id: s._id.toString(),
          stageName: s.stageName,
          agentId: resolveAgentIdForStage(s.stageName),
          workUnitKey: s.workUnitKey,
          status: s.status,
          attempt: s.attempt,
          maxAttempts: s.maxAttempts,
          workerId: s.workerId,
          startedAt: s.startedAt,
          completedAt: s.completedAt,
          lastError: s.errorMessage ? sanitizeStringForControlTower(s.errorMessage) : undefined,
        }));
        legacyEvents = wfEvts.map((ev) => sanitizeForControlTower(ev) as unknown as Record<string, unknown>);
      }

      res.json({
        run: sanitizeForControlTower(run),
        stageCheckpoints,
        childEpisodes: sanitizeForControlTower(childEpisodes),
        events: events.map((e) => sanitizeForControlTower(e)),
        toolCalls: toolCalls.map((t) => sanitizeForControlTower(t)),
        legacyEvents,
      });
    })
  );

  router.get(
    '/runs/:runId/export',
    wrap(async (req, res) => {
      const runId = String(req.params.runId);
      const run = await AutomationRunModel.findOne({ runId }).lean();
      if (!run) {
        res.status(404).json({ error: `Run not found: ${runId}` });
        return;
      }
      const [events, toolCalls] = await Promise.all([
        ExecutionEventModel.find({ runId }).sort({ sequence: 1 }).lean(),
        ToolCallRecordModel.find({ runId }).sort({ createdAt: 1 }).lean(),
      ]);
      const payload = sanitizeForControlTower({
        exportedAt: new Date().toISOString(),
        run,
        events,
        toolCalls,
      });
      res.setHeader('Content-Type', 'application/json');
      res.setHeader('Content-Disposition', `attachment; filename="trace-${runId}.json"`);
      res.send(JSON.stringify(payload, null, 2));
    })
  );

  router.post(
    '/runs/:runId/:action',
    wrap(async (req, res) => {
      const runId = String(req.params.runId);
      const action = String(req.params.action);
      const actor = getActor(req);
      const run = await AutomationRunModel.findOne({ runId });
      if (!run) {
        res.status(404).json({ error: `Run not found: ${runId}` });
        return;
      }

      const prevStatus = run.status;
      if (action === 'pause') {
        run.status = 'PAUSED';
        if (run.workflowId === 'animated_story_series') {
          await StorySeriesModel.updateOne({ seriesId: runId }, { $set: { productionStatus: 'paused' } });
        }
      } else if (action === 'resume') {
        run.status = 'RUNNING';
        if (run.workflowId === 'animated_story_series') {
          await StorySeriesModel.updateOne(
            { seriesId: runId, productionStatus: 'paused' },
            { $set: { productionStatus: 'producing_episodes' } }
          );
        }
      } else if (action === 'cancel') {
        run.status = 'CANCELLED';
        run.completedAt = new Date();
        if (run.workflowId === 'legacy_shorts_factory') {
          await JobModel.updateOne({ runId }, { $set: { status: 'cancelled' } });
        } else {
          await StorySeriesModel.updateOne({ seriesId: runId }, { $set: { productionStatus: 'failed', lastError: `Cancelled by ${actor}` } });
        }
      } else if (action === 'retry') {
        // Retry failed/dead_letter stages cleanly from last checkpoint without deleting completed stages
        run.status = 'RETRYING';
        const series = await StorySeriesModel.findOne({ seriesId: runId });
        if (series) {
          const failedStages = await StoryStageRunModel.find({
            seriesId: runId,
            status: { $in: ['failed', 'dead_letter'] },
          }).lean();
          for (const st of failedStages) {
            await insertStoryStageAndOutbox({
              seriesObjectId: series._id,
              seriesId: runId,
              stageName: st.stageName,
              workUnitKey: st.workUnitKey,
              episodeNumber: st.episodeNumber,
              renderVersion: st.renderVersion,
              stageVersion: (st.stageVersion ?? 0) + 1,
            });
          }
        }
      } else {
        res.status(400).json({ error: `Unsupported run action: ${action}` });
        return;
      }

      await run.save();
      await recordAuditEvent({
        actor,
        action: `run.${action}`,
        targetType: 'run',
        targetId: runId,
        previousState: { status: prevStatus },
        newState: { status: run.status },
        reason: typeof req.body?.reason === 'string' ? req.body.reason : undefined,
        ip: req.ip,
      });

      await controlTowerBus.publish({
        eventType: `run.${action}`,
        severity: action === 'cancel' ? 'WARN' : 'INFO',
        runId,
        workflowId: run.workflowId,
        status: run.status,
        outputSummary: `Run ${runId} transitioned ${prevStatus} -> ${run.status} by ${actor}`,
      });

      res.json({ run: sanitizeForControlTower(run.toObject()) });
    })
  );

  // --- Events & Live SSE Stream ---
  router.get(
    '/events',
    wrap(async (req, res) => {
      const limit = Math.min(250, Math.max(1, Number(req.query.limit ?? 100) || 100));
      const filter: Record<string, unknown> = {};
      if (typeof req.query.runId === 'string' && req.query.runId) filter.runId = req.query.runId;
      if (typeof req.query.agentId === 'string' && req.query.agentId) filter.agentId = req.query.agentId;
      if (typeof req.query.severity === 'string' && req.query.severity) filter.severity = req.query.severity;
      if (typeof req.query.q === 'string' && req.query.q.trim()) {
        const q = req.query.q.trim();
        filter.$or = [
          { eventType: { $regex: q, $options: 'i' } },
          { outputSummary: { $regex: q, $options: 'i' } },
          { errorMessage: { $regex: q, $options: 'i' } },
        ];
      }
      const events = await ExecutionEventModel.find(filter)
        .sort({ timestamp: -1, sequence: -1 })
        .limit(limit)
        .lean();
      res.json({ events: events.map((e) => sanitizeForControlTower(e)) });
    })
  );

  router.get('/events/stream', (req, res) => {
    const runIdFilter = typeof req.query.runId === 'string' && req.query.runId ? req.query.runId : undefined;
    const agentIdFilter = typeof req.query.agentId === 'string' && req.query.agentId ? req.query.agentId : undefined;
    const severityFilter = typeof req.query.severity === 'string' && req.query.severity ? req.query.severity : undefined;

    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache, no-transform');
    res.setHeader('Connection', 'keep-alive');
    res.flushHeaders?.();

    const writeSse = (eventName: string, data: unknown, id?: number | string) => {
      if (res.writableEnded) return;
      if (id !== undefined) res.write(`id: ${id}\n`);
      res.write(`event: ${eventName}\ndata: ${JSON.stringify(data)}\n\n`);
    };

    const matches = (evt: ControlTowerStreamEvent): boolean => {
      if (runIdFilter && evt.runId !== runIdFilter) return false;
      if (agentIdFilter && evt.agentId !== agentIdFilter) return false;
      if (severityFilter && evt.severity !== severityFilter) return false;
      return true;
    };

    const rawLastId = req.headers['last-event-id'] ?? req.query.lastEventId;
    const lastSeq = typeof rawLastId === 'string' ? Number(rawLastId) : NaN;

    void (async () => {
      if (Number.isFinite(lastSeq) && lastSeq > 0) {
        const missed = await controlTowerBus.getReplaySince(lastSeq, {
          runId: runIdFilter,
          agentId: agentIdFilter,
          severity: severityFilter,
        });
        for (const evt of missed) {
          writeSse('telemetry', evt, evt.sequence);
        }
      } else {
        for (const evt of controlTowerBus.getBufferSnapshot(25).filter(matches)) {
          writeSse('telemetry', evt, evt.sequence);
        }
      }
      writeSse('connected', { ts: new Date().toISOString(), replaySupported: true });
    })();

    const onEvent = (evt: ControlTowerStreamEvent) => {
      if (!matches(evt)) return;
      writeSse('telemetry', evt, evt.sequence);
    };

    controlTowerBus.on('event', onEvent);
    const heartbeatTimer = setInterval(() => {
      writeSse('heartbeat', { ts: new Date().toISOString() });
    }, 15_000);

    req.on('close', () => {
      clearInterval(heartbeatTimer);
      controlTowerBus.off('event', onEvent);
      if (!res.writableEnded) res.end();
    });
  });

  // --- Workflows & Validated DAG Definitions ---
  router.get(
    '/workflows',
    wrap(async (_req, res) => {
      const dbWorkflows = await WorkflowModel.find({}).lean();
      const ctrl = await ensureFactoryControl(env);
      const workflows = BuiltInWorkflows.map((wf) => {
        const override = dbWorkflows.find((d) => d.key === wf.key);
        return {
          ...wf,
          active: override ? override.active : true,
          schedule:
            wf.scheduleCronKey === 'SERIES_GENERATION_CRON'
              ? env.SERIES_GENERATION_CRON
              : ctrl?.dailyScheduleCron ?? env.DAILY_SCHEDULE_CRON,
          timezone: env.SERIES_TIMEZONE || env.DAILY_TIMEZONE,
          customStages: override?.stages ?? [],
        };
      });
      res.json({ workflows, customWorkflows: dbWorkflows });
    })
  );

  router.post(
    '/workflows/:key/toggle',
    wrap(async (req, res) => {
      const key = String(req.params.key);
      const active = Boolean(req.body?.active);
      const wfMeta = BuiltInWorkflows.find((w) => w.key === key);
      const updated = await WorkflowModel.findOneAndUpdate(
        { key },
        {
          $set: { active },
          $setOnInsert: {
            key,
            name: wfMeta?.name ?? key,
            description: wfMeta?.description ?? 'Workflow definition',
            stages: wfMeta?.nodes.map((n) => n.id) ?? [],
          },
        },
        { upsert: true, returnDocument: 'after' }
      );
      await recordAuditEvent({
        actor: getActor(req),
        action: active ? 'workflow.enabled' : 'workflow.disabled',
        targetType: 'workflow',
        targetId: key,
        newState: { active },
        ip: req.ip,
      });
      res.json({ workflow: updated });
    })
  );

  router.post(
    '/workflows',
    wrap(async (req, res) => {
      const schema = z.object({
        key: z.string().regex(/^[a-z0-9_-]{3,48}$/),
        name: z.string().min(3).max(120),
        description: z.string().min(5).max(500),
        stages: z.array(z.string().min(2)).min(1).max(30),
        active: z.boolean().default(true),
      });
      const parsed = schema.parse(req.body ?? {});
      const uniqueStages = new Set(parsed.stages);
      if (uniqueStages.size !== parsed.stages.length) {
        res.status(400).json({ error: 'Duplicate stage IDs in workflow definition are not allowed.' });
        return;
      }
      const created = await WorkflowModel.findOneAndUpdate(
        { key: parsed.key },
        { $set: parsed },
        { upsert: true, returnDocument: 'after' }
      );
      await recordAuditEvent({
        actor: getActor(req),
        action: 'workflow.saved',
        targetType: 'workflow',
        targetId: parsed.key,
        newState: parsed,
        ip: req.ip,
      });
      res.json({ workflow: created });
    })
  );

  // --- Centralized Multi-Platform Approval Center ---
  router.get(
    '/approvals',
    wrap(async (req, res) => {
      const statusFilter = typeof req.query.status === 'string' && req.query.status ? req.query.status : undefined;

      const [episodes, seriesList, legacyApprovals] = await Promise.all([
        StoryEpisodeModel.find((statusFilter ? { approvalStatus: statusFilter } : {}) as Record<string, unknown>)
          .sort({ updatedAt: -1 })
          .limit(50)
          .lean(),
        StorySeriesModel.find({
          approvalMode: 'whole_series',
          ...(statusFilter ? { approvalStatus: statusFilter } : {}),
        } as Record<string, unknown>)
          .sort({ updatedAt: -1 })
          .limit(20)
          .lean(),
        TelegramApprovalModel.find((statusFilter ? { status: statusFilter } : {}) as Record<string, unknown>)
          .sort({ createdAt: -1 })
          .limit(50)
          .lean(),
      ]);

      const seriesMap = new Map(
        (await StorySeriesModel.find({ _id: { $in: episodes.map((e) => e.seriesId) } }).lean()).map((s) => [
          s._id.toString(),
          s,
        ])
      );

      const items = [
        ...(await Promise.all(
          episodes.map(async (ep) => {
            const parent = seriesMap.get(ep.seriesId.toString());
            const previewKey = ep.finalVideo?.previewKey;
            const previewUrl = previewKey
              ? await storage.getPresignedDownloadUrl(previewKey, 300).catch(() => null)
              : null;
            return {
              id: ep.episodeId,
              targetType: 'episode' as const,
              platform: 'youtube',
              workflow: 'AI Animated Story Series',
              seriesId: ep.seriesKey,
              episodeNumber: ep.episodeNumber,
              title: `${ep.seriesKey} Ep ${ep.episodeNumber}: ${ep.title}`,
              proposedAction: 'Private YouTube upload + scheduled release',
              targetAccount: env.YOUTUBE_CHANNEL_ID ?? 'Configured YouTube Channel',
              riskLevel: 'high_external_publish',
              costImpactUsd: parent ? Number(((parent.totalActualCost || 0) / 5).toFixed(4)) : 0,
              version: ep.renderVersion,
              approvedVersion: ep.approvedVersion ?? null,
              status: ep.approvalStatus,
              youtubeUploadStatus: ep.youtubeUploadStatus,
              scheduledPublishAt: ep.scheduledPublishAt ?? null,
              telegramSentAt: ep.telegramSentAt ?? null,
              previewUrl,
              history: ep.approvalHistory ?? [],
              updatedAt: ep.updatedAt,
            };
          })
        )),
        ...seriesList.map((s) => ({
          id: s.seriesId,
          targetType: 'series' as const,
          platform: 'youtube',
          workflow: 'AI Animated Story Series (Whole Series)',
          seriesId: s.seriesId,
          title: `${s.title} (${s.englishTitle})`,
          proposedAction: 'Approve entire 5-episode series for private YouTube release',
          targetAccount: env.YOUTUBE_CHANNEL_ID ?? 'Configured YouTube Channel',
          riskLevel: 'high_external_publish',
          costImpactUsd: s.totalActualCost ?? 0,
          version: s.currentVersion,
          approvedVersion: s.approvedVersion ?? null,
          status: s.approvalStatus,
          telegramSentAt: s.telegramSentAt ?? null,
          previewUrl: null,
          history: s.approvalHistory ?? [],
          updatedAt: s.updatedAt,
        })),
        ...(await Promise.all(
          legacyApprovals.map(async (a) => {
            const previewUrl = a.b2PreviewKey
              ? await storage.getPresignedDownloadUrl(a.b2PreviewKey, 300).catch(() => null)
              : null;
            return {
              id: a.approvalId,
              targetType: 'legacy_video' as const,
              platform: 'youtube',
              workflow: 'AI YouTube Shorts Factory',
              runId: a.runId,
              title: a.videoTitle,
              proposedAction: 'Manual YouTube Shorts publishing signoff',
              targetAccount: env.YOUTUBE_CHANNEL_ID ?? 'Manual Publish Only',
              riskLevel: 'medium',
              costImpactUsd: a.costUsd ?? 0,
              version: a.versionNumber,
              approvedVersion: a.status === 'approved_ready_for_manual_publish' ? a.versionNumber : null,
              status: a.status,
              telegramSentAt: a.sentAt ?? null,
              previewUrl,
              history: a.approvalHistory ?? [],
              updatedAt: a.updatedAt,
            };
          })
        )),
      ].sort((a, b) => new Date(b.updatedAt).getTime() - new Date(a.updatedAt).getTime());

      res.json({ approvals: items });
    })
  );

  router.post(
    '/approvals/:targetType/:id/decision',
    wrap(async (req, res) => {
      const targetType = String(req.params.targetType);
      const id = String(req.params.id);
      const actor = getActor(req);

      const schema = z.object({
        action: z.enum(['approve', 'reject', 'regenerate', 'defer']),
        version: z.coerce.number().int().min(1),
        reason: z.string().max(500).optional(),
        instructions: z.string().max(1000).optional(),
      });
      const { action, version, reason, instructions } = schema.parse(req.body ?? {});

      if (action === 'defer') {
        await recordAuditEvent({
          actor,
          action: `approval.defer`,
          targetType,
          targetId: id,
          reason,
          ip: req.ip,
        });
        res.json({ deferred: true, id, targetType });
        return;
      }

      if (targetType === 'episode') {
        const ep = await StoryEpisodeModel.findOne({ episodeId: id });
        if (!ep) {
          res.status(404).json({ error: `Episode approval target not found: ${id}` });
          return;
        }
        if (ep.renderVersion !== version) {
          res.status(409).json({
            error: `Version mismatch: requested v${version}, current v${ep.renderVersion}`,
          });
          return;
        }
        if (ep.approvedVersion !== undefined && action === 'regenerate') {
          res.status(409).json({
            error: `Refusing to regenerate already-approved Episode ${ep.episodeNumber} (v${ep.approvedVersion}).`,
          });
          return;
        }

        const targetStatus =
          action === 'approve'
            ? 'approved'
            : action === 'reject'
              ? 'rejected'
              : 'regeneration_required';

        const updated = await StoryEpisodeModel.findOneAndUpdate(
          {
            _id: ep._id,
            approvalStatus: 'awaiting_approval',
            renderVersion: version,
          },
          {
            $set: {
              approvalStatus: targetStatus,
              productionStatus: targetStatus,
              ...(action === 'approve' ? { approvedVersion: version } : {}),
              ...(action === 'reject' && reason ? { rejectionReason: reason } : {}),
              ...(action === 'regenerate' && instructions ? { revisionInstructions: instructions } : {}),
            },
            $push: {
              approvalHistory: {
                action: `DASHBOARD_${action.toUpperCase()}_EPISODE`,
                previousState: ep.approvalStatus,
                newState: targetStatus,
                episodeVersion: version,
                adminTelegramId: actor,
                timestamp: new Date(),
                note: reason || instructions || 'Decision via Control Tower',
              },
            },
          },
          { returnDocument: 'after' }
        );

        if (!updated) {
          res.status(409).json({ error: 'Episode already decided or version changed concurrently.' });
          return;
        }

        await syncSeriesAggregateStatuses(updated.seriesId);
        await recordAuditEvent({
          actor,
          action: `approval.episode.${action}`,
          targetType: 'episode',
          targetId: id,
          previousState: { approvalStatus: ep.approvalStatus, renderVersion: version },
          newState: { approvalStatus: updated.approvalStatus, approvedVersion: updated.approvedVersion },
          reason: reason || instructions,
          ip: req.ip,
        });

        await controlTowerBus.publish({
          eventType: `approval.episode.${action}`,
          severity: action === 'reject' ? 'WARN' : 'INFO',
          runId: updated.seriesKey,
          agentId: 'telegram_approval_agent',
          status: updated.approvalStatus,
          outputSummary: `Ep ${updated.episodeNumber} v${version} -> ${updated.approvalStatus} by ${actor}`,
        });

        res.json({ updated: sanitizeForControlTower(updated.toObject()) });
        return;
      }

      if (targetType === 'legacy_video') {
        const approval = await TelegramApprovalModel.findOne({ approvalId: id });
        if (!approval) {
          res.status(404).json({ error: `Approval not found: ${id}` });
          return;
        }
        if (approval.versionNumber !== version) {
          res.status(409).json({ error: `Stale version v${version}; current v${approval.versionNumber}` });
          return;
        }
        if (approval.status === 'approved_ready_for_manual_publish') {
          res.status(409).json({ error: 'Already approved; cannot overwrite approved video version.' });
          return;
        }

        const newStatus =
          action === 'approve'
            ? 'approved_ready_for_manual_publish'
            : action === 'reject'
              ? 'rejected'
              : 'revision_requested';

        const updated = await TelegramApprovalModel.findOneAndUpdate(
          { _id: approval._id, status: 'awaiting_approval', versionNumber: version },
          {
            $set: {
              status: newStatus,
              actedAt: new Date(),
              decidedByTelegramId: actor,
              ...(reason ? { rejectionReason: reason } : {}),
              ...(instructions ? { revisionInstructions: instructions } : {}),
            },
            $push: {
              approvalHistory: {
                action: `DASHBOARD_${action.toUpperCase()}`,
                status: newStatus,
                actor,
                timestamp: new Date(),
                note: reason || instructions,
              },
            },
          },
          { returnDocument: 'after' }
        );
        if (!updated) {
          res.status(409).json({ error: 'Approval already processed concurrently.' });
          return;
        }

        await Promise.all([
          VideoVersionModel.updateOne(
            { _id: updated.videoVersionId },
            { $set: { approvalStatus: newStatus } }
          ),
          JobModel.updateOne({ _id: updated.jobId }, { $set: { approvalStatus: newStatus } }),
        ]);

        if (action === 'regenerate' && instructions) {
          await triggerVideoRegeneration({
            jobId: updated.jobId,
            revisionInstructions: instructions,
            actor,
          });
        }

        await recordAuditEvent({
          actor,
          action: `approval.legacy.${action}`,
          targetType: 'legacy_video',
          targetId: id,
          previousState: { status: approval.status },
          newState: { status: newStatus },
          reason: reason || instructions,
          ip: req.ip,
        });

        res.json({ updated: sanitizeForControlTower(updated.toObject()) });
        return;
      }

      if (targetType === 'series') {
        const series = await StorySeriesModel.findOne({ seriesId: id });
        if (!series) {
          res.status(404).json({ error: `Series not found: ${id}` });
          return;
        }
        if (series.currentVersion !== version) {
          res.status(409).json({ error: `Stale version v${version}; current v${series.currentVersion}` });
          return;
        }
        const targetStatus =
          action === 'approve' ? 'approved' : action === 'reject' ? 'rejected' : 'regeneration_required';
        const updated = await StorySeriesModel.findOneAndUpdate(
          { _id: series._id, approvalStatus: 'awaiting_approval', currentVersion: version },
          {
            $set: {
              approvalStatus: targetStatus,
              productionStatus: targetStatus,
              ...(action === 'approve' ? { approvedVersion: version } : {}),
            },
            $push: {
              approvalHistory: {
                action: `DASHBOARD_${action.toUpperCase()}_SERIES`,
                previousState: series.approvalStatus,
                newState: targetStatus,
                seriesVersion: version,
                adminTelegramId: actor,
                timestamp: new Date(),
                note: reason || instructions,
              },
            },
          },
          { returnDocument: 'after' }
        );
        if (!updated) {
          res.status(409).json({ error: 'Series approval already decided.' });
          return;
        }
        await recordAuditEvent({
          actor,
          action: `approval.series.${action}`,
          targetType: 'series',
          targetId: id,
          newState: { approvalStatus: targetStatus },
          reason: reason || instructions,
          ip: req.ip,
        });
        res.json({ updated: sanitizeForControlTower(updated.toObject()) });
        return;
      }

      res.status(400).json({ error: `Unsupported approval targetType: ${targetType}` });
    })
  );

  // Retry failed Telegram delivery (reuses existing safe delivery retry logic)
  router.post(
    '/approvals/:approvalId/retry-delivery',
    wrap(async (req, res) => {
      if (!isTelegramEnabled(env)) {
        res.status(503).json({ error: 'TELEGRAM_BOT_TOKEN not configured.' });
        return;
      }
      const client = new HttpTelegramClient(env.TELEGRAM_BOT_TOKEN!);
      const updated = await retryTelegramApprovalDelivery({
        approvalId: String(req.params.approvalId),
        env,
        client,
        storage,
      });
      await recordAuditEvent({
        actor: getActor(req),
        action: 'approval.retry_delivery',
        targetType: 'legacy_video',
        targetId: String(req.params.approvalId),
        ip: req.ip,
      });
      res.json({ retried: true, approval: sanitizeForControlTower(updated) });
    })
  );

  // --- Platform Management (YouTube real + LinkedIn/Instagram/Email adapter interfaces) ---
  router.get(
    '/platforms',
    wrap(async (req, res) => {
      const checkLive = req.query.verify === 'true';
      const platforms = await syncAndVerifyPlatforms(env, { checkLiveYouTube: checkLive });
      res.json({ platforms: platforms.map((p) => sanitizeForControlTower(p)) });
    })
  );

  router.post(
    '/platforms/:platformId/verify',
    wrap(async (req, res) => {
      const platformId = String(req.params.platformId);
      const platforms = await syncAndVerifyPlatforms(env, { checkLiveYouTube: platformId === 'youtube' });
      const platform = platforms.find((p) => p.platformId === platformId);
      if (!platform) {
        res.status(404).json({ error: `Unknown platform: ${platformId}` });
        return;
      }
      await recordAuditEvent({
        actor: getActor(req),
        action: 'platform.verify',
        targetType: 'platform',
        targetId: platformId,
        newState: { status: platform.status, channelId: platform.channelId },
        ip: req.ip,
      });
      res.json({ platform: sanitizeForControlTower(platform) });
    })
  );

  router.post(
    '/platforms/:platformId/toggle',
    wrap(async (req, res) => {
      const platformId = String(req.params.platformId);
      const enabled = Boolean(req.body?.enabled);
      const platform = await PlatformConnectionModel.findOneAndUpdate(
        { platformId },
        {
          $set: {
            enabled,
            ...(enabled ? {} : { status: 'disabled' }),
          },
        },
        { returnDocument: 'after' }
      );
      if (!platform) {
        res.status(404).json({ error: `Unknown platform: ${platformId}` });
        return;
      }
      await recordAuditEvent({
        actor: getActor(req),
        action: enabled ? 'platform.enabled' : 'platform.disabled',
        targetType: 'platform',
        targetId: platformId,
        newState: { enabled },
        ip: req.ip,
      });
      res.json({ platform: sanitizeForControlTower(platform.toObject()) });
    })
  );

  // --- Analytics, Costs & CSV/JSON Export ---
  router.get(
    '/usage',
    wrap(async (req, res) => {
      const { from, to, label } = resolveRangeCutoff(req.query.range, req.query.from, req.query.to);
      const match: Record<string, unknown> = { recordedAt: { $gte: from, $lte: to }, isMock: false };
      if (typeof req.query.provider === 'string' && req.query.provider) match.provider = req.query.provider;
      if (typeof req.query.model === 'string' && req.query.model) match.modelId = req.query.model;

      const [logs, ctrl] = await Promise.all([
        ProviderUsageLogModel.find(match).sort({ recordedAt: -1 }).limit(1000).lean(),
        ensureFactoryControl(env),
      ]);

      const filtered =
        typeof req.query.agentId === 'string' && req.query.agentId
          ? logs.filter((l) => resolveAgentIdForStage(l.stage) === req.query.agentId)
          : logs;

      if (req.query.format === 'csv') {
        const header = 'recordedAt,provider,modelId,stage,agentId,operation,unitType,inputUnits,outputUnits,estimatedCostUsd,computeTimeMs\n';
        const rows = filtered
          .map((l) =>
            [
              new Date(l.recordedAt).toISOString(),
              l.provider,
              l.modelId,
              l.stage,
              resolveAgentIdForStage(l.stage),
              l.operation,
              l.unitType,
              l.inputUnits,
              l.outputUnits,
              l.estimatedCostUsd,
              l.computeTimeMs,
            ].join(',')
          )
          .join('\n');
        res.setHeader('Content-Type', 'text/csv; charset=utf-8');
        res.setHeader('Content-Disposition', `attachment; filename="control-tower-usage-${label}.csv"`);
        res.send(`${header}${rows}`);
        return;
      }

      const byProvider: Record<string, { requests: number; inputUnits: number; outputUnits: number; costUsd: number }> = {};
      const byAgent: Record<string, { requests: number; costUsd: number; computeTimeMs: number }> = {};
      let totalCostUsd = 0;

      for (const l of filtered) {
        totalCostUsd += l.estimatedCostUsd ?? 0;
        const p = (byProvider[l.provider] ??= { requests: 0, inputUnits: 0, outputUnits: 0, costUsd: 0 });
        p.requests += 1;
        p.inputUnits += l.inputUnits ?? 0;
        p.outputUnits += l.outputUnits ?? 0;
        p.costUsd = Number((p.costUsd + (l.estimatedCostUsd ?? 0)).toFixed(6));

        const agentId = resolveAgentIdForStage(l.stage);
        const ag = (byAgent[agentId] ??= { requests: 0, costUsd: 0, computeTimeMs: 0 });
        ag.requests += 1;
        ag.costUsd = Number((ag.costUsd + (l.estimatedCostUsd ?? 0)).toFixed(6));
        ag.computeTimeMs += l.computeTimeMs ?? 0;
      }

      const globalBudgetUsd = ctrl?.globalBudgetUsd ?? 25;
      const budgetRemainingUsd = Number(Math.max(0, globalBudgetUsd - totalCostUsd).toFixed(4));
      const warnings: string[] = [];
      if (totalCostUsd >= globalBudgetUsd * 0.8) {
        warnings.push(`API spend ($${totalCostUsd.toFixed(4)}) has exceeded 80% of configured global budget ($${globalBudgetUsd}).`);
      }

      res.json({
        range: { label, from: from.toISOString(), to: to.toISOString() },
        totalCostUsd: Number(totalCostUsd.toFixed(6)),
        globalBudgetUsd,
        budgetRemainingUsd,
        warnings,
        byProvider,
        byAgent,
        entriesCount: filtered.length,
        entries: filtered.slice(0, 150).map((e) => sanitizeForControlTower(e)),
      });
    })
  );

  // --- Errors & Alerts Center ---
  router.get(
    '/errors',
    wrap(async (req, res) => {
      const limit = Math.min(200, Math.max(1, Number(req.query.limit ?? 80) || 80));
      const filter: Record<string, unknown> = {
        severity: { $in: ['WARN', 'ERROR', 'FATAL'] },
      };
      if (typeof req.query.classification === 'string' && req.query.classification) {
        filter.errorClassification = req.query.classification;
      }
      if (typeof req.query.severity === 'string' && req.query.severity) {
        filter.severity = req.query.severity;
      }
      const events = await ExecutionEventModel.find(filter)
        .sort({ timestamp: -1 })
        .limit(limit)
        .lean();

      const byClass: Record<string, number> = {};
      for (const e of events) {
        const cls = e.errorClassification ?? 'UNKNOWN_ERROR';
        byClass[cls] = (byClass[cls] ?? 0) + 1;
      }
      res.json({
        errors: events.map((e) => sanitizeForControlTower(e)),
        classificationSummary: byClass,
      });
    })
  );

  // --- Immutable Audit Logs ---
  router.get(
    '/audit',
    wrap(async (req, res) => {
      const limit = Math.min(250, Math.max(1, Number(req.query.limit ?? 100) || 100));
      const audits = await AuditEventModel.find({}).sort({ createdAt: -1 }).limit(limit).lean();
      res.json({ audits: audits.map((a) => sanitizeForControlTower(a)) });
    })
  );

  // --- Global Controls, Settings & Emergency Stop ---
  router.get(
    '/settings',
    wrap(async (_req, res) => {
      const ctrl = await ensureFactoryControl(env);
      const tz = ctrl?.timezone ?? env.DAILY_TIMEZONE;
      const cronExpr = ctrl?.dailyScheduleCron ?? env.DAILY_SCHEDULE_CRON;
      const nextRun = computeNextCronRun(cronExpr, tz);
      res.json({
        settings: {
          paused: Boolean(ctrl?.paused),
          emergencyStop: Boolean(ctrl?.emergencyStop),
          emergencyStopReason: ctrl?.emergencyStopReason ?? null,
          emergencyStoppedAt: ctrl?.emergencyStoppedAt ?? null,
          dailyTargetCount: ctrl?.dailyTargetCount ?? env.DAILY_SHORTS_TARGET,
          dailyScheduleCron: cronExpr,
          trendScanIntervalMinutes: ctrl?.trendScanIntervalMinutes ?? env.TREND_SCAN_INTERVAL_MIN,
          timezone: tz,
          maxConcurrentWorkflows: ctrl?.maxConcurrentWorkflows ?? 2,
          globalBudgetUsd: ctrl?.globalBudgetUsd ?? 25,
          workerConcurrency: ctrl?.workerConcurrency ?? env.STORY_WORKER_CONCURRENCY,
          nextScheduledRunFormatted: nextRun ? formatInTimeZone(nextRun, tz) : null,
          autoPublishEnabled: false,
          maxJobCostUsd: env.MAX_JOB_COST_USD,
          imageGenProvider: env.IMAGE_GEN_PROVIDER,
          ttsProvider: env.TTS_PROVIDER,
          storageProvider: storage.providerName,
        },
      });
    })
  );

  router.post(
    '/settings',
    wrap(async (req, res) => {
      const schema = z.object({
        dailyTargetCount: z.coerce.number().int().min(1).max(20).optional(),
        maxConcurrentWorkflows: z.coerce.number().int().min(1).max(10).optional(),
        globalBudgetUsd: z.coerce.number().min(1).max(500).optional(),
        workerConcurrency: z.coerce.number().int().min(1).max(10).optional(),
        paused: z.boolean().optional(),
      });
      const parsed = schema.parse(req.body ?? {});
      const actor = getActor(req);
      const prev = await ensureFactoryControl(env);
      const updated = await FactoryControlModel.findOneAndUpdate(
        { key: 'default' },
        { $set: { ...parsed, updatedBy: actor } },
        { upsert: true, returnDocument: 'after' }
      );
      await recordAuditEvent({
        actor,
        action: 'settings.updated',
        targetType: 'settings',
        targetId: 'default',
        previousState: prev ? sanitizeForControlTower(prev.toObject()) : undefined,
        newState: parsed,
        ip: req.ip,
      });
      res.json({ settings: updated });
    })
  );

  router.post(
    '/emergency-stop',
    wrap(async (req, res) => {
      const reason =
        typeof req.body?.reason === 'string' && req.body.reason.trim()
          ? req.body.reason.trim()
          : 'Operator activated global emergency stop';
      const actor = getActor(req);
      const now = new Date();

      const updated = await FactoryControlModel.findOneAndUpdate(
        { key: 'default' },
        {
          $set: {
            paused: true,
            emergencyStop: true,
            emergencyStopReason: reason,
            emergencyStoppedAt: now,
            updatedBy: actor,
          },
        },
        { upsert: true, returnDocument: 'after' }
      );

      // Pause queued/running runs cleanly while preserving all checkpoints
      await AutomationRunModel.updateMany(
        { status: { $in: ['QUEUED', 'RUNNING', 'WAITING'] } },
        { $set: { status: 'PAUSED' } }
      );

      await recordAuditEvent({
        actor,
        action: 'system.emergency_stop',
        targetType: 'system',
        targetId: 'global',
        newState: { emergencyStop: true, paused: true, reason },
        reason,
        ip: req.ip,
      });

      res.json({
        emergencyStop: true,
        paused: true,
        reason,
        stoppedAt: now.toISOString(),
        control: updated,
      });
    })
  );

  router.post(
    '/emergency-stop/reset',
    wrap(async (req, res) => {
      const actor = getActor(req);
      const updated = await FactoryControlModel.findOneAndUpdate(
        { key: 'default' },
        {
          $set: {
            emergencyStop: false,
            updatedBy: actor,
          },
          $unset: { emergencyStopReason: 1 },
        },
        { upsert: true, returnDocument: 'after' }
      );
      await recordAuditEvent({
        actor,
        action: 'system.emergency_stop_reset',
        targetType: 'system',
        targetId: 'global',
        newState: { emergencyStop: false },
        reason: typeof req.body?.reason === 'string' ? req.body.reason : 'Emergency stop cleared',
        ip: req.ip,
      });
      res.json({ emergencyStop: false, control: updated });
    })
  );

  // --- 3D Virtual Office State, Detailed Employee Inspector & Department Controls ---
  router.get(
    '/office/state',
    wrap(async (_req, res) => {
      await syncExistingRunsToControlTower();
      const dayStart = new Date();
      dayStart.setHours(0, 0, 0, 0);

      const [
        ctrl,
        agents,
        activeRuns,
        recentRuns,
        recentEvents,
        recentTools,
        storyStages,
        legacyStages,
        pendingEpisodes,
        pendingSeries,
        pendingLegacy,
        heartbeats,
        todayUsage,
        monthUsage,
        providerUsageLogs,
        usageAgg,
      ] = await Promise.all([
        ensureFactoryControl(env),
        buildEnrichedAgentProfiles(env, 30),
        AutomationRunModel.find({
          status: { $in: ['QUEUED', 'RUNNING', 'WAITING', 'WAITING_FOR_APPROVAL', 'RETRYING', 'PAUSED'] },
        })
          .sort({ startedAt: -1 })
          .limit(30)
          .lean(),
        AutomationRunModel.find({}).sort({ startedAt: -1 }).limit(30).lean(),
        ExecutionEventModel.find({}).sort({ timestamp: -1, sequence: -1 }).limit(60).lean(),
        ToolCallRecordModel.find({}).sort({ createdAt: -1 }).limit(80).lean(),
        StoryStageRunModel.find({}).sort({ updatedAt: -1 }).limit(120).lean(),
        WorkflowStageRunModel.find({}).sort({ updatedAt: -1 }).limit(120).lean(),
        StoryEpisodeModel.find({ approvalStatus: 'awaiting_approval' })
          .select('episodeId seriesKey episodeNumber title updatedAt')
          .lean(),
        StorySeriesModel.find({ approvalMode: 'whole_series', approvalStatus: 'awaiting_approval' })
          .select('seriesId title updatedAt')
          .lean(),
        TelegramApprovalModel.find({ status: 'awaiting_approval' })
          .select('approvalId runId videoTitle updatedAt')
          .lean(),
        SystemHeartbeatModel.find({}).sort({ lastHeartbeatAt: -1 }).lean(),
        ProviderUsageLogModel.aggregate([
          { $match: { recordedAt: { $gte: dayStart }, isMock: false } },
          { $group: { _id: null, total: { $sum: '$estimatedCostUsd' } } },
        ]),
        ProviderUsageLogModel.aggregate([
          {
            $match: {
              recordedAt: { $gte: new Date(new Date().getFullYear(), new Date().getMonth(), 1) },
              isMock: false,
            },
          },
          { $group: { _id: null, total: { $sum: '$estimatedCostUsd' } } },
        ]),
        ProviderUsageLogModel.find({ isMock: false }).sort({ recordedAt: -1 }).limit(400).lean(),
        ToolCallRecordModel.aggregate([
          {
            $group: {
              _id: '$agentId',
              actualToolCost: { $sum: { $ifNull: ['$costUsd', 0] } },
              toolCount: { $sum: 1 },
            },
          },
        ]),
      ]);

      const nowMs = Date.now();
      const onlineWorkers = heartbeats.filter((w) => nowMs - new Date(w.lastHeartbeatAt).getTime() <= 45_000);
      const pendingApprovalsTotal = pendingEpisodes.length + pendingSeries.length + pendingLegacy.length;
      const globalBudgetUsd = ctrl?.globalBudgetUsd ?? 25;
      const monthSpend = Number((monthUsage[0]?.total ?? 0).toFixed(4));
      const todayActualSpend = Number((todayUsage[0]?.total ?? 0).toFixed(4));
      const toolCostMap = new Map(
        usageAgg.map((x: { _id: string; actualToolCost: number; toolCount: number }) => [x._id, x])
      );

      const recentCutoffMs = nowMs - 5 * 60 * 1000;
      const employees = agents.map((agent) => {
        const department = resolveDepartmentForAgent(agent);
        const activeRun = activeRuns.find((r) => r.assignedAgentId === agent.agentId);
        const agentEvents = recentEvents.filter((e) => e.agentId === agent.agentId);
        const latestEvent = agentEvents[0] ?? null;
        const latestErrorEvent =
          agentEvents.find((e) => ['ERROR', 'FATAL'].includes(e.severity)) ?? null;
        const agentTools = recentTools.filter((t) => t.agentId === agent.agentId);
        const latestTool = agentTools[0] ?? null;

        const runningStage =
          storyStages.find(
            (s) => resolveAgentIdForStage(s.stageName) === agent.agentId && s.status === 'running'
          ) ??
          legacyStages.find(
            (s) => resolveAgentIdForStage(s.stageName) === agent.agentId && s.status === 'running'
          );
        const retryingStage =
          storyStages.find(
            (s) =>
              resolveAgentIdForStage(s.stageName) === agent.agentId &&
              s.status === 'failed' &&
              s.attempt < s.maxAttempts
          ) ??
          legacyStages.find(
            (s) =>
              resolveAgentIdForStage(s.stageName) === agent.agentId &&
              s.status === 'failed' &&
              s.attempt < s.maxAttempts
          );
        const failedStage =
          storyStages.find(
            (s) =>
              resolveAgentIdForStage(s.stageName) === agent.agentId &&
              ['failed', 'dead_letter'].includes(s.status) &&
              s.attempt >= s.maxAttempts
          ) ??
          legacyStages.find(
            (s) =>
              resolveAgentIdForStage(s.stageName) === agent.agentId &&
              ['failed', 'dead_letter'].includes(s.status) &&
              s.attempt >= s.maxAttempts
          );

        const isApprovalGateWaiting =
          agent.agentId === 'telegram_approval_agent' && pendingApprovalsTotal > 0;

        // Deterministic real-data animation state mapping
        let officeState:
          | 'RUNNING'
          | 'THINKING'
          | 'WAITING'
          | 'WAITING_FOR_APPROVAL'
          | 'FAILED'
          | 'RETRYING'
          | 'PAUSED'
          | 'COMPLETED'
          | 'IDLE' = 'IDLE';

        if (!agent.enabled || agent.paused || ctrl?.emergencyStop) {
          officeState = 'PAUSED';
        } else if (retryingStage || activeRun?.status === 'RETRYING') {
          officeState = 'RETRYING';
        } else if (isApprovalGateWaiting || activeRun?.status === 'WAITING_FOR_APPROVAL') {
          officeState = 'WAITING_FOR_APPROVAL';
        } else if (runningStage || activeRun?.status === 'RUNNING') {
          const isThinkingAgent =
            ['trend_analysis_agent', 'story_writer_agent', 'fact_checking_agent', 'qa_agent'].includes(
              agent.agentId
            ) && agent.provider === 'gemini';
          officeState = isThinkingAgent ? 'THINKING' : 'RUNNING';
        } else if (activeRun?.status === 'WAITING' || activeRun?.status === 'QUEUED') {
          officeState = 'WAITING';
        } else if (
          failedStage ||
          (latestErrorEvent &&
            (!agent.metrics.lastSuccessfulAt ||
              new Date(latestErrorEvent.timestamp).getTime() >
                new Date(agent.metrics.lastSuccessfulAt).getTime()) &&
            new Date(latestErrorEvent.timestamp).getTime() >= recentCutoffMs)
        ) {
          officeState = 'FAILED';
        } else if (
          agent.metrics.lastSuccessfulAt &&
          nowMs - new Date(agent.metrics.lastSuccessfulAt).getTime() <= recentCutoffMs
        ) {
          officeState = 'COMPLETED';
        }

        const workerForAgent = runningStage?.workerId
          ? heartbeats.find((w) => w.workerId === runningStage.workerId) ?? null
          : onlineWorkers[0] ?? null;

        const progressPct =
          activeRun && activeRun.totalStages > 0
            ? Math.min(100, Math.round((activeRun.completedStages / activeRun.totalStages) * 100))
            : null;

        const toolCostSummary = toolCostMap.get(agent.agentId);
        const agentProviderLogs = providerUsageLogs.filter(
          (l) => resolveAgentIdForStage(l.stage) === agent.agentId
        );
        const neuronsUsed = agentProviderLogs
          .filter((l) => l.provider === 'cloudflare')
          .reduce((s, l) => s + (l.inputUnits ?? 0), 0);
        const imagesGenerated = agentProviderLogs
          .filter((l) => ['cloudflare', 'fal_flux', 'fal_flux_kontext', 'gemini_image'].includes(l.provider))
          .reduce((s, l) => s + (l.outputUnits ?? 0), 0);
        const ttsUnits = agentProviderLogs
          .filter((l) => ['gemini_tts', 'kokoro'].includes(l.provider))
          .reduce((s, l) => s + (l.inputUnits ?? 0), 0);

        return {
          agentId: agent.agentId,
          name: agent.name,
          description: agent.description,
          role: agent.role,
          department,
          platform: agent.platform,
          workflowKey: agent.workflowKey,
          provider: agent.provider,
          modelName: agent.modelName,
          queueName: agent.queueName,
          currentWorkerId: workerForAgent?.workerId ?? null,
          enabled: agent.enabled,
          paused: agent.paused,
          concurrency: agent.concurrency,
          timeoutMs: agent.timeoutMs,
          maxRetries: agent.maxRetries,
          costLimitUsd: agent.costLimitUsd,
          configVersion: agent.configVersion,
          parentAgentId: agent.parentAgentId ?? null,
          officeState,
          currentTask: activeRun
            ? {
                runId: activeRun.runId,
                parentRunId: activeRun.parentRunId ?? null,
                childRunIds: activeRun.childRunIds ?? [],
                workflowName: activeRun.workflowName,
                stageId: runningStage?.workUnitKey ?? activeRun.currentStage ?? null,
                action: activeRun.currentAction ?? null,
                startedAt: activeRun.startedAt,
                elapsedMs: Math.max(0, nowMs - new Date(activeRun.startedAt).getTime()),
                progressPct,
                status: activeRun.status,
              }
            : null,
          latestEvent: latestEvent ? sanitizeForControlTower(latestEvent) : null,
          latestError: latestErrorEvent ? sanitizeForControlTower(latestErrorEvent) : null,
          latestToolCall: latestTool ? sanitizeForControlTower(latestTool) : null,
          performance: {
            totalJobs: agent.metrics.totalExecutions,
            successfulJobs: agent.metrics.successfulExecutions,
            failedJobs: agent.metrics.failedExecutions,
            qaPassRate: agent.reliability.distinctMetrics.qaApprovedRate,
            userApprovalRate: agent.reliability.distinctMetrics.userApprovedRate,
            avgLatencyMs: agent.metrics.avgLatencyMs,
            p50LatencyMs: agent.metrics.p50LatencyMs,
            p95LatencyMs: agent.metrics.p95LatencyMs,
            retryRate: agent.reliability.distinctMetrics.retryRate,
            sampleSize: agent.reliability.sampleSize,
            confidence: agent.reliability.confidence,
            reliabilityScore: agent.reliability.score,
            methodology: agent.reliability.methodology,
          },
          usage: {
            inputTokens: agent.metrics.inputUnits,
            outputTokens: agent.metrics.outputUnits,
            apiRequests: agent.metrics.apiRequests,
            imagesGenerated,
            neuronsConsumed: neuronsUsed,
            ttsUnits,
            estimatedCostUsd: agent.metrics.actualCostUsd,
            actualToolCostUsd: toolCostSummary ? Number(toolCostSummary.actualToolCost.toFixed(6)) : null,
            budgetLimitUsd: agent.costLimitUsd,
            budgetRemainingUsd: Number(
              Math.max(0, agent.costLimitUsd - agent.metrics.actualCostUsd).toFixed(4)
            ),
          },
        };
      });

      // Build real workflow connections ONLY from actual recent runs/events/toolCalls
      const empById = new Map(employees.map((e) => [e.agentId, e]));
      const workflowConnections: Array<{
        id: string;
        fromAgentId: string;
        toAgentId: string;
        runId: string;
        parentRunId: string | null;
        state: 'active' | 'waiting' | 'failed' | 'completed';
        label: string;
        timestamp: string;
      }> = [];
      const seenLinks = new Set<string>();

      // Derive real links from parentRunId/childRunIds and actual stage transitions
      for (const run of recentRuns.slice(0, 15)) {
        const eventsForRun = recentEvents.filter(
          (e) => e.runId === run.runId || e.parentRunId === run.runId
        );
        const agentsInOrder: Array<{ agentId: string; status?: string; ts: Date }> = [];
        for (const ev of [...eventsForRun].reverse()) {
          if (!ev.agentId || !empById.has(ev.agentId)) continue;
          const prev = agentsInOrder[agentsInOrder.length - 1];
          if (!prev || prev.agentId !== ev.agentId) {
            agentsInOrder.push({ agentId: ev.agentId, status: ev.status ?? ev.severity, ts: new Date(ev.timestamp) });
          }
        }
        for (let i = 0; i < agentsInOrder.length - 1; i++) {
          const from = agentsInOrder[i]!;
          const to = agentsInOrder[i + 1]!;
          const key = `${run.runId}:${from.agentId}->${to.agentId}`;
          if (seenLinks.has(key)) continue;
          seenLinks.add(key);
          const toEmp = empById.get(to.agentId);
          const linkState: 'active' | 'waiting' | 'failed' | 'completed' =
            toEmp?.officeState === 'FAILED'
              ? 'failed'
              : toEmp?.officeState === 'RUNNING' || toEmp?.officeState === 'THINKING'
                ? 'active'
                : toEmp?.officeState === 'WAITING' || toEmp?.officeState === 'WAITING_FOR_APPROVAL'
                  ? 'waiting'
                  : 'completed';
          workflowConnections.push({
            id: key,
            fromAgentId: from.agentId,
            toAgentId: to.agentId,
            runId: run.runId,
            parentRunId: run.parentRunId ?? null,
            state: linkState,
            label: `${run.workflowName} (${run.runId})`,
            timestamp: to.ts.toISOString(),
          });
        }
      }

      const departments = OFFICE_DEPARTMENTS.map((d) => {
        const deptAgents = employees.filter((e) => e.department === d.id);
        return {
          ...d,
          agentCount: deptAgents.length,
          activeCount: deptAgents.filter((a) => ['RUNNING', 'THINKING', 'RETRYING'].includes(a.officeState)).length,
          failedCount: deptAgents.filter((a) => a.officeState === 'FAILED').length,
          pausedCount: deptAgents.filter((a) => a.officeState === 'PAUSED').length,
          enabled: deptAgents.length === 0 ? true : deptAgents.some((a) => a.enabled && !a.paused),
        };
      });

      const failedTasksCount = employees.filter((e) => e.officeState === 'FAILED').length;
      const activeEmployeesCount = employees.filter((e) =>
        ['RUNNING', 'THINKING', 'RETRYING'].includes(e.officeState)
      ).length;

      res.json({
        syncedAt: new Date().toISOString(),
        topMetrics: {
          systemHealth: ctrl?.emergencyStop
            ? 'EMERGENCY_STOPPED'
            : failedTasksCount > 0
              ? 'DEGRADED'
              : 'OPERATIONAL',
          emergencyStop: Boolean(ctrl?.emergencyStop),
          automationPaused: Boolean(ctrl?.paused),
          activeAgents: activeEmployeesCount,
          configuredAgents: employees.length,
          runningWorkflows: activeRuns.filter((r) => ['RUNNING', 'RETRYING'].includes(r.status)).length,
          failedTasks: failedTasksCount,
          pendingApprovals: pendingApprovalsTotal,
          todayActualSpendUsd: todayActualSpend,
          monthlySpendUsd: monthSpend,
          globalBudgetUsd,
          workersOnline: onlineWorkers.length,
          workersTotal: heartbeats.length,
        },
        departments,
        employees,
        workflowConnections,
        recentEvents: recentEvents.slice(0, 40).map((e) => sanitizeForControlTower(e)),
        pendingApprovalItems: {
          episodes: pendingEpisodes,
          series: pendingSeries,
          legacy: pendingLegacy,
        },
      });
    })
  );

  router.get(
    '/agents/:agentId/inspector',
    wrap(async (req, res) => {
      const agentId = String(req.params.agentId);
      const agents = await buildEnrichedAgentProfiles(env, 30);
      const agent = agents.find((a) => a.agentId === agentId);
      if (!agent) {
        res.status(404).json({ error: `Agent not found: ${agentId}` });
        return;
      }

      const [events, toolCalls, runs] = await Promise.all([
        ExecutionEventModel.find({ agentId }).sort({ timestamp: -1, sequence: -1 }).limit(80).lean(),
        ToolCallRecordModel.find({ agentId }).sort({ createdAt: -1 }).limit(60).lean(),
        AutomationRunModel.find({
          $or: [
            { assignedAgentId: agentId },
            { runId: { $in: (await ExecutionEventModel.distinct('runId', { agentId })) as string[] } },
          ],
        })
          .sort({ startedAt: -1 })
          .limit(25)
          .lean(),
      ]);

      const failures = events.filter((e) => ['ERROR', 'FATAL'].includes(e.severity));

      res.json({
        agent: sanitizeForControlTower(agent),
        department: resolveDepartmentForAgent(agent),
        recentRuns: runs.map((r) => sanitizeForControlTower(r)),
        toolCalls: toolCalls.map((t) => sanitizeForControlTower(t)),
        events: events.map((e) => sanitizeForControlTower(e)),
        failures: failures.map((f) => sanitizeForControlTower(f)),
      });
    })
  );

  router.post(
    '/agents/:agentId/stop-task',
    wrap(async (req, res) => {
      const agentId = String(req.params.agentId);
      const actor = getActor(req);
      const activeRuns = await AutomationRunModel.find({
        assignedAgentId: agentId,
        status: { $in: ['QUEUED', 'RUNNING', 'WAITING', 'RETRYING'] },
      });

      const stoppedRunIds: string[] = [];
      for (const run of activeRuns) {
        run.status = 'CANCELLED';
        run.completedAt = new Date();
        await run.save();
        stoppedRunIds.push(run.runId);
      }

      await recordAuditEvent({
        actor,
        action: 'agent.stop_task',
        targetType: 'agent',
        targetId: agentId,
        newState: { stoppedRunIds },
        reason: typeof req.body?.reason === 'string' ? req.body.reason : 'Stopped from 3D Office Inspector',
        ip: req.ip,
      });

      res.json({ stoppedCount: stoppedRunIds.length, stoppedRunIds });
    })
  );

  router.post(
    '/agents/:agentId/retry-failed',
    wrap(async (req, res) => {
      const agentId = String(req.params.agentId);
      const actor = getActor(req);
      const agents = await syncCanonicalAgents(env);
      const agent = agents.find((a) => a.agentId === agentId);
      if (!agent) {
        res.status(404).json({ error: `Agent not found: ${agentId}` });
        return;
      }

      const failedStoryStages = await StoryStageRunModel.find({
        stageName: { $in: agent.stageNames },
        status: { $in: ['failed', 'dead_letter'] },
      } as Record<string, unknown>).lean();

      let requeued = 0;
      for (const st of failedStoryStages) {
        const series = await StorySeriesModel.findById(st.seriesObjectId).lean();
        if (!series) continue;
        await insertStoryStageAndOutbox({
          seriesObjectId: series._id,
          seriesId: st.seriesId,
          stageName: st.stageName,
          workUnitKey: st.workUnitKey,
          episodeNumber: st.episodeNumber,
          renderVersion: st.renderVersion,
          stageVersion: (st.stageVersion ?? 0) + 1,
        });
        requeued += 1;
      }

      await recordAuditEvent({
        actor,
        action: 'agent.retry_failed',
        targetType: 'agent',
        targetId: agentId,
        newState: { requeuedStages: requeued },
        ip: req.ip,
      });

      res.json({ requeuedStages: requeued });
    })
  );

  router.post(
    '/departments/:deptId/toggle',
    wrap(async (req, res) => {
      const deptId = String(req.params.deptId);
      const enabled = Boolean(req.body?.enabled);
      const actor = getActor(req);
      const agents = await syncCanonicalAgents(env);
      const targetIds = agents
        .filter((a) => resolveDepartmentForAgent(a) === deptId)
        .map((a) => a.agentId);

      if (targetIds.length === 0) {
        res.status(404).json({ error: `No agents mapped to department: ${deptId}` });
        return;
      }

      await AgentDefinitionModel.updateMany(
        { agentId: { $in: targetIds } },
        { $set: { paused: !enabled, updatedBy: actor } }
      );

      await recordAuditEvent({
        actor,
        action: enabled ? 'department.enabled' : 'department.paused',
        targetType: 'department',
        targetId: deptId,
        newState: { enabled, affectedAgents: targetIds },
        ip: req.ip,
      });

      res.json({ deptId, enabled, affectedAgents: targetIds });
    })
  );

  router.post(
    '/automation/:action',
    wrap(async (req, res) => {
      const action = String(req.params.action);
      if (action !== 'pause-all' && action !== 'resume-all') {
        res.status(400).json({ error: `Unsupported automation action: ${action}` });
        return;
      }
      const actor = getActor(req);
      const paused = action === 'pause-all';
      const updated = await FactoryControlModel.findOneAndUpdate(
        { key: 'default' },
        { $set: { paused, updatedBy: actor } },
        { upsert: true, returnDocument: 'after' }
      );
      await recordAuditEvent({
        actor,
        action: paused ? 'automation.pause_all' : 'automation.resume_all',
        targetType: 'system',
        targetId: 'global',
        newState: { paused },
        ip: req.ip,
      });
      res.json({ paused, control: updated });
    })
  );

  // Utility endpoint for classifying arbitrary error payloads inside UI diagnostics
  router.post('/classify-error', (req, res) => {
    res.json(classifyControlTowerError(req.body?.error ?? ''));
  });

  // Never generate unused UUID warning
  void randomUUID;

  return router;
}
