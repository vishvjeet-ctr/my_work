import { LLMAdapter } from '../adapters/interfaces.js';
import { generateAndRankHooks, HookSelectionReport } from '../intelligence/hookEngine.js';
import {
  estimateSpokenDurationSec,
  getCategoryStoryBlueprint,
} from '../intelligence/shortsStorytelling.js';
import { resolveVoiceProfile, VoiceProfileDefinition } from '../intelligence/voiceProfiles.js';
import { PriorVideoLearningsContext } from '../research/videoMemory.js';
import { ScriptDocument, ScriptDocumentSchema, TopicInput } from '../types/pipeline.js';

export interface ScriptEnhancementContext {
  researchBrief?: Record<string, unknown>;
  priorLearnings?: PriorVideoLearningsContext;
}

export interface CategoryShortsScriptResult {
  script: ScriptDocument;
  hookReport: HookSelectionReport;
  voiceProfile: VoiceProfileDefinition;
  durationEstimate: ReturnType<typeof estimateSpokenDurationSec>;
}

/**
 * Generates or revises a structured YouTube script grounded in the topic brief,
 * competitor YouTube gaps, and learnings distilled from prior videos.
 */
export async function generateScript(
  llm: LLMAdapter,
  input: TopicInput,
  revisionInstructions?: string,
  previousScript?: ScriptDocument,
  enhancement?: ScriptEnhancementContext
): Promise<ScriptDocument> {
  const isShort = input.targetDurationSec <= 60 || input.aspectRatio === '9:16';
  const narrationBudgetSec = isShort ? input.targetDurationSec : Math.max(15, input.targetDurationSec - 4);
  const targetWords = Math.round((narrationBudgetSec / 60) * 125);
  const minShortWords = Math.max(30, targetWords - 10);
  const maxShortWords = Math.max(46, targetWords + 8);
  const shortDurationRule =
    input.targetDurationSec <= 45
      ? `- STRICT SHORT-VIDEO LENGTH: Keep total fullNarrationText STRICTLY between ${minShortWords} and ${maxShortWords} words total (1 short chapter only; 1 short sentence each for hook, introduction, chapter, conclusion, cta) so spoken audio is ~${Math.max(15, narrationBudgetSec - 2)}-${narrationBudgetSec + 2}s.`
      : '';

  const briefNote = enhancement?.researchBrief
    ? `COMPETITOR_AND_TREND_BRIEF (fill gaps competitors missed):\n${JSON.stringify(enhancement.researchBrief)}`
    : '';
  const learningsNote =
    enhancement?.priorLearnings &&
    (enhancement.priorLearnings.recommendedImprovements.length > 0 ||
      enhancement.priorLearnings.recentSummaries.length > 0)
      ? `LEARNINGS_FROM_PRIOR_VIDEOS (apply these to beat our previous videos):\n${JSON.stringify({
          recommendedImprovements: enhancement.priorLearnings.recommendedImprovements,
          recentTitles: enhancement.priorLearnings.recentSummaries.map((s) => ({
            title: s.workingTitle,
            qaPassed: s.qaPassed,
            improvements: s.improvements,
            operatorFeedback: s.operatorFeedback,
          })),
        })}`
      : '';

  const prompt =
    revisionInstructions && previousScript
      ? [
          `Revise the following YouTube script to resolve every issue below without inventing unsupported citations or statistics.`,
          `REVISION_INSTRUCTIONS: ${revisionInstructions}`,
          `PREVIOUS_SCRIPT_JSON: ${JSON.stringify(previousScript)}`,
          `Ensure fullNarrationText equals hook + introduction + chapters[].narration + conclusion + cta joined cleanly with spaces.`,
        ].join('\n\n')
      : [
          `Write an original, natural-sounding YouTube video script for spoken narration.`,
          `TOPIC: ${input.topic}`,
          input.goal ? `GOAL: ${input.goal}` : '',
          `LANGUAGE: ${input.language}`,
          `TARGET_DURATION_SEC: ${input.targetDurationSec} (~${targetWords} spoken words)`,
          `NARRATION_STYLE: ${input.narrationStyle}`,
          `AUDIENCE: ${input.audience}`,
          briefNote,
          learningsNote,
          `Requirements:`,
          shortDurationRule,
          `- Open immediately with a high-stakes concrete hook (zero generic "welcome/in today's video" filler).`,
          `- Clear introduction, main chapters with natural transitions and concrete examples, conclusion, and call to action.`,
          `- Explicitly deliver insights or depth missing from related YouTube videos when COMPETITOR_AND_TREND_BRIEF is present.`,
          `- Do not invent statistics or citations.`,
          `- fullNarrationText must equal hook + introduction + chapters[].narration + conclusion + cta joined cleanly.`,
          `Return JSON with keys: workingTitle, descriptionSummary, tags (3-15 strings), hook, introduction, chapters ([{title, narration, transitionNote, keyClaims}]), conclusion, cta, fullNarrationText.`,
        ]
          .filter(Boolean)
          .join('\n');

  return llm.generateStructured(prompt, ScriptDocumentSchema, {
    systemInstruction: 'You are a senior documentary YouTube scriptwriter. Output strict JSON only.',
    temperature: 0.5,
    stage: 'scriptwriter',
    isRetry: Boolean(revisionInstructions),
  });
}

/**
 * Stage 3 Shorts-first pipeline:
 * 1) Resolves category VoiceProfile (EN/HI/Hinglish) & storytelling blueprint
 * 2) Generates & scores 5 opening hooks (21 formulas), picks top 2 and winner
 * 3) Writes category-specific script around the winning hook with beat & motion directions
 * 4) Validates estimated spoken runtime against target preset and trims/expands naturally if off-target
 */
export async function generateCategoryShortsScript(
  llm: LLMAdapter,
  input: TopicInput,
  enhancement?: ScriptEnhancementContext
): Promise<CategoryShortsScriptResult> {
  const categoryKey =
    input.categoryKey ??
    ((enhancement?.researchBrief?.categoryKey as string | undefined) || 'technology_ai');

  const voiceProfile = await resolveVoiceProfile({
    voiceProfileKey: input.voiceProfileKey,
    categoryKey,
    language: input.language,
  });
  const blueprint = getCategoryStoryBlueprint(categoryKey);

  const hookIdeaHint = enhancement?.researchBrief?.hookIdea as string | undefined;
  const hookReport = await generateAndRankHooks(llm, {
    topic: input.topic,
    audience: input.audience || voiceProfile.audiencePersona,
    categoryKey,
    language: voiceProfile.language,
    targetDurationSec: input.targetDurationSec,
    hookIdeaHint,
    wordsToAvoid: voiceProfile.wordsToAvoid,
  });

  const targetWords = Math.round((input.targetDurationSec / 60) * voiceProfile.speakingPaceWpm);
  const sourceUrls = (enhancement?.researchBrief?.sourceUrls as string[] | undefined) ?? [];
  const languageDirective =
    voiceProfile.language === 'hi'
      ? 'Write natural spoken Hindi in Devanagari (concise broadcast clarity).'
      : voiceProfile.language === 'hinglish'
        ? 'Write natural conversational Hinglish (Latin script, clear Indian tech/creator cadence).'
        : 'Write crisp, natural spoken English.';

  const buildShortsPrompt = (extraNote?: string) =>
    [
      `Write an original YouTube Shorts script structured strictly for ${categoryKey} storytelling.`,
      `TOPIC: ${input.topic}`,
      input.goal ? `ANGLE/GOAL: ${input.goal}` : '',
      `TARGET_PRESET_DURATION_SEC: ${input.targetDurationSec} (~${targetWords} total spoken words)`,
      `WINNING_HOOK (use this exact concept as the opening hook at 0:00): "${hookReport.selectedHook.hook}"`,
      `HOOK_FORMULA_USED: ${hookReport.selectedHook.formulaName} — ${hookReport.selectionReason}`,
      `STORYTELLING_BEATS_FOR_CATEGORY:\n- ${blueprint.beats.join('\n- ')}`,
      `CATEGORY_EDITORIAL_GUARDRAILS:\n- ${blueprint.editorialGuardrails.join('\n- ')}`,
      `VOICE_PROFILE (${voiceProfile.name}):`,
      `- Audience persona: ${voiceProfile.audiencePersona}`,
      `- Tone: ${voiceProfile.tone} (formality=${voiceProfile.formality}, humor=${voiceProfile.humorLevel})`,
      `- Words to avoid: ${voiceProfile.wordsToAvoid.join(', ')}`,
      `- Claims to avoid: ${voiceProfile.claimsToAvoid.join(', ')}`,
      `- Language instruction: ${languageDirective}`,
      sourceUrls.length > 0 ? `GROUNDED_SOURCES: ${sourceUrls.slice(0, 5).join(', ')}` : '',
      enhancement?.priorLearnings?.recommendedImprovements?.length
        ? `PRIOR_VIDEO_LEARNINGS: ${enhancement.priorLearnings.recommendedImprovements.join(' | ')}`
        : '',
      typeof enhancement?.researchBrief?.revisionInstructions === 'string' &&
      enhancement.researchBrief.revisionInstructions.trim()
        ? `OPERATOR_REVISION_INSTRUCTIONS (apply strictly): ${enhancement.researchBrief.revisionInstructions}`
        : '',
      extraNote ?? '',
      `REQUIREMENTS:`,
      `- Open fullNarrationText with the exact WINNING_HOOK, followed smoothly by the body beats without repeating the hook sentence inside chapters[].`,
      `- Total fullNarrationText must stay strictly close to ${targetWords} words (spoken naturally in ~${input.targetDurationSec}s, zero channel intros, zero "hey guys", zero early subscribe requests).`,
      `- Do not fabricate facts, quotes, or statistics.`,
      `- Return JSON with: workingTitle, descriptionSummary, tags (3-12 strings), hook, introduction, chapters ([{title, narration, transitionNote, keyClaims}]), conclusion, cta, fullNarrationText, selectedHookFormula, titleOptions (3 concise mobile-readable titles <=55 chars), coverBrief, hashtags (2-5 tags), sourceReferences (grounded URLs), beatDirections ([{beatName, spokenLine, onScreenDirection, motionDirection}]).`,
    ]
      .filter(Boolean)
      .join('\n\n');

  let script = await llm.generateStructured(buildShortsPrompt(), ScriptDocumentSchema, {
    systemInstruction:
      'You are an editorial YouTube Shorts scriptwriter and director. Output strict JSON only.',
    temperature: 0.45,
    stage: 'scriptwriter',
  });

  let durationEstimate = estimateSpokenDurationSec(script.fullNarrationText, {
    speakingPaceWpm: voiceProfile.speakingPaceWpm,
    sceneTransitionsCount: Math.max(2, script.beatDirections?.length ?? 3),
  });

  // Natural runtime calibration pass when live duration drifts > 20% from target preset
  const maxAllowedSec = input.targetDurationSec + Math.max(3, input.targetDurationSec * 0.12);
  const minAllowedSec = Math.max(11, input.targetDurationSec - Math.max(4, input.targetDurationSec * 0.18));
  if (
    llm.providerName !== 'mock_llm' &&
    (durationEstimate.estimatedTotalSec > maxAllowedSec || durationEstimate.estimatedTotalSec < minAllowedSec)
  ) {
    const direction =
      durationEstimate.estimatedTotalSec > maxAllowedSec
        ? `TRIM NATURALLY: Current draft estimates ${durationEstimate.estimatedTotalSec}s (${durationEstimate.wordCount} words). Tighten sentences naturally down to ~${targetWords} words so total spoken time fits ${input.targetDurationSec}s without cutting sentences mid-thought.`
        : `EXPAND NATURALLY: Current draft estimates ${durationEstimate.estimatedTotalSec}s (${durationEstimate.wordCount} words). Add one concrete detail so spoken time fits ~${input.targetDurationSec}s (~${targetWords} words).`;

    script = await generateScript(llm, input, direction, script, enhancement);
    durationEstimate = estimateSpokenDurationSec(script.fullNarrationText, {
      speakingPaceWpm: voiceProfile.speakingPaceWpm,
      sceneTransitionsCount: Math.max(2, script.beatDirections?.length ?? 3),
    });
  }

  const enrichedScript: ScriptDocument = {
    ...script,
    selectedHookFormula: script.selectedHookFormula ?? hookReport.selectedHook.formulaName,
    estimatedDurationSec: durationEstimate.estimatedTotalSec,
    voiceProfileKey: voiceProfile.key,
    categoryKey,
    sourceReferences: script.sourceReferences?.length ? script.sourceReferences : sourceUrls,
  };

  return {
    script: enrichedScript,
    hookReport,
    voiceProfile,
    durationEstimate,
  };
}
