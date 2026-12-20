import { AppEnv } from '../config/env.js';
import {
  AgentDefinitionModel,
  ExecutionEventModel,
  ProviderUsageLogModel,
  StoryEpisodeModel,
  StoryStageRunModel,
  TelegramApprovalModel,
  ToolCallRecordModel,
  WorkflowStageRunModel,
} from '../db/models/index.js';
import { DEFAULT_STAGE_QUEUE_NAME, DEFAULT_STORY_QUEUE_NAME } from '../queue/bullmq.js';

export type OfficeDepartmentId = 'research' | 'creative' | 'production' | 'distribution' | 'operations';

export const OFFICE_DEPARTMENTS: Array<{
  id: OfficeDepartmentId;
  name: string;
  subtitle: string;
}> = [
  { id: 'research', name: 'Research Department', subtitle: 'Trend Discovery, Analysis & Fact Verification' },
  { id: 'creative', name: 'Creative Department', subtitle: 'Story Bible, Scripts & Character Design' },
  { id: 'production', name: 'Media Production Department', subtitle: 'Image Gen, Hindi TTS, 2.5D Animation, Render & QA' },
  { id: 'distribution', name: 'Distribution Department', subtitle: 'Telegram Gate, YouTube, LinkedIn & Social' },
  { id: 'operations', name: 'Operations Department', subtitle: 'Monitoring, Scheduling, Error Recovery & Security' },
];

/**
 * Deterministically assigns any registered or future agent to a 3D Virtual Office department.
 */
export function resolveDepartmentForAgent(agent: {
  agentId: string;
  role?: string;
  platform?: string;
}): OfficeDepartmentId {
  const id = agent.agentId.toLowerCase();
  const role = (agent.role ?? '').toLowerCase();
  const plat = (agent.platform ?? '').toLowerCase();

  if (id.includes('trend') || id.includes('research') || id.includes('fact') || role.includes('research') || role.includes('scoring')) {
    return 'research';
  }
  if (id.includes('story') || id.includes('script') || id.includes('character') || role.includes('narrative') || role.includes('character')) {
    return 'creative';
  }
  if (
    id.includes('image') ||
    id.includes('tts') ||
    id.includes('voice') ||
    id.includes('animation') ||
    id.includes('render') ||
    id.includes('qa') ||
    role.includes('visual') ||
    role.includes('audio') ||
    role.includes('encoder')
  ) {
    return 'production';
  }
  if (
    id.includes('telegram') ||
    id.includes('youtube') ||
    id.includes('linkedin') ||
    id.includes('instagram') ||
    id.includes('email') ||
    ['linkedin', 'instagram', 'email', 'telegram'].includes(plat) ||
    role.includes('publisher') ||
    role.includes('gatekeeper')
  ) {
    return 'distribution';
  }
  return 'operations';
}

export interface CanonicalAgentSeed {
  agentId: string;
  name: string;
  description: string;
  role: string;
  platform: string;
  workflowKey: string;
  stageNames: string[];
  provider: string;
  modelName: string;
  queueName: string;
  permissions: string[];
  concurrency: number;
  timeoutMs: number;
  maxRetries: number;
  costLimitUsd: number;
  parentAgentId?: string;
}

export type PlainAgentDefinition = CanonicalAgentSeed & {
  _id?: unknown;
  configVersion: number;
  enabled: boolean;
  paused: boolean;
  updatedBy?: string;
  createdAt?: Date;
  updatedAt?: Date;
};

export function buildCanonicalAgentSeeds(env: AppEnv): CanonicalAgentSeed[] {
  const imageModel =
    env.IMAGE_GEN_PROVIDER === 'cloudflare'
      ? env.CLOUDFLARE_IMAGE_MODEL
      : env.IMAGE_GEN_PROVIDER === 'gemini_image'
        ? 'gemini-2.5-flash-image'
        : 'fal-ai/flux-pro';

  const ttsModel = env.TTS_PROVIDER === 'gemini_tts' ? env.GEMINI_TTS_MODEL : env.KOKORO_MODEL_ID;

  return [
    {
      agentId: 'trend_research_agent',
      name: 'Trend Research Agent',
      description: 'Discovers live trending themes across configured research adapters.',
      role: 'Discovery & Grounding',
      platform: 'youtube',
      workflowKey: 'animated_story_series',
      stageNames: ['story_research', 'research'],
      provider: 'tavily',
      modelName: 'tavily-search',
      queueName: DEFAULT_STORY_QUEUE_NAME,
      permissions: ['read:trends', 'net:search'],
      concurrency: 1,
      timeoutMs: 90_000,
      maxRetries: 3,
      costLimitUsd: 0.25,
    },
    {
      agentId: 'trend_analysis_agent',
      name: 'Trend Analysis Agent',
      description: 'Scores candidates on hook potential, emotional appeal, and 5-episode arc viability.',
      role: 'Concept Scoring & Selection',
      platform: 'youtube',
      workflowKey: 'animated_story_series',
      stageNames: ['trend_analysis'],
      provider: 'gemini',
      modelName: env.GEMINI_MODEL,
      queueName: DEFAULT_STORY_QUEUE_NAME,
      permissions: ['read:trends', 'write:story_series'],
      concurrency: 1,
      timeoutMs: 90_000,
      maxRetries: 2,
      costLimitUsd: 0.25,
      parentAgentId: 'trend_research_agent',
    },
    {
      agentId: 'story_writer_agent',
      name: 'Story Writer Agent',
      description: 'Generates Story Bible, character definitions, and connected 5-episode Hindi scripts.',
      role: 'Narrative Architect',
      platform: 'youtube',
      workflowKey: 'animated_story_series',
      stageNames: ['story_bible', 'episode_scene_plan', 'script'],
      provider: 'gemini',
      modelName: env.GEMINI_MODEL,
      queueName: DEFAULT_STORY_QUEUE_NAME,
      permissions: ['read:story_series', 'write:scripts'],
      concurrency: env.STORY_WORKER_CONCURRENCY,
      timeoutMs: 120_000,
      maxRetries: 3,
      costLimitUsd: 0.5,
      parentAgentId: 'trend_analysis_agent',
    },
    {
      agentId: 'fact_checking_agent',
      name: 'Fact Checking Agent',
      description: 'Cross-checks claims against verified sources and prevents hallucinated allegations.',
      role: 'Verification & Policy Gate',
      platform: 'youtube',
      workflowKey: 'legacy_shorts_factory',
      stageNames: ['fact_check', 'story_qa'],
      provider: 'gemini',
      modelName: env.GEMINI_MODEL,
      queueName: DEFAULT_STAGE_QUEUE_NAME,
      permissions: ['read:scripts', 'write:fact_check'],
      concurrency: 2,
      timeoutMs: 90_000,
      maxRetries: 2,
      costLimitUsd: 0.25,
      parentAgentId: 'story_writer_agent',
    },
    {
      agentId: 'character_asset_agent',
      name: 'Character Asset Agent',
      description: 'Generates reusable character reference portraits and visual style locks.',
      role: 'Character Reference Designer',
      platform: 'youtube',
      workflowKey: 'animated_story_series',
      stageNames: ['character_refs'],
      provider: env.IMAGE_GEN_PROVIDER,
      modelName: imageModel,
      queueName: DEFAULT_STORY_QUEUE_NAME,
      permissions: ['write:character_assets', 'write:storage'],
      concurrency: env.STORY_IMAGE_CONCURRENCY,
      timeoutMs: 180_000,
      maxRetries: 3,
      costLimitUsd: 1.0,
      parentAgentId: 'story_writer_agent',
    },
    {
      agentId: 'image_generation_agent',
      name: 'Image Generation Agent',
      description: 'Generates scene backgrounds and character artwork using configured image providers.',
      role: 'Visual Scene Artist',
      platform: 'youtube',
      workflowKey: 'animated_story_series',
      stageNames: ['episode_images', 'visual_scene'],
      provider: env.IMAGE_GEN_PROVIDER,
      modelName: imageModel,
      queueName: DEFAULT_STORY_QUEUE_NAME,
      permissions: ['write:media_assets', 'write:storage'],
      concurrency: env.STORY_IMAGE_CONCURRENCY,
      timeoutMs: 180_000,
      maxRetries: 3,
      costLimitUsd: 1.5,
      parentAgentId: 'character_asset_agent',
    },
    {
      agentId: 'hindi_tts_agent',
      name: 'Hindi TTS Agent',
      description: 'Generates natural Hindi Devanagari speech narration, character dialogues, and timed cues.',
      role: 'Voice & Audio Director',
      platform: 'youtube',
      workflowKey: 'animated_story_series',
      stageNames: ['episode_audio', 'voice_scene'],
      provider: env.TTS_PROVIDER,
      modelName: ttsModel,
      queueName: DEFAULT_STORY_QUEUE_NAME,
      permissions: ['write:audio_assets', 'write:storage'],
      concurrency: 1,
      timeoutMs: 180_000,
      maxRetries: 2,
      costLimitUsd: 0.75,
      parentAgentId: 'story_writer_agent',
    },
    {
      agentId: 'animation_agent',
      name: 'Animation Agent',
      description: 'Applies 2.5D layered depth, parallax motion, camera movement, and atmospheric overlays.',
      role: '2.5D Motion & Compositing',
      platform: 'youtube',
      workflowKey: 'animated_story_series',
      stageNames: ['episode_animation', 'scene_compile'],
      provider: 'bang_motion_ffmpeg',
      modelName: 'ffmpeg-2.5d-parallax',
      queueName: DEFAULT_STORY_QUEUE_NAME,
      permissions: ['read:media_assets', 'write:animation_clips'],
      concurrency: env.STORY_FFMPEG_CONCURRENCY,
      timeoutMs: 240_000,
      maxRetries: 2,
      costLimitUsd: 0.25,
      parentAgentId: 'image_generation_agent',
    },
    {
      agentId: 'rendering_agent',
      name: 'Rendering Agent',
      description: 'Assembles 1080x1920 30FPS vertical videos with synchronized Hindi subtitles, SFX, and BGM.',
      role: 'Final Video Encoder',
      platform: 'youtube',
      workflowKey: 'animated_story_series',
      stageNames: ['episode_render', 'render', 'upload'],
      provider: 'ffmpeg',
      modelName: 'libx264-aac',
      queueName: DEFAULT_STORY_QUEUE_NAME,
      permissions: ['read:animation_clips', 'write:renders', 'write:storage'],
      concurrency: env.STORY_FFMPEG_CONCURRENCY,
      timeoutMs: 300_000,
      maxRetries: 2,
      costLimitUsd: 0.25,
      parentAgentId: 'animation_agent',
    },
    {
      agentId: 'qa_agent',
      name: 'QA Agent',
      description: 'Runs FFprobe technical checks, multimodal vision Creative QA, audio checks, and continuity QA.',
      role: 'Technical, Creative & Story QA',
      platform: 'youtube',
      workflowKey: 'animated_story_series',
      stageNames: ['episode_qa', 'series_continuity_qa', 'qa'],
      provider: 'gemini',
      modelName: env.GEMINI_MODEL,
      queueName: DEFAULT_STORY_QUEUE_NAME,
      permissions: ['read:renders', 'write:qa_reports'],
      concurrency: 2,
      timeoutMs: 120_000,
      maxRetries: 2,
      costLimitUsd: 0.35,
      parentAgentId: 'rendering_agent',
    },
    {
      agentId: 'telegram_approval_agent',
      name: 'Telegram Approval Agent',
      description: 'Dispatches episode/video previews to the single private admin Telegram chat for human sign-off.',
      role: 'Human-in-the-Loop Gatekeeper',
      platform: 'youtube',
      workflowKey: 'animated_story_series',
      stageNames: ['telegram_dispatch', 'telegram_approval'],
      provider: 'telegram',
      modelName: 'bot-api-v7',
      queueName: DEFAULT_STORY_QUEUE_NAME,
      permissions: ['send:telegram_admin', 'read:presigned_preview'],
      concurrency: 1,
      timeoutMs: 60_000,
      maxRetries: 3,
      costLimitUsd: 0,
      parentAgentId: 'qa_agent',
    },
    {
      agentId: 'youtube_upload_agent',
      name: 'YouTube Upload Agent',
      description: 'Uploads ONLY human-approved episodes privately and schedules daily release timestamps.',
      role: 'Protected External Publisher',
      platform: 'youtube',
      workflowKey: 'animated_story_series',
      stageNames: ['youtube_upload'],
      provider: 'youtube',
      modelName: 'data-api-v3',
      queueName: DEFAULT_STORY_QUEUE_NAME,
      permissions: ['upload:youtube_private_only'],
      concurrency: 1,
      timeoutMs: 300_000,
      maxRetries: 2,
      costLimitUsd: 0,
      parentAgentId: 'telegram_approval_agent',
    },
  ];
}

/**
 * Ensures canonical codebase agents exist in MongoDB without overwriting operator runtime overrides.
 */
export async function syncCanonicalAgents(env: AppEnv): Promise<PlainAgentDefinition[]> {
  const seeds = buildCanonicalAgentSeeds(env);
  for (const seed of seeds) {
    const syncProviderModel = ['character_asset_agent', 'image_generation_agent', 'hindi_tts_agent'].includes(
      seed.agentId
    );
    await AgentDefinitionModel.updateOne(
      { agentId: seed.agentId },
      {
        $setOnInsert: {
          agentId: seed.agentId,
          name: seed.name,
          description: seed.description,
          role: seed.role,
          platform: seed.platform,
          workflowKey: seed.workflowKey,
          stageNames: seed.stageNames,
          ...(syncProviderModel ? {} : { provider: seed.provider, modelName: seed.modelName }),
          configVersion: 1,
          enabled: true,
          paused: false,
          queueName: seed.queueName,
          permissions: seed.permissions,
          concurrency: seed.concurrency,
          timeoutMs: seed.timeoutMs,
          maxRetries: seed.maxRetries,
          costLimitUsd: seed.costLimitUsd,
          parentAgentId: seed.parentAgentId,
        },
        ...(syncProviderModel
          ? {
              $set: {
                provider: seed.provider,
                modelName: seed.modelName,
              },
            }
          : {}),
      },
      { upsert: true }
    );
  }
  return AgentDefinitionModel.find({}).sort({ agentId: 1 }).lean() as unknown as Promise<PlainAgentDefinition[]>;
}

/**
 * Maps any internal pipeline/story stage name to its responsible canonical Agent ID.
 */
export function resolveAgentIdForStage(stageName: string): string {
  const map: Record<string, string> = {
    story_research: 'trend_research_agent',
    trend_research: 'trend_research_agent',
    research: 'trend_research_agent',
    trend_analysis: 'trend_analysis_agent',
    story_bible: 'story_writer_agent',
    episode_scene_plan: 'story_writer_agent',
    episode_scenes: 'story_writer_agent',
    script: 'story_writer_agent',
    storyboard: 'story_writer_agent',
    fact_check: 'fact_checking_agent',
    story_qa: 'fact_checking_agent',
    character_refs: 'character_asset_agent',
    character_references: 'character_asset_agent',
    episode_images: 'image_generation_agent',
    visual_scene: 'image_generation_agent',
    episode_audio: 'hindi_tts_agent',
    voice_scene: 'hindi_tts_agent',
    episode_animation: 'animation_agent',
    scene_compile: 'animation_agent',
    episode_render: 'rendering_agent',
    render: 'rendering_agent',
    upload: 'rendering_agent',
    episode_qa: 'qa_agent',
    series_continuity_qa: 'qa_agent',
    series_qa: 'qa_agent',
    qa: 'qa_agent',
    telegram_dispatch: 'telegram_approval_agent',
    telegram_approval: 'telegram_approval_agent',
    youtube_upload: 'youtube_upload_agent',
  };
  return map[stageName] ?? 'story_writer_agent';
}

export interface AgentReliabilityReport {
  score: number | null;
  confidence: 'insufficient_data' | 'low' | 'medium' | 'high';
  sampleSize: number;
  evaluationPeriodDays: number;
  methodology: string;
  distinctMetrics: {
    apiRequestSuccessRate: number | null;
    workflowStageCompletionRate: number | null;
    qaApprovedRate: number | null;
    userApprovedRate: number | null;
    retryRate: number | null;
  };
}

export interface EnrichedAgentProfile extends PlainAgentDefinition {
  metrics: {
    totalExecutions: number;
    successfulExecutions: number;
    failedExecutions: number;
    runningExecutions: number;
    successRate: number | null;
    avgLatencyMs: number | null;
    p50LatencyMs: number | null;
    p95LatencyMs: number | null;
    retryRate: number | null;
    errorRate: number | null;
    apiRequests: number;
    inputUnits: number;
    outputUnits: number;
    actualCostUsd: number;
    lastExecutedAt: Date | null;
    lastSuccessfulAt: Date | null;
    lastError: string | null;
  };
  reliability: AgentReliabilityReport;
}

function percentile(sortedNums: number[], p: number): number | null {
  if (sortedNums.length === 0) return null;
  const idx = Math.min(sortedNums.length - 1, Math.max(0, Math.ceil((p / 100) * sortedNums.length) - 1));
  return sortedNums[idx] ?? null;
}

/**
 * Computes real metrics & transparent reliability scores per agent from real DB records only.
 */
export async function buildEnrichedAgentProfiles(
  env: AppEnv,
  evaluationPeriodDays = 30
): Promise<EnrichedAgentProfile[]> {
  const agents = await syncCanonicalAgents(env);
  const cutoff = new Date(Date.now() - evaluationPeriodDays * 24 * 60 * 60 * 1000);

  const [storyStages, legacyStages, usageLogs, toolCalls, episodes, legacyApprovals, recentErrors] =
    await Promise.all([
      StoryStageRunModel.find({ createdAt: { $gte: cutoff } }).lean(),
      WorkflowStageRunModel.find({ createdAt: { $gte: cutoff } }).lean(),
      ProviderUsageLogModel.find({ recordedAt: { $gte: cutoff }, isMock: false }).lean(),
      ToolCallRecordModel.find({ createdAt: { $gte: cutoff } }).lean(),
      StoryEpisodeModel.find({ createdAt: { $gte: cutoff } })
        .select('approvalStatus technicalQa creativeQa')
        .lean(),
      TelegramApprovalModel.find({ createdAt: { $gte: cutoff } })
        .select('status qaPassed creativeQaPassed')
        .lean(),
      ExecutionEventModel.find({
        timestamp: { $gte: cutoff },
        severity: { $in: ['ERROR', 'FATAL'] },
      })
        .sort({ timestamp: -1 })
        .limit(200)
        .lean(),
    ]);

  // Global QA & User approval denominators from real items
  const qaKnownTotal = episodes.length + legacyApprovals.length;
  const qaPassedCount =
    episodes.filter((e) => (e.technicalQa as { passed?: boolean } | undefined)?.passed === true).length +
    legacyApprovals.filter((a) => a.qaPassed && a.creativeQaPassed).length;
  const qaApprovedRate = qaKnownTotal > 0 ? Number(((qaPassedCount / qaKnownTotal) * 100).toFixed(1)) : null;

  const decidedApprovals =
    episodes.filter((e) => ['approved', 'rejected'].includes(e.approvalStatus)).length +
    legacyApprovals.filter((a) => ['approved_ready_for_manual_publish', 'rejected'].includes(a.status)).length;
  const userApprovedCount =
    episodes.filter((e) => e.approvalStatus === 'approved').length +
    legacyApprovals.filter((a) => a.status === 'approved_ready_for_manual_publish').length;
  const userApprovedRate =
    decidedApprovals > 0 ? Number(((userApprovedCount / decidedApprovals) * 100).toFixed(1)) : null;

  return agents.map((agent) => {
    const stagesForAgent = [
      ...storyStages
        .filter((s) => resolveAgentIdForStage(s.stageName) === agent.agentId)
        .map((s) => ({
          status: s.status,
          attempt: s.attempt,
          startedAt: s.startedAt,
          completedAt: s.completedAt,
          createdAt: s.createdAt,
          lastError: s.errorMessage,
        })),
      ...legacyStages
        .filter((s) => resolveAgentIdForStage(s.stageName) === agent.agentId)
        .map((s) => ({
          status: s.status,
          attempt: s.attempt,
          startedAt: s.startedAt,
          completedAt: s.completedAt,
          createdAt: s.createdAt,
          lastError: s.errorMessage,
        })),
    ];

    const totalExecutions = stagesForAgent.length;
    const successfulExecutions = stagesForAgent.filter((s) => s.status === 'completed').length;
    const failedExecutions = stagesForAgent.filter(
      (s) => s.status === 'failed' || s.status === 'dead_letter'
    ).length;
    const runningExecutions = stagesForAgent.filter((s) => s.status === 'running').length;
    const retriedCount = stagesForAgent.filter((s) => (s.attempt ?? 0) > 1).length;

    const latencies = stagesForAgent
      .filter((s) => s.startedAt && s.completedAt)
      .map((s) => Math.max(0, new Date(s.completedAt!).getTime() - new Date(s.startedAt!).getTime()))
      .sort((a, b) => a - b);

    const avgLatencyMs =
      latencies.length > 0 ? Math.round(latencies.reduce((a, b) => a + b, 0) / latencies.length) : null;

    const agentUsage = usageLogs.filter((u) => resolveAgentIdForStage(u.stage) === agent.agentId);
    const agentToolCalls = toolCalls.filter((t) => t.agentId === agent.agentId);
    const apiRequests = agentToolCalls.length > 0 ? agentToolCalls.length : agentUsage.length;
    const apiSucceeded =
      agentToolCalls.length > 0
        ? agentToolCalls.filter((t) => t.status === 'completed').length
        : agentUsage.filter((u) => u.operation !== 'failed').length;

    const apiRequestSuccessRate =
      apiRequests > 0 ? Number(((apiSucceeded / apiRequests) * 100).toFixed(1)) : null;

    const actualCostUsd = Number(
      agentUsage.reduce((sum, u) => sum + (u.estimatedCostUsd ?? 0), 0).toFixed(6)
    );
    const inputUnits = agentUsage.reduce((sum, u) => sum + (u.inputUnits ?? 0), 0);
    const outputUnits = agentUsage.reduce((sum, u) => sum + (u.outputUnits ?? 0), 0);

    const terminalTotal = successfulExecutions + failedExecutions;
    const workflowStageCompletionRate =
      terminalTotal > 0 ? Number(((successfulExecutions / terminalTotal) * 100).toFixed(1)) : null;
    const retryRate =
      totalExecutions > 0 ? Number(((retriedCount / totalExecutions) * 100).toFixed(1)) : null;
    const errorRate =
      terminalTotal > 0 ? Number(((failedExecutions / terminalTotal) * 100).toFixed(1)) : null;

    const sortedExecTimes = stagesForAgent
      .map((s) => s.startedAt ?? s.createdAt)
      .filter(Boolean)
      .sort((a, b) => new Date(b).getTime() - new Date(a).getTime());
    const sortedSuccessTimes = stagesForAgent
      .filter((s) => s.status === 'completed' && s.completedAt)
      .map((s) => s.completedAt!)
      .sort((a, b) => new Date(b).getTime() - new Date(a).getTime());
    const latestAgentError =
      recentErrors.find((e) => e.agentId === agent.agentId)?.errorMessage ??
      stagesForAgent.find((s) => Boolean(s.lastError))?.lastError ??
      null;

    // Never claim perfection from small samples
    const sampleSize = terminalTotal;
    let confidence: AgentReliabilityReport['confidence'] = 'insufficient_data';
    if (sampleSize >= 20) confidence = 'high';
    else if (sampleSize >= 5) confidence = 'medium';
    else if (sampleSize >= 1) confidence = 'low';

    let score: number | null = null;
    if (sampleSize >= 3 && workflowStageCompletionRate !== null) {
      const retryPenalty = Math.min(20, (retryRate ?? 0) * 0.4);
      const qaComponent = qaApprovedRate ?? workflowStageCompletionRate;
      score = Number(
        Math.max(0, Math.min(100, workflowStageCompletionRate * 0.7 + qaComponent * 0.3 - retryPenalty)).toFixed(1)
      );
    }

    return {
      ...agent,
      metrics: {
        totalExecutions,
        successfulExecutions,
        failedExecutions,
        runningExecutions,
        successRate: workflowStageCompletionRate,
        avgLatencyMs,
        p50LatencyMs: percentile(latencies, 50),
        p95LatencyMs: percentile(latencies, 95),
        retryRate,
        errorRate,
        apiRequests,
        inputUnits,
        outputUnits,
        actualCostUsd,
        lastExecutedAt: sortedExecTimes[0] ?? null,
        lastSuccessfulAt: sortedSuccessTimes[0] ?? null,
        lastError: latestAgentError,
      },
      reliability: {
        score,
        confidence,
        sampleSize,
        evaluationPeriodDays,
        methodology:
          sampleSize < 3
            ? 'Minimum 3 completed/failed stage runs required before issuing a reliability score.'
            : '70% stage completion rate + 30% QA pass rate - retry penalty (0.4x retry%). Distinguishes API success, workflow completion, QA pass, and user approval.',
        distinctMetrics: {
          apiRequestSuccessRate,
          workflowStageCompletionRate,
          qaApprovedRate: agent.agentId === 'qa_agent' || agent.workflowKey === 'animated_story_series' ? qaApprovedRate : null,
          userApprovedRate:
            agent.agentId === 'telegram_approval_agent' || agent.agentId === 'youtube_upload_agent'
              ? userApprovedRate
              : null,
          retryRate,
        },
      },
    };
  });
}
