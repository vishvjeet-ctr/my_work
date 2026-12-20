import { z } from 'zod';
import { LLMAdapter } from '../adapters/interfaces.js';
import { PriorVideoLearningsContext } from '../research/videoMemory.js';
import { Scene, SceneSchema, ScriptDocument, Storyboard, StoryboardSchema } from '../types/pipeline.js';

export interface StoryboardEnhancementContext {
  priorLearnings?: PriorVideoLearningsContext;
  maxSliceChars?: number;
  aspectRatio?: '9:16' | '16:9';
}

function normalizeWhitespace(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}

/**
 * Splits fullNarrationText into sequential 1-2 sentence scenes without losing or duplicating a single word.
 */
function sliceScriptIntoScenes(fullText: string, maxSliceChars = 210): string[] {
  const sentences = normalizeWhitespace(fullText)
    .split(/(?<=[.!?])\s+/)
    .map((s) => s.trim())
    .filter(Boolean);

  const slices: string[] = [];
  let buffer = '';
  for (const sentence of sentences) {
    if (!buffer) {
      buffer = sentence;
    } else if (buffer.length + 1 + sentence.length <= maxSliceChars) {
      buffer = `${buffer} ${sentence}`;
    } else {
      slices.push(buffer);
      buffer = sentence;
    }
  }
  if (buffer) slices.push(buffer);
  return slices;
}

const VisualPlanResponseSchema = z.object({
  sceneVisuals: z.array(
    z.object({
      sceneIndex: z.coerce.number().int().nonnegative(),
      visualDescription: z.string().optional(),
      visualStrategy: z.enum(['stock', 'motion_graphic', 'diagram', 'ai_image']).optional().default('stock'),
      onScreenText: z.string().transform((s) => s.slice(0, 80)).optional().default(''),
      stockSearchQuery: z.string().min(2),
      aiImagePrompt: z.string().optional(),
      animationType: z.string().optional().default('ken_burns_in'),
      transitionType: z.string().optional().default('crossfade'),
    })
  ),
  thumbnailPrompt: z.string().min(5),
  thumbnailTextOverlay: z.string().transform((s) => s.slice(0, 40)).optional().default(''),
  thumbnailIsRealistic: z.boolean().optional().default(false),
});

/**
 * Segments a verified script verbatim into scenes and uses the LLM to plan visuals per scene,
 * avoiding stock queries flagged in past runs.
 */
export async function generateStoryboard(
  llm: LLMAdapter,
  script: ScriptDocument,
  enhancement?: StoryboardEnhancementContext
): Promise<Storyboard> {
  const narrationSlices = sliceScriptIntoScenes(
    script.fullNarrationText,
    enhancement?.maxSliceChars ?? 210
  );

  const numberedSlices = narrationSlices
    .map((text, idx) => `Scene ${idx}: "${text}"`)
    .join('\n');

  const avoidQueries = enhancement?.priorLearnings?.avoidStockQueries ?? [];
  const avoidNote =
    avoidQueries.length > 0
      ? `- Do NOT use these previously flagged/problematic stock queries: ${avoidQueries.join(', ')}.`
      : '';

  const targetRatio = enhancement?.aspectRatio ?? '16:9';
  const orientationRule =
    targetRatio === '9:16'
      ? '- Target format is VERTICAL 9:16 YouTube Shorts (1080x1920). Prefer portrait/vertical stock visuals, bold 2-4 word upper-safe callout text, and set visualStrategy to "motion_graphic" or "diagram" on at most 1-2 scenes that feature hard metrics, comparisons, or system architectures while using "stock" for real-world visuals.'
      : '- Target format is landscape 16:9 (1920x1080).';

  const prompt = [
    `FULL_SCRIPT: ${script.fullNarrationText}`,
    `INSTRUCTIONS:`,
    `Plan visuals for each numbered narration slice below.`,
    `NARRATION_SLICES:\n${numberedSlices}`,
    `Rules:`,
    `- Return one entry in sceneVisuals for EVERY sceneIndex 0..${narrationSlices.length - 1}.`,
    orientationRule,
    `- Keep stockSearchQuery concise (2-3 broad English keywords for Pixabay stock search, e.g. "artificial intelligence", "software developer", "server room", "digital network", "coding screen", "circuit board").`,
    `- Never use "subscribe", "call to action", "circular diagram", "loading", "spinner", "waiting", or "progress bar" in stockSearchQuery (those match green-screen overlays or unrelated graphics); use real-world technology scenes instead.`,
    avoidNote,
    `- Provide concise 2-5 word onScreenText callouts (key technical phrase for upper banner overlay) when helpful.`,
    `- Vary stockSearchQuery across scenes so consecutive scenes use distinct stock footage.`,
    `- animationType must be one of "ken_burns_in", "ken_burns_out", "stock_clip", "static_title".`,
    `- transitionType must be "cut" or "crossfade".`,
    `Return a JSON OBJECT with keys:`,
    `{ "sceneVisuals": [{ "sceneIndex": number, "visualDescription": string, "visualStrategy": "stock" | "motion_graphic" | "diagram", "onScreenText": string, "stockSearchQuery": string, "aiImagePrompt": string, "animationType": string, "transitionType": string }], "thumbnailPrompt": string, "thumbnailTextOverlay": string, "thumbnailIsRealistic": boolean }.`,
  ]
    .filter(Boolean)
    .join('\n\n');

  const plan = await llm.generateStructured(prompt, VisualPlanResponseSchema, {
    stage: 'storyboarder',
    temperature: 0.3,
  });

  let motionSceneBudget = targetRatio === '9:16' ? 2 : 0;
  const scenes: Scene[] = narrationSlices.map((narrationText, idx) => {
    const vis = plan.sceneVisuals.find((v) => v.sceneIndex === idx) ?? plan.sceneVisuals[idx];
    const wordCount = narrationText.split(/\s+/).filter(Boolean).length;
    let strategy = vis?.visualStrategy ?? 'stock';
    if (strategy === 'motion_graphic' || strategy === 'diagram') {
      if (motionSceneBudget > 0) {
        motionSceneBudget--;
      } else {
        strategy = 'stock';
      }
    }
    return SceneSchema.parse({
      sceneId: `scene_${String(idx + 1).padStart(3, '0')}`,
      sceneIndex: idx,
      narrationText,
      subtitleText: narrationText,
      visualDescription: vis?.visualDescription ?? `Technology explainer visual for scene ${idx + 1}`,
      visualStrategy: strategy,
      onScreenText: vis?.onScreenText ?? '',
      stockSearchQuery: vis?.stockSearchQuery ?? 'artificial intelligence technology',
      aiImagePrompt: vis?.aiImagePrompt ?? `Clean editorial illustration of AI concept ${idx + 1}`,
      isRealisticDepiction: false,
      animationType: vis?.animationType ?? 'ken_burns_in',
      transitionType: idx === 0 ? 'cut' : (vis?.transitionType ?? 'crossfade'),
      estimatedDurationMs: Math.max(3000, wordCount * 400),
      assetRequirements: [targetRatio === '9:16' ? '9:16 vertical visual' : '16:9 stock video or image'],
    });
  });

  const storyboard = StoryboardSchema.parse({
    scenes,
    thumbnailPrompt: plan.thumbnailPrompt,
    thumbnailTextOverlay: plan.thumbnailTextOverlay,
    thumbnailIsRealistic: plan.thumbnailIsRealistic,
  });

  const expected = normalizeWhitespace(script.fullNarrationText);
  const actual = normalizeWhitespace(storyboard.scenes.map((s) => s.narrationText).join(' '));
  if (actual.length < expected.length * 0.95) {
    throw new Error(
      `Storyboard narration coverage check failed: expected ${expected.length} chars, got ${actual.length} chars.`
    );
  }

  return storyboard;
}
