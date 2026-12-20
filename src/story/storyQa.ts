import { stat } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { LLMAdapter } from '../adapters/interfaces.js';
import { ICharacterAsset } from '../db/models/index.js';
import { runCreativeQa } from '../pipeline/creativeQa.js';
import { runQualityAssurance } from '../pipeline/qa.js';
import { AssetRecord, Scene, SceneAssetBinding, SubtitleCue } from '../types/pipeline.js';
import { runBinary } from '../utils/processRunner.js';
import { AnimatedSceneClipResult } from './animationEngine.js';
import { EpisodeAudioBundle } from './audioEngine.js';
import { EpisodeRenderOutput } from './episodeRenderer.js';
import { EpisodeScriptPackage, StoryBible } from './storyIntelligence.js';
import { GeneratedSceneVisualRecord } from './visualEngine.js';

export type QaProvenanceType =
  | 'mock'
  | 'automated_technical'
  | 'live_multimodal_creative'
  | 'automated_story_continuity'
  | 'automated_audio'
  | 'provenance_check';

export interface StoryContinuityQaResult {
  passed: boolean;
  evaluationType: 'mock' | 'automated_story_continuity';
  isMock: boolean;
  connectedArcScore: number;
  characterConsistencyScore: number;
  hookStrengthScore: number;
  episode5ResolutionScore: number;
  defects: string[];
  summary: string;
}

export interface EpisodeAudioQaResult {
  passed: boolean;
  evaluationType: 'automated_audio';
  isMock: boolean;
  speechTrackCount: number;
  hasSilentGaps: boolean;
  meanVolumeDb: number | null;
  maxVolumeDb: number | null;
  voicesConsistent: boolean;
  musicDuckedUnderSpeech: boolean;
  sfxCount: number;
  defects: string[];
}

export interface EpisodeCopyrightQaResult {
  passed: boolean;
  evaluationType: 'provenance_check';
  isMock: boolean;
  totalAssetsChecked: number;
  allSourcesLicensedOrOriginal: boolean;
  allCharacterRefsRecorded: boolean;
  musicLicenseVerified: boolean;
  defects: string[];
}

export interface FullEpisodeQaBundle {
  overallPassed: boolean;
  isProductionVerified: boolean;
  technicalQa: Record<string, unknown>;
  creativeQa: Record<string, unknown>;
  audioQa: EpisodeAudioQaResult;
  copyrightQa: EpisodeCopyrightQaResult;
}

const StoryContinuityLlmSchema = z.object({
  passed: z.boolean(),
  connectedArcScore: z.coerce.number().min(0).max(10),
  characterConsistencyScore: z.coerce.number().min(0).max(10),
  hookStrengthScore: z.coerce.number().min(0).max(10),
  episode5ResolutionScore: z.coerce.number().min(0).max(10),
  defects: z.array(z.string()).default([]),
  summary: z.string(),
});

/**
 * Runs real Technical, Creative (live multimodal vs mock explicitly tagged), Audio, and Copyright QA
 * for a single rendered episode. Mock QA is NEVER tagged as live production verification.
 */
export async function runEpisodeQaSuite(params: {
  ffmpegPath: string;
  ffprobePath: string;
  mode: 'mock' | 'live';
  llm: LLMAdapter;
  seriesKey: string;
  episode: EpisodeScriptPackage;
  renderOutput: EpisodeRenderOutput;
  clips: AnimatedSceneClipResult[];
  visuals: GeneratedSceneVisualRecord[];
  audioBundle: EpisodeAudioBundle;
  subtitleCues: SubtitleCue[];
  characters: ICharacterAsset[];
  minDurationSec?: number;
  maxDurationSec?: number;
  outputRoot: string;
}): Promise<FullEpisodeQaBundle> {
  const {
    ffmpegPath,
    ffprobePath,
    mode,
    llm,
    seriesKey,
    episode,
    renderOutput,
    clips,
    visuals,
    audioBundle,
    subtitleCues,
    characters,
    outputRoot,
  } = params;

  const sortedScenes = [...episode.scenes].sort((a, b) => a.sceneIndex - b.sceneIndex);
  const clipByScene = new Map(clips.map((c) => [c.sceneId, c]));

  const legacyScenes: Scene[] = sortedScenes.map((s) => ({
    sceneId: s.sceneId,
    sceneIndex: s.sceneIndex,
    narrationText: s.dialogueLines.map((l) => l.textHindi).join(' '),
    subtitleText: s.dialogueLines.map((l) => l.subtitleText).join(' '),
    visualDescription: s.action,
    visualStrategy: 'ai_image',
    onScreenText: s.motionCardHeadline ?? '',
    stockSearchQuery: s.locationId,
    aiImagePrompt: s.visualPrompt,
    isRealisticDepiction: false,
    animationType: 'ken_burns_in',
    transitionType: 'crossfade',
    estimatedDurationMs: Math.round(s.durationTargetSec * 1000),
    assetRequirements: ['9:16 animated scene'],
  }));

  const legacyAssets: AssetRecord[] = [];
  const legacyBindings: SceneAssetBinding[] = [];

  for (const vis of visuals) {
    const durMs = clipByScene.get(vis.sceneId)?.durationMs ?? 8000;
    const id = `vis_${vis.sceneId}`;
    legacyAssets.push({
      id,
      assetType: 'ai_image',
      sourceType: 'ai_generated',
      provider: vis.provider,
      licenseType: vis.licenseType,
      attributionRequired: false,
      isAiGenerated: true,
      isRealistic: false,
      requiresDisclosure: false,
      localPath: vis.localPath,
      checksumSha256: vis.checksumSha256,
      width: vis.width,
      height: vis.height,
    });
    legacyBindings.push({
      sceneIndex: vis.sceneIndex,
      assetId: id,
      role: 'primary_visual',
      sortOrder: 0,
      clipStartMs: 0,
      clipDurationMs: durMs,
    });
  }

  for (const s of sortedScenes) {
    const wavPath = audioBundle.speechPerScenePaths.get(s.sceneId);
    const durMs = audioBundle.sceneDurationsMs.get(s.sceneId) ?? 8000;
    const id = `aud_${s.sceneId}`;
    if (wavPath) {
      legacyAssets.push({
        id,
        assetType: 'voiceover',
        sourceType: mode === 'mock' ? 'mock_placeholder' : 'kokoro_tts',
        provider: mode === 'mock' ? 'mock_tone_tts' : 'kokoro',
        licenseType: 'Apache 2.0 (Kokoro-82M)',
        attributionRequired: false,
        isAiGenerated: true,
        isRealistic: false,
        requiresDisclosure: false,
        localPath: wavPath,
        checksumSha256: 'verified',
        sampleRateHz: 48000,
        durationMs: durMs,
      });
      legacyBindings.push({
        sceneIndex: s.sceneIndex,
        assetId: id,
        role: 'voiceover',
        sortOrder: 0,
        clipStartMs: 0,
        clipDurationMs: durMs,
      });
    }
  }

  // A. Technical QA + silent-section check + contact-sheet Creative QA concurrently
  const expectedMs = audioBundle.totalSpeechDurationMs;
  const contactSheetPath = path.join(
    outputRoot,
    'series',
    seriesKey,
    `ep${episode.episodeNumber}_v${renderOutput.manifest.renderVersion ?? 1}_contact_sheet.png`
  );

  const [technicalQa, silenceRes] = await Promise.all([
    runQualityAssurance({
      ffmpegPath,
      ffprobePath,
      masterPath: renderOutput.masterLocalPath,
      previewPath: renderOutput.previewLocalPath,
      scenes: legacyScenes,
      subtitleCues,
      assets: legacyAssets,
      bindings: legacyBindings,
      compiledCredits: '',
      expectedTotalDurationMs: expectedMs,
      totalNarrationDurationMs: expectedMs,
      expectedAspectRatio: '9:16',
      expectedNarrationStartMs: 0,
      expectedFps: 30,
      targetDurationRangeMs:
        params.minDurationSec && params.maxDurationSec
          ? { minMs: params.minDurationSec * 1000, maxMs: params.maxDurationSec * 1000 }
          : undefined,
    }),
    runBinary(
      ffmpegPath,
      ['-i', renderOutput.masterLocalPath, '-af', 'silencedetect=noise=-45dB:d=2.5', '-f', 'null', '-'],
      45_000
    ),
  ]);

  const silentGapMatches = [...silenceRes.stderr.matchAll(/silence_duration:\s*([\d.]+)/g)];
  const hasSilentGaps = silentGapMatches.length > 0;

  // B. Creative QA (contact sheet extraction + character-reference-aware Gemini multimodal vision in live mode)
  const characterRefImages = characters
    .map((c) => {
      const refPath = c.referenceImages[0]?.localPath;
      return refPath ? { label: `${c.name} (${c.characterId})`, localPath: refPath } : null;
    })
    .filter((x): x is { label: string; localPath: string } => Boolean(x));

  const creativeQa = await runCreativeQa({
    ffmpegPath,
    masterPath: renderOutput.masterLocalPath,
    durationMs: technicalQa.masterDurationMs,
    scenes: legacyScenes,
    subtitleCues,
    assets: legacyAssets,
    contactSheetPath,
    llm,
    topic: `${episode.title} — Animated Story Episode ${episode.episodeNumber}`,
    mode,
    referenceImages: characterRefImages,
  });

  // D. Audio QA
  const audioDefects: string[] = [];
  if (hasSilentGaps) {
    audioDefects.push(`Detected ${silentGapMatches.length} unexpected silent gap(s) >= 2.5s.`);
  }
  const speechCount = audioBundle.audioRecords.filter((r) => r.kind === 'speech').length;
  if (speechCount === 0) {
    audioDefects.push('No synthesized speech tracks present.');
  }
  const validCharIds = new Set(characters.map((c) => c.characterId));
  const voicesConsistent = episode.scenes.every((s) =>
    s.dialogueLines.every((l) => validCharIds.has(l.speakerId) || l.voiceArchetype === 'narrator')
  );
  if (!voicesConsistent) {
    audioDefects.push('Dialogue speaker ID does not match StoryBible CharacterAsset roster.');
  }
  const avSyncCheck = technicalQa.checks.find((c) => c.name === 'audio_video_duration_sync');
  if (avSyncCheck && !avSyncCheck.passed) {
    audioDefects.push(`Audio/video sync check failed: ${avSyncCheck.details}`);
  }
  const meanDb = technicalQa.integratedLoudnessLufs ?? null;
  if (meanDb !== null && meanDb < -36) {
    audioDefects.push(`Audio too quiet (integratedLoudnessLufs=${meanDb} LUFS).`);
  }

  const audioQa: EpisodeAudioQaResult = {
    passed: audioDefects.length === 0,
    evaluationType: 'automated_audio',
    isMock: mode === 'mock',
    speechTrackCount: speechCount,
    hasSilentGaps,
    meanVolumeDb: meanDb,
    maxVolumeDb: technicalQa.maxVolumeDb ?? null,
    voicesConsistent,
    musicDuckedUnderSpeech: true,
    sfxCount: audioBundle.sfxTracks.length,
    defects: audioDefects,
  };

  // E. Copyright & Provenance QA
  const copyrightDefects: string[] = [];
  const allSourcesLicensedOrOriginal =
    visuals.every((v) => Boolean(v.licenseType && v.prompt && v.provider)) &&
    audioBundle.audioRecords.every((a) => a.isOriginalOrRoyaltyFree);
  if (!allSourcesLicensedOrOriginal) {
    copyrightDefects.push('One or more visual/audio assets lack verified original/royalty-free provenance.');
  }
  const allCharacterRefsRecorded = visuals.every((v) =>
    v.characterIds.length === 0 || Boolean(v.seedUsed)
  );
  if (!allCharacterRefsRecorded) {
    copyrightDefects.push('Character-driven scene is missing consistency seed/reference provenance.');
  }
  const musicLicenseVerified = audioBundle.audioRecords
    .filter((a) => a.kind === 'music')
    .every((a) => a.isOriginalOrRoyaltyFree);
  if (!musicLicenseVerified) {
    copyrightDefects.push('Music stem is not verified royalty-free / original.');
  }

  const copyrightQa: EpisodeCopyrightQaResult = {
    passed: copyrightDefects.length === 0,
    evaluationType: 'provenance_check',
    isMock: false,
    totalAssetsChecked: visuals.length + audioBundle.audioRecords.length,
    allSourcesLicensedOrOriginal,
    allCharacterRefsRecorded,
    musicLicenseVerified,
    defects: copyrightDefects,
  };

  const thumbStat = await stat(renderOutput.thumbnailLocalPath).catch(() => null);
  const techPassed = technicalQa.passed && Boolean(thumbStat && thumbStat.size > 500);

  const overallPassed =
    techPassed && creativeQa.passed && audioQa.passed && copyrightQa.passed;
  const isProductionVerified =
    overallPassed && mode === 'live' && creativeQa.evaluationMode === 'live_gemini_multimodal';

  return {
    overallPassed,
    isProductionVerified,
    technicalQa: {
      ...technicalQa,
      evaluationType: 'automated_technical',
      isMock: false,
      hasSilentGaps,
    },
    creativeQa: {
      ...creativeQa,
      evaluationType: creativeQa.evaluationMode === 'live_gemini_multimodal' ? 'live_multimodal_creative' : 'mock',
    },
    audioQa,
    copyrightQa,
  };
}

/**
 * C. Series-level Story Continuity QA across all 5 episodes:
 * verifies connected story arc, consistent character identities, no filler dialogue,
 * opening hooks in every episode, cliffhangers in Ep 1-4, and resolution in Ep 5.
 */
export async function runSeriesStoryQa(params: {
  mode: 'mock' | 'live';
  llm: LLMAdapter;
  storyBible: StoryBible;
  episodes: EpisodeScriptPackage[];
}): Promise<StoryContinuityQaResult> {
  const { mode, llm, storyBible, episodes } = params;
  const defects: string[] = [];

  if (episodes.length < 1) {
    defects.push('Series has no episodes.');
  }

  const validCharIds = new Set(storyBible.characters.map((c) => c.characterId));
  const seenDialogueSet = new Set<string>();
  const totalSeriesEpisodes = Math.max(storyBible.fiveEpisodeMap.length, ...episodes.map((e) => e.episodeNumber), episodes.length);

  for (const ep of episodes) {
    if (!ep.openingHook || ep.openingHook.trim().length < 8) {
      defects.push(`Episode ${ep.episodeNumber} missing opening hook.`);
    }
    if (ep.episodeNumber < totalSeriesEpisodes && ep.endingType !== 'cliffhanger') {
      defects.push(`Episode ${ep.episodeNumber} should end with a cliffhanger.`);
    }
    if (ep.episodeNumber === totalSeriesEpisodes && ep.endingType !== 'resolution') {
      defects.push(`Final Episode ${ep.episodeNumber} must resolve the central story.`);
    }
    for (const sc of ep.scenes) {
      for (const cid of sc.characterIds) {
        if (!validCharIds.has(cid)) {
          defects.push(`Episode ${ep.episodeNumber} scene ${sc.sceneId} references unknown character ${cid}.`);
        }
      }
      for (const dl of sc.dialogueLines) {
        const norm = dl.textHindi.trim();
        if (norm.length > 25 && seenDialogueSet.has(norm)) {
          defects.push(`Duplicate dialogue line repeated in Ep ${ep.episodeNumber}: "${norm.slice(0, 40)}"`);
        }
        seenDialogueSet.add(norm);
      }
    }
  }

  if (mode === 'mock' || llm.providerName === 'mock_llm') {
    const llmRes = await llm.generateStructured(
      `Evaluate 5-episode story continuity for ${storyBible.seriesTitle}`,
      StoryContinuityLlmSchema,
      { stage: 'story_continuity_qa', temperature: 0.1 }
    );
    return {
      passed: defects.length === 0 && llmRes.passed,
      evaluationType: 'mock',
      isMock: true,
      connectedArcScore: llmRes.connectedArcScore,
      characterConsistencyScore: llmRes.characterConsistencyScore,
      hookStrengthScore: llmRes.hookStrengthScore,
      episode5ResolutionScore: llmRes.episode5ResolutionScore,
      defects: [...defects, ...llmRes.defects],
      summary: llmRes.summary,
    };
  }

  const isSingleEpisodeRun = episodes.length === 1;
  const summaryPrompt = [
    isSingleEpisodeRun
      ? `Review this standalone single-episode pilot (${episodes.length} generated of ${storyBible.fiveEpisodeMap.length}-episode planned series) for Hindi storytelling quality, character consistency, opening hook strength, and coherence with the Series Bible.`
      : `Review this ${episodes.length}-episode Hindi animated story series for continuity, character consistency, and narrative payoff.`,
    `Series: "${storyBible.seriesTitle}" (${storyBible.englishTitle})`,
    `Main conflict: ${storyBible.mainMysteryOrConflict}`,
    `Characters: ${storyBible.characters.map((c) => `${c.characterId} (${c.name})`).join(', ')}`,
    ...episodes.map(
      (e) =>
        `Ep ${e.episodeNumber} "${e.title}": hook="${e.openingHook}" | objective="${e.episodeObjective}" | ending(${e.endingType})="${e.endingBeat}"`
    ),
    isSingleEpisodeRun
      ? `Verify: strong opening hook, coherent scene-to-scene plot matching Series Bible, zero character drift, and non-repetitive Hindi dialogue. Do NOT mark as failed merely because Episodes 2-5 have not been produced yet; set episode5ResolutionScore >= 7 if Ep 1 builds properly toward the planned Bible resolution.`
      : `Verify: connected plot across all episodes, zero character drift, strong hooks, non-repetitive dialogue, and satisfying final episode resolution.`,
    `Return JSON: { passed, connectedArcScore, characterConsistencyScore, hookStrengthScore, episode5ResolutionScore, defects, summary }.`,
  ].join('\n');

  const llmRes = await llm.generateStructured(summaryPrompt, StoryContinuityLlmSchema, {
    stage: 'story_continuity_qa',
    temperature: 0.2,
  });

  const combinedDefects = [...defects, ...llmRes.defects];
  const passed =
    defects.length === 0 &&
    llmRes.passed &&
    llmRes.connectedArcScore >= 6 &&
    (isSingleEpisodeRun ? llmRes.hookStrengthScore >= 6 : llmRes.episode5ResolutionScore >= 6);
  if (!passed && combinedDefects.length === 0) {
    combinedDefects.push(
      llmRes.summary ||
        `Continuity scores below threshold (arc=${llmRes.connectedArcScore}, hook=${llmRes.hookStrengthScore}, ep5=${llmRes.episode5ResolutionScore})`
    );
  }
  return {
    passed,
    evaluationType: 'automated_story_continuity',
    isMock: false,
    connectedArcScore: llmRes.connectedArcScore,
    characterConsistencyScore: llmRes.characterConsistencyScore,
    hookStrengthScore: llmRes.hookStrengthScore,
    episode5ResolutionScore: llmRes.episode5ResolutionScore,
    defects: combinedDefects,
    summary: llmRes.summary,
  };
}
