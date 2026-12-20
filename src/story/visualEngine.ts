import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, readFile, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import ffmpegStatic from 'ffmpeg-static';
import { Types } from 'mongoose';
import { bufferToPngDataUri } from '../adapters/image/falFlux.js';
import { ImageGenAdapter } from '../adapters/interfaces.js';
import { AppEnv, assertStoryImageGenEnv } from '../config/env.js';
import { CharacterAssetModel, ICharacterAsset } from '../db/models/index.js';
import { ObjectStorageProvider } from '../storage/interfaces.js';
import { ObjectKeys } from '../storage/objectKeys.js';
import { runBinary } from '../utils/processRunner.js';
import { keyOutStudioPortraitBackdrop } from './portraitKeyer.js';
import { EpisodeScene, StoryBible, StoryVoiceArchetype } from './storyIntelligence.js';

/**
 * Validated Kokoro-82M v1.0 voice mapping (all voices verified against kokoro-js voice table).
 */
export const STORY_KOKORO_VOICE_MAP: Record<
  StoryVoiceArchetype,
  { kokoroVoiceId: string; speakingRate: number; pitchShiftSemitones: number }
> = {
  narrator: { kokoroVoiceId: 'am_michael', speakingRate: 1.0, pitchShiftSemitones: 0 },
  male_lead: { kokoroVoiceId: 'am_puck', speakingRate: 1.05, pitchShiftSemitones: 0.4 },
  female_lead: { kokoroVoiceId: 'af_heart', speakingRate: 1.02, pitchShiftSemitones: 0.2 },
  older_mentor: { kokoroVoiceId: 'bm_lewis', speakingRate: 0.92, pitchShiftSemitones: -1.2 },
  younger_character: { kokoroVoiceId: 'af_sky', speakingRate: 1.08, pitchShiftSemitones: 1.5 },
  antagonist: { kokoroVoiceId: 'am_onyx', speakingRate: 0.96, pitchShiftSemitones: -0.8 },
};

/**
 * Native Hindi studio voices for Gemini TTS (`gemini-3.8-flash-tts`), matched by archetype.
 */
export const STORY_GEMINI_VOICE_MAP: Record<
  StoryVoiceArchetype,
  { geminiVoiceId: string; styleCue: string }
> = {
  narrator: {
    geminiVoiceId: 'Charon',
    styleCue: 'deep atmospheric suspenseful Hindi noir narrator, crisp Standard Hindi diction',
  },
  male_lead: {
    geminiVoiceId: 'Orus',
    styleCue: 'firm sharp investigative Indian male detective speaking natural Standard Hindi',
  },
  female_lead: {
    geminiVoiceId: 'Kore',
    styleCue: 'articulate thoughtful Indian female archivist speaking natural Standard Hindi',
  },
  older_mentor: {
    geminiVoiceId: 'Algenib',
    styleCue: 'gravelly seasoned elder Indian mentor speaking measured Standard Hindi',
  },
  younger_character: {
    geminiVoiceId: 'Leda',
    styleCue: 'youthful expressive Hindi speaker',
  },
  antagonist: {
    geminiVoiceId: 'Fenrir',
    styleCue: 'tense intimidating antagonist speaking dramatic Standard Hindi',
  },
};

export interface ImageAssetSidecarMeta {
  checksumSha256: string;
  bytes: number;
  width: number;
  height: number;
  modelId: string;
  promptHash: string;
  referenceIds: string[];
  referenceCount: number;
  negativePromptApplied: boolean;
  requestId?: string;
  costUsd: number;
  seedUsed: number;
  createdAt: string;
}

export interface LocationReferencePlate {
  locationId: string;
  name: string;
  localPath: string;
  storageKey: string;
  prompt: string;
  seedUsed: number;
  checksumSha256: string;
  modelId: string;
  requestId?: string;
  costUsd: number;
}

export interface GeneratedSceneVisualRecord {
  sceneId: string;
  sceneIndex: number;
  localPath: string;
  foregroundCutoutPath?: string;
  locationPlatePath?: string;
  storageProvider: 'b2' | 'r2' | 'local_s3';
  storageBucket: string;
  storageKey: string;
  prompt: string;
  seedUsed: number;
  characterIds: string[];
  characterReferenceKeys: string[];
  provider: string;
  modelId: string;
  requestId?: string;
  referenceCount?: number;
  negativePromptApplied?: boolean;
  licenseType: string;
  checksumSha256: string;
  width: number;
  height: number;
  costUsd: number;
  isMock: boolean;
}

const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

function sha256Text(text: string): string {
  return createHash('sha256').update(text).digest('hex');
}

/**
 * Validates PNG file integrity, non-trivial byte size, and adjacent `.meta.json` sidecar consistency.
 */
export async function validateCachedPngAsset(
  localPath: string,
  expected?: { promptHash?: string; referenceIds?: string[] }
): Promise<{ valid: boolean; buffer?: Buffer; meta?: ImageAssetSidecarMeta }> {
  if (!existsSync(localPath)) return { valid: false };
  const fileStat = await stat(localPath).catch(() => null);
  if (!fileStat || fileStat.size < 128) return { valid: false };
  const buf = await readFile(localPath).catch(() => null);
  if (!buf || buf.length < 16) return { valid: false };
  if (!buf.subarray(0, 8).equals(PNG_MAGIC)) return { valid: false };

  const checksum = createHash('sha256').update(buf).digest('hex');
  const metaPath = `${localPath}.meta.json`;
  if (!existsSync(metaPath)) {
    return { valid: !expected, buffer: buf };
  }
  try {
    const rawMeta = await readFile(metaPath, 'utf8');
    const meta = JSON.parse(rawMeta) as ImageAssetSidecarMeta;
    if (meta.checksumSha256 !== checksum) return { valid: false };
    if (expected?.promptHash && meta.promptHash !== expected.promptHash) return { valid: false };
    if (expected?.referenceIds) {
      const a = [...expected.referenceIds].sort().join(',');
      const b = [...(meta.referenceIds ?? [])].sort().join(',');
      if (a !== b) return { valid: false };
    }
    return { valid: true, buffer: buf, meta };
  } catch {
    return { valid: false };
  }
}

async function writePngWithSidecar(
  localPath: string,
  buffer: Buffer,
  meta: Omit<ImageAssetSidecarMeta, 'checksumSha256' | 'bytes' | 'createdAt'>
): Promise<ImageAssetSidecarMeta> {
  await writeFile(localPath, buffer);
  const fullMeta: ImageAssetSidecarMeta = {
    ...meta,
    checksumSha256: createHash('sha256').update(buffer).digest('hex'),
    bytes: buffer.length,
    createdAt: new Date().toISOString(),
  };
  await writeFile(`${localPath}.meta.json`, JSON.stringify(fullMeta, null, 2), 'utf8');
  return fullMeta;
}

async function mapWithConcurrency<T, R>(
  items: T[],
  concurrency: number,
  worker: (item: T, index: number) => Promise<R>
): Promise<R[]> {
  const limit = Math.max(1, concurrency);
  const results = new Array<R>(items.length);
  let cursor = 0;

  async function runNext(): Promise<void> {
    while (true) {
      const idx = cursor++;
      if (idx >= items.length) return;
      results[idx] = await worker(items[idx]!, idx);
    }
  }

  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, () => runNext()));
  return results;
}

/**
 * Computes a deterministic 31-bit integer seed from a string key for visual consistency.
 */
export function deterministicSeed(key: string): number {
  const hash = createHash('sha256').update(key).digest();
  return (hash.readUInt32BE(0) % 2_000_000_000) + 1;
}

/**
 * Generates and persists permanent CharacterAsset reference sheets for a StorySeries before
 * any episode scene artwork is created. Idempotent per (seriesId, characterId).
 */
export async function generateCharacterReferenceSheets(params: {
  env: AppEnv;
  mode: 'mock' | 'live';
  seriesObjectId: Types.ObjectId;
  seriesKey: string;
  storyBible: StoryBible;
  imageGen: ImageGenAdapter | null;
  storage: ObjectStorageProvider;
  outputDir: string;
}): Promise<ICharacterAsset[]> {
  const { env, mode, seriesObjectId, seriesKey, storyBible, imageGen, storage, outputDir } = params;

  if (mode === 'live') {
    assertStoryImageGenEnv(env);
  }
  if (!imageGen) {
    throw new Error(
      'Production blocker: ImageGenAdapter is unavailable (enable ENABLE_IMAGE_GENERATION=true and FAL_KEY for live character art).'
    );
  }

  await mkdir(outputDir, { recursive: true });
  const results: ICharacterAsset[] = [];

  for (const ch of storyBible.characters) {
    const existing = await CharacterAssetModel.findOne({
      seriesId: seriesObjectId,
      characterId: ch.characterId,
    });
    if (existing && existing.referenceImages.length > 0) {
      results.push(existing);
      continue;
    }

    const fixedSeed = deterministicSeed(`${seriesKey}:${ch.characterId}`);
    const voiceCfg = STORY_KOKORO_VOICE_MAP[ch.voiceArchetype] ?? STORY_KOKORO_VOICE_MAP.narrator;
    const refImages: ICharacterAsset['referenceImages'] = [];

    // Narrator is off-screen voice-only; visual characters get reference sheets
    const isVisualCharacter =
      ch.voiceArchetype !== 'narrator' &&
      !/off-screen/i.test(ch.fullAppearanceDescription);

    if (isVisualCharacter) {
      const safeProportions = ch.faceAndBodyProportions
        .replace(/\b(body|torso|chest|waist|skin|proportions)\b/gi, 'build');
      const sheetPrompt = [
        storyBible.visualStyleLock.stylePromptPrefix,
        `SOLO CENTERED FULL-BODY PORTRAIT ANIME ILLUSTRATION of ONE single character: ${ch.name} (${ch.role}). Strictly ONE person centered alone in frame, standing upright head-to-toe with casual sneakers clearly visible at the bottom, relaxed welcoming stance with arms angled outward away from sides and open visible hands (no hands in pockets), plain solid unbranded casual clothing with NO text letters or logos, clear expressive eyes and face, plain solid light neutral grey-cream studio backdrop, zero turnaround views, zero side/back clones, zero other people, no text labels.`,
        `Appearance: ${ch.fullAppearanceDescription}.`,
        `Build: ${safeProportions}.`,
        `Hair: ${ch.hairstyle}.`,
        `Outfit & Accessories: ${ch.clothesAndAccessories}.`,
        `Color palette: ${storyBible.visualStyleLock.colourPaletteHexes.join(', ')}.`,
      ].join(' ');

      const localPath = path.join(outputDir, `${ch.characterId}_sheet.png`);
      const promptHash = sha256Text(sheetPrompt);
      const cached = await validateCachedPngAsset(localPath, { promptHash, referenceIds: [] });

      let imgBuffer: Buffer;
      let seedUsed = fixedSeed;
      let checksumSha256: string;
      let modelId = 'fal-ai/flux/schnell';

      if (cached.valid && cached.buffer && cached.meta) {
        imgBuffer = cached.buffer;
        seedUsed = cached.meta.seedUsed;
        checksumSha256 = cached.meta.checksumSha256;
        modelId = cached.meta.modelId;
      } else {
        const imgRes = await imageGen.generateImage(sheetPrompt, {
          width: 768,
          height: 1024,
          stage: `character_sheet_${ch.characterId}`,
          seed: fixedSeed,
          negativePrompt: `${storyBible.visualStyleLock.negativePrompt}, character sheet, turnaround, multiple views, multiple people, crowd, clones, split panel, duplicate figure, hands in pockets`,
          modelPreference: 'fal_flux',
        });
        imgBuffer = imgRes.imageBuffer;
        seedUsed = imgRes.seedUsed ?? fixedSeed;
        modelId = imgRes.modelId ?? modelId;
        const meta = await writePngWithSidecar(localPath, imgBuffer, {
          width: imgRes.width,
          height: imgRes.height,
          modelId,
          promptHash,
          referenceIds: [],
          referenceCount: 0,
          negativePromptApplied: Boolean(imgRes.negativePromptApplied),
          requestId: imgRes.requestId,
          costUsd: imgRes.costUsd,
          seedUsed,
        });
        checksumSha256 = meta.checksumSha256;
      }

      const b2Key = ObjectKeys.characterSheet(seriesKey, ch.characterId, 'sheet');
      const uploaded = await storage.uploadFile(localPath, b2Key, 'image/png');

      refImages.push({
        angleOrExpression: 'primary_solo_portrait',
        localPath,
        storageProvider: uploaded.provider,
        storageBucket: uploaded.bucket,
        storageKey: uploaded.key,
        prompt: sheetPrompt,
        seed: seedUsed,
        checksumSha256,
      });
    }

    const doc = await CharacterAssetModel.findOneAndUpdate(
      { seriesId: seriesObjectId, characterId: ch.characterId },
      {
        $set: {
          seriesKey,
          name: ch.name,
          role: ch.role,
          description: {
            fullAppearanceDescription: ch.fullAppearanceDescription,
            faceAndBodyProportions: ch.faceAndBodyProportions,
            hairstyle: ch.hairstyle,
            clothesAndAccessories: ch.clothesAndAccessories,
            personality: ch.personality,
            motivations: ch.motivations,
          },
          referenceImages: refImages,
          voiceProfile: {
            voiceProfileKey: `story_${ch.voiceArchetype}`,
            kokoroVoiceId: voiceCfg.kokoroVoiceId,
            speakingRate: voiceCfg.speakingRate,
            pitchShiftSemitones: voiceCfg.pitchShiftSemitones,
            voiceDescription: ch.voiceDescription,
          },
          visualConsistencyData: {
            fixedSeed,
            styleLockPrompt: storyBible.visualStyleLock.stylePromptPrefix,
            negativePrompt: `${storyBible.visualStyleLock.negativePrompt}, character sheet, turnaround, multiple views, multiple people, crowd, clones, split panel, duplicate figure, hands in pockets`,
            paletteHexes: storyBible.visualStyleLock.colourPaletteHexes,
            expressionStates: ch.expressionStates,
          },
        },
      },
      { upsert: true, returnDocument: 'after' }
    );

    results.push(doc!);
  }

  return results;
}

/**
 * Generates consistent location reference plates for every recurring environment in StoryBible.
 */
export async function generateLocationReferencePlates(params: {
  env: AppEnv;
  mode: 'mock' | 'live';
  seriesKey: string;
  storyBible: StoryBible;
  imageGen: ImageGenAdapter | null;
  storage: ObjectStorageProvider;
  outputDir: string;
}): Promise<Map<string, LocationReferencePlate>> {
  const { env, mode, seriesKey, storyBible, imageGen, storage, outputDir } = params;
  if (mode === 'live') {
    assertStoryImageGenEnv(env);
  }
  if (!imageGen) {
    throw new Error('Production blocker: ImageGenAdapter is required for location reference plates.');
  }

  await mkdir(outputDir, { recursive: true });
  const plateMap = new Map<string, LocationReferencePlate>();

  await mapWithConcurrency(storyBible.locations, env.STORY_IMAGE_CONCURRENCY, async (loc) => {
    const fixedSeed = deterministicSeed(`${seriesKey}:loc:${loc.locationId}`);
    const platePrompt = [
      storyBible.visualStyleLock.stylePromptPrefix,
      `Establishing location environment plate of ${loc.name}, empty scene without characters, consistent architecture and props.`,
      `Setting details: ${loc.fullAppearanceDescription}.`,
      `Lighting & mood: ${loc.lightingAndMood}.`,
      `Palette: ${storyBible.visualStyleLock.colourPaletteHexes.join(', ')}.`,
    ].join(' ');

    const localPath = path.join(outputDir, `loc_${loc.locationId}_plate.png`);
    const promptHash = sha256Text(platePrompt);
    const cached = await validateCachedPngAsset(localPath, { promptHash, referenceIds: [] });

    let buf: Buffer;
    let seedUsed = fixedSeed;
    let checksumSha256: string;
    let modelId = 'fal-ai/flux/schnell';
    let requestId: string | undefined;
    let costUsd = 0;

    if (cached.valid && cached.buffer && cached.meta) {
      buf = cached.buffer;
      seedUsed = cached.meta.seedUsed;
      checksumSha256 = cached.meta.checksumSha256;
      modelId = cached.meta.modelId;
      requestId = cached.meta.requestId;
    } else {
      const res = await imageGen.generateImage(platePrompt, {
        width: 768,
        height: 1344,
        stage: `location_plate_${loc.locationId}`,
        seed: fixedSeed,
        negativePrompt: storyBible.visualStyleLock.negativePrompt,
        modelPreference: 'fal_flux',
      });
      buf = res.imageBuffer;
      seedUsed = res.seedUsed ?? fixedSeed;
      modelId = res.modelId ?? modelId;
      requestId = res.requestId;
      costUsd = res.costUsd;
      const meta = await writePngWithSidecar(localPath, buf, {
        width: res.width,
        height: res.height,
        modelId,
        promptHash,
        referenceIds: [],
        referenceCount: 0,
        negativePromptApplied: Boolean(res.negativePromptApplied),
        requestId,
        costUsd,
        seedUsed,
      });
      checksumSha256 = meta.checksumSha256;
    }

    const b2Key = ObjectKeys.characterSheet(seriesKey, `loc_${loc.locationId}`, 'plate');
    const uploaded = await storage.uploadFile(localPath, b2Key, 'image/png');

    plateMap.set(loc.locationId, {
      locationId: loc.locationId,
      name: loc.name,
      localPath,
      storageKey: uploaded.key,
      prompt: platePrompt,
      seedUsed,
      checksumSha256,
      modelId,
      requestId,
      costUsd,
    });
  });

  return plateMap;
}

/**
 * Creates a zero-cost local 1080x1920 RGBA foreground overlay from approved character portrait PNGs
 * using elliptical soft-feather masking in FFmpeg (for providers without reference conditioning).
 */
export async function composeLocalPortraitForegroundLayer(params: {
  portraitPaths: string[];
  outputPath: string;
  ffmpegPath?: string;
}): Promise<boolean> {
  const validPaths = params.portraitPaths.filter((p) => existsSync(p)).slice(0, 2);
  if (validPaths.length === 0) return false;
  const bin = params.ffmpegPath || (typeof ffmpegStatic === 'string' ? ffmpegStatic : undefined);
  if (!bin) return false;

  await mkdir(path.dirname(params.outputPath), { recursive: true });

  // Key out neutral studio backdrop once per character portrait using pure-Node flood-fill keyer
  const cutoutPaths: string[] = [];
  for (const p of validPaths) {
    const cutoutPath = p.replace(/\.png$/i, '_cutout.png');
    if (!existsSync(cutoutPath)) {
      await keyOutStudioPortraitBackdrop(p, cutoutPath);
    }
    cutoutPaths.push(cutoutPath);
  }

  const args: string[] = [
    '-y',
    '-f',
    'lavfi',
    '-i',
    'color=c=black@0.0:s=1080x1920:d=1,format=rgba',
  ];
  for (const cp of cutoutPaths) {
    args.push('-i', cp);
  }

  // Anchor waist-up transparent cutouts in lower-mid frame (above bottom safe-zone subtitles) instead of floating sky orbs
  let filterComplex = '';
  if (cutoutPaths.length === 1) {
    filterComplex = [
      '[1:v]scale=840:840:force_original_aspect_ratio=increase,crop=840:840:x=0:y=0,format=rgba[fg1]',
      '[0:v][fg1]overlay=x=120:y=560:format=auto[vout]',
    ].join(';');
  } else {
    filterComplex = [
      '[1:v]scale=660:660:force_original_aspect_ratio=increase,crop=660:660:x=0:y=0,format=rgba[fg1]',
      '[2:v]scale=660:660:force_original_aspect_ratio=increase,crop=660:660:x=0:y=0,format=rgba[fg2]',
      '[0:v][fg1]overlay=x=-20:y=700:format=auto[t1]',
      '[t1][fg2]overlay=x=440:y=720:format=auto[vout]',
    ].join(';');
  }

  args.push('-filter_complex', filterComplex, '-map', '[vout]', '-frames:v', '1', params.outputPath);
  const res = await runBinary(bin, args, 45_000);
  if (res.exitCode !== 0) {
    throw new Error(`Local portrait overlay failed: ${res.stderr.slice(-300)}`);
  }
  return existsSync(params.outputPath);
}

/**
 * Generates consistent vertical 9:16 animated-story scene artwork for an episode using
 * StoryBible style locks, CharacterAsset descriptions, location plates, fixed seeds,
 * multi-character reference conditioning (or clean separated backgrounds + local compositing
 * for text-only providers such as Cloudflare FLUX.1 Schnell), validated cache sidecars,
 * and bounded concurrency.
 */
export async function generateEpisodeSceneVisuals(params: {
  env: AppEnv;
  mode: 'mock' | 'live';
  seriesKey: string;
  episodeNumber: number;
  renderVersion: number;
  storyBible: StoryBible;
  characters: ICharacterAsset[];
  scenes: EpisodeScene[];
  imageGen: ImageGenAdapter | null;
  storage: ObjectStorageProvider;
  outputDir: string;
  forceRegenerate?: boolean;
  locationPlates?: Map<string, LocationReferencePlate>;
  generateCutoutsForSceneIds?: Set<string>;
  ffmpegPath?: string;
}): Promise<GeneratedSceneVisualRecord[]> {
  const {
    env,
    mode,
    seriesKey,
    episodeNumber,
    renderVersion,
    storyBible,
    characters,
    scenes,
    imageGen,
    storage,
    outputDir,
    forceRegenerate = false,
    locationPlates,
    generateCutoutsForSceneIds,
    ffmpegPath,
  } = params;

  if (mode === 'live') {
    assertStoryImageGenEnv(env);
  }
  if (!imageGen) {
    throw new Error(
      'Production blocker: ImageGenAdapter is required for animated episode scene artwork.'
    );
  }

  await mkdir(outputDir, { recursive: true });
  const charById = new Map(characters.map((c) => [c.characterId, c]));
  const locationById = new Map(storyBible.locations.map((l) => [l.locationId, l]));

  // Prepare safe Fal-accessible reference URLs (HTTPS presigned or inline PNG data URI for local storage)
  const charRefMap = new Map<string, { key: string; url: string; localPath?: string }>();
  for (const c of characters) {
    const firstRef = c.referenceImages[0];
    if (!firstRef) continue;
    let resolvedUrl = '';
    if (firstRef.localPath && existsSync(firstRef.localPath)) {
      const refBuf = await readFile(firstRef.localPath).catch(() => null);
      if (refBuf) resolvedUrl = bufferToPngDataUri(refBuf);
    }
    if (!resolvedUrl && firstRef.storageKey) {
      const signedUrl = await storage.getPresignedDownloadUrl(firstRef.storageKey, 900).catch(() => '');
      if (signedUrl && !/^https?:\/\/(127\.0\.0\.1|localhost)/i.test(signedUrl)) {
        resolvedUrl = signedUrl;
      }
    }
    if (resolvedUrl || firstRef.storageKey) {
      charRefMap.set(c.characterId, {
        key: firstRef.storageKey || c.characterId,
        url: resolvedUrl,
        localPath: firstRef.localPath,
      });
    }
  }

  const locRefUrlMap = new Map<string, { key: string; url: string; localPath: string }>();
  if (locationPlates) {
    for (const [locId, plate] of locationPlates.entries()) {
      let url = '';
      if (existsSync(plate.localPath)) {
        const pBuf = await readFile(plate.localPath).catch(() => null);
        if (pBuf) url = bufferToPngDataUri(pBuf);
      }
      if (url || plate.storageKey) {
        locRefUrlMap.set(locId, { key: plate.storageKey, url, localPath: plate.localPath });
      }
    }
  }

  const modelPref = env.IMAGE_GEN_PROVIDER === 'fal_flux_kontext' ? 'fal_flux_kontext' : 'fal_flux';
  const sortedScenes = [...scenes].sort((a, b) => a.sceneIndex - b.sceneIndex);

  const generated = await mapWithConcurrency(
    sortedScenes,
    env.STORY_IMAGE_CONCURRENCY,
    async (scene): Promise<GeneratedSceneVisualRecord> => {
      const localPath = path.join(outputDir, `${scene.sceneId}_v${renderVersion}.png`);
      const cutoutPath = path.join(outputDir, `${scene.sceneId}_v${renderVersion}_fg.png`);
      const b2Key = ObjectKeys.episodeSceneImage(seriesKey, episodeNumber, renderVersion, scene.sceneId);

      const providerSupportsRefs = imageGen.providerName !== 'cloudflare';
      const activeChars = scene.characterIds
        .map((id) => charById.get(id))
        .filter((c): c is ICharacterAsset => Boolean(c && c.referenceImages.length > 0));

      const charUrls = providerSupportsRefs
        ? activeChars
            .map((c) => charRefMap.get(c.characterId)?.url)
            .filter((u): u is string => Boolean(u))
        : [];
      const locPlateRef = locRefUrlMap.get(scene.locationId);
      const refUrls = providerSupportsRefs
        ? [...charUrls, ...(locPlateRef?.url && charUrls.length < 3 ? [locPlateRef.url] : [])].slice(0, 4)
        : [];

      const refIds = providerSupportsRefs
        ? [
            ...activeChars.map((c) => c.characterId),
            ...(locPlateRef && charUrls.length < 3 ? [`loc:${scene.locationId}`] : []),
          ]
        : [];
      const refKeys = [
        ...activeChars
          .map((c) => charRefMap.get(c.characterId)?.key)
          .filter((k): k is string => Boolean(k)),
        ...(locPlateRef?.key ? [locPlateRef.key] : []),
      ];

      const primaryChar = activeChars[0];
      const seed = primaryChar
        ? primaryChar.visualConsistencyData.fixedSeed + scene.sceneIndex + episodeNumber * 100
        : deterministicSeed(`${seriesKey}:ep${episodeNumber}:${scene.sceneId}`);

      const loc = locationById.get(scene.locationId);
      const charConsistencyBlock = activeChars
        .map((c) => {
          const d = c.description as {
            fullAppearanceDescription?: string;
            hairstyle?: string;
            clothesAndAccessories?: string;
          };
          return `${c.name}: ${d.fullAppearanceDescription ?? ''}; hair=${d.hairstyle ?? ''}; clothes=${d.clothesAndAccessories ?? ''}`;
        })
        .join(' | ');

      const fullPrompt = providerSupportsRefs
        ? [
            storyBible.visualStyleLock.stylePromptPrefix,
            `Shot: ${scene.shotType.replace(/_/g, ' ')}, ${scene.cameraAngle}.`,
            loc ? `Location (${loc.name}): ${loc.fullAppearanceDescription}, ${loc.lightingAndMood}.` : scene.backgroundDescription,
            charConsistencyBlock ? `Characters (preserve exact face, hair, outfit from reference portraits): ${charConsistencyBlock}.` : '',
            `Action & Emotion: ${scene.action} (${scene.emotion}).`,
            scene.foregroundElements ? `Foreground depth layer: ${scene.foregroundElements}.` : '',
            `Palette: ${storyBible.visualStyleLock.colourPaletteHexes.join(', ')}.`,
          ]
            .filter(Boolean)
            .join(' ')
        : [
            storyBible.visualStyleLock.stylePromptPrefix,
            `Empty atmospheric scene background ONLY with NO people, NO characters, NO faces in frame.`,
            `Camera framing: ${scene.shotType.replace(/_/g, ' ')}, ${scene.cameraAngle}.`,
            loc ? `Setting (${loc.name}): ${loc.fullAppearanceDescription}, ${loc.lightingAndMood}.` : '',
            `Specific scene backdrop: ${scene.backgroundDescription}.`,
            scene.foregroundElements ? `Foreground framing props (no people): ${scene.foregroundElements}.` : '',
            `Palette: ${storyBible.visualStyleLock.colourPaletteHexes.join(', ')}.`,
          ]
            .filter(Boolean)
            .join(' ');

      const promptHash = sha256Text(fullPrompt);
      const useKontextConditioning =
        modelPref === 'fal_flux_kontext' || (mode === 'live' && refUrls.length > 0 && activeChars.length > 0);
      const effectiveModelPref = useKontextConditioning ? 'fal_flux_kontext' : modelPref;

      let record: GeneratedSceneVisualRecord | null = null;

      if (!forceRegenerate) {
        const cached = await validateCachedPngAsset(localPath, { promptHash, referenceIds: refIds });
        let recoveredValid = cached.valid;
        let recoveredBuf = cached.buffer;
        let recoveredMeta = cached.meta;

        if (!recoveredValid && !existsSync(localPath)) {
          const head = await storage.headObject(b2Key).catch(() => ({ exists: false }));
          if (head.exists) {
            await storage.downloadFile(b2Key, localPath);
            const dlCheck = await validateCachedPngAsset(localPath);
            if (dlCheck.valid && dlCheck.buffer) {
              recoveredValid = true;
              recoveredBuf = dlCheck.buffer;
              recoveredMeta = dlCheck.meta;
            }
          }
        }

        if (recoveredValid && recoveredBuf) {
          const checksumSha256 = createHash('sha256').update(recoveredBuf).digest('hex');
          const headCheck = await storage.headObject(b2Key).catch(() => ({ exists: false }));
          const up = headCheck.exists
            ? { provider: storage.providerName, bucket: storage.bucket, key: b2Key }
            : await storage.uploadFile(localPath, b2Key, 'image/png');
          record = {
            sceneId: scene.sceneId,
            sceneIndex: scene.sceneIndex,
            localPath,
            locationPlatePath: locPlateRef?.localPath,
            storageProvider: up.provider,
            storageBucket: up.bucket,
            storageKey: up.key,
            prompt: fullPrompt,
            seedUsed: recoveredMeta?.seedUsed ?? seed,
            characterIds: scene.characterIds,
            characterReferenceKeys: refKeys,
            provider: imageGen.providerName,
            modelId: recoveredMeta?.modelId ?? effectiveModelPref,
            requestId: recoveredMeta?.requestId,
            referenceCount: recoveredMeta?.referenceCount ?? refUrls.length,
            negativePromptApplied: recoveredMeta?.negativePromptApplied ?? false,
            licenseType: mode === 'mock' ? 'Mock Image Placeholder' : 'Commercial AI Generated Output',
            checksumSha256,
            width: recoveredMeta?.width ?? 768,
            height: recoveredMeta?.height ?? 1344,
            costUsd: 0,
            isMock: mode === 'mock',
          };
        }
      }

      if (!record) {
        const res = await imageGen.generateImage(fullPrompt, {
          width: 768,
          height: 1344,
          stage: `ep${episodeNumber}_scene_${scene.sceneIndex}_art`,
          seed,
          negativePrompt: `${storyBible.visualStyleLock.negativePrompt}, character sheet, turnaround, multiple views, multiple people, crowd, clones, split panel, duplicate figure, hands in pockets`,
          referenceImageUrls: refUrls.length > 0 ? refUrls : undefined,
          modelPreference: effectiveModelPref,
        });

        const meta = await writePngWithSidecar(localPath, res.imageBuffer, {
          width: res.width,
          height: res.height,
          modelId: res.modelId ?? effectiveModelPref,
          promptHash,
          referenceIds: refIds,
          referenceCount: res.referenceCount ?? refUrls.length,
          negativePromptApplied: Boolean(res.negativePromptApplied),
          requestId: res.requestId,
          costUsd: res.costUsd,
          seedUsed: res.seedUsed ?? seed,
        });

        const up = await storage.uploadFile(localPath, b2Key, 'image/png');
        record = {
          sceneId: scene.sceneId,
          sceneIndex: scene.sceneIndex,
          localPath,
          locationPlatePath: locPlateRef?.localPath,
          storageProvider: up.provider,
          storageBucket: up.bucket,
          storageKey: up.key,
          prompt: fullPrompt,
          seedUsed: meta.seedUsed,
          characterIds: scene.characterIds,
          characterReferenceKeys: refKeys,
          provider: imageGen.providerName,
          modelId: meta.modelId,
          requestId: meta.requestId,
          referenceCount: meta.referenceCount,
          negativePromptApplied: meta.negativePromptApplied,
          licenseType: mode === 'mock' ? 'Mock Image Placeholder' : 'Commercial AI Generated Output',
          checksumSha256: meta.checksumSha256,
          width: meta.width,
          height: meta.height,
          costUsd: res.costUsd,
          isMock: mode === 'mock',
        };
      }

      // Foreground layer: paid cutout removal when available, OR zero-cost local portrait overlay for Cloudflare
      const wantCutout = generateCutoutsForSceneIds?.has(scene.sceneId) && activeChars.length > 0;
      if (!providerSupportsRefs && activeChars.length > 0) {
        const activePortraitPaths = activeChars
          .map((c) => c.referenceImages[0]?.localPath)
          .filter((p): p is string => Boolean(p && existsSync(p)));
        if (activePortraitPaths.length > 0) {
          const localOverlayMeta = await validateCachedPngAsset(cutoutPath, {
            promptHash: activePortraitPaths.join('|'),
            referenceIds: activeChars.map((c) => c.characterId),
          });
          if (localOverlayMeta.valid) {
            record.foregroundCutoutPath = cutoutPath;
          } else {
            const ok = await composeLocalPortraitForegroundLayer({
              portraitPaths: activePortraitPaths,
              outputPath: cutoutPath,
              ffmpegPath,
            });
            if (ok) {
              const fgBuf = await readFile(cutoutPath);
              await writePngWithSidecar(cutoutPath, fgBuf, {
                width: 1080,
                height: 1920,
                modelId: 'local_ffmpeg_portrait_composite',
                promptHash: activePortraitPaths.join('|'),
                referenceIds: activeChars.map((c) => c.characterId),
                referenceCount: activeChars.length,
                negativePromptApplied: false,
                costUsd: 0,
                seedUsed: record.seedUsed,
              });
              record.foregroundCutoutPath = cutoutPath;
            }
          }
        }
      } else if (wantCutout && typeof imageGen.removeBackground === 'function') {
        const cutoutCached = await validateCachedPngAsset(cutoutPath, {
          promptHash: record.checksumSha256,
          referenceIds: [scene.sceneId],
        });
        if (cutoutCached.valid) {
          record.foregroundCutoutPath = cutoutPath;
        } else {
          try {
            const sceneBuf = await readFile(localPath);
            const cutoutRes = await imageGen.removeBackground(
              bufferToPngDataUri(sceneBuf),
              `ep${episodeNumber}_scene_${scene.sceneIndex}_cutout`
            );
            await writePngWithSidecar(cutoutPath, cutoutRes.imageBuffer, {
              width: cutoutRes.width,
              height: cutoutRes.height,
              modelId: cutoutRes.modelId ?? 'fal-ai/bria/background/remove',
              promptHash: record.checksumSha256,
              referenceIds: [scene.sceneId],
              referenceCount: 1,
              negativePromptApplied: false,
              requestId: cutoutRes.requestId,
              costUsd: cutoutRes.costUsd,
              seedUsed: record.seedUsed,
            });
            record.foregroundCutoutPath = cutoutPath;
          } catch {
            // Cutout failure must not block episode generation; 2.5D falls back cleanly to single-layer motion
          }
        }
      }

      return record;
    }
  );

  return generated.sort((a, b) => a.sceneIndex - b.sceneIndex);
}
