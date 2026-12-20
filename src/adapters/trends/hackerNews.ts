import { estimateDomainReliability, TrendDiscoveryAdapter, TrendSignalItem } from './interfaces.js';
import { recordActiveBoundaryCall } from '../../controlTower/telemetryHooks.js';
import { fetchWithRetry } from '../../utils/http.js';
import { UsageTracker } from '../../utils/usageTracker.js';

interface HackerNewsItem {
  id?: number;
  type?: string;
  title?: string;
  url?: string;
  score?: number;
  descendants?: number;
  time?: number;
}

const HN_BASE = 'https://hacker-news.firebaseio.com/v0';
const CACHE_TTL_MS = 10 * 60 * 1000;
let cachedStories: { expiresAt: number; stories: HackerNewsItem[] } | null = null;

/**
 * Official Hacker News Firebase API adapter (`topstories.json` + bounded `item/{id}.json`).
 */
export class HackerNewsTrendAdapter implements TrendDiscoveryAdapter {
  readonly providerName = 'hacker_news' as const;

  constructor(
    private readonly mode: 'mock' | 'live',
    private readonly usageTracker?: UsageTracker
  ) {}

  async discover(params: {
    categoryKey: string;
    query: string;
    keywords: string[];
    geoScope?: string;
    maxResults?: number;
  }): Promise<TrendSignalItem[]> {
    const limit = Math.max(3, Math.min(20, params.maxResults ?? 10));

    if (this.mode === 'mock') {
      const nowIso = new Date().toISOString();
      return [
        {
          provider: 'hacker_news',
          title: `[MOCK HN] Benchmark: Deterministic workflow engines cut LLM retry waste by 40%`,
          url: 'https://news.ycombinator.com/item?id=990001',
          snippet: '[MOCK] 320 HN points, 114 comments.',
          domain: 'news.ycombinator.com',
          publishedAt: nowIso,
          sourceReliability: 74,
          geoScope: params.geoScope ?? 'GLOBAL',
          engagement: { points: 320, comments: 114 },
          isMock: true,
        },
      ];
    }

    let stories: HackerNewsItem[];
    if (cachedStories && cachedStories.expiresAt > Date.now()) {
      stories = cachedStories.stories;
    } else {
      const startedAt = new Date();
      try {
        const idsRes = await fetchWithRetry(
          `${HN_BASE}/topstories.json`,
          { method: 'GET' },
          { timeoutMs: 10_000, maxRetries: 2, label: 'Hacker News topstories' }
        );
        if (!idsRes.ok) {
          throw new Error(`Hacker News HTTP ${idsRes.status}`);
        }
        const ids = ((await idsRes.json()) as number[]).slice(0, 30);

        stories = [];
        for (let i = 0; i < ids.length; i += 6) {
          const batch = ids.slice(i, i + 6);
          const fetched = await Promise.all(
            batch.map(async (id) => {
              const itemRes = await fetchWithRetry(
                `${HN_BASE}/item/${id}.json`,
                { method: 'GET' },
                { timeoutMs: 8_000, maxRetries: 1, label: `HN item ${id}` }
              );
              return itemRes.ok ? ((await itemRes.json()) as HackerNewsItem) : null;
            })
          );
          for (const item of fetched) {
            if (item && item.type === 'story' && item.title) {
              stories.push(item);
            }
          }
        }

        cachedStories = { expiresAt: Date.now() + CACHE_TTL_MS, stories };
        this.usageTracker?.record({
          stage: `trend_radar_${params.categoryKey}`,
          provider: 'hacker_news',
          operation: 'topstories_batch',
          unitType: 'requests',
          inputUnits: 1 + ids.length,
          outputUnits: stories.length,
          estimatedCostUsd: 0,
          isRetry: false,
          isMock: false,
        });

        await recordActiveBoundaryCall({
          provider: 'hacker_news',
          modelName: 'firebase-v0',
          toolName: 'topstories_batch',
          stageIdOverride: `trend_radar_${params.categoryKey}`,
          startedAt,
          status: 'completed',
          inputSummary: `topstories (${ids.length} IDs checked)`,
          outputSummary: `Fetched ${stories.length} HN stories`,
          usage: { requests: 1 + ids.length, storiesCount: stories.length },
          costUsd: 0,
          costAvailable: true,
        }).catch(() => undefined);
      } catch (err) {
        await recordActiveBoundaryCall({
          provider: 'hacker_news',
          modelName: 'firebase-v0',
          toolName: 'topstories_batch',
          stageIdOverride: `trend_radar_${params.categoryKey}`,
          startedAt,
          status: 'failed',
          inputSummary: 'topstories_batch',
          outputSummary: 'Hacker News fetch failed',
          costUsd: null,
          costAvailable: false,
          error: err,
        }).catch(() => undefined);
        throw err;
      }
    }

    const kwLower = params.keywords.map((k) => k.toLowerCase());
    const matched = stories.filter((s) => {
      if (kwLower.length === 0) return true;
      const titleLower = (s.title ?? '').toLowerCase();
      return kwLower.some((kw) => titleLower.includes(kw));
    });

    const pool = matched.length > 0 ? matched : stories.slice(0, limit);
    return pool.slice(0, limit).map((s) => {
      const storyUrl = s.url || `https://news.ycombinator.com/item?id=${s.id}`;
      let domain = 'news.ycombinator.com';
      try {
        domain = new URL(storyUrl).hostname.replace(/^www\./, '');
      } catch {
        // default to HN
      }
      const publishedAt = s.time ? new Date(s.time * 1000).toISOString() : undefined;
      return {
        provider: 'hacker_news' as const,
        title: s.title ?? 'Untitled HN Story',
        url: storyUrl,
        snippet: `HN Discussion: ${s.score ?? 0} points, ${s.descendants ?? 0} comments`,
        domain,
        publishedAt,
        sourceReliability: estimateDomainReliability(domain, 'hacker_news'),
        geoScope: params.geoScope ?? 'GLOBAL',
        engagement: {
          points: s.score ?? 0,
          comments: s.descendants ?? 0,
        },
        isMock: false,
      };
    });
  }
}
