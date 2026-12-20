import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { MockLLMAdapter } from '../src/adapters/mock/mockProviders.js';
import { connectMongo, disconnectMongo } from '../src/db/connection.js';
import { VoiceProfileModel } from '../src/db/models/index.js';
import { generateAndRankHooks, HOOK_FORMULAS, scoreHook } from '../src/intelligence/hookEngine.js';
import { estimateSpokenDurationSec, getCategoryStoryBlueprint } from '../src/intelligence/shortsStorytelling.js';
import { ensureDefaultVoiceProfiles, resolveVoiceProfile } from '../src/intelligence/voiceProfiles.js';
import { generateCategoryShortsScript } from '../src/pipeline/scriptwriter.js';
import { UsageTracker } from '../src/utils/usageTracker.js';

const TEST_MONGO_URI = 'mongodb://127.0.0.1:27017/yt_factory_test?replicaSet=rs0';

describe('Stage 3 — Hook Intelligence, Voice Profiles & Category Shorts Scriptwriter', () => {
  beforeAll(async () => {
    await connectMongo(TEST_MONGO_URI);
  });

  afterAll(async () => {
    await disconnectMongo();
  });

  beforeEach(async () => {
    await VoiceProfileModel.deleteMany({});
  });

  it('ships all 21 hook formulas and separates strong hooks from filler-heavy weak hooks cleanly', () => {
    expect(HOOK_FORMULAS.length).toBe(21);

    const strong = scoreHook('Stop shipping AI queues without database locks or your cloud bill doubles.', {
      format: 'short',
      presetDurationSec: 30,
    });
    const weak = scoreHook('Hey guys welcome back today we are basically going to talk about this amazing game-changer channel.', {
      format: 'short',
      presetDurationSec: 30,
    });

    expect(strong.isHeuristicOnly).toBe(true);
    expect(strong.verdictScore).toBeGreaterThan(weak.verdictScore);
    expect(weak.band).toBe('WEAK');

    // Verify 0.6*mean + 0.4*min formula exactly
    const vals = Object.values(strong.properties);
    const expected = Math.round(0.6 * (vals.reduce((a, b) => a + b, 0) / vals.length) + 0.4 * Math.min(...vals));
    expect(strong.verdictScore).toBe(expected);
  });

  it('generates and ranks 5 hooks, picks top 2, and selects the winner', async () => {
    const llm = new MockLLMAdapter(new UsageTracker(2.0));
    const report = await generateAndRankHooks(llm, {
      topic: 'Why Message Queues Need Idempotent Workers',
      audience: 'backend engineers',
      categoryKey: 'technology_ai',
      targetDurationSec: 30,
    });

    expect(report.candidates.length).toBe(5);
    expect(report.topTwo.length).toBe(2);
    expect(report.selectedHook.verdictScore).toBe(report.topTwo[0]!.verdictScore);
    expect(report.topTwo[0]!.verdictScore).toBeGreaterThanOrEqual(report.topTwo[1]!.verdictScore);
  });

  it('seeds category voice profiles supporting en, hi, and hinglish without personal videos', async () => {
    const profiles = await ensureDefaultVoiceProfiles();
    expect(profiles.length).toBe(6);

    const politicsEn = await resolveVoiceProfile({ categoryKey: 'politics', language: 'en' });
    expect(politicsEn.key).toBe('neutral_news');
    expect(politicsEn.humorLevel).toBe('none');

    const techHinglish = await resolveVoiceProfile({ categoryKey: 'technology_ai', language: 'hinglish' });
    expect(techHinglish.key).toBe('tech_explainer');
    expect(techHinglish.language).toBe('hinglish');

    const comedyHi = await resolveVoiceProfile({ categoryKey: 'comedy_memes', language: 'hi' });
    expect(comedyHi.key).toBe('comedy_narrator');
    expect(comedyHi.language).toBe('hi');

    expect(getCategoryStoryBlueprint('politics').editorialGuardrails.some((g) => /neutral/i.test(g))).toBe(true);
    expect(getCategoryStoryBlueprint('sports').beats).not.toEqual(getCategoryStoryBlueprint('comedy_memes').beats);
  });

  it('estimates spoken runtime with pauses and produces category Shorts scripts', async () => {
    const timing = estimateSpokenDurationSec('Sentence one fails fast. Sentence two fixes the root cause cleanly.', {
      speakingPaceWpm: 125,
      sceneTransitionsCount: 3,
    });
    expect(timing.wordCount).toBe(11);
    expect(timing.sentenceCount).toBe(2);
    expect(timing.pauseSec).toBe(0.25);
    expect(timing.transitionSec).toBe(0.45);
    expect(timing.estimatedTotalSec).toBeGreaterThan(5);

    const llm = new MockLLMAdapter(new UsageTracker(2.0));
    const res = await generateCategoryShortsScript(llm, {
      topic: 'How Database Locks Stop Duplicate Cloud Runs',
      audience: 'developers',
      language: 'en',
      targetDurationSec: 30,
      narrationStyle: 'crisp explainer',
      categoryKey: 'technology_ai',
      aspectRatio: '9:16',
    });

    expect(res.hookReport.candidates.length).toBe(5);
    expect(res.voiceProfile.key).toBe('tech_explainer');
    expect(res.script.categoryKey).toBe('technology_ai');
    expect(res.script.selectedHookFormula).toBeTruthy();
    expect(res.durationEstimate.estimatedTotalSec).toBeGreaterThan(10);
  });
});
