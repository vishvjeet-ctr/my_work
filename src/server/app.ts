import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import express, { Express, NextFunction, Request, Response } from 'express';
import { z } from 'zod';
import { createPipelineAdapters } from '../adapters/factory.js';
import { YouTubeResearchAdapter } from '../adapters/youtube/youtubeResearch.js';
import { AppEnv, isTelegramEnabled } from '../config/env.js';
import {
  CategoryConfigModel,
  CharacterAssetModel,
  FactoryControlModel,
  JobModel,
  ProviderUsageLogModel,
  SceneModel,
  ScriptModel,
  StoryEpisodeModel,
  StorySeriesModel,
  TelegramApprovalModel,
  TopicModel,
  VideoLearningModel,
  VideoVersionModel,
  VoiceProfileModel,
  WorkflowEventModel,
  WorkflowStageRunModel,
} from '../db/models/index.js';
import { runChannelFactoryAudit } from '../intelligence/channelAudit.js';
import { buildCategoryContentCalendar } from '../intelligence/contentCalendar.js';
import { generateAndRankHooks, HOOK_FORMULAS, scoreHook } from '../intelligence/hookEngine.js';
import { lintPackaging } from '../intelligence/packagingLinter.js';
import { analyzeRetention, parseRetentionCsv, saveRetentionInsightToLearning } from '../intelligence/retentionAnalyzer.js';
import { buildShortsSeoPackage } from '../intelligence/seoGenerator.js';
import { ensureDefaultVoiceProfiles } from '../intelligence/voiceProfiles.js';
import {
  DAILY_SHORT_SCHEDULER_ID,
  DAILY_STORY_SERIES_SCHEDULER_ID,
  executeScheduledDailyShort,
  executeScheduledDailyStorySeries,
  TREND_SCAN_SCHEDULER_ID,
} from '../automation/scheduler.js';
import { HttpTelegramClient } from '../telegram/telegramClient.js';
import { retryTelegramApprovalDelivery } from '../telegram/telegramNotifier.js';
import {
  ensureFactoryControl,
  getConfiguredAdminChatId,
  getTelegramWebhookStatus,
} from '../telegram/telegramSetup.js';
import { createTelegramWebhookRouter } from '../telegram/telegramWebhook.js';
import { createControlTowerRouter } from '../controlTower/router.js';
import { computeNextCronRun, formatInTimeZone } from '../utils/cron.js';
import { ensureDefaultCategories } from '../research/categories.js';
import {
  approveTopic,
  enqueueTopicById,
  listTopicsByView,
  rejectTopic,
  runMultiCategoryTrendRadar,
  TopicViewFilter,
} from '../research/trendRadar.js';
import { recordOperatorFeedback } from '../research/videoMemory.js';
import { ObjectStorageProvider } from '../storage/interfaces.js';
import { getPresignedUrlForRecord } from '../storage/retriever.js';
import { UsageTracker } from '../utils/usageTracker.js';
import { getJobDetails } from '../workflow/orchestrator.js';

const BANG_MOTION_TEMPLATES_INFO = [
  { id: 'editorial_journalism', name: 'Editorial Journalism', categories: ['politics', 'world_news', 'business_startups'] },
  { id: 'tech_hud', name: 'Tech HUD Telemetry', categories: ['technology_ai', 'science_education'] },
  { id: 'collage_paper', name: 'Collage Paper & Annotation', categories: ['interesting_facts'] },
  { id: 'punchy_pop', name: 'Punchy Kinetic Pop', categories: ['comedy_memes', 'entertainment_celebrities'] },
  { id: 'scoreboard_telemetry', name: 'Scoreboard & Telemetry', categories: ['sports', 'gaming'] },
  { id: 'data_flow_diagram', name: 'Data Flow Architecture Diagram', categories: ['all_categories'] },
];

/**
 * Creates the Express API + static Vanilla HTML/CSS/JS control center app.
 * Never exposes provider credentials, R2/B2 secret keys, or auto-publish controls.
 */
export function createDashboardApp(deps: {
  env: AppEnv;
  storage: ObjectStorageProvider;
}): Express {
  const { env, storage } = deps;
  const app = express();
  app.use(express.json({ limit: '2mb' }));

  const publicDir = path.resolve('public');
  if (existsSync(publicDir)) {
    app.use(express.static(publicDir));
  }

  const threeDir = path.resolve('node_modules/three');
  if (existsSync(threeDir)) {
    app.use('/vendor/three', express.static(threeDir));
  }

  const wrap =
    (fn: (req: Request, res: Response) => Promise<void>) =>
    (req: Request, res: Response, next: NextFunction) => {
      void fn(req, res).catch(next);
    };

  app.get('/api/health', (_req, res) => {
    res.json({
      ok: true,
      storageProvider: storage.providerName,
      bucket: storage.bucket,
      pipelineMode: env.PIPELINE_MODE,
      autoPublishEnabled: false,
    });
  });

  app.get(
    '/api/overview',
    wrap(async (_req, res) => {
      await Promise.all([ensureDefaultCategories(), ensureDefaultVoiceProfiles()]);
      const [
        categoriesCount,
        awaitingTopicsCount,
        queuedTopicsCount,
        totalJobs,
        completedJobs,
        runningJobs,
        failedJobs,
        recentJobs,
        spendAgg,
      ] = await Promise.all([
        CategoryConfigModel.countDocuments({ enabled: true }),
        TopicModel.countDocuments({ status: 'awaiting_approval' }),
        TopicModel.countDocuments({ status: 'queued' }),
        JobModel.countDocuments({}),
        JobModel.countDocuments({ status: 'completed' }),
        JobModel.countDocuments({ status: 'running' }),
        JobModel.countDocuments({ status: 'failed' }),
        JobModel.find({})
          .sort({ createdAt: -1 })
          .limit(8)
          .select('runId mode status currentStage totalCostUsd topicSnapshot outputSummary createdAt')
          .lean(),
        ProviderUsageLogModel.aggregate([
          { $group: { _id: null, totalUsd: { $sum: '$estimatedCostUsd' }, calls: { $sum: 1 } } },
        ]),
      ]);

      res.json({
        categoriesEnabled: categoriesCount,
        awaitingTopicsCount,
        queuedTopicsCount,
        totalJobs,
        completedJobs,
        runningJobs,
        failedJobs,
        totalCostUsd: Number((spendAgg[0]?.totalUsd ?? 0).toFixed(4)),
        totalUsageCalls: spendAgg[0]?.calls ?? 0,
        recentJobs,
        autoPublishEnabled: false,
      });
    })
  );

  // Categories
  app.get(
    '/api/categories',
    wrap(async (_req, res) => {
      const categories = await ensureDefaultCategories();
      res.json({ categories });
    })
  );

  app.patch(
    '/api/categories/:key',
    wrap(async (req, res) => {
      const schema = z.object({
        enabled: z.boolean().optional(),
        priority: z.number().min(1).max(100).optional(),
        approvalRequired: z.boolean().optional(),
        refreshIntervalMinutes: z.number().min(5).max(10080).optional(),
      });
      const patch = schema.parse(req.body);
      const updated = await CategoryConfigModel.findOneAndUpdate(
        { key: req.params.key },
        { $set: patch },
        { new: true }
      ).lean();
      if (!updated) {
        res.status(404).json({ error: `Category not found: ${req.params.key}` });
        return;
      }
      res.json({ category: updated });
    })
  );

  // Trend Radar & Topic Queue
  app.get(
    '/api/topics',
    wrap(async (req, res) => {
      const view = (typeof req.query.view === 'string' ? req.query.view : 'trending') as TopicViewFilter;
      const category = typeof req.query.category === 'string' && req.query.category ? req.query.category : undefined;
      const topics = await listTopicsByView(view, category);
      res.json({ view, category: category ?? 'all', topics });
    })
  );

  app.post(
    '/api/radar/discover',
    wrap(async (req, res) => {
      const schema = z.object({
        categoryKey: z.string().optional(),
        mode: z.enum(['mock', 'live']).default(env.PIPELINE_MODE),
        forceRefresh: z.boolean().default(false),
        maxTopicsPerCategory: z.number().int().min(1).max(10).default(3),
      });
      const body = schema.parse(req.body ?? {});
      const effectiveEnv = { ...env, PIPELINE_MODE: body.mode };
      const tracker = new UsageTracker(effectiveEnv.MAX_JOB_COST_USD, 0);
      const adapters = createPipelineAdapters(effectiveEnv, tracker, true);
      const youtubeAdapter = new YouTubeResearchAdapter({
        mode: body.mode,
        youtubeApiKey: effectiveEnv.YOUTUBE_API_KEY,
        searchAdapter: adapters.search,
        usageTracker: tracker,
      });

      const report = await runMultiCategoryTrendRadar({
        mode: body.mode,
        categoryKey: body.categoryKey,
        forceRefresh: body.forceRefresh,
        maxTopicsPerCategory: body.maxTopicsPerCategory,
        llm: adapters.llm,
        searchAdapter: adapters.search,
        youtubeAdapter,
        usageTracker: tracker,
      });

      res.json({ ...report, estimatedCostUsd: tracker.getNewCostUsd() });
    })
  );

  app.post(
    '/api/topics/:id/approve',
    wrap(async (req, res) => {
      const actor = typeof req.body?.actor === 'string' ? req.body.actor : 'dashboard_operator';
      const updated = await approveTopic(String(req.params.id), actor);
      res.json({ topic: updated });
    })
  );

  app.post(
    '/api/topics/:id/reject',
    wrap(async (req, res) => {
      const reason = typeof req.body?.reason === 'string' ? req.body.reason : 'Rejected from dashboard';
      const updated = await rejectTopic(String(req.params.id), reason);
      res.json({ topic: updated });
    })
  );

  app.post(
    '/api/topics/:id/enqueue',
    wrap(async (req, res) => {
      const schema = z.object({
        mode: z.enum(['mock', 'live']).default(env.PIPELINE_MODE),
        targetDurationSec: z.number().int().min(15).max(180).default(30),
        runId: z.string().optional(),
      });
      const body = schema.parse(req.body ?? {});
      const job = await enqueueTopicById(String(req.params.id), {
        mode: body.mode,
        durationSec: body.targetDurationSec,
        runId: body.runId,
      });
      res.json({ enqueued: true, job });
    })
  );

  // Jobs, Stages, Playback & Video Approval
  app.get(
    '/api/jobs',
    wrap(async (_req, res) => {
      const jobs = await JobModel.find({})
        .sort({ createdAt: -1 })
        .limit(40)
        .select('runId mode status currentStage totalCostUsd maxBudgetUsd topicSnapshot outputSummary lastError createdAt updatedAt')
        .lean();
      res.json({ jobs });
    })
  );

  app.get(
    '/api/jobs/:runId',
    wrap(async (req, res) => {
      const details = await getJobDetails(String(req.params.runId));
      if (!details) {
        res.status(404).json({ error: `Job not found: ${req.params.runId}` });
        return;
      }
      const [scripts, scenes, stages, usageLogs, videoVersion, events] = await Promise.all([
        ScriptModel.find({ jobId: details.job._id }).sort({ version: -1 }).lean(),
        SceneModel.find({ jobId: details.job._id }).sort({ sceneIndex: 1 }).lean(),
        WorkflowStageRunModel.find({ jobId: details.job._id }).sort({ createdAt: 1 }).lean(),
        ProviderUsageLogModel.find({ jobId: details.job._id }).sort({ recordedAt: 1 }).lean(),
        VideoVersionModel.findOne({ jobId: details.job._id }).sort({ version: -1 }).lean(),
        WorkflowEventModel.find({ jobId: details.job._id }).sort({ createdAt: -1 }).limit(30).lean(),
      ]);

      res.json({
        ...details,
        scripts,
        scenes,
        stages,
        usageLogs,
        videoVersion,
        events,
      });
    })
  );

  app.get(
    '/api/jobs/:runId/playback',
    wrap(async (req, res) => {
      const job = await JobModel.findOne({ runId: req.params.runId }).lean();
      if (!job) {
        res.status(404).json({ error: `Job not found: ${req.params.runId}` });
        return;
      }
      const vv = await VideoVersionModel.findOne({ jobId: job._id }).sort({ version: -1 }).lean();
      if (!vv) {
        res.status(404).json({ error: `No rendered VideoVersion yet for ${req.params.runId}` });
        return;
      }

      const kind = req.query.kind === 'master' ? 'master' : 'preview';
      const targetKey =
        kind === 'master' ? (vv.masterKey ?? vv.masterR2Key) : (vv.previewKey ?? vv.previewR2Key);

      const signed = await getPresignedUrlForRecord(env, vv, targetKey, 300);
      res.json({
        runId: job.runId,
        kind,
        provider: signed.providerName,
        bucket: signed.bucket,
        key: signed.key,
        expiresInSec: 300,
        url: signed.url,
      });
    })
  );

  app.get(
    '/api/jobs/:runId/contact-sheet',
    wrap(async (req, res) => {
      const job = await JobModel.findOne({ runId: req.params.runId }).lean();
      if (!job) {
        res.status(404).json({ error: `Job not found: ${req.params.runId}` });
        return;
      }
      const vv = await VideoVersionModel.findOne({ jobId: job._id }).sort({ version: -1 }).lean();
      const sheetPath = vv?.contactSheetPath ?? path.resolve('outputs', 'reports', `${job.runId}_contact_sheet.png`);
      if (!existsSync(sheetPath)) {
        res.status(404).json({ error: `Contact sheet not generated for ${job.runId}` });
        return;
      }
      const png = await readFile(sheetPath);
      res.setHeader('Content-Type', 'image/png');
      res.send(png);
    })
  );

  app.post(
    '/api/jobs/:runId/video-decision',
    wrap(async (req, res) => {
      const schema = z.object({
        decision: z.enum(['approved_for_manual_publish', 'rejected', 'revision_requested']),
        notes: z.string().default(''),
      });
      const body = schema.parse(req.body ?? {});
      const job = await JobModel.findOne({ runId: req.params.runId });
      if (!job) {
        res.status(404).json({ error: `Job not found: ${req.params.runId}` });
        return;
      }

      if (body.decision === 'approved_for_manual_publish' && getConfiguredAdminChatId(env)) {
        res.status(403).json({
          error:
            'Dashboard cannot bypass single-admin Telegram approval. Approve the Short from the authorized private Telegram admin chat.',
        });
        return;
      }

      await WorkflowEventModel.create({
        jobId: job._id,
        stageName: 'human_video_review',
        eventType: `video.${body.decision}`,
        actor: 'dashboard_operator',
        payload: { decision: body.decision, notes: body.notes, autoPublishEnabled: false },
      });

      if (body.notes.trim()) {
        await recordOperatorFeedback(job.runId, `[${body.decision}] ${body.notes.trim()}`);
      }

      res.json({
        recorded: true,
        runId: job.runId,
        decision: body.decision,
        autoPublishEnabled: false,
      });
    })
  );

  // Voice Profiles
  app.get(
    '/api/voice-profiles',
    wrap(async (_req, res) => {
      const profiles = await ensureDefaultVoiceProfiles();
      res.json({ profiles });
    })
  );

  app.post(
    '/api/voice-profiles',
    wrap(async (req, res) => {
      const schema = z.object({
        key: z.string().min(2),
        name: z.string().min(2),
        categoryKeys: z.array(z.string()).default(['technology_ai']),
        language: z.enum(['en', 'hi', 'hinglish']).default('en'),
        audiencePersona: z.string().default('General Shorts viewer'),
        tone: z.string().default('Direct, clear, engaging'),
        vocabularyNotes: z.string().default('Concrete nouns, zero hype'),
        speakingPaceWpm: z.number().min(90).max(200).default(135),
        formality: z.enum(['casual', 'balanced', 'formal']).default('balanced'),
        humorLevel: z.enum(['none', 'subtle', 'high']).default('subtle'),
        wordsToAvoid: z.array(z.string()).default([]),
        claimsToAvoid: z.array(z.string()).default([]),
        narrationPreferences: z.string().default('Lead with a concrete hook in 0:00-0:03.'),
      });
      const data = schema.parse(req.body ?? {});
      const profile = await VoiceProfileModel.findOneAndUpdate(
        { key: data.key },
        { $set: { ...data, active: true } },
        { new: true, upsert: true }
      ).lean();
      res.json({ profile });
    })
  );

  // Hook Lab & Motion Templates
  app.post(
    '/api/hooks/score',
    wrap(async (req, res) => {
      const schema = z.object({
        hookText: z.string().min(3),
        topic: z.string().optional(),
        audience: z.string().optional(),
        generateFive: z.boolean().default(false),
        mode: z.enum(['mock', 'live']).default('mock'),
      });
      const body = schema.parse(req.body ?? {});
      const singleScore = scoreHook(body.hookText);

      if (!body.generateFive) {
        res.json({ singleScore, formulaCount: HOOK_FORMULAS.length });
        return;
      }

      const effectiveEnv = { ...env, PIPELINE_MODE: body.mode };
      const tracker = new UsageTracker(effectiveEnv.MAX_JOB_COST_USD, 0);
      const adapters = createPipelineAdapters(effectiveEnv, tracker, true);
      const ranked = await generateAndRankHooks(adapters.llm, {
        topic: body.topic ?? body.hookText,
        audience: body.audience ?? 'YouTube Shorts audience',
        categoryKey: 'technology_ai',
        targetDurationSec: 30,
      });
      res.json({ singleScore, ranked, formulaCount: HOOK_FORMULAS.length });
    })
  );

  app.get('/api/motion/templates', (_req, res) => {
    res.json({
      templates: BANG_MOTION_TEMPLATES_INFO,
      antiPptEnforced: true,
      offlineGsapBundled: existsSync(path.resolve('assets/vendor/gsap.min.js')),
    });
  });

  // Packaging & SEO
  app.post('/api/packaging/lint', (req, res) => {
    const schema = z.object({
      title: z.string().min(1),
      thumbnailText: z.string().optional().default(''),
    });
    const body = schema.parse(req.body ?? {});
    res.json({ report: lintPackaging(body.title, body.thumbnailText) });
  });

  app.post('/api/seo/generate', (req, res) => {
    const schema = z.object({
      topic: z.string().min(2),
      workingTitle: z.string().min(2),
      hook: z.string().min(2),
      descriptionSummary: z.string().min(2),
      categoryKey: z.string().optional(),
      coverText: z.string().optional(),
      compiledCredits: z.string().optional(),
      sourceUrls: z.array(z.string()).optional(),
    });
    const body = schema.parse(req.body ?? {});
    res.json({ seo: buildShortsSeoPackage(body) });
  });

  // Retention Analyzer
  app.post(
    '/api/retention/analyze',
    wrap(async (req, res) => {
      const schema = z.object({
        csvText: z.string().min(10),
        durationSec: z.number().positive().optional(),
        isShorts: z.boolean().default(true),
        jobId: z.string().optional(),
      });
      const body = schema.parse(req.body ?? {});
      const points = parseRetentionCsv(body.csvText);
      const analysis = analyzeRetention({
        points,
        durationSec: body.durationSec,
        isShorts: body.isShorts,
        dataSource: 'youtube_studio_csv',
      });
      let savedToLearning = false;
      if (body.jobId) {
        savedToLearning = await saveRetentionInsightToLearning({
          jobId: body.jobId,
          analysis,
        });
      }
      res.json({ analysis, savedToLearning });
    })
  );

  // Calendar, Channel Audit, Costs
  app.get(
    '/api/calendar',
    wrap(async (req, res) => {
      const hours = Number(req.query.hours ?? 6) || 6;
      const calendar = await buildCategoryContentCalendar(hours);
      res.json({ calendar });
    })
  );

  app.get(
    '/api/audit',
    wrap(async (_req, res) => {
      const audit = await runChannelFactoryAudit(10);
      res.json({ audit });
    })
  );

  app.get(
    '/api/costs',
    wrap(async (_req, res) => {
      const [byProvider, byStage, recentLogs] = await Promise.all([
        ProviderUsageLogModel.aggregate([
          { $group: { _id: '$provider', costUsd: { $sum: '$estimatedCostUsd' }, calls: { $sum: 1 } } },
          { $sort: { costUsd: -1 } },
        ]),
        ProviderUsageLogModel.aggregate([
          { $group: { _id: '$stage', costUsd: { $sum: '$estimatedCostUsd' }, calls: { $sum: 1 } } },
          { $sort: { costUsd: -1 } },
        ]),
        ProviderUsageLogModel.find({}).sort({ recordedAt: -1 }).limit(30).lean(),
      ]);
      res.json({ byProvider, byStage, recentLogs });
    })
  );

  // Daily automation & Telegram approval status / inspection / delivery retry
  app.get(
    '/api/automation/status',
    wrap(async (_req, res) => {
      const ctrl = await ensureFactoryControl(env);
      const cronExpr = ctrl?.dailyScheduleCron ?? env.DAILY_SCHEDULE_CRON;
      const tz = ctrl?.timezone ?? env.DAILY_TIMEZONE;
      const nextRun = computeNextCronRun(cronExpr, tz);
      res.json({
        control: ctrl,
        schedulerIds: [TREND_SCAN_SCHEDULER_ID, DAILY_SHORT_SCHEDULER_ID],
        nextScheduledRunIso: nextRun ? nextRun.toISOString() : null,
        nextScheduledRunFormatted: nextRun ? formatInTimeZone(nextRun, tz) : null,
        telegramConfigured: isTelegramEnabled(env),
        adminChatConfigured: Boolean(getConfiguredAdminChatId(env)),
      });
    })
  );

  app.post(
    '/api/automation/pause',
    wrap(async (_req, res) => {
      const ctrl = await ensureFactoryControl(env);
      await FactoryControlModel.updateOne({ _id: ctrl!._id }, { $set: { paused: true, updatedBy: 'dashboard' } });
      res.json({ paused: true });
    })
  );

  app.post(
    '/api/automation/resume',
    wrap(async (_req, res) => {
      const ctrl = await ensureFactoryControl(env);
      await FactoryControlModel.updateOne({ _id: ctrl!._id }, { $set: { paused: false, updatedBy: 'dashboard' } });
      res.json({ paused: false });
    })
  );

  app.post(
    '/api/automation/trigger-daily',
    wrap(async (req, res) => {
      const mode = req.body?.mode === 'live' ? 'live' : req.body?.mode === 'mock' ? 'mock' : undefined;
      const result = await executeScheduledDailyShort(env, {
        forceScan: req.body?.forceScan !== false,
        modeOverride: mode,
      });
      res.json(result);
    })
  );

  app.get(
    '/api/telegram/status',
    wrap(async (req, res) => {
      const ctrl = await ensureFactoryControl(env);
      const cronExpr = ctrl?.dailyScheduleCron ?? env.DAILY_SCHEDULE_CRON;
      const tz = ctrl?.timezone ?? env.DAILY_TIMEZONE;
      const nextRun = computeNextCronRun(cronExpr, tz);
      const adminChatId = getConfiguredAdminChatId(env);

      const [
        awaitingApproval,
        approved,
        rejected,
        revisionRequested,
        deliveryFailed,
        awaitingTopics,
      ] = await Promise.all([
        TelegramApprovalModel.countDocuments({ status: 'awaiting_approval' }),
        TelegramApprovalModel.countDocuments({ status: 'approved_ready_for_manual_publish' }),
        TelegramApprovalModel.countDocuments({ status: 'rejected' }),
        TelegramApprovalModel.countDocuments({ status: 'revision_requested' }),
        TelegramApprovalModel.countDocuments({ status: 'delivery_failed' }),
        TopicModel.countDocuments({ status: 'awaiting_approval' }),
      ]);

      let liveBot: Record<string, unknown> | null = null;
      let liveError: string | null = null;
      if (req.query.probe === 'true' && isTelegramEnabled(env)) {
        try {
          const status = await getTelegramWebhookStatus(env);
          liveBot = {
            botId: status.botId,
            botUsername: status.botUsername,
            webhookActive: status.webhookActive,
            webhookUrl: status.webhookInfo.url || null,
            pendingUpdateCount: status.webhookInfo.pending_update_count,
            lastErrorMessage: status.webhookInfo.last_error_message ?? null,
          };
        } catch (err) {
          liveError = err instanceof Error ? err.message : String(err);
        }
      }

      res.json({
        telegramConfigured: isTelegramEnabled(env),
        adminChatConfigured: Boolean(adminChatId),
        adminChatHint: adminChatId ? `***${adminChatId.slice(-4)}` : null,
        webhook: {
          mode: env.TELEGRAM_WEBHOOK_PUBLIC_URL ? 'webhook' : 'polling',
          publicUrlConfigured: Boolean(env.TELEGRAM_WEBHOOK_PUBLIC_URL),
          publicUrl: env.TELEGRAM_WEBHOOK_PUBLIC_URL ?? null,
          secretConfigured: Boolean(env.TELEGRAM_WEBHOOK_SECRET),
        },
        liveBot,
        liveError,
        scheduler: {
          paused: Boolean(ctrl?.paused),
          dailyTargetCount: ctrl?.dailyTargetCount ?? env.DAILY_SHORTS_TARGET,
          dailyScheduleCron: cronExpr,
          timezone: tz,
          trendScanIntervalMinutes: ctrl?.trendScanIntervalMinutes ?? env.TREND_SCAN_INTERVAL_MIN,
          nextScheduledRunIso: nextRun ? nextRun.toISOString() : null,
          nextScheduledRunFormatted: nextRun ? formatInTimeZone(nextRun, tz) : null,
          lastTrendScanAt: ctrl?.lastTrendScanAt ?? null,
          lastDailyGenerationAt: ctrl?.lastDailyGenerationAt ?? null,
          schedulerIds: [TREND_SCAN_SCHEDULER_ID, DAILY_SHORT_SCHEDULER_ID, DAILY_STORY_SERIES_SCHEDULER_ID],
        },
        counts: {
          awaitingApproval,
          approved,
          rejected,
          revisionRequested,
          deliveryFailed,
          awaitingTopics,
        },
        autoPublishEnabled: false,
      });
    })
  );

  app.get(
    '/api/telegram/approvals',
    wrap(async (req, res) => {
      const statusFilter = typeof req.query.status === 'string' && req.query.status ? req.query.status : undefined;
      const filter: Record<string, unknown> = {};
      if (statusFilter) filter.status = statusFilter;
      const approvals = await TelegramApprovalModel.find(filter)
        .sort({ createdAt: -1 })
        .limit(50)
        .lean();
      res.json({ approvals });
    })
  );

  app.get(
    '/api/telegram/approvals/:approvalId',
    wrap(async (req, res) => {
      const id = String(req.params.approvalId);
      const approval = await TelegramApprovalModel.findOne({ approvalId: id }).lean();
      if (!approval) {
        res.status(404).json({ error: `Approval record not found: ${id}` });
        return;
      }
      res.json({ approval });
    })
  );

  app.post(
    '/api/telegram/approvals/:approvalId/retry',
    wrap(async (req, res) => {
      if (!isTelegramEnabled(env) || !getConfiguredAdminChatId(env)) {
        res.status(503).json({ error: 'TELEGRAM_BOT_TOKEN and TELEGRAM_ADMIN_CHAT_ID must be configured.' });
        return;
      }
      const client = new HttpTelegramClient(env.TELEGRAM_BOT_TOKEN!);
      const updated = await retryTelegramApprovalDelivery({
        approvalId: String(req.params.approvalId),
        env,
        client,
        storage,
      });
      res.json({ retried: true, approval: updated });
    })
  );

  // Animated Story Series Factory endpoints (5-episode serialized workflow)
  app.get(
    '/api/series',
    wrap(async (_req, res) => {
      const seriesList = await StorySeriesModel.find({})
        .sort({ createdAt: -1 })
        .limit(20)
        .lean();
      res.json({ series: seriesList });
    })
  );

  app.get(
    '/api/series/calendar',
    wrap(async (_req, res) => {
      const episodes = await StoryEpisodeModel.find({
        scheduledPublishAt: { $ne: null },
      })
        .sort({ scheduledPublishAt: 1 })
        .limit(40)
        .select('episodeId seriesKey episodeNumber title youtubeVideoId youtubeUploadStatus scheduledPublishAt publishedAt approvalStatus')
        .lean();
      res.json({ calendar: episodes, timeZone: env.SERIES_TIMEZONE });
    })
  );

  app.get(
    '/api/series/:seriesId',
    wrap(async (req, res) => {
      const series = await StorySeriesModel.findOne({ seriesId: String(req.params.seriesId) }).lean();
      if (!series) {
        res.status(404).json({ error: `Series not found: ${req.params.seriesId}` });
        return;
      }
      const [characters, episodes] = await Promise.all([
        CharacterAssetModel.find({ seriesId: series._id }).lean(),
        StoryEpisodeModel.find({ seriesId: series._id }).sort({ episodeNumber: 1 }).lean(),
      ]);

      // Sign short-lived preview & thumbnail URLs for dashboard playback
      const enrichedEpisodes = await Promise.all(
        episodes.map(async (ep) => {
          const previewKey = ep.finalVideo?.previewKey;
          const thumbKey = (ep.thumbnail as { storageKey?: string } | undefined)?.storageKey;
          const previewUrl = previewKey
            ? await storage.getPresignedDownloadUrl(previewKey, 300).catch(() => null)
            : null;
          const thumbnailUrl = thumbKey
            ? await storage.getPresignedDownloadUrl(thumbKey, 300).catch(() => null)
            : null;
          return { ...ep, previewUrl, thumbnailUrl };
        })
      );

      const enrichedCharacters = await Promise.all(
        characters.map(async (ch) => {
          const firstRef = ch.referenceImages?.[0];
          const refUrl = firstRef?.storageKey
            ? await storage.getPresignedDownloadUrl(firstRef.storageKey, 300).catch(() => null)
            : null;
          return { ...ch, referenceUrl: refUrl };
        })
      );

      res.json({
        series,
        characters: enrichedCharacters,
        episodes: enrichedEpisodes,
        autoPublishRequiresTelegramApproval: true,
      });
    })
  );

  app.post(
    '/api/series/trigger',
    wrap(async (req, res) => {
      const mode = req.body?.mode === 'live' ? 'live' : req.body?.mode === 'mock' ? 'mock' : undefined;
      const out = await executeScheduledDailyStorySeries(env, { modeOverride: mode, storage });
      res.json(out);
    })
  );

  // Verified single-admin Telegram webhook endpoint
  app.use('/api/telegram/webhook', createTelegramWebhookRouter({ env, storage }));

  // AI Agent Control Tower API (REST + SSE + Multi-Platform + Audit + Controls)
  app.use('/api/control-tower', createControlTowerRouter({ env, storage }));

  app.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
    const msg = err instanceof Error ? err.message : String(err);
    const status = err instanceof z.ZodError ? 400 : 500;
    res.status(status).json({ error: msg });
  });

  return app;
}
