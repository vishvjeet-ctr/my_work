import {
  CategoryConfigModel,
  DiscoverySourceName,
  ICategoryConfig,
  ICategoryScoringWeights,
} from '../db/models/CategoryConfig.js';

export interface CategorySeedDefinition {
  key: string;
  name: string;
  enabled: boolean;
  sources: DiscoverySourceName[];
  keywords: string[];
  youtubeCategoryId?: string;
  gdeltQuery?: string;
  tavilyQuery?: string;
  geoScope: string;
  language: string;
  priority: number;
  scoringWeights: ICategoryScoringWeights;
  refreshIntervalMinutes: number;
  cooldownHours: number;
  sensitivePolicy: boolean;
  approvalRequired: boolean;
}

const DEFAULT_WEIGHTS: ICategoryScoringWeights = {
  freshness: 0.20,
  growthVelocity: 0.10,
  crossSourceConfirmation: 0.15,
  sourceReliability: 0.15,
  audienceRelevance: 0.15,
  engagementSignals: 0.10,
  competition: 0.05,
  shortsPotential: 0.10,
};

const BREAKING_WEIGHTS: ICategoryScoringWeights = {
  freshness: 0.25,
  growthVelocity: 0.10,
  crossSourceConfirmation: 0.20,
  sourceReliability: 0.20,
  audienceRelevance: 0.10,
  engagementSignals: 0.05,
  competition: 0.05,
  shortsPotential: 0.05,
};

export const DEFAULT_CATEGORIES: CategorySeedDefinition[] = [
  {
    key: 'politics',
    name: 'Politics',
    enabled: true,
    sources: ['gdelt', 'tavily', 'youtube'],
    keywords: ['election', 'policy', 'legislation', 'parliament', 'congress', 'government', 'regulation'],
    youtubeCategoryId: '25',
    gdeltQuery: '(government OR election OR legislation OR parliament OR policy) sourcelang:english',
    tavilyQuery: 'major political policy developments legislation today',
    geoScope: 'US',
    language: 'en',
    priority: 7,
    scoringWeights: BREAKING_WEIGHTS,
    refreshIntervalMinutes: 90,
    cooldownHours: 48,
    sensitivePolicy: true,
    approvalRequired: true,
  },
  {
    key: 'technology_ai',
    name: 'Technology and AI',
    enabled: true,
    sources: ['hacker_news', 'youtube', 'tavily', 'gdelt'],
    keywords: ['ai', 'llm', 'agent', 'software', 'chip', 'cloud', 'open source', 'security', 'model', 'rust', 'typescript'],
    youtubeCategoryId: '28',
    gdeltQuery: '(artificial intelligence OR software OR cybersecurity OR semiconductor) sourcelang:english',
    tavilyQuery: 'emerging AI engineering developer tools breakthroughs 2026',
    geoScope: 'US',
    language: 'en',
    priority: 10,
    scoringWeights: DEFAULT_WEIGHTS,
    refreshIntervalMinutes: 60,
    cooldownHours: 48,
    sensitivePolicy: false,
    approvalRequired: false,
  },
  {
    key: 'comedy_memes',
    name: 'Comedy and Memes',
    enabled: true,
    sources: ['youtube', 'tavily'],
    keywords: ['internet culture', 'meme', 'satire', 'comedy', 'viral trend', 'developer humor'],
    youtubeCategoryId: '23',
    tavilyQuery: 'viral internet culture meme trends comedy discussion this week',
    geoScope: 'US',
    language: 'en',
    priority: 6,
    scoringWeights: {
      ...DEFAULT_WEIGHTS,
      freshness: 0.20,
      engagementSignals: 0.20,
      shortsPotential: 0.20,
      sourceReliability: 0.05,
      crossSourceConfirmation: 0.10,
    },
    refreshIntervalMinutes: 120,
    cooldownHours: 48,
    sensitivePolicy: false,
    approvalRequired: false,
  },
  {
    key: 'entertainment',
    name: 'Entertainment and Celebrities',
    enabled: true,
    sources: ['gdelt', 'youtube', 'tavily'],
    keywords: ['film', 'movie', 'music', 'streaming', 'box office', 'festival', 'series'],
    youtubeCategoryId: '24',
    gdeltQuery: '(film OR movie OR music OR streaming OR box office) sourcelang:english',
    tavilyQuery: 'verified entertainment film streaming news developments',
    geoScope: 'US',
    language: 'en',
    priority: 7,
    scoringWeights: DEFAULT_WEIGHTS,
    refreshIntervalMinutes: 120,
    cooldownHours: 48,
    sensitivePolicy: false,
    approvalRequired: false,
  },
  {
    key: 'sports',
    name: 'Sports',
    enabled: true,
    sources: ['gdelt', 'youtube', 'tavily'],
    keywords: ['cricket', 'football', 'nba', 'f1', 'championship', 'tournament', 'record', 'match'],
    youtubeCategoryId: '17',
    gdeltQuery: '(championship OR tournament OR world cup OR formula 1 OR cricket OR nba) sourcelang:english',
    tavilyQuery: 'major sports championship records results highlights this week',
    geoScope: 'US',
    language: 'en',
    priority: 8,
    scoringWeights: BREAKING_WEIGHTS,
    refreshIntervalMinutes: 90,
    cooldownHours: 36,
    sensitivePolicy: false,
    approvalRequired: false,
  },
  {
    key: 'business_startups',
    name: 'Business and Startups',
    enabled: true,
    sources: ['hacker_news', 'gdelt', 'tavily', 'youtube'],
    keywords: ['startup', 'funding', 'acquisition', 'ipo', 'saas', 'revenue', 'market', 'layoffs', 'economy'],
    youtubeCategoryId: '28',
    gdeltQuery: '(startup OR acquisition OR fintech OR market OR economy) sourcelang:english',
    tavilyQuery: 'startup business technology market shifts case studies',
    geoScope: 'US',
    language: 'en',
    priority: 9,
    scoringWeights: DEFAULT_WEIGHTS,
    refreshIntervalMinutes: 120,
    cooldownHours: 48,
    sensitivePolicy: false,
    approvalRequired: false,
  },
  {
    key: 'world_news',
    name: 'World News',
    enabled: true,
    sources: ['gdelt', 'tavily', 'youtube'],
    keywords: ['international', 'diplomacy', 'climate', 'trade', 'energy', 'summit', 'global'],
    youtubeCategoryId: '25',
    gdeltQuery: '(international summit OR global trade OR diplomacy OR energy crisis) sourcelang:english',
    tavilyQuery: 'major verified world news developments geopolitics trade',
    geoScope: 'GLOBAL',
    language: 'en',
    priority: 7,
    scoringWeights: BREAKING_WEIGHTS,
    refreshIntervalMinutes: 90,
    cooldownHours: 48,
    sensitivePolicy: true,
    approvalRequired: true,
  },
  {
    key: 'gaming',
    name: 'Gaming',
    enabled: true,
    sources: ['youtube', 'hacker_news', 'tavily'],
    keywords: ['game', 'steam', 'esports', 'engine', 'console', 'indie game', 'patch', 'release'],
    youtubeCategoryId: '20',
    tavilyQuery: 'major gaming releases engine updates indie hits esports news',
    geoScope: 'US',
    language: 'en',
    priority: 7,
    scoringWeights: DEFAULT_WEIGHTS,
    refreshIntervalMinutes: 120,
    cooldownHours: 48,
    sensitivePolicy: false,
    approvalRequired: false,
  },
  {
    key: 'science_education',
    name: 'Science and Education',
    enabled: true,
    sources: ['gdelt', 'hacker_news', 'youtube', 'tavily'],
    keywords: ['space', 'nasa', 'physics', 'biology', 'medicine', 'research', 'discovery', 'study'],
    youtubeCategoryId: '27',
    gdeltQuery: '(nasa OR scientific study OR breakthrough OR physics OR medicine) sourcelang:english',
    tavilyQuery: 'peer reviewed science breakthroughs space discoveries 2026',
    geoScope: 'GLOBAL',
    language: 'en',
    priority: 8,
    scoringWeights: DEFAULT_WEIGHTS,
    refreshIntervalMinutes: 180,
    cooldownHours: 72,
    sensitivePolicy: false,
    approvalRequired: false,
  },
  {
    key: 'interesting_facts',
    name: 'Interesting Facts and Discoveries',
    enabled: true,
    sources: ['tavily', 'youtube', 'gdelt'],
    keywords: ['history', 'archaeology', 'engineering marvel', 'origin', 'discovery', 'unusual fact'],
    youtubeCategoryId: '27',
    gdeltQuery: '(archaeology OR ancient discovery OR engineering marvel) sourcelang:english',
    tavilyQuery: 'surprising verified historical scientific discoveries engineering facts',
    geoScope: 'GLOBAL',
    language: 'en',
    priority: 6,
    scoringWeights: {
      ...DEFAULT_WEIGHTS,
      freshness: 0.10,
      shortsPotential: 0.20,
      audienceRelevance: 0.20,
    },
    refreshIntervalMinutes: 240,
    cooldownHours: 96,
    sensitivePolicy: false,
    approvalRequired: false,
  },
];

/**
 * Seeds default multi-category configurations without overwriting operator-customized fields.
 */
export async function ensureDefaultCategories(): Promise<ICategoryConfig[]> {
  for (const cat of DEFAULT_CATEGORIES) {
    await CategoryConfigModel.updateOne(
      { key: cat.key },
      { $setOnInsert: cat },
      { upsert: true }
    );
  }
  return CategoryConfigModel.find({}).sort({ priority: -1, key: 1 });
}
