import { DiscoverySourceName } from '../../db/models/CategoryConfig.js';

export interface TrendSignalItem {
  provider: DiscoverySourceName;
  title: string;
  url: string;
  snippet: string;
  domain?: string;
  publishedAt?: string;
  eventDate?: string;
  sourceReliability: number;
  geoScope?: string;
  engagement?: {
    points?: number;
    comments?: number;
    views?: number;
    likes?: number;
  };
  isMock: boolean;
}

export interface TrendDiscoveryAdapter {
  readonly providerName: DiscoverySourceName;
  discover(params: {
    categoryKey: string;
    query: string;
    keywords: string[];
    geoScope?: string;
    maxResults?: number;
  }): Promise<TrendSignalItem[]>;
}

const HIGH_RELIABILITY_DOMAINS = new Set([
  'reuters.com',
  'apnews.com',
  'bbc.com',
  'bbc.co.uk',
  'nature.com',
  'science.org',
  'nasa.gov',
  'arxiv.org',
  'bloomberg.com',
  'ft.com',
  'economist.com',
  'nytimes.com',
  'wsj.com',
  'theguardian.com',
  'espn.com',
  'github.com',
]);

/**
 * Estimates baseline source reliability (0-100) from publisher domain / provider without inventing metrics.
 */
export function estimateDomainReliability(domain?: string, provider?: DiscoverySourceName): number {
  const clean = (domain ?? '').replace(/^www\./, '').toLowerCase();
  if (HIGH_RELIABILITY_DOMAINS.has(clean) || clean.endsWith('.gov') || clean.endsWith('.edu')) {
    return 88;
  }
  if (provider === 'hacker_news') return 72;
  if (provider === 'gdelt') return clean ? 70 : 60;
  if (provider === 'youtube') return 62;
  if (provider === 'tavily') return clean ? 68 : 60;
  return 60;
}
