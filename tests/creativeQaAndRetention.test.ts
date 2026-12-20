import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  createSolidPngBuffer,
  createToneWavBuffer,
  MockLLMAdapter,
} from '../src/adapters/mock/mockProviders.js';
import { loadEnv } from '../src/config/env.js';
import { connectMongo, disconnectMongo } from '../src/db/connection.js';
import { JobModel, TopicModel, VideoLearningModel } from '../src/db/models/index.js';
import {
  analyzeRetention,
  parseRetentionCsv,
  saveRetentionInsightToLearning,
} from '../src/intelligence/retentionAnalyzer.js';
import { runCreativeQa } from '../src/pipeline/creativeQa.js';
import { renderVideoWithFfmpeg } from '../src/pipeline/renderer.js';
import { buildDurationProportionalCues } from '../src/pipeline/subtitles.js';
import { AssetRecord, Scene, SceneAssetBinding } from '../src/types/pipeline.js';
import { resolveMediaBinaries } from '../src/utils/binaryPaths.js';
import { UsageTracker } from '../src/utils/usageTracker.js';

const TEST_MONGO_URI =
  process.env.TEST_MONGODB_URI ?? 'mongodb://127.0.0.1:27017/yt_factory_test?replicaSet=rs0';

const tempDirs: string[] = [];

describe('Stage 7 — Independent Creative QA & Retention Learning', () => {
  beforeAll(async () => {
    await connectMongo(TEST_MONGO_URI);
  });

  afterAll(async () => {
    for (const dir of tempDirs) {
      await rm(dir, { recursive: true, force: true }).catch(() => undefined);
    }
    await disconnectMongo();
  });

  it('extracts 3x2 contact sheet PNG from rendered vertical MP4 and runs independent Creative QA', async () => {
    const env = loadEnv({ PIPELINE_MODE: 'mock' });
    const { ffmpegPath } = resolveMediaBinaries(env);
    const dir = await mkdtemp(path.join(os.tmpdir(), 'ytf-stage7-cqa-'));
    tempDirs.push(dir);

    const imgA = path.join(dir, 'a.png');
    const imgB = path.join(dir, 'b.png');
    const wavA = path.join(dir, 'a.wav');
    const wavB = path.join(dir, 'b.wav');
    await writeFile(imgA, createSolidPngBuffer(1080, 1920, [30, 80, 175]));
    await writeFile(imgB, createSolidPngBuffer(1080, 1920, [20, 145, 110]));
    await writeFile(wavA, createToneWavBuffer(3000, 280));
    await writeFile(wavB, createToneWavBuffer(3000, 360));

    const scenes: Scene[] = [
      {
        sceneId: 'scene_001',
        sceneIndex: 0,
        narrationText: 'Every second counts in the opening hook.',
        subtitleText: 'Every second counts in the opening hook.',
        visualDescription: 'Tech HUD signal card',
        visualStrategy: 'motion_graphic',
        onScreenText: '0:00 HOOK',
        stockSearchQuery: 'technology monitor',
        aiImagePrompt: 'Tech card',
        isRealisticDepiction: false,
        animationType: 'ken_burns_in',
        transitionType: 'cut',
        estimatedDurationMs: 3000,
        assetRequirements: ['9:16 vertical visual'],
      },
      {
        sceneId: 'scene_002',
        sceneIndex: 1,
        narrationText: 'Database fencing stops duplicate retries cleanly.',
        subtitleText: 'Database fencing stops duplicate retries cleanly.',
        visualDescription: 'Diagram flow',
        visualStrategy: 'stock',
        onScreenText: 'FENCE LOCK',
        stockSearchQuery: 'server room',
        aiImagePrompt: 'Server',
        isRealisticDepiction: false,
        animationType: 'ken_burns_in',
        transitionType: 'crossfade',
        estimatedDurationMs: 3000,
        assetRequirements: ['9:16 vertical visual'],
      },
    ];

    const assets: AssetRecord[] = [
      {
        id: 'v0',
        assetType: 'voiceover',
        sourceType: 'kokoro_tts',
        provider: 'kokoro',
        licenseType: 'local',
        attributionRequired: false,
        isAiGenerated: false,
        isRealistic: false,
        requiresDisclosure: false,
        localPath: wavA,
        checksumSha256: '0'.repeat(64),
        durationMs: 3000,
      },
      {
        id: 'v1',
        assetType: 'voiceover',
        sourceType: 'kokoro_tts',
        provider: 'kokoro',
        licenseType: 'local',
        attributionRequired: false,
        isAiGenerated: false,
        isRealistic: false,
        requiresDisclosure: false,
        localPath: wavB,
        checksumSha256: '0'.repeat(64),
        durationMs: 3000,
      },
      {
        id: 'vis0',
        assetType: 'stock_image',
        sourceType: 'bang_motion',
        provider: 'bang_motion',
        licenseType: 'MIT',
        attributionRequired: false,
        isAiGenerated: false,
        isRealistic: false,
        requiresDisclosure: false,
        localPath: imgA,
        checksumSha256: '0'.repeat(64),
        width: 1080,
        height: 1920,
      },
      {
        id: 'vis1',
        assetType: 'stock_image',
        sourceType: 'stock_pixabay',
        provider: 'pixabay',
        externalId: 'px-22',
        licenseType: 'Pixabay',
        attributionRequired: false,
        isAiGenerated: false,
        isRealistic: false,
        requiresDisclosure: false,
        localPath: imgB,
        checksumSha256: '0'.repeat(64),
        width: 1080,
        height: 1920,
      },
    ];

    const bindings: SceneAssetBinding[] = [
      { sceneIndex: 0, assetId: 'v0', role: 'voiceover', sortOrder: 0, clipStartMs: 0, clipDurationMs: 3000 },
      { sceneIndex: 0, assetId: 'vis0', role: 'primary_visual', sortOrder: 0, clipStartMs: 0, clipDurationMs: 3000 },
      { sceneIndex: 1, assetId: 'v1', role: 'voiceover', sortOrder: 0, clipStartMs: 0, clipDurationMs: 3000 },
      { sceneIndex: 1, assetId: 'vis1', role: 'primary_visual', sortOrder: 0, clipStartMs: 0, clipDurationMs: 3000 },
    ];

    const cues = [
      ...buildDurationProportionalCues(scenes[0]!.narrationText, 3000, 0, 1, 4),
      ...buildDurationProportionalCues(scenes[1]!.narrationText, 3000, 3000, 3, 4),
    ];

    const masterPath = path.join(dir, 'master.mp4');
    await renderVideoWithFfmpeg({
      ffmpegPath,
      videoTitle: 'Creative QA Proof',
      outroText: '',
      scenes,
      assets,
      bindings,
      subtitleCues: cues,
      totalNarrationDurationMs: 6000,
      masterPath,
      previewPath: path.join(dir, 'preview.mp4'),
      assPath: path.join(dir, 'subs.ass'),
      scratchDir: path.join(dir, 'scratch'),
      aspectRatio: '9:16',
      fps: 30,
    });

    const contactSheetPath = process.env.YTF_INSPECT_CONTACT_SHEET ?? path.join(dir, 'contact_sheet.png');
    const cqa = await runCreativeQa({
      ffmpegPath,
      masterPath,
      durationMs: 6000,
      scenes,
      subtitleCues: cues,
      assets,
      contactSheetPath,
      llm: new MockLLMAdapter(new UsageTracker(2)),
      topic: 'AI Agent Locks',
      mode: 'mock',
    });

    expect(cqa.passed).toBe(true);
    expect(cqa.contactSheetBytes).toBeGreaterThan(2000);
    expect(cqa.deterministicChecks.uniqueVisualSources).toBe(2);
    expect(cqa.deterministicChecks.hasMotionOrDiagramScene).toBe(true);
    expect(cqa.deterministicChecks.maxCaptionWords).toBeLessThanOrEqual(4);
  }, 60_000);

  it('analyzes YouTube Studio retention CSV hook leaks & cliffs and saves into VideoLearning', async () => {
    const csv = [
      'Position,Audience retention (%)',
      '0,100%',
      '5,84%',
      '10,69%',
      '20,66%',
      '40,63%',
      '50,48%',
      '75,44%',
      '100,41%',
    ].join('\n');

    const points = parseRetentionCsv(csv);
    expect(points).toHaveLength(8);

    const cues = [
      { index: 1, startMs: 0, endMs: 3000, text: 'Opening 3 second hook statement.' },
      { index: 2, startMs: 11000, endMs: 16000, text: 'Long boring background caveat caused cliff drop.' },
    ];

    const report = analyzeRetention({
      points,
      durationSec: 30,
      isShorts: true,
      cues,
      dataSource: 'youtube_studio_csv',
    });

    expect(report.hookLeakPct).toBeCloseTo(31, 1);
    expect(report.hookVerdict).toBe('leaking');
    expect(report.cliffs.length).toBeGreaterThanOrEqual(2);
    expect(report.recommendations.length).toBeGreaterThan(0);

    const topic = await TopicModel.create({
      title: 'Retention Test Topic',
      categoryKey: 'technology_ai',
      audience: 'builders',
      language: 'en',
      targetDurationSec: 30,
      narrationStyle: 'punchy',
      status: 'completed',
      source: 'manual',
    });
    const job = await JobModel.create({
      runId: `ret_test_${Date.now()}`,
      topicId: topic._id,
      mode: 'mock',
      status: 'completed',
      currentStage: 'qa',
      topicSnapshot: {
        topic: topic.title,
        audience: 'builders',
        language: 'en',
        targetDurationSec: 30,
        narrationStyle: 'punchy',
        aspectRatio: '9:16',
        categoryKey: 'technology_ai',
      },
    });
    await VideoLearningModel.create({
      jobId: job._id,
      runId: job.runId,
      topic: topic.title,
      workingTitle: topic.title,
      qaPassed: true,
    });

    const saved = await saveRetentionInsightToLearning({ jobId: job._id, analysis: report });
    expect(saved).toBe(true);

    const updated = await VideoLearningModel.findOne({ jobId: job._id }).lean();
    expect((updated?.retentionInsight as { hookVerdict?: string })?.hookVerdict).toBe('leaking');
    expect(updated?.improvementsForNextVideo.length).toBeGreaterThan(0);

    await VideoLearningModel.deleteOne({ jobId: job._id });
    await JobModel.deleteOne({ _id: job._id });
    await TopicModel.deleteOne({ _id: topic._id });
  });
});
