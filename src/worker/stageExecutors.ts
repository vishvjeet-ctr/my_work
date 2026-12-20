import { createHash, randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, readFile, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { ClientSession, Types } from 'mongoose';
import { createPipelineAdapters } from '../adapters/factory.js';
import { AppEnv, assertLiveEnv, isTelegramEnabled } from '../config/env.js';
import { withMongoTransaction } from '../db/connection.js';
import {
  AssetModel,
  IJob,
  IWorkflowStageRun,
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
  WorkflowStageRunModel,
} from '../db/models/index.js';
import { compileAttributionCredits, evaluateSyntheticMediaDisclosure } from '../pipeline/creditsAndDisclosure.js';
import { runCreativeQa } from '../pipeline/creativeQa.js';
import { calibrateShortsScriptDuration } from '../pipeline/durationController.js';
import { HttpTelegramClient } from '../telegram/telegramClient.js';
import { sendVideoApprovalToTelegram } from '../telegram/telegramNotifier.js';
import { getConfiguredAdminChatId } from '../telegram/telegramSetup.js';
import { runFactCheck } from '../pipeline/factChecker.js';
import { runQualityAssurance } from '../pipeline/qa.js';
import { INTRO_CARD_MS, renderVideoWithFfmpeg } from '../pipeline/renderer.js';
import { generateCategoryShortsScript, generateScript } from '../pipeline/scriptwriter.js';
import { generateStoryboard } from '../pipeline/storyboarder.js';
import { buildPriorVideoLearningsContext, extractAndSaveVideoLearning } from '../research/videoMemory.js';
import { buildDurationProportionalCues } from '../pipeline/subtitles.js';
import { generateSingleSceneVisual, generateThumbnailAsset } from '../pipeline/visualGenerator.js';
import { synthesizeSingleSceneVoice } from '../pipeline/voiceGenerator.js';
import { StageDispatchPayload } from '../queue/bullmq.js';
import { ObjectStorageProvider } from '../storage/interfaces.js';
import { inferMimeType, ObjectKeys } from '../storage/objectKeys.js';
import { getStorageForRecord } from '../storage/retriever.js';
import {
  AssetRecord,
  Scene,
  SceneAssetBinding,
  ScriptDocument,
  Storyboard,
  SubtitleCue,
} from '../types/pipeline.js';
import { resolveMediaBinaries } from '../utils/binaryPaths.js';
import { logger } from '../utils/logger.js';
import { UsageTracker } from '../utils/usageTracker.js';

// Serialize local ONNX Kokoro inference inside a single Node worker process to prevent CPU/RAM contention.
let kokoroLockChain: Promise<void> = Promise.resolve();
async function withKokoroLock<T>(fn: () => Promise<T>): Promise<T> {
  const prev = kokoroLockChain;
  let release!: () => void;
  kokoroLockChain = new Promise<void>((res) => {
    release = res;
  });
  await prev;
  try {
    return await fn();
  } finally {
    release();
  }
}

export interface StageExecutionContext {
  env: AppEnv;
  storage: ObjectStorageProvider;
  workerId: string;
  leaseToken: string;
  outputsRoot: string;
  sampleDir: string;
  allowMockToneFallback?: boolean;
  /**
   * Optional test hook invoked right after external stage work completes and BEFORE committing MongoDB state.
   */
  beforeStageCommit?: (stageRun: IWorkflowStageRun, job: IJob) => Promise<void> | void;
}

async function persistUsageLogsInTx(
  session: ClientSession,
  jobId: Types.ObjectId,
  stageRunId: Types.ObjectId,
  tracker: UsageTracker
): Promise<number> {
  const newEntries = tracker.getEntries();
  if (newEntries.length === 0) return 0;

  await ProviderUsageLogModel.insertMany(
    newEntries.map((e) => ({
      jobId,
      stageRunId,
      stage: e.stage,
      provider: e.provider,
      operation: e.operation,
      modelId: e.modelId,
      unitType: e.unitType,
      inputUnits: e.inputUnits,
      outputUnits: e.outputUnits,
      estimatedCostUsd: e.estimatedCostUsd,
      computeTimeMs: e.computeTimeMs,
      isRetry: e.isRetry,
      isMock: e.isMock,
      recordedAt: new Date(e.recordedAt),
    })),
    { session }
  );

  const deltaUsd = tracker.getNewCostUsd();
  if (deltaUsd > 0) {
    await JobModel.updateOne({ _id: jobId }, { $inc: { totalCostUsd: deltaUsd } }, { session });
  }
  return deltaUsd;
}

async function createNextStageAndOutbox(
  session: ClientSession,
  params: {
    job: IJob;
    stageName: StageName;
    workUnitKey: string;
    sceneIndex?: number;
    parentStageRunId: Types.ObjectId;
  }
): Promise<Types.ObjectId> {
  const { job, stageName, workUnitKey, sceneIndex, parentStageRunId } = params;
  const stageRunId = new Types.ObjectId();
  const outboxEventId = randomUUID();

  await WorkflowStageRunModel.create(
    [
      {
        _id: stageRunId,
        jobId: job._id,
        stageName,
        workUnitKey,
        sceneIndex,
        parentStageRunId,
        rewindEpoch: job.rewindEpoch,
        status: 'queued',
        attempt: 0,
        maxAttempts: 3,
        idempotencyKey: `${job.runId}:${job.rewindEpoch}:${stageName}:${workUnitKey}`,
      },
    ],
    { session }
  );

  const payload: StageDispatchPayload = {
    eventId: outboxEventId,
    jobId: job._id.toString(),
    runId: job.runId,
    stageRunId: stageRunId.toString(),
    stageName,
    workUnitKey,
    rewindEpoch: job.rewindEpoch,
  };

  await OutboxEventModel.create(
    [
      {
        eventId: outboxEventId,
        eventType: 'stage.dispatch',
        jobId: job._id,
        stageRunId,
        payload: payload as unknown as Record<string, unknown>,
        status: 'pending',
        availableAt: new Date(),
      },
    ],
    { session }
  );

  return stageRunId;
}

async function assertAndCompleteStageInTx(
  session: ClientSession,
  stageRun: IWorkflowStageRun,
  leaseToken: string,
  outputRef?: Record<string, unknown>
): Promise<void> {
  const updated = await WorkflowStageRunModel.findOneAndUpdate(
    {
      _id: stageRun._id,
      leaseToken,
      status: 'running',
    },
    {
      $set: {
        status: 'completed',
        completedAt: new Date(),
        leaseToken: null,
        leaseExpiresAt: null,
        workerId: null,
        outputRef: outputRef ?? {},
      },
    },
    { session, returnDocument: 'after' }
  );

  if (!updated) {
    throw new Error(
      `Fencing check failed completing stage ${stageRun.stageName}:${stageRun.workUnitKey} (lease lost or superseded).`
    );
  }
}

async function ensureLocalFileFromStorage(
  localPath: string,
  remoteKey: string | undefined,
  storage: ObjectStorageProvider,
  fallbackPath?: string
): Promise<string> {
  if (existsSync(localPath)) {
    return localPath;
  }
  if (remoteKey) {
    await storage.downloadFile(remoteKey, localPath);
    return localPath;
  }
  if (fallbackPath && existsSync(fallbackPath)) {
    return fallbackPath;
  }
  throw new Error(`Missing both local file (${localPath}) and remote object (${remoteKey ?? 'none'})`);
}

function buildEffectiveEnv(env: AppEnv, mode: 'mock' | 'live'): AppEnv {
  const effective = { ...env, PIPELINE_MODE: mode };
  if (mode === 'live') {
    assertLiveEnv(effective);
  }
  return effective;
}

function toAssetRecord(doc: {
  assetKey: string;
  assetType: AssetRecord['assetType'];
  sourceType: AssetRecord['sourceType'];
  provider: string;
  externalId?: string;
  sourceUrl?: string;
  creatorName?: string;
  creatorUrl?: string;
  licenseType: string;
  licenseUrl?: string;
  attributionRequired: boolean;
  requiredCreditText?: string;
  isAiGenerated: boolean;
  isRealistic: boolean;
  requiresDisclosure: boolean;
  disclosureReason?: string;
  localPath: string;
  checksumSha256: string;
  width?: number;
  height?: number;
  sampleRateHz?: number;
  durationMs?: number;
  fileSizeBytes?: number;
}): AssetRecord {
  return {
    id: doc.assetKey,
    assetType: doc.assetType,
    sourceType: doc.sourceType,
    provider: doc.provider,
    externalId: doc.externalId,
    sourceUrl: doc.sourceUrl,
    creatorName: doc.creatorName,
    creatorUrl: doc.creatorUrl,
    licenseType: doc.licenseType,
    licenseUrl: doc.licenseUrl,
    attributionRequired: doc.attributionRequired,
    requiredCreditText: doc.requiredCreditText,
    isAiGenerated: doc.isAiGenerated,
    isRealistic: doc.isRealistic,
    requiresDisclosure: doc.requiresDisclosure,
    disclosureReason: doc.disclosureReason,
    localPath: doc.localPath,
    checksumSha256: doc.checksumSha256,
    width: doc.width,
    height: doc.height,
    sampleRateHz: doc.sampleRateHz,
    durationMs: doc.durationMs,
    fileSizeBytes: doc.fileSizeBytes,
  };
}

/**
 * Executes a leased WorkflowStageRun and commits stage outputs + next outbox events transactionally.
 */
export async function executeWorkflowStage(
  stageRun: IWorkflowStageRun,
  job: IJob,
  ctx: StageExecutionContext
): Promise<void> {
  const effectiveEnv = buildEffectiveEnv(ctx.env, job.mode);
  const { ffmpegPath, ffprobePath } = resolveMediaBinaries(effectiveEnv);
  logger.info({ runId: job.runId, stageName: stageRun.stageName, workUnitKey: stageRun.workUnitKey, workerId: ctx.workerId }, 'Executing workflow stage');
  const tracker = new UsageTracker(job.maxBudgetUsd, job.totalCostUsd);
  const adapters = createPipelineAdapters(effectiveEnv, tracker, ctx.allowMockToneFallback ?? false);

  const runRoot = path.resolve(ctx.outputsRoot);
  const runAudioDir = path.join(runRoot, 'audio', job.runId);
  const runVisualsDir = path.join(runRoot, 'visuals', job.runId);
  const subtitlesDir = path.join(runRoot, 'subtitles');
  const thumbnailsDir = path.join(runRoot, 'thumbnails');
  const videosDir = path.join(runRoot, 'videos');
  const scratchDir = path.resolve('scratch', job.runId);
  const sampleDir = path.resolve(ctx.sampleDir);

  if (stageRun.stageName === 'script') {
    const priorLearnings = await buildPriorVideoLearningsContext(5).catch(() => undefined);
    const enhancement = { researchBrief: job.researchBrief, priorLearnings };
    const revisionInstructions = (job.researchBrief as { revisionInstructions?: string } | undefined)
      ?.revisionInstructions;
    const prevEpochScript =
      job.rewindEpoch > 0
        ? await ScriptModel.findOne({ jobId: job._id, rewindEpoch: job.rewindEpoch - 1 })
            .sort({ version: -1 })
            .lean()
        : null;
    const useShortsPipeline =
      Boolean(job.topicSnapshot.categoryKey) ||
      job.topicSnapshot.aspectRatio === '9:16' ||
      job.topicSnapshot.targetDurationSec <= 60;

    let script: ScriptDocument;
    let hookReport: Record<string, unknown> | undefined;
    let voiceProfileKey: string | undefined;

    if (useShortsPipeline && !(revisionInstructions && prevEpochScript)) {
      const shortsRes = await generateCategoryShortsScript(adapters.llm, job.topicSnapshot, enhancement);
      script = shortsRes.script;
      hookReport = shortsRes.hookReport as unknown as Record<string, unknown>;
      voiceProfileKey = shortsRes.voiceProfile.key;
      if (effectiveEnv.PIPELINE_MODE === 'live') {
        const voiceToUse = effectiveEnv.KOKORO_VOICE;
        const calibrated = await withKokoroLock(() =>
          calibrateShortsScriptDuration({
            llm: adapters.llm,
            tts: adapters.tts,
            topicInput: job.topicSnapshot,
            initialScript: script,
            voice: voiceToUse,
            maxRevisions: 2,
            enhancement,
          })
        );
        script = calibrated.finalScript;
        if (hookReport) {
          hookReport = {
            ...hookReport,
            durationCalibration: {
              measuredNarrationMs: calibrated.evaluation.measuredNarrationMs,
              withinWindow: calibrated.evaluation.withinWindow,
              revisionCount: calibrated.revisionCount,
            },
          };
        }
      }
    } else {
      script = await generateScript(
        adapters.llm,
        job.topicSnapshot,
        revisionInstructions,
        prevEpochScript?.scriptDocument as ScriptDocument | undefined,
        enhancement
      );
      if (prevEpochScript) {
        hookReport = prevEpochScript.hookReport;
        voiceProfileKey = prevEpochScript.voiceProfileKey;
      }
    }

    if (ctx.beforeStageCommit) await ctx.beforeStageCommit(stageRun, job);

    await withMongoTransaction(async (session) => {
      await assertAndCompleteStageInTx(session, stageRun, ctx.leaseToken, {
        workingTitle: script.workingTitle,
        voiceProfileKey,
        selectedHookFormula: script.selectedHookFormula,
        estimatedDurationSec: script.estimatedDurationSec,
      });

      await ScriptModel.findOneAndUpdate(
        { jobId: job._id, rewindEpoch: job.rewindEpoch, version: 1 },
        {
          $set: {
            scriptDocument: script,
            ...(hookReport ? { hookReport } : {}),
            ...(voiceProfileKey ? { voiceProfileKey } : {}),
          },
        },
        { session, upsert: true }
      );

      await JobModel.updateOne(
        { _id: job._id },
        { $set: { status: 'running', currentStage: 'fact_check', startedAt: job.startedAt ?? new Date() } },
        { session }
      );
      await TopicModel.updateOne({ _id: job.topicId }, { $set: { status: 'in_progress' } }, { session });

      await persistUsageLogsInTx(session, job._id, stageRun._id, tracker);
      const nextStageRunId = await createNextStageAndOutbox(session, {
        job,
        stageName: 'fact_check',
        workUnitKey: 'main',
        parentStageRunId: stageRun._id,
      });

      await WorkflowEventModel.create(
        [
          {
            jobId: job._id,
            stageRunId: stageRun._id,
            stageName: 'script',
            workUnitKey: 'main',
            eventType: 'stage.completed',
            actor: ctx.workerId,
            payload: { nextStageRunId: nextStageRunId.toString(), workingTitle: script.workingTitle },
          },
        ],
        { session }
      );
    });
    return;
  }

  if (stageRun.stageName === 'fact_check') {
    const scriptRecord = await ScriptModel.findOne({ jobId: job._id, rewindEpoch: job.rewindEpoch }).sort({
      version: -1,
    });
    if (!scriptRecord) {
      throw new Error(`Missing Script document for job ${job.runId}`);
    }

    let script = scriptRecord.scriptDocument as ScriptDocument;
    let report = await runFactCheck(adapters.llm, adapters.search, script, effectiveEnv.PIPELINE_MODE);
    for (let rev = 1; rev <= 2 && !report.passed; rev++) {
      script = await generateScript(adapters.llm, job.topicSnapshot, report.revisionInstructions, script);
      report = await runFactCheck(adapters.llm, adapters.search, script, effectiveEnv.PIPELINE_MODE);
    }

    if (!report.passed) {
      throw new Error(`Fact check failed after revisions: ${report.revisionInstructions}`);
    }
    const factCheckUpload = await ctx.storage.uploadBuffer(
      Buffer.from(JSON.stringify(report, null, 2), 'utf8'),
      ObjectKeys.factCheckReport(job.runId),
      'application/json; charset=utf-8',
      'factcheck.json'
    );
    if (ctx.beforeStageCommit) await ctx.beforeStageCommit(stageRun, job);

    await withMongoTransaction(async (session) => {
      await assertAndCompleteStageInTx(session, stageRun, ctx.leaseToken, {
        checkedCount: report.checkedCount,
        passed: report.passed,
        factCheckKey: factCheckUpload.key,
      });

      await ScriptModel.updateOne(
        { _id: scriptRecord._id },
        {
          $set: {
            scriptDocument: script,
            factCheckReport: report,
            factCheckedAt: new Date(),
          },
        },
        { session }
      );

      await JobModel.updateOne(
        { _id: job._id },
        { $set: { currentStage: 'storyboard', 'outputSummary.factCheckKey': factCheckUpload.key } },
        { session }
      );
      await persistUsageLogsInTx(session, job._id, stageRun._id, tracker);

      const nextStageRunId = await createNextStageAndOutbox(session, {
        job,
        stageName: 'storyboard',
        workUnitKey: 'main',
        parentStageRunId: stageRun._id,
      });

      await WorkflowEventModel.create(
        [
          {
            jobId: job._id,
            stageRunId: stageRun._id,
            stageName: 'fact_check',
            workUnitKey: 'main',
            eventType: 'stage.completed',
            actor: ctx.workerId,
            payload: { checkedCount: report.checkedCount, nextStageRunId: nextStageRunId.toString() },
          },
        ],
        { session }
      );
    });
    return;
  }

  if (stageRun.stageName === 'storyboard') {
    const scriptRecord = await ScriptModel.findOne({ jobId: job._id, rewindEpoch: job.rewindEpoch }).sort({
      version: -1,
    });
    if (!scriptRecord) {
      throw new Error(`Missing Script document for job ${job.runId}`);
    }

    const isShortsJob = job.topicSnapshot.aspectRatio === '9:16' || Boolean(job.topicSnapshot.categoryKey);
    const priorLearnings = await buildPriorVideoLearningsContext(5).catch(() => undefined);
    const storyboard = await generateStoryboard(
      adapters.llm,
      scriptRecord.scriptDocument as ScriptDocument,
      { priorLearnings, aspectRatio: isShortsJob ? '9:16' : '16:9' }
    );
    if (ctx.beforeStageCommit) await ctx.beforeStageCommit(stageRun, job);

    await withMongoTransaction(async (session) => {
      await assertAndCompleteStageInTx(session, stageRun, ctx.leaseToken, {
        sceneCount: storyboard.scenes.length,
        thumbnailPrompt: storyboard.thumbnailPrompt,
        thumbnailTextOverlay: storyboard.thumbnailTextOverlay,
        thumbnailIsRealistic: storyboard.thumbnailIsRealistic,
      });

      await SceneModel.deleteMany({ jobId: job._id, rewindEpoch: job.rewindEpoch }, { session });
      await SceneModel.insertMany(
        storyboard.scenes.map((s) => ({
          jobId: job._id,
          rewindEpoch: job.rewindEpoch,
          ...s,
        })),
        { session }
      );

      await JobModel.updateOne({ _id: job._id }, { $set: { currentStage: 'assets_parallel' } }, { session });
      await persistUsageLogsInTx(session, job._id, stageRun._id, tracker);

      // Parallel Fan-Out: distinct workUnitKey per scene enables parallel voice_scene & visual_scene execution
      for (const scene of storyboard.scenes) {
        await createNextStageAndOutbox(session, {
          job,
          stageName: 'voice_scene',
          workUnitKey: scene.sceneId,
          sceneIndex: scene.sceneIndex,
          parentStageRunId: stageRun._id,
        });
        await createNextStageAndOutbox(session, {
          job,
          stageName: 'visual_scene',
          workUnitKey: scene.sceneId,
          sceneIndex: scene.sceneIndex,
          parentStageRunId: stageRun._id,
        });
      }

      await WorkflowEventModel.create(
        [
          {
            jobId: job._id,
            stageRunId: stageRun._id,
            stageName: 'storyboard',
            workUnitKey: 'main',
            eventType: 'stage.completed_fanout',
            actor: ctx.workerId,
            payload: { sceneCount: storyboard.scenes.length },
          },
        ],
        { session }
      );
    });
    return;
  }

  if (stageRun.stageName === 'voice_scene' || stageRun.stageName === 'visual_scene') {
    if (stageRun.sceneIndex === undefined) {
      throw new Error(`Scene stage ${stageRun._id.toString()} missing sceneIndex`);
    }
    const sceneDoc = await SceneModel.findOne({
      jobId: job._id,
      rewindEpoch: job.rewindEpoch,
      sceneIndex: stageRun.sceneIndex,
    });
    if (!sceneDoc) {
      throw new Error(`Missing Scene ${stageRun.sceneIndex} for job ${job.runId}`);
    }
    const scene: Scene = {
      sceneId: sceneDoc.sceneId,
      sceneIndex: sceneDoc.sceneIndex,
      narrationText: sceneDoc.narrationText,
      subtitleText: sceneDoc.subtitleText,
      visualDescription: sceneDoc.visualDescription,
      visualStrategy: sceneDoc.visualStrategy,
      onScreenText: sceneDoc.onScreenText,
      stockSearchQuery: sceneDoc.stockSearchQuery,
      aiImagePrompt: sceneDoc.aiImagePrompt,
      isRealisticDepiction: sceneDoc.isRealisticDepiction,
      animationType: sceneDoc.animationType,
      transitionType: sceneDoc.transitionType,
      estimatedDurationMs: sceneDoc.estimatedDurationMs,
      assetRequirements: sceneDoc.assetRequirements,
    };

    let producedAsset: AssetRecord;
    let role: 'voiceover' | 'primary_visual';
    let durationMs: number;
    let r2Key: string;
    let contentType: string;

    if (stageRun.stageName === 'voice_scene') {
      const isShortsVoice = job.topicSnapshot.aspectRatio === '9:16' || Boolean(job.topicSnapshot.categoryKey);
      const voiceRes = await withKokoroLock(() =>
        synthesizeSingleSceneVoice(adapters.tts, scene, runAudioDir, ffprobePath, {
          voice: effectiveEnv.KOKORO_VOICE,
          ffmpegPath,
          trimDeadAir: effectiveEnv.PIPELINE_MODE === 'live' && isShortsVoice,
        })
      );
      producedAsset = voiceRes.asset;
      role = 'voiceover';
      durationMs = voiceRes.durationMs;
      r2Key = ObjectKeys.sceneVoiceover(job.runId, scene.sceneId);
      contentType = 'audio/wav';
    } else {
      const existingAssets = await AssetModel.find({ jobId: job._id, externalId: { $ne: null } }).lean();
      const usedStockIds = new Set<string>(
        existingAssets.map((a) => `${a.provider}:${a.externalId}`)
      );
      const visRes = await generateSingleSceneVisual({
        scene,
        durationMs: sceneDoc.actualAudioDurationMs ?? scene.estimatedDurationMs,
        mode: effectiveEnv.PIPELINE_MODE,
        visualsDir: runVisualsDir,
        sampleDir,
        stockAdapters: adapters.stockAdapters,
        imageGen: adapters.imageGen,
        enableImageGeneration: effectiveEnv.ENABLE_IMAGE_GENERATION,
        usedStockIds,
        ffmpegPath,
        aspectRatio: job.topicSnapshot.aspectRatio === '9:16' || Boolean(job.topicSnapshot.categoryKey) ? '9:16' : '16:9',
        categoryKey: job.topicSnapshot.categoryKey,
        motionScratchDir: path.join(scratchDir, 'motion'),
        useMotionFallback: effectiveEnv.PIPELINE_MODE === 'live',
      });
      producedAsset = visRes.asset;
      role = 'primary_visual';
      durationMs = sceneDoc.actualAudioDurationMs ?? scene.estimatedDurationMs;
      const ext = path.extname(producedAsset.localPath) || '.png';
      r2Key =
        ext.toLowerCase() === '.mp4'
          ? ObjectKeys.sceneStockFootageAsset(job.runId, scene.sceneId, ext)
          : ObjectKeys.sceneImageAsset(job.runId, scene.sceneId, ext);
      contentType = inferMimeType(producedAsset.localPath);
    }

    const remoteUpload = await ctx.storage.uploadFile(producedAsset.localPath, r2Key, contentType);
    if (ctx.beforeStageCommit) await ctx.beforeStageCommit(stageRun, job);

    await withMongoTransaction(async (session) => {
      await assertAndCompleteStageInTx(session, stageRun, ctx.leaseToken, {
        assetKey: producedAsset.id,
        storageProvider: remoteUpload.provider,
        storageKey: remoteUpload.key,
        r2Key: remoteUpload.key,
        durationMs,
      });

      const assetDoc = await AssetModel.findOneAndUpdate(
        { jobId: job._id, assetKey: producedAsset.id },
        {
          $set: {
            assetType: producedAsset.assetType,
            sourceType: producedAsset.sourceType,
            provider: producedAsset.provider,
            externalId: producedAsset.externalId,
            sourceUrl: producedAsset.sourceUrl,
            creatorName: producedAsset.creatorName,
            creatorUrl: producedAsset.creatorUrl,
            licenseType: producedAsset.licenseType,
            licenseUrl: producedAsset.licenseUrl,
            attributionRequired: producedAsset.attributionRequired,
            requiredCreditText: producedAsset.requiredCreditText,
            isAiGenerated: producedAsset.isAiGenerated,
            isRealistic: producedAsset.isRealistic,
            requiresDisclosure: producedAsset.requiresDisclosure,
            disclosureReason: producedAsset.disclosureReason,
            localPath: producedAsset.localPath,
            storageProvider: remoteUpload.provider,
            storageBucket: remoteUpload.bucket,
            storageKey: remoteUpload.key,
            storageEtag: remoteUpload.etag,
            originalFilename: remoteUpload.originalFilename ?? path.basename(producedAsset.localPath),
            mimeType: remoteUpload.contentType,
            uploadStatus: 'completed',
            uploadedAt: remoteUpload.uploadedAt,
            r2Bucket: remoteUpload.bucket,
            r2Key: remoteUpload.key,
            r2Etag: remoteUpload.etag,
            r2UploadedAt: remoteUpload.uploadedAt,
            checksumSha256: producedAsset.checksumSha256,
            width: producedAsset.width,
            height: producedAsset.height,
            sampleRateHz: producedAsset.sampleRateHz,
            durationMs: producedAsset.durationMs,
            fileSizeBytes: producedAsset.fileSizeBytes,
          },
        },
        { session, upsert: true, returnDocument: 'after' }
      );

      if (stageRun.stageName === 'voice_scene') {
        await SceneModel.updateOne(
          { _id: sceneDoc._id },
          { $set: { actualAudioDurationMs: durationMs } },
          { session }
        );
      }

      await SceneAssetModel.findOneAndUpdate(
        {
          jobId: job._id,
          rewindEpoch: job.rewindEpoch,
          sceneIndex: scene.sceneIndex,
          role,
          sortOrder: 0,
        },
        {
          $set: {
            assetId: assetDoc!._id,
            assetKey: producedAsset.id,
            clipStartMs: 0,
            clipDurationMs: durationMs,
          },
        },
        { session, upsert: true }
      );

      await persistUsageLogsInTx(session, job._id, stageRun._id, tracker);

      await WorkflowEventModel.create(
        [
          {
            jobId: job._id,
            stageRunId: stageRun._id,
            stageName: stageRun.stageName,
            workUnitKey: stageRun.workUnitKey,
            eventType: 'stage.completed',
            actor: ctx.workerId,
            payload: { storageKey: remoteUpload.key, r2Key: remoteUpload.key },
          },
        ],
        { session }
      );
    });

    // Post-commit Parallel Join Barrier: executed outside the scene tx so concurrent rs0 snapshot
    // transactions cannot miss each other's commits and drop the render transition.
    const remainingIncomplete = await WorkflowStageRunModel.countDocuments({
      jobId: job._id,
      rewindEpoch: job.rewindEpoch,
      stageName: { $in: ['voice_scene', 'visual_scene'] },
      status: { $ne: 'completed' },
    });

    if (remainingIncomplete === 0) {
      try {
        await withMongoTransaction(async (session) => {
          const existingRender = await WorkflowStageRunModel.findOne({
            jobId: job._id,
            rewindEpoch: job.rewindEpoch,
            stageName: 'render',
            workUnitKey: 'main',
          }).session(session);

          if (!existingRender) {
            const renderRunId = await createNextStageAndOutbox(session, {
              job,
              stageName: 'render',
              workUnitKey: 'main',
              parentStageRunId: stageRun._id,
            });
            await JobModel.updateOne({ _id: job._id }, { $set: { currentStage: 'render' } }, { session });
            await WorkflowEventModel.create(
              [
                {
                  jobId: job._id,
                  stageRunId: stageRun._id,
                  stageName: stageRun.stageName,
                  workUnitKey: stageRun.workUnitKey,
                  eventType: 'render.enqueued',
                  actor: ctx.workerId,
                  payload: { triggeredRenderId: renderRunId.toString() },
                },
              ],
              { session }
            );
          }
        });
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        if (!/E11000|duplicate/i.test(msg)) {
          throw err;
        }
      }
    }
    return;
  }

  if (stageRun.stageName === 'render') {
    const [scriptRecord, sceneDocs, assetDocs, bindingDocs, storyboardStage] = await Promise.all([
      ScriptModel.findOne({ jobId: job._id, rewindEpoch: job.rewindEpoch }).sort({ version: -1 }),
      SceneModel.find({ jobId: job._id, rewindEpoch: job.rewindEpoch }).sort({ sceneIndex: 1 }),
      AssetModel.find({ jobId: job._id }),
      SceneAssetModel.find({ jobId: job._id, rewindEpoch: job.rewindEpoch }).sort({ sceneIndex: 1 }),
      WorkflowStageRunModel.findOne({
        jobId: job._id,
        rewindEpoch: job.rewindEpoch,
        stageName: 'storyboard',
        status: 'completed',
      }),
    ]);

    if (!scriptRecord || sceneDocs.length === 0) {
      throw new Error(`Missing Script or Scenes for render stage of ${job.runId}`);
    }

    const script = scriptRecord.scriptDocument as ScriptDocument;
    const scenes: Scene[] = sceneDocs.map((s) => ({
      sceneId: s.sceneId,
      sceneIndex: s.sceneIndex,
      narrationText: s.narrationText,
      subtitleText: s.subtitleText,
      visualDescription: s.visualDescription,
      visualStrategy: s.visualStrategy,
      onScreenText: s.onScreenText,
      stockSearchQuery: s.stockSearchQuery,
      aiImagePrompt: s.aiImagePrompt,
      isRealisticDepiction: s.isRealisticDepiction,
      animationType: s.animationType,
      transitionType: s.transitionType,
      estimatedDurationMs: s.estimatedDurationMs,
      assetRequirements: s.assetRequirements,
    }));

    // Hydrate every missing local file from its own recorded storageProvider + bucket (mixed R2/B2 safe!)
    const providerCache = new Map<string, ObjectStorageProvider>();
    providerCache.set(`${ctx.storage.providerName}:${ctx.storage.bucket}`, ctx.storage);

    const hydratedAssets: AssetRecord[] = [];
    for (const a of assetDocs) {
      const targetPath =
        a.assetType === 'voiceover'
          ? path.join(runAudioDir, path.basename(a.localPath))
          : a.assetType === 'thumbnail'
            ? path.join(thumbnailsDir, `${job.runId}_thumbnail.png`)
            : path.join(runVisualsDir, path.basename(a.localPath));

      const recordStorage = a.storageKey ?? a.r2Key
        ? getStorageForRecord(effectiveEnv, a, providerCache).adapter
        : ctx.storage;
      const effectiveLocal = await ensureLocalFileFromStorage(
        targetPath,
        a.storageKey ?? a.r2Key,
        recordStorage,
        a.localPath
      );
      const record = toAssetRecord({
        assetKey: a.assetKey,
        assetType: a.assetType,
        sourceType: a.sourceType,
        provider: a.provider,
        externalId: a.externalId,
        sourceUrl: a.sourceUrl,
        creatorName: a.creatorName,
        creatorUrl: a.creatorUrl,
        licenseType: a.licenseType,
        licenseUrl: a.licenseUrl,
        attributionRequired: a.attributionRequired,
        requiredCreditText: a.requiredCreditText,
        isAiGenerated: a.isAiGenerated,
        isRealistic: a.isRealistic,
        requiresDisclosure: a.requiresDisclosure,
        disclosureReason: a.disclosureReason,
        localPath: effectiveLocal,
        checksumSha256: a.checksumSha256,
        width: a.width,
        height: a.height,
        sampleRateHz: a.sampleRateHz,
        durationMs: a.durationMs,
        fileSizeBytes: a.fileSizeBytes,
      });
      hydratedAssets.push(record);
    }

    const isShortsJob = job.topicSnapshot.aspectRatio === '9:16' || Boolean(job.topicSnapshot.categoryKey);
    const narrationStartMs = isShortsJob ? 0 : INTRO_CARD_MS;

    // Recompute accurate voiceover duration bindings and duration-proportional subtitle cues
    const assetByKey = new Map(hydratedAssets.map((a) => [a.id, a]));
    const bindings: SceneAssetBinding[] = [];
    const subtitleCues: SubtitleCue[] = [];
    let timelineCursorMs = narrationStartMs;
    let totalNarrationDurationMs = 0;

    for (const scene of scenes) {
      const voiceBindingDoc = bindingDocs.find(
        (b) => b.sceneIndex === scene.sceneIndex && b.role === 'voiceover'
      );
      const visBindingDoc = bindingDocs.find(
        (b) => b.sceneIndex === scene.sceneIndex && b.role === 'primary_visual'
      );
      if (!voiceBindingDoc || !visBindingDoc) {
        throw new Error(`Missing voiceover or visual binding for scene ${scene.sceneIndex}`);
      }
      const voiceAsset = assetByKey.get(voiceBindingDoc.assetKey);
      const durMs = voiceAsset?.durationMs ?? voiceBindingDoc.clipDurationMs;

      bindings.push({
        sceneIndex: scene.sceneIndex,
        assetId: voiceBindingDoc.assetKey,
        role: 'voiceover',
        sortOrder: 0,
        clipStartMs: 0,
        clipDurationMs: durMs,
      });
      bindings.push({
        sceneIndex: scene.sceneIndex,
        assetId: visBindingDoc.assetKey,
        role: 'primary_visual',
        sortOrder: 0,
        clipStartMs: 0,
        clipDurationMs: durMs,
      });

      const cues = buildDurationProportionalCues(
        scene.subtitleText || scene.narrationText,
        durMs,
        timelineCursorMs,
        subtitleCues.length + 1,
        isShortsJob ? 4 : 7
      );
      subtitleCues.push(...cues);
      timelineCursorMs += durMs;
      totalNarrationDurationMs += durMs;
    }

    // Ensure thumbnail asset exists & is uploaded to R2
    let thumbAsset = hydratedAssets.find((a) => a.assetType === 'thumbnail');
    const thumbnailPath = path.join(thumbnailsDir, `${job.runId}_thumbnail.png`);
    if (!thumbAsset) {
      const sbOut = (storyboardStage?.outputRef ?? {}) as Partial<Storyboard>;
      const storyboardForThumb: Storyboard = {
        scenes,
        thumbnailPrompt: sbOut.thumbnailPrompt ?? `Editorial thumbnail for ${script.workingTitle}`,
        thumbnailTextOverlay: sbOut.thumbnailTextOverlay ?? '',
        thumbnailIsRealistic: sbOut.thumbnailIsRealistic ?? false,
      };
      const usedIds = new Set<string>(
        hydratedAssets.filter((a) => a.externalId).map((a) => `${a.provider}:${a.externalId}`)
      );
      thumbAsset = await generateThumbnailAsset({
        ffmpegPath,
        stockAdapters: adapters.stockAdapters,
        imageGen: adapters.imageGen,
        enableImageGeneration: effectiveEnv.ENABLE_IMAGE_GENERATION,
        mode: effectiveEnv.PIPELINE_MODE,
        storyboard: storyboardForThumb,
        thumbnailPath,
        usedStockIds: usedIds,
        fallbackSceneAsset: hydratedAssets.find((a) => a.assetType === 'stock_video'),
      });
      hydratedAssets.push(thumbAsset);
    }

    const storageScopeId = job.rewindEpoch > 0 ? `${job.runId}_v${job.rewindEpoch + 1}` : job.runId;
    const masterPath = path.join(videosDir, `${storageScopeId}_master.mp4`);
    const previewPath = path.join(videosDir, `${storageScopeId}_preview.mp4`);
    const assPath = path.join(subtitlesDir, `${storageScopeId}.ass`);

    logger.info({ runId: job.runId, sceneCount: scenes.length, totalNarrationDurationMs }, 'Starting FFmpeg master + preview render');
    const renderOut = await renderVideoWithFfmpeg({
      ffmpegPath,
      videoTitle: script.workingTitle,
      outroText: script.cta,
      scenes,
      assets: hydratedAssets,
      bindings,
      subtitleCues,
      totalNarrationDurationMs,
      masterPath,
      previewPath,
      assPath,
      scratchDir,
      bgmPath: effectiveEnv.DEFAULT_BGM_PATH,
      aspectRatio: isShortsJob ? '9:16' : '16:9',
      fps: 30,
    });

    logger.info({ runId: job.runId, masterSizeBytes: renderOut.masterSizeBytes }, 'FFmpeg render done; uploading outputs to R2');
    const thumbExt = path.extname(thumbAsset.localPath) || '.png';
    const assExt = path.extname(assPath) || '.ass';

    // Stream-upload rendered MP4s, thumbnail, and preserved subtitles (.ass/.srt) cleanly to active object storage
    const [masterUp, previewUp, thumbUp, assUp] = await Promise.all([
      ctx.storage.uploadFile(masterPath, ObjectKeys.masterVideo(storageScopeId), 'video/mp4'),
      ctx.storage.uploadFile(previewPath, ObjectKeys.previewVideo(storageScopeId), 'video/mp4'),
      ctx.storage.uploadFile(thumbAsset.localPath, ObjectKeys.thumbnail(storageScopeId, thumbExt), inferMimeType(thumbAsset.localPath)),
      ctx.storage.uploadFile(assPath, ObjectKeys.subtitles(storageScopeId, assExt), 'text/plain; charset=utf-8'),
    ]);

    const compiledCredits = compileAttributionCredits(hydratedAssets, bindings);
    const disclosure = evaluateSyntheticMediaDisclosure(hydratedAssets, bindings);
    const fullDescription = [script.descriptionSummary, compiledCredits].filter(Boolean).join('\n\n');

    if (ctx.beforeStageCommit) await ctx.beforeStageCommit(stageRun, job);

    await withMongoTransaction(async (session) => {
      await assertAndCompleteStageInTx(session, stageRun, ctx.leaseToken, {
        storageProvider: masterUp.provider,
        masterKey: masterUp.key,
        previewKey: previewUp.key,
        thumbnailKey: thumbUp.key,
        subtitlesKey: assUp.key,
        masterR2Key: masterUp.key,
        previewR2Key: previewUp.key,
        thumbnailR2Key: thumbUp.key,
        subtitlesR2Key: assUp.key,
        expectedTotalDurationMs: renderOut.expectedTotalDurationMs,
        totalNarrationDurationMs,
      });

      await AssetModel.findOneAndUpdate(
        { jobId: job._id, assetKey: thumbAsset.id },
        {
          $set: {
            assetType: 'thumbnail',
            sourceType: thumbAsset.sourceType,
            provider: thumbAsset.provider,
            externalId: thumbAsset.externalId,
            sourceUrl: thumbAsset.sourceUrl,
            creatorName: thumbAsset.creatorName,
            licenseType: thumbAsset.licenseType,
            attributionRequired: thumbAsset.attributionRequired,
            requiredCreditText: thumbAsset.requiredCreditText,
            isAiGenerated: thumbAsset.isAiGenerated,
            isRealistic: thumbAsset.isRealistic,
            requiresDisclosure: thumbAsset.requiresDisclosure,
            disclosureReason: thumbAsset.disclosureReason,
            localPath: thumbAsset.localPath,
            storageProvider: thumbUp.provider,
            storageBucket: thumbUp.bucket,
            storageKey: thumbUp.key,
            storageEtag: thumbUp.etag,
            originalFilename: thumbUp.originalFilename ?? path.basename(thumbAsset.localPath),
            mimeType: thumbUp.contentType,
            uploadStatus: 'completed',
            uploadedAt: thumbUp.uploadedAt,
            r2Bucket: thumbUp.bucket,
            r2Key: thumbUp.key,
            r2Etag: thumbUp.etag,
            r2UploadedAt: thumbUp.uploadedAt,
            checksumSha256: thumbAsset.checksumSha256,
            width: thumbAsset.width,
            height: thumbAsset.height,
            fileSizeBytes: thumbAsset.fileSizeBytes,
          },
        },
        { session, upsert: true }
      );

      await VideoVersionModel.findOneAndUpdate(
        { jobId: job._id, rewindEpoch: job.rewindEpoch, version: job.rewindEpoch + 1 },
        {
          $set: {
            videoTitle: script.workingTitle,
            descriptionText: fullDescription,
            tags: script.tags,
            storageProvider: masterUp.provider,
            storageBucket: masterUp.bucket,
            masterKey: masterUp.key,
            previewKey: previewUp.key,
            thumbnailKey: thumbUp.key,
            subtitlesKey: assUp.key,
            uploadStatus: 'completed',
            masterR2Bucket: masterUp.bucket,
            masterR2Key: masterUp.key,
            masterR2Etag: masterUp.etag,
            previewR2Key: previewUp.key,
            thumbnailR2Key: thumbUp.key,
            subtitlesR2Key: assUp.key,
            compiledCredits,
            disclosureSummary: disclosure,
            masterDurationMs: renderOut.expectedTotalDurationMs,
            masterSizeBytes: renderOut.masterSizeBytes,
            previewSizeBytes: renderOut.previewSizeBytes,
          },
        },
        { session, upsert: true }
      );

      await JobModel.updateOne(
        { _id: job._id },
        {
          $set: {
            currentStage: 'qa',
            'outputSummary.storageProvider': masterUp.provider,
            'outputSummary.storageBucket': masterUp.bucket,
            'outputSummary.masterKey': masterUp.key,
            'outputSummary.previewKey': previewUp.key,
            'outputSummary.thumbnailKey': thumbUp.key,
            'outputSummary.subtitlesKey': assUp.key,
            'outputSummary.masterR2Key': masterUp.key,
            'outputSummary.previewR2Key': previewUp.key,
            'outputSummary.thumbnailR2Key': thumbUp.key,
            'outputSummary.subtitlesR2Key': assUp.key,
          },
        },
        { session }
      );

      await persistUsageLogsInTx(session, job._id, stageRun._id, tracker);

      const qaStageId = await createNextStageAndOutbox(session, {
        job,
        stageName: 'qa',
        workUnitKey: 'main',
        parentStageRunId: stageRun._id,
      });

      await WorkflowEventModel.create(
        [
          {
            jobId: job._id,
            stageRunId: stageRun._id,
            stageName: 'render',
            workUnitKey: 'main',
            eventType: 'stage.completed',
            actor: ctx.workerId,
            payload: { masterR2Key: masterUp.key, qaStageId: qaStageId.toString() },
          },
        ],
        { session }
      );
    });
    return;
  }

  if (stageRun.stageName === 'qa') {
    const [sceneDocs, assetDocs, bindingDocs, videoVersion, renderStage] = await Promise.all([
      SceneModel.find({ jobId: job._id, rewindEpoch: job.rewindEpoch }).sort({ sceneIndex: 1 }),
      AssetModel.find({ jobId: job._id }),
      SceneAssetModel.find({ jobId: job._id, rewindEpoch: job.rewindEpoch }).sort({ sceneIndex: 1 }),
      VideoVersionModel.findOne({ jobId: job._id, rewindEpoch: job.rewindEpoch }).sort({ version: -1 }),
      WorkflowStageRunModel.findOne({
        jobId: job._id,
        rewindEpoch: job.rewindEpoch,
        stageName: 'render',
        status: 'completed',
      }),
    ]);

    if (!videoVersion || !renderStage) {
      throw new Error(`Missing VideoVersion or render stage output for QA of ${job.runId}`);
    }

    const qaStorageCache = new Map<string, ObjectStorageProvider>();
    qaStorageCache.set(`${ctx.storage.providerName}:${ctx.storage.bucket}`, ctx.storage);
    const videoStorage =
      videoVersion.storageProvider || videoVersion.masterR2Key
        ? getStorageForRecord(effectiveEnv, videoVersion, qaStorageCache).adapter
        : ctx.storage;

    const storageScopeId = job.rewindEpoch > 0 ? `${job.runId}_v${job.rewindEpoch + 1}` : job.runId;
    const masterPath = await ensureLocalFileFromStorage(
      path.join(videosDir, `${storageScopeId}_master.mp4`),
      videoVersion.masterKey ?? videoVersion.masterR2Key,
      videoStorage
    );
    const previewPath = await ensureLocalFileFromStorage(
      path.join(videosDir, `${storageScopeId}_preview.mp4`),
      videoVersion.previewKey ?? videoVersion.previewR2Key,
      videoStorage
    );

    const scenes: Scene[] = sceneDocs.map((s) => ({
      sceneId: s.sceneId,
      sceneIndex: s.sceneIndex,
      narrationText: s.narrationText,
      subtitleText: s.subtitleText,
      visualDescription: s.visualDescription,
      visualStrategy: s.visualStrategy,
      onScreenText: s.onScreenText,
      stockSearchQuery: s.stockSearchQuery,
      aiImagePrompt: s.aiImagePrompt,
      isRealisticDepiction: s.isRealisticDepiction,
      animationType: s.animationType,
      transitionType: s.transitionType,
      estimatedDurationMs: s.estimatedDurationMs,
      assetRequirements: s.assetRequirements,
    }));
    const assets: AssetRecord[] = assetDocs.map((a) =>
      toAssetRecord({
        assetKey: a.assetKey,
        assetType: a.assetType,
        sourceType: a.sourceType,
        provider: a.provider,
        externalId: a.externalId,
        sourceUrl: a.sourceUrl,
        creatorName: a.creatorName,
        creatorUrl: a.creatorUrl,
        licenseType: a.licenseType,
        licenseUrl: a.licenseUrl,
        attributionRequired: a.attributionRequired,
        requiredCreditText: a.requiredCreditText,
        isAiGenerated: a.isAiGenerated,
        isRealistic: a.isRealistic,
        requiresDisclosure: a.requiresDisclosure,
        disclosureReason: a.disclosureReason,
        localPath: a.localPath,
        checksumSha256: a.checksumSha256,
        width: a.width,
        height: a.height,
        sampleRateHz: a.sampleRateHz,
        durationMs: a.durationMs,
        fileSizeBytes: a.fileSizeBytes,
      })
    );

    const isShortsJob = job.topicSnapshot.aspectRatio === '9:16' || Boolean(job.topicSnapshot.categoryKey);
    const narrationStartMs = isShortsJob ? 0 : INTRO_CARD_MS;

    const assetByKey = new Map(assets.map((a) => [a.id, a]));
    const bindings: SceneAssetBinding[] = [];
    const subtitleCues: SubtitleCue[] = [];
    let cursor = narrationStartMs;
    let totalNarrationDurationMs = 0;

    for (const scene of scenes) {
      const vb = bindingDocs.find((b) => b.sceneIndex === scene.sceneIndex && b.role === 'voiceover');
      const pb = bindingDocs.find((b) => b.sceneIndex === scene.sceneIndex && b.role === 'primary_visual');
      if (!vb || !pb) throw new Error(`Missing binding in QA for scene ${scene.sceneIndex}`);
      const durMs = assetByKey.get(vb.assetKey)?.durationMs ?? vb.clipDurationMs;
      bindings.push({
        sceneIndex: scene.sceneIndex,
        assetId: vb.assetKey,
        role: 'voiceover',
        sortOrder: 0,
        clipStartMs: 0,
        clipDurationMs: durMs,
      });
      bindings.push({
        sceneIndex: scene.sceneIndex,
        assetId: pb.assetKey,
        role: 'primary_visual',
        sortOrder: 0,
        clipStartMs: 0,
        clipDurationMs: durMs,
      });
      subtitleCues.push(
        ...buildDurationProportionalCues(
          scene.subtitleText || scene.narrationText,
          durMs,
          cursor,
          subtitleCues.length + 1,
          isShortsJob ? 4 : 7
        )
      );
      cursor += durMs;
      totalNarrationDurationMs += durMs;
    }

    const expectedTotalDurationMs =
      Number((renderStage.outputRef as { expectedTotalDurationMs?: number } | undefined)?.expectedTotalDurationMs ?? 0) ||
      (isShortsJob ? totalNarrationDurationMs : INTRO_CARD_MS + totalNarrationDurationMs + 2000);

    const targetRange =
      isShortsJob && job.topicSnapshot.targetDurationSec === 30
        ? { minMs: 27_000, maxMs: 33_000 }
        : undefined;

    const qaReport = await runQualityAssurance({
      ffmpegPath,
      ffprobePath,
      masterPath,
      previewPath,
      scenes,
      subtitleCues,
      assets,
      bindings,
      compiledCredits: videoVersion.compiledCredits,
      expectedTotalDurationMs,
      totalNarrationDurationMs,
      expectedAspectRatio: isShortsJob ? '9:16' : '16:9',
      expectedNarrationStartMs: narrationStartMs,
      expectedFps: 30,
      targetDurationRangeMs: targetRange,
    });

    await mkdir(path.join(runRoot, 'reports'), { recursive: true });
    const contactSheetPath = path.join(runRoot, 'reports', `${storageScopeId}_contact_sheet.png`);
    const creativeQaReport = await runCreativeQa({
      ffmpegPath,
      masterPath,
      durationMs: qaReport.masterDurationMs,
      scenes,
      subtitleCues,
      assets,
      contactSheetPath,
      llm: adapters.llm,
      topic: job.topicSnapshot.topic,
      mode: effectiveEnv.PIPELINE_MODE,
    });

    const qaReportJson = JSON.stringify({ ...qaReport, creativeQa: creativeQaReport }, null, 2);
    await writeFile(path.join(runRoot, 'reports', `${storageScopeId}_qa.json`), qaReportJson);
    const qaUpload = await ctx.storage.uploadBuffer(
      Buffer.from(qaReportJson, 'utf8'),
      ObjectKeys.qaReport(storageScopeId),
      'application/json; charset=utf-8',
      'qa-report.json'
    );

    if (ctx.beforeStageCommit) await ctx.beforeStageCommit(stageRun, job);

    const overallQaPassed = qaReport.passed && creativeQaReport.passed;

    await withMongoTransaction(async (session) => {
      await assertAndCompleteStageInTx(session, stageRun, ctx.leaseToken, {
        qaPassed: overallQaPassed,
        masterDurationMs: qaReport.masterDurationMs,
        qaReportKey: qaUpload.key,
        contactSheetPath,
      });

      await VideoVersionModel.updateOne(
        { _id: videoVersion._id },
        {
          $set: {
            qaReport,
            creativeQaReport,
            contactSheetPath,
            qaReportKey: qaUpload.key,
            qaPassed: overallQaPassed,
            masterDurationMs: qaReport.masterDurationMs,
          },
        },
        { session }
      );

      const finalJobStatus = overallQaPassed ? 'completed' : 'failed';
      await JobModel.updateOne(
        { _id: job._id },
        {
          $set: {
            status: finalJobStatus,
            currentStage: 'qa',
            completedAt: new Date(),
            'outputSummary.qaPassed': overallQaPassed,
            'outputSummary.qaReportKey': qaUpload.key,
            'outputSummary.masterDurationMs': qaReport.masterDurationMs,
            ...(overallQaPassed ? {} : { lastError: 'QA verification failed.' }),
          },
        },
        { session }
      );

      await TopicModel.updateOne(
        { _id: job.topicId },
        { $set: { status: overallQaPassed ? 'completed' : 'failed' } },
        { session }
      );

      await persistUsageLogsInTx(session, job._id, stageRun._id, tracker);

      await WorkflowEventModel.create(
        [
          {
            jobId: job._id,
            stageRunId: stageRun._id,
            stageName: 'qa',
            workUnitKey: 'main',
            eventType: overallQaPassed ? 'job.completed' : 'job.failed_qa',
            actor: ctx.workerId,
            payload: { qaPassed: overallQaPassed, masterDurationMs: qaReport.masterDurationMs },
          },
        ],
        { session }
      );
    });

    await extractAndSaveVideoLearning(job._id).catch((err) => {
      logger.warn({ runId: job.runId, err: String(err) }, 'Non-fatal error extracting video learning');
    });

    // Send preview + metadata + inline buttons to single Telegram admin ONLY when QA passes and B2 objects are verified
    if (
      overallQaPassed &&
      isTelegramEnabled(effectiveEnv) &&
      getConfiguredAdminChatId(effectiveEnv)
    ) {
      try {
        const tgClient = new HttpTelegramClient(effectiveEnv.TELEGRAM_BOT_TOKEN!);
        await sendVideoApprovalToTelegram({
          env: effectiveEnv,
          client: tgClient,
          jobId: job._id,
          videoVersionId: videoVersion._id,
          previewLocalPath: previewPath,
          storage: videoStorage,
        });
      } catch (tgErr) {
        logger.warn({ runId: job.runId, err: String(tgErr) }, 'Non-fatal Telegram preview dispatch error');
      }
    }
  }
}
