import { SearchAdapter } from '../interfaces.js';
import { fetchWithRetry } from '../../utils/http.js';
import { UsageTracker } from '../../utils/usageTracker.js';

export interface YouTubeVideoInsight {
  videoId: string;
  title: string;
  channelName: string;
  url: string;
  publishedAt?: string;
  durationSec?: number;
  viewCount?: number;
  likeCount?: number;
  commentCount?: number;
  snippet?: string;
  tags?: string[];
  dataOrigin: 'youtube_data_api_v3' | 'tavily_plus_oembed' | 'mock';
}

export interface YouTubeSearchOptions {
  maxResults?: number;
  stage?: string;
}

/**
 * Extracts a canonical 11-character YouTube video ID from standard watch, short, or youtu.be URLs.
 */
export function extractYouTubeVideoId(rawUrl: string): string | null {
  try {
    const parsed = new URL(rawUrl);
    const host = parsed.hostname.replace(/^www\./, '').toLowerCase();
    if (host === 'youtu.be') {
      const id = parsed.pathname.split('/').filter(Boolean)[0];
      return id && /^[a-zA-Z0-9_-]{11}$/.test(id) ? id : null;
    }
    if (host === 'youtube.com' || host === 'm.youtube.com') {
      const v = parsed.searchParams.get('v');
      if (v && /^[a-zA-Z0-9_-]{11}$/.test(v)) return v;
      const parts = parsed.pathname.split('/').filter(Boolean);
      if ((parts[0] === 'shorts' || parts[0] === 'embed') && parts[1] && /^[a-zA-Z0-9_-]{11}$/.test(parts[1])) {
        return parts[1];
      }
    }
    return null;
  } catch {
    return null;
  }
}

/**
 * Parses YouTube ISO-8601 duration strings (e.g. PT4M13S) into whole seconds.
 */
export function parseIso8601DurationSec(iso?: string): number | undefined {
  if (!iso) return undefined;
  const match = /^PT(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?$/i.exec(iso.trim());
  if (!match) return undefined;
  const hours = Number(match[1] ?? 0);
  const minutes = Number(match[2] ?? 0);
  const seconds = Number(match[3] ?? 0);
  return hours * 3600 + minutes * 60 + seconds;
}

interface YouTubeSearchListResponse {
  items?: Array<{ id?: { videoId?: string } }>;
}

interface YouTubeVideosListResponse {
  items?: Array<{
    id?: string;
    snippet?: {
      title?: string;
      channelTitle?: string;
      publishedAt?: string;
      description?: string;
      tags?: string[];
    };
    contentDetails?: { duration?: string };
    statistics?: {
      viewCount?: string;
      likeCount?: string;
      commentCount?: string;
    };
  }>;
}

interface YouTubeOEmbedResponse {
  title?: string;
  author_name?: string;
}

/**
 * Official YouTube research adapter supporting:
 * 1) YouTube Data API v3 (public search + statistics) when YOUTUBE_API_KEY is set
 * 2) Tavily YouTube search + official YouTube oEmbed metadata when YOUTUBE_API_KEY is unset
 * 3) Deterministic mock insights in PIPELINE_MODE=mock
 */
export class YouTubeResearchAdapter {
  constructor(
    private readonly options: {
      mode: 'mock' | 'live';
      youtubeApiKey?: string;
      searchAdapter: SearchAdapter;
      usageTracker?: UsageTracker;
    }
  ) {}

  /**
   * Quota-safe discovery via YouTube Data API v3 `videos.list?chart=mostPopular` (1 quota unit/call).
   * Respects quota and does not treat view totals alone as trend velocity.
   */
  async fetchCategoryPopularVideos(params: {
    videoCategoryId?: string;
    regionCode?: string;
    maxResults?: number;
    stage?: string;
  }): Promise<YouTubeVideoInsight[]> {
    const maxResults = Math.max(1, Math.min(15, params.maxResults ?? 8));
    const categoryId = params.videoCategoryId?.trim() || '0';
    const regionCode = params.regionCode?.trim() || 'US';

    if (this.options.mode === 'mock') {
      return [
        {
          videoId: `mock_pop_${categoryId}_1`,
          title: `[MOCK YT Popular Cat ${categoryId}] Breaking format deep dive`,
          channelName: 'Mock Popular Channel',
          url: `https://www.youtube.com/watch?v=mock_pop_${categoryId}_1`,
          publishedAt: new Date().toISOString(),
          durationSec: 45,
          viewCount: 42000,
          likeCount: 2400,
          commentCount: 190,
          snippet: '[MOCK] Popular chart entry returned cleanly.',
          dataOrigin: 'mock',
        },
      ];
    }

    const apiKey = this.options.youtubeApiKey?.trim();
    if (!apiKey) {
      return [];
    }

    const url =
      `https://www.googleapis.com/youtube/v3/videos?part=snippet,statistics,contentDetails` +
      `&chart=mostPopular&regionCode=${encodeURIComponent(regionCode)}` +
      `&videoCategoryId=${encodeURIComponent(categoryId)}&maxResults=${maxResults}&key=${encodeURIComponent(apiKey)}`;

    const res = await fetchWithRetry(
      url,
      { method: 'GET' },
      { timeoutMs: 15_000, maxRetries: 2, label: 'YouTube Data API mostPopular' }
    );
    if (!res.ok) {
      const body = await res.text();
      throw new Error(`YouTube mostPopular HTTP ${res.status}: ${body.slice(0, 260)}`);
    }

    const json = (await res.json()) as YouTubeVideosListResponse;
    this.options.usageTracker?.record({
      stage: params.stage ?? 'trend_radar_youtube_popular',
      provider: 'youtube_data_api_v3',
      operation: 'videos_list_mostPopular_quota',
      unitType: 'credits',
      inputUnits: 1,
      outputUnits: json.items?.length ?? 0,
      estimatedCostUsd: 0,
      isRetry: false,
      isMock: false,
    });

    return (json.items ?? [])
      .filter((item): item is NonNullable<typeof item> & { id: string } => Boolean(item.id && item.snippet?.title))
      .map((item) => ({
        videoId: item.id,
        title: item.snippet?.title ?? 'Untitled Video',
        channelName: item.snippet?.channelTitle ?? 'Unknown Channel',
        url: `https://www.youtube.com/watch?v=${item.id}`,
        publishedAt: item.snippet?.publishedAt,
        durationSec: parseIso8601DurationSec(item.contentDetails?.duration),
        viewCount: item.statistics?.viewCount ? Number(item.statistics.viewCount) : undefined,
        likeCount: item.statistics?.likeCount ? Number(item.statistics.likeCount) : undefined,
        commentCount: item.statistics?.commentCount ? Number(item.statistics.commentCount) : undefined,
        snippet: item.snippet?.description?.slice(0, 260),
        tags: item.snippet?.tags?.slice(0, 10),
        dataOrigin: 'youtube_data_api_v3' as const,
      }));
  }

  async searchRelatedVideos(
    query: string,
    searchOptions: YouTubeSearchOptions = {}
  ): Promise<YouTubeVideoInsight[]> {
    const maxResults = Math.max(1, Math.min(10, searchOptions.maxResults ?? 6));
    const stage = searchOptions.stage ?? 'trend_research_youtube';

    if (this.options.mode === 'mock') {
      return [
        {
          videoId: 'mock_yt_001',
          title: `${query}: Production Architecture Breakdown`,
          channelName: 'Mock Systems Lab',
          url: 'https://www.youtube.com/watch?v=mock_yt_001',
          snippet: '[MOCK] Explains queue retries but skips worker lease recovery and storage verification.',
          dataOrigin: 'mock' as const,
        },
        {
          videoId: 'mock_yt_002',
          title: `Why ${query} Fails Under Real Traffic`,
          channelName: 'Mock Cloud Engineering',
          url: 'https://www.youtube.com/watch?v=mock_yt_002',
          snippet: '[MOCK] High-level overview without concrete step-by-step architecture visuals.',
          dataOrigin: 'mock' as const,
        },
      ].slice(0, maxResults);
    }

    const apiKey = this.options.youtubeApiKey?.trim();
    if (apiKey) {
      return this.searchViaDataApiV3(query, maxResults, apiKey);
    }

    return this.searchViaTavilyAndOEmbed(query, maxResults, stage);
  }

  private async searchViaDataApiV3(
    query: string,
    maxResults: number,
    apiKey: string
  ): Promise<YouTubeVideoInsight[]> {
    const searchUrl =
      `https://www.googleapis.com/youtube/v3/search?part=snippet&type=video&order=relevance` +
      `&maxResults=${maxResults}&q=${encodeURIComponent(query)}&key=${encodeURIComponent(apiKey)}`;

    const searchRes = await fetchWithRetry(
      searchUrl,
      { method: 'GET' },
      { timeoutMs: 20_000, maxRetries: 2, label: 'YouTube Data API search.list' }
    );
    if (!searchRes.ok) {
      const body = await searchRes.text();
      throw new Error(`YouTube Data API search.list HTTP ${searchRes.status}: ${body.slice(0, 300)}`);
    }

    const searchJson = (await searchRes.json()) as YouTubeSearchListResponse;
    const ids = (searchJson.items ?? [])
      .map((item) => item.id?.videoId)
      .filter((id): id is string => Boolean(id));
    if (ids.length === 0) return [];

    const videosUrl =
      `https://www.googleapis.com/youtube/v3/videos?part=snippet,statistics,contentDetails` +
      `&id=${encodeURIComponent(ids.join(','))}&key=${encodeURIComponent(apiKey)}`;

    const videosRes = await fetchWithRetry(
      videosUrl,
      { method: 'GET' },
      { timeoutMs: 20_000, maxRetries: 2, label: 'YouTube Data API videos.list' }
    );
    if (!videosRes.ok) {
      const body = await videosRes.text();
      throw new Error(`YouTube Data API videos.list HTTP ${videosRes.status}: ${body.slice(0, 300)}`);
    }

    const videosJson = (await videosRes.json()) as YouTubeVideosListResponse;
    this.options.usageTracker?.record({
      stage: 'trend_radar_youtube_search',
      provider: 'youtube_data_api_v3',
      operation: 'search_plus_videos_list_quota',
      unitType: 'credits',
      inputUnits: 101,
      outputUnits: videosJson.items?.length ?? 0,
      estimatedCostUsd: 0,
      isRetry: false,
      isMock: false,
    });
    return (videosJson.items ?? [])
      .filter((item): item is NonNullable<typeof item> & { id: string } => Boolean(item.id && item.snippet?.title))
      .map((item) => ({
        videoId: item.id,
        title: item.snippet?.title ?? 'Untitled Video',
        channelName: item.snippet?.channelTitle ?? 'Unknown Channel',
        url: `https://www.youtube.com/watch?v=${item.id}`,
        publishedAt: item.snippet?.publishedAt,
        durationSec: parseIso8601DurationSec(item.contentDetails?.duration),
        viewCount: item.statistics?.viewCount ? Number(item.statistics.viewCount) : undefined,
        likeCount: item.statistics?.likeCount ? Number(item.statistics.likeCount) : undefined,
        commentCount: item.statistics?.commentCount ? Number(item.statistics.commentCount) : undefined,
        snippet: item.snippet?.description?.slice(0, 260),
        tags: item.snippet?.tags?.slice(0, 10),
        dataOrigin: 'youtube_data_api_v3' as const,
      }));
  }

  private async searchViaTavilyAndOEmbed(
    query: string,
    maxResults: number,
    stage: string
  ): Promise<YouTubeVideoInsight[]> {
    const rawResults = await this.options.searchAdapter.search(`site:youtube.com/watch ${query}`, {
      maxResults: Math.min(10, maxResults + 3),
      depth: 'basic',
      stage,
    });

    const seen = new Set<string>();
    const insights: YouTubeVideoInsight[] = [];

    for (const hit of rawResults) {
      const videoId = extractYouTubeVideoId(hit.url);
      if (!videoId || seen.has(videoId)) continue;
      seen.add(videoId);

      const canonicalUrl = `https://www.youtube.com/watch?v=${videoId}`;
      let title = hit.title.replace(/\s*-\s*YouTube$/i, '').trim();
      let channelName = 'YouTube Creator';

      try {
        const oembedRes = await fetchWithRetry(
          `https://www.youtube.com/oembed?url=${encodeURIComponent(canonicalUrl)}&format=json`,
          { method: 'GET' },
          { timeoutMs: 10_000, maxRetries: 1, label: 'YouTube oEmbed' }
        );
        if (oembedRes.ok) {
          const meta = (await oembedRes.json()) as YouTubeOEmbedResponse;
          if (meta.title?.trim()) title = meta.title.trim();
          if (meta.author_name?.trim()) channelName = meta.author_name.trim();
        }
      } catch {
        // Non-fatal: keep verified Tavily title/URL when oEmbed times out or video blocks embed
      }

      insights.push({
        videoId,
        title,
        channelName,
        url: canonicalUrl,
        snippet: hit.snippet.slice(0, 260),
        dataOrigin: 'tavily_plus_oembed',
      });

      if (insights.length >= maxResults) break;
    }

    return insights;
  }
}
