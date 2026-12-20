import { AppEnv } from '../config/env.js';
import { AssetModel, JobModel, VideoVersionModel } from '../db/models/index.js';
import { ObjectStorageProvider } from './interfaces.js';
import { getStorageForRecord, StoredRecordLocation } from './retriever.js';

const PERMANENT_PROTECTED_PREFIXES = [
  'youtube-factory/videos/',
  'youtube-factory/thumbnails/',
  'youtube-factory/subtitles/',
  'youtube-factory/reports/',
];

export interface CleanupOptions {
  approvedAndPublished: boolean;
  dryRun?: boolean;
  deletePreview?: boolean;
  deleteIntermediateAssets?: boolean;
}

export interface CleanupResult {
  runId: string;
  dryRun: boolean;
  deletedKeys: string[];
  skippedProtectedKeys: string[];
  errors: string[];
}

export function isPermanentProtectedKey(key: string): boolean {
  if (key.endsWith('/master.mp4')) return true;
  if (key.includes('/thumbnails/')) return true;
  if (key.includes('/subtitles/')) return true;
  if (key.includes('/reports/')) return true;
  return PERMANENT_PROTECTED_PREFIXES.some((prefix) => key.startsWith(prefix));
}

/**
 * Application-level cleanup for temporary/preview files ONLY after a video has completed,
 * passed QA, and satisfied explicit approval/publishing conditions.
 * Never deletes master videos, thumbnails, subtitles, QA reports, or fact-check reports.
 */
export async function cleanupTemporaryMediaForCompletedJob(
  env: AppEnv,
  runId: string,
  options: CleanupOptions
): Promise<CleanupResult> {
  if (!options.approvedAndPublished) {
    throw new Error(
      `Refusing cleanup for "${runId}": explicit approvedAndPublished=true gate has not been satisfied.`
    );
  }

  const job = await JobModel.findOne({ runId }).lean();
  if (!job) {
    throw new Error(`Job "${runId}" not found.`);
  }
  if (job.status !== 'completed') {
    throw new Error(`Refusing cleanup for "${runId}": job status is "${job.status}", expected "completed".`);
  }

  const videoVersion = await VideoVersionModel.findOne({
    jobId: job._id,
    rewindEpoch: job.rewindEpoch,
  })
    .sort({ version: -1 })
    .lean();

  if (!videoVersion || videoVersion.qaPassed !== true) {
    throw new Error(`Refusing cleanup for "${runId}": VideoVersion has not passed QA.`);
  }

  const permanentSet = new Set(
    [
      videoVersion.masterKey,
      videoVersion.masterR2Key,
      videoVersion.thumbnailKey,
      videoVersion.thumbnailR2Key,
      videoVersion.subtitlesKey,
      videoVersion.subtitlesR2Key,
      videoVersion.qaReportKey,
      videoVersion.factCheckKey,
      job.outputSummary?.masterKey,
      job.outputSummary?.masterR2Key,
      job.outputSummary?.thumbnailKey,
      job.outputSummary?.thumbnailR2Key,
      job.outputSummary?.subtitlesKey,
      job.outputSummary?.subtitlesR2Key,
      job.outputSummary?.qaReportKey,
      job.outputSummary?.factCheckKey,
    ].filter((k): k is string => Boolean(k))
  );

  const candidates: Array<{ key: string; record: StoredRecordLocation }> = [];

  if (options.deletePreview) {
    const previewKey = videoVersion.previewKey ?? videoVersion.previewR2Key;
    if (previewKey) {
      candidates.push({ key: previewKey, record: videoVersion });
    }
  }

  if (options.deleteIntermediateAssets) {
    const assets = await AssetModel.find({
      jobId: job._id,
      assetType: { $in: ['voiceover', 'stock_video', 'stock_image', 'ai_image', 'local_sample'] },
    }).lean();
    for (const a of assets) {
      const key = a.storageKey ?? a.r2Key;
      if (key) {
        candidates.push({ key, record: a });
      }
    }
  }

  const cache = new Map<string, ObjectStorageProvider>();
  const deletedKeys: string[] = [];
  const skippedProtectedKeys: string[] = [];
  const errors: string[] = [];

  for (const item of candidates) {
    if (permanentSet.has(item.key) || isPermanentProtectedKey(item.key)) {
      skippedProtectedKeys.push(item.key);
      continue;
    }
    if (options.dryRun) {
      deletedKeys.push(item.key);
      continue;
    }

    try {
      const { adapter } = getStorageForRecord(env, item.record, cache);
      await adapter.deleteObject(item.key);
      deletedKeys.push(item.key);
    } catch (err) {
      errors.push(`${item.key}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  return {
    runId,
    dryRun: options.dryRun ?? false,
    deletedKeys,
    skippedProtectedKeys,
    errors,
  };
}
