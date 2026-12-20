import { Types } from 'mongoose';
import { z } from 'zod';
import { LLMAdapter, SearchAdapter, WebSearchResult } from '../adapters/interfaces.js';
import { YouTubeResearchAdapter, YouTubeVideoInsight } from '../adapters/youtube/youtubeResearch.js';
import { IRelatedYouTubeVideo, ITopic, TopicModel } from '../db/models/index.js';
import { enqueueWorkflowJob } from '../workflow/orchestrator.js';
import { buildPriorVideoLearningsContext, PriorVideoLearningsContext } from './videoMemory.js';

const CandidateTopicSchema = z.object({
  topic: z.string().min(6).transform((s) => s.trim().slice(0, 140)),
  goal: z.string().min(10).transform((s) => s.trim().slice(0, 260)),
  audience: z.string().min(3).transform((s) => s.trim().slice(0, 140)).default('software engineers and AI builders'),
  narrationStyle: z.string().min(3).transform((s) => s.trim().slice(0, 140)).default('crisp, high-retention systems explainer'),
  hookIdea: z.string().min(10).transform((s) => s.trim().slice(0, 300)),
  contentGap: z.string().min(10).transform((s) => s.trim().slice(0, 360)),
  audienceDemand: z.coerce.number().min(0).max(100),
  competitionGap: z.coerce.number().min(0).max(100),
  originality: z.coerce.number().min(0).max(100),
  retentionPotential: z.coerce.number().min(0).max(100),
  researchFeasibility: z.coerce.number().min(0).max(100),
  basedOnYoutubeVideoIds: z.array(z.string()).default([]),
});

const TrendResearchResponseSchema = z.object({
  candidates: z.array(CandidateTopicSchema).min(1).max(6),
});

export interface ScoredTopicCandidate {
  topicId: string;
  topic: string;
  goal: string;
  audience: string;
  narrationStyle: string;
  hookIdea: string;
  contentGap: string;
  scores: {
    overall: number;
    audienceDemand: number;
    competitionGap: number;
    originality: number;
    retentionPotential: number;
    researchFeasibility: number;
  };
  relatedYoutubeVideos: IRelatedYouTubeVideo[];
  trendingSources: Array<{ title: string; url: string; snippet?: string }>;
  learnedFromRunIds: string[];
}

export interface TrendDiscoveryResult {
  niche: string;
  mode: 'mock' | 'live';
  youtubeDataOrigin: YouTubeVideoInsight['dataOrigin'] | 'none';
  youtubeVideosAnalyzed: YouTubeVideoInsight[];
  webTrendsAnalyzed: WebSearchResult[];
  priorLearnings: PriorVideoLearningsContext;
  candidates: ScoredTopicCandidate[];
  skippedDuplicates: string[];
  enqueuedJob?: {
    runId: string;
    jobId: string;
    topicId: string;
    topicTitle: string;
  };
}

function normalizeTokens(text: string): Set<string> {
  const stop = new Set(['how', 'the', 'and', 'for', 'with', 'from', 'into', 'why', 'what', 'your', 'that', 'this', 'are', 'you']);
  return new Set(
    text
      .toLowerCase()
      .replace(/[^a-z0-9\s]/g, ' ')
      .split(/\s+/)
      .filter((w) => w.length >= 2 && !stop.has(w))
      .map((w) => w.replace(/(ing|ies|es|s)$/, (m) => (m === 'ies' ? 'y' : '')))
      .filter((w) => w.length >= 2)
  );
}

/**
 * Checks whether a candidate topic heavily overlaps an already-covered topic.
 */
export function isDuplicateTopic(candidate: string, existingTopics: string[]): boolean {
  const candNorm = candidate.trim().toLowerCase();
  const candTokens = normalizeTokens(candidate);
  if (candTokens.size === 0) return false;

  for (const existing of existingTopics) {
    if (existing.trim().toLowerCase() === candNorm) return true;
    const exTokens = normalizeTokens(existing);
    if (exTokens.size === 0) continue;
    let intersection = 0;
    for (const tok of candTokens) {
      if (exTokens.has(tok)) intersection++;
    }
    const union = candTokens.size + exTokens.size - intersection;
    const jaccard = union > 0 ? intersection / union : 0;
    const containment = intersection / Math.min(candTokens.size, exTokens.size);
    if (jaccard >= 0.55 || containment >= 0.75) {
      return true;
    }
  }
  return false;
}

export function computeWeightedTopicScore(c: {
  audienceDemand: number;
  competitionGap: number;
  originality: number;
  retentionPotential: number;
  researchFeasibility: number;
}): number {
  return Math.round(
    c.audienceDemand * 0.25 +
      c.competitionGap * 0.20 +
      c.originality * 0.25 +
      c.retentionPotential * 0.20 +
      c.researchFeasibility * 0.10
  );
}

/**
 * Discovers trending niche topics, analyzes related YouTube competitor videos, incorporates
 * learnings from past internal runs, deduplicates against MongoDB history, persists top topics,
 * and optionally enqueues the #1 candidate.
 */
export async function discoverTrendingTopics(params: {
  niche: string;
  mode: 'mock' | 'live';
  llm: LLMAdapter;
  searchAdapter: SearchAdapter;
  youtubeAdapter: YouTubeResearchAdapter;
  targetDurationSec?: number;
  audience?: string;
  narrationStyle?: string;
  maxCandidates?: number;
  autoEnqueue?: boolean;
  runId?: string;
  maxBudgetUsd?: number;
}): Promise<TrendDiscoveryResult> {
  const {
    niche,
    mode,
    llm,
    searchAdapter,
    youtubeAdapter,
    targetDurationSec = 75,
    audience = 'software engineers and AI builders',
    narrationStyle = 'crisp, high-retention systems explainer',
    maxCandidates = 3,
    autoEnqueue = false,
    runId,
    maxBudgetUsd = 2.0,
  } = params;

  const priorLearnings = await buildPriorVideoLearningsContext(5);

  // Bounded research: at most 2 web searches + 1 YouTube competitor search
  const [webPrimary, webTrends, ytVideos] = await Promise.all([
    searchAdapter.search(`${niche} trends architecture engineering 2026`, {
      maxResults: 5,
      depth: 'basic',
      stage: 'trend_research_web',
    }),
    searchAdapter.search(`${niche} common production failures developer lessons`, {
      maxResults: 4,
      depth: 'basic',
      stage: 'trend_research_angles',
    }),
    youtubeAdapter.searchRelatedVideos(niche, {
      maxResults: 6,
      stage: 'trend_research_youtube',
    }),
  ]);

  const webMap = new Map<string, WebSearchResult>();
  for (const item of [...webPrimary, ...webTrends]) {
    if (!webMap.has(item.url)) webMap.set(item.url, item);
  }
  const webTrendsAnalyzed = Array.from(webMap.values()).slice(0, 8);

  const prompt = [
    `NICHE: ${niche}`,
    `TARGET_AUDIENCE: ${audience}`,
    `TARGET_DURATION_SEC: ${targetDurationSec}`,
    `WEB_TRENDS_OBSERVED:\n${JSON.stringify(
      webTrendsAnalyzed.map((w) => ({ title: w.title, url: w.url, snippet: w.snippet.slice(0, 220) })),
      null,
      2
    )}`,
    `RELATED_YOUTUBE_VIDEOS_OBSERVED:\n${JSON.stringify(
      ytVideos.map((v) => ({
        videoId: v.videoId,
        title: v.title,
        channelName: v.channelName,
        viewCount: v.viewCount ?? null,
        likeCount: v.likeCount ?? null,
        durationSec: v.durationSec ?? null,
        snippet: v.snippet?.slice(0, 180) ?? '',
        dataOrigin: v.dataOrigin,
      })),
      null,
      2
    )}`,
    `PREVIOUSLY_COVERED_TOPICS_DO_NOT_REPEAT:\n${JSON.stringify(priorLearnings.coveredTopics)}`,
    `LEARNINGS_FROM_OUR_PAST_VIDEOS:\n${JSON.stringify({
      recentSummaries: priorLearnings.recentSummaries,
      recommendedImprovements: priorLearnings.recommendedImprovements,
    })}`,
    `Task:`,
    `- Propose ${maxCandidates} original YouTube video topic ideas inside this niche that improve on BOTH the related YouTube videos above (fill content gaps) AND our previous internal runs.`,
    `- Do NOT repeat or closely paraphrase any topic in PREVIOUSLY_COVERED_TOPICS_DO_NOT_REPEAT.`,
    `- Score each candidate honestly from 0-100 for audienceDemand, competitionGap, originality, retentionPotential, researchFeasibility.`,
    `- Reference the observed videoId values in basedOnYoutubeVideoIds.`,
    `Return JSON: { "candidates": [{ "topic", "goal", "audience", "narrationStyle", "hookIdea", "contentGap", "audienceDemand", "competitionGap", "originality", "retentionPotential", "researchFeasibility", "basedOnYoutubeVideoIds" }] }.`,
  ].join('\n\n');

  const rawPlan = await llm.generateStructured(prompt, TrendResearchResponseSchema, {
    systemInstruction:
      'You are a YouTube technical content strategist. Only cite observed YouTube videoIds and web insights. Output strict JSON.',
    temperature: 0.4,
    stage: 'trend_researcher',
  });

  const ytById = new Map(ytVideos.map((v) => [v.videoId, v]));
  const trendingSources = webTrendsAnalyzed.slice(0, 4).map((w) => ({
    title: w.title,
    url: w.url,
    snippet: w.snippet.slice(0, 200),
  }));

  const skippedDuplicates: string[] = [];
  const accepted: Array<Omit<ScoredTopicCandidate, 'topicId'>> = [];

  for (const c of rawPlan.candidates) {
    if (isDuplicateTopic(c.topic, [...priorLearnings.coveredTopics, ...accepted.map((a) => a.topic)])) {
      skippedDuplicates.push(c.topic);
      continue;
    }

    const overall = computeWeightedTopicScore(c);
    const linkedVideos = c.basedOnYoutubeVideoIds
      .map((id) => ytById.get(id))
      .filter((v): v is YouTubeVideoInsight => Boolean(v));
    const finalVideos = (linkedVideos.length > 0 ? linkedVideos : ytVideos.slice(0, 3)).map(
      (v): IRelatedYouTubeVideo => ({
        videoId: v.videoId,
        title: v.title,
        channelName: v.channelName,
        url: v.url,
        publishedAt: v.publishedAt,
        viewCount: v.viewCount,
        likeCount: v.likeCount,
        snippet: v.snippet,
        contentGap: c.contentGap,
        dataOrigin: v.dataOrigin,
      })
    );

    accepted.push({
      topic: c.topic,
      goal: c.goal,
      audience: c.audience || audience,
      narrationStyle: c.narrationStyle || narrationStyle,
      hookIdea: c.hookIdea,
      contentGap: c.contentGap,
      scores: {
        overall,
        audienceDemand: Math.round(c.audienceDemand),
        competitionGap: Math.round(c.competitionGap),
        originality: Math.round(c.originality),
        retentionPotential: Math.round(c.retentionPotential),
        researchFeasibility: Math.round(c.researchFeasibility),
      },
      relatedYoutubeVideos: finalVideos,
      trendingSources,
      learnedFromRunIds: priorLearnings.learnedFromRunIds,
    });
  }

  accepted.sort((a, b) => b.scores.overall - a.scores.overall);

  const persisted: ScoredTopicCandidate[] = [];
  for (const item of accepted.slice(0, maxCandidates)) {
    const doc: ITopic = await TopicModel.create({
      title: item.topic,
      goal: item.goal,
      audience: item.audience,
      language: 'en',
      targetDurationSec,
      narrationStyle: item.narrationStyle,
      source: 'research_phase5',
      status: 'queued',
      researchNiche: niche,
      researchScore: item.scores,
      contentGapSummary: item.contentGap,
      hookIdea: item.hookIdea,
      relatedYoutubeVideos: item.relatedYoutubeVideos,
      trendingSources: item.trendingSources,
      learnedFromRunIds: item.learnedFromRunIds,
    });

    persisted.push({
      topicId: doc._id.toString(),
      ...item,
    });
  }

  let enqueuedJob: TrendDiscoveryResult['enqueuedJob'];
  if (autoEnqueue && persisted[0]) {
    const top = persisted[0];
    const enq = await enqueueWorkflowJob(
      {
        topic: top.topic,
        goal: top.goal,
        audience: top.audience,
        language: 'en',
        targetDurationSec,
        narrationStyle: top.narrationStyle,
      },
      {
        mode,
        runId,
        maxBudgetUsd,
        actor: 'trend_researcher',
        existingTopicId: new Types.ObjectId(top.topicId),
        researchBrief: {
          niche,
          contentGap: top.contentGap,
          hookIdea: top.hookIdea,
          researchScore: top.scores,
          relatedYoutubeVideos: top.relatedYoutubeVideos.map((v) => ({
            title: v.title,
            channelName: v.channelName,
            url: v.url,
            viewCount: v.viewCount,
          })),
          trendingSources: top.trendingSources,
        },
      }
    );

    enqueuedJob = {
      runId: enq.job.runId,
      jobId: enq.job._id.toString(),
      topicId: top.topicId,
      topicTitle: top.topic,
    };
  }

  return {
    niche,
    mode,
    youtubeDataOrigin: ytVideos[0]?.dataOrigin ?? 'none',
    youtubeVideosAnalyzed: ytVideos,
    webTrendsAnalyzed,
    priorLearnings,
    candidates: persisted,
    skippedDuplicates,
    enqueuedJob,
  };
}
