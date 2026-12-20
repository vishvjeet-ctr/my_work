import { Types } from 'mongoose';
import { VideoLearningModel } from '../db/models/index.js';
import { SubtitleCue } from '../types/pipeline.js';

/**
 * Audience Retention Analyzer (Studio CSV / Official YouTube Analytics API).
 * Adapted from YouTube Agent Skills `yt-retention/retention.py`
 * (https://github.com/Jakeschincariol/youtube-agent-skill)
 * Copyright (c) 2026 Jake Schincariol — Licensed under the MIT License.
 */

export interface RetentionDataPoint {
  position: number;
  retentionPct: number;
}

export interface RetentionCliff {
  fromPosition: number;
  toPosition: number;
  lostPct: number;
  atSeconds: number | null;
  spokenLine?: string;
}

export interface RetentionAnalysisReport {
  dataSource: 'youtube_studio_csv' | 'youtube_analytics_api';
  pointsCount: number;
  startPct: number;
  endPct: number;
  hookLeakPct: number;
  hookVerdict: 'healthy' | 'leaking' | 'severe';
  cliffs: RetentionCliff[];
  slidePerUnitPct: number;
  recommendations: string[];
}

/**
 * Parses YouTube Studio Audience Retention CSV export rows cleanly (tolerant of %, commas, BOM).
 */
export function parseRetentionCsv(csvText: string): RetentionDataPoint[] {
  const rows: RetentionDataPoint[] = [];
  for (const rawLine of csvText.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (!trimmed) continue;
    const cols = trimmed.split(',').map((c) => c.trim().replace(/%/g, '').replace(/"/g, ''));
    const nums = cols.map((c) => Number(c)).filter((n) => Number.isFinite(n));
    if (nums.length >= 2) {
      rows.push({ position: nums[0]!, retentionPct: nums[1]! });
    }
  }
  return rows;
}

/**
 * Diagnoses three distinct retention failure modes:
 * 1) HOOK LEAK (opening 3s for Shorts or 30s for long-form)
 * 2) CLIFFS (single steep drop-offs paired with the exact spoken line)
 * 3) SLIDE (steady mid-video bleed rate)
 */
export function analyzeRetention(params: {
  points: RetentionDataPoint[];
  durationSec?: number;
  isShorts?: boolean;
  cues?: SubtitleCue[];
  dataSource?: 'youtube_studio_csv' | 'youtube_analytics_api';
}): RetentionAnalysisReport {
  const {
    points,
    durationSec,
    isShorts = true,
    cues = [],
    dataSource = 'youtube_studio_csv',
  } = params;

  if (points.length < 4) {
    throw new Error(`Insufficient retention telemetry (${points.length} rows); need at least 4 data points.`);
  }

  const sorted = [...points].sort((a, b) => a.position - b.position);
  const maxPos = sorted[sorted.length - 1]!.position;
  const isPercentAxis = maxPos <= 100.5 && (!durationSec || durationSec > 101 || maxPos === 100);
  const hookWindowSec = isShorts ? 3.0 : 30.0;

  const toSeconds = (pos: number): number | null => {
    if (isPercentAxis) {
      return durationSec ? Number(((pos / 100) * durationSec).toFixed(1)) : null;
    }
    return Number(pos.toFixed(1));
  };

  const cutoffPos = isPercentAxis
    ? durationSec
      ? (hookWindowSec / durationSec) * 100
      : 10.0
    : hookWindowSec;

  const startPct = sorted[0]!.retentionPct || 100;
  const hookCandidates = sorted.filter((p) => p.position <= cutoffPos).map((p) => p.retentionPct);
  const hookEndPct = hookCandidates.length > 0 ? Math.min(...hookCandidates) : startPct;
  const hookLeakPct = Number(Math.max(0, startPct - hookEndPct).toFixed(2));
  const hookVerdict: RetentionAnalysisReport['hookVerdict'] =
    hookLeakPct < 25 ? 'healthy' : hookLeakPct < 40 ? 'leaking' : 'severe';

  const drops: Array<{ rate: number; from: number; to: number; lost: number }> = [];
  for (let i = 1; i < sorted.length; i++) {
    const prev = sorted[i - 1]!;
    const curr = sorted[i]!;
    const lost = prev.retentionPct - curr.retentionPct;
    const span = Math.max(0.01, curr.position - prev.position);
    drops.push({ rate: lost / span, from: prev.position, to: curr.position, lost });
  }

  const steep = [...drops]
    .sort((a, b) => b.rate - a.rate)
    .filter((d) => d.lost > 0.8)
    .slice(0, 5);

  const cliffs: RetentionCliff[] = steep.map((d) => {
    const atSeconds = toSeconds(d.from);
    let spokenLine: string | undefined;
    if (atSeconds !== null && cues.length > 0) {
      const targetMs = atSeconds * 1000;
      const nearby = cues
        .filter((c) => c.startMs <= targetMs + 2500 && c.endMs >= targetMs - 2500)
        .map((c) => c.text.trim())
        .filter(Boolean);
      if (nearby.length > 0) {
        spokenLine = nearby.join(' ').slice(0, 140);
      }
    }
    return {
      fromPosition: Number(d.from.toFixed(2)),
      toPosition: Number(d.to.toFixed(2)),
      lostPct: Number(d.lost.toFixed(2)),
      atSeconds,
      spokenLine,
    };
  });

  const midRates = drops.filter((d) => d.from > cutoffPos).map((d) => d.rate);
  const slidePerUnitPct =
    midRates.length > 0
      ? Number((midRates.reduce((acc, v) => acc + v, 0) / midRates.length).toFixed(3))
      : 0;

  const recommendations: string[] = [];
  if (hookVerdict !== 'healthy') {
    recommendations.push(
      `Opening ${hookWindowSec}s lost ${hookLeakPct.toFixed(1)}% viewers (${hookVerdict}); strengthen 0:00 visual hook & cut preamble.`
    );
  }
  for (const cliff of cliffs.slice(0, 2)) {
    const where = cliff.atSeconds !== null ? `${cliff.atSeconds}s` : `${cliff.fromPosition}%`;
    recommendations.push(
      `Cliff (-${cliff.lostPct}% at ${where}): tighten pacing or change scene visual${cliff.spokenLine ? ` around "${cliff.spokenLine}"` : ''}.`
    );
  }
  if (slidePerUnitPct > 0.6) {
    recommendations.push(
      `Steady mid-video slide (${slidePerUnitPct}%/unit): remove dead air or add mid-video Bang Motion pattern interrupts.`
    );
  }

  return {
    dataSource,
    pointsCount: sorted.length,
    startPct: Number(startPct.toFixed(2)),
    endPct: Number(sorted[sorted.length - 1]!.retentionPct.toFixed(2)),
    hookLeakPct,
    hookVerdict,
    cliffs,
    slidePerUnitPct,
    recommendations,
  };
}

/**
 * Persists measured Studio/Analytics retention insights into `video_learnings` so future scripts improve automatically.
 */
export async function saveRetentionInsightToLearning(params: {
  jobId: Types.ObjectId | string;
  analysis: RetentionAnalysisReport;
}): Promise<boolean> {
  const res = await VideoLearningModel.updateOne(
    { jobId: new Types.ObjectId(params.jobId) },
    {
      $set: { retentionInsight: params.analysis },
      ...(params.analysis.recommendations.length > 0
        ? { $addToSet: { improvementsForNextVideo: { $each: params.analysis.recommendations } } }
        : {}),
    }
  );
  return res.matchedCount > 0;
}
