import { createHash, randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import { Types } from 'mongoose';
import { withMongoTransaction } from '../db/connection.js';
import {
  AssetModel,
  IJob,
  JobModel,
  OutboxEventModel,
  ProviderUsageLogModel,
  SceneAssetModel,
  SceneModel,
  ScriptModel,
  StageName,
  TopicModel,
  VideoVersionModel,
  WorkflowEventModel,
  WorkflowModel,
  WorkflowStageRunModel,
} from '../db/models/index.js';
import { StageDispatchPayload } from '../queue/bullmq.js';
import { ObjectStorageProvider, StorageProviderName } from '../storage/interfaces.js';
import { inferMimeType, ObjectKeys } from '../storage/objectKeys.js';
import {
  AssetRecord,
  AssetRecordSchema,
  FactCheckReportSchema,
  ScriptDocumentSchema,
  StoryboardSchema,
  TopicInput,
  TopicInputSchema,
} from '../types/pipeline.js';
import { runBinary } from '../utils/processRunner.js';

export const DEFAULT_WORKFLOW_KEY = 'youtube_longform_v1';

/**
 * Ensures the default workflow definition document exists in MongoDB.
 */
export async function ensureDefaultWorkflow(): Promise<void> {
  await WorkflowModel.updateOne(
    { key: DEFAULT_WORKFLOW_KEY },
    {
      $setOnInsert: {
        key: DEFAULT_WORKFLOW_KEY,
        name: 'YouTube Long-Form Video Factory v1',
        description: 'End-to-end automated YouTube video production workflow',
        stages: ['script', 'fact_check', 'storyboard', 'voice_scene', 'visual_scene', 'render', 'qa'],
        active: true,
      },
    },
    { upsert: true }
  );
}

/**
 * Enqueues a new video generation job atomically inside a MongoDB replica-set transaction:
 * creates Topic, Job, initial WorkflowStageRun ('script'), OutboxEvent, and WorkflowEvent.
 */
export async function enqueueWorkflowJob(
  rawTopic: TopicInput,
  options: {
    mode: 'mock' | 'live';
    runId?: string;
    maxBudgetUsd?: number;
    actor?: string;
    existingTopicId?: Types.ObjectId;
    researchBrief?: Record<string, unknown>;
  }
): Promise<{ job: IJob; initialStageRunId: string; outboxEventId: string }> {
  const topicInput = TopicInputSchema.parse(rawTopic);
  const runId = options.runId ?? `job_${Date.now()}_${randomUUID().slice(0, 6)}`;
  await ensureDefaultWorkflow();

  return withMongoTransaction(async (session) => {
    let topicId = options.existingTopicId;
    if (topicId) {
      const existingTopic = await TopicModel.findById(topicId).session(session);
      if (!existingTopic) {
        throw new Error(`Cannot enqueue: Topic ${topicId.toString()} not found.`);
      }
      if (existingTopic.approvalState === 'awaiting_approval' || existingTopic.status === 'awaiting_approval') {
        throw new Error(`Approval gate blocked enqueue: Topic "${existingTopic.title}" is awaiting approval.`);
      }
      if (existingTopic.approvalState === 'rejected' || existingTopic.status === 'rejected') {
        throw new Error(`Approval gate blocked enqueue: Topic "${existingTopic.title}" was rejected.`);
      }
      await TopicModel.updateOne({ _id: topicId }, { $set: { status: 'queued' } }, { session });
    } else {
      const [topicDoc] = await TopicModel.create(
        [
          {
            title: topicInput.topic,
            goal: topicInput.goal,
            audience: topicInput.audience,
            language: topicInput.language,
            targetDurationSec: topicInput.targetDurationSec,
            narrationStyle: topicInput.narrationStyle,
            source: 'manual',
            status: 'queued',
          },
        ],
        { session }
      );
      topicId = topicDoc!._id;
    }

    const [jobDoc] = await JobModel.create(
      [
        {
          runId,
          workflowKey: DEFAULT_WORKFLOW_KEY,
          topicId,
          mode: options.mode,
          status: 'queued',
          currentStage: 'script',
          rewindEpoch: 0,
          maxBudgetUsd: options.maxBudgetUsd ?? 2.0,
          totalCostUsd: 0,
          topicSnapshot: topicInput,
          researchBrief: options.researchBrief,
        },
      ],
      { session }
    );

    const stageRunId = new Types.ObjectId();
    const outboxEventId = randomUUID();

    const payload: StageDispatchPayload = {
      eventId: outboxEventId,
      jobId: jobDoc!._id.toString(),
      runId,
      stageRunId: stageRunId.toString(),
      stageName: 'script',
      workUnitKey: 'main',
      rewindEpoch: 0,
    };

    await WorkflowStageRunModel.create(
      [
        {
          _id: stageRunId,
          jobId: jobDoc!._id,
          stageName: 'script',
          workUnitKey: 'main',
          rewindEpoch: 0,
          status: 'queued',
          attempt: 0,
          maxAttempts: 3,
          idempotencyKey: `${runId}:0:script:main`,
        },
      ],
      { session }
    );

    await OutboxEventModel.create(
      [
        {
          eventId: outboxEventId,
          eventType: 'stage.dispatch',
          jobId: jobDoc!._id,
          stageRunId,
          payload: payload as unknown as Record<string, unknown>,
          status: 'pending',
          availableAt: new Date(),
        },
      ],
      { session }
    );

    await WorkflowEventModel.create(
      [
        {
          jobId: jobDoc!._id,
          stageRunId,
          stageName: 'script',
          workUnitKey: 'main',
          eventType: 'job.enqueued',
          actor: options.actor ?? 'cli',
          payload: { runId, mode: options.mode, topic: topicInput.topic },
        },
      ],
      { session }
    );

    return {
      job: jobDoc!,
      initialStageRunId: stageRunId.toString(),
      outboxEventId,
    };
  });
}

/**
 * Seeds a Phase 2 job directly from an existing verified Phase 1 checkpoint directory
 * (e.g. `live_ai_agents_001`), uploads all existing WAV/MP4 assets to R2, and enqueues
 * the `render` stage via the Transactional Outbox — exercising the real live workload cleanly
 * with zero redundant external API calls.
 */
export async function seedJobFromPhase1Run(params: {
  sourceRunId: string;
  targetRunId?: string;
  outputsRoot: string;
  ffprobePath: string;
  storage?: ObjectStorageProvider;
  /** @deprecated Prefer `storage`; preserved for backward compatibility. */
  r2?: ObjectStorageProvider;
  actor?: string;
}): Promise<{ job: IJob; renderStageRunId: string; uploadedAssetsCount: number }> {
  const { sourceRunId, outputsRoot, ffprobePath } = params;
  const storage = params.storage ?? params.r2;
  if (!storage) {
    throw new Error('seedJobFromPhase1Run requires an ObjectStorageProvider instance.');
  }
  const targetRunId = params.targetRunId ?? `p2_${sourceRunId}_${Date.now()}`;

  const scriptRaw = await readFile(path.join(outputsRoot, 'scripts', `${sourceRunId}_script.json`), 'utf8');
  const factRaw = await readFile(path.join(outputsRoot, 'reports', `${sourceRunId}_fact_check.json`), 'utf8');
  const storyboardRaw = await readFile(path.join(outputsRoot, 'scripts', `${sourceRunId}_storyboard.json`), 'utf8');

  const scriptDoc = ScriptDocumentSchema.parse(JSON.parse(scriptRaw));
  const factReport = FactCheckReportSchema.parse(JSON.parse(factRaw));
  const storyboard = StoryboardSchema.parse(JSON.parse(storyboardRaw));

  await ensureDefaultWorkflow();

  // Pre-upload all scene voice & visual assets + thumbnail to R2 before atomic MongoDB registration
  const jobObjectId = new Types.ObjectId();
  const stagedAssets: Array<{
    assetKey: string;
    record: AssetRecord;
    storageProvider: StorageProviderName;
    storageBucket: string;
    storageKey: string;
    storageEtag?: string;
    originalFilename: string;
    mimeType: string;
    uploadedAt: Date;
    sceneIndex?: number;
    role?: 'voiceover' | 'primary_visual';
    clipDurationMs?: number;
  }> = [];

  for (const scene of storyboard.scenes) {
    const audioPath = path.join(outputsRoot, 'audio', sourceRunId, `${scene.sceneId}.wav`);
    const metaPath = path.join(outputsRoot, 'visuals', sourceRunId, `${scene.sceneId}.meta.json`);
    if (!existsSync(audioPath) || !existsSync(metaPath)) {
      throw new Error(`Missing Phase 1 checkpoint asset for ${scene.sceneId} under ${outputsRoot}`);
    }

    const audioBuf = await readFile(audioPath);
    const audioStat = await stat(audioPath);
    const probe = await runBinary(ffprobePath, [
      '-v',
      'quiet',
      '-print_format',
      'json',
      '-show_streams',
      '-show_format',
      audioPath,
    ]);
    const parsedProbe = JSON.parse(probe.stdout) as {
      streams?: Array<{ sample_rate?: string }>;
      format?: { duration?: string };
    };
    const durationMs = Math.round(Number(parsedProbe.format?.duration ?? 0) * 1000);
    const sampleRateHz = Number(parsedProbe.streams?.[0]?.sample_rate ?? 24000);

    const audioRemoteKey = ObjectKeys.sceneVoiceover(targetRunId, scene.sceneId);
    const audioUpload = await storage.uploadFile(audioPath, audioRemoteKey, 'audio/wav');

    const voiceRecord: AssetRecord = {
      id: `voice_${scene.sceneId}`,
      assetType: 'voiceover',
      sourceType: 'kokoro_tts',
      provider: 'kokoro',
      licenseType: 'Apache 2.0 (Kokoro-82M)',
      attributionRequired: false,
      isAiGenerated: true,
      isRealistic: false,
      requiresDisclosure: false,
      disclosureReason: 'Local Kokoro-82M synthesized narration.',
      localPath: audioPath,
      checksumSha256: createHash('sha256').update(audioBuf).digest('hex'),
      sampleRateHz,
      durationMs,
      fileSizeBytes: audioStat.size,
    };
    stagedAssets.push({
      assetKey: voiceRecord.id,
      record: voiceRecord,
      storageProvider: audioUpload.provider,
      storageBucket: audioUpload.bucket,
      storageKey: audioUpload.key,
      storageEtag: audioUpload.etag,
      originalFilename: audioUpload.originalFilename ?? path.basename(audioPath),
      mimeType: audioUpload.contentType,
      uploadedAt: audioUpload.uploadedAt,
      sceneIndex: scene.sceneIndex,
      role: 'voiceover',
      clipDurationMs: durationMs,
    });

    const visMeta = AssetRecordSchema.parse(JSON.parse(await readFile(metaPath, 'utf8')));
    if (!existsSync(visMeta.localPath)) {
      throw new Error(`Missing visual file referenced by ${metaPath}: ${visMeta.localPath}`);
    }
    const visExt = path.extname(visMeta.localPath) || '.mp4';
    const visRemoteKey =
      visExt.toLowerCase() === '.mp4'
        ? ObjectKeys.sceneStockFootageAsset(targetRunId, scene.sceneId, visExt)
        : ObjectKeys.sceneImageAsset(targetRunId, scene.sceneId, visExt);
    const visContentType = inferMimeType(visMeta.localPath);
    const visUpload = await storage.uploadFile(visMeta.localPath, visRemoteKey, visContentType);

    stagedAssets.push({
      assetKey: visMeta.id,
      record: visMeta,
      storageProvider: visUpload.provider,
      storageBucket: visUpload.bucket,
      storageKey: visUpload.key,
      storageEtag: visUpload.etag,
      originalFilename: visUpload.originalFilename ?? path.basename(visMeta.localPath),
      mimeType: visUpload.contentType,
      uploadedAt: visUpload.uploadedAt,
      sceneIndex: scene.sceneIndex,
      role: 'primary_visual',
      clipDurationMs: durationMs,
    });
  }

  const thumbPath = path.join(outputsRoot, 'thumbnails', `${sourceRunId}_thumbnail.png`);
  if (existsSync(thumbPath)) {
    const thumbBuf = await readFile(thumbPath);
    const thumbExt = path.extname(thumbPath) || '.png';
    const thumbUpload = await storage.uploadFile(
      thumbPath,
      ObjectKeys.thumbnail(targetRunId, thumbExt),
      inferMimeType(thumbPath)
    );
    stagedAssets.push({
      assetKey: 'thumbnail_main',
      record: {
        id: 'thumbnail_main',
        assetType: 'thumbnail',
        sourceType: 'stock_pixabay',
        provider: 'pixabay',
        licenseType: 'Pixabay Content License',
        attributionRequired: false,
        isAiGenerated: false,
        isRealistic: false,
        requiresDisclosure: false,
        localPath: thumbPath,
        checksumSha256: createHash('sha256').update(thumbBuf).digest('hex'),
        width: 1920,
        height: 1080,
        fileSizeBytes: thumbBuf.length,
      },
      storageProvider: thumbUpload.provider,
      storageBucket: thumbUpload.bucket,
      storageKey: thumbUpload.key,
      storageEtag: thumbUpload.etag,
      originalFilename: thumbUpload.originalFilename ?? path.basename(thumbPath),
      mimeType: thumbUpload.contentType,
      uploadedAt: thumbUpload.uploadedAt,
    });
  }

  return withMongoTransaction(async (session) => {
    const [topicDoc] = await TopicModel.create(
      [
        {
          title: scriptDoc.workingTitle,
          goal: `Seeded from verified Phase 1 run ${sourceRunId}`,
          audience: 'developers, tech enthusiasts, and curious learners',
          language: 'en',
          targetDurationSec: 180,
          narrationStyle: 'professional technology explainer',
          source: 'manual',
          status: 'in_progress',
        },
      ],
      { session }
    );

    const [jobDoc] = await JobModel.create(
      [
        {
          _id: jobObjectId,
          runId: targetRunId,
          workflowKey: DEFAULT_WORKFLOW_KEY,
          topicId: topicDoc!._id,
          mode: 'live',
          status: 'running',
          currentStage: 'render',
          rewindEpoch: 0,
          maxBudgetUsd: 2.0,
          totalCostUsd: 0,
          startedAt: new Date(),
          topicSnapshot: {
            topic: scriptDoc.workingTitle,
            goal: `Seeded from verified Phase 1 run ${sourceRunId}`,
            audience: 'developers, tech enthusiasts, and curious learners',
            language: 'en',
            targetDurationSec: 180,
            narrationStyle: 'professional technology explainer',
          },
        },
      ],
      { session }
    );

    await ScriptModel.create(
      [
        {
          jobId: jobObjectId,
          rewindEpoch: 0,
          version: 1,
          scriptDocument: scriptDoc,
          factCheckReport: factReport,
          factCheckedAt: new Date(),
        },
      ],
      { session }
    );

    const assetDurationMap = new Map<number, number>();
    for (const item of stagedAssets) {
      if (item.role === 'voiceover' && item.sceneIndex !== undefined && item.clipDurationMs) {
        assetDurationMap.set(item.sceneIndex, item.clipDurationMs);
      }
    }

    await SceneModel.insertMany(
      storyboard.scenes.map((s) => ({
        jobId: jobObjectId,
        rewindEpoch: 0,
        ...s,
        actualAudioDurationMs: assetDurationMap.get(s.sceneIndex),
      })),
      { session }
    );

    for (const item of stagedAssets) {
      const [assetDoc] = await AssetModel.create(
        [
          {
            jobId: jobObjectId,
            assetKey: item.assetKey,
            ...item.record,
            storageProvider: item.storageProvider,
            storageBucket: item.storageBucket,
            storageKey: item.storageKey,
            storageEtag: item.storageEtag,
            originalFilename: item.originalFilename,
            mimeType: item.mimeType,
            uploadStatus: 'completed',
            uploadedAt: item.uploadedAt,
            r2Bucket: item.storageBucket,
            r2Key: item.storageKey,
            r2Etag: item.storageEtag,
            r2UploadedAt: item.uploadedAt,
          },
        ],
        { session }
      );

      if (item.sceneIndex !== undefined && item.role && item.clipDurationMs) {
        await SceneAssetModel.create(
          [
            {
              jobId: jobObjectId,
              rewindEpoch: 0,
              sceneIndex: item.sceneIndex,
              assetId: assetDoc!._id,
              assetKey: item.assetKey,
              role: item.role,
              sortOrder: 0,
              clipStartMs: 0,
              clipDurationMs: item.clipDurationMs,
            },
          ],
          { session }
        );
      }
    }

    const completedTime = new Date();
    const completedStages: Array<{ stageName: StageName; workUnitKey: string; sceneIndex?: number }> = [
      { stageName: 'script', workUnitKey: 'main' },
      { stageName: 'fact_check', workUnitKey: 'main' },
      { stageName: 'storyboard', workUnitKey: 'main' },
      ...storyboard.scenes.map((s) => ({
        stageName: 'voice_scene' as const,
        workUnitKey: s.sceneId,
        sceneIndex: s.sceneIndex,
      })),
      ...storyboard.scenes.map((s) => ({
        stageName: 'visual_scene' as const,
        workUnitKey: s.sceneId,
        sceneIndex: s.sceneIndex,
      })),
    ];

    await WorkflowStageRunModel.insertMany(
      completedStages.map((st) => ({
        jobId: jobObjectId,
        stageName: st.stageName,
        workUnitKey: st.workUnitKey,
        sceneIndex: st.sceneIndex,
        rewindEpoch: 0,
        status: 'completed',
        attempt: 1,
        maxAttempts: 3,
        idempotencyKey: `${targetRunId}:0:${st.stageName}:${st.workUnitKey}`,
        startedAt: completedTime,
        completedAt: completedTime,
      })),
      { session }
    );

    const renderStageRunId = new Types.ObjectId();
    const outboxEventId = randomUUID();

    await WorkflowStageRunModel.create(
      [
        {
          _id: renderStageRunId,
          jobId: jobObjectId,
          stageName: 'render',
          workUnitKey: 'main',
          rewindEpoch: 0,
          status: 'queued',
          attempt: 0,
          maxAttempts: 3,
          idempotencyKey: `${targetRunId}:0:render:main`,
        },
      ],
      { session }
    );

    const dispatchPayload: StageDispatchPayload = {
      eventId: outboxEventId,
      jobId: jobObjectId.toString(),
      runId: targetRunId,
      stageRunId: renderStageRunId.toString(),
      stageName: 'render',
      workUnitKey: 'main',
      rewindEpoch: 0,
    };

    await OutboxEventModel.create(
      [
        {
          eventId: outboxEventId,
          eventType: 'stage.dispatch',
          jobId: jobObjectId,
          stageRunId: renderStageRunId,
          payload: dispatchPayload as unknown as Record<string, unknown>,
          status: 'pending',
          availableAt: new Date(),
        },
      ],
      { session }
    );

    await WorkflowEventModel.create(
      [
        {
          jobId: jobObjectId,
          stageRunId: renderStageRunId,
          stageName: 'render',
          workUnitKey: 'main',
          eventType: 'job.seeded_from_phase1',
          actor: params.actor ?? 'cli',
          payload: { sourceRunId, targetRunId, assetsUploadedToR2: stagedAssets.length },
        },
      ],
      { session }
    );

    return {
      job: jobDoc!,
      renderStageRunId: renderStageRunId.toString(),
      uploadedAssetsCount: stagedAssets.length,
    };
  });
}

/**
 * Queries full job state including stage breakdown, asset count, R2 keys, and usage totals.
 */
export async function getJobDetails(runId: string) {
  const job = await JobModel.findOne({ runId }).lean();
  if (!job) return null;

  const [stages, assets, videoVersion, events, usageLogs] = await Promise.all([
    WorkflowStageRunModel.find({ jobId: job._id }).sort({ createdAt: 1 }).lean(),
    AssetModel.find({ jobId: job._id }).lean(),
    VideoVersionModel.findOne({ jobId: job._id, rewindEpoch: job.rewindEpoch }).sort({ version: -1 }).lean(),
    WorkflowEventModel.find({ jobId: job._id }).sort({ createdAt: 1 }).lean(),
    ProviderUsageLogModel.find({ jobId: job._id }).lean(),
  ]);

  return { job, stages, assets, videoVersion, events, usageLogs };
}
