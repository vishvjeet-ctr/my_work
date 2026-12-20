import { existsSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Types } from 'mongoose';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { loadEnv } from '../src/config/env.js';
import { connectMongo, disconnectMongo } from '../src/db/connection.js';
import { AssetModel, JobModel, TopicModel, VideoVersionModel } from '../src/db/models/index.js';
import { BackblazeB2StorageAdapter } from '../src/storage/b2Storage.js';
import { cleanupTemporaryMediaForCompletedJob, isPermanentProtectedKey } from '../src/storage/cleanup.js';
import { computeFileSha256 } from '../src/storage/interfaces.js';
import { ObjectKeys } from '../src/storage/objectKeys.js';
import { R2StorageAdapter } from '../src/storage/r2Storage.js';
import {
  getPresignedUrlForRecord,
  getStorageForRecord,
  headRecordObject,
  resolveRecordStorageProvider,
  resolveVideoArtifactKey,
  retrieveAssetFromRecord,
} from '../src/storage/retriever.js';

const envWithB2Global = loadEnv({
  STORAGE_PROVIDER: 'b2',
});

const hasRealB2 = Boolean(envWithB2Global.B2_KEY_ID?.trim() && envWithB2Global.B2_APPLICATION_KEY?.trim());

describe('Mixed Storage Routing, Cleanup Policy & Prefix Safety Tests', () => {
  it('routes each record strictly by its own storageProvider/r2Key regardless of global STORAGE_PROVIDER', () => {
    const r2LegacyRecord = {
      r2Bucket: 'yt-factory-media',
      r2Key: 'jobs/old_run/videos/old_run_master.mp4',
    };
    const b2Record = {
      storageProvider: 'b2' as const,
      storageBucket: 'syatemWork',
      storageKey: 'youtube-factory/videos/new_run/master.mp4',
    };

    // Even when global STORAGE_PROVIDER is 'b2', legacy R2 record resolves to 'r2' (R2StorageAdapter)
    expect(resolveRecordStorageProvider(r2LegacyRecord)).toBe('r2');
    const r2Resolved = getStorageForRecord(envWithB2Global, r2LegacyRecord);
    expect(r2Resolved.bucket).toBe('yt-factory-media');
    expect(r2Resolved.adapter).toBeInstanceOf(R2StorageAdapter);

    // Even when global STORAGE_PROVIDER is 'r2', B2 record resolves to 'b2' (BackblazeB2StorageAdapter)
    const envWithR2Global = loadEnv({ STORAGE_PROVIDER: 'r2' });
    expect(resolveRecordStorageProvider(b2Record)).toBe('b2');
    const b2Resolved = getStorageForRecord(envWithR2Global, b2Record);
    expect(b2Resolved.bucket).toBe('syatemWork');
    expect(b2Resolved.adapter).toBeInstanceOf(BackblazeB2StorageAdapter);
  });

  it('enforces dedicated previews/ prefix and protects master, thumbnail, subtitles, and reports from cleanup', () => {
    expect(ObjectKeys.previewVideo('vid_123')).toBe('youtube-factory/previews/vid_123/preview.mp4');
    expect(isPermanentProtectedKey(ObjectKeys.masterVideo('vid_123'))).toBe(true);
    expect(isPermanentProtectedKey(ObjectKeys.thumbnail('vid_123', '.png'))).toBe(true);
    expect(isPermanentProtectedKey(ObjectKeys.subtitles('vid_123', '.ass'))).toBe(true);
    expect(isPermanentProtectedKey(ObjectKeys.qaReport('vid_123'))).toBe(true);
    expect(isPermanentProtectedKey(ObjectKeys.factCheckReport('vid_123'))).toBe(true);
    expect(isPermanentProtectedKey(ObjectKeys.previewVideo('vid_123'))).toBe(false);
    expect(isPermanentProtectedKey(ObjectKeys.sceneVoiceover('vid_123', 'scene_001'))).toBe(false);
  });
});

describe('Mixed R2 + B2 MongoDB Retrieval & Cleanup Gate Verification', () => {
  let tempDir = '';

  beforeAll(async () => {
    tempDir = await mkdtemp(path.join(os.tmpdir(), 'yt-mixed-storage-'));
    await connectMongo(envWithB2Global.MONGODB_URI);
  }, 30_000);

  afterAll(async () => {
    await disconnectMongo().catch(() => undefined);
    if (tempDir) {
      await rm(tempDir, { recursive: true, force: true }).catch(() => undefined);
    }
  });

  it.runIf(hasRealB2)(
    'retrieves existing R2 job assets and new B2 job assets side-by-side without crossing providers',
    async () => {
      const r2Job = await JobModel.findOne({ runId: 'p2_live_ai_agents_001' }).lean();
      const b2Job = await JobModel.findOne({ runId: 'b2_e2e_smoke_001' }).lean();
      expect(r2Job).not.toBeNull();
      expect(b2Job).not.toBeNull();

      // 1. Existing R2 record retrieved under global STORAGE_PROVIDER=b2 MUST still resolve to R2 / yt-factory-media
      const r2Asset = await AssetModel.findOne({ jobId: r2Job!._id, assetType: 'voiceover' }).lean();
      expect(r2Asset).not.toBeNull();
      const r2Head = await headRecordObject(envWithB2Global, r2Asset!);
      expect(['r2', 'local_s3']).toContain(r2Head.providerName);
      expect(r2Head.bucket).toBe('yt-factory-media');
      expect(r2Head.head.exists).toBe(true);

      const r2DlPath = path.join(tempDir, 'r2_voice.wav');
      const r2Dl = await retrieveAssetFromRecord(envWithB2Global, r2Asset!, r2DlPath);
      expect(r2Dl.bytes).toBeGreaterThan(1000);
      expect(await computeFileSha256(r2DlPath)).toBe(r2Asset!.checksumSha256);

      // 2. Existing B2 record retrieved under global STORAGE_PROVIDER=r2 MUST still resolve to B2 / syatemWork
      const envGlobalR2 = loadEnv({ STORAGE_PROVIDER: 'r2' });
      const b2Version = await VideoVersionModel.findOne({ jobId: b2Job!._id }).lean();
      expect(b2Version).not.toBeNull();
      const b2MasterKey = resolveVideoArtifactKey(b2Version!, 'master')!;
      const b2Head = await headRecordObject(envGlobalR2, b2Version!, b2MasterKey);
      expect(b2Head.providerName).toBe('b2');
      expect(b2Head.bucket).toBe('syatemWork');
      expect(b2Head.head.exists).toBe(true);

      const b2Asset = await AssetModel.findOne({ jobId: b2Job!._id, assetType: 'voiceover' }).lean();
      expect(b2Asset).not.toBeNull();
      const b2DlPath = path.join(tempDir, 'b2_voice.wav');
      const b2Dl = await retrieveAssetFromRecord(envGlobalR2, b2Asset!, b2DlPath);
      expect(b2Dl.providerName).toBe('b2');
      expect(await computeFileSha256(b2DlPath)).toBe(b2Asset!.checksumSha256);

      // 3. Presigned URL generation works for both historical R2 & B2 records cleanly
      const [r2Signed, b2Signed] = await Promise.all([
        getPresignedUrlForRecord(envWithB2Global, r2Asset!, undefined, 120),
        getPresignedUrlForRecord(envGlobalR2, b2Version!, b2MasterKey, 120),
      ]);
      expect(r2Signed.providerName).not.toBe('b2');
      expect(b2Signed.providerName).toBe('b2');
      expect((await fetch(r2Signed.url)).status).toBe(200);
      expect((await fetch(b2Signed.url)).status).toBe(200);
    },
    60_000
  );

  it('refuses cleanup before approval/publishing and skips permanent keys in dry-run cleanup', async () => {
    const tmpRunId = `cleanup_policy_test_${Date.now()}`;
    const [topic] = await TopicModel.create([{ title: 'Cleanup Gate Test', targetDurationSec: 30 }]);
    const [job] = await JobModel.create([
      {
        runId: tmpRunId,
        topicId: topic!._id,
        mode: 'mock',
        status: 'completed',
        currentStage: 'qa',
        rewindEpoch: 0,
        maxBudgetUsd: 2,
        totalCostUsd: 0,
        topicSnapshot: {
          topic: 'Cleanup Gate Test',
          audience: 'devs',
          language: 'en',
          targetDurationSec: 30,
          narrationStyle: 'clear',
        },
      },
    ]);
    await VideoVersionModel.create([
      {
        jobId: job!._id,
        rewindEpoch: 0,
        version: 1,
        videoTitle: 'Cleanup Gate Test',
        descriptionText: 'desc',
        storageProvider: 'b2',
        storageBucket: 'syatemWork',
        masterKey: ObjectKeys.masterVideo(tmpRunId),
        previewKey: ObjectKeys.previewVideo(tmpRunId),
        thumbnailKey: ObjectKeys.thumbnail(tmpRunId, '.png'),
        subtitlesKey: ObjectKeys.subtitles(tmpRunId, '.ass'),
        qaReportKey: ObjectKeys.qaReport(tmpRunId),
        masterR2Bucket: 'syatemWork',
        masterR2Key: ObjectKeys.masterVideo(tmpRunId),
        previewR2Key: ObjectKeys.previewVideo(tmpRunId),
        thumbnailR2Key: ObjectKeys.thumbnail(tmpRunId, '.png'),
        subtitlesR2Key: ObjectKeys.subtitles(tmpRunId, '.ass'),
        disclosureSummary: {
          suggestedContainsSyntheticMedia: false,
          reasons: [],
          operatorOverrideAllowed: true,
        },
        qaPassed: true,
        masterDurationMs: 30000,
        masterSizeBytes: 1000,
        previewSizeBytes: 500,
      },
    ]);

    try {
      await expect(
        cleanupTemporaryMediaForCompletedJob(envWithB2Global, tmpRunId, {
          approvedAndPublished: false,
          dryRun: true,
          deletePreview: true,
        })
      ).rejects.toThrow(/approvedAndPublished=true/);

      const dryResult = await cleanupTemporaryMediaForCompletedJob(envWithB2Global, tmpRunId, {
        approvedAndPublished: true,
        dryRun: true,
        deletePreview: true,
      });
      expect(dryResult.deletedKeys).toEqual([ObjectKeys.previewVideo(tmpRunId)]);
      expect(dryResult.skippedProtectedKeys).toEqual([]);
      expect(existsSync('outputs')).toBe(true);
    } finally {
      await Promise.all([
        VideoVersionModel.deleteMany({ jobId: job!._id }),
        JobModel.deleteMany({ _id: job!._id }),
        TopicModel.deleteMany({ _id: topic!._id }),
      ]);
    }
  });
});
