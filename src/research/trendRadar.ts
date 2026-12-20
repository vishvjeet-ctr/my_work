import { createHash } from 'node:crypto';
import { Types } from 'mongoose';
import { z } from 'zod';
import { LLMAdapter, SearchAdapter } from '../adapters/interfaces.js';
import { GdeltTrendAdapter } from '../adapters/trends/gdelt.js';
import { HackerNewsTrendAdapter } from '../adapters/trends/hackerNews.js';
import { estimateDomainReliability, TrendSignalItem } from '../adapters/trends/interfaces.js';
import { YouTubeResearchAdapter } from '../adapters/youtube/youtubeResearch.js';
import {
  CategoryConfigModel,
  DiscoverySourceName,
  ICategoryConfig,
  ICategoryScoringWeights,
  IClusterSourceRecord,
  IExplainableTrendScore,
  ITopic,
  ITrendCluster,
  TopicModel,
  TrendClusterModel,
} from '../db/models/index.js';
import { enqueueWorkflowJob } from '../workflow/orchestrator.js';
import { ensureDefaultCategories } from './categories.js';
import { buildPriorVideoLearningsContext } from './videoMemory.js';

export type TopicViewFilter =
  | 'trending'
  | 'breaking'
  | 'rising'
  | 'top'
  | 'recent'
  | 'recommended'
  | 'awaiting_approval'
  | 'rejected';

export interface ProviderDiscoveryStatus {
  provider: DiscoverySourceName;
  status: 'ok' | 'failed' | 'skipped';
  itemCount: number;
  error?: string;
}

export interface CategoryRadarSummary {
  categoryKey: string;
  categoryName: string;
  skippedDueToRefreshInterval: boolean;
  providerStatuses: ProviderDiscoveryStatus[];
  signalsFetched: number;
  clustersUpdated: number;
  topicsSaved: Array<{
    topicId: string;
    title: string;
    trendType: string;
    status: string;
    approvalState: string;
    overallScore: number;
    crossSourceCount: number;
    growthVelocity: number | null;
  }>;
}

export interface MultiCategoryRadarReport {
  mode: 'mock' | 'live';
  executedAt: string;
  categoriesProcessed: number;
  categories: CategoryRadarSummary[];
}

const AngleRefinementSchema = z.object({
  items: z.array(
    z.object({
      clusterKey: z.string(),
      suggestedTitle: z.string().min(6).transform((s) => s.trim().slice(0, 140)),
      suggestedShortsAngle: z.string().min(10).transform((s) => s.trim().slice(0, 280)),
      trendType: z.enum(['breaking', 'rising', 'viral', 'evergreen']),
    })
  ),
});

const STOP_WORDS = new Set([
  'the', 'and', 'for', 'with', 'from', 'into', 'why', 'what', 'how', 'your', 'that', 'this', 'are', 'you',
  'new', 'over', 'after', 'amid', 'about', 'says', 'will', 'has', 'have', 'been', 'could', 'mock',
]);

/**
 * Extracts normalized keyword tokens for clustering and deduplication.
 */
export function tokenizeTitle(text: string): string[] {
  const raw = text
    .toLowerCase()
    .replace(/\[[^\]]+\]/g, ' ')
    .replace(/[^a-z0-9\s]/g, ' ')
    .split(/\s+/)
    .filter((w) => w.length >= 2 && !STOP_WORDS.has(w))
    .map((w) => w.replace(/(ing|ies|es|s)$/, (m) => (m === 'ies' ? 'y' : '')))
    .filter((w) => w.length >= 2);
  return Array.from(new Set(raw));
}

export function tokenOverlapRatio(a: string[], b: string[]): { jaccard: number; containment: number } {
  if (a.length === 0 || b.length === 0) return { jaccard: 0, containment: 0 };
  const setA = new Set(a);
  const setB = new Set(b);
  let intersection = 0;
  for (const t of setA) {
    if (setB.has(t)) intersection++;
  }
  const union = setA.size + setB.size - intersection;
  return {
    jaccard: union > 0 ? intersection / union : 0,
    containment: intersection / Math.min(setA.size, setB.size),
  };
}

function makeClusterKey(categoryKey: string, tokens: string[], fallbackTitle: string): string {
  const base = tokens.slice(0, 8).sort().join('_') || fallbackTitle.toLowerCase().slice(0, 40);
  const hash = createHash('sha1').update(`${categoryKey}:${base}`).digest('hex').slice(0, 12);
  return `${categoryKey}_${hash}`;
}

export function computeFreshnessScore(publishedDates: Date[], fallbackDate: Date): number {
  const newest = publishedDates.length > 0
    ? new Date(Math.max(...publishedDates.map((d) => d.getTime())))
    : fallbackDate;
  const ageHours = Math.max(0, (Date.now() - newest.getTime()) / (1000 * 60 * 60));
  if (ageHours <= 6) return 96;
  if (ageHours <= 24) return 84;
  if (ageHours <= 48) return 68;
  if (ageHours <= 72) return 54;
  if (ageHours <= 168) return 38;
  return 22;
}

/**
 * Computes growth velocity ONLY from >= 2 comparable timestamped observations >= 5 minutes apart.
 * Never invents velocity from a single observation or raw historical views.
 */
export function computeMeasuredGrowthVelocity(
  history: Array<{ observedAt: Date; sourceCount: number; engagementTotal: number }>
): { velocity: number | null; reason: string } {
  if (history.length < 2) {
    return {
      velocity: null,
      reason: `Single observation only (${history.length}); requires >=2 timestamped observations >=5m apart.`,
    };
  }
  const sorted = [...history].sort(
    (a, b) => new Date(a.observedAt).getTime() - new Date(b.observedAt).getTime()
  );
  const first = sorted[0]!;
  const last = sorted[sorted.length - 1]!;
  const elapsedMinutes =
    (new Date(last.observedAt).getTime() - new Date(first.observedAt).getTime()) / (1000 * 60);
  if (elapsedMinutes < 5) {
    return {
      velocity: null,
      reason: `Observations only ${elapsedMinutes.toFixed(1)}m apart (<5m minimum interval).`,
    };
  }

  const deltaSources = Math.max(0, last.sourceCount - first.sourceCount);
  const deltaEng = Math.max(0, last.engagementTotal - first.engagementTotal);
  const hours = Math.max(0.1, elapsedMinutes / 60);
  const rawRateScore = Math.min(100, Math.round((deltaSources * 25 + Math.log10(deltaEng + 1) * 18) / Math.sqrt(hours)));

  return {
    velocity: rawRateScore,
    reason: `Measured across ${sorted.length} observations over ${elapsedMinutes.toFixed(0)}m (+${deltaSources} sources, +${deltaEng} engagement).`,
  };
}

/**
 * Computes explainable weighted trend score breakdown normalizing across available (non-null) dimensions.
 */
export function scoreTrendCluster(params: {
  cluster: ITrendCluster;
  category: ICategoryConfig;
  competingCount: number;
}): IExplainableTrendScore {
  const { cluster, category, competingCount } = params;
  const pubDates = cluster.sources
    .map((s) => s.publishedAt)
    .filter((d): d is Date => Boolean(d));
  const freshness = computeFreshnessScore(pubDates, cluster.lastDetectedAt);

  const vel = computeMeasuredGrowthVelocity(cluster.observationHistory);
  const crossSourceConfirmation = Math.min(
    100,
    25 + cluster.distinctProviderCount * 20 + Math.min(4, cluster.crossSourceCount - 1) * 8
  );
  const sourceReliability = Math.round(Math.max(10, Math.min(100, cluster.avgSourceReliability)));

  const titleTokens = new Set(cluster.normalizedTokens);
  const kwMatches = category.keywords.filter((kw) =>
    kw.toLowerCase().split(/\s+/).some((w) => titleTokens.has(w) || cluster.canonicalTitle.toLowerCase().includes(kw.toLowerCase()))
  ).length;
  const audienceRelevance = Math.min(100, 45 + kwMatches * 14);

  const engValues = cluster.sources
    .map((s) => (s.engagement?.points ?? 0) + (s.engagement?.comments ?? 0) * 2 + (s.engagement?.likes ?? 0))
    .filter((v) => v > 0);
  const engagementSignals =
    engValues.length > 0
      ? Math.min(100, Math.round(35 + Math.log10(Math.max(...engValues) + 1) * 20))
      : null;

  const competition = Math.max(20, Math.min(100, 92 - competingCount * 12));
  const wordCount = cluster.canonicalTitle.split(/\s+/).length;
  const shortsPotential = Math.min(
    100,
    55 + (wordCount >= 5 && wordCount <= 14 ? 20 : 8) + (cluster.distinctProviderCount >= 2 ? 15 : 5)
  );

  const w: ICategoryScoringWeights = category.scoringWeights;
  const pairs: Array<[number | null, number]> = [
    [freshness, w.freshness],
    [vel.velocity, w.growthVelocity],
    [crossSourceConfirmation, w.crossSourceConfirmation],
    [sourceReliability, w.sourceReliability],
    [audienceRelevance, w.audienceRelevance],
    [engagementSignals, w.engagementSignals],
    [competition, w.competition],
    [shortsPotential, w.shortsPotential],
  ];

  let weightedSum = 0;
  let activeWeight = 0;
  for (const [val, weight] of pairs) {
    if (val !== null && weight > 0) {
      weightedSum += val * weight;
      activeWeight += weight;
    }
  }
  const overall = activeWeight > 0 ? Math.round(weightedSum / activeWeight) : 50;

  return {
    overall,
    freshness,
    growthVelocity: vel.velocity,
    crossSourceConfirmation,
    sourceReliability,
    audienceRelevance,
    engagementSignals,
    competition,
    shortsPotential,
    velocityReason: vel.reason,
  };
}

function classifyTrendType(freshness: number, crossSource: number, velocity: number | null): 'breaking' | 'rising' | 'viral' | 'evergreen' {
  if (freshness >= 85 && crossSource >= 60) return 'breaking';
  if ((velocity !== null && velocity >= 50) || freshness >= 70) return 'rising';
  if (crossSource >= 80) return 'viral';
  return 'evergreen';
}

function buildSourceRecord(item: TrendSignalItem, now: Date): IClusterSourceRecord {
  return {
    provider: item.provider,
    url: item.url,
    title: item.title,
    domain: item.domain,
    publishedAt: item.publishedAt ? new Date(item.publishedAt) : undefined,
    eventDate: item.eventDate ? new Date(item.eventDate) : undefined,
    snippet: item.snippet,
    reliabilityScore: item.sourceReliability,
    engagement: item.engagement,
    fetchedAt: now,
  };
}

/**
 * Runs multi-category trend discovery, event clustering, deduplication, explainable scoring,
 * and approval-gated Topic persistence.
 */
export async function runMultiCategoryTrendRadar(params: {
  mode: 'mock' | 'live';
  categoryKey?: string;
  forceRefresh?: boolean;
  maxTopicsPerCategory?: number;
  llm?: LLMAdapter | null;
  searchAdapter: SearchAdapter;
  youtubeAdapter: YouTubeResearchAdapter;
  usageTracker?: import('../utils/usageTracker.js').UsageTracker;
}): Promise<MultiCategoryRadarReport> {
  const {
    mode,
    categoryKey,
    forceRefresh = false,
    maxTopicsPerCategory = 3,
    llm,
    searchAdapter,
    youtubeAdapter,
    usageTracker,
  } = params;

  const allCategories = await ensureDefaultCategories();
  const targetCategories = allCategories.filter((c) => {
    if (categoryKey) return c.key === categoryKey;
    return c.enabled;
  });

  if (categoryKey && targetCategories.length === 0) {
    throw new Error(`Unknown category key: "${categoryKey}".`);
  }

  const gdelt = new GdeltTrendAdapter(mode, usageTracker);
  const hn = new HackerNewsTrendAdapter(mode, usageTracker);
  const priorLearnings = await buildPriorVideoLearningsContext(5).catch(() => null);
  const now = new Date();
  const summaries: CategoryRadarSummary[] = [];

  for (const cat of targetCategories) {
    if (
      !forceRefresh &&
      cat.lastDiscoveredAt &&
      now.getTime() - cat.lastDiscoveredAt.getTime() < cat.refreshIntervalMinutes * 60 * 1000
    ) {
      summaries.push({
        categoryKey: cat.key,
        categoryName: cat.name,
        skippedDueToRefreshInterval: true,
        providerStatuses: [],
        signalsFetched: 0,
        clustersUpdated: 0,
        topicsSaved: [],
      });
      continue;
    }

    const providerStatuses: ProviderDiscoveryStatus[] = [];
    const collectedSignals: TrendSignalItem[] = [];

    // Execute configured providers independently; one failing provider never aborts discovery
    for (const sourceName of cat.sources) {
      try {
        if (sourceName === 'gdelt') {
          const items = await gdelt.discover({
            categoryKey: cat.key,
            query: cat.gdeltQuery || cat.keywords.slice(0, 4).join(' OR ') || cat.name,
            keywords: cat.keywords,
            geoScope: cat.geoScope,
            maxResults: 10,
          });
          collectedSignals.push(...items);
          providerStatuses.push({ provider: 'gdelt', status: 'ok', itemCount: items.length });
        } else if (sourceName === 'hacker_news') {
          const items = await hn.discover({
            categoryKey: cat.key,
            query: cat.keywords.slice(0, 4).join(' '),
            keywords: cat.keywords,
            geoScope: cat.geoScope,
            maxResults: 10,
          });
          collectedSignals.push(...items);
          providerStatuses.push({ provider: 'hacker_news', status: 'ok', itemCount: items.length });
        } else if (sourceName === 'youtube') {
          const ytVids = await youtubeAdapter.fetchCategoryPopularVideos({
            videoCategoryId: cat.youtubeCategoryId,
            regionCode: cat.geoScope === 'GLOBAL' ? 'US' : cat.geoScope,
            maxResults: 8,
            stage: `trend_radar_${cat.key}`,
          });
          const kwLower = cat.keywords.map((k) => k.toLowerCase());
          const ytSignals: TrendSignalItem[] = ytVids
            .filter((v) => {
              if (kwLower.length === 0 || mode === 'mock') return true;
              const hay = `${v.title} ${v.snippet ?? ''}`.toLowerCase();
              return kwLower.some((kw) => hay.includes(kw)) || cat.youtubeCategoryId !== '28';
            })
            .slice(0, 6)
            .map((v) => ({
              provider: 'youtube' as const,
              title: v.title,
              url: v.url,
              snippet: v.snippet ?? `Channel: ${v.channelName}`,
              domain: 'youtube.com',
              publishedAt: v.publishedAt,
              sourceReliability: estimateDomainReliability('youtube.com', 'youtube'),
              geoScope: cat.geoScope,
              engagement: {
                views: v.viewCount,
                likes: v.likeCount,
                comments: v.commentCount,
              },
              isMock: v.dataOrigin === 'mock',
            }));
          collectedSignals.push(...ytSignals);
          providerStatuses.push({ provider: 'youtube', status: 'ok', itemCount: ytSignals.length });
        } else if (sourceName === 'tavily') {
          const res = await searchAdapter.search(cat.tavilyQuery || `${cat.name} trending news 2026`, {
            maxResults: 5,
            depth: 'basic',
            stage: `trend_radar_${cat.key}`,
          });
          const tvSignals: TrendSignalItem[] = res.map((r) => {
            let domain = '';
            try {
              domain = new URL(r.url).hostname.replace(/^www\./, '');
            } catch {
              domain = 'web';
            }
            return {
              provider: 'tavily' as const,
              title: r.title,
              url: r.url,
              snippet: r.snippet,
              domain,
              publishedAt: now.toISOString(),
              sourceReliability: estimateDomainReliability(domain, 'tavily'),
              geoScope: cat.geoScope,
              isMock: mode === 'mock',
            };
          });
          collectedSignals.push(...tvSignals);
          providerStatuses.push({ provider: 'tavily', status: 'ok', itemCount: tvSignals.length });
        }
      } catch (err) {
        providerStatuses.push({
          provider: sourceName,
          status: 'failed',
          itemCount: 0,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }

    // Event clustering & observation history updates inside TrendClusterModel
    const cooldownStart = new Date(now.getTime() - cat.cooldownHours * 60 * 60 * 1000);
    const activeClusters = await TrendClusterModel.find({
      categoryKey: cat.key,
      lastDetectedAt: { $gte: cooldownStart },
    });

    const touchedClusters = new Map<string, ITrendCluster>();
    for (const signal of collectedSignals) {
      const tokens = tokenizeTitle(signal.title);
      if (tokens.length === 0) continue;

      let matched = activeClusters.find((cl) => {
        const sim = tokenOverlapRatio(tokens, cl.normalizedTokens);
        return sim.jaccard >= 0.42 || sim.containment >= 0.65;
      });

      const srcRecord = buildSourceRecord(signal, now);
      if (matched) {
        if (!matched.sources.some((s) => s.url === srcRecord.url)) {
          matched.sources.push(srcRecord);
        }
        const providers = new Set(matched.sources.map((s) => s.provider));
        matched.crossSourceCount = matched.sources.length;
        matched.distinctProviderCount = providers.size;
        matched.avgSourceReliability = Math.round(
          matched.sources.reduce((acc, s) => acc + s.reliabilityScore, 0) / matched.sources.length
        );
        matched.lastDetectedAt = now;
        const engTotal = matched.sources.reduce(
          (acc, s) => acc + (s.engagement?.points ?? 0) + (s.engagement?.comments ?? 0) + (s.engagement?.likes ?? 0),
          0
        );
        const pubDates = matched.sources.map((s) => s.publishedAt).filter((d): d is Date => Boolean(d));
        matched.observationHistory.push({
          observedAt: now,
          sourceCount: matched.crossSourceCount,
          engagementTotal: engTotal,
          freshnessScore: computeFreshnessScore(pubDates, now),
        });
        await matched.save();
        touchedClusters.set(matched.clusterKey, matched);
      } else {
        const clusterKey = makeClusterKey(cat.key, tokens, signal.title);
        const engTotal = (srcRecord.engagement?.points ?? 0) + (srcRecord.engagement?.comments ?? 0) + (srcRecord.engagement?.likes ?? 0);
        const pubDates = srcRecord.publishedAt ? [srcRecord.publishedAt] : [];
        const created = await TrendClusterModel.findOneAndUpdate(
          { clusterKey },
          {
            $setOnInsert: {
              clusterKey,
              categoryKey: cat.key,
              canonicalTitle: signal.title,
              normalizedTokens: tokens,
              description: signal.snippet,
              geoScope: signal.geoScope ?? cat.geoScope,
              sources: [srcRecord],
              observationHistory: [
                {
                  observedAt: now,
                  sourceCount: 1,
                  engagementTotal: engTotal,
                  freshnessScore: computeFreshnessScore(pubDates, now),
                },
              ],
              crossSourceCount: 1,
              distinctProviderCount: 1,
              avgSourceReliability: srcRecord.reliabilityScore,
              firstDetectedAt: now,
              lastDetectedAt: now,
              status: 'active',
            },
          },
          { upsert: true, returnDocument: 'after' }
        );
        if (!created) {
          throw new Error(`Failed to upsert TrendCluster ${clusterKey}`);
        }
        matched = created;
        activeClusters.push(created);
        touchedClusters.set(created.clusterKey, created);
      }
    }

    // Score clusters & select top non-cooled candidates
    const scoredClusters = Array.from(touchedClusters.values())
      .filter((cl) => !cl.cooldownUntil || cl.cooldownUntil <= now)
      .map((cl) => {
        const ytCompeting = collectedSignals.filter(
          (s) => s.provider === 'youtube' && tokenOverlapRatio(cl.normalizedTokens, tokenizeTitle(s.title)).jaccard >= 0.35
        ).length;
        const breakdown = scoreTrendCluster({ cluster: cl, category: cat, competingCount: ytCompeting });
        const trendType = classifyTrendType(breakdown.freshness, breakdown.crossSourceConfirmation, breakdown.growthVelocity);
        return { cluster: cl, breakdown, trendType };
      })
      .sort((a, b) => b.breakdown.overall - a.breakdown.overall)
      .slice(0, maxTopicsPerCategory);

    // Optional Shorts angle refinement via LLM (strictly bounded; never invents metrics)
    const refinements = new Map<string, { suggestedTitle: string; suggestedShortsAngle: string; trendType: 'breaking' | 'rising' | 'viral' | 'evergreen' }>();
    if (llm && scoredClusters.length > 0 && mode === 'live') {
      try {
        const refinePrompt = [
          `CATEGORY: ${cat.name} (sensitive=${cat.sensitivePolicy})`,
          `CLUSTERS:\n${JSON.stringify(
            scoredClusters.map((s) => ({
              clusterKey: s.cluster.clusterKey,
              title: s.cluster.canonicalTitle,
              snippets: s.cluster.sources.slice(0, 3).map((src) => src.snippet).filter(Boolean),
              score: s.breakdown.overall,
            }))
          )}`,
          `For each clusterKey, propose a concise Shorts-friendly topic title (accurate, neutral for politics/world news, zero fabricated numbers), a 1-sentence suggestedShortsAngle, and trendType.`,
          `Return JSON: { "items": [{ "clusterKey", "suggestedTitle", "suggestedShortsAngle", "trendType" }] }`,
        ].join('\n\n');
        const out = await llm.generateStructured(refinePrompt, AngleRefinementSchema, {
          stage: `trend_radar_refine_${cat.key}`,
          temperature: 0.3,
        });
        for (const item of out.items) {
          refinements.set(item.clusterKey, item);
        }
      } catch {
        // Non-fatal: deterministic canonical title remains valid
      }
    }

    const topicsSaved: CategoryRadarSummary['topicsSaved'] = [];
    for (const item of scoredClusters) {
      const ref = refinements.get(item.cluster.clusterKey);
      const title = ref?.suggestedTitle ?? item.cluster.canonicalTitle.slice(0, 140);
      const trendType = ref?.trendType ?? item.trendType;
      const approvalReq = cat.approvalRequired || cat.sensitivePolicy;
      const approvalState = approvalReq ? 'awaiting_approval' : 'not_required';
      const topicStatus = approvalReq ? 'awaiting_approval' : 'queued';

      const sourceUrls = Array.from(new Set(item.cluster.sources.map((s) => s.url)));
      const sourcePubDates = item.cluster.sources
        .map((s) => s.publishedAt?.toISOString())
        .filter((d): d is string => Boolean(d));
      const engagementTotals: Record<string, number> = {};
      for (const s of item.cluster.sources) {
        if (s.engagement?.points) engagementTotals.hnPoints = (engagementTotals.hnPoints ?? 0) + s.engagement.points;
        if (s.engagement?.comments) engagementTotals.comments = (engagementTotals.comments ?? 0) + s.engagement.comments;
        if (s.engagement?.views) engagementTotals.youtubeViews = (engagementTotals.youtubeViews ?? 0) + s.engagement.views;
      }

      const existingTopic = await TopicModel.findOne({ clusterId: item.cluster._id });
      const savedTopic: ITopic = existingTopic
        ? (await TopicModel.findByIdAndUpdate(
            existingTopic._id,
            {
              $set: {
                lastDetectedAt: now,
                explainableScore: item.breakdown,
                sourceUrls,
                sourcePublicationDates: sourcePubDates,
                crossSourceCount: item.cluster.crossSourceCount,
                sourceReliability: item.cluster.avgSourceReliability,
                freshnessScore: item.breakdown.freshness,
                competitionScore: item.breakdown.competition,
                growthVelocity: item.breakdown.growthVelocity,
                engagementSignals: engagementTotals,
                trendingSources: item.cluster.sources.slice(0, 6).map((s) => ({
                  title: s.title,
                  url: s.url,
                  snippet: s.snippet,
                  provider: s.provider,
                  publishedAt: s.publishedAt?.toISOString(),
                })),
              },
            },
            { returnDocument: 'after' }
          ))!
        : await TopicModel.create({
            title,
            description: item.cluster.description || item.cluster.sources[0]?.snippet || title,
            goal: ref?.suggestedShortsAngle ?? `30s verified ${cat.name} Short covering ${title}`,
            audience: `${cat.name} YouTube Shorts viewers`,
            language: cat.language,
            targetDurationSec: 30,
            narrationStyle: cat.sensitivePolicy ? 'neutral news presenter' : `${cat.name} storyteller`,
            source: 'research_phase5',
            status: topicStatus,
            categoryKey: cat.key,
            trendType,
            clusterId: item.cluster._id,
            researchNiche: cat.name,
            explainableScore: item.breakdown,
            suggestedShortsAngle: ref?.suggestedShortsAngle ?? `Cover ${title} with verified facts and visual context`,
            sourceUrls,
            sourcePublicationDates: sourcePubDates,
            eventDate: item.cluster.sources.find((s) => s.eventDate)?.eventDate?.toISOString().slice(0, 10),
            firstDetectedAt: item.cluster.firstDetectedAt,
            lastDetectedAt: now,
            sourceReliability: item.cluster.avgSourceReliability,
            crossSourceCount: item.cluster.crossSourceCount,
            engagementSignals: engagementTotals,
            growthVelocity: item.breakdown.growthVelocity,
            freshnessScore: item.breakdown.freshness,
            competitionScore: item.breakdown.competition,
            geoRelevance: item.cluster.geoScope,
            factCheckStatus: 'pending',
            approvalRequired: approvalReq,
            approvalState,
            trendingSources: item.cluster.sources.slice(0, 6).map((s) => ({
              title: s.title,
              url: s.url,
              snippet: s.snippet,
              provider: s.provider,
              publishedAt: s.publishedAt?.toISOString(),
            })),
            learnedFromRunIds: priorLearnings?.learnedFromRunIds ?? [],
          });

      topicsSaved.push({
        topicId: savedTopic._id.toString(),
        title: savedTopic.title,
        trendType,
        status: savedTopic.status,
        approvalState: savedTopic.approvalState ?? 'not_required',
        overallScore: item.breakdown.overall,
        crossSourceCount: item.cluster.crossSourceCount,
        growthVelocity: item.breakdown.growthVelocity,
      });
    }

    await CategoryConfigModel.updateOne({ _id: cat._id }, { $set: { lastDiscoveredAt: now } });

    summaries.push({
      categoryKey: cat.key,
      categoryName: cat.name,
      skippedDueToRefreshInterval: false,
      providerStatuses,
      signalsFetched: collectedSignals.length,
      clustersUpdated: touchedClusters.size,
      topicsSaved,
    });
  }

  return {
    mode,
    executedAt: now.toISOString(),
    categoriesProcessed: summaries.length,
    categories: summaries,
  };
}

/**
 * Queries persisted topics across standard editorial views.
 */
export async function listTopicsByView(
  view: TopicViewFilter = 'trending',
  categoryKey?: string,
  limit = 25
): Promise<ITopic[]> {
  const filter: Record<string, unknown> = {};
  if (categoryKey) filter.categoryKey = categoryKey;

  if (view === 'awaiting_approval') {
    filter.$or = [{ approvalState: 'awaiting_approval' }, { status: 'awaiting_approval' }];
  } else if (view === 'rejected') {
    filter.$or = [{ approvalState: 'rejected' }, { status: 'rejected' }];
  } else if (view === 'breaking') {
    filter.trendType = 'breaking';
    filter.status = { $ne: 'rejected' };
  } else if (view === 'recommended') {
    filter.status = 'queued';
    filter.approvalState = { $in: ['not_required', 'approved'] };
  }

  let sort: Record<string, 1 | -1> = { 'explainableScore.overall': -1, createdAt: -1 };
  if (view === 'recent') sort = { lastDetectedAt: -1, createdAt: -1 };
  if (view === 'rising') sort = { growthVelocity: -1, freshnessScore: -1, createdAt: -1 };

  return TopicModel.find(filter).sort(sort).limit(limit).lean() as unknown as Promise<ITopic[]>;
}

/**
 * Approves an awaiting topic so it can be safely enqueued into production.
 */
export async function approveTopic(topicId: string, actor = 'operator'): Promise<ITopic> {
  const updated = await TopicModel.findByIdAndUpdate(
    topicId,
    {
      $set: {
        approvalState: 'approved',
        status: 'queued',
        approvedBy: actor,
        approvedAt: new Date(),
      },
    },
    { returnDocument: 'after' }
  );
  if (!updated) throw new Error(`Topic not found: ${topicId}`);
  return updated;
}

/**
 * Rejects a topic candidate and applies cooldown to its underlying event cluster.
 */
export async function rejectTopic(topicId: string, reason = 'Operator rejected'): Promise<ITopic> {
  const updated = await TopicModel.findByIdAndUpdate(
    topicId,
    {
      $set: {
        approvalState: 'rejected',
        status: 'rejected',
        rejectionReason: reason,
      },
    },
    { returnDocument: 'after' }
  );
  if (!updated) throw new Error(`Topic not found: ${topicId}`);

  if (updated.clusterId) {
    await TrendClusterModel.updateOne(
      { _id: updated.clusterId },
      {
        $set: {
          status: 'rejected',
          cooldownUntil: new Date(Date.now() + 72 * 60 * 60 * 1000),
        },
      }
    );
  }
  return updated;
}

/**
 * Enqueues an already-approved (or non-restricted) topic into the Phase 2 workflow engine.
 */
export async function enqueueTopicById(
  topicId: string,
  options: { mode: 'mock' | 'live'; runId?: string; durationSec?: number; maxBudgetUsd?: number }
) {
  const topic = await TopicModel.findById(topicId).lean();
  if (!topic) throw new Error(`Topic not found: ${topicId}`);
  if (topic.approvalState === 'awaiting_approval' || topic.status === 'awaiting_approval') {
    throw new Error(`Topic "${topic.title}" is awaiting human approval (${topic.categoryKey ?? 'sensitive'}). Approve it first.`);
  }
  if (topic.approvalState === 'rejected' || topic.status === 'rejected') {
    throw new Error(`Topic "${topic.title}" was rejected and cannot be enqueued.`);
  }

  return enqueueWorkflowJob(
    {
      topic: topic.title,
      goal: topic.goal ?? topic.suggestedShortsAngle,
      audience: topic.audience,
      language: topic.language,
      targetDurationSec: options.durationSec ?? topic.targetDurationSec ?? 30,
      narrationStyle: topic.narrationStyle,
      categoryKey: topic.categoryKey,
      aspectRatio: '9:16',
    },
    {
      mode: options.mode,
      runId: options.runId,
      maxBudgetUsd: options.maxBudgetUsd ?? 2.0,
      actor: 'trend_radar',
      existingTopicId: new Types.ObjectId(topic._id.toString()),
      researchBrief: {
        categoryKey: topic.categoryKey,
        trendType: topic.trendType,
        suggestedShortsAngle: topic.suggestedShortsAngle,
        sourceUrls: topic.sourceUrls,
        trendingSources: topic.trendingSources,
        explainableScore: topic.explainableScore,
      },
    }
  );
}
