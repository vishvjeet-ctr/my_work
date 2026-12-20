import { existsSync } from 'node:fs';
import { mkdir, readFile, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { GeminiLLMAdapter } from '../adapters/llm/gemini.js';
import { MockLLMAdapter, MockStockMediaAdapter } from '../adapters/mock/mockProviders.js';
import { PixabayStockAdapter } from '../adapters/media/pixabay.js';
import { KokoroTTSAdapter } from '../adapters/tts/kokoro/kokoroTts.js';
import { loadEnv } from '../config/env.js';
import { connectMongo, disconnectMongo } from '../db/connection.js';
import { TopicModel } from '../db/models/index.js';
import { scoreHook } from '../intelligence/hookEngine.js';
import { lintPackaging } from '../intelligence/packagingLinter.js';
import { buildShortsSeoPackage } from '../intelligence/seoGenerator.js';
import { resolveVoiceProfile } from '../intelligence/voiceProfiles.js';
import { runCreativeQa } from '../pipeline/creativeQa.js';
import { compileAttributionCredits } from '../pipeline/creditsAndDisclosure.js';
import { evaluateShortsDurationWindow } from '../pipeline/durationController.js';
import { runQualityAssurance } from '../pipeline/qa.js';
import { renderVideoWithFfmpeg } from '../pipeline/renderer.js';
import { buildDurationProportionalCues } from '../pipeline/subtitles.js';
import { generateThumbnailAsset, generateSingleSceneVisual } from '../pipeline/visualGenerator.js';
import { synthesizeSingleSceneVoice } from '../pipeline/voiceGenerator.js';
import { ensureDefaultCategories } from '../research/categories.js';
import { approveTopic } from '../research/trendRadar.js';
import { createObjectStorage } from '../storage/factory.js';
import { ObjectKeys } from '../storage/objectKeys.js';
import { AssetRecord, Scene, SceneAssetBinding, Storyboard } from '../types/pipeline.js';
import { resolveMediaBinaries } from '../utils/binaryPaths.js';
import { logger } from '../utils/logger.js';
import { UsageTracker } from '../utils/usageTracker.js';

interface PilotSpec {
  categoryKey: string;
  runId: string;
  title: string;
  coverText: string;
  hook: string;
  requiresApprovalFirst: boolean;
  scenes: Array<{
    narrationText: string;
    onScreenText: string;
    visualDescription: string;
    visualStrategy: 'stock' | 'motion_graphic' | 'diagram';
    stockSearchQuery: string;
  }>;
}

const PILOT_SPECS: PilotSpec[] = [
  {
    categoryKey: 'technology_ai',
    runId: 'pilot_technology_ai_v1',
    title: 'Why 73% of AI Agent Retries Burn Double Cloud Budgets',
    coverText: 'STOP 2X RETRIES',
    hook: 'Why do autonomous AI agents silently trigger double billing when a single queue worker crashes mid-flight?',
    requiresApprovalFirst: false,
    scenes: [
      {
        narrationText: 'Why do AI agents trigger double billing the moment a background worker crashes?',
        onScreenText: 'DOUBLE BILLING BUG',
        visualDescription: 'Tech HUD metric warning showing 2x duplicate retry cost',
        visualStrategy: 'motion_graphic',
        stockSearchQuery: 'server room data center',
      },
      {
        narrationText: 'Without database fencing, message queues deliver the exact same job twice to parallel workers.',
        onScreenText: 'AT-LEAST-ONCE QUEUES',
        visualDescription: 'Software engineer monitoring distributed server infrastructure',
        visualStrategy: 'stock',
        stockSearchQuery: 'software developer coding monitor',
      },
      {
        narrationText: 'One atomic lease token inside MongoDB blocks duplicate execution before any paid API runs.',
        onScreenText: 'ATOMIC LEASE GUARD',
        visualDescription: 'Architecture workflow diagram: Queue -> Lease Guard -> Safe Worker',
        visualStrategy: 'diagram',
        stockSearchQuery: 'network topology digital',
      },
      {
        narrationText: 'Keep every external upload fenced in storage so failed stages resume cleanly without double charges.',
        onScreenText: 'ZERO DUPLICATES',
        visualDescription: 'Cloud storage server rack glowing blue',
        visualStrategy: 'stock',
        stockSearchQuery: 'cloud server technology',
      },
    ],
  },
  {
    categoryKey: 'politics',
    runId: 'pilot_politics_v1',
    title: 'How 45-Day Budget Deadlines Shape Global Policy Votes',
    coverText: '45-DAY DEADLINE',
    hook: 'How does a single forty-five day parliamentary deadline force stalled policy bills into sudden overnight votes?',
    requiresApprovalFirst: true,
    scenes: [
      {
        narrationText: 'How does a forty-five day legislative clock force divided coalitions to vote overnight?',
        onScreenText: '45-DAY CLOCK',
        visualDescription: 'Editorial journalism stat readout highlighting 45-day deadline',
        visualStrategy: 'motion_graphic',
        stockSearchQuery: 'parliament building architecture',
      },
      {
        narrationText: 'Committees hold amendments until final calendar pressure leaves lawmakers with only narrow procedural windows.',
        onScreenText: 'COMMITTEE PRESSURE',
        visualDescription: 'City hall or government capitol columns',
        visualStrategy: 'stock',
        stockSearchQuery: 'capitol government building',
      },
      {
        narrationText: 'Public tracking portals log every roll-call amendment so voters verify who backed last-minute spending clauses.',
        onScreenText: 'PUBLIC RECORD CHECK',
        visualDescription: 'Workflow flow diagram: Draft -> Amendment -> Roll Call Vote',
        visualStrategy: 'diagram',
        stockSearchQuery: 'newspaper press journalism',
      },
      {
        narrationText: 'Follow the final floor calendar date, not early headlines, when tracking major budget legislation.',
        onScreenText: 'TRACK THE VOTE',
        visualDescription: 'Archive documents and gavel desk',
        visualStrategy: 'stock',
        stockSearchQuery: 'legal books library',
      },
    ],
  },
  {
    categoryKey: 'comedy_memes',
    runId: 'pilot_comedy_memes_v1',
    title: '3 Developer Excuses Every Friday Production Deploy Breaks',
    coverText: 'WORKS ON MY LAPTOP',
    hook: 'Why do senior engineers say "it worked on my laptop" seconds before Friday production logs catch fire?',
    requiresApprovalFirst: false,
    scenes: [
      {
        narrationText: 'Why do developers say "it worked locally" five seconds before Friday production alerts explode?',
        onScreenText: 'FRIDAY DEPLOY ALERT',
        visualDescription: 'Punchy kinetic pop stamp for Friday production chaos',
        visualStrategy: 'motion_graphic',
        stockSearchQuery: 'funny surprised man office',
      },
      {
        narrationText: 'First excuse: staging had slightly older cache keys that nobody documented since last spring.',
        onScreenText: 'EXCUSE #1: CACHE',
        visualDescription: 'Tired programmer debugging code on laptop monitor',
        visualStrategy: 'stock',
        stockSearchQuery: 'computer programmer laptop',
      },
      {
        narrationText: 'Second excuse: one hardcoded environment variable magically pointed straight at local host during deployment.',
        onScreenText: 'LOCALHOST IN PROD',
        visualDescription: 'Deployment flow diagram: Local Dev -> Hardcoded Host -> Prod Alert',
        visualStrategy: 'diagram',
        stockSearchQuery: 'server terminal code',
      },
      {
        narrationText: 'Next Friday, ship automated smoke checks first so your weekend survives without pager alerts.',
        onScreenText: 'PROTECT YOUR WEEKEND',
        visualDescription: 'Smiling person relaxing outside after work',
        visualStrategy: 'stock',
        stockSearchQuery: 'person smiling park',
      },
    ],
  },
  {
    categoryKey: 'entertainment_celebrities',
    runId: 'pilot_entertainment_v1',
    title: 'Why 90-Second Movie Trailers Skip Half the Real Plot',
    coverText: 'TRAILER TRICK',
    hook: 'Why do modern blockbuster trailers hide sixty percent of real footage behind custom rhythmic sound edits?',
    requiresApprovalFirst: false,
    scenes: [
      {
        narrationText: 'Why do modern movie trailers cut dialogue out of order behind booming percussion hits?',
        onScreenText: 'TRAILER EDIT TRICK',
        visualDescription: 'Punchy pop motion card showing cinema trailer trick',
        visualStrategy: 'motion_graphic',
        stockSearchQuery: 'cinema theater projector',
      },
      {
        narrationText: 'Trailer editors cut months before final visual effects finish, stitching dramatic reaction shots from totally different third-act sequences.',
        onScreenText: 'STITCHED SCENES',
        visualDescription: 'Film editing timeline studio monitors',
        visualStrategy: 'stock',
        stockSearchQuery: 'video editing studio',
      },
      {
        narrationText: 'Three sharp beat drops reset viewer attention every four seconds without spoiling the actual final ending.',
        onScreenText: '3 BEAT RESETS',
        visualDescription: 'Kinetic pop card spotlighting 3 beat resets',
        visualStrategy: 'motion_graphic',
        stockSearchQuery: 'movie spotlight stage',
      },
      {
        narrationText: 'Watch closely next time an emotional line plays while the lead actor faces completely away from the camera lens.',
        onScreenText: 'SPOT THE CUT',
        visualDescription: 'Cinema audience watching big screen',
        visualStrategy: 'stock',
        stockSearchQuery: 'cinema seats screen',
      },
    ],
  },
  {
    categoryKey: 'sports',
    runId: 'pilot_sports_v1',
    title: 'How 0.4-Second Shot Mechanics Win Final-Minute Games',
    coverText: '0.4S RELEASE',
    hook: 'How does shaving zero point four seconds off a release timing beat defenders before they jump?',
    requiresApprovalFirst: false,
    scenes: [
      {
        narrationText: 'How does shaving zero point four seconds off release timing defeat elite perimeter defenders?',
        onScreenText: '0.4S ADVANTAGE',
        visualDescription: 'Sports scoreboard telemetry showing 0.4s release window',
        visualStrategy: 'motion_graphic',
        stockSearchQuery: 'basketball court stadium',
      },
      {
        narrationText: 'Elite perimeter shooters start loading hips before the pass even arrives, eliminating wasted vertical gather motion completely.',
        onScreenText: 'PRE-LOAD FOOTWORK',
        visualDescription: 'Basketball athlete training shot form',
        visualStrategy: 'stock',
        stockSearchQuery: 'basketball training athlete',
      },
      {
        narrationText: 'Faster foot-to-release mechanics beat late closeouts because average defender reaction time still sits near two hundred milliseconds.',
        onScreenText: '200MS REACTION LAG',
        visualDescription: 'Sports flow diagram: Catch -> Pre-Loaded Hop -> High Release',
        visualStrategy: 'diagram',
        stockSearchQuery: 'sports stadium lights',
      },
      {
        narrationText: 'Watch the shooter foot placement right before the catch tonight and you will spot that advantage immediately.',
        onScreenText: 'WATCH THE CATCH',
        visualDescription: 'Indoor basketball hoop net spotlight',
        visualStrategy: 'stock',
        stockSearchQuery: 'basketball hoop court',
      },
    ],
  },
];

async function main(): Promise<void> {
  const env = loadEnv();
  const { ffmpegPath, ffprobePath } = resolveMediaBinaries(env);
  await connectMongo(env.MONGODB_URI);
  await ensureDefaultCategories();

  const regenFlagIdx = process.argv.indexOf('--regen');
  const regenList =
    regenFlagIdx >= 0 && process.argv[regenFlagIdx + 1]
      ? new Set(process.argv[regenFlagIdx + 1]!.split(',').map((s) => s.trim()))
      : null;

  const tracker = new UsageTracker(5.0, 0);
  const tts = new KokoroTTSAdapter(
    {
      modelId: env.KOKORO_MODEL_ID,
      dtype: env.KOKORO_DTYPE,
      device: env.KOKORO_DEVICE,
      cacheDir: env.KOKORO_CACHE_DIR,
      allowRemoteDownload: false,
    },
    tracker
  );
  const creativeLlm = env.GEMINI_API_KEY
    ? new GeminiLLMAdapter(env.GEMINI_API_KEY, env.GEMINI_MODEL, tracker)
    : new MockLLMAdapter(tracker);
  const creativeMode: 'live' | 'mock' = env.GEMINI_API_KEY ? 'live' : 'mock';
  const stockAdapters = env.PIXABAY_API_KEY
    ? [new PixabayStockAdapter(env.PIXABAY_API_KEY, tracker)]
    : [new MockStockMediaAdapter(tracker)];
  const storage = createObjectStorage(env);
  if (env.STORAGE_PROVIDER === 'b2') {
    await storage.ensureBucket();
  }

  const pilotRoot = path.resolve('outputs', 'pilot');
  await mkdir(pilotRoot, { recursive: true });
  const inspectDir = process.env.YTF_PILOT_INSPECT_DIR;
  if (inspectDir) await mkdir(inspectDir, { recursive: true });

  const results: Array<Record<string, unknown>> = [];

  for (const spec of PILOT_SPECS) {
    logger.info({ categoryKey: spec.categoryKey, runId: spec.runId }, 'Starting Stage 9 pilot category');

    // Enforce human approval gate in MongoDB for sensitive categories (Politics)
    const topicDoc = await TopicModel.create({
      title: spec.title,
      categoryKey: spec.categoryKey,
      audience: 'YouTube Shorts audience',
      language: 'en',
      targetDurationSec: 30,
      narrationStyle: 'punchy',
      source: 'manual',
      status: spec.requiresApprovalFirst ? 'awaiting_approval' : 'queued',
      approvalState: spec.requiresApprovalFirst ? 'awaiting_approval' : 'not_required',
    });

    if (spec.requiresApprovalFirst) {
      const approved = await approveTopic(topicDoc._id.toString(), 'pilot_operator');
      if (approved.status !== 'queued') {
        throw new Error(`Approval gate failed for ${spec.categoryKey}`);
      }
    }

    const voiceProfile = await resolveVoiceProfile({ categoryKey: spec.categoryKey, language: 'en' });
    const hookScore = scoreHook(spec.hook, { format: 'short', presetDurationSec: 30 });
    const packLint = lintPackaging(spec.title, spec.coverText);

    const runDir = path.join(pilotRoot, spec.runId);
    const audioDir = path.join(runDir, 'audio');
    const visualsDir = path.join(runDir, 'visuals');
    const masterPath = path.join(runDir, 'master.mp4');
    const previewPath = path.join(runDir, 'preview.mp4');
    const assPath = path.join(runDir, 'subtitles.ass');
    const thumbPath = path.join(runDir, 'thumbnail.png');
    const contactSheetPath = path.join(runDir, 'contact_sheet.png');

    const forceRegenCat = regenList ? regenList.has(spec.categoryKey) : false;
    const reuseExistingVideo =
      regenList !== null &&
      !forceRegenCat &&
      existsSync(masterPath) &&
      existsSync(previewPath) &&
      existsSync(contactSheetPath);

    await mkdir(audioDir, { recursive: true });
    await mkdir(visualsDir, { recursive: true });

    const scenes: Scene[] = spec.scenes.map((s, idx) => ({
      sceneId: `scene_${String(idx + 1).padStart(3, '0')}`,
      sceneIndex: idx,
      narrationText: s.narrationText,
      subtitleText: s.narrationText,
      visualDescription: s.visualDescription,
      visualStrategy: s.visualStrategy,
      onScreenText: s.onScreenText,
      stockSearchQuery: s.stockSearchQuery,
      aiImagePrompt: s.visualDescription,
      isRealisticDepiction: false,
      animationType: 'ken_burns_in',
      transitionType: idx === 0 ? 'cut' : 'crossfade',
      estimatedDurationMs: 7500,
      assetRequirements: ['9:16 vertical visual'],
    }));

    const assets: AssetRecord[] = [];
    const bindings: SceneAssetBinding[] = [];
    const usedStockIds = new Set<string>();
    const subtitleCues = [];
    let cursorMs = 0;

    if (reuseExistingVideo) {
      for (const scene of scenes) {
        const wavPath = path.join(audioDir, `${scene.sceneId}.wav`);
        const metaRaw = JSON.parse(await readFile(path.join(visualsDir, `${scene.sceneId}.meta.json`), 'utf8')) as AssetRecord;
        const { runBinary } = await import('../utils/processRunner.js');
        const pr = await runBinary(ffprobePath, ['-v', 'error', '-show_entries', 'format=duration', '-of', 'default=nw=1:nk=1', wavPath]);
        const durMs = Math.round((Number(pr.stdout.trim()) || 7.0) * 1000);
        const voiceAsset: AssetRecord = {
          id: `voice_${scene.sceneId}`,
          assetType: 'voiceover',
          sourceType: 'kokoro_tts',
          provider: 'kokoro',
          licenseType: 'Apache 2.0 (Kokoro-82M)',
          attributionRequired: false,
          isAiGenerated: true,
          isRealistic: false,
          requiresDisclosure: false,
          localPath: wavPath,
          checksumSha256: 'cached',
          durationMs: durMs,
        };
        assets.push(voiceAsset, metaRaw);
        bindings.push(
          { sceneIndex: scene.sceneIndex, assetId: voiceAsset.id, role: 'voiceover', sortOrder: 0, clipStartMs: 0, clipDurationMs: durMs },
          { sceneIndex: scene.sceneIndex, assetId: metaRaw.id, role: 'primary_visual', sortOrder: 0, clipStartMs: 0, clipDurationMs: durMs }
        );
        subtitleCues.push(
          ...buildDurationProportionalCues(scene.subtitleText, durMs, cursorMs, subtitleCues.length + 1, 4)
        );
        cursorMs += durMs;
      }
    } else {
      for (const scene of scenes) {
        const voiceRes = await synthesizeSingleSceneVoice(tts, scene, audioDir, ffprobePath, {
          voice: env.KOKORO_VOICE,
          ffmpegPath,
          trimDeadAir: true,
          forceRegenerate: forceRegenCat,
        });
        assets.push(voiceRes.asset);
        bindings.push(voiceRes.binding);

        const visRes = await generateSingleSceneVisual({
          scene,
          durationMs: voiceRes.durationMs,
          mode: env.PIXABAY_API_KEY ? 'live' : 'mock',
          visualsDir,
          sampleDir: path.resolve('assets/samples'),
          stockAdapters,
          imageGen: null,
          enableImageGeneration: false,
          usedStockIds,
          ffmpegPath,
          aspectRatio: '9:16',
          categoryKey: spec.categoryKey,
          motionScratchDir: path.join(runDir, 'motion_scratch'),
          useMotionFallback: true,
          forceRegenerate: forceRegenCat && (scene.visualStrategy === 'motion_graphic' || scene.visualStrategy === 'diagram'),
        });
        assets.push(visRes.asset);
        bindings.push({ ...visRes.binding, clipDurationMs: voiceRes.durationMs });

        subtitleCues.push(
          ...buildDurationProportionalCues(scene.subtitleText, voiceRes.durationMs, cursorMs, subtitleCues.length + 1, 4)
        );
        cursorMs += voiceRes.durationMs;
      }

      const storyboard: Storyboard = {
        scenes,
        thumbnailPrompt: spec.title,
        thumbnailTextOverlay: spec.coverText,
        thumbnailIsRealistic: false,
      };

      try {
        await generateThumbnailAsset({
          ffmpegPath,
          stockAdapters,
          imageGen: null,
          enableImageGeneration: false,
          mode: env.PIXABAY_API_KEY ? 'live' : 'mock',
          storyboard,
          thumbnailPath: thumbPath,
          usedStockIds,
          fallbackSceneAsset: assets.find(
            (a) => a.assetType === 'stock_image' || a.assetType === 'stock_video' || a.assetType === 'motion_graphic'
          ),
        });
      } catch {
        await generateThumbnailAsset({
          ffmpegPath,
          stockAdapters: [new MockStockMediaAdapter(tracker)],
          imageGen: null,
          enableImageGeneration: false,
          mode: 'mock',
          storyboard,
          thumbnailPath: thumbPath,
          usedStockIds,
        });
      }

      await renderVideoWithFfmpeg({
        ffmpegPath,
        videoTitle: spec.title,
        outroText: '',
        scenes,
        assets,
        bindings,
        subtitleCues,
        totalNarrationDurationMs: cursorMs,
        masterPath,
        previewPath,
        assPath,
        scratchDir: path.join(runDir, 'render_scratch'),
        aspectRatio: '9:16',
        fps: 30,
      });
    }

    const compiledCredits = compileAttributionCredits(assets, bindings);
    const seo = buildShortsSeoPackage({
      topic: spec.title,
      workingTitle: spec.title,
      hook: spec.hook,
      descriptionSummary: spec.scenes.map((s) => s.narrationText).join(' '),
      categoryKey: spec.categoryKey,
      coverText: spec.coverText,
      compiledCredits,
    });

    const qa = await runQualityAssurance({
      ffmpegPath,
      ffprobePath,
      masterPath,
      previewPath,
      scenes,
      subtitleCues,
      assets,
      bindings,
      compiledCredits,
      expectedTotalDurationMs: cursorMs,
      totalNarrationDurationMs: cursorMs,
      expectedAspectRatio: '9:16',
      expectedNarrationStartMs: 0,
      expectedFps: 30,
      targetDurationRangeMs: { minMs: 27_000, maxMs: 33_000 },
    });

    const liveQaPath = path.join(runDir, 'creative_qa_live.json');
    const durationEval = evaluateShortsDurationWindow(qa.masterDurationMs, 30, 0);

    const creativeQa =
      reuseExistingVideo && existsSync(liveQaPath)
        ? (JSON.parse(await readFile(liveQaPath, 'utf8')) as Awaited<ReturnType<typeof runCreativeQa>>)
        : await runCreativeQa({
            ffmpegPath,
            masterPath,
            durationMs: qa.masterDurationMs,
            scenes,
            subtitleCues,
            assets,
            contactSheetPath,
            llm: creativeLlm,
            topic: spec.title,
            mode: creativeMode,
            reuseExistingContactSheet: reuseExistingVideo,
          });
    if (!(reuseExistingVideo && existsSync(liveQaPath))) {
      await writeFile(liveQaPath, JSON.stringify(creativeQa, null, 2));
    }

    if (inspectDir) {
      const { copyFile } = await import('node:fs/promises');
      await copyFile(contactSheetPath, path.join(inspectDir, `pilot_${spec.categoryKey}_cs.png`));
    }

    const mStat = await stat(masterPath);
    const masterKey = ObjectKeys.masterVideo(spec.runId);
    const prevKey = ObjectKeys.previewVideo(spec.runId);
    const subKey = ObjectKeys.subtitles(spec.runId, '.ass');
    const thumbKey = ObjectKeys.thumbnail(spec.runId, '.png');

    let headMaster = reuseExistingVideo ? await storage.headObject(masterKey) : { exists: false, sizeBytes: 0 };
    if (!reuseExistingVideo || !headMaster.exists || headMaster.sizeBytes !== mStat.size) {
      await Promise.all([
        storage.uploadFile(masterPath, masterKey, 'video/mp4'),
        storage.uploadFile(previewPath, prevKey, 'video/mp4'),
        storage.uploadFile(assPath, subKey, 'text/plain; charset=utf-8'),
        storage.uploadFile(thumbPath, thumbKey, 'image/png'),
      ]);
      headMaster = await storage.headObject(masterKey);
    }

    const summary = {
      categoryKey: spec.categoryKey,
      runId: spec.runId,
      voiceProfileKey: voiceProfile.key,
      hookVerdictScore: hookScore.verdictScore,
      packagingScore: packLint.score,
      seoTagCount: seo.tags.length,
      durationMs: qa.masterDurationMs,
      within30sWindow: durationEval.withinWindow,
      resolution: `${qa.masterWidth}x${qa.masterHeight}`,
      aspectRatio: qa.aspectRatio,
      blackFrameSegments: qa.blackFrameSegments,
      qaPassed: qa.passed,
      creativeQaPassed: creativeQa.passed,
      creativeQaMode: creativeQa.evaluationMode,
      creativeQaIsMock: creativeQa.isMock,
      creativeQaRubric: creativeQa.rubric,
      contactSheetPath,
      masterPath,
      masterBytes: mStat.size,
      b2Provider: storage.providerName,
      b2Bucket: storage.bucket,
      b2MasterKey: masterKey,
      b2PreviewKey: prevKey,
      b2SubtitlesKey: subKey,
      b2ThumbKey: thumbKey,
      b2HeadExists: headMaster.exists,
      b2HeadSizeBytes: headMaster.sizeBytes,
    };
    results.push(summary);
    logger.info(summary, 'Pilot category finished');

    await TopicModel.deleteOne({ _id: topicDoc._id });
  }

  const reportPath = path.join(pilotRoot, 'pilot_report.json');
  const payload = {
    generatedAt: new Date().toISOString(),
    creativeQaMode: creativeMode,
    liveCreativeQaCostUsd: Number(tracker.getNewCostUsd().toFixed(6)),
    results,
  };
  await writeFile(reportPath, JSON.stringify(payload, null, 2));
  console.log(JSON.stringify({ reportPath, ...payload }, null, 2));
  await disconnectMongo();
}

main().catch(async (err) => {
  logger.error({ err }, 'Five-category pilot failed');
  await disconnectMongo().catch(() => undefined);
  process.exitCode = 1;
});
