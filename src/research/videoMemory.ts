import { Types } from 'mongoose';
import {
  IVideoLearning,
  JobModel,
  SceneModel,
  ScriptModel,
  TopicModel,
  VideoLearningModel,
  VideoVersionModel,
  WorkflowStageRunModel,
} from '../db/models/index.js';
import { QAReport, ScriptDocument } from '../types/pipeline.js';

export interface PriorVideoLearningsContext {
  learnedFromRunIds: string[];
  coveredTopics: string[];
  avoidStockQueries: string[];
  recommendedImprovements: string[];
  recentSummaries: Array<{
    runId: string;
    topic: string;
    workingTitle: string;
    qaPassed: boolean;
    passedChecksCount: number;
    totalChecksCount: number;
    averageSceneDurationSec: number;
    improvements: string[];
    operatorFeedback?: string;
  }>;
  preferredMaxSceneSec: number;
}

const CLICHE_HOOK_PATTERNS = [
  /^(hi|hello|hey)\b/i,
  /welcome back/i,
  /in today'?s video/i,
  /before we (start|begin)/i,
];

/**
 * Distills deterministic, measurement-grounded lessons from a job's QA report, stage retries,
 * scene pacing, and script hook, persisting them in MongoDB (`video_learnings`).
 */
export async function extractAndSaveVideoLearning(
  jobId: Types.ObjectId
): Promise<IVideoLearning | null> {
  const job = await JobModel.findById(jobId).lean();
  if (!job) return null;

  const [scriptDoc, scenes, stageRuns, videoVersion, existing] = await Promise.all([
    ScriptModel.findOne({ jobId: job._id, rewindEpoch: job.rewindEpoch }).sort({ version: -1 }).lean(),
    SceneModel.find({ jobId: job._id, rewindEpoch: job.rewindEpoch }).sort({ sceneIndex: 1 }).lean(),
    WorkflowStageRunModel.find({ jobId: job._id, rewindEpoch: job.rewindEpoch }).lean(),
    VideoVersionModel.findOne({ jobId: job._id, rewindEpoch: job.rewindEpoch }).sort({ version: -1 }).lean(),
    VideoLearningModel.findOne({ jobId: job._id }).lean(),
  ]);

  const qaReport = videoVersion?.qaReport as QAReport | undefined;
  const checks = qaReport?.checks ?? [];
  const passedChecksCount = checks.filter((c) => c.passed).length;
  const totalChecksCount = checks.length;
  const failedQaChecks = checks.filter((c) => !c.passed).map((c) => `${c.name}: ${c.details}`);

  const usedStockQueries = Array.from(
    new Set(scenes.map((s) => s.stockSearchQuery.trim()).filter(Boolean))
  );

  // Flag visual queries whose stage retried/failed or coincided with a black-frame QA failure
  const flaggedSet = new Set<string>(existing?.flaggedVisualQueries ?? []);
  for (const run of stageRuns) {
    if (run.stageName === 'visual_scene' && (run.attempt > 1 || Boolean(run.errorMessage) || run.status === 'failed')) {
      const matchedScene = scenes.find((s) => s.sceneId === run.workUnitKey || s.sceneIndex === run.sceneIndex);
      if (matchedScene?.stockSearchQuery) {
        flaggedSet.add(matchedScene.stockSearchQuery.trim().toLowerCase());
      }
    }
  }
  if (qaReport && qaReport.blackFrameSegments > 0) {
    for (const q of usedStockQueries) {
      if (/\b(dark|black|spinner|loading|flow|background)\b/i.test(q)) {
        flaggedSet.add(q.toLowerCase());
      }
    }
  }

  const masterDurationMs =
    qaReport?.masterDurationMs ?? videoVersion?.masterDurationMs ?? job.outputSummary?.masterDurationMs ?? 0;
  const sceneCount = scenes.length;
  const totalSceneAudioMs = scenes.reduce(
    (acc, s) => acc + (s.actualAudioDurationMs ?? s.estimatedDurationMs ?? 0),
    0
  );
  const averageSceneDurationMs = sceneCount > 0 ? Math.round(totalSceneAudioMs / sceneCount) : 0;

  const parsedScript = scriptDoc?.scriptDocument as ScriptDocument | undefined;
  const hookText = parsedScript?.hook ?? '';
  const workingTitle = videoVersion?.videoTitle ?? parsedScript?.workingTitle ?? job.topicSnapshot.topic;

  const strengths: string[] = [];
  const improvements: string[] = [];

  const qaPassed = Boolean(qaReport?.passed ?? job.outputSummary?.qaPassed);
  if (qaPassed && totalChecksCount > 0) {
    strengths.push(`Passed all ${passedChecksCount}/${totalChecksCount} automated QA checks.`);
  }
  if (qaReport?.blackFrameSegments === 0) {
    strengths.push('Zero black-frame segments detected in rendered master MP4.');
  } else if (qaReport && qaReport.blackFrameSegments > 0) {
    improvements.push(
      `Eliminate stock clips with dark/black intros or fade-outs (last run had ${qaReport.blackFrameSegments} black segments).`
    );
  }

  if (failedQaChecks.length > 0) {
    improvements.push(`Resolve prior QA failures: ${failedQaChecks.slice(0, 2).join('; ')}`);
  }

  const isShorts = job.topicSnapshot.aspectRatio === '9:16' || Boolean(job.topicSnapshot.categoryKey);
  const maxPaceMs = isShorts ? 6500 : 14_000;
  if (averageSceneDurationMs > maxPaceMs) {
    improvements.push(
      `Tighten visual pacing: average scene lasted ${(averageSceneDurationMs / 1000).toFixed(1)}s; aim for ${isShorts ? '3-5s' : '8-13s'} per visual cut.`
    );
  } else if (averageSceneDurationMs > 0) {
    strengths.push(`Clean visual pacing averaging ${(averageSceneDurationMs / 1000).toFixed(1)}s per scene.`);
  }

  const creativeQa = videoVersion?.creativeQaReport as
    | { passed?: boolean; rubric?: { defects?: string[]; recommendations?: string[] } }
    | undefined;
  if (creativeQa) {
    if (creativeQa.passed) {
      strengths.push('Passed independent contact-sheet Creative QA inspection.');
    }
    for (const d of creativeQa.rubric?.defects ?? []) {
      improvements.push(`Creative QA defect: ${d}`);
    }
    for (const rec of (creativeQa.rubric?.recommendations ?? []).slice(0, 2)) {
      improvements.push(`Creative QA tip: ${rec}`);
    }
  }

  const targetMs = (job.topicSnapshot.targetDurationSec ?? 60) * 1000;
  if (masterDurationMs > 0 && targetMs > 0) {
    const ratio = masterDurationMs / targetMs;
    if (ratio > 1.3) {
      improvements.push(
        `Script ran long (${Math.round(masterDurationMs / 1000)}s vs ${Math.round(targetMs / 1000)}s target); trim filler words.`
      );
    } else if (ratio < 0.75) {
      improvements.push(
        `Script ran short (${Math.round(masterDurationMs / 1000)}s vs ${Math.round(targetMs / 1000)}s target); add one concrete example.`
      );
    }
  }

  if (hookText) {
    if (CLICHE_HOOK_PATTERNS.some((re) => re.test(hookText.trim()))) {
      improvements.push('Avoid conversational cliché openers; open directly with a concrete tension or stakes statement.');
    } else if (hookText.split(/\s+/).length <= 28) {
      strengths.push('Concise non-cliché opening hook.');
    }
  }

  if (flaggedSet.size > 0) {
    improvements.push(`Avoid low-reliability visual queries flagged previously: ${Array.from(flaggedSet).slice(0, 5).join(', ')}.`);
  }

  if (existing?.operatorFeedback?.trim()) {
    improvements.push(`Operator feedback: ${existing.operatorFeedback.trim()}`);
  }

  return VideoLearningModel.findOneAndUpdate(
    { jobId: job._id },
    {
      $set: {
        runId: job.runId,
        topic: job.topicSnapshot.topic,
        workingTitle,
        qaPassed,
        passedChecksCount,
        totalChecksCount,
        failedQaChecks,
        flaggedVisualQueries: Array.from(flaggedSet),
        usedStockQueries,
        hookText,
        sceneCount,
        averageSceneDurationMs,
        masterDurationMs,
        targetDurationSec: job.topicSnapshot.targetDurationSec,
        strengths,
        improvementsForNextVideo: improvements,
        recordedAt: new Date(),
      },
    },
    { upsert: true, returnDocument: 'after' }
  );
}

/**
 * Ensures recent completed/failed jobs have distilled VideoLearning entries in MongoDB.
 */
export async function backfillMissingVideoLearnings(limit = 10): Promise<void> {
  const recentJobs = await JobModel.find({ status: { $in: ['completed', 'failed'] } })
    .sort({ updatedAt: -1 })
    .limit(limit)
    .select({ _id: 1 })
    .lean();

  if (recentJobs.length === 0) return;

  const existingIds = new Set(
    (
      await VideoLearningModel.find({ jobId: { $in: recentJobs.map((j) => j._id) } })
        .select({ jobId: 1 })
        .lean()
    ).map((d) => d.jobId.toString())
  );

  for (const job of recentJobs) {
    if (!existingIds.has(job._id.toString())) {
      await extractAndSaveVideoLearning(job._id);
    }
  }
}

/**
 * Stores explicit operator / analytics feedback for a run so future scripts & storyboards incorporate it.
 */
export async function recordOperatorFeedback(
  runId: string,
  feedback: string
): Promise<IVideoLearning> {
  const job = await JobModel.findOne({ runId });
  if (!job) {
    throw new Error(`No job found with runId="${runId}".`);
  }

  await VideoLearningModel.findOneAndUpdate(
    { jobId: job._id },
    { $set: { operatorFeedback: feedback.trim() } },
    { upsert: true }
  );

  const updated = await extractAndSaveVideoLearning(job._id);
  if (!updated) {
    throw new Error(`Failed to update learning record for runId="${runId}".`);
  }
  return updated;
}

/**
 * Builds cross-video memory from MongoDB (`video_learnings` + `topics`) for the next video generation.
 */
export async function buildPriorVideoLearningsContext(limit = 5): Promise<PriorVideoLearningsContext> {
  await backfillMissingVideoLearnings(limit);

  const [learnings, existingTopics, existingJobs] = await Promise.all([
    VideoLearningModel.find({}).sort({ recordedAt: -1 }).limit(limit).lean(),
    TopicModel.find({}).sort({ createdAt: -1 }).limit(30).select({ title: 1 }).lean(),
    JobModel.find({}).sort({ createdAt: -1 }).limit(30).select({ 'topicSnapshot.topic': 1 }).lean(),
  ]);

  const coveredTopics = Array.from(
    new Set([
      ...existingTopics.map((t) => t.title.trim()),
      ...existingJobs.map((j) => j.topicSnapshot?.topic?.trim() ?? ''),
    ].filter(Boolean))
  );

  const avoidStockQueries = Array.from(
    new Set(learnings.flatMap((l) => l.flaggedVisualQueries ?? []).filter(Boolean))
  );

  const recommendedImprovements = Array.from(
    new Set(learnings.flatMap((l) => l.improvementsForNextVideo ?? []).filter(Boolean))
  ).slice(0, 8);

  const recentSummaries = learnings.map((l) => ({
    runId: l.runId,
    topic: l.topic,
    workingTitle: l.workingTitle,
    qaPassed: l.qaPassed,
    passedChecksCount: l.passedChecksCount,
    totalChecksCount: l.totalChecksCount,
    averageSceneDurationSec: Number(((l.averageSceneDurationMs ?? 0) / 1000).toFixed(1)),
    improvements: l.improvementsForNextVideo ?? [],
    operatorFeedback: l.operatorFeedback,
  }));

  const slowSceneDetected = learnings.some((l) => (l.averageSceneDurationMs ?? 0) > 14_000);

  return {
    learnedFromRunIds: learnings.map((l) => l.runId),
    coveredTopics,
    avoidStockQueries,
    recommendedImprovements,
    recentSummaries,
    preferredMaxSceneSec: slowSceneDetected ? 12 : 14,
  };
}
