import { AppEnv } from '../config/env.js';
import { createObjectStorage } from './factory.js';
import { ObjectHeadResult, ObjectStorageProvider, StorageProviderName } from './interfaces.js';

export interface StoredRecordLocation {
  storageProvider?: StorageProviderName;
  storageBucket?: string;
  storageKey?: string;
  r2Bucket?: string;
  r2Key?: string;
  masterR2Bucket?: string;
  masterR2Key?: string;
  masterKey?: string;
  previewKey?: string;
  previewR2Key?: string;
  thumbnailKey?: string;
  thumbnailR2Key?: string;
  subtitlesKey?: string;
  subtitlesR2Key?: string;
  qaReportKey?: string;
}

export type VideoArtifactKind = 'master' | 'preview' | 'thumbnail' | 'subtitles' | 'qa_report';

/**
 * Resolves the authoritative storage provider of an existing MongoDB Asset or VideoVersion.
 * Never blindly uses global STORAGE_PROVIDER for historical records.
 */
export function resolveRecordStorageProvider(record: StoredRecordLocation): StorageProviderName {
  if (record.storageProvider) {
    return record.storageProvider;
  }
  if (record.r2Key || record.masterR2Key) {
    return 'r2';
  }
  throw new Error('Cannot resolve storage provider: record lacks storageProvider and legacy r2Key/masterR2Key.');
}

/**
 * Resolves the authoritative bucket name stored on a MongoDB Asset or VideoVersion.
 */
export function resolveRecordBucket(
  env: AppEnv,
  provider: StorageProviderName,
  record: StoredRecordLocation
): string {
  const explicit = record.storageBucket ?? record.r2Bucket ?? record.masterR2Bucket;
  if (explicit?.trim()) {
    return explicit.trim();
  }
  return provider === 'b2' ? env.B2_BUCKET_NAME : env.R2_BUCKET;
}

/**
 * Resolves the remote object key for an Asset or a specific VideoVersion artifact.
 */
export function resolveVideoArtifactKey(record: StoredRecordLocation, kind: VideoArtifactKind): string | undefined {
  switch (kind) {
    case 'master':
      return record.masterKey ?? record.masterR2Key;
    case 'preview':
      return record.previewKey ?? record.previewR2Key;
    case 'thumbnail':
      return record.thumbnailKey ?? record.thumbnailR2Key;
    case 'subtitles':
      return record.subtitlesKey ?? record.subtitlesR2Key;
    case 'qa_report':
      return record.qaReportKey;
  }
}

/**
 * Returns an ObjectStorageProvider bound strictly to the provider and bucket on the MongoDB record.
 */
export function getStorageForRecord(
  env: AppEnv,
  record: StoredRecordLocation,
  cachedProviders?: Map<string, ObjectStorageProvider>
): { providerName: StorageProviderName; bucket: string; adapter: ObjectStorageProvider } {
  const providerName = resolveRecordStorageProvider(record);
  const bucket = resolveRecordBucket(env, providerName, record);
  const cacheKey = `${providerName}:${bucket}`;

  const cached = cachedProviders?.get(cacheKey);
  if (cached) {
    return { providerName, bucket, adapter: cached };
  }

  const adapter = createObjectStorage(env, providerName, bucket);
  cachedProviders?.set(cacheKey, adapter);
  return { providerName, bucket, adapter };
}

/**
 * Streams an Asset object down to `destPath` using its own MongoDB storageProvider/bucket/key.
 */
export async function retrieveAssetFromRecord(
  env: AppEnv,
  record: StoredRecordLocation,
  destPath: string
): Promise<{ providerName: StorageProviderName; bucket: string; key: string; bytes: number }> {
  const key = record.storageKey ?? record.r2Key;
  if (!key) {
    throw new Error('Asset record has no storageKey or r2Key.');
  }
  const { providerName, bucket, adapter } = getStorageForRecord(env, record);
  const bytes = await adapter.downloadFile(key, destPath);
  return { providerName, bucket, key, bytes };
}

/**
 * Inspects an Asset or VideoVersion artifact strictly on the storage provider stored in its MongoDB record.
 */
export async function headRecordObject(
  env: AppEnv,
  record: StoredRecordLocation,
  explicitKey?: string
): Promise<{ providerName: StorageProviderName; bucket: string; key: string; head: ObjectHeadResult }> {
  const key = explicitKey ?? record.storageKey ?? record.r2Key ?? record.masterKey ?? record.masterR2Key;
  if (!key) {
    throw new Error('Record has no object key to inspect.');
  }
  const { providerName, bucket, adapter } = getStorageForRecord(env, record);
  const head = await adapter.headObject(key);
  return { providerName, bucket, key, head };
}

/**
 * Generates a short-lived presigned download URL for a specific Asset or VideoVersion artifact
 * using the record's own stored provider and bucket.
 */
export async function getPresignedUrlForRecord(
  env: AppEnv,
  record: StoredRecordLocation,
  keyOverride?: string,
  expiresInSeconds = 300
): Promise<{ providerName: StorageProviderName; bucket: string; key: string; url: string }> {
  const key = keyOverride ?? record.storageKey ?? record.r2Key ?? record.masterKey ?? record.masterR2Key;
  if (!key) {
    throw new Error('Record has no object key for presigned URL.');
  }
  const { providerName, bucket, adapter } = getStorageForRecord(env, record);
  const url = await adapter.getPresignedDownloadUrl(key, expiresInSeconds);
  return { providerName, bucket, key, url };
}
