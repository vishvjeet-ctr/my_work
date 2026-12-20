import { Types } from 'mongoose';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { MockLLMAdapter, MockSearchAdapter } from '../src/adapters/mock/mockProviders.js';
import {
  extractYouTubeVideoId,
  parseIso8601DurationSec,
  YouTubeResearchAdapter,
} from '../src/adapters/youtube/youtubeResearch.js';
import { connectMongo, disconnectMongo } from '../src/db/connection.js';
import {
  JobModel,
  OutboxEventModel,
  SceneModel,
  ScriptModel,
  TopicModel,
  VideoLearningModel,
  VideoVersionModel,
  WorkflowEventModel,
  WorkflowStageRunModel,
} from '../src/db/models/index.js';
import { generateScript } from '../src/pipeline/scriptwriter.js';
import { generateStoryboard } from '../src/pipeline/storyboarder.js';
import {
  buildDurationProportionalCues,
  formatAssDocument,
  validateSubtitleCues,
} from '../src/pipeline/subtitles.js';
import {
  computeWeightedTopicScore,
  discoverTrendingTopics,
  isDuplicateTopic,
} from '../src/research/trendAgent.js';
import {
  buildPriorVideoLearningsContext,
  extractAndSaveVideoLearning,
  recordOperatorFeedback,
} from '../src/research/videoMemory.js';
import { UsageTracker } from '../src/utils/usageTracker.js';

const TEST_MONGO_URI = 'mongodb://127.0.0.1:27017/yt_factory_test?replicaSet=rs0';

describe('Research Automation & Previous-Video Learning', () => {
  beforeAll(async () => {
    await connectMongo(TEST_MONGO_URI);
  });

  afterAll(async () => {
    await disconnectMongo();
  });

  beforeEach(async () => {
    await Promise.all([
      TopicModel.deleteMany({}),
      JobModel.deleteMany({}),
      ScriptModel.deleteMany({}),
      SceneModel.deleteMany({}),
      VideoVersionModel.deleteMany({}),
      VideoLearningModel.deleteMany({}),
      WorkflowStageRunModel.deleteMany({}),
      OutboxEventModel.deleteMany({}),
      WorkflowEventModel.deleteMany({}),
    ]);
  });

  it('parses YouTube URLs and ISO-8601 durations accurately', () => {
    expect(extractYouTubeVideoId('https://www.youtube.com/watch?v=dQw4w9WgXcQ')).toBe('dQw4w9WgXcQ');
    expect(extractYouTubeVideoId('https://youtu.be/dQw4w9WgXcQ?t=12')).toBe('dQw4w9WgXcQ');
    expect(extractYouTubeVideoId('https://www.youtube.com/shorts/abcdefghijk')).toBe('abcdefghijk');
    expect(extractYouTubeVideoId('https://example.com/not-youtube')).toBeNull();

    expect(parseIso8601DurationSec('PT4M13S')).toBe(253);
    expect(parseIso8601DurationSec('PT1H2M5S')).toBe(3725);
    expect(parseIso8601DurationSec('invalid')).toBeUndefined();
  });

  it('computes weighted topic scores and detects near-duplicate topics', () => {
    const score = computeWeightedTopicScore({
      audienceDemand: 90,
      competitionGap: 80,
      originality: 85,
      retentionPotential: 80,
      researchFeasibility: 90,
    });
    expect(score).toBe(85);

    expect(
      isDuplicateTopic('How Message Queues and Workers Keep AI Apps Reliable 24/7', [
        'How Message Queues and Workers Keep AI Apps Reliable 24/7',
      ])
    ).toBe(true);
    expect(
      isDuplicateTopic('Message Queues Keeping AI Apps Reliable 24/7', [
        'How Message Queues and Workers Keep AI Apps Reliable 24/7',
      ])
    ).toBe(true);
    expect(
      isDuplicateTopic('Idempotent Workflows Prevent Duplicate Cloud Bills', [
        'How Message Queues and Workers Keep AI Apps Reliable 24/7',
      ])
    ).toBe(false);
  });

  it('adds SceneCallout overlays in ASS without breaking subtitle boundary validation', () => {
    const cues = buildDurationProportionalCues(
      'Queue workers recover cleanly after crashes.',
      4000,
      2000,
      1
    );
    expect(validateSubtitleCues(cues, 2000, 4000).valid).toBe(true);

    const ass = formatAssDocument(cues, {
      introTitle: 'Reliable Workflows',
      introDurationMs: 2000,
      sceneCallouts: [{ startMs: 2250, endMs: 5200, text: 'IDEMPOTENT WORKERS' }],
    });
    expect(ass).toContain('Style: SceneCallout');
    expect(ass).toContain('Dialogue: 1,0:00:02.25,0:00:05.20,SceneCallout,,0,0,0,,IDEMPOTENT WORKERS');
  });

  it('distills learnings from a prior run, records operator feedback, and injects them into trend discovery + script/storyboard', async () => {
    const topicDoc = await TopicModel.create({
      title: 'Existing Covered Queue Video',
      audience: 'developers',
      language: 'en',
      targetDurationSec: 60,
      narrationStyle: 'concise explainer',
      source: 'manual',
      status: 'completed',
    });

    const jobId = new Types.ObjectId();
    await JobModel.create({
      _id: jobId,
      runId: 'prior_run_001',
      topicId: topicDoc._id,
      mode: 'mock',
      status: 'completed',
      currentStage: 'qa',
      rewindEpoch: 0,
      maxBudgetUsd: 2,
      totalCostUsd: 0.05,
      topicSnapshot: {
        topic: 'Existing Covered Queue Video',
        audience: 'developers',
        language: 'en',
        targetDurationSec: 60,
        narrationStyle: 'concise explainer',
      },
      outputSummary: { qaPassed: false, masterDurationMs: 85000 },
    });

    await SceneModel.create([
      {
        jobId,
        rewindEpoch: 0,
        sceneId: 'scene_001',
        sceneIndex: 0,
        narrationText: 'First scene narration.',
        subtitleText: 'First scene narration.',
        visualDescription: 'Scene 1',
        visualStrategy: 'stock',
        onScreenText: 'Overview',
        stockSearchQuery: 'loading spinner screen',
        aiImagePrompt: 'diagram',
        isRealisticDepiction: false,
        animationType: 'stock_clip',
        transitionType: 'crossfade',
        estimatedDurationMs: 16000,
        actualAudioDurationMs: 16000,
        assetRequirements: ['stock_video'],
      },
    ]);

    await WorkflowStageRunModel.create({
      jobId,
      stageName: 'visual_scene',
      workUnitKey: 'scene_001',
      sceneIndex: 0,
      rewindEpoch: 0,
      status: 'completed',
      attempt: 2,
      maxAttempts: 3,
      idempotencyKey: 'prior_run_001:0:visual_scene:scene_001',
      errorMessage: 'transient dark clip',
    });

    await VideoVersionModel.create({
      jobId,
      rewindEpoch: 0,
      version: 1,
      videoTitle: 'Prior Queue Video',
      descriptionText: 'Desc',
      masterR2Bucket: 'test',
      masterR2Key: 'k1',
      previewR2Key: 'k2',
      thumbnailR2Key: 'k3',
      subtitlesR2Key: 'k4',
      compiledCredits: '',
      disclosureSummary: {
        requiresDisclosure: false,
        reason: 'none',
        aiAssetCount: 0,
        realisticAiAssetCount: 0,
      },
      qaPassed: false,
      masterDurationMs: 85000,
      masterSizeBytes: 1000000,
      previewSizeBytes: 500000,
      qaReport: {
        passed: false,
        checks: [{ name: 'zero_black_frame_segments', passed: false, details: 'Detected 1 black segment' }],
        masterDurationMs: 85000,
        masterWidth: 1920,
        masterHeight: 1080,
        aspectRatio: '16:9',
        masterFileSizeBytes: 1000000,
        previewFileSizeBytes: 500000,
        blackFrameSegments: 1,
        integratedLoudnessLufs: -14.5,
        maxVolumeDb: -1.5,
      },
    });

    const learned = await extractAndSaveVideoLearning(jobId);
    expect(learned).not.toBeNull();
    expect(learned!.flaggedVisualQueries).toContain('loading spinner screen');

    const withFeedback = await recordOperatorFeedback('prior_run_001', 'Keep opening hook punchier');
    expect(withFeedback.operatorFeedback).toBe('Keep opening hook punchier');

    const tracker = new UsageTracker(2.0);
    const llm = new MockLLMAdapter(tracker);
    const search = new MockSearchAdapter(tracker);
    const youtube = new YouTubeResearchAdapter({ mode: 'mock', searchAdapter: search });

    const discovered = await discoverTrendingTopics({
      niche: 'AI Backend Reliability',
      mode: 'mock',
      llm,
      searchAdapter: search,
      youtubeAdapter: youtube,
      targetDurationSec: 75,
      maxCandidates: 2,
      autoEnqueue: true,
      runId: 'discovered_mock_001',
    });

    expect(discovered.youtubeDataOrigin).toBe('mock');
    expect(discovered.youtubeVideosAnalyzed.length).toBe(2);
    expect(discovered.priorLearnings.avoidStockQueries).toContain('loading spinner screen');
    expect(discovered.candidates.length).toBeGreaterThanOrEqual(1);
    expect(discovered.enqueuedJob?.runId).toBe('discovered_mock_001');

    const ctx = await buildPriorVideoLearningsContext(5);
    const script = await generateScript(
      llm,
      {
        topic: discovered.candidates[0]!.topic,
        audience: 'engineers',
        language: 'en',
        targetDurationSec: 75,
        narrationStyle: 'concise explainer',
      },
      undefined,
      undefined,
      { priorLearnings: ctx }
    );
    const storyboard = await generateStoryboard(llm, script, { priorLearnings: ctx });
    expect(storyboard.scenes.length).toBeGreaterThan(0);
  });
});
