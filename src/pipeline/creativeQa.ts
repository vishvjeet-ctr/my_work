import { mkdir, readFile, rm, stat } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { LLMAdapter } from '../adapters/interfaces.js';
import { AssetRecord, Scene, SubtitleCue } from '../types/pipeline.js';
import { runBinary } from '../utils/processRunner.js';

export const CreativeRubricSchema = z.object({
  hook: z.coerce.number().min(0).max(10),
  visualRelevance: z.coerce.number().min(0).max(10),
  motionQuality: z.coerce.number().min(0).max(10),
  typography: z.coerce.number().min(0).max(10),
  captionReadability: z.coerce.number().min(0).max(10),
  sceneContinuity: z.coerce.number().min(0).max(10),
  storytelling: z.coerce.number().min(0).max(10),
  mobileComposition: z.coerce.number().min(0).max(10),
  ending: z.coerce.number().min(0).max(10),
  characterConsistency: z.coerce.number().min(0).max(10).optional(),
  overallScore: z.coerce.number().min(0).max(10),
  passed: z.boolean(),
  defects: z.array(z.string()).default([]),
  recommendations: z.array(z.string()).default([]),
});
export type CreativeRubricEvaluation = z.infer<typeof CreativeRubricSchema>;

export interface CreativeQaReport {
  passed: boolean;
  evaluationMode: 'live_gemini_multimodal' | 'mock_heuristic';
  isMock: boolean;
  contactSheetPath: string;
  contactSheetBytes: number;
  deterministicChecks: {
    uniqueVisualSources: number;
    hasMotionOrDiagramScene: boolean;
    averageSceneSec: number;
    maxCaptionWords: number;
  };
  rubric: CreativeRubricEvaluation;
}

/**
 * Extracts 6 evenly spaced keyframes across the rendered MP4 and tiles them into a 3x2 contact sheet PNG
 * for independent visual inspection (both multimodal and human review).
 */
export async function extractContactSheet(params: {
  ffmpegPath: string;
  videoPath: string;
  durationMs: number;
  outputPngPath: string;
}): Promise<{ path: string; bytes: number }> {
  const { ffmpegPath, videoPath, durationMs, outputPngPath } = params;
  await mkdir(path.dirname(outputPngPath), { recursive: true });
  const tempFramesDir = path.join(path.dirname(outputPngPath), `_cs_${Date.now()}`);
  await mkdir(tempFramesDir, { recursive: true });

  try {
    const durSec = Math.max(1.5, durationMs / 1000);
    const ratios = [0.02, 0.2, 0.4, 0.6, 0.8, 0.94];
    const framePaths = await Promise.all(
      ratios.map(async (ratio, i) => {
        const ts = Math.min(durSec - 0.25, Math.max(0.2, durSec * ratio));
        const frameFile = path.join(tempFramesDir, `frame_${i}.png`);
        const snap = await runBinary(ffmpegPath, [
          '-y',
          '-ss',
          ts.toFixed(2),
          '-i',
          videoPath,
          '-frames:v',
          '1',
          '-vf',
          'scale=360:-2',
          frameFile,
        ]);
        const frameStat = await stat(frameFile).catch(() => null);
        if (snap.exitCode !== 0 || !frameStat || frameStat.size < 200) {
          throw new Error(
            `Failed extracting contact frame ${i} at ${ts.toFixed(2)}s (size=${frameStat?.size ?? 0}): ${snap.stderr.slice(-300)}`
          );
        }
        return frameFile;
      })
    );

    const tileRes = await runBinary(ffmpegPath, [
      '-y',
      ...framePaths.flatMap((p) => ['-i', p]),
      '-filter_complex',
      'xstack=inputs=6:layout=0_0|w0_0|w0+w1_0|0_h0|w0_h0|w0+w1_h0[out]',
      '-map',
      '[out]',
      outputPngPath,
    ]);
    if (tileRes.exitCode !== 0) {
      throw new Error(`Failed tiling 3x2 contact sheet: ${tileRes.stderr.slice(-400)}`);
    }

    const fileStat = await stat(outputPngPath);
    if (fileStat.size < 1000) {
      throw new Error(`Generated contact sheet unexpectedly small (${fileStat.size} bytes)`);
    }
    return { path: outputPngPath, bytes: fileStat.size };
  } finally {
    await rm(tempFramesDir, { recursive: true, force: true }).catch(() => undefined);
  }
}

/**
 * Runs independent creative QA on rendered video keyframes (contact sheet) + scene composition telemetry.
 */
export async function runCreativeQa(params: {
  ffmpegPath: string;
  masterPath: string;
  durationMs: number;
  scenes: Scene[];
  subtitleCues: SubtitleCue[];
  assets: AssetRecord[];
  contactSheetPath: string;
  llm: LLMAdapter;
  topic: string;
  mode: 'mock' | 'live';
  reuseExistingContactSheet?: boolean;
  referenceImages?: Array<{ label: string; localPath: string; mimeType?: 'image/png' | 'image/jpeg' }>;
}): Promise<CreativeQaReport> {
  const {
    ffmpegPath,
    masterPath,
    durationMs,
    scenes,
    subtitleCues,
    assets,
    contactSheetPath,
    llm,
    topic,
    mode,
    reuseExistingContactSheet = false,
    referenceImages = [],
  } = params;

  let sheet: { path: string; bytes: number };
  if (reuseExistingContactSheet) {
    try {
      const s = await stat(contactSheetPath);
      sheet = { path: contactSheetPath, bytes: s.size };
    } catch {
      sheet = await extractContactSheet({
        ffmpegPath,
        videoPath: masterPath,
        durationMs,
        outputPngPath: contactSheetPath,
      });
    }
  } else {
    sheet = await extractContactSheet({
      ffmpegPath,
      videoPath: masterPath,
      durationMs,
      outputPngPath: contactSheetPath,
    });
  }

  const visualAssets = assets.filter((a) => a.assetType !== 'voiceover' && a.assetType !== 'thumbnail');
  const uniqueSources = new Set(
    visualAssets.map((a) => `${a.provider}:${a.externalId ?? path.basename(a.localPath)}`)
  ).size;
  const hasMotionOrDiagramScene = visualAssets.some((a) => a.assetType === 'motion_graphic')
    || scenes.some((s) => s.visualStrategy === 'motion_graphic' || s.visualStrategy === 'diagram');
  const averageSceneSec =
    scenes.length > 0 ? Number((durationMs / 1000 / scenes.length).toFixed(2)) : 0;
  const maxCaptionWords = subtitleCues.reduce(
    (max, c) => Math.max(max, c.text.trim().split(/\s+/).filter(Boolean).length),
    0
  );

  const imgBase64 = (await readFile(sheet.path)).toString('base64');
  const inlineImages: Array<{ mimeType: 'image/png' | 'image/jpeg'; dataBase64: string }> = [
    { mimeType: 'image/png', dataBase64: imgBase64 },
  ];
  const refLabels: string[] = [];
  for (const ref of referenceImages.slice(0, 4)) {
    const refBuf = await readFile(ref.localPath).catch(() => null);
    if (refBuf && refBuf.length > 0) {
      inlineImages.push({
        mimeType: ref.mimeType ?? 'image/png',
        dataBase64: refBuf.toString('base64'),
      });
      refLabels.push(ref.label);
    }
  }

  const narrationSummary = scenes.map((s, i) => `Scene ${i + 1}: "${s.narrationText}" (${s.visualDescription})`).join('\n');
  const prompt = [
    `Inspect this 3x2 keyframe contact sheet (Image 1; top-left=0:00 hook, moving across to bottom-right=ending) extracted from a vertical 9:16 YouTube Short about: "${topic}".`,
    refLabels.length > 0
      ? `Following Image 1 are canonical character reference portraits (${refLabels.join(', ')}). Compare characters appearing in Image 1 directly against these reference portraits!`
      : '',
    `Scenes & Narration:\n${narrationSummary}`,
    `Measured composition facts:`,
    `- Total duration: ${(durationMs / 1000).toFixed(2)}s, Scenes: ${scenes.length}, avgSceneSec=${averageSceneSec}s`,
    `- Unique visual sources: ${uniqueSources}`,
    `- Has Bang Motion/Diagram scene: ${hasMotionOrDiagramScene}`,
    `- Max words per subtitle cue: ${maxCaptionWords}`,
    ``,
    `Evaluate critically as a strict YouTube Shorts creative director (score 0-10; DO NOT inflate scores if visuals are off-topic, repetitive, or weak):`,
    `- hook: Frame 1 visual & headline punch at 0:00 (no silent intro slate)`,
    `- visualRelevance: do the actual photos/graphics fit the spoken script accurately?`,
    `- motionQuality: kinetic design feel, contrast, diagram clarity, zero static slide look`,
    `- typography: hierarchy, sizing, spelling, no duplicate overlapping banners`,
    `- captionReadability: crisp subtitle legibility against backgrounds`,
    `- sceneContinuity: cohesive progression from frame 1 to frame 6`,
    `- storytelling: visual escalation across beats`,
    `- mobileComposition: 9:16 framing inside YouTube Shorts UI safe zones (top/bottom/right edges clear)`,
    `- ending: crisp closing visual/takeaway in Frame 6`,
    refLabels.length > 0
      ? `- characterConsistency: do character faces, hair, outfits, and accessories match the reference portraits (${refLabels.join(', ')})?`
      : `- characterConsistency: visual character/subject consistency across frames (optional)`,
    `- overallScore: weighted honest overall quality out of 10`,
    `Return JSON: { hook, visualRelevance, motionQuality, typography, captionReadability, sceneContinuity, storytelling, mobileComposition, ending, characterConsistency, overallScore, passed, defects, recommendations }.`,
  ]
    .filter(Boolean)
    .join('\n');

  const isLiveMultimodal = mode === 'live' && llm.providerName !== 'mock_llm';
  const rubric = await llm.generateStructured(prompt, CreativeRubricSchema, {
    stage: 'creative_qa',
    temperature: 0.2,
    inlineImages: isLiveMultimodal ? inlineImages : undefined,
  });

  const deterministicOk = uniqueSources >= Math.min(2, scenes.length) && maxCaptionWords <= 10;
  const meanScore =
    (rubric.hook +
      rubric.visualRelevance +
      rubric.motionQuality +
      rubric.typography +
      rubric.captionReadability +
      rubric.sceneContinuity +
      rubric.storytelling +
      rubric.mobileComposition +
      rubric.ending) /
    9;

  return {
    passed: rubric.passed && deterministicOk && meanScore >= 6.0 && rubric.overallScore >= 6.0,
    evaluationMode: isLiveMultimodal ? 'live_gemini_multimodal' : 'mock_heuristic',
    isMock: !isLiveMultimodal,
    contactSheetPath: sheet.path,
    contactSheetBytes: sheet.bytes,
    deterministicChecks: {
      uniqueVisualSources: uniqueSources,
      hasMotionOrDiagramScene,
      averageSceneSec,
      maxCaptionWords,
    },
    rubric,
  };
}
