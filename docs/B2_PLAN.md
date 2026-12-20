# Backblaze B2 Storage Integration Plan (Approved with 12 Conditions)

## 1. Official Backblaze B2 S3-Compatible API Verification
- **Endpoint & Region:** `https://s3.us-east-005.backblazeb2.com` | Region: `us-east-005` | Bucket: `syatemWork`.
- **Addressing Style:** Use configurable `B2_FORCE_PATH_STYLE` (default `true` so mixed-case bucket names like `syatemWork` avoid lowercase TLS/DNS hostname mismatches, while remaining toggleable via env).
- **AWS SDK v3 Checksum Compatibility:** Configure `requestChecksumCalculation: 'WHEN_REQUIRED'` and `responseChecksumValidation: 'WHEN_REQUIRED'` on the B2 `S3Client` so AWS SDK v3 does not send unsupported `aws-chunked` trailing checksums during streaming multipart uploads.
- **Multipart Constraints:** Backblaze B2 requires a minimum `5 MiB` part size (except final part). Configure `@aws-sdk/lib-storage` `Upload` with `partSize: 5 * 1024 * 1024`, `queueSize: 3`, and `leavePartsOnError: false`.
- **Object Lock & Deletion Semantics:** Backblaze B2 buckets may have Versioning/File-Hide and Object Lock (Compliance/Governance/Legal Hold) enabled. Without `VersionId`, `DeleteObject` inserts a hide marker; locked versions reject deletion until retention/hold expires. Always inspect lock/retention metadata, never suppress errors silently, and never delete local files or R2 source objects before verifying target SHA-256 checksums.

---

## 2. Incremental Implementation Steps

### Step 1 — Install Streaming & Presigner SDK Packages
- Install `@aws-sdk/lib-storage` (streaming multipart uploads without full-file RAM buffering) and `@aws-sdk/s3-request-presigner` (short-lived presigned download URLs), reusing `@aws-sdk/client-s3`.

### Step 2 — Shared Storage Abstraction & Key Structure (`src/storage/`)
- `src/storage/interfaces.ts`: Define `ObjectStorageProvider` interface (`providerName`, `bucket`, `ensureBucket`, `uploadFile`, `uploadBuffer`, `downloadFile`, `exists`, `headObject`, `getPresignedDownloadUrl`, `deleteObject`, `safeDeleteLocalAfterVerification`), `ObjectMetadataResult`, `StorageUploadResult`.
- `src/storage/objectKeys.ts`: Implement clean `youtube-factory/` key builders (supporting `.ass` natively alongside `.srt`, scene voiceovers, stock footage, AI images, thumbnails, videos, and QA/fact-check JSON reports).
- `src/storage/r2Storage.ts`: Keep completely functional, implementing `ObjectStorageProvider` and adding `exists`, streaming `downloadFile`, and `getPresignedDownloadUrl` while preserving all existing R2 behavior (`STORAGE_PROVIDER=r2` stays default until B2 is verified).
- `src/storage/b2Storage.ts`: Implement `BackblazeB2StorageAdapter` on Backblaze B2 S3-compatible API using streaming multipart `Upload` for large files (`fs.createReadStream`), streaming downloads (`stream/promises.pipeline`), timeouts, exponential backoff retries, SHA-256 verification metadata (`x-amz-meta-sha256`), Object Lock safety checks, and short-lived presigned URLs.
- `src/storage/factory.ts`: Provider selector for `b2`, `r2`, or `local_s3` (RustFS emulator).

### Step 3 — Env Configuration, Docker Compose & MongoDB Models
- `src/config/env.ts` & `.env.example`: Add `STORAGE_PROVIDER` (`b2` | `r2` | `local_s3`, default `local_s3` / `r2` until verified), `B2_KEY_ID`, `B2_APPLICATION_KEY`, `B2_BUCKET_NAME`, `B2_ENDPOINT`, `B2_REGION`, `B2_FORCE_PATH_STYLE`, plus `assertB2Env`. Never log secret values.
- Add B2 target defaults (`syatemWork`, `us-east-005`, `https://s3.us-east-005.backblazeb2.com`) to `.env` with empty credential placeholders for user entry.
- `docker-compose.yml`: Keep existing `mongo`, `redis`, and `r2-local` (RustFS) intact and document B2 env pass-through via `.env` for future containerized API/worker services.
- `src/db/models/Asset.ts`, `VideoVersion.ts`, `Job.ts`: Keep all existing `r2*` fields intact and add optional generic fields (`storageProvider`, `storageBucket`, `storageKey`, `storageEtag`, `originalFilename`, `mimeType`, `uploadStatus`, `uploadedAt`, `qaReportKey`, `factCheckKey`).

### Step 4 — Pipeline Workers, Checksum-Verified Migration CLI & Testing
- `src/worker/stageExecutors.ts` & `src/workflow/orchestrator.ts` & `src/cli/phase2Cli.ts`: Route storage operations through `ObjectStorageProvider`, store generic + backward-compatible fields in MongoDB, upload `qa-report.json` and `factcheck.json`, and preserve `.ass`/`.srt` subtitles.
- Add standalone idempotent CLI command `npm run storage:migrate-r2-to-b2` (`--dry-run` supported) that copies objects from R2/local S3 to B2, verifies byte size + SHA-256 match, updates MongoDB pointers, and never auto-deletes R2 source objects.
- Add `tests/b2.integration.test.ts` covering unit behavior, streaming/multipart/presigned/SHA-256 verification on local RustFS (`mock`), and conditional real Backblaze B2 8-step + >5 MiB multipart integration test when `B2_KEY_ID` + `B2_APPLICATION_KEY` are configured in `.env`.
