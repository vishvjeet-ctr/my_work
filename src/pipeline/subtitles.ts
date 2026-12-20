import { SubtitleCue } from '../types/pipeline.js';
import { DEFAULT_SHORTS_SAFE_ZONE, ShortsSafeZoneConfig } from './safeZones.js';

/**
 * Splits a scene's subtitle text into readable sentence/phrase chunks (4–8 words).
 */
export function splitIntoSubtitlePhrases(text: string, maxWordsPerCue = 7): string[] {
  const normalized = text.replace(/\s+/g, ' ').trim();
  if (!normalized) return [];

  const sentences = normalized.split(/(?<=[.!?।])\s+/).filter(Boolean);
  const phrases: string[] = [];

  for (const sentence of sentences) {
    const words = sentence.split(/\s+/).filter(Boolean);
    if (words.length <= maxWordsPerCue) {
      phrases.push(sentence);
      continue;
    }
    for (let i = 0; i < words.length; i += maxWordsPerCue) {
      phrases.push(words.slice(i, i + maxWordsPerCue).join(' '));
    }
  }

  return phrases;
}

/**
 * Allocates sentence/phrase cues across the actual measured WAV duration of a scene.
 * Designed so a future forced-alignment provider can replace this estimator without touching callers.
 */
export function buildDurationProportionalCues(
  subtitleText: string,
  actualSceneDurationMs: number,
  sceneStartOffsetMs: number,
  startingIndex: number,
  maxWordsPerCue = 7
): SubtitleCue[] {
  const phrases = splitIntoSubtitlePhrases(subtitleText, maxWordsPerCue);
  if (phrases.length === 0 || actualSceneDurationMs <= 0) {
    return [];
  }

  const weights = phrases.map((p) => Math.max(1, p.replace(/\s+/g, '').length));
  const totalWeight = weights.reduce((a, b) => a + b, 0);

  const cues: SubtitleCue[] = [];
  let cursorMs = sceneStartOffsetMs;
  const sceneEndMs = sceneStartOffsetMs + actualSceneDurationMs;

  for (let i = 0; i < phrases.length; i++) {
    const isLast = i === phrases.length - 1;
    const allocatedMs = isLast
      ? Math.max(200, sceneEndMs - cursorMs)
      : Math.max(250, Math.round((weights[i]! / totalWeight) * actualSceneDurationMs));

    const endMs = Math.min(sceneEndMs, cursorMs + allocatedMs);
    cues.push({
      index: startingIndex + i,
      startMs: cursorMs,
      endMs: Math.max(cursorMs + 100, endMs),
      text: phrases[i]!,
    });
    cursorMs = endMs;
  }

  return cues;
}

function formatAssTime(ms: number): string {
  const totalCs = Math.max(0, Math.floor(ms / 10));
  const cs = totalCs % 100;
  const totalSec = Math.floor(totalCs / 100);
  const sec = totalSec % 60;
  const totalMin = Math.floor(totalSec / 60);
  const min = totalMin % 60;
  const hr = Math.floor(totalMin / 60);
  return `${hr}:${String(min).padStart(2, '0')}:${String(sec).padStart(2, '0')}.${String(cs).padStart(2, '0')}`;
}

export interface SceneCalloutCue {
  startMs: number;
  endMs: number;
  text: string;
}

/**
 * Formats SubtitleCue[] (plus optional title/outro and scene callout overlays) into an ASS subtitle file.
 * Supports native 1080x1920 vertical Shorts safe-zone positioning as well as 1920x1080 landscape.
 */
export function formatAssDocument(
  cues: SubtitleCue[],
  options?: {
    introTitle?: string;
    introDurationMs?: number;
    outroText?: string;
    outroStartMs?: number;
    outroDurationMs?: number;
    sceneCallouts?: SceneCalloutCue[];
    aspectRatio?: '9:16' | '16:9';
    safeZone?: ShortsSafeZoneConfig;
  }
): string {
  const isVertical = options?.aspectRatio === '9:16';
  const sz = options?.safeZone ?? DEFAULT_SHORTS_SAFE_ZONE;
  const playResX = isVertical ? sz.canvasWidth : 1920;
  const playResY = isVertical ? sz.canvasHeight : 1080;

  const hasDevanagari = cues.some((c) => /[\u0900-\u097F]/.test(c.text)) ||
    /[\u0900-\u097F]/.test(options?.introTitle ?? '');
  const fontName = hasDevanagari ? 'Nirmala UI' : 'Arial';

  const defaultStyle = isVertical
    ? `Style: Default,${fontName},54,&H00FFFFFF,&H0000FFFF,&H00101010,&H99000000,-1,0,0,0,100,100,0,0,1,4,2,2,${sz.leftMarginPx},${sz.rightMarginPx},${sz.bottomMarginPx + 30},1`
    : `Style: Default,${fontName},54,&H00FFFFFF,&H0000FFFF,&H00101010,&H80000000,-1,0,0,0,100,100,0,0,1,3,1,2,80,80,75,1`;

  const cardTitleStyle = isVertical
    ? `Style: CardTitle,${fontName},60,&H00FFFFFF,&H0000FFFF,&H00101010,&H80000000,-1,0,0,0,100,100,0,0,1,4,2,5,${sz.leftMarginPx},${sz.rightMarginPx},40,1`
    : `Style: CardTitle,${fontName},72,&H00FFFFFF,&H0000FFFF,&H00101010,&H80000000,-1,0,0,0,100,100,0,0,1,4,2,5,120,120,40,1`;

  const calloutStyle = isVertical
    ? `Style: SceneCallout,${fontName},40,&H00FFFFFF,&H0000FFFF,&H00101010,&HB01E3A5F,-1,0,0,0,100,100,0,0,3,14,0,8,${sz.leftMarginPx},${sz.rightMarginPx},${sz.topMarginPx + 20},1`
    : `Style: SceneCallout,${fontName},38,&H00FFFFFF,&H0000FFFF,&H00101010,&HB01E3A5F,-1,0,0,0,100,100,0,0,3,12,0,8,100,100,48,1`;

  const header = [
    '[Script Info]',
    'ScriptType: v4.00+',
    `PlayResX: ${playResX}`,
    `PlayResY: ${playResY}`,
    'WrapStyle: 0',
    '',
    '[V4+ Styles]',
    'Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding',
    defaultStyle,
    cardTitleStyle,
    calloutStyle,
    '',
    '[Events]',
    'Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text',
  ];

  const events: string[] = [];

  if (options?.introTitle && options.introDurationMs && options.introDurationMs > 0) {
    const cleanTitle = options.introTitle.replace(/\r?\n/g, ' ').replace(/[{}]/g, '');
    events.push(
      `Dialogue: 0,${formatAssTime(0)},${formatAssTime(options.introDurationMs)},CardTitle,,0,0,0,,${cleanTitle}`
    );
  }

  for (const callout of options?.sceneCallouts ?? []) {
    const cleanCallout = callout.text.replace(/\r?\n/g, ' ').replace(/[{}]/g, '').trim();
    if (!cleanCallout) continue;
    events.push(
      `Dialogue: 1,${formatAssTime(callout.startMs)},${formatAssTime(callout.endMs)},SceneCallout,,0,0,0,,${cleanCallout}`
    );
  }

  for (const cue of cues) {
    const cleanText = cue.text.replace(/\r?\n/g, ' ').replace(/[{}]/g, '');
    events.push(
      `Dialogue: 0,${formatAssTime(cue.startMs)},${formatAssTime(cue.endMs)},Default,,0,0,0,,${cleanText}`
    );
  }

  if (
    options?.outroText &&
    options.outroStartMs !== undefined &&
    options.outroDurationMs &&
    options.outroDurationMs > 0
  ) {
    const cleanOutro = options.outroText.replace(/\r?\n/g, ' ').replace(/[{}]/g, '');
    events.push(
      `Dialogue: 0,${formatAssTime(options.outroStartMs)},${formatAssTime(options.outroStartMs + options.outroDurationMs)},CardTitle,,0,0,0,,${cleanOutro}`
    );
  }

  return [...header, ...events, ''].join('\n');
}

/**
 * Validates subtitle timestamps are monotonic, non-overlapping, and strictly within audio window.
 */
export function validateSubtitleCues(
  cues: SubtitleCue[],
  narrationStartMs: number,
  totalNarrationAudioMs: number
): { valid: boolean; reason: string } {
  if (cues.length === 0) {
    return { valid: false, reason: 'No subtitle cues generated.' };
  }
  const maxAllowedEndMs = narrationStartMs + totalNarrationAudioMs + 300;
  for (let i = 0; i < cues.length; i++) {
    const cue = cues[i]!;
    if (cue.startMs < narrationStartMs) {
      return { valid: false, reason: `Cue ${cue.index} starts before narration (${cue.startMs}ms < ${narrationStartMs}ms).` };
    }
    if (cue.endMs <= cue.startMs) {
      return { valid: false, reason: `Cue ${cue.index} has non-positive duration.` };
    }
    if (i > 0 && cue.startMs < cues[i - 1]!.endMs) {
      return { valid: false, reason: `Cue ${cue.index} overlaps previous cue.` };
    }
    if (cue.endMs > maxAllowedEndMs) {
      return {
        valid: false,
        reason: `Cue ${cue.index} ends (${cue.endMs}ms) outside audio duration window (${maxAllowedEndMs}ms).`,
      };
    }
  }
  return { valid: true, reason: 'All subtitle cues fit cleanly inside scene audio durations.' };
}
