import { createReadStream, createWriteStream } from 'node:fs';
import { mkdir, rm, stat } from 'node:fs/promises';
import path from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { createHash } from 'node:crypto';
import {
  DeleteObjectCommand,
  GetBucketVersioningCommand,
  GetObjectCommand,
  GetObjectLockConfigurationCommand,
  HeadObjectCommand,
  PutObjectCommand,
  S3Client,
} from '@aws-sdk/client-s3';
import { Upload } from '@aws-sdk/lib-storage';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import {
  computeFileSha256,
  DeleteObjectOptions,
  ObjectHeadResult,
  ObjectStorageProvider,
  sanitizeS3MetadataValue,
  StorageProviderName,
  StorageUploadResult,
} from './interfaces.js';
import { recordActiveBoundaryCall } from '../controlTower/telemetryHooks.js';
import { inferMimeType } from './objectKeys.js';

export interface S3RetryOptions {
  timeoutMs: number;
  maxRetries: number;
  partSizeBytes: number;
}

const DEFAULT_PART_SIZE_BYTES = 5 * 1024 * 1024; // 5 MiB (Backblaze B2 S3 multipart minimum)

function isTransientS3Error(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const e = err as { name?: string; code?: string; message?: string; $metadata?: { httpStatusCode?: number } };
  const status = e.$metadata?.httpStatusCode;
  if (status && (status === 429 || status === 408 || status >= 500)) return true;
  if (
    ['TimeoutError', 'AbortError', 'ECONNRESET', 'ETIMEDOUT', 'EPIPE', 'NetworkingError', 'EAI_AGAIN'].includes(
      String(e.code ?? e.name ?? '')
    )
  ) {
    return true;
  }
  return /socket hang up|ECONNRESET|ETIMEDOUT|Timeout|EPIPE|EAI_AGAIN|connection reset/i.test(
    String(e.message ?? '')
  );
}

/**
 * Shared S3-compatible streaming transport implementing multipart uploads,
 * exponential backoff retries, Object Lock checks, presigned URLs, and SHA-256 verification.
 */
export abstract class BaseS3CompatibleStorage implements ObjectStorageProvider {
  protected readonly retryOpts: S3RetryOptions;

  constructor(
    readonly providerName: StorageProviderName,
    readonly bucket: string,
    protected readonly client: S3Client,
    options?: Partial<S3RetryOptions>
  ) {
    this.retryOpts = {
      timeoutMs: options?.timeoutMs ?? 120_000,
      maxRetries: options?.maxRetries ?? 3,
      partSizeBytes: Math.max(DEFAULT_PART_SIZE_BYTES, options?.partSizeBytes ?? DEFAULT_PART_SIZE_BYTES),
    };
  }

  abstract ensureBucket(): Promise<void>;

  protected async withRetries<T>(label: string, fn: (attempt: number) => Promise<T>): Promise<T> {
    let lastError: unknown;
    for (let attempt = 0; attempt <= this.retryOpts.maxRetries; attempt++) {
      try {
        return await fn(attempt);
      } catch (err) {
        lastError = err;
        if (attempt >= this.retryOpts.maxRetries || !isTransientS3Error(err)) {
          throw err;
        }
        const delayMs = Math.min(15_000, 500 * Math.pow(2, attempt) + Math.floor(Math.random() * 250));
        await new Promise((res) => setTimeout(res, delayMs));
      }
    }
    throw lastError instanceof Error ? lastError : new Error(`${label} failed after retries`);
  }

  async uploadFile(
    localPath: string,
    key: string,
    contentType?: string
  ): Promise<StorageUploadResult> {
    const startedAt = new Date();
    try {
      await this.ensureBucket();
      const fileStat = await stat(localPath);
      const mime = contentType ?? inferMimeType(localPath);
      const originalFilename = path.basename(localPath);
      const checksumSha256 = await computeFileSha256(localPath);

      let etag: string | undefined;

      if (fileStat.size >= this.retryOpts.partSizeBytes) {
        // Streaming multipart upload with transient socket-hangup retries
        const completed = await this.withRetries(`MultipartUpload(${key})`, async () => {
          const controller = new AbortController();
          const timer = setTimeout(() => controller.abort(), Math.max(this.retryOpts.timeoutMs, 300_000));
          try {
            const upload = new Upload({
              client: this.client,
              params: {
                Bucket: this.bucket,
                Key: key,
                Body: createReadStream(localPath),
                ContentType: mime,
                Metadata: {
                  sha256: checksumSha256,
                  'original-filename': sanitizeS3MetadataValue(originalFilename),
                },
              },
              queueSize: 3,
              partSize: this.retryOpts.partSizeBytes,
              leavePartsOnError: false,
              abortController: controller,
            });
            return await upload.done();
          } finally {
            clearTimeout(timer);
          }
        });
        etag = completed.ETag?.replace(/"/g, '');
      } else {
        // Streaming single-part PutObjectCommand (re-opens fresh stream per retry attempt)
        const putResult = await this.withRetries(`PutObject(${key})`, async () => {
          const abort = new AbortController();
          const timer = setTimeout(() => abort.abort(), this.retryOpts.timeoutMs);
          try {
            return await this.client.send(
              new PutObjectCommand({
                Bucket: this.bucket,
                Key: key,
                Body: createReadStream(localPath),
                ContentLength: fileStat.size,
                ContentType: mime,
                Metadata: {
                  sha256: checksumSha256,
                  'original-filename': sanitizeS3MetadataValue(originalFilename),
                },
              }),
              { abortSignal: abort.signal }
            );
          } finally {
            clearTimeout(timer);
          }
        });
        etag = putResult.ETag?.replace(/"/g, '');
      }

      // Verify remote object existence and size after upload
      const verified = await this.headObject(key);
      if (!verified.exists || verified.sizeBytes !== fileStat.size) {
        throw new Error(
          `Upload verification failed for ${this.providerName}://${this.bucket}/${key} (expected ${fileStat.size} bytes, got ${verified.sizeBytes ?? 'missing'})`
        );
      }

      await recordActiveBoundaryCall({
        provider: this.providerName,
        modelName: 's3-compatible',
        toolName: 'uploadFile',
        startedAt,
        status: 'completed',
        inputSummary: `bucket=${this.bucket}, key=${key}, size=${fileStat.size}b`,
        outputSummary: `Uploaded & HEAD verified (${fileStat.size} bytes)`,
        sanitizedInput: { bucket: this.bucket, key, mime, sizeBytes: fileStat.size },
        sanitizedOutput: { etag: etag ?? verified.etag, checksumSha256 },
        artifactKeys: [key],
        usage: { bytesUploaded: fileStat.size },
        costUsd: null,
        costAvailable: false,
      }).catch(() => undefined);

      return {
        provider: this.providerName,
        bucket: this.bucket,
        key,
        etag: etag ?? verified.etag,
        checksumSha256,
        sizeBytes: fileStat.size,
        contentType: mime,
        originalFilename,
        uploadedAt: new Date(),
      };
    } catch (err) {
      await recordActiveBoundaryCall({
        provider: this.providerName,
        modelName: 's3-compatible',
        toolName: 'uploadFile',
        startedAt,
        status: 'failed',
        inputSummary: `bucket=${this.bucket}, key=${key}`,
        outputSummary: 'Object upload failed',
        costUsd: null,
        costAvailable: false,
        error: err,
      }).catch(() => undefined);
      throw err;
    }
  }

  async uploadBuffer(
    buffer: Buffer,
    key: string,
    contentType = 'application/octet-stream',
    originalFilename?: string
  ): Promise<StorageUploadResult> {
    await this.ensureBucket();
    const checksumSha256 = createHash('sha256').update(buffer).digest('hex');
    const filename = originalFilename ?? path.basename(key);

    const out = await this.withRetries(`PutBuffer(${key})`, async () =>
      this.client.send(
        new PutObjectCommand({
          Bucket: this.bucket,
          Key: key,
          Body: buffer,
          ContentLength: buffer.length,
          ContentType: contentType,
          Metadata: {
            sha256: checksumSha256,
            'original-filename': sanitizeS3MetadataValue(filename),
          },
        })
      )
    );

    return {
      provider: this.providerName,
      bucket: this.bucket,
      key,
      etag: out.ETag?.replace(/"/g, ''),
      checksumSha256,
      sizeBytes: buffer.length,
      contentType,
      originalFilename: filename,
      uploadedAt: new Date(),
    };
  }

  async downloadFile(key: string, localPath: string): Promise<number> {
    await mkdir(path.dirname(localPath), { recursive: true });
    await this.withRetries(`GetObject(${key})`, async () => {
      const out = await this.client.send(
        new GetObjectCommand({
          Bucket: this.bucket,
          Key: key,
        })
      );
      if (!out.Body) {
        throw new Error(`Storage object body missing for ${this.providerName}://${this.bucket}/${key}`);
      }
      const readable = out.Body as Readable;
      await pipeline(readable, createWriteStream(localPath));
    });
    const fileStat = await stat(localPath);
    return fileStat.size;
  }

  async exists(key: string): Promise<boolean> {
    const head = await this.headObject(key);
    return head.exists;
  }

  async headObject(key: string): Promise<ObjectHeadResult> {
    const startedAt = new Date();
    try {
      const out = await this.client.send(
        new HeadObjectCommand({
          Bucket: this.bucket,
          Key: key,
        })
      );
      await recordActiveBoundaryCall({
        provider: this.providerName,
        modelName: 's3-compatible',
        toolName: 'headObject',
        startedAt,
        status: 'completed',
        inputSummary: `bucket=${this.bucket}, key=${key}`,
        outputSummary: `Object exists (${out.ContentLength ?? 0} bytes)`,
        artifactKeys: [key],
        usage: { bytesChecked: out.ContentLength ?? 0 },
        costUsd: null,
        costAvailable: false,
      }).catch(() => undefined);
      return {
        exists: true,
        sizeBytes: out.ContentLength,
        etag: out.ETag?.replace(/"/g, ''),
        checksumSha256: out.Metadata?.sha256,
        contentType: out.ContentType,
        versionId: out.VersionId,
        objectLockMode: out.ObjectLockMode,
        objectLockRetainUntilDate: out.ObjectLockRetainUntilDate,
        legalHoldStatus: out.ObjectLockLegalHoldStatus,
      };
    } catch {
      return { exists: false };
    }
  }

  async getPresignedDownloadUrl(key: string, expiresInSeconds = 300): Promise<string> {
    const clampedSeconds = Math.max(1, Math.min(604_800, Math.floor(expiresInSeconds)));
    return getSignedUrl(
      this.client,
      new GetObjectCommand({
        Bucket: this.bucket,
        Key: key,
      }),
      { expiresIn: clampedSeconds }
    );
  }

  async deleteObject(key: string, options: DeleteObjectOptions = {}): Promise<void> {
    const head = await this.headObject(key);
    if (!head.exists) return;

    // Guard against silent deletion attempts on Object-Locked WORM objects
    if (head.legalHoldStatus === 'ON') {
      throw new Error(`Cannot delete locked object ${key}: active Legal Hold is ON.`);
    }
    if (
      head.objectLockRetainUntilDate &&
      head.objectLockRetainUntilDate.getTime() > Date.now() &&
      !(head.objectLockMode === 'GOVERNANCE' && options.bypassGovernanceRetention)
    ) {
      throw new Error(
        `Cannot delete locked object ${key}: ${head.objectLockMode ?? 'RETENTION'} lock active until ${head.objectLockRetainUntilDate.toISOString()}.`
      );
    }

    await this.client.send(
      new DeleteObjectCommand({
        Bucket: this.bucket,
        Key: key,
        VersionId: options.versionId,
        BypassGovernanceRetention: options.bypassGovernanceRetention,
      })
    );
  }

  /**
   * Inspects bucket-level Versioning and Object Lock configuration safely (read-only).
   */
  async getBucketLockInfo(): Promise<{
    versioningStatus: string;
    objectLockEnabled: boolean;
    defaultRetentionMode?: string;
    defaultRetentionDays?: number;
    defaultRetentionYears?: number;
    inspectionNote?: string;
  }> {
    let versioningStatus = 'Unknown';
    try {
      const ver = await this.client.send(new GetBucketVersioningCommand({ Bucket: this.bucket }));
      versioningStatus = ver.Status ?? 'DisabledOrNotSet';
    } catch (err) {
      versioningStatus = `Unavailable (${err instanceof Error ? err.name : 'error'})`;
    }

    try {
      const lock = await this.client.send(new GetObjectLockConfigurationCommand({ Bucket: this.bucket }));
      const rule = lock.ObjectLockConfiguration?.Rule?.DefaultRetention;
      return {
        versioningStatus,
        objectLockEnabled: lock.ObjectLockConfiguration?.ObjectLockEnabled === 'Enabled',
        defaultRetentionMode: rule?.Mode,
        defaultRetentionDays: rule?.Days,
        defaultRetentionYears: rule?.Years,
      };
    } catch (err) {
      const e = err as { name?: string; message?: string };
      return {
        versioningStatus,
        objectLockEnabled: false,
        inspectionNote: e.name ?? e.message ?? 'ObjectLockNotConfigured',
      };
    }
  }

  /**
   * Deletes a temporary local file ONLY after confirming remote object presence, size, and SHA-256 checksum.
   */
  async safeDeleteLocalAfterVerification(localPath: string, remoteKey: string): Promise<boolean> {
    const [fileStat, localSha256, head] = await Promise.all([
      stat(localPath),
      computeFileSha256(localPath),
      this.headObject(remoteKey),
    ]);
    if (!head.exists || head.sizeBytes !== fileStat.size) {
      throw new Error(
        `Refusing local delete of ${localPath}: remote ${remoteKey} missing or size mismatch.`
      );
    }
    if (head.checksumSha256 && head.checksumSha256 !== localSha256) {
      throw new Error(
        `Refusing local delete of ${localPath}: SHA-256 mismatch (local=${localSha256}, remote=${head.checksumSha256}).`
      );
    }
    await rm(localPath, { force: true });
    return true;
  }
}
