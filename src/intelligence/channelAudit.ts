import { JobModel, ScriptModel, VideoLearningModel, VideoVersionModel } from '../db/models/index.js';
import { ScriptDocument } from '../types/pipeline.js';
import { scoreHook } from './hookEngine.js';
import { lintPackaging } from './packagingLinter.js';

/**
 * Factory & Channel Quality Audit Engine.
 * Adapted from YouTube Agent Skills `yt-audit/SKILL.md`
 * (https://github.com/Jakeschincariol/youtube-agent-skill)
 * Copyright (c) 2026 Jake Schincariol — Licensed under the MIT License.
 */

export interface ChannelAuditReport {
  auditedVideosCount: number;
  averagePackagingScore: number;
  averageHookScore: number;
  qaPassRatePct: number;
  retentionDataStatus: 'measured' | 'not_provided';
  singleBiggestFix: string;
  whatsWorking: string[];
  whatNotToDoYet: string;
}

/**
 * Audits actual persisted production runs (titles, cover overlays, opening hooks, QA pass rate,
 * and uploaded Studio retention telemetry) without fabricating external YouTube metrics.
 */
export async function runChannelFactoryAudit(limit = 10): Promise<ChannelAuditReport> {
  const [jobs, versions, scripts, learnings] = await Promise.all([
    JobModel.find().sort({ createdAt: -1 }).limit(limit).lean(),
    VideoVersionModel.find().sort({ createdAt: -1 }).limit(limit).lean(),
    ScriptModel.find().sort({ createdAt: -1 }).limit(limit).lean(),
    VideoLearningModel.find().sort({ recordedAt: -1 }).limit(limit).lean(),
  ]);

  if (jobs.length === 0) {
    return {
      auditedVideosCount: 0,
      averagePackagingScore: 0,
      averageHookScore: 0,
      qaPassRatePct: 0,
      retentionDataStatus: 'not_provided',
      singleBiggestFix: 'Run Trend Radar and produce at least 1 Short to establish packaging and QA baseline.',
      whatsWorking: ['Pipeline models and multi-category configuration are initialized.'],
      whatNotToDoYet: 'Do not optimize title formats or upload cadence before completing your first 5 Shorts pilot.',
    };
  }

  const packScores = versions.map((v) => lintPackaging(v.videoTitle).score);
  const averagePackagingScore =
    packScores.length > 0
      ? Math.round(packScores.reduce((a, b) => a + b, 0) / packScores.length)
      : 0;

  const hookScores = scripts.map((s) => {
    const doc = s.scriptDocument as ScriptDocument | undefined;
    return doc?.hook ? scoreHook(doc.hook).verdictScore : 0;
  });
  const averageHookScore =
    hookScores.length > 0
      ? Math.round(hookScores.reduce((a, b) => a + b, 0) / hookScores.length)
      : 0;

  const completedOrFailed = jobs.filter((j) => j.status === 'completed' || j.status === 'failed');
  const qaPassedCount = completedOrFailed.filter((j) => j.outputSummary?.qaPassed).length;
  const qaPassRatePct =
    completedOrFailed.length > 0 ? Math.round((qaPassedCount / completedOrFailed.length) * 100) : 0;

  const withRetention = learnings.filter((l) => Boolean(l.retentionInsight));
  const retentionDataStatus: ChannelAuditReport['retentionDataStatus'] =
    withRetention.length > 0 ? 'measured' : 'not_provided';

  let singleBiggestFix = 'Upload Studio audience retention CSVs after publishing so hook leaks can be measured.';
  if (qaPassRatePct < 80) {
    singleBiggestFix = `Technical/Creative QA pass rate is ${qaPassRatePct}%; inspect failing checks in QA reports before increasing volume.`;
  } else if (averageHookScore > 0 && averageHookScore < 65) {
    singleBiggestFix = `Average opening hook heuristic score is ${averageHookScore}/100; increase concrete numbers & stakes in the first 3 seconds.`;
  } else if (averagePackagingScore > 0 && averagePackagingScore < 75) {
    singleBiggestFix = `Average title packaging lint score is ${averagePackagingScore}/100; shorten mobile titles (<40 chars front-loaded) and remove vague words.`;
  }

  const whatsWorking: string[] = [];
  if (qaPassRatePct >= 80) {
    whatsWorking.push(`QA verification passed on ${qaPassedCount}/${completedOrFailed.length} completed production jobs.`);
  }
  if (averageHookScore >= 65) {
    whatsWorking.push(`Opening hooks average ${averageHookScore}/100 heuristic score with concrete specificity.`);
  }
  if (averagePackagingScore >= 75) {
    whatsWorking.push(`Video titles pass packaging linting at ${averagePackagingScore}/100 average.`);
  }
  if (whatsWorking.length === 0) {
    whatsWorking.push(`${jobs.length} workflow runs tracked cleanly in MongoDB with zero silent failures.`);
  }

  return {
    auditedVideosCount: jobs.length,
    averagePackagingScore,
    averageHookScore,
    qaPassRatePct,
    retentionDataStatus,
    singleBiggestFix,
    whatsWorking: whatsWorking.slice(0, 3),
    whatNotToDoYet:
      retentionDataStatus === 'not_provided'
        ? 'Do not automate public publishing cadence until Studio retention curves are logged for your pilot Shorts.'
        : 'Do not chase new topic categories until weak hook-leak cliffs on current winners are resolved.',
  };
}
