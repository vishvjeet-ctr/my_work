import { AppEnv, assertStorageEnv, resolveR2Endpoint } from '../config/env.js';
import { BackblazeB2StorageAdapter } from './b2Storage.js';
import { ObjectStorageProvider, StorageProviderName } from './interfaces.js';
import { R2StorageAdapter } from './r2Storage.js';

/**
 * Creates the configured object storage backend (`b2`, `r2`, or `local_s3`),
 * optionally overriding provider or target bucket (used for per-record mixed retrieval).
 */
export function createObjectStorage(
  env: AppEnv,
  overrideProvider?: StorageProviderName,
  bucketOverride?: string
): ObjectStorageProvider {
  const provider = overrideProvider ?? env.STORAGE_PROVIDER;

  if (provider === 'b2') {
    const effective = { ...env, STORAGE_PROVIDER: 'b2' as const };
    assertStorageEnv(effective);
    return new BackblazeB2StorageAdapter({
      keyId: effective.B2_KEY_ID!,
      applicationKey: effective.B2_APPLICATION_KEY!,
      bucketName: bucketOverride?.trim() || effective.B2_BUCKET_NAME,
      endpoint: effective.B2_ENDPOINT,
      region: effective.B2_REGION,
      forcePathStyle: effective.B2_FORCE_PATH_STYLE,
    });
  }

  return new R2StorageAdapter({
    endpoint: provider === 'local_s3' && !env.R2_ENDPOINT?.trim() ? 'http://127.0.0.1:9000' : resolveR2Endpoint(env),
    region: env.R2_REGION,
    bucket: bucketOverride?.trim() || env.R2_BUCKET,
    accessKeyId: env.R2_ACCESS_KEY_ID,
    secretAccessKey: env.R2_SECRET_ACCESS_KEY,
    forcePathStyle: env.R2_FORCE_PATH_STYLE,
  });
}
