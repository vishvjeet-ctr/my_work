/**
 * YouTube Packaging & Title/Cover Linter.
 * Adapted from YouTube Agent Skills `yt-package/title.py`
 * (https://github.com/Jakeschincariol/youtube-agent-skill)
 * Copyright (c) 2026 Jake Schincariol — Licensed under the MIT License.
 */

export interface PackagingIssue {
  code: string;
  message: string;
}

export interface PackagingLintReport {
  title: string;
  thumbnailText: string;
  chars: number;
  score: number;
  issues: PackagingIssue[];
  good: string[];
  desktopTruncated: boolean;
  mobileTruncated: boolean;
}

const DESKTOP_CUT = 60;
const MOBILE_CUT = 40;
const YOUTUBE_HARD_MAX = 100;

const VAGUE_WORDS = new Set([
  'amazing',
  'incredible',
  'insane',
  'crazy',
  'huge',
  'massive',
  'ultimate',
  'best',
  'powerful',
  'secret',
  'revolutionary',
  'mindblowing',
  'epic',
  'perfect',
  'complete',
  'everything',
]);

const STOP_WORDS = new Set([
  'the',
  'a',
  'an',
  'of',
  'for',
  'to',
  'in',
  'on',
  'and',
  'or',
  'is',
  'are',
  'with',
  'your',
  'you',
  'my',
  'i',
  'this',
  'that',
  'it',
  'how',
  'what',
  'why',
]);

function tokenize(text: string): string[] {
  return text.toLowerCase().match(/[a-z0-9']+/g) ?? [];
}

/**
 * Evaluates a title + cover/thumbnail overlay pairing as a combined packaging unit.
 */
export function lintPackaging(title: string, thumbnailText = ''): PackagingLintReport {
  const cleanTitle = title.trim();
  const cleanThumb = thumbnailText.trim();
  const chars = cleanTitle.length;
  const issues: PackagingIssue[] = [];
  const good: string[] = [];

  if (chars > YOUTUBE_HARD_MAX) {
    issues.push({ code: 'length', message: `${chars} chars exceeds YouTube's 100-character limit.` });
  } else if (chars > DESKTOP_CUT) {
    issues.push({ code: 'length', message: `${chars} chars; desktop search truncates near ${DESKTOP_CUT}.` });
  } else {
    good.push(`${chars} chars fits cleanly inside ${DESKTOP_CUT}-char desktop cut.`);
  }

  const mobileTruncated = chars > MOBILE_CUT;
  if (mobileTruncated) {
    const mobileHead = cleanTitle.slice(0, MOBILE_CUT).replace(/\s+\S*$/, '');
    issues.push({
      code: 'mobile',
      message: `Mobile/Shorts feed truncates after "${mobileHead}..." — verify subject appears earlier.`,
    });
  }

  const shoutWords = cleanTitle.split(/\s+/).filter((w) => w.length > 2 && w === w.toUpperCase() && /[A-Z]/.test(w));
  if (shoutWords.length > 2) {
    issues.push({ code: 'shouting', message: `${shoutWords.length} ALL-CAPS words reads as spam (max 2).` });
  } else if (shoutWords.length > 0) {
    good.push(`${shoutWords.length} ALL-CAPS emphasis word(s).`);
  }

  const titleWords = tokenize(cleanTitle);
  const vagueHits = Array.from(new Set(titleWords.filter((w) => VAGUE_WORDS.has(w))));
  if (vagueHits.length > 0) {
    issues.push({
      code: 'vague',
      message: `Replace vague adjectives (${vagueHits.join(', ')}) with specific numbers, names, or outcomes.`,
    });
  }

  const figures = cleanTitle.match(/\d[\d,.]*%?/g) ?? [];
  if (figures.length > 0) {
    good.push(`Carries concrete figure (${figures.slice(0, 3).join(', ')}).`);
  } else {
    issues.push({ code: 'no-number', message: 'No concrete number, metric, or date in title.' });
  }

  if (cleanTitle.endsWith('?')) {
    good.push('Opens a clear question.');
  }

  const frontContentWords = titleWords.slice(0, 3).filter((w) => !STOP_WORDS.has(w));
  if (frontContentWords.length === 0) {
    issues.push({ code: 'front-load', message: 'First 3 words are filler — bring core subject forward.' });
  }

  if (cleanThumb) {
    const titleCore = new Set(titleWords.filter((w) => !STOP_WORDS.has(w)));
    const thumbWords = tokenize(cleanThumb);
    const thumbCore = new Set(thumbWords.filter((w) => !STOP_WORDS.has(w)));
    const shared = [...titleCore].filter((w) => thumbCore.has(w));
    if (shared.length > 0) {
      issues.push({
        code: 'duplicate',
        message: `Thumbnail repeats title words (${shared.join(', ')}) — complement the title instead.`,
      });
    } else {
      good.push('Thumbnail/cover overlay and title carry complementary words.');
    }
    if (thumbWords.length > 4) {
      issues.push({
        code: 'thumb-length',
        message: `${thumbWords.length} words on cover/thumbnail — <= 3-4 words works best at mobile size.`,
      });
    }
  }

  const score = Math.max(0, Math.min(100, 100 - 14 * issues.length + 4 * good.length));
  return {
    title: cleanTitle,
    thumbnailText: cleanThumb,
    chars,
    score,
    issues,
    good,
    desktopTruncated: chars > DESKTOP_CUT,
    mobileTruncated,
  };
}
