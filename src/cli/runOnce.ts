import { existsSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { createPipelineAdapters } from '../adapters/factory.js';
import { createSolidPngBuffer } from '../adapters/mock/mockProviders.js';
import { assertLiveEnv, loadEnv } from '../config/env.js';
import { compileAttributionCredits, evaluateSyntheticMediaDisclosure } from '../pipeline/creditsAndDisclosure.js';
import { runFactCheck } from '../pipeline/factChecker.js';
import { runQualityAssurance } from '../pipeline/qa.js';
import { INTRO_CARD_MS, renderVideoWithFfmpeg } from '../pipeline/renderer.js';
import { generateScript } from '../pipeline/scriptwriter.js';
import { generateStoryboard } from '../pipeline/storyboarder.js';
import { generateVisualAssets } from '../pipeline/visualGenerator.js';
import { generateVoiceovers } from '../pipeline/voiceGenerator.js';
import {
  FactCheckReport,
  FactCheckReportSchema,
  ScriptDocument,
  ScriptDocumentSchema,
  Storyboard,
  StoryboardSchema,
  TopicInput,
  TopicInputSchema,
} from '../types/pipeline.js';
import { resolveMediaBinaries } from '../utils/binaryPaths.js';
import { logger } from '../utils/logger.js';
import { UsageTracker } from '../utils/usageTracker.js';

export interface Phase1PipelineResult {
  runId: string;
  outputsRoot: string;
  masterPath: string;
  previewPath: string;
  thumbnailPath: string;
  subtitlesPath: string;
  qaReportPath: string;
  qaPassed: boolean;
  totalCostUsd: number;
  ttsProviderUsed: string;
}

export interface RunPhase1Options {
  runId?: string;
  outputsRoot?: string;
  sampleDir?: string;
  allowMockToneFallback?: boolean;
  envOverrides?: Partial<NodeJS.ProcessEnv>;
}

/**
 * Ensures at least one valid 1920x1080 sample visual exists in assets/sample/.
 */
async function ensureSampleAssetExists(sampleDir: string): Promise<void> {
  await mkdir(sampleDir, { recursive: true });
  const sampleFile = path.join(sampleDir, 'sample_studio_bg.png');
  try {
    const { existsSync } = await import('node:fs');
    if (!existsSync(sampleFile)) {
      await writeFile(sampleFile, createSolidPngBuffer(1920, 1080, [20, 42, 74]));
    }
  } catch {
    // Non-fatal if sample creation fails
  }
}

/**
 * Executes the Phase 1 Video Production Proof end-to-end from a manual topic.
 */
export async function runPhase1Proof(
  rawTopic: TopicInput,
  options: RunPhase1Options = {}
): Promise<Phase1PipelineResult> {
  const env = loadEnv(options.envOverrides);
  const topicInput = TopicInputSchema.parse(rawTopic);
  if (env.PIPELINE_MODE === 'live') {
    assertLiveEnv(env);
  }
  const { ffmpegPath, ffprobePath } = resolveMediaBinaries(env);
  const usageTracker = new UsageTracker(env.MAX_JOB_COST_USD);
  const adapters = createPipelineAdapters(env, usageTracker, options.allowMockToneFallback ?? false);

  const runId = options.runId ?? `run_${Date.now()}`;
  const outputsRoot = path.resolve(options.outputsRoot ?? 'outputs');
  const sampleDir = path.resolve(options.sampleDir ?? 'assets/sample');

  const scriptsDir = path.join(outputsRoot, 'scripts');
  const audioDir = path.join(outputsRoot, 'audio', runId);
  const visualsDir = path.join(outputsRoot, 'visuals', runId);
  const subtitlesDir = path.join(outputsRoot, 'subtitles');
  const thumbnailsDir = path.join(outputsRoot, 'thumbnails');
  const videosDir = path.join(outputsRoot, 'videos');
  const reportsDir = path.join(outputsRoot, 'reports');
  const scratchDir = path.resolve('scratch', runId);

  await Promise.all([
    mkdir(scriptsDir, { recursive: true }),
    mkdir(subtitlesDir, { recursive: true }),
    mkdir(thumbnailsDir, { recursive: true }),
    mkdir(videosDir, { recursive: true }),
    mkdir(reportsDir, { recursive: true }),
    ensureSampleAssetExists(sampleDir),
  ]);

  logger.info(
    {
      runId,
      mode: env.PIPELINE_MODE,
      ttsProvider: adapters.tts.providerName,
      voice: env.KOKORO_VOICE,
      topic: topicInput.topic,
    },
    'Starting Phase 1 pipeline'
  );

  const scriptPath = path.join(scriptsDir, `${runId}_script.json`);
  const factCheckPath = path.join(reportsDir, `${runId}_fact_check.json`);
  const storyboardPath = path.join(scriptsDir, `${runId}_storyboard.json`);
  const usagePath = path.join(reportsDir, `${runId}_usage.json`);

  if (existsSync(usagePath)) {
    try {
      const priorUsage = JSON.parse(await readFile(usagePath, 'utf8')) as {
        entries?: Array<Parameters<UsageTracker['record']>[0]>;
      };
      for (const entry of priorUsage.entries ?? []) {
        usageTracker.record(entry);
      }
    } catch {
      // Ignore malformed prior usage file
    }
  }

  // Stage 2 & 3: Script Generation + Fact Checking (resume if checkpoint already exists)
  let script: ScriptDocument;
  let factReport: FactCheckReport;

  if (existsSync(scriptPath) && existsSync(factCheckPath)) {
    script = ScriptDocumentSchema.parse(JSON.parse(await readFile(scriptPath, 'utf8')));
    factReport = FactCheckReportSchema.parse(JSON.parse(await readFile(factCheckPath, 'utf8')));
    logger.info({ runId }, 'Reusing completed script and fact-check checkpoints');
  } else {
    if (existsSync(scriptPath)) {
      script = ScriptDocumentSchema.parse(JSON.parse(await readFile(scriptPath, 'utf8')));
      logger.info({ runId }, 'Reusing completed script checkpoint');
    } else {
      script = await generateScript(adapters.llm, topicInput);
      await writeFile(scriptPath, JSON.stringify(script, null, 2));
    }

    factReport = await runFactCheck(adapters.llm, adapters.search, script, env.PIPELINE_MODE);
    for (let rev = 1; rev <= 2 && !factReport.passed; rev++) {
      logger.warn({ rev, instructions: factReport.revisionInstructions }, 'Fact check failed; revising script');
      script = await generateScript(adapters.llm, topicInput, factReport.revisionInstructions, script);
      await writeFile(scriptPath, JSON.stringify(script, null, 2));
      factReport = await runFactCheck(adapters.llm, adapters.search, script, env.PIPELINE_MODE);
    }

    await writeFile(factCheckPath, JSON.stringify(factReport, null, 2));
    if (!factReport.passed) {
      throw new Error(`Fact check failed after 2 revisions: ${factReport.revisionInstructions}`);
    }
  }

  // Stage 4: Storyboard
  let storyboard: Storyboard;
  if (existsSync(storyboardPath)) {
    storyboard = StoryboardSchema.parse(JSON.parse(await readFile(storyboardPath, 'utf8')));
    logger.info({ runId }, 'Reusing completed storyboard checkpoint');
  } else {
    storyboard = await generateStoryboard(adapters.llm, script);
    await writeFile(storyboardPath, JSON.stringify(storyboard, null, 2));
  }

  await writeFile(
    usagePath,
    JSON.stringify({ totalCostUsd: usageTracker.getTotalCostUsd(), entries: usageTracker.getEntries() }, null, 2)
  );

  // Stage 5: Voice Generation (Kokoro default)
  const voiceOut = await generateVoiceovers(adapters.tts, storyboard.scenes, audioDir, ffprobePath, {
    voice: env.KOKORO_VOICE,
    introOffsetMs: INTRO_CARD_MS,
  });

  const sceneDurations = new Map<number, number>();
  for (const b of voiceOut.bindings) {
    sceneDurations.set(b.sceneIndex, b.clipDurationMs);
  }

  // Stage 6: Visual Generation (Local sample in mock -> Stock -> Optional AI Gen)
  const thumbnailPath = path.join(thumbnailsDir, `${runId}_thumbnail.png`);
  const visualOut = await generateVisualAssets({
    ffmpegPath,
    stockAdapters: adapters.stockAdapters,
    imageGen: adapters.imageGen,
    enableImageGeneration: env.ENABLE_IMAGE_GENERATION,
    mode: env.PIPELINE_MODE,
    storyboard,
    sceneDurationsMs: sceneDurations,
    visualsDir,
    thumbnailPath,
    sampleDir,
  });

  const allAssets = [...voiceOut.assets, ...visualOut.assets];
  const allBindings = [...voiceOut.bindings, ...visualOut.bindings];
  const compiledCredits = compileAttributionCredits(allAssets, allBindings);
  const disclosure = evaluateSyntheticMediaDisclosure(allAssets, allBindings);

  // Stage 7: FFmpeg Video Assembly
  const masterPath = path.join(videosDir, `${runId}_master.mp4`);
  const previewPath = path.join(videosDir, `${runId}_preview.mp4`);
  const assPath = path.join(subtitlesDir, `${runId}.ass`);

  const renderOut = await renderVideoWithFfmpeg({
    ffmpegPath,
    videoTitle: script.workingTitle,
    outroText: script.cta,
    scenes: storyboard.scenes,
    assets: allAssets,
    bindings: allBindings,
    subtitleCues: voiceOut.subtitleCues,
    totalNarrationDurationMs: voiceOut.totalNarrationDurationMs,
    masterPath,
    previewPath,
    assPath,
    scratchDir,
    bgmPath: env.DEFAULT_BGM_PATH,
  });

  // Stage 8: Automated QA
  const qaReport = await runQualityAssurance({
    ffmpegPath,
    ffprobePath,
    masterPath,
    previewPath,
    scenes: storyboard.scenes,
    subtitleCues: voiceOut.subtitleCues,
    assets: allAssets,
    bindings: allBindings,
    compiledCredits,
    expectedTotalDurationMs: renderOut.expectedTotalDurationMs,
    totalNarrationDurationMs: voiceOut.totalNarrationDurationMs,
  });

  const qaReportPath = path.join(reportsDir, `${runId}_qa.json`);
  const fullDescription = [script.descriptionSummary, compiledCredits].filter(Boolean).join('\n\n');

  await Promise.all([
    writeFile(path.join(scriptsDir, `${runId}_script.json`), JSON.stringify(script, null, 2)),
    writeFile(path.join(scriptsDir, `${runId}_storyboard.json`), JSON.stringify(storyboard, null, 2)),
    writeFile(path.join(reportsDir, `${runId}_fact_check.json`), JSON.stringify(factReport, null, 2)),
    writeFile(
      path.join(reportsDir, `${runId}_metadata.json`),
      JSON.stringify(
        {
          mode: env.PIPELINE_MODE,
          ttsProvider: adapters.tts.providerName,
          voice: env.KOKORO_VOICE,
          title: script.workingTitle,
          description: fullDescription,
          tags: script.tags,
          disclosure,
          compiledCredits,
          assets: allAssets,
          bindings: allBindings,
        },
        null,
        2
      )
    ),
    writeFile(qaReportPath, JSON.stringify(qaReport, null, 2)),
    writeFile(
      path.join(reportsDir, `${runId}_usage.json`),
      JSON.stringify(
        { totalCostUsd: usageTracker.getTotalCostUsd(), entries: usageTracker.getEntries() },
        null,
        2
      )
    ),
  ]);

  logger.info(
    {
      runId,
      qaPassed: qaReport.passed,
      totalCostUsd: usageTracker.getTotalCostUsd(),
      masterPath,
      previewPath,
    },
    'Phase 1 pipeline completed'
  );

  return {
    runId,
    outputsRoot,
    masterPath,
    previewPath,
    thumbnailPath,
    subtitlesPath: assPath,
    qaReportPath,
    qaPassed: qaReport.passed,
    totalCostUsd: usageTracker.getTotalCostUsd(),
    ttsProviderUsed: adapters.tts.providerName,
  };
}

function parseCliArgs(argv: string[]): {
  runId?: string;
  topic: string;
  goal?: string;
  audience?: string;
  duration?: number;
  style?: string;
  mode?: string;
  outDir?: string;
  allowMockTone: boolean;
} {
  const args = new Map<string, string>();
  let allowMockTone = false;
  for (let i = 0; i < argv.length; i++) {
    const key = argv[i];
    if (key === '--allow-mock-tone') {
      allowMockTone = true;
    } else if (key?.startsWith('--') && argv[i + 1]) {
      args.set(key.slice(2), argv[i + 1]!);
      i++;
    }
  }
  return {
    runId: args.get('runId'),
    topic: args.get('topic') ?? 'How Automated Video Factories Turn Research Into Finished MP4s',
    goal: args.get('goal'),
    audience: args.get('audience'),
    duration: args.get('duration') ? Number(args.get('duration')) : undefined,
    style: args.get('style'),
    mode: args.get('mode'),
    outDir: args.get('outDir'),
    allowMockTone,
  };
}

const isDirectCli = process.argv[1]?.endsWith('runOnce.ts') || process.argv[1]?.endsWith('runOnce.js');
if (isDirectCli) {
  const cli = parseCliArgs(process.argv.slice(2));
  runPhase1Proof(
    {
      topic: cli.topic,
      goal: cli.goal,
      audience: cli.audience ?? 'software builders and creators',
      language: 'en',
      targetDurationSec: cli.duration ?? 60,
      narrationStyle: cli.style ?? 'clear, engaging documentary narration',
    },
    {
      runId: cli.runId,
      outputsRoot: cli.outDir,
      allowMockToneFallback: cli.allowMockTone,
      envOverrides: cli.mode ? { PIPELINE_MODE: cli.mode } : {},
    }
  )
    .then((res) => {
      if (!res.qaPassed) {
        process.exitCode = 1;
      }
    })
    .catch((err) => {
      logger.error({ err }, 'Phase 1 CLI run failed');
      process.exitCode = 1;
    });
}
