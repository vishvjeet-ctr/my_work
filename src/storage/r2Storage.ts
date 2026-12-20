import { CreateBucketCommand, HeadBucketCommand, S3Client } from '@aws-sdk/client-s3';
import { BaseS3CompatibleStorage } from './s3Base.js';

export interface R2StorageConfig {
  endpoint: string;
  region: string;
  bucket: string;
  accessKeyId: string;
  secretAccessKey: string;
  forcePathStyle: boolean;
}

export interface R2UploadResult {
  bucket: string;
  key: string;
  etag?: string;
  checksumSha256: string;
  sizeBytes: number;
  uploadedAt: Date;
}

/**
 * S3-compatible object storage adapter targeting Cloudflare R2 and local S3/RustFS emulators.
 * Preserved cleanly alongside BackblazeB2StorageAdapter during migration.
 */
export class R2StorageAdapter extends BaseS3CompatibleStorage {
  private bucketVerified = false;

  constructor(private readonly config: R2StorageConfig) {
    const isLocalEmulator =
      config.endpoint.includes('127.0.0.1') || config.endpoint.includes('localhost');
    const resolvedRegion = isLocalEmulator && config.region === 'auto' ? 'us-east-1' : config.region || 'auto';

    const client = new S3Client({
      endpoint: config.endpoint,
      region: resolvedRegion,
      credentials: {
        accessKeyId: config.accessKeyId,
        secretAccessKey: config.secretAccessKey,
      },
      forcePathStyle: config.forcePathStyle,
    });

    super(isLocalEmulator ? 'local_s3' : 'r2', config.bucket, client);
  }

  async ensureBucket(): Promise<void> {
    if (this.bucketVerified) return;
    try {
      await this.client.send(new HeadBucketCommand({ Bucket: this.bucket }));
      this.bucketVerified = true;
    } catch {
      try {
        await this.client.send(new CreateBucketCommand({ Bucket: this.bucket }));
      } catch (err) {
        const name = err instanceof Error ? err.name : '';
        if (name !== 'BucketAlreadyOwnedByYou' && name !== 'BucketAlreadyExists') {
          throw err;
        }
      }
      this.bucketVerified = true;
    }
  }
}
