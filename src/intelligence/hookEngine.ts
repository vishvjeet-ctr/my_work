/**
 * Hook Intelligence Engine — 21 Hook Formulas + 5-Property Heuristic Scoring.
 *
 * Adapted to TypeScript from `skills/yt-script/hooks.json` and `skills/yt-script/hookscore.py`
 * in `youtube-agent-skill` (MIT License, Copyright (c) 2026 Jake Schincariol,
 * https://github.com/Jakeschincariol/youtube-agent-skill).
 *
 * Heuristic notice: Calibrated as an editorial aid (not a prediction or guarantee of views/retention).
 */
import { z } from 'zod';
import { LLMAdapter } from '../adapters/interfaces.js';

export interface HookFormula {
  id: string;
  name: string;
  shape: string;
  failsWhen: string;
  matchPatterns: RegExp[];
}

export const HOOK_FORMULAS: readonly HookFormula[] = [
  {
    id: 'the-statistic',
    name: 'The Statistic',
    shape: 'A number the viewer did not know, stated flat, then the consequence.',
    failsWhen: 'Dies if the number is vague or unverifiable. Cite the source.',
    matchPatterns: [/\b\d+(\.\d+)?\s?%/i, /\b\d+ (out of|in) \d+\b/i, /\b\d{2,}(,\d{3})+\b/i],
  },
  {
    id: 'someone-elses-result',
    name: "Someone Else's Result",
    shape: 'A named subject outcome, then the mechanism.',
    failsWhen: 'Do not invent numbers or omit named sources.',
    matchPatterns: [/\bthis (channel|company|team|creator|system)\b/i, /\bwent from .* to\b/i, /\bin (a|one|two|three|\d+) (week|month|year|day)s?\b/i],
  },
  {
    id: 'the-mistake',
    name: 'The Mistake',
    shape: 'Name the error the viewer is probably making right now.',
    failsWhen: 'Only works if the mistake is common and immediately verifiable.',
    matchPatterns: [/\byou('re| are) (probably |still )?(doing|making|missing)\b/i, /\bthe (mistake|reason) (everyone|most people|nobody)\b/i, /\bstop (doing|using|treating)\b/i],
  },
  {
    id: 'contrarian-flip',
    name: 'Contrarian Flip',
    shape: 'State the accepted advice, then reject it with evidence.',
    failsWhen: 'Needs immediate proof or reads as empty contrarianism.',
    matchPatterns: [/\beveryone (says|thinks|tells you)\b/i, /\bis (actually )?wrong\b/i, /\bnobody (tells|talks about)\b/i],
  },
  {
    id: 'the-reveal',
    name: 'The Reveal',
    shape: 'Promise a specific artifact or breakdown, then show it early.',
    failsWhen: 'Delaying the reveal past the opening leaks retention.',
    matchPatterns: [/\bi('m| am) going to show you\b/i, /\bhere('s| is) (the|exactly|how)\b/i, /\bon screen\b/i],
  },
  {
    id: 'the-superlative',
    name: 'The Superlative',
    shape: 'The single fastest/worst/most revealing case in a category.',
    failsWhen: 'Superlatives must be backed by what they beat.',
    matchPatterns: [/\bthe (best|worst|fastest|easiest|only|biggest)\b/i, /\bnumber one\b/i],
  },
  {
    id: 'the-clock',
    name: 'The Clock',
    shape: 'Bound the payoff cleanly in time.',
    failsWhen: 'The runtime promise must be true.',
    matchPatterns: [/\bin (the next )?\d+ (seconds|minutes|hours)\b/i, /\bby the end of this\b/i, /\bunder \d+\b/i],
  },
  {
    id: 'i-tried-it',
    name: 'I Tried It',
    shape: 'Concrete test or experiment with a stated cost or constraint.',
    failsWhen: 'Only cite tests actually performed or documented.',
    matchPatterns: [/\b(i|we) (tried|spent|tested|ran|measured)\b/i, /\bfor \d+ (days|weeks|months)\b/i],
  },
  {
    id: 'the-question',
    name: 'The Question',
    shape: 'Ask the exact sharp question the viewer cares about.',
    failsWhen: 'Generic rhetorical questions fall flat.',
    matchPatterns: [/^(why|how|what|when|should|can|do|does|is|which)\b/i, /\?\s*$/],
  },
  {
    id: 'the-before-after',
    name: 'Before and After',
    shape: 'Two contrasting states with a crisp turn between them.',
    failsWhen: 'Requires visual contrast.',
    matchPatterns: [/\bbefore\b.*\bafter\b/i, /\bthis was\b.*\bthis is\b/i, /\bused to\b/i],
  },
  {
    id: 'the-teardown',
    name: 'The Teardown',
    shape: 'Take a real event, system, or trend apart in public.',
    failsWhen: 'Specify what was examined instead of hand-waving.',
    matchPatterns: [/\b(broke|break|breaking) (it |this )?down\b/i, /\bteardown\b/i, /\banalys(ed|is|e)\b/i],
  },
  {
    id: 'the-stack',
    name: 'The Stack',
    shape: 'Two distinct pieces combined into one surprising outcome.',
    failsWhen: 'Both elements must genuinely matter.',
    matchPatterns: [/\b\w+ (plus|\+) \w+\b/i, /\bcombine\b/i, /\btogether\b/i],
  },
  {
    id: 'the-warning',
    name: 'The Warning',
    shape: 'A concrete cost or risk the audience is about to hit.',
    failsWhen: 'Exaggerated warnings erode trust.',
    matchPatterns: [/\bdo not\b/i, /\bdon'?t (upload|ship|run|ignore|miss)\b/i, /\bbefore you\b/i],
  },
  {
    id: 'the-list',
    name: 'The List',
    shape: 'A counted set with the exact number in line one.',
    failsWhen: 'Only works if items are truly distinct and concise.',
    matchPatterns: [/^\d+ \w+/i, /\b(here are|these are) \d+\b/i],
  },
  {
    id: 'the-receipt',
    name: 'The Receipt',
    shape: 'Show the concrete evidence or source first, explain second.',
    failsWhen: 'Must reference real evidence, not fabricated proof.',
    matchPatterns: [/\bthis is (the|why|what)\b/i, /\bproof\b/i, /\breport\b/i, /\bdata shows\b/i],
  },
  {
    id: 'the-insider',
    name: 'The Insider',
    shape: 'Detail buried inside an official policy, rule, or system.',
    failsWhen: 'Never claim fake insider access.',
    matchPatterns: [/\b(nobody|almost nobody|most people) (knows?|notices?|checks?|reads?)\b/i, /\bhidden\b/i, /\bburied\b/i],
  },
  {
    id: 'the-impossible',
    name: 'The Impossible Claim',
    shape: 'State a counterintuitive verified fact, then explain how immediately.',
    failsWhen: 'Proof must appear within seconds.',
    matchPatterns: [/\bwithout\b/i, /\bnever\b/i, /\bin one\b/i, /\bzero\b/i],
  },
  {
    id: 'the-comparison',
    name: 'The Comparison',
    shape: 'Two named approaches or rivals, one clear trade-off.',
    failsWhen: 'Must state the real difference clearly.',
    matchPatterns: [/\bvs\.?\b/i, /\bversus\b/i, /\bwhich (one )?(is|wins)\b/i, /\bcompared to\b/i],
  },
  {
    id: 'the-origin',
    name: 'The Origin',
    shape: 'Where a surprising outcome or change actually began.',
    failsWhen: 'Only effective when the origin is non-obvious.',
    matchPatterns: [/\bit all (starts|started)\b/i, /\bthe (real )?reason\b/i, /\bstarted when\b/i],
  },
  {
    id: 'the-deadline',
    name: 'The Deadline',
    shape: 'Something verifiable just changed or takes effect on a real date.',
    failsWhen: 'Date/rule must be verified.',
    matchPatterns: [/\b(today|this week|this month|this year|just)\b/i, /\bis changing\b/i, /\bno longer\b/i, /\bas of\b/i],
  },
  {
    id: 'the-direct-address',
    name: 'The Direct Address',
    shape: 'Call out the exact viewer in the first six words.',
    failsWhen: 'Overly broad callouts weaken urgency.',
    matchPatterns: [/^if you\b/i, /\bfor (anyone|developers|engineers|fans|investors|voters) who\b/i, /\byour \w+\b/i],
  },
] as const;

const FILLER_WORDS = new Set([
  'basically', 'actually', 'literally', 'just', 'really', 'very', 'so', 'kind', 'sort',
  'like', 'guys', 'hey', 'welcome', 'today', 'video', 'subscribe', 'channel',
]);

const VAGUE_WORDS = new Set([
  'amazing', 'incredible', 'insane', 'crazy', 'huge', 'massive', 'game', 'changer',
  'secret', 'powerful', 'ultimate', 'best', 'revolutionary', 'mind', 'blowing', 'unbelievable',
]);

const CONCRETE_RE = /\b(\d[\d,.]*\s?(%|k|m|x|s|h|b)?|\$\d[\d,.]*|\d+\s?(second|minute|hour|day|week|month|year)s?)\b/gi;
const YOU_RE = /\b(you|your|you're|youre|yourself)\b/gi;
const STAKE_RE = /\b(lose|lost|wasting|waste|quit|fail|failed|broke|break|cost|risk|before|stop|never|die|dead|penalty|ban|crash)\b/gi;
const CURIOSITY_RE = /\b(why|how|what|which|until|before|but|nobody|almost|except|reason|turns out)\b/gi;

export interface HookPropertyScores {
  specificity: number;
  address: number;
  stakes: number;
  curiosity: number;
  brevity: number;
}

export interface HookScoreResult {
  hook: string;
  formulaId: string;
  formulaName: string;
  patternHits: number;
  properties: HookPropertyScores;
  verdictScore: number;
  band: 'STRONG' | 'WORKABLE' | 'WEAK';
  weakestProperty: keyof HookPropertyScores;
  improvementHint: string;
  wordCount: number;
  isHeuristicOnly: true;
}

const PROPERTY_FIXES: Record<keyof HookPropertyScores, string> = {
  specificity: 'Replace vague adjectives with a concrete figure, named entity, or date.',
  address: 'Make the stakes directly relevant to the viewer in the first six words.',
  stakes: 'Name the concrete cost, risk, or consequence at stake.',
  curiosity: 'Leave the payoff open rather than resolving the sentence with "because".',
  brevity: 'Tighten to crisp spoken Shorts length (6-18 words for 30s preset).',
};

function tokenizeLower(text: string): string[] {
  return text.toLowerCase().match(/[a-z0-9'%$.]+/g) ?? [];
}

/**
 * Scores a single hook across Specificity, Address, Stakes, Curiosity, and Brevity
 * using `0.6 * mean + 0.4 * min` weakest-link weighting.
 */
export function scoreHook(
  hookText: string,
  options: { format?: 'short' | 'long'; presetDurationSec?: number } = {}
): HookScoreResult {
  const clean = hookText.trim();
  const tokens = tokenizeLower(clean);
  const format = options.format ?? 'short';

  const nums = (clean.match(CONCRETE_RE) ?? []).length;
  const vague = tokens.filter((w) => VAGUE_WORDS.has(w)).length;
  const filler = tokens.filter((w) => FILLER_WORDS.has(w)).length;
  const nonInitialCaps = clean
    .split(/\s+/)
    .slice(1)
    .filter((w) => /^[A-Z]/.test(w)).length;
  const specificity = tokens.length === 0
    ? 0
    : Math.max(0, Math.min(100, 34 + nums * 22 - vague * 16 - filler * 5 + Math.min(18, 6 * nonInitialCaps)));

  const youMatches = (clean.match(YOU_RE) ?? []).length;
  const firstSix = clean.split(/\s+/).slice(0, 6).join(' ');
  const firstSixBonus = YOU_RE.test(firstSix) ? 30 : 0;
  YOU_RE.lastIndex = 0;
  const address = Math.max(0, Math.min(100, 26 + youMatches * 20 + firstSixBonus));

  const stakeMatches = (clean.match(STAKE_RE) ?? []).length;
  const hasConcrete = CONCRETE_RE.test(clean);
  CONCRETE_RE.lastIndex = 0;
  const stakes = Math.max(0, Math.min(100, 22 + stakeMatches * 26 + (hasConcrete ? 14 : 0)));

  const curMatches = (clean.match(CURIOSITY_RE) ?? []).length;
  const endsQuestion = clean.endsWith('?') ? 18 : 0;
  const resolvesEarly = /\b(because|so that|which means)\b/i.test(clean) ? -18 : 0;
  const curiosity = Math.max(0, Math.min(100, 24 + curMatches * 17 + endsQuestion + resolvesEarly));

  const minBand = format === 'short' ? 6 : 9;
  const maxBand = format === 'short' && (options.presetDurationSec ?? 30) <= 35 ? 18 : 24;
  let brevity = 0;
  if (tokens.length > 0) {
    if (tokens.length >= minBand && tokens.length <= maxBand) {
      brevity = 100;
    } else if (tokens.length < minBand) {
      brevity = Math.max(30, 100 - (minBand - tokens.length) * 12);
    } else {
      brevity = Math.max(10, 100 - (tokens.length - maxBand) * 8);
    }
  }

  const properties: HookPropertyScores = { specificity, address, stakes, curiosity, brevity };
  const vals = Object.values(properties);
  const mean = vals.reduce((a, b) => a + b, 0) / vals.length;
  const weakestVal = Math.min(...vals);
  const verdictScore = Math.round(0.6 * mean + 0.4 * weakestVal);

  let matchedFormula: HookFormula | undefined;
  let maxHits = 0;
  for (const formula of HOOK_FORMULAS) {
    const hits = formula.matchPatterns.reduce((acc, re) => acc + (re.test(clean) ? 1 : 0), 0);
    if (hits > maxHits) {
      maxHits = hits;
      matchedFormula = formula;
    }
  }

  const weakestProperty = (Object.keys(properties) as Array<keyof HookPropertyScores>).reduce((minKey, k) =>
    properties[k] < properties[minKey] ? k : minKey
  , 'specificity');

  const band: HookScoreResult['band'] =
    verdictScore >= 72 ? 'STRONG' : verdictScore >= 55 ? 'WORKABLE' : 'WEAK';

  return {
    hook: clean,
    formulaId: matchedFormula?.id ?? 'unclassified',
    formulaName: matchedFormula?.name ?? 'Unclassified',
    patternHits: maxHits,
    properties,
    verdictScore,
    band,
    weakestProperty,
    improvementHint: PROPERTY_FIXES[weakestProperty],
    wordCount: tokens.length,
    isHeuristicOnly: true,
  };
}

const HookCandidatesResponseSchema = z.object({
  hooks: z
    .array(
      z.object({
        formulaId: z.string().min(2),
        hookText: z.string().min(8).transform((s) => s.trim().slice(0, 220)),
        rationale: z.string().min(5).transform((s) => s.trim().slice(0, 240)),
      })
    )
    .min(3)
    .max(6),
});

export interface HookSelectionReport {
  topic: string;
  categoryKey?: string;
  candidates: Array<HookScoreResult & { targetFormulaId: string; rationale: string }>;
  topTwo: Array<HookScoreResult & { targetFormulaId: string; rationale: string }>;
  selectedHook: HookScoreResult & { targetFormulaId: string; rationale: string };
  selectionReason: string;
  isHeuristicOnly: true;
}

/**
 * Generates five distinct opening hooks across the 21 formula patterns, scores them via `scoreHook`,
 * selects the top two for editorial review, and picks the strongest opening hook.
 */
export async function generateAndRankHooks(
  llm: LLMAdapter,
  params: {
    topic: string;
    audience: string;
    categoryKey?: string;
    language?: string;
    targetDurationSec?: number;
    hookIdeaHint?: string;
    wordsToAvoid?: string[];
  }
): Promise<HookSelectionReport> {
  const formulaMenu = HOOK_FORMULAS.map((f) => `${f.id}: ${f.shape}`).join('\n');
  const wordBand = (params.targetDurationSec ?? 30) <= 35 ? '6 to 18 words' : '8 to 22 words';

  const prompt = [
    `Generate FIVE distinct opening hooks for a YouTube Short.`,
    `TOPIC: ${params.topic}`,
    `CATEGORY: ${params.categoryKey ?? 'general'}`,
    `AUDIENCE: ${params.audience}`,
    `LANGUAGE: ${params.language ?? 'en'}`,
    params.hookIdeaHint ? `INITIAL_ANGLE_HINT: ${params.hookIdeaHint}` : '',
    params.wordsToAvoid?.length ? `WORDS_TO_AVOID: ${params.wordsToAvoid.join(', ')}` : '',
    `RULES:`,
    `- Use 5 DIFFERENT formulas from the menu below.`,
    `- Each hook must fit spoken opening delivery inside ${wordBand} (first 1-3 seconds).`,
    `- Address the viewer directly ("you/your") early, name concrete risk/cost/stakes, include specific figures or named entities grounded in the topic, and leave an open curiosity loop (do not resolve with "because").`,
    `- No channel introductions, no "hey guys/welcome", and NO subscribe requests.`,
    `- Never invent statistics, quotes, or claims not grounded in the topic.`,
    `FORMULA_MENU:\n${formulaMenu}`,
    `Return JSON: { "hooks": [{ "formulaId": string, "hookText": string, "rationale": string }] }`,
  ]
    .filter(Boolean)
    .join('\n\n');

  const generated = await llm.generateStructured(prompt, HookCandidatesResponseSchema, {
    systemInstruction: 'You are a senior YouTube Shorts script editor. Output strict JSON only.',
    temperature: 0.65,
    stage: 'hook_engine',
  });

  const scored = generated.hooks.map((h) => {
    const res = scoreHook(h.hookText, {
      format: 'short',
      presetDurationSec: params.targetDurationSec ?? 30,
    });
    return {
      ...res,
      targetFormulaId: h.formulaId,
      rationale: h.rationale,
    };
  });

  scored.sort((a, b) => b.verdictScore - a.verdictScore);
  const topTwo = scored.slice(0, 2);
  const selectedHook = scored[0]!;

  return {
    topic: params.topic,
    categoryKey: params.categoryKey,
    candidates: scored,
    topTwo,
    selectedHook,
    selectionReason: `Selected "${selectedHook.hook}" (heuristic score ${selectedHook.verdictScore}/100, ${selectedHook.band}, matched "${selectedHook.formulaName}") — ${selectedHook.rationale}`,
    isHeuristicOnly: true,
  };
}
