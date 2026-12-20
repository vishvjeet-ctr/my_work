import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { SearchAdapter } from '../src/adapters/interfaces.js';
import { MockSearchAdapter } from '../src/adapters/mock/mockProviders.js';
import { parseGdeltSeenDate } from '../src/adapters/trends/gdelt.js';
import { YouTubeResearchAdapter } from '../src/adapters/youtube/youtubeResearch.js';
import { connectMongo, disconnectMongo } from '../src/db/connection.js';
import {
  CategoryConfigModel,
  JobModel,
  OutboxEventModel,
  TopicModel,
  TrendClusterModel,
  WorkflowEventModel,
  WorkflowStageRunModel,
} from '../src/db/models/index.js';
import { DEFAULT_CATEGORIES, ensureDefaultCategories } from '../src/research/categories.js';
import { analyzeChannelOutliers } from '../src/research/competitorAnalyzer.js';
import {
  approveTopic,
  computeMeasuredGrowthVelocity,
  enqueueTopicById,
  listTopicsByView,
  rejectTopic,
  runMultiCategoryTrendRadar,
} from '../src/research/trendRadar.js';
import { UsageTracker } from '../src/utils/usageTracker.js';

const TEST_MONGO_URI = 'mongodb://127.0.0.1:27017/yt_factory_test?replicaSet=rs0';

describe('Stage 2 — Multi-Category Trend Radar & Approval Gates', () => {
  beforeAll(async () => {
    await connectMongo(TEST_MONGO_URI);
  });

  afterAll(async () => {
    await disconnectMongo();
  });

  beforeEach(async () => {
    await Promise.all([
      CategoryConfigModel.deleteMany({}),
      TrendClusterModel.deleteMany({}),
      TopicModel.deleteMany({}),
      JobModel.deleteMany({}),
      WorkflowStageRunModel.deleteMany({}),
      OutboxEventModel.deleteMany({}),
      WorkflowEventModel.deleteMany({}),
    ]);
  });

  it('seeds all 10 categories with sensitive approval policies on Politics and World News', async () => {
    const cats = await ensureDefaultCategories();
    expect(cats.length).toBe(DEFAULT_CATEGORIES.length);
    expect(cats.length).toBe(10);

    const politics = cats.find((c) => c.key === 'politics');
    const worldNews = cats.find((c) => c.key === 'world_news');
    const tech = cats.find((c) => c.key === 'technology_ai');

    expect(politics?.sensitivePolicy).toBe(true);
    expect(politics?.approvalRequired).toBe(true);
    expect(worldNews?.sensitivePolicy).toBe(true);
    expect(worldNews?.approvalRequired).toBe(true);
    expect(tech?.approvalRequired).toBe(false);
  });

  it('parses GDELT timestamps and only computes growth velocity from >=2 separated observations', () => {
    expect(parseGdeltSeenDate('20261214T103000Z')).toBe('2026-12-14T10:30:00.000Z');
    expect(parseGdeltSeenDate('bad-date')).toBeUndefined();

    const t0 = new Date('2026-12-14T10:00:00Z');
    const tTooClose = new Date('2026-12-14T10:02:00Z');
    const tLater = new Date('2026-12-14T10:30:00Z');

    const single = computeMeasuredGrowthVelocity([{ observedAt: t0, sourceCount: 1, engagementTotal: 10 }]);
    expect(single.velocity).toBeNull();

    const tooClose = computeMeasuredGrowthVelocity([
      { observedAt: t0, sourceCount: 1, engagementTotal: 10 },
      { observedAt: tTooClose, sourceCount: 3, engagementTotal: 100 },
    ]);
    expect(tooClose.velocity).toBeNull();

    const measured = computeMeasuredGrowthVelocity([
      { observedAt: t0, sourceCount: 1, engagementTotal: 10 },
      { observedAt: tLater, sourceCount: 3, engagementTotal: 120 },
    ]);
    expect(measured.velocity).not.toBeNull();
    expect(measured.velocity!).toBeGreaterThan(0);
  });

  it('handles provider failures gracefully, clusters multi-source topics, and enforces Politics approval gate', async () => {
    const failingSearch: SearchAdapter = {
      providerName: 'tavily',
      async search() {
        throw new Error('Simulated Tavily outage');
      },
    };
    const ytMock = new YouTubeResearchAdapter({
      mode: 'mock',
      searchAdapter: new MockSearchAdapter(new UsageTracker(2.0)),
    });

    const report = await runMultiCategoryTrendRadar({
      mode: 'mock',
      forceRefresh: true,
      maxTopicsPerCategory: 2,
      searchAdapter: failingSearch,
      youtubeAdapter: ytMock,
    });

    expect(report.categoriesProcessed).toBe(10);

    const politicsSummary = report.categories.find((c) => c.categoryKey === 'politics');
    expect(politicsSummary).toBeDefined();
    expect(politicsSummary!.providerStatuses.find((p) => p.provider === 'tavily')?.status).toBe('failed');
    expect(politicsSummary!.providerStatuses.find((p) => p.provider === 'gdelt')?.status).toBe('ok');
    expect(politicsSummary!.topicsSaved.length).toBeGreaterThanOrEqual(1);

    const savedPolitics = politicsSummary!.topicsSaved[0]!;
    expect(savedPolitics.approvalState).toBe('awaiting_approval');
    expect(savedPolitics.status).toBe('awaiting_approval');
    expect(savedPolitics.growthVelocity).toBeNull();

    // Unapproved sensitive topic MUST be blocked from enqueueing
    await expect(
      enqueueTopicById(savedPolitics.topicId, { mode: 'mock', runId: 'blocked_pol_001' })
    ).rejects.toThrow(/awaiting human approval/i);

    const awaitingList = await listTopicsByView('awaiting_approval', 'politics');
    expect(awaitingList.some((t) => t._id.toString() === savedPolitics.topicId)).toBe(true);

    // Approving unlocks enqueueing cleanly
    const approved = await approveTopic(savedPolitics.topicId, 'test-reviewer');
    expect(approved.approvalState).toBe('approved');
    const enq = await enqueueTopicById(savedPolitics.topicId, { mode: 'mock', runId: 'approved_pol_001' });
    expect(enq.job.runId).toBe('approved_pol_001');

    // Rejecting blocks enqueueing & records rejection reason
    const techSummary = report.categories.find((c) => c.categoryKey === 'technology_ai')!;
    const techTopicId = techSummary.topicsSaved[0]!.topicId;
    const rejected = await rejectTopic(techTopicId, 'Off-brand angle');
    expect(rejected.status).toBe('rejected');
    await expect(
      enqueueTopicById(techTopicId, { mode: 'mock', runId: 'rejected_tech_001' })
    ).rejects.toThrow(/rejected/i);
  });

  it('analyzes permitted competitor JSON datasets with >=4 video median requirement', () => {
    const out = analyzeChannelOutliers([
      { channel: 'Systems Channel', title: 'A', views: 10000 },
      { channel: 'Systems Channel', title: 'B', views: 12000 },
      { channel: 'Systems Channel', title: 'C', views: 11000 },
      { channel: 'Systems Channel', title: 'Breakout Video', views: 55000 },
      { channel: 'Thin Channel', title: 'Only 2', views: 90000 },
      { channel: 'Thin Channel', title: 'Videos', views: 10000 },
    ]);

    expect(out.skippedThinChannels).toEqual([{ channel: 'Thin Channel', videoCount: 2 }]);
    expect(out.outliers.length).toBe(1);
    expect(out.outliers[0]!.title).toBe('Breakout Video');
    expect(out.outliers[0]!.performanceMultiple).toBeGreaterThanOrEqual(4.5);
  });
});
