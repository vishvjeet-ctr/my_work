import { z } from 'zod';
import { LLMAdapter, SearchAdapter } from '../adapters/interfaces.js';
import { GdeltTrendAdapter } from '../adapters/trends/gdelt.js';
import { HackerNewsTrendAdapter } from '../adapters/trends/hackerNews.js';
import { TrendSignalItem } from '../adapters/trends/interfaces.js';

export const STORY_THEME_DOMAINS = [
  'technology_ai',
  'internet_culture',
  'mystery_supernatural',
  'folklore_fiction',
  'human_emotions',
  'science_fiction',
  'everyday_mystery',
  'seasonal_cultural',
] as const;

export type StoryThemeDomain = (typeof STORY_THEME_DOMAINS)[number];

export interface ThemeSourceEvidence {
  title: string;
  url: string;
  source: string;
  publishedAt?: string;
  retrievedAt: string;
  evidence: string;
  domain: StoryThemeDomain;
}

export const CandidateThemeScoredSchema = z.object({
  candidateId: z.string(),
  domain: z.enum(STORY_THEME_DOMAINS),
  themeTitle: z.string().min(5),
  originalStoryHook: z.string().min(10),
  fictionalSetting: z.string().min(10),
  openingHookStrength: z.coerce.number().min(0).max(100),
  emotionalConnection: z.coerce.number().min(0).max(100),
  fiveEpisodePotential: z.coerce.number().min(0).max(100),
  visualAnimationPotential: z.coerce.number().min(0).max(100),
  originalityScore: z.coerce.number().min(0).max(100),
  audienceRelevance: z.coerce.number().min(0).max(100),
  overallScore: z.coerce.number().min(0).max(100),
  selectionReasoning: z.string().min(10),
  antiCopyVerification: z.string().min(10),
  containsRealPersonAllegation: z.boolean().default(false),
  referencesCopyrightedIp: z.boolean().default(false),
});

export const ThemeSelectionResponseSchema = z.object({
  candidates: z.array(CandidateThemeScoredSchema).min(3),
  selectedCandidateId: z.string(),
  whySelected: z.string().min(15),
  originalitySummary: z.string().min(15),
});

export interface TrendToStorySelectionResult {
  selectedTheme: z.infer<typeof CandidateThemeScoredSchema>;
  whySelected: string;
  originalitySummary: string;
  candidates: Array<z.infer<typeof CandidateThemeScoredSchema>>;
  researchSources: ThemeSourceEvidence[];
  researchTimestamp: Date;
}

const DOMAIN_SEARCH_QUERIES: Array<{ domain: StoryThemeDomain; query: string }> = [
  { domain: 'technology_ai', query: 'AI companion chatbot emotional dependency privacy risk India 2026 news' },
  { domain: 'internet_culture', query: 'deepfake voice video scam India cyber fraud viral alert 2026' },
  { domain: 'mystery_supernatural', query: 'deleted chat history cache browser digital footprint privacy shock' },
  { domain: 'folklore_fiction', query: 'viral smart gadget wearable hidden tracking security scandal 2026' },
  { domain: 'human_emotions', query: 'ISRO space mission milestone India science breakthrough 2026' },
  { domain: 'science_fiction', query: 'AI voice cloning family emergency scam real risk warning' },
  { domain: 'everyday_mystery', query: 'fake job offer QR code UPI cyber fraud India viral warning' },
  { domain: 'seasonal_cultural', query: 'viral heartwarming invention ordinary person science story 2026' },
];

export async function collectCandidateSignals(params: {
  mode: 'mock' | 'live';
  searchAdapter: SearchAdapter;
}): Promise<ThemeSourceEvidence[]> {
  const retrievedAt = new Date().toISOString();
  const evidence: ThemeSourceEvidence[] = [];

  if (params.mode === 'mock') {
    const mockSeeds: Array<{ domain: StoryThemeDomain; title: string; snippet: string; source: string }> = [
      {
        domain: 'technology_ai',
        title: 'Offline AI Memory Chip Found in Old Train Station Locker',
        snippet: 'Rising interest in offline personal AI devices sparks stories about forgotten memories.',
        source: 'mock_tech_radar',
      },
      {
        domain: 'internet_culture',
        title: 'Midnight Voice Note Viral Trend Connects Two Strangers',
        snippet: 'People sharing anonymous audio diaries at midnight creates eerie emotional coincidences.',
        source: 'mock_culture_radar',
      },
      {
        domain: 'mystery_supernatural',
        title: 'Himalayan Fog Bell Heard Only Before Power Outages',
        snippet: 'Listeners love atmospheric small-town anomalies with grounded mystery.',
        source: 'mock_mystery_radar',
      },
      {
        domain: 'folklore_fiction',
        title: 'Ancient Stepwell Echoes That Answer Once Every Monsoon',
        snippet: 'Folklore-inspired architectural mysteries blend heritage and suspense.',
        source: 'mock_folklore_radar',
      },
      {
        domain: 'human_emotions',
        title: 'Retired Postman Delivering Undelivered Letters From 1998',
        snippet: 'Multi-part emotional reunion mysteries generate high retention across episodes.',
        source: 'mock_emotion_radar',
      },
      {
        domain: 'science_fiction',
        title: 'Last Metro Train Arriving Three Minutes Before Departure',
        snippet: 'Compact urban sci-fi mysteries fit 90-second vertical animated episodes.',
        source: 'mock_scifi_radar',
      },
      {
        domain: 'everyday_mystery',
        title: 'Brass Key Hidden Inside Secondhand Brass Tiffin Box',
        snippet: 'Everyday objects concealing personal secrets create relatable hooks.',
        source: 'mock_everyday_radar',
      },
      {
        domain: 'seasonal_cultural',
        title: 'Diwali Lantern That Points Toward a Forgotten Rooftop Workshop',
        snippet: 'Warm seasonal visuals paired with mystery attract Hindi Shorts audiences.',
        source: 'mock_seasonal_radar',
      },
    ];
    for (let i = 0; i < mockSeeds.length; i++) {
      const s = mockSeeds[i]!;
      evidence.push({
        title: s.title,
        url: `https://example.org/trends/${s.domain}/${i + 1}`,
        source: s.source,
        publishedAt: retrievedAt,
        retrievedAt,
        evidence: s.snippet,
        domain: s.domain,
      });
    }
    return evidence;
  }

  // Live mode: gather signals from HackerNews, GDELT, and Tavily across story domains
  const hn = new HackerNewsTrendAdapter(params.mode);
  const gdelt = new GdeltTrendAdapter(params.mode);
  const [hnItems, gdeltItems] = await Promise.all([
    hn
      .discover({ categoryKey: 'technology_ai', query: 'AI deepfake cyber privacy', keywords: ['AI', 'deepfake', 'privacy', 'chatbot'], maxResults: 4 })
      .catch(() => [] as TrendSignalItem[]),
    gdelt
      .discover({ categoryKey: 'science_education', query: 'India technology space viral', keywords: ['India', 'AI', 'ISRO', 'cyber'], maxResults: 4 })
      .catch(() => [] as TrendSignalItem[]),
  ]);

  for (const item of hnItems.slice(0, 2)) {
    evidence.push({
      title: item.title,
      url: item.url,
      source: 'hacker_news',
      publishedAt: item.publishedAt,
      retrievedAt,
      evidence: item.snippet ?? item.title,
      domain: 'technology_ai',
    });
  }
  for (const item of gdeltItems.slice(0, 2)) {
    evidence.push({
      title: item.title,
      url: item.url,
      source: 'gdelt',
      publishedAt: item.publishedAt,
      retrievedAt,
      evidence: item.snippet ?? item.title,
      domain: 'science_fiction',
    });
  }

  for (const q of DOMAIN_SEARCH_QUERIES.slice(0, 6)) {
    try {
      const results = await params.searchAdapter.search(q.query, {
        maxResults: 1,
        depth: 'basic',
        stage: `story_theme_${q.domain}`,
      });
      const top = results[0];
      if (top) {
        evidence.push({
          title: top.title,
          url: top.url,
          source: params.searchAdapter.providerName,
          publishedAt: retrievedAt,
          retrievedAt,
          evidence: top.snippet.slice(0, 240),
          domain: q.domain,
        });
      }
    } catch {
      // Non-fatal; continue gathering from remaining domains
    }
  }

  return evidence.slice(0, 8);
}

/**
 * Scores candidate trend signals across 6 creative dimensions, filters out breaking-news
 * allegations and copyrighted IP, and selects the strongest original story concept.
 */
export async function scoreAndSelectStoryTheme(params: {
  mode: 'mock' | 'live';
  llm: LLMAdapter;
  researchSources: ThemeSourceEvidence[];
  researchTimestamp: Date;
  language?: string;
  avoidThemes?: string[];
}): Promise<TrendToStorySelectionResult> {
  const { researchSources, researchTimestamp } = params;

  if (params.mode === 'mock' || params.llm.providerName === 'mock_llm') {
    const candidates: Array<z.infer<typeof CandidateThemeScoredSchema>> = researchSources.map((src, idx) => {
      const base = 76 + ((idx * 5) % 20);
      const hookScore = idx === 3 ? 95 : base;
      const fiveEpScore = idx === 3 ? 96 : base - 2;
      const visualScore = idx === 3 ? 94 : base + 1;
      const overall = Math.round(
        (hookScore + base + fiveEpScore + visualScore + 92 + 90) / 6
      );
      return {
        candidateId: `cand_${idx + 1}`,
        domain: src.domain,
        themeTitle: src.title,
        originalStoryHook: `Original fictional mystery inspired by ${src.domain.replace(/_/g, ' ')}: ${src.title}`,
        fictionalSetting: 'An atmospheric fictional Indian hill-town and clocktower bazaar during monsoon twilight.',
        openingHookStrength: hookScore,
        emotionalConnection: idx === 3 ? 92 : base,
        fiveEpisodePotential: fiveEpScore,
        visualAnimationPotential: visualScore,
        originalityScore: 94,
        audienceRelevance: 91,
        overallScore: overall,
        selectionReasoning: `Strong serialized mystery arc with vivid animated setting (${src.domain}).`,
        antiCopyVerification: 'Verified 100% original fictional characters, locations, and plot; zero copyrighted IP or real-person allegations.',
        containsRealPersonAllegation: false,
        referencesCopyrightedIp: false,
      };
    });

    const sorted = [...candidates].sort((a, b) => b.overallScore - a.overallScore);
    const chosen = sorted.find(
      (c) =>
        !c.containsRealPersonAllegation &&
        !c.referencesCopyrightedIp &&
        !(params.avoidThemes ?? []).some((a) => a.toLowerCase() === c.themeTitle.toLowerCase())
    ) ?? sorted[0]!;

    return {
      selectedTheme: chosen,
      whySelected: `Selected "${chosen.themeTitle}" (score ${chosen.overallScore}/100) for highest story arc, strong 3s hook (${chosen.openingHookStrength}/100), and rich visual animation potential (${chosen.visualAnimationPotential}/100).`,
      originalitySummary: chosen.antiCopyVerification,
      candidates,
      researchSources,
      researchTimestamp,
    };
  }

  const avoidText = (params.avoidThemes ?? []).length
    ? `Avoid repeating previously covered themes: ${(params.avoidThemes ?? []).join('; ')}`
    : '';

  const prompt = [
    `You are the Story Development Director for an original Hindi Animated YouTube Shorts Studio.`,
    `Research signals collected at ${researchTimestamp.toISOString()}:`,
    ...researchSources.map(
      (s, i) => `${i + 1}. [${s.domain}] "${s.title}" — ${s.evidence} (source: ${s.source})`
    ),
    avoidText,
    ``,
    `Generate and score 8 original, high-tension fictional story theme candidates directly inspired by the REAL retrieved trend signals above.`,
    `STRICT RULES:`,
    `- Ground every candidate in one of the real trending topics/risks from the signals above (modern India / digital age / high personal stakes).`,
    `- FORBIDDEN CLICHES: Do NOT write generic "time loop", "haunted train", "magic key", "glowing lantern", or sleepy folklore tropes.`,
    `- Every winning concept MUST have: (1) an immediate 3-second shock or high-stakes dilemma hook, (2) a sharp 0:25 midpoint betrayal or reversal twist, and (3) a memorable emotional or thriller payoff at 0:45.`,
    `- NEVER turn breaking news into allegations about real living people.`,
    `- NEVER copy existing movies, books, anime, web series, YouTube stories, or copyrighted characters.`,
    `- Build completely original fictional characters, locations, and mysteries tailored for ${params.language ?? 'hi'} vertical animated Shorts.`,
    `- Score each candidate (0-100) on: openingHookStrength, emotionalConnection, fiveEpisodePotential, visualAnimationPotential, originalityScore, audienceRelevance, and overallScore.`,
    `- Select the single strongest eligible candidate (must have containsRealPersonAllegation=false and referencesCopyrightedIp=false).`,
    `Return strict JSON matching this exact structure (do not rename any keys):`,
    `{`,
    `  "candidates": [`,
    `    {`,
    `      "candidateId": "cand_1",`,
    `      "domain": "one of: technology_ai | internet_culture | mystery_supernatural | folklore_fiction | human_emotions | science_fiction | everyday_mystery | seasonal_cultural",`,
    `      "themeTitle": "string (>=5 chars)",`,
    `      "originalStoryHook": "string (>=10 chars)",`,
    `      "fictionalSetting": "string (>=10 chars)",`,
    `      "openingHookStrength": 85,`,
    `      "emotionalConnection": 85,`,
    `      "fiveEpisodePotential": 85,`,
    `      "visualAnimationPotential": 85,`,
    `      "originalityScore": 90,`,
    `      "audienceRelevance": 85,`,
    `      "overallScore": 86,`,
    `      "selectionReasoning": "string (>=10 chars)",`,
    `      "antiCopyVerification": "string (>=10 chars)",`,
    `      "containsRealPersonAllegation": false,`,
    `      "referencesCopyrightedIp": false`,
    `    }`,
    `  ],`,
    `  "selectedCandidateId": "cand_1",`,
    `  "whySelected": "string (>=15 chars)",`,
    `  "originalitySummary": "string (>=15 chars)"`,
    `}`,
  ].join('\n');

  const parsed = await params.llm.generateStructured(prompt, ThemeSelectionResponseSchema, {
    stage: 'story_theme_discovery',
    temperature: 0.65,
  });

  const eligible = parsed.candidates.filter(
    (c) => !c.containsRealPersonAllegation && !c.referencesCopyrightedIp
  );
  const chosen =
    eligible.find((c) => c.candidateId === parsed.selectedCandidateId) ??
    [...eligible].sort((a, b) => b.overallScore - a.overallScore)[0];

  if (!chosen) {
    throw new Error('All candidate story themes failed originality/safety filtering.');
  }

  return {
    selectedTheme: chosen,
    whySelected: parsed.whySelected,
    originalitySummary: parsed.originalitySummary,
    candidates: parsed.candidates,
    researchSources,
    researchTimestamp,
  };
}

/**
 * Collects ~8 candidate themes from trend signals, scores each across 6 creative dimensions,
 * guards against breaking-news allegations & copyrighted IP, and selects the strongest original story concept.
 */
export async function discoverAndSelectStoryTheme(params: {
  mode: 'mock' | 'live';
  llm: LLMAdapter;
  searchAdapter: SearchAdapter;
  language?: string;
  avoidThemes?: string[];
}): Promise<TrendToStorySelectionResult> {
  const researchTimestamp = new Date();
  const researchSources = await collectCandidateSignals({
    mode: params.mode,
    searchAdapter: params.searchAdapter,
  });
  return scoreAndSelectStoryTheme({
    mode: params.mode,
    llm: params.llm,
    researchSources,
    researchTimestamp,
    language: params.language,
    avoidThemes: params.avoidThemes,
  });
}
