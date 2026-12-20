import { z } from 'zod';

export const TopicInputSchema = z.object({
  topic: z.string().min(5),
  goal: z.string().min(5).optional(),
  audience: z.string().default('curious general YouTube viewers'),
  language: z.string().default('en'),
  targetDurationSec: z.number().int().min(15).max(900).default(30),
  narrationStyle: z.string().default('informative, engaging, concise documentary'),
  categoryKey: z.string().optional(),
  voiceProfileKey: z.string().optional(),
  aspectRatio: z.enum(['9:16', '16:9']).optional(),
});
export type TopicInput = z.infer<typeof TopicInputSchema>;

export const ScriptChapterSchema = z.object({
  title: z.string().min(1),
  narration: z.string().min(10),
  transitionNote: z.string().default(''),
  keyClaims: z.array(z.string()).default([]),
});

export const BeatDirectionSchema = z.object({
  beatName: z.string().min(1),
  spokenLine: z.string().min(5),
  onScreenDirection: z.string().min(3),
  motionDirection: z.string().optional(),
});

export const ScriptDocumentSchema = z.object({
  workingTitle: z.string().min(5),
  descriptionSummary: z.string().min(10),
  tags: z.array(z.string()).min(3).max(15),
  hook: z.string().min(10),
  introduction: z.string().min(10),
  chapters: z.array(ScriptChapterSchema).min(1),
  conclusion: z.string().min(10),
  cta: z.string().min(5),
  fullNarrationText: z.string().min(20),
  selectedHookFormula: z.string().optional(),
  titleOptions: z.array(z.string()).optional(),
  coverBrief: z.string().optional(),
  hashtags: z.array(z.string()).optional(),
  sourceReferences: z.array(z.string()).optional(),
  beatDirections: z.array(BeatDirectionSchema).optional(),
  estimatedDurationSec: z.number().optional(),
  voiceProfileKey: z.string().optional(),
  categoryKey: z.string().optional(),
});
export type ScriptDocument = z.infer<typeof ScriptDocumentSchema>;

export const FactClaimVerdictSchema = z.object({
  claim: z.string().min(3),
  verdict: z.enum(['verified', 'uncertain', 'unsupported']),
  evidenceSummary: z.string().min(3),
  sourceUrls: z.array(z.string()).default([]),
});

export const FactCheckReportSchema = z.object({
  passed: z.boolean(),
  mode: z.enum(['mock', 'live']),
  checkedCount: z.number().int().nonnegative(),
  claims: z.array(FactClaimVerdictSchema),
  revisionInstructions: z.string().optional(),
});
export type FactCheckReport = z.infer<typeof FactCheckReportSchema>;

export const SceneSchema = z.object({
  sceneId: z.string().min(1),
  sceneIndex: z.number().int().nonnegative(),
  narrationText: z.string().min(5),
  subtitleText: z.string().min(5),
  visualDescription: z.string().min(5),
  visualStrategy: z.enum(['local_sample', 'stock', 'ai_image', 'motion_graphic', 'diagram']).default('stock'),
  onScreenText: z.string().transform((s) => s.slice(0, 80)).default(''),
  stockSearchQuery: z.string().min(2),
  aiImagePrompt: z.string().min(5),
  isRealisticDepiction: z.boolean().default(false),
  animationType: z.preprocess(
    (val) => {
      if (typeof val !== 'string') return val;
      const v = val.toLowerCase();
      if (v.includes('out')) return 'ken_burns_out';
      if (v.includes('stock')) return 'stock_clip';
      if (v.includes('static')) return 'static_title';
      if (['ken_burns_in', 'zoom_in', 'pan_left', 'pan_right', 'orbit', 'slide_up', 'slide_down', 'rotate'].includes(v)) {
        return 'ken_burns_in';
      }
      return val;
    },
    z.enum(['ken_burns_in', 'ken_burns_out', 'stock_clip', 'static_title']).default('ken_burns_in')
  ),
  transitionType: z.preprocess(
    (val) => {
      if (typeof val !== 'string') return val;
      const v = val.toLowerCase();
      if (v === 'fade' || v === 'dissolve') return 'crossfade';
      return val;
    },
    z.enum(['cut', 'crossfade']).default('crossfade')
  ),
  estimatedDurationMs: z.coerce.number().int().min(1000).max(90000).default(15000),
  assetRequirements: z.preprocess(
    (val) => (typeof val === 'string' ? [val] : val),
    z.array(z.string()).default(['16:9 visual'])
  ),
});
export type Scene = z.infer<typeof SceneSchema>;

export const StoryboardSchema = z.preprocess(
  (val) => {
    if (Array.isArray(val)) {
      return {
        scenes: val,
        thumbnailPrompt: 'Technology explainer graphic depicting autonomous AI agent architecture',
        thumbnailTextOverlay: 'HOW AI AGENTS WORK',
        thumbnailIsRealistic: false,
      };
    }
    return val;
  },
  z.object({
    scenes: z.array(SceneSchema).min(1),
    thumbnailPrompt: z.string().min(5),
    thumbnailTextOverlay: z.string().max(40).default(''),
    thumbnailIsRealistic: z.boolean().default(false),
  })
);
export type Storyboard = z.infer<typeof StoryboardSchema>;

export const AssetRecordSchema = z.object({
  id: z.string().min(1),
  assetType: z.enum([
    'voiceover',
    'stock_video',
    'stock_image',
    'ai_image',
    'motion_graphic',
    'local_sample',
    'bgm',
    'thumbnail',
  ]),
  sourceType: z.enum([
    'stock_pexels',
    'stock_pixabay',
    'ai_generated',
    'bang_motion',
    'kokoro_tts',
    'mock_placeholder',
    'local_library',
  ]),
  provider: z.string().min(1),
  externalId: z.string().optional(),
  sourceUrl: z.string().optional(),
  creatorName: z.string().optional(),
  creatorUrl: z.string().optional(),
  licenseType: z.string().min(1),
  licenseUrl: z.string().optional(),
  attributionRequired: z.boolean(),
  requiredCreditText: z.string().optional(),
  isAiGenerated: z.boolean(),
  isRealistic: z.boolean(),
  requiresDisclosure: z.boolean(),
  disclosureReason: z.string().optional(),
  localPath: z.string().min(1),
  checksumSha256: z.string().min(1),
  width: z.number().int().nonnegative().optional(),
  height: z.number().int().nonnegative().optional(),
  sampleRateHz: z.number().int().nonnegative().optional(),
  durationMs: z.number().int().nonnegative().optional(),
  fileSizeBytes: z.number().int().nonnegative().optional(),
});
export type AssetRecord = z.infer<typeof AssetRecordSchema>;

export const SceneAssetBindingSchema = z.object({
  sceneIndex: z.number().int().nonnegative(),
  assetId: z.string().min(1),
  role: z.enum(['voiceover', 'primary_visual', 'overlay_visual', 'sfx']),
  sortOrder: z.number().int().nonnegative().default(0),
  clipStartMs: z.number().int().nonnegative().default(0),
  clipDurationMs: z.number().int().positive(),
});
export type SceneAssetBinding = z.infer<typeof SceneAssetBindingSchema>;

export const SubtitleCueSchema = z.object({
  index: z.number().int().positive(),
  startMs: z.number().int().nonnegative(),
  endMs: z.number().int().positive(),
  text: z.string().min(1),
});
export type SubtitleCue = z.infer<typeof SubtitleCueSchema>;

export const DisclosureSummarySchema = z.object({
  suggestedContainsSyntheticMedia: z.boolean(),
  reasons: z.array(z.string()),
  operatorOverrideAllowed: z.literal(true),
});
export type DisclosureSummary = z.infer<typeof DisclosureSummarySchema>;

export const QAReportSchema = z.object({
  passed: z.boolean(),
  checks: z.array(
    z.object({
      name: z.string(),
      passed: z.boolean(),
      details: z.string(),
    })
  ),
  masterDurationMs: z.number().int().nonnegative(),
  masterWidth: z.number().int().nonnegative(),
  masterHeight: z.number().int().nonnegative(),
  aspectRatio: z.string(),
  masterFileSizeBytes: z.number().int().nonnegative(),
  previewFileSizeBytes: z.number().int().nonnegative(),
  blackFrameSegments: z.number().int().nonnegative(),
  integratedLoudnessLufs: z.number().nullable(),
  maxVolumeDb: z.number().nullable(),
});
export type QAReport = z.infer<typeof QAReportSchema>;

export const ProviderUsageEntrySchema = z.object({
  stage: z.string(),
  provider: z.string(),
  operation: z.string(),
  modelId: z.string().optional(),
  unitType: z.enum(['tokens', 'credits', 'chars', 'megapixels', 'requests', 'compute_ms']),
  inputUnits: z.number().nonnegative(),
  outputUnits: z.number().nonnegative(),
  estimatedCostUsd: z.number().nonnegative(),
  computeTimeMs: z.number().nonnegative().optional(),
  isRetry: z.boolean().default(false),
  isMock: z.boolean().default(false),
  recordedAt: z.string(),
});
export type ProviderUsageEntry = z.infer<typeof ProviderUsageEntrySchema>;
