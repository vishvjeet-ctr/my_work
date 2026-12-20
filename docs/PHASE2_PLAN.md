# Phase 2 Implementation Plan — Persistent Workflow Engine

## 1. Objective & Scope Guardrails
Upgrade the verified Phase 1 local CLI pipeline into a persistent, crash-recoverable, distributed workflow engine using:
- **MongoDB 7+ Replica Set (`rs0`) + Mongoose** (durable source of truth, ACID transactions, normalized collections)
- **Redis 7 + BullMQ** (at-least-once job delivery, custom `jobId` deduplication, backoff)
- **Transactional Outbox (`OutboxEvent`) + Outbox Relay** (atomic state + dispatch intent)
- **Idempotent Workers with Leases, Fencing Tokens & Heartbeats** (`WorkflowStageRun` + `LeaseReclaimer`)
- **Cloudflare R2 (`@aws-sdk/client-s3`)** for durable object storage (audio, visuals, subtitles, thumbnails, master/preview MP4s) with local MinIO S3 gateway in Docker for offline dev/testing.

**Strictly Out of Scope (Deferred to Phases 3–5):**
- YouTube OAuth, uploads, reconciliation (`Phase 4`)
- Telegram approval bot callbacks (`Phase 3`)
- Automated topic/trend discovery (`Phase 5`)
- Rewriting working Phase 1 Kokoro TTS, FFmpeg renderer, subtitles, or QA checks.

---

## 2. Incremental Implementation Steps

### Step 1 — Infrastructure & Environment (`docker-compose.yml`, `.env.example`, `src/config/env.ts`)
- Add `docker-compose.yml` defining:
  - `mongo` (`mongo:7`, `--replSet rs0 --bind_ip_all`, auto-init `rs0` healthcheck with `127.0.0.1:27017` so Windows/Linux host processes connect natively with full replica-set transaction support)
  - `redis` (`redis:7-alpine`, `--appendonly yes --maxmemory-policy noeviction`)
  - `minio` (`minio/minio` on ports `9000`/`9001` with `yt-factory-media` bucket initialization for local S3-compatible R2 emulation)
- Extend `src/config/env.ts` cleanly with optional Phase 2 vars (`MONGODB_URI`, `REDIS_URL`, `R2_ENDPOINT`, `R2_ACCOUNT_ID`, `R2_BUCKET`, `R2_ACCESS_KEY_ID`, `R2_SECRET_ACCESS_KEY`, `R2_FORCE_PATH_STYLE`, `WORKER_LEASE_MS`, `WORKER_HEARTBEAT_MS`, `OUTBOX_POLL_MS`, `RECLAIMER_POLL_MS`) while keeping all Phase 1 tests working without requiring MongoDB/Redis/R2 env vars.
- Sanitize `.env.example` so no real keys appear in the example template.

### Step 2 — Modular Single-Scene Extraction in Phase 1 (Non-Breaking)
- Extract `synthesizeSingleSceneVoice(...)` from `src/pipeline/voiceGenerator.ts`
- Extract `generateSingleSceneVisual(...)` and `generateThumbnailAsset(...)` from `src/pipeline/visualGenerator.ts`
- Keep `generateVoiceovers(...)`, `generateVisualAssets(...)`, and `src/cli/runOnce.ts` signature/behavior 100% identical so all existing Phase 1 CLI commands and tests stay untouched.

### Step 3 — Mongoose Models & Database Connection (`src/db/*`)
Create normalized collections per `docs/PROJECT_TRACKER.md`:
1. `Workflow` (`workflows`) — Workflow template registry (`youtube_longform_v1`)
2. `Topic` (`topics`) — Manual topic briefs
3. `Job` (`jobs`) — Durable job record (`status`, `currentStage`, `rewindEpoch`, `maxBudgetUsd`, `totalCostUsd`, `topicSnapshot`, `outputSummary`, `lastError`)
4. `WorkflowStageRun` (`workflow_stage_runs`) — Granular stage & scene execution units with:
   - `{ jobId, stageName, workUnitKey }` unique partial index where `status in ['queued', 'leased', 'running']`
   - `{ jobId, stageName, workUnitKey, rewindEpoch }` unique partial index where `status == 'completed'`
   - `leaseToken`, `leaseExpiresAt`, `lastHeartbeatAt`, `workerId`, `attempt`, `maxAttempts`, `inputDigest`, `outputRef`
5. `WorkflowEvent` (`workflow_events`) — Immutable audit log
6. `OutboxEvent` (`outbox_events`) — Transactional outbox (`eventId`, `status`, `relayWorkerId`, `relayLeaseExpiresAt`, `attempts`, `payload`)
7. `Script` (`scripts`) — `ScriptDocument` + `FactCheckReport`
8. `Scene` (`scenes`) — Normalized storyboard scenes
9. `Asset` (`assets`) — Provenance, disclosure metadata, checksums, and R2 storage keys (`r2Bucket`, `r2Key`, `r2Etag`)
10. `SceneAsset` (`scene_assets`) — Scene-to-Asset junction table (`role`, `sortOrder`, `clipStartMs`, `clipDurationMs`)
11. `VideoVersion` (`video_versions`) — Final MP4/preview/thumbnail/subtitles R2 keys, credits, disclosure summary, QA report
12. `ProviderUsageLog` (`provider_usage_logs`) — Per-call token/cost/compute telemetry linked to `jobId` and `stageRunId`

### Step 4 — R2 Storage Adapter (`src/storage/r2Storage.ts`)
- Implement `R2StorageAdapter` on `@aws-sdk/client-s3` supporting:
  - `ensureBucket()`, `uploadFile()`, `downloadFile()`, `headObject()`, `exists()`
  - Deterministic key hierarchy `jobs/{jobId}/...`
  - Works seamlessly against Cloudflare R2 (`https://{accountId}.r2.cloudflarestorage.com`) and local MinIO (`http://127.0.0.1:9000`, `forcePathStyle: true`).

### Step 5 — Orchestrator, Outbox Relay, BullMQ Queue & Idempotent Workers (`src/workflow/*`, `src/queue/*`, `src/worker/*`)
- `WorkflowOrchestrator`:
  - `enqueueJob(topicInput, options)` inside MongoDB `session.withTransaction`: creates `Topic`, `Job`, `WorkflowStageRun('script', 'main')`, `OutboxEvent`, `WorkflowEvent`.
  - `seedFromPhase1Run(...)`: ingests verified `live_ai_agents_001` checkpoints (script, fact-check, storyboard, scene assets) into MongoDB + R2 so render/QA or full worker flow executes cleanly on real production data without paid API spend.
- `OutboxRelay`:
  - Atomically claims due `OutboxEvent` rows with a relay lease, pushes to BullMQ with `{ jobId: outboxEvent.eventId }`, then marks `dispatched`.
- `StageWorker` + `LeaseReclaimer`:
  - Acquires atomic lease + unique `leaseToken`; maintains heartbeat loop; checks budget against MongoDB `ProviderUsageLog` before external calls; hydrates upstream assets from R2 when missing from local scratch; commits stage outputs + next `WorkflowStageRun` + `OutboxEvent` inside `session.withTransaction` guarded by `leaseToken` fencing.
  - Parallel scene fan-out from `storyboard` -> `N x voice_scene` + `N x visual_scene`, synchronized via an atomic completion barrier inside transaction to spawn a single `render` stage.
  - `LeaseReclaimer`: recovers expired stage leases, expired outbox relay leases, AND reconciles orphaned queued stages if Redis restarts/flushes.

### Step 6 — Phase 2 CLI (`src/cli/phase2Cli.ts`) & Verification Suite (`tests/phase2.infra.test.ts`)
- Install `mongoose`, `bullmq`, `ioredis`, `@aws-sdk/client-s3` (keeping dependencies minimal).
- Run Docker stack (`mongo` rs0, `redis`, `minio`), verify `npm run typecheck`, `npm run build`, Phase 1 `npm test`, and execute full Phase 2 infrastructure, crash-recovery, duplicate-delivery, Redis restart, MongoDB transaction recovery, and live-artifact workload tests.
