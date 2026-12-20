import { HeadBucketCommand, S3Client } from '@aws-sdk/client-s3';
import { BaseS3CompatibleStorage, S3RetryOptions } from './s3Base.js';

export interface BackblazeB2Config {
  keyId: string;
  applicationKey: string;
  bucketName: string;
  endpoint: string;
  region: string;
  forcePathStyle?: boolean;
  retryOptions?: Partial<S3RetryOptions>;
}

/**
 * Backblaze B2 object storage adapter using its official S3-Compatible API.
 * Configured with `requestChecksumCalculation: 'WHEN_REQUIRED'` to avoid unsupported
 * AWS SDK v3 `aws-chunked` trailers during multipart uploads, and path-style addressing
 * by default so mixed-case bucket names (e.g. `syatemWork`) work cleanly.
 */
export class BackblazeB2StorageAdapter extends BaseS3CompatibleStorage {
  private bucketVerified = false;

  constructor(private readonly config: BackblazeB2Config) {
    if (!config.keyId?.trim() || !config.applicationKey?.trim()) {
      throw new Error('Backblaze B2 requires B2_KEY_ID and B2_APPLICATION_KEY.');
    }
    if (!config.bucketName?.trim() || !config.endpoint?.trim() || !config.region?.trim()) {
      throw new Error('Backblaze B2 requires B2_BUCKET_NAME, B2_ENDPOINT, and B2_REGION.');
    }

    const client = new S3Client({
      endpoint: config.endpoint.trim(),
      region: config.region.trim(),
      credentials: {
        accessKeyId: config.keyId.trim(),
        secretAccessKey: config.applicationKey.trim(),
      },
      forcePathStyle: config.forcePathStyle ?? true,
      requestChecksumCalculation: 'WHEN_REQUIRED',
      responseChecksumValidation: 'WHEN_REQUIRED',
      maxAttempts: 1, // Retries are handled by BaseS3CompatibleStorage.withRetries using fresh file streams
    });

    super('b2', config.bucketName.trim(), client, config.retryOptions);
  }

  /**
   * Verifies private B2 bucket access via HeadBucket (does not auto-create buckets
   * since scoped B2 Application Keys typically lack bucket-creation privileges).
   */
  async ensureBucket(): Promise<void> {
    if (this.bucketVerified) return;
    await this.client.send(new HeadBucketCommand({ Bucket: this.bucket }));
    this.bucketVerified = true;
  }
}
