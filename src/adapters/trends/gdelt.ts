import { estimateDomainReliability, TrendDiscoveryAdapter, TrendSignalItem } from './interfaces.js';
import { recordActiveBoundaryCall } from '../../controlTower/telemetryHooks.js';
import { fetchWithRetry } from '../../utils/http.js';
import { UsageTracker } from '../../utils/usageTracker.js';

interface GdeltArticle {
  url?: string;
  title?: string;
  seendate?: string;
  domain?: string;
  language?: string;
  sourcecountry?: string;
}

interface GdeltResponse {
  articles?: GdeltArticle[];
}

/**
 * Parses GDELT `seendate` (`YYYYMMDDTHHMMSSZ`) into an ISO-8601 timestamp when valid.
 */
export function parseGdeltSeenDate(raw?: string): string | undefined {
  if (!raw) return undefined;
  const m = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z$/.exec(raw.trim());
  if (!m) return undefined;
  const iso = `${m[1]}-${m[2]}-${m[3]}T${m[4]}:${m[5]}:${m[6]}Z`;
  const parsed = Date.parse(iso);
  return Number.isNaN(parsed) ? undefined : new Date(parsed).toISOString();
}

const gdeltCache = new Map<string, { expiresAt: number; items: TrendSignalItem[] }>();
const CACHE_TTL_MS = 10 * 60 * 1000;
const GDELT_MIN_INTERVAL_MS = 5500;
let lastGdeltRequestAt = 0;

/**
 * GDELT DOC 2.0 public news & event monitoring adapter (`mode=artlist&format=json`).
 * Enforces GDELT's documented >=5s request spacing between live HTTP calls.
 */
export class GdeltTrendAdapter implements TrendDiscoveryAdapter {
  readonly providerName = 'gdelt' as const;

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
    const maxRecords = Math.max(5, Math.min(25, params.maxResults ?? 12));

    if (this.mode === 'mock') {
      const nowIso = new Date().toISOString();
      return [
        {
          provider: 'gdelt',
          title: `[MOCK GDELT] ${params.categoryKey}: Global standards update sparks industry debate`,
          url: `https://news.example.org/gdelt/${params.categoryKey}/1`,
          snippet: `[MOCK] Cross-regional reporting on ${params.keywords.slice(0, 3).join(', ')}.`,
          domain: 'reuters.com',
          publishedAt: nowIso,
          eventDate: nowIso.slice(0, 10),
          sourceReliability: 88,
          geoScope: params.geoScope ?? 'GLOBAL',
          isMock: true,
        },
        {
          provider: 'gdelt',
          title: `[MOCK GDELT] Key milestone announced in ${params.keywords[0] ?? params.categoryKey}`,
          url: `https://news.example.org/gdelt/${params.categoryKey}/2`,
          snippet: `[MOCK] Verified coverage with multi-source corroboration.`,
          domain: 'apnews.com',
          publishedAt: nowIso,
          eventDate: nowIso.slice(0, 10),
          sourceReliability: 88,
          geoScope: params.geoScope ?? 'GLOBAL',
          isMock: true,
        },
      ];
    }

    const q = params.query.trim();
    const cacheKey = `${q}:${maxRecords}`;
    const cached = gdeltCache.get(cacheKey);
    if (cached && cached.expiresAt > Date.now()) {
      return cached.items;
    }

    const nowMs = Date.now();
    const waitMs = GDELT_MIN_INTERVAL_MS - (nowMs - lastGdeltRequestAt);
    if (waitMs > 0) {
      await new Promise((r) => setTimeout(r, waitMs));
    }
    lastGdeltRequestAt = Date.now();

    const startedAt = new Date();
    const url =
      `https://api.gdeltproject.org/api/v2/doc/doc` +
      `?query=${encodeURIComponent(q)}&mode=artlist&format=json&timespan=24h&sort=HybridRel&maxrecords=${maxRecords}`;

    try {
      const res = await fetchWithRetry(
        url,
        { method: 'GET', headers: { 'User-Agent': 'ai-youtube-factory/0.1.0' } },
        { timeoutMs: 15_000, maxRetries: 0, label: 'GDELT DOC 2.0 API' }
      );
      if (!res.ok) {
        const body = await res.text();
        throw new Error(`GDELT HTTP ${res.status}: ${body.slice(0, 240)}`);
      }

      const text = await res.text();
      let json: GdeltResponse;
      try {
        json = JSON.parse(text) as GdeltResponse;
      } catch {
        throw new Error(`GDELT returned non-JSON response: ${text.slice(0, 160)}`);
      }

      await recordActiveBoundaryCall({
        provider: 'gdelt',
        modelName: 'doc-2.0',
        toolName: 'artlist_24h',
        stageIdOverride: `trend_radar_${params.categoryKey}`,
        startedAt,
        status: 'completed',
        inputSummary: `query="${q.slice(0, 100)}" (${params.categoryKey})`,
        outputSummary: `Fetched ${json.articles?.length ?? 0} GDELT articles`,
        usage: { articles: json.articles?.length ?? 0 },
        costUsd: 0,
        costAvailable: true,
      }).catch(() => undefined);

    this.usageTracker?.record({
      stage: `trend_radar_${params.categoryKey}`,
      provider: 'gdelt',
      operation: 'artlist_24h',
      unitType: 'requests',
      inputUnits: 1,
      outputUnits: json.articles?.length ?? 0,
      estimatedCostUsd: 0,
      isRetry: false,
      isMock: false,
    });

    const seenTitles = new Set<string>();
    const items: TrendSignalItem[] = [];
    for (const art of json.articles ?? []) {
      const title = art.title?.trim();
      const artUrl = art.url?.trim();
      if (!title || !artUrl) continue;
      const key = title.toLowerCase();
      if (seenTitles.has(key)) continue;
      seenTitles.add(key);

      const publishedAt = parseGdeltSeenDate(art.seendate);
      items.push({
        provider: 'gdelt',
        title,
        url: artUrl,
        snippet: `${art.domain ?? 'news'} coverage (${art.sourcecountry ?? 'Global'})`,
        domain: art.domain,
        publishedAt,
        eventDate: publishedAt?.slice(0, 10),
        sourceReliability: estimateDomainReliability(art.domain, 'gdelt'),
        geoScope: art.sourcecountry || params.geoScope || 'GLOBAL',
        isMock: false,
      });
    }

    gdeltCache.set(cacheKey, { expiresAt: Date.now() + CACHE_TTL_MS, items });
    return items;
    } catch (err) {
      await recordActiveBoundaryCall({
        provider: 'gdelt',
        modelName: 'doc-2.0',
        toolName: 'artlist_24h',
        stageIdOverride: `trend_radar_${params.categoryKey}`,
        startedAt,
        status: 'failed',
        inputSummary: `query="${q.slice(0, 100)}"`,
        outputSummary: 'GDELT request failed',
        costUsd: null,
        costAvailable: false,
        error: err,
      }).catch(() => undefined);
      throw err;
    }
  }
}
