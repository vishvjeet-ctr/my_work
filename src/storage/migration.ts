import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { AppEnv } from '../config/env.js';
import { AssetModel, JobModel, VideoVersionModel } from '../db/models/index.js';
import { createObjectStorage } from '../storage/factory.js';
import { computeFileSha256 } from '../storage/interfaces.js';
import { ObjectKeys } from '../storage/objectKeys.js';
import { logger } from '../utils/logger.js';

export interface MigrationReport {
  dryRun: boolean;
  assetsInspected: number;
  assetsMigrated: number;
  videoArtifactsMigrated: number;
  skippedAlreadyOnB2: number;
  errors: string[];
}

/**
 * Safely copies existing R2 / local S3 assets referenced in MongoDB to Backblaze B2,
 * verifies SHA-256 checksums before updating MongoDB pointers, and NEVER deletes source R2 objects.
 */
export async function migrateR2AssetsToB2(
  env: AppEnv,
  options: { dryRun?: boolean; runId?: string } = {}
): Promise<MigrationReport> {
  const dryRun = options.dryRun ?? false;
  const sourceStorage = createObjectStorage(env, 'r2');
  const b2Storage = createObjectStorage(env, 'b2');

  if (!dryRun) {
    await b2Storage.ensureBucket();
  }

  const jobFilter = options.runId ? { runId: options.runId } : {};
  const jobs = await JobModel.find(jobFilter).lean();
  const jobMap = new Map(jobs.map((j) => [j._id.toString(), j]));
  const jobIds = jobs.map((j) => j._id);

  const report: MigrationReport = {
    dryRun,
    assetsInspected: 0,
    assetsMigrated: 0,
    videoArtifactsMigrated: 0,
    skippedAlreadyOnB2: 0,
    errors: [],
  };

  const tempDir = await mkdtemp(path.join(os.tmpdir(), 'yt-b2-migrate-'));

  try {
    const assets = await AssetModel.find({ jobId: { $in: jobIds } }).lean();
    for (const asset of assets) {
      report.assetsInspected++;
      const sourceKey = asset.storageKey ?? asset.r2Key;
      if (!sourceKey) continue;

      if (asset.storageProvider === 'b2') {
        const b2Head = await b2Storage.headObject(sourceKey);
        if (b2Head.exists) {
          report.skippedAlreadyOnB2++;
          continue;
        }
      }

      if (dryRun) {
        report.assetsMigrated++;
        continue;
      }

      try {
        const tmpFile = path.join(tempDir, `${asset._id.toString()}_${path.basename(sourceKey)}`);
        await mkdir(path.dirname(tmpFile), { recursive: true });
        await sourceStorage.downloadFile(sourceKey, tmpFile);

        const localSha256 = await computeFileSha256(tmpFile);
        if (asset.checksumSha256 && localSha256 !== asset.checksumSha256) {
          throw new Error(
            `Source SHA-256 mismatch for asset ${asset.assetKey}: expected ${asset.checksumSha256}, got ${localSha256}`
          );
        }

        const up = await b2Storage.uploadFile(tmpFile, sourceKey, asset.mimeType);
        if (up.checksumSha256 !== localSha256) {
          throw new Error(`Uploaded SHA-256 verification failed for ${sourceKey}`);
        }

        // Verify remote B2 metadata matches before flipping MongoDB pointer (never delete R2 object!)
        const remoteHead = await b2Storage.headObject(sourceKey);
        if (!remoteHead.exists || (remoteHead.checksumSha256 && remoteHead.checksumSha256 !== localSha256)) {
          throw new Error(`B2 post-upload SHA-256 check failed for ${sourceKey}`);
        }

        await AssetModel.updateOne(
          { _id: asset._id },
          {
            $set: {
              storageProvider: 'b2',
              storageBucket: up.bucket,
              storageKey: up.key,
              storageEtag: up.etag,
              uploadStatus: 'completed',
              uploadedAt: up.uploadedAt,
            },
          }
        );

        await rm(tmpFile, { force: true });
        report.assetsMigrated++;
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        report.errors.push(`Asset ${asset.assetKey} (${sourceKey}): ${msg}`);
        logger.error({ assetId: asset._id.toString(), sourceKey, err: msg }, 'Migration failed for asset');
      }
    }

    const videoVersions = await VideoVersionModel.find({ jobId: { $in: jobIds } }).lean();
    for (const vv of videoVersions) {
      if (vv.storageProvider === 'b2') continue;
      const job = jobMap.get(vv.jobId.toString());
      const keysToMigrate = [
        vv.masterKey ?? vv.masterR2Key,
        vv.previewKey ?? vv.previewR2Key,
        vv.subtitlesKey ?? vv.subtitlesR2Key,
        vv.qaReportKey ?? (job ? ObjectKeys.qaReport(job.runId) : undefined),
      ].filter((k): k is string => Boolean(k));

      if (dryRun) {
        report.videoArtifactsMigrated += keysToMigrate.length;
        continue;
      }

      let allOk = true;
      for (const k of keysToMigrate) {
        try {
          const existsInSource = await sourceStorage.exists(k);
          if (!existsInSource) continue;
          const tmpFile = path.join(tempDir, `vv_${vv._id.toString()}_${path.basename(k)}`);
          await sourceStorage.downloadFile(k, tmpFile);
          const localSha = await computeFileSha256(tmpFile);
          const up = await b2Storage.uploadFile(tmpFile, k);
          if (up.checksumSha256 !== localSha) {
            throw new Error(`Checksum mismatch migrating ${k}`);
          }
          await rm(tmpFile, { force: true });
          report.videoArtifactsMigrated++;
        } catch (err) {
          allOk = false;
          report.errors.push(`VideoVersion ${vv._id.toString()} (${k}): ${err instanceof Error ? err.message : String(err)}`);
        }
      }

      if (allOk) {
        await VideoVersionModel.updateOne(
          { _id: vv._id },
          {
            $set: {
              storageProvider: 'b2',
              storageBucket: b2Storage.bucket,
              masterKey: vv.masterKey ?? vv.masterR2Key,
              previewKey: vv.previewKey ?? vv.previewR2Key,
              thumbnailKey: vv.thumbnailKey ?? vv.thumbnailR2Key,
              subtitlesKey: vv.subtitlesKey ?? vv.subtitlesR2Key,
              uploadStatus: 'completed',
            },
          }
        );
      }
    }
  } finally {
    await rm(tempDir, { recursive: true, force: true }).catch(() => undefined);
  }

  return report;
}
