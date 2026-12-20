import { randomUUID } from 'node:crypto';
import os from 'node:os';
import { QueueEvents } from 'bullmq';
import { Redis } from 'ioredis';
import mongoose from 'mongoose';
import {
  AuditEventModel,
  AutomationRunModel,
  AutomationRunStatus,
  IAutomationRun,
  JobModel,
  StorySeriesModel,
  SystemHeartbeatModel,
  ToolCallRecordModel,
} from '../db/models/index.js';
import { DEFAULT_STAGE_QUEUE_NAME, DEFAULT_STORY_QUEUE_NAME } from '../queue/bullmq.js';
import { logger } from '../utils/logger.js';
import { resolveAgentIdForStage } from './agentRegistry.js';
import { getControlTowerContext } from './context.js';
import { classifyControlTowerError } from './errorClassifier.js';
import { controlTowerBus } from './eventBus.js';
import { sanitizeForControlTower, sanitizeStringForControlTower } from './redactor.js';

export function mapSeriesStatusToRunStatus(status: string): AutomationRunStatus {
  const map: Record<string, AutomationRunStatus> = {
    researching: 'RUNNING',
    generating_bible: 'RUNNING',
    generating_characters: 'RUNNING',
    producing_episodes: 'RUNNING',
    qa_pending: 'RUNNING',
    uploading_youtube: 'RUNNING',
    awaiting_approval: 'WAITING_FOR_APPROVAL',
    partially_approved: 'WAITING_FOR_APPROVAL',
    approved: 'COMPLETED',
    scheduled: 'COMPLETED',
    partially_scheduled: 'WAITING_FOR_APPROVAL',
    published: 'COMPLETED',
    rejected: 'BLOCKED',
    regeneration_required: 'RETRYING',
    paused: 'PAUSED',
    failed: 'FAILED',
  };
  return map[status] ?? 'RUNNING';
}

export function mapLegacyJobStatusToRunStatus(status: string): AutomationRunStatus {
  const map: Record<string, AutomationRunStatus> = {
    queued: 'QUEUED',
    running: 'RUNNING',
    awaiting_approval: 'WAITING_FOR_APPROVAL',
    approved_ready_for_manual_publish: 'COMPLETED',
    completed: 'COMPLETED',
    rejected: 'BLOCKED',
    failed: 'FAILED',
    cancelled: 'CANCELLED',
    dead_letter: 'DEAD_LETTER',
  };
  return map[status] ?? 'QUEUED';
}

/**
 * Upserts a durable AutomationRun record without fabricating nonexistent runs.
 */
export async function upsertAutomationRun(params: {
  runId: string;
  parentRunId?: string;
  workflowId: string;
  workflowName: string;
  platform: string;
  triggerType: string;
  status: AutomationRunStatus;
  currentStage?: string;
  currentAction?: string;
  assignedAgentId?: string;
  totalStages?: number;
  completedStages?: number;
  actualCostUsd?: number;
  estimatedCostUsd?: number;
  sourceModel?: string;
  sourceRefId?: string;
  errorCountDelta?: number;
  lastError?: string;
  completedAt?: Date;
  metadata?: Record<string, unknown>;
}): Promise<IAutomationRun | null> {
  if (mongoose.connection.readyState !== 1) return null;

  const setFields: Record<string, unknown> = {
    workflowId: params.workflowId,
    workflowName: params.workflowName,
    platform: params.platform,
    status: params.status,
  };
  if (params.currentStage !== undefined) setFields.currentStage = params.currentStage;
  if (params.currentAction !== undefined) setFields.currentAction = params.currentAction;
  if (params.assignedAgentId !== undefined) setFields.assignedAgentId = params.assignedAgentId;
  if (params.completedStages !== undefined) setFields.completedStages = params.completedStages;
  if (params.totalStages !== undefined) setFields.totalStages = params.totalStages;
  if (params.actualCostUsd !== undefined) setFields.actualCostUsd = params.actualCostUsd;
  if (params.estimatedCostUsd !== undefined) setFields.estimatedCostUsd = params.estimatedCostUsd;
  if (params.lastError !== undefined) setFields.lastError = params.lastError;
  if (params.completedAt !== undefined) setFields.completedAt = params.completedAt;
  if (params.metadata !== undefined) setFields.metadata = sanitizeForControlTower(params.metadata);

  const doc = await AutomationRunModel.findOneAndUpdate(
    { runId: params.runId },
    {
      $setOnInsert: {
        runId: params.runId,
        parentRunId: params.parentRunId,
        triggerType: params.triggerType,
        startedAt: new Date(),
        correlationId: params.parentRunId ?? params.runId,
        sourceModel: params.sourceModel,
        sourceRefId: params.sourceRefId,
        childRunIds: [],
      },
      $set: setFields,
      ...(params.errorCountDelta ? { $inc: { errorCount: params.errorCountDelta } } : {}),
    },
    { upsert: true, returnDocument: 'after' }
  );

  if (params.parentRunId && doc) {
    await AutomationRunModel.updateOne(
      { runId: params.parentRunId },
      { $addToSet: { childRunIds: params.runId } }
    ).catch(() => undefined);
  }

  return doc;
}

/**
 * Syncs existing StorySeries and legacy Job records into AutomationRun documents idempotently
 * so Overview / Live Execution / Run Inspector reflect all existing MongoDB executions.
 */
export async function syncExistingRunsToControlTower(): Promise<void> {
  if (mongoose.connection.readyState !== 1) return;

  const [seriesList, jobs] = await Promise.all([
    StorySeriesModel.find({}).sort({ createdAt: -1 }).limit(30).lean(),
    JobModel.find({}).sort({ createdAt: -1 }).limit(30).lean(),
  ]);

  for (const s of seriesList) {
    const status = mapSeriesStatusToRunStatus(s.productionStatus);
    await AutomationRunModel.updateOne(
      { runId: s.seriesId },
      {
        $setOnInsert: {
          runId: s.seriesId,
          workflowId: 'animated_story_series',
          workflowName: 'AI Animated Story Series (5-Episode)',
          platform: 'youtube',
          triggerType: s.mode === 'live' ? 'scheduled' : 'manual',
          startedAt: s.createdAt,
          correlationId: s.seriesId,
          sourceModel: 'StorySeries',
          sourceRefId: String(s._id),
          totalStages: 29,
          currentStage: s.productionStatus,
          currentAction: s.title || s.englishTitle,
          childRunIds: [],
        },
        $set: {
          status,
          actualCostUsd: s.totalActualCost ?? 0,
          estimatedCostUsd: s.totalEstimatedCost ?? 0,
          lastError: s.lastError,
          ...(status === 'COMPLETED' || status === 'FAILED' ? { completedAt: s.updatedAt } : {}),
        },
      },
      { upsert: true }
    );
  }

  for (const j of jobs) {
    const status = mapLegacyJobStatusToRunStatus(j.status);
    await AutomationRunModel.updateOne(
      { runId: j.runId },
      {
        $setOnInsert: {
          runId: j.runId,
          workflowId: 'legacy_shorts_factory',
          workflowName: 'AI YouTube Shorts Factory',
          platform: 'youtube',
          triggerType: 'manual',
          startedAt: j.createdAt,
          correlationId: j.runId,
          sourceModel: 'Job',
          sourceRefId: String(j._id),
          totalStages: 9,
          childRunIds: [],
        },
        $set: {
          status,
          currentStage: j.currentStage,
          currentAction: j.topicSnapshot?.topic ?? j.runId,
          actualCostUsd: j.totalCostUsd ?? 0,
          estimatedCostUsd: j.totalCostUsd ?? 0,
          lastError: j.lastError,
          ...(status === 'COMPLETED' || status === 'FAILED' ? { completedAt: j.updatedAt } : {}),
        },
      },
      { upsert: true }
    );
  }
}

/**
 * Records a worker heartbeat with real process/OS telemetry (CPU load, RSS MB, active runs).
 */
export async function recordWorkerHeartbeat(params: {
  workerId: string;
  role: string;
  queueName: string;
  activeRunIds: string[];
}): Promise<void> {
  if (mongoose.connection.readyState !== 1) return;
  const memMb = Math.round(process.memoryUsage().rss / (1024 * 1024));
  const load = Number((os.loadavg()[0] ?? 0).toFixed(2));
  await SystemHeartbeatModel.updateOne(
    { workerId: params.workerId },
    {
      $set: {
        role: params.role,
        queueName: params.queueName,
        hostname: os.hostname(),
        pid: process.pid,
        cpuLoad: load,
        memoryMb: memMb,
        activeRunIds: params.activeRunIds,
        lastHeartbeatAt: new Date(),
        status: 'online',
      },
    },
    { upsert: true }
  ).catch(() => undefined);
}

/**
 * Records a sanitized tool or provider API call and emits a real-time Control Tower event.
 */
export async function recordToolCallEvent(params: {
  runId: string;
  parentRunId?: string;
  workflowId?: string;
  agentId: string;
  stageId?: string;
  provider: string;
  modelName?: string;
  toolName: string;
  sanitizedPrompt?: string;
  sanitizedInput?: Record<string, unknown>;
  sanitizedOutput?: Record<string, unknown>;
  inputSummary?: string;
  outputSummary?: string;
  responseMetadata?: Record<string, unknown>;
  artifactKeys?: string[];
  startedAt?: Date;
  completedAt?: Date;
  durationMs: number;
  usage?: Record<string, unknown>;
  costUsd?: number | null;
  costAvailable?: boolean;
  status: 'completed' | 'failed';
  error?: unknown;
  retryAttempt?: number;
}): Promise<string> {
  const callId = `tc_${Date.now()}_${randomUUID().slice(0, 8)}`;
  const classified = params.error ? classifyControlTowerError(params.error) : null;
  const completedAt = params.completedAt ?? new Date();
  const startedAt = params.startedAt ?? new Date(completedAt.getTime() - Math.max(0, params.durationMs));
  const costAvailable =
    params.costAvailable ?? (params.costUsd !== undefined && params.costUsd !== null);
  const costUsd = costAvailable ? (params.costUsd ?? 0) : null;
  const inSummary = params.inputSummary
    ? sanitizeStringForControlTower(params.inputSummary, 400)
    : undefined;
  const outSummary = params.outputSummary
    ? sanitizeStringForControlTower(params.outputSummary, 400)
    : `${params.provider}/${params.toolName} (${params.durationMs}ms)`;

  if (mongoose.connection.readyState === 1) {
    await ToolCallRecordModel.create({
      callId,
      runId: params.runId,
      parentRunId: params.parentRunId,
      workflowId: params.workflowId,
      agentId: params.agentId,
      stageId: params.stageId,
      provider: params.provider,
      modelName: params.modelName,
      toolName: params.toolName,
      sanitizedPrompt: params.sanitizedPrompt
        ? sanitizeForControlTower(params.sanitizedPrompt)
        : undefined,
      sanitizedInput: params.sanitizedInput
        ? sanitizeForControlTower(params.sanitizedInput)
        : undefined,
      sanitizedOutput: params.sanitizedOutput
        ? sanitizeForControlTower(params.sanitizedOutput)
        : undefined,
      inputSummary: inSummary,
      outputSummary: outSummary,
      responseMetadata: params.responseMetadata
        ? sanitizeForControlTower(params.responseMetadata)
        : undefined,
      artifactKeys: params.artifactKeys ?? [],
      startedAt,
      completedAt,
      durationMs: params.durationMs,
      usage: params.usage ? sanitizeForControlTower(params.usage) : undefined,
      costUsd,
      costAvailable,
      status: params.status,
      errorClassification: classified?.classification,
      errorMessage: classified?.sanitizedMessage,
      retryAttempt: params.retryAttempt ?? 0,
    }).catch((err) => {
      logger.warn({ err: String(err), callId }, 'Failed to save ToolCallRecord');
    });
  }

  await controlTowerBus.publish({
    eventType: params.status === 'failed' ? 'tool.failed' : 'tool.completed',
    severity: params.status === 'failed' ? 'ERROR' : 'INFO',
    runId: params.runId,
    parentRunId: params.parentRunId,
    workflowId: params.workflowId,
    agentId: params.agentId,
    stageId: params.stageId,
    toolCallId: callId,
    provider: params.provider,
    modelName: params.modelName,
    durationMs: params.durationMs,
    status: params.status,
    retryAttempt: params.retryAttempt,
    inputSummary: inSummary,
    outputSummary: outSummary,
    b2ArtifactKey: params.artifactKeys?.[0],
    costUsd: costUsd ?? undefined,
    usage: {
      ...(params.usage ?? {}),
      costAvailable,
      startedAt: startedAt.toISOString(),
      completedAt: completedAt.toISOString(),
    },
    errorClassification: classified?.classification,
    errorMessage: classified?.sanitizedMessage,
    recoverySuggestion: classified?.recoverySuggestion,
  } as Parameters<typeof controlTowerBus.publish>[0]);

  return callId;
}

/**
 * Convenience boundary wrapper that attributes a provider or infrastructure call
 * directly to the active AsyncLocalStorage Control Tower context when present.
 */
export async function recordActiveBoundaryCall(params: {
  provider: string;
  modelName?: string;
  toolName: string;
  agentIdOverride?: string;
  stageIdOverride?: string;
  startedAt: Date;
  completedAt?: Date;
  status: 'completed' | 'failed';
  inputSummary?: string;
  outputSummary?: string;
  sanitizedInput?: Record<string, unknown>;
  sanitizedOutput?: Record<string, unknown>;
  responseMetadata?: Record<string, unknown>;
  artifactKeys?: string[];
  usage?: Record<string, unknown>;
  costUsd?: number | null;
  costAvailable?: boolean;
  error?: unknown;
  retryAttempt?: number;
}): Promise<string | null> {
  const ctx = getControlTowerContext();
  if (!ctx) return null;
  const completedAt = params.completedAt ?? new Date();
  const durationMs = Math.max(0, completedAt.getTime() - params.startedAt.getTime());

  return recordToolCallEvent({
    runId: ctx.runId,
    parentRunId: ctx.parentRunId,
    workflowId: ctx.workflowId,
    agentId: params.agentIdOverride ?? ctx.agentId,
    stageId: params.stageIdOverride ?? ctx.stageId,
    provider: params.provider,
    modelName: params.modelName,
    toolName: params.toolName,
    inputSummary: params.inputSummary,
    outputSummary: params.outputSummary,
    sanitizedInput: params.sanitizedInput,
    sanitizedOutput: params.sanitizedOutput,
    responseMetadata: params.responseMetadata,
    artifactKeys: params.artifactKeys,
    startedAt: params.startedAt,
    completedAt,
    durationMs,
    usage: params.usage,
    costUsd: params.costUsd,
    costAvailable: params.costAvailable,
    status: params.status,
    error: params.error,
    retryAttempt: params.retryAttempt,
  });
}

export function describeStageAction(
  stageName: string,
  workUnitKey: string,
  phase: 'started' | 'completed' | 'failed' | 'duplicate_ignored'
): string {
  const labels: Record<string, string> = {
    story_research: 'Discovering live trend signals (Tavily, GDELT, HN)',
    research: 'Researching trending topic & sources',
    trend_analysis: 'Scoring 8 story concepts & selecting strongest arc',
    story_bible: 'Writing Story Bible, characters & visual style lock',
    fact_check: 'Verifying originality, anti-copy & policy safety',
    story_qa: 'Verifying story safety & continuity rules',
    character_refs: 'Generating consistent character portrait sheets',
    episode_scene_plan: `Writing Hindi screenplay & scene breakdown (${workUnitKey})`,
    script: 'Generating script & opening hooks',
    storyboard: 'Planning visual scenes & camera movements',
    episode_images: `Generating scene backgrounds & character compositing (${workUnitKey})`,
    visual_scene: `Generating visual assets (${workUnitKey})`,
    episode_audio: `Synthesizing Hindi narration, dialogue & SFX (${workUnitKey})`,
    voice_scene: `Synthesizing voice narration (${workUnitKey})`,
    episode_animation: `Composing 2.5D parallax & Bang Motion clips (${workUnitKey})`,
    scene_compile: `Animating visual scenes (${workUnitKey})`,
    episode_render: `Encoding 1080x1920 MP4 + subtitles & B2 upload (${workUnitKey})`,
    render: 'Rendering vertical 1080x1920 MP4 + B2 upload',
    upload: 'Uploading video assets to private cloud storage',
    episode_qa: `Running FFprobe, visual avatar & audio QA (${workUnitKey})`,
    series_continuity_qa: 'Running cross-episode continuity QA',
    qa: 'Running technical & creative QA gates',
    telegram_dispatch: 'Sending preview video to admin Telegram for approval',
    telegram_approval: 'Waiting for admin Telegram approval',
    youtube_upload: `Uploading approved video privately to YouTube (${workUnitKey})`,
  };
  const base = labels[stageName] ?? `${stageName}:${workUnitKey}`;
  if (phase === 'failed') return `Failed: ${base}`;
  if (phase === 'completed') return `Completed: ${base}`;
  if (phase === 'duplicate_ignored') return `Skipped duplicate: ${base}`;
  return base;
}

/**
 * Emits stage lifecycle telemetry and updates AutomationRun live cursor.
 */
export async function emitStageLifecycleEvent(params: {
  runId: string;
  parentRunId?: string;
  workflowId: string;
  workflowName: string;
  stageName: string;
  workUnitKey: string;
  workerId: string;
  phase: 'started' | 'completed' | 'failed' | 'duplicate_ignored';
  attempt?: number;
  durationMs?: number;
  error?: unknown;
  artifactRefs?: Record<string, unknown>;
}): Promise<void> {
  const agentId = resolveAgentIdForStage(params.stageName);
  const classified = params.error ? classifyControlTowerError(params.error) : null;
  const humanAction = describeStageAction(params.stageName, params.workUnitKey, params.phase);

  const nextRunStatus =
    params.phase === 'failed'
      ? 'RETRYING'
      : params.phase === 'completed' && ['telegram_dispatch', 'telegram_approval'].includes(params.stageName)
        ? 'WAITING_FOR_APPROVAL'
        : params.phase === 'completed' &&
            ((params.workflowId === 'animated_story_episode' && params.stageName === 'episode_qa') ||
              params.stageName === 'youtube_upload')
          ? 'COMPLETED'
          : 'RUNNING';

  await upsertAutomationRun({
    runId: params.runId,
    parentRunId: params.parentRunId,
    workflowId: params.workflowId,
    workflowName: params.workflowName,
    platform: 'youtube',
    triggerType: 'worker',
    status: nextRunStatus,
    currentStage: params.stageName,
    currentAction: humanAction,
    assignedAgentId: agentId,
    ...(nextRunStatus === 'COMPLETED' ? { completedAt: new Date() } : {}),
    ...(params.phase === 'failed'
      ? { errorCountDelta: 1, lastError: classified?.sanitizedMessage }
      : {}),
  }).catch(() => undefined);

  await controlTowerBus.publish({
    eventType: `stage.${params.phase}`,
    severity:
      params.phase === 'failed'
        ? 'ERROR'
        : params.phase === 'duplicate_ignored'
          ? 'WARN'
          : 'INFO',
    runId: params.runId,
    parentRunId: params.parentRunId,
    workflowId: params.workflowId,
    agentId,
    stageId: `${params.stageName}:${params.workUnitKey}`,
    workerId: params.workerId,
    durationMs: params.durationMs,
    status: params.phase,
    retryAttempt: params.attempt,
    outputSummary: humanAction,
    sanitizedPayload: params.artifactRefs ? sanitizeForControlTower(params.artifactRefs) : undefined,
    errorClassification: classified?.classification,
    errorMessage: classified?.sanitizedMessage,
    recoverySuggestion: classified?.recoverySuggestion,
  });
}

/**
 * Records an immutable administrative or operator audit event.
 */
export async function recordAuditEvent(params: {
  actor: string;
  action: string;
  targetType: string;
  targetId: string;
  previousState?: Record<string, unknown>;
  newState?: Record<string, unknown>;
  reason?: string;
  ip?: string;
  correlationId?: string;
}): Promise<void> {
  if (mongoose.connection.readyState !== 1) return;
  const auditId = `aud_${Date.now()}_${randomUUID().slice(0, 8)}`;
  await AuditEventModel.create({
    auditId,
    actor: params.actor,
    action: params.action,
    targetType: params.targetType,
    targetId: params.targetId,
    previousState: params.previousState ? sanitizeForControlTower(params.previousState) : undefined,
    newState: params.newState ? sanitizeForControlTower(params.newState) : undefined,
    reason: params.reason,
    ip: params.ip,
    correlationId: params.correlationId,
  });

  await controlTowerBus
    .publish({
      eventType: `audit.${params.action}`,
      severity: params.action.includes('emergency_stop') ? 'FATAL' : 'WARN',
      runId: params.targetType === 'run' ? params.targetId : 'system',
      outputSummary: `${params.actor} executed ${params.action} on ${params.targetType}:${params.targetId}`,
      sanitizedPayload: {
        actor: params.actor,
        reason: params.reason,
      },
      persist: false,
    })
    .catch(() => undefined);
}

/**
 * Bridges real BullMQ QueueEvents for both Shorts and Story queues onto ControlTowerEventBus.
 */
export function attachBullMqControlTowerTelemetry(redisConnection: Redis): {
  close: () => Promise<void>;
} {
  const queues = [
    { name: DEFAULT_STORY_QUEUE_NAME, workflowId: 'animated_story_series' },
    { name: DEFAULT_STAGE_QUEUE_NAME, workflowId: 'legacy_shorts_factory' },
  ];

  const listeners = queues.map(({ name, workflowId }) => {
    const qe = new QueueEvents(name, { connection: redisConnection.duplicate() });
    qe.on('active', ({ jobId }) => {
      void controlTowerBus.publish({
        eventType: 'bullmq.job.active',
        severity: 'INFO',
        runId: String(jobId),
        workflowId,
        status: 'RUNNING',
        outputSummary: `BullMQ job ${jobId} active on ${name}`,
        persist: false,
      });
    });
    qe.on('completed', ({ jobId }) => {
      void controlTowerBus.publish({
        eventType: 'bullmq.job.completed',
        severity: 'INFO',
        runId: String(jobId),
        workflowId,
        status: 'COMPLETED',
        outputSummary: `BullMQ job ${jobId} completed on ${name}`,
        persist: false,
      });
    });
    qe.on('failed', ({ jobId, failedReason }) => {
      const classified = classifyControlTowerError(failedReason);
      void controlTowerBus.publish({
        eventType: 'bullmq.job.failed',
        severity: 'ERROR',
        runId: String(jobId),
        workflowId,
        status: 'FAILED',
        errorClassification: classified.classification,
        errorMessage: classified.sanitizedMessage,
        recoverySuggestion: classified.recoverySuggestion,
        persist: false,
      });
    });
    qe.on('stalled', ({ jobId }) => {
      void controlTowerBus.publish({
        eventType: 'bullmq.job.stalled',
        severity: 'WARN',
        runId: String(jobId),
        workflowId,
        status: 'RETRYING',
        errorClassification: 'WORKER_CRASHED',
        errorMessage: `BullMQ job ${jobId} stalled in queue ${name}`,
      });
    });
    return qe;
  });

  return {
    close: async () => {
      await Promise.all(listeners.map((qe) => qe.close().catch(() => undefined)));
    },
  };
}
