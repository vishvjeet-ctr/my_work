import {
  IVoiceProfile,
  SupportedVoiceLanguage,
  VoiceProfileModel,
} from '../db/models/VoiceProfile.js';

export interface VoiceProfileDefinition {
  key: string;
  name: string;
  categoryKeys: string[];
  language: SupportedVoiceLanguage;
  audiencePersona: string;
  tone: string;
  vocabularyNotes: string;
  speakingPaceWpm: number;
  formality: 'casual' | 'balanced' | 'formal';
  humorLevel: 'none' | 'subtle' | 'high';
  wordsToAvoid: string[];
  claimsToAvoid: string[];
  narrationPreferences: string;
  active: boolean;
}

export const DEFAULT_VOICE_PROFILES: VoiceProfileDefinition[] = [
  {
    key: 'tech_explainer',
    name: 'Technology Explainer',
    categoryKeys: ['technology_ai', 'science_education', 'gaming'],
    language: 'en',
    audiencePersona: 'A software engineer or curious builder who wants concrete mechanics in under 30 seconds.',
    tone: 'Direct, crisp, analytical, confident without hype.',
    vocabularyNotes: 'Use plain engineering nouns (queues, gateway, benchmark, latency); avoid marketing buzzwords.',
    speakingPaceWpm: 135,
    formality: 'balanced',
    humorLevel: 'subtle',
    wordsToAvoid: ['unlock', 'game-changer', 'dive in', "let's get into it", 'mind-blowing', 'revolutionary'],
    claimsToAvoid: ['Unverified performance percentages', 'Invented benchmarks', 'Personal production results not cited'],
    narrationPreferences: 'Short declarative sentences (8-16 words), clean pauses between mechanism steps, no greetings.',
    active: true,
  },
  {
    key: 'neutral_news',
    name: 'Neutral News Presenter',
    categoryKeys: ['politics', 'world_news'],
    language: 'en',
    audiencePersona: 'An informed viewer who wants verified facts and context without spin or partisan outrage.',
    tone: 'Calm, measured, neutral, attribution-first journalism.',
    vocabularyNotes: 'Use clear attribution verbs ("announced", "proposed", "reported"); distinguish verified facts from allegations.',
    speakingPaceWpm: 130,
    formality: 'formal',
    humorLevel: 'none',
    wordsToAvoid: ['shocking', 'destroyed', 'slams', 'insane', 'unlock', 'you will not believe'],
    claimsToAvoid: ['Fabricated quotes', 'Unverified causal blame', 'Presenting allegations as proven fact'],
    narrationPreferences: 'State what happened, verified background, why it matters, and what remains uncertain.',
    active: true,
  },
  {
    key: 'comedy_narrator',
    name: 'Comedy & Culture Narrator',
    categoryKeys: ['comedy_memes'],
    language: 'en',
    audiencePersona: 'A sharp internet-native viewer who recognizes everyday absurdity immediately.',
    tone: 'Dry, observational, escalating deadpan timing.',
    vocabularyNotes: 'Conversational phrasing, relatable comparisons, punchy rhythmic setups.',
    speakingPaceWpm: 140,
    formality: 'casual',
    humorLevel: 'high',
    wordsToAvoid: ['hilarious', 'epic fail', 'cringe', "don't forget to subscribe"],
    claimsToAvoid: ['Real defamation', 'Treating satire as verified news', 'Copied jokes from creators'],
    narrationPreferences: 'Setup -> escalation -> clean punchline pause before closing.',
    active: true,
  },
  {
    key: 'sports_commentator',
    name: 'Sports Commentator',
    categoryKeys: ['sports'],
    language: 'en',
    audiencePersona: 'A sports fan who wants the turning point play, exact stat, and stakes fast.',
    tone: 'Energetic, tight, stat-backed play-by-play clarity.',
    vocabularyNotes: 'Concrete scores, standings, minutes, records; keep sentences crisp.',
    speakingPaceWpm: 145,
    formality: 'balanced',
    humorLevel: 'subtle',
    wordsToAvoid: ['unbelievable', 'literally broken', 'goat without context'],
    claimsToAvoid: ['Unverified injury claims', 'Invented match statistics'],
    narrationPreferences: 'Lead with key play or stat, add match context, close with championship/season implication.',
    active: true,
  },
  {
    key: 'entertainment_presenter',
    name: 'Entertainment & Curiosity Presenter',
    categoryKeys: ['entertainment_celebrities', 'entertainment', 'interesting_facts'],
    language: 'en',
    audiencePersona: 'A casual mobile scroller drawn in by a verified cultural or historical surprise.',
    tone: 'Engaging, vivid, conversational storyteller.',
    vocabularyNotes: 'Concrete sensory nouns, named films/creators/events, clear timeline beats.',
    speakingPaceWpm: 135,
    formality: 'casual',
    humorLevel: 'subtle',
    wordsToAvoid: ['mind-blown', 'you wont believe', 'game-changer', 'hey guys'],
    claimsToAvoid: ['Gossip presented as confirmed fact', 'Invented box-office or historical dates'],
    narrationPreferences: 'Open with the intriguing detail, give verified context, land on a memorable takeaway.',
    active: true,
  },
  {
    key: 'business_analyst',
    name: 'Business & Startups Analyst',
    categoryKeys: ['business_startups'],
    language: 'en',
    audiencePersona: 'A founder, operator, or investor tracking strategic market moves.',
    tone: 'Crisp, bottom-line-up-front, numbers-grounded.',
    vocabularyNotes: 'Focus on revenue mechanics, unit economics, market shift, distribution.',
    speakingPaceWpm: 135,
    formality: 'balanced',
    humorLevel: 'none',
    wordsToAvoid: ['hustle', 'crushing it', 'passive income', 'secret hack'],
    claimsToAvoid: ['Invented valuations', 'Guaranteed financial returns'],
    narrationPreferences: 'Hook with what changed, explain business impact, finish with one practical implication.',
    active: true,
  },
];

/**
 * Seeds default voice profiles safely without overwriting custom DB profiles.
 */
export async function ensureDefaultVoiceProfiles(): Promise<IVoiceProfile[]> {
  for (const profile of DEFAULT_VOICE_PROFILES) {
    await VoiceProfileModel.updateOne(
      { key: profile.key },
      { $setOnInsert: profile },
      { upsert: true }
    );
    if (profile.key === 'entertainment_presenter') {
      await VoiceProfileModel.updateOne(
        { key: profile.key },
        { $addToSet: { categoryKeys: 'entertainment_celebrities' } }
      );
    }
  }
  return VoiceProfileModel.find({ active: true }).lean() as unknown as Promise<IVoiceProfile[]>;
}

/**
 * Resolves the best active VoiceProfile for a category/key without requiring personal creator videos.
 */
export async function resolveVoiceProfile(options: {
  voiceProfileKey?: string;
  categoryKey?: string;
  language?: string;
}): Promise<VoiceProfileDefinition> {
  const all = await ensureDefaultVoiceProfiles().catch(() => DEFAULT_VOICE_PROFILES as unknown as IVoiceProfile[]);

  let chosen: VoiceProfileDefinition | undefined;
  if (options.voiceProfileKey) {
    chosen = all.find((p) => p.key === options.voiceProfileKey) as VoiceProfileDefinition | undefined;
  }
  if (!chosen && options.categoryKey) {
    chosen = all.find((p) => p.categoryKeys.includes(options.categoryKey!)) as VoiceProfileDefinition | undefined;
  }
  chosen = chosen ?? DEFAULT_VOICE_PROFILES[0]!;

  const lang = options.language?.toLowerCase();
  if (lang === 'hi' || lang === 'hinglish' || lang === 'en') {
    return { ...chosen, language: lang };
  }
  return chosen;
}
