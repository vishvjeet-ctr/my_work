/**
 * Category-specific Shorts storytelling blueprints and spoken-duration estimator.
 */

export interface CategoryStoryBlueprint {
  categoryKey: string;
  beats: string[];
  editorialGuardrails: string[];
}

export const CATEGORY_STORY_BLUEPRINTS: Record<string, CategoryStoryBlueprint> = {
  technology_ai: {
    categoryKey: 'technology_ai',
    beats: ['Hook (1-3s)', 'What happened / broke', 'How it works under the hood', 'Why it matters in practice'],
    editorialGuardrails: [
      'Explain the concrete mechanism clearly rather than hyping AI.',
      'Cite only verified tools, papers, or benchmarks from research.',
    ],
  },
  politics: {
    categoryKey: 'politics',
    beats: ['Verified development', 'Verified background', 'Why it matters', 'What remains uncertain'],
    editorialGuardrails: [
      'Maintain strictly neutral, non-partisan wording.',
      'Never fabricate quotes or present allegations as established facts.',
      'Explicitly state uncertainty where reporting is still developing.',
    ],
  },
  world_news: {
    categoryKey: 'world_news',
    beats: ['Verified event summary', 'Verified geographic/policy context', 'Impact', 'Open developments'],
    editorialGuardrails: [
      'Distinguish event date from publication date.',
      'Use neutral attribution language for ongoing events.',
    ],
  },
  comedy_memes: {
    categoryKey: 'comedy_memes',
    beats: ['Original relatable setup', 'Escalation beat', 'Sharp punchline & payoff'],
    editorialGuardrails: [
      'Write original observational humor; never copy jokes from other creators.',
      'Do not turn satire or jokes into false factual claims about real people.',
    ],
  },
  entertainment: {
    categoryKey: 'entertainment',
    beats: ['Interesting verified opening', 'Verified development', 'Industry/cultural context', 'Memorable takeaway'],
    editorialGuardrails: [
      'Verify dates, titles, and box-office/release facts against credible sources.',
    ],
  },
  sports: {
    categoryKey: 'sports',
    beats: ['Key development', 'Specific play or verified statistic', 'Match/season context', 'Result or implication'],
    editorialGuardrails: [
      'Only state verified scores, times, records, and player names.',
    ],
  },
  business_startups: {
    categoryKey: 'business_startups',
    beats: ['Strong business hook', 'What changed', 'Financial/strategic impact', 'Practical implication'],
    editorialGuardrails: [
      'Avoid get-rich-quick framing; anchor claims in verified deals, filings, or market shifts.',
    ],
  },
  gaming: {
    categoryKey: 'gaming',
    beats: ['Hook', 'Update/mechanic or industry shift', 'How it affects players/devs', 'Payoff takeaway'],
    editorialGuardrails: [
      'Verify patch details, release dates, and platform specifics.',
    ],
  },
  science_education: {
    categoryKey: 'science_education',
    beats: ['Curiosity hook', 'Verified finding or experiment', 'Simple intuition / analogy', 'Broader implication'],
    editorialGuardrails: [
      'Distinguish early/preprint studies from peer-reviewed consensus.',
    ],
  },
  interesting_facts: {
    categoryKey: 'interesting_facts',
    beats: ['Surprising verified hook', 'Historical/physical evidence', 'How it actually works', 'Closing twist'],
    editorialGuardrails: [
      'Verify dates and origins cleanly; never repeat urban legends as fact.',
    ],
  },
};

export function getCategoryStoryBlueprint(categoryKey?: string): CategoryStoryBlueprint {
  if (categoryKey && CATEGORY_STORY_BLUEPRINTS[categoryKey]) {
    return CATEGORY_STORY_BLUEPRINTS[categoryKey]!;
  }
  return CATEGORY_STORY_BLUEPRINTS.technology_ai!;
}

/**
 * Estimates spoken TTS duration (in seconds) accounting for actual speech rate,
 * natural sentence pauses, and transition cushions (not naive raw word count alone).
 */
export function estimateSpokenDurationSec(
  text: string,
  options: { speakingPaceWpm?: number; sceneTransitionsCount?: number } = {}
): {
  wordCount: number;
  sentenceCount: number;
  estimatedSpeechSec: number;
  pauseSec: number;
  transitionSec: number;
  estimatedTotalSec: number;
} {
  const clean = text.replace(/\s+/g, ' ').trim();
  const words = clean ? clean.split(/\s+/).length : 0;
  const sentences = clean ? clean.split(/[.!?]+/).filter((s) => s.trim().length > 0).length : 0;
  // Kokoro typically voices at ~118-135 WPM depending on punctuation density
  const paceWpm = Math.max(95, Math.min(180, options.speakingPaceWpm ?? 125));
  const estimatedSpeechSec = (words / paceWpm) * 60;
  const pauseSec = Math.max(0, sentences - 1) * 0.25;
  const transitionSec = Math.max(0, options.sceneTransitionsCount ?? 0) * 0.15;
  const estimatedTotalSec = Number((estimatedSpeechSec + pauseSec + transitionSec).toFixed(2));

  return {
    wordCount: words,
    sentenceCount: sentences,
    estimatedSpeechSec: Number(estimatedSpeechSec.toFixed(2)),
    pauseSec: Number(pauseSec.toFixed(2)),
    transitionSec: Number(transitionSec.toFixed(2)),
    estimatedTotalSec,
  };
}
