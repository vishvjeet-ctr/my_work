import { LLMAdapter, TTSAdapter } from '../adapters/interfaces.js';
import { ScriptDocument, TopicInput } from '../types/pipeline.js';
import { generateScript, ScriptEnhancementContext } from './scriptwriter.js';

export interface DurationBudgetEvaluation {
  targetPresetSec: number;
  minTargetMs: number;
  maxTargetMs: number;
  measuredNarrationMs: number;
  overheadMs: number;
  projectedTotalMs: number;
  withinWindow: boolean;
  overshootMs: number;
  undershootMs: number;
}

/**
 * Evaluates actual measured TTS narration + transition overhead against Shorts duration presets.
 * For the 30s pilot preset, enforces the 27-33s (27,000-33,000 ms) compliance window.
 */
export function evaluateShortsDurationWindow(
  measuredNarrationMs: number,
  targetPresetSec: number,
  overheadMs = 0,
  customBounds?: { minMs: number; maxMs: number }
): DurationBudgetEvaluation {
  const projectedTotalMs = Math.max(0, Math.round(measuredNarrationMs + overheadMs));
  const minTargetMs =
    customBounds?.minMs ??
    (targetPresetSec === 30 ? 27_000 : Math.max(10_000, targetPresetSec * 1000 - 3000));
  const maxTargetMs =
    customBounds?.maxMs ??
    (targetPresetSec === 30 ? 33_000 : targetPresetSec * 1000 + 3000);

  const withinWindow = projectedTotalMs >= minTargetMs && projectedTotalMs <= maxTargetMs;
  const overshootMs = Math.max(0, projectedTotalMs - maxTargetMs);
  const undershootMs = Math.max(0, minTargetMs - projectedTotalMs);

  return {
    targetPresetSec,
    minTargetMs,
    maxTargetMs,
    measuredNarrationMs,
    overheadMs,
    projectedTotalMs,
    withinWindow,
    overshootMs,
    undershootMs,
  };
}

/**
 * Iterative duration controller:
 * 1) Synthesizes script narration with Kokoro (actual WAV duration, not word-count guesses)
 * 2) Compares total timeline duration against the target Shorts window
 * 3) Naturally revises the script (never cutting audio mid-word or speeding unnaturally) if outside bounds
 * 4) Re-measures narration before allowing final rendering.
 */
export async function calibrateShortsScriptDuration(params: {
  llm: LLMAdapter;
  tts: TTSAdapter;
  topicInput: TopicInput;
  initialScript: ScriptDocument;
  voice: string;
  overheadMs?: number;
  maxRevisions?: number;
  enhancement?: ScriptEnhancementContext;
}): Promise<{
  finalScript: ScriptDocument;
  evaluation: DurationBudgetEvaluation;
  lastAudioBuffer: Buffer;
  revisionCount: number;
}> {
  const {
    llm,
    tts,
    topicInput,
    initialScript,
    voice,
    overheadMs = 0,
    maxRevisions = 2,
    enhancement,
  } = params;

  let currentScript = initialScript;
  let revisionCount = 0;

  const rawBounds =
    topicInput.targetDurationSec === 30
      ? { minMs: 29_000, maxMs: 31_000 }
      : undefined;

  let ttsOut = await tts.synthesizeText(currentScript.fullNarrationText, {
    voice,
    stage: 'duration_calibration_tts',
    isRetry: false,
  });
  let evaluation = evaluateShortsDurationWindow(
    ttsOut.durationMs,
    topicInput.targetDurationSec,
    overheadMs,
    rawBounds
  );

  while (!evaluation.withinWindow && revisionCount < maxRevisions && llm.providerName !== 'mock_llm') {
    revisionCount++;
    const currentSec = (evaluation.projectedTotalMs / 1000).toFixed(1);
    const minSec = (evaluation.minTargetMs / 1000).toFixed(0);
    const maxSec = (evaluation.maxTargetMs / 1000).toFixed(0);
    const currentWords = currentScript.fullNarrationText.trim().split(/\s+/).length;
    const scaleFactor = topicInput.targetDurationSec / Math.max(5, evaluation.projectedTotalMs / 1000);
    const suggestedWords = Math.max(25, Math.round(currentWords * scaleFactor));

    const instruction =
      evaluation.overshootMs > 0
        ? `Actual Kokoro voiceover measured ${currentSec}s (${currentWords} words), exceeding ${minSec}-${maxSec}s pre-trim target (leaving headroom for EDL silence trimming to finish inside 27-33s). Revise naturally to ~${suggestedWords} complete words while preserving the opening hook and verified claims.`
        : `Actual Kokoro voiceover measured ${currentSec}s (${currentWords} words), under ${minSec}-${maxSec}s pre-trim target (leaving headroom so EDL silence trimming does not drop below 27s). Expand naturally with one concrete verified detail to reach ~${suggestedWords} complete words.`;

    currentScript = await generateScript(llm, topicInput, instruction, currentScript, enhancement);
    ttsOut = await tts.synthesizeText(currentScript.fullNarrationText, {
      voice,
      stage: 'duration_calibration_tts',
      isRetry: true,
    });
    evaluation = evaluateShortsDurationWindow(
      ttsOut.durationMs,
      topicInput.targetDurationSec,
      overheadMs,
      rawBounds
    );
  }

  return {
    finalScript: currentScript,
    evaluation,
    lastAudioBuffer: ttsOut.audioBuffer,
    revisionCount,
  };
}
