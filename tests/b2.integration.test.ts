import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { assertStorageEnv, loadEnv, resolveR2Endpoint } from '../src/config/env.js';
import { BackblazeB2StorageAdapter } from '../src/storage/b2Storage.js';
import { createObjectStorage } from '../src/storage/factory.js';
import { computeFileSha256 } from '../src/storage/interfaces.js';
import { inferMimeType, ObjectKeys } from '../src/storage/objectKeys.js';
import { R2StorageAdapter } from '../src/storage/r2Storage.js';

const currentEnv = loadEnv();
const hasRealB2Credentials = Boolean(
  currentEnv.B2_KEY_ID?.trim() && currentEnv.B2_APPLICATION_KEY?.trim()
);

describe('Backblaze B2 Config, Object Lock Guard & Failed-Upload Safety Unit Tests', () => {
  let tempDir = '';

  beforeAll(async () => {
    tempDir = await mkdtemp(path.join(os.tmpdir(), 'yt-b2-unit-'));
  });

  afterAll(async () => {
    if (tempDir) {
      await rm(tempDir, { recursive: true, force: true }).catch(() => undefined);
    }
  });

  it('validates B2 credentials without exposing secrets and builds standardized youtube-factory keys', () => {
    const missingEnv = loadEnv({
      STORAGE_PROVIDER: 'b2',
      B2_KEY_ID: '',
      B2_APPLICATION_KEY: '',
    });
    expect(() => assertStorageEnv(missingEnv)).toThrow(/B2_KEY_ID/);

    const validB2Env = loadEnv({
      STORAGE_PROVIDER: 'b2',
      B2_KEY_ID: 'dummy_key_id',
      B2_APPLICATION_KEY: 'dummy_app_key',
      B2_BUCKET_NAME: 'syatemWork',
      B2_ENDPOINT: 'https://s3.us-east-005.backblazeb2.com',
      B2_REGION: 'us-east-005',
    });
    expect(() => assertStorageEnv(validB2Env)).not.toThrow();
    const provider = createObjectStorage(validB2Env);
    expect(provider).toBeInstanceOf(BackblazeB2StorageAdapter);
    expect(provider.providerName).toBe('b2');
    expect(provider.bucket).toBe('syatemWork');

    expect(ObjectKeys.masterVideo('vid_1')).toBe('youtube-factory/videos/vid_1/master.mp4');
    expect(ObjectKeys.previewVideo('vid_1')).toBe('youtube-factory/previews/vid_1/preview.mp4');
    expect(ObjectKeys.thumbnail('vid_1', '.png')).toBe('youtube-factory/thumbnails/vid_1/thumbnail.png');
    expect(ObjectKeys.sceneVoiceover('vid_1', 'scene_001')).toBe(
      'youtube-factory/audio/vid_1/voiceover_scene_001.wav'
    );
    expect(ObjectKeys.subtitles('vid_1', '.ass')).toBe('youtube-factory/subtitles/vid_1/subtitles.ass');
    expect(ObjectKeys.subtitles('vid_1', '.srt')).toBe('youtube-factory/subtitles/vid_1/subtitles.srt');
    expect(ObjectKeys.sceneStockFootageAsset('vid_1', 'scene_001', '.mp4')).toBe(
      'youtube-factory/assets/vid_1/stock-footage/scene_001.mp4'
    );
    expect(ObjectKeys.sceneImageAsset('vid_1', 'scene_002', '.png')).toBe(
      'youtube-factory/assets/vid_1/images/scene_002.png'
    );
    expect(ObjectKeys.qaReport('vid_1')).toBe('youtube-factory/reports/vid_1/qa-report.json');
    expect(ObjectKeys.factCheckReport('vid_1')).toBe('youtube-factory/reports/vid_1/factcheck.json');
    expect(inferMimeType('clip.mp4')).toBe('video/mp4');
    expect(inferMimeType('subs.ass')).toBe('text/plain; charset=utf-8');
  });

  it('refuses deleting Object-Locked or Legal-Hold objects and keeps local files intact on upload/checksum failures', async () => {
    const adapter = new BackblazeB2StorageAdapter({
      keyId: 'dummy_key_id',
      applicationKey: 'dummy_app_key',
      bucketName: 'syatemWork',
      endpoint: 'https://s3.us-east-005.backblazeb2.com',
      region: 'us-east-005',
      retryOptions: { maxRetries: 0, timeoutMs: 1500 },
    });

    // 1. Refuse deleting Legal Hold ON objects
    vi.spyOn(adapter, 'headObject').mockResolvedValueOnce({
      exists: true,
      legalHoldStatus: 'ON',
      sizeBytes: 128,
    });
    await expect(adapter.deleteObject('protected/legal.mp4')).rejects.toThrow(/Legal Hold is ON/);

    // 2. Refuse deleting Compliance-locked objects with future retention date
    vi.spyOn(adapter, 'headObject').mockResolvedValueOnce({
      exists: true,
      objectLockMode: 'COMPLIANCE',
      objectLockRetainUntilDate: new Date(Date.now() + 86_400_000),
      sizeBytes: 128,
    });
    await expect(adapter.deleteObject('protected/compliance.mp4')).rejects.toThrow(/COMPLIANCE lock active/);

    // 3. Failed upload or SHA-256 verification mismatch NEVER deletes the local file
    const importantLocal = path.join(tempDir, 'must_not_delete.mp4');
    await writeFile(importantLocal, 'important-video-data', 'utf8');

    vi.spyOn(adapter, 'ensureBucket').mockRejectedValueOnce(new Error('Simulated network failure'));
    await expect(adapter.uploadFile(importantLocal, 'youtube-factory/videos/fail/master.mp4')).rejects.toThrow(
      /Simulated network failure/
    );
    expect(existsSync(importantLocal)).toBe(true);

    vi.spyOn(adapter, 'headObject').mockResolvedValueOnce({
      exists: true,
      sizeBytes: Buffer.byteLength('important-video-data', 'utf8'),
      checksumSha256: '0000000000000000000000000000000000000000000000000000000000000000',
    });
    await expect(
      adapter.safeDeleteLocalAfterVerification(importantLocal, 'youtube-factory/videos/mismatch/master.mp4')
    ).rejects.toThrow(/SHA-256 mismatch/);
    expect(existsSync(importantLocal)).toBe(true);
  });
});

describe('Local RustFS S3 Emulator Streaming Tests (Mock Infrastructure)', () => {
  let tempDir = '';
  const localS3 = new R2StorageAdapter({
    endpoint: resolveR2Endpoint(currentEnv),
    region: currentEnv.R2_REGION,
    bucket: 'yt-factory-test',
    accessKeyId: currentEnv.R2_ACCESS_KEY_ID,
    secretAccessKey: currentEnv.R2_SECRET_ACCESS_KEY,
    forcePathStyle: currentEnv.R2_FORCE_PATH_STYLE,
  });

  beforeAll(async () => {
    tempDir = await mkdtemp(path.join(os.tmpdir(), 'yt-rustfs-test-'));
  });

  afterAll(async () => {
    if (tempDir) {
      await rm(tempDir, { recursive: true, force: true }).catch(() => undefined);
    }
  });

  it('streams multipart upload (>5 MiB), verifies SHA-256, fetches presigned URL, and safely deletes temp files on local RustFS', async () => {
    await localS3.ensureBucket();

    const assLocal = path.join(tempDir, 'subtitles.ass');
    const assContent = '[Script Info]\nTitle: Local RustFS Test\nDialogue: 0,0:00:00.00,0:00:02.00,Default,,0,0,0,,Hello\n';
    await writeFile(assLocal, assContent, 'utf8');
    const assKey = ObjectKeys.subtitles(`local_${Date.now()}`, '.ass');
    const smallUp = await localS3.uploadFile(assLocal, assKey);
    expect(smallUp.checksumSha256).toBe(await computeFileSha256(assLocal));
    expect(await localS3.exists(assKey)).toBe(true);

    const presigned = await localS3.getPresignedDownloadUrl(assKey, 120);
    const httpRes = await fetch(presigned);
    expect(httpRes.status).toBe(200);
    expect(await httpRes.text()).toBe(assContent);

    const largeLocal = path.join(tempDir, 'large_video.mp4');
    const buf = Buffer.alloc(6 * 1024 * 1024, 0x2a);
    buf.write('FTYPMP4', 0);
    await writeFile(largeLocal, buf);
    const expectedSha = await computeFileSha256(largeLocal);

    const largeKey = ObjectKeys.masterVideo(`local_${Date.now()}`);
    const largeUp = await localS3.uploadFile(largeLocal, largeKey, 'video/mp4');
    expect(largeUp.sizeBytes).toBe(buf.length);
    expect(largeUp.checksumSha256).toBe(expectedSha);

    const downloadedPath = path.join(tempDir, 'downloaded_large.mp4');
    const dlSize = await localS3.downloadFile(largeKey, downloadedPath);
    expect(dlSize).toBe(buf.length);
    expect(await computeFileSha256(downloadedPath)).toBe(expectedSha);

    const deletedLocal = await localS3.safeDeleteLocalAfterVerification(largeLocal, largeKey);
    expect(deletedLocal).toBe(true);
    expect(existsSync(largeLocal)).toBe(false);

    await localS3.deleteObject(assKey);
    await localS3.deleteObject(largeKey);
    expect(await localS3.exists(largeKey)).toBe(false);
  }, 60_000);
});

describe.runIf(hasRealB2Credentials)('Real Backblaze B2 Live Integration Tests (syatemWork)', () => {
  let tempDir = '';
  let b2: BackblazeB2StorageAdapter;
  const createdKeys: string[] = [];

  const protectedKeys = new Set<string>();

  beforeAll(async () => {
    tempDir = await mkdtemp(path.join(os.tmpdir(), 'yt-b2-real-'));
    b2 = new BackblazeB2StorageAdapter({
      keyId: currentEnv.B2_KEY_ID!,
      applicationKey: currentEnv.B2_APPLICATION_KEY!,
      bucketName: currentEnv.B2_BUCKET_NAME,
      endpoint: currentEnv.B2_ENDPOINT,
      region: currentEnv.B2_REGION,
      forcePathStyle: currentEnv.B2_FORCE_PATH_STYLE,
    });
  });

  afterAll(async () => {
    for (const key of createdKeys) {
      if (!protectedKeys.has(key)) {
        await b2.deleteObject(key).catch(() => undefined);
      }
    }
    if (tempDir) {
      await rm(tempDir, { recursive: true, force: true }).catch(() => undefined);
    }
  });

  it('connects to syatemWork, inspects Object Lock/versioning, executes small & >5 MiB multipart roundtrips, presigned URL, failure safety, and safe delete', async () => {
    const runTag = `b2_verify_${Date.now()}`;

    // 1 & 2. Connect & verify bucket access + inspect Object Lock & Versioning without deleting anything
    await b2.ensureBucket();
    const lockInfo = await b2.getBucketLockInfo();
    console.info('Live Backblaze B2 Bucket Info:', JSON.stringify({ bucket: b2.bucket, ...lockInfo }));

    // 3. Upload small .ass test file
    const smallSrc = path.join(tempDir, 'subtitles.ass');
    const smallContent = `[Script Info]\nTitle: Live B2 Verification ${runTag}\nDialogue: 0,0:00:00.00,0:00:02.00,Default,,0,0,0,,Backblaze B2 Verified\n`;
    await writeFile(smallSrc, smallContent, 'utf8');
    const smallSha = await computeFileSha256(smallSrc);
    const smallKey = ObjectKeys.subtitles(runTag, '.ass');

    const smallUp = await b2.uploadFile(smallSrc, smallKey, 'text/plain; charset=utf-8');
    createdKeys.push(smallKey);
    expect(smallUp.provider).toBe('b2');
    expect(smallUp.bucket).toBe(currentEnv.B2_BUCKET_NAME);
    expect(smallUp.checksumSha256).toBe(smallSha);

    // 4. Existence & HeadObject metadata check
    expect(await b2.exists(smallKey)).toBe(true);
    const head = await b2.headObject(smallKey);
    expect(head.exists).toBe(true);
    expect(head.sizeBytes).toBe(Buffer.byteLength(smallContent, 'utf8'));
    expect(head.checksumSha256).toBe(smallSha);

    // 5 & 6. Streaming download & SHA-256 content verification
    const smallDest = path.join(tempDir, 'small_downloaded.ass');
    await b2.downloadFile(smallKey, smallDest);
    expect(await readFile(smallDest, 'utf8')).toBe(smallContent);
    expect(await computeFileSha256(smallDest)).toBe(smallSha);

    // 7. Short-lived presigned URL access
    const signedUrl = await b2.getPresignedDownloadUrl(smallKey, 180);
    const presignedResp = await fetch(signedUrl);
    expect(presignedResp.status).toBe(200);
    expect(await presignedResp.text()).toBe(smallContent);

    // 8. Larger multipart streaming upload (6 MiB > 5 MiB minimum B2 part size)
    const largeSrc = path.join(tempDir, 'large_multipart.mp4');
    const largeBuf = Buffer.alloc(6 * 1024 * 1024, 0x42);
    largeBuf.write(`B2_MULTIPART_${runTag}`, 0);
    await writeFile(largeSrc, largeBuf);
    const largeSha = await computeFileSha256(largeSrc);
    const largeKey = ObjectKeys.masterVideo(runTag);

    const largeUp = await b2.uploadFile(largeSrc, largeKey, 'video/mp4');
    createdKeys.push(largeKey);
    expect(largeUp.sizeBytes).toBe(largeBuf.length);
    expect(largeUp.checksumSha256).toBe(largeSha);

    const largeDest = path.join(tempDir, 'large_downloaded.mp4');
    const dlBytes = await b2.downloadFile(largeKey, largeDest);
    expect(dlBytes).toBe(largeBuf.length);
    expect(await computeFileSha256(largeDest)).toBe(largeSha);

    // 9. Verify failed upload against bad key/bucket does NOT delete local file
    const badB2 = new BackblazeB2StorageAdapter({
      keyId: currentEnv.B2_KEY_ID!,
      applicationKey: currentEnv.B2_APPLICATION_KEY!,
      bucketName: 'nonexistent-bucket-check-000',
      endpoint: currentEnv.B2_ENDPOINT,
      region: currentEnv.B2_REGION,
      forcePathStyle: currentEnv.B2_FORCE_PATH_STYLE,
      retryOptions: { maxRetries: 0, timeoutMs: 5000 },
    });
    await expect(badB2.uploadFile(smallSrc, 'fail/test.ass')).rejects.toThrow();
    expect(existsSync(smallSrc)).toBe(true);

    // 10. Inspect Object Lock retention metadata & test deletion ONLY on un-locked test objects
    const largeHead = await b2.headObject(largeKey);
    const hasBucketDefaultRetention = Boolean(lockInfo.defaultRetentionMode);
    const smallLocked =
      head.legalHoldStatus === 'ON' ||
      (head.objectLockRetainUntilDate !== undefined && head.objectLockRetainUntilDate.getTime() > Date.now());
    const largeLocked =
      largeHead.legalHoldStatus === 'ON' ||
      (largeHead.objectLockRetainUntilDate !== undefined &&
        largeHead.objectLockRetainUntilDate.getTime() > Date.now());

    console.info(
      'Live B2 Object Head & Lock Status:',
      JSON.stringify({
        smallVersionId: head.versionId,
        smallLockMode: head.objectLockMode ?? null,
        smallLegalHold: head.legalHoldStatus ?? null,
        largeEtag: largeHead.etag,
        hasBucketDefaultRetention,
      })
    );

    if (!hasBucketDefaultRetention && !smallLocked && !largeLocked) {
      await b2.deleteObject(smallKey);
      await b2.deleteObject(largeKey);
      expect(await b2.exists(smallKey)).toBe(false);
      expect(await b2.exists(largeKey)).toBe(false);
    } else {
      protectedKeys.add(smallKey);
      protectedKeys.add(largeKey);
      console.warn('Skipping deletion of B2 test objects because Object Lock retention/hold is active.');
    }
  }, 180_000);
});
