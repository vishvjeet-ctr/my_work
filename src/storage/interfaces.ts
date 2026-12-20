import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';

export type StorageProviderName = 'r2' | 'b2' | 'local_s3';

export interface StorageUploadResult {
  provider: StorageProviderName;
  bucket: string;
  key: string;
  etag?: string;
  checksumSha256: string;
  sizeBytes: number;
  contentType: string;
  originalFilename?: string;
  uploadedAt: Date;
}

export interface ObjectHeadResult {
  exists: boolean;
  sizeBytes?: number;
  etag?: string;
  checksumSha256?: string;
  contentType?: string;
  versionId?: string;
  objectLockMode?: string;
  objectLockRetainUntilDate?: Date;
  legalHoldStatus?: string;
}

export interface DeleteObjectOptions {
  versionId?: string;
  bypassGovernanceRetention?: boolean;
}

export interface ObjectStorageProvider {
  readonly providerName: StorageProviderName;
  readonly bucket: string;

  ensureBucket(): Promise<void>;
  uploadFile(
    localPath: string,
    key: string,
    contentType?: string
  ): Promise<StorageUploadResult>;
  uploadBuffer(
    buffer: Buffer,
    key: string,
    contentType?: string,
    originalFilename?: string
  ): Promise<StorageUploadResult>;
  downloadFile(key: string, localPath: string): Promise<number>;
  exists(key: string): Promise<boolean>;
  headObject(key: string): Promise<ObjectHeadResult>;
  getPresignedDownloadUrl(key: string, expiresInSeconds?: number): Promise<string>;
  deleteObject(key: string, options?: DeleteObjectOptions): Promise<void>;
}

/**
 * Computes SHA-256 hex digest using streaming reads (zero full-file RAM buffering).
 */
export async function computeFileSha256(filePath: string): Promise<string> {
  return new Promise<string>((resolve, reject) => {
    const hash = createHash('sha256');
    const stream = createReadStream(filePath);
    stream.on('data', (chunk) => hash.update(chunk));
    stream.on('error', reject);
    stream.on('end', () => resolve(hash.digest('hex')));
  });
}

/**
 * Normalizes S3 user-metadata ASCII values safely.
 */
export function sanitizeS3MetadataValue(value: string): string {
  return value.replace(/[^\x20-\x7E]/g, '_').slice(0, 256);
}
