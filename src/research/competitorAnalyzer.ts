/**
 * Permitted Competitor Outlier Analyzer (adapted from swipe.py).
 * Source attribution: MIT License, Copyright (c) 2026 Jake Schincariol
 * (https://github.com/Jakeschincariol/youtube-agent-skill)
 *
 * Strictly analyzes operator-supplied JSON/CSV datasets or permitted public metadata without
 * scraping or claiming private retention/CTR metrics. Requires >= 4 videos per channel before
 * trusting a channel's median view baseline.
 */

export interface PermittedVideoRecord {
  channel: string;
  title: string;
  views: number;
  url?: string;
  durationSec?: number;
  category?: string;
  publishedAt?: string;
}

export interface ChannelOutlierResult {
  channel: string;
  title: string;
  views: number;
  channelMedianViews: number;
  performanceMultiple: number;
  durationSec?: number;
  category?: string;
  url?: string;
  note: string;
}

export interface OutlierAnalysisReport {
  totalVideos: number;
  totalChannels: number;
  minSampleRequired: number;
  minMultipleThreshold: number;
  outliers: ChannelOutlierResult[];
  skippedThinChannels: Array<{ channel: string; videoCount: number }>;
}

function median(values: number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 !== 0
    ? sorted[mid]!
    : (sorted[mid - 1]! + sorted[mid]!) / 2;
}

/**
 * Ranks videos by views relative to their own channel's median (minimum 4 comparable videos/channel).
 */
export function analyzeChannelOutliers(
  records: PermittedVideoRecord[],
  options: { minMultiple?: number; minChannelVideos?: number } = {}
): OutlierAnalysisReport {
  const minMultiple = options.minMultiple ?? 1.5;
  const minChannelVideos = Math.max(4, options.minChannelVideos ?? 4);

  const byChannel = new Map<string, PermittedVideoRecord[]>();
  for (const row of records) {
    const ch = row.channel.trim() || 'Unknown';
    const list = byChannel.get(ch) ?? [];
    list.push(row);
    byChannel.set(ch, list);
  }

  const outliers: ChannelOutlierResult[] = [];
  const skippedThinChannels: Array<{ channel: string; videoCount: number }> = [];

  for (const [channel, videos] of byChannel.entries()) {
    if (videos.length < minChannelVideos) {
      skippedThinChannels.push({ channel, videoCount: videos.length });
      continue;
    }

    const med = median(videos.map((v) => Math.max(0, Number(v.views) || 0)));
    for (const v of videos) {
      const views = Math.max(0, Number(v.views) || 0);
      const multiple = med > 0 ? Number((views / med).toFixed(2)) : 0;
      if (multiple >= minMultiple) {
        outliers.push({
          channel,
          title: v.title,
          views,
          channelMedianViews: Math.round(med),
          performanceMultiple: multiple,
          durationSec: v.durationSec,
          category: v.category,
          url: v.url,
          note: 'Observed public view multiple over own-channel median (not private retention/CTR proof).',
        });
      }
    }
  }

  outliers.sort((a, b) => b.performanceMultiple - a.performanceMultiple);

  return {
    totalVideos: records.length,
    totalChannels: byChannel.size,
    minSampleRequired: minChannelVideos,
    minMultipleThreshold: minMultiple,
    outliers,
    skippedThinChannels,
  };
}
