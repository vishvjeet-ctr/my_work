import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { ImageGenAdapter, StockMediaAdapter, StockMediaCandidate } from '../adapters/interfaces.js';
import { createSolidPngBuffer } from '../adapters/mock/mockProviders.js';
import { MotionRenderProgress, renderBangMotionToMp4 } from '../motion/puppeteerSceneRenderer.js';
import { renderMotionTemplateHtml, selectMotionTemplateForScene } from '../motion/templates.js';
import { AssetRecord, AssetRecordSchema, Scene, SceneAssetBinding, Storyboard } from '../types/pipeline.js';
import { fetchWithRetry } from '../utils/http.js';
import { runBinary } from '../utils/processRunner.js';

async function downloadToBuffer(url: string): Promise<Buffer> {
  if (url.startsWith('data:')) {
    const base64Part = url.split(',')[1];
    if (!base64Part) throw new Error('Malformed data URI.');
    return Buffer.from(base64Part, 'base64');
  }
  const res = await fetchWithRetry(url, { method: 'GET' }, { timeoutMs: 120_000, maxRetries: 3, label: 'Visual download' });
  if (!res.ok) {
    throw new Error(`Failed to download visual asset (${res.status}): ${url}`);
  }
  return Buffer.from(await res.arrayBuffer());
}

async function listLocalSampleVisuals(sampleDir: string): Promise<string[]> {
  try {
    const entries = await readdir(sampleDir);
    return entries
      .filter((f) => /\.(png|jpg|jpeg|mp4)$/i.test(f))
      .sort()
      .map((f) => path.join(sampleDir, f));
  } catch {
    return [];
  }
}

function rankUnusedCandidates(
  candidates: StockMediaCandidate[],
  usedIds: Set<string>,
  preferImageOnly = false,
  limit = 3,
  preferPortrait = false
): StockMediaCandidate[] {
  const pool = preferImageOnly
    ? candidates.filter((c) => c.mediaType === 'stock_image')
    : candidates;
  const unused = pool.filter((c) => !usedIds.has(`${c.provider}:${c.externalId}`));
  const working = [...(unused.length > 0 ? unused : pool)];
  working.sort((a, b) => {
    const scoreCandidate = (c: StockMediaCandidate): number => {
      let score = c.mediaType === 'stock_video' ? 15 : 0;
      const isPortrait = c.height >= c.width;
      if (preferPortrait && isPortrait) score += 25;
      if (!preferPortrait && !isPortrait) score += 15;
      const shortSide = Math.min(c.width, c.height);
      if (shortSide >= 1080) score += 10;
      else if (shortSide >= 720) score += 5;
      return score;
    };
    return scoreCandidate(b) - scoreCandidate(a);
  });
  return working.slice(0, limit);
}

async function renderSceneWithBangMotion(params: {
  scene: Scene;
  durationMs: number;
  visualsDir: string;
  ffmpegPath: string;
  categoryKey?: string;
  motionScratchDir?: string;
  onProgress?: (p: MotionRenderProgress) => Promise<void> | void;
}): Promise<{ asset: AssetRecord; binding: SceneAssetBinding }> {
  const { scene, durationMs, visualsDir, ffmpegPath, categoryKey, motionScratchDir, onProgress } = params;
  const templateId = selectMotionTemplateForScene({
    categoryKey,
    visualStrategy: scene.visualStrategy,
    visualDescription: scene.visualDescription,
    onScreenText: scene.onScreenText,
    narrationText: scene.narrationText,
  });

  const diagramMatch = /(?:diagram|workflow|flow|architecture)\s*:\s*(.+)$/i.exec(scene.visualDescription);
  const rawSteps = diagramMatch?.[1]
    ?.split(/->|→/)
    .map((s) => s.trim())
    .filter((s) => s.length >= 2);
  const diagramSteps: [string, string, string] | undefined =
    rawSteps && rawSteps.length >= 3 ? [rawSteps[0]!, rawSteps[1]!, rawSteps[2]!] : undefined;

  const headline =
    scene.onScreenText?.trim() ||
    scene.narrationText.split(/[.!?]/)[0]?.trim() ||
    scene.visualDescription;

  const html = renderMotionTemplateHtml({
    templateId,
    headline,
    calloutBadge: templateId.replace(/_/g, ' '),
    diagramSteps,
    durationSec: Math.max(2.0, durationMs / 1000),
  });

  const mp4Path = path.join(visualsDir, `${scene.sceneId}.motion.mp4`);
  const framesDir = path.join(motionScratchDir ?? path.join(visualsDir, '_motion_frames'), scene.sceneId);
  const rendered = await renderBangMotionToMp4({
    html,
    mp4Path,
    scratchFramesDir: framesDir,
    ffmpegPath,
    width: 1080,
    height: 1920,
    fps: 30,
    onProgress,
  });

  const buf = await readFile(mp4Path);
  const checksum = createHash('sha256').update(buf).digest('hex');
  const assetId = `visual_${scene.sceneId}`;
  const asset: AssetRecord = {
    id: assetId,
    assetType: 'motion_graphic',
    sourceType: 'bang_motion',
    provider: 'bang_motion',
    licenseType: 'Bang Motion Generated (MIT Engine)',
    attributionRequired: false,
    isAiGenerated: false,
    isRealistic: false,
    requiresDisclosure: false,
    localPath: mp4Path,
    checksumSha256: checksum,
    width: rendered.width,
    height: rendered.height,
    durationMs: rendered.durationMs,
    fileSizeBytes: rendered.outputBytes,
  };

  await writeFile(path.join(visualsDir, `${scene.sceneId}.meta.json`), JSON.stringify(asset, null, 2));
  return {
    asset,
    binding: {
      sceneIndex: scene.sceneIndex,
      assetId,
      role: 'primary_visual',
      sortOrder: 0,
      clipStartMs: 0,
      clipDurationMs: durationMs,
    },
  };
}

/**
 * Screens a downloaded stock clip before render to reject mid-clip black segments and green-screen overlays.
 */
export async function screenStockClipWithFfmpeg(
  ffmpegPath: string,
  filePath: string
): Promise<{ clean: boolean; reason?: string }> {
  const blackRes = await runBinary(
    ffmpegPath,
    ['-t', '18', '-i', filePath, '-vf', 'blackdetect=d=0.40:pix_th=0.12', '-an', '-f', 'null', '-'],
    30_000
  );
  if (blackRes.exitCode === 0) {
    const matches = [...blackRes.stderr.matchAll(/black_start:(\d+(?:\.\d+)?)\s+black_end:(\d+(?:\.\d+)?)/g)];
    const hasLongOrMidBlack = matches.some((m) => Number(m[1]) >= 0.30 || Number(m[2]) - Number(m[1]) >= 1.2);
    if (hasLongOrMidBlack) {
      return { clean: false, reason: 'black frames detected' };
    }
  }

  const statRes = await runBinary(
    ffmpegPath,
    ['-t', '6', '-i', filePath, '-vf', 'fps=0.5,signalstats,metadata=mode=print', '-frames:v', '2', '-an', '-f', 'null', '-'],
    20_000
  );
  if (statRes.exitCode === 0) {
    const uVals = [...statRes.stderr.matchAll(/lavfi\.signalstats\.UAVG=(\d+(?:\.\d+)?)/g)].map((m) => Number(m[1]));
    const vVals = [...statRes.stderr.matchAll(/lavfi\.signalstats\.VAVG=(\d+(?:\.\d+)?)/g)].map((m) => Number(m[1]));
    const yVals = [...statRes.stderr.matchAll(/lavfi\.signalstats\.YAVG=(\d+(?:\.\d+)?)/g)].map((m) => Number(m[1]));
    for (let i = 0; i < Math.min(uVals.length, vVals.length, yVals.length); i++) {
      if (uVals[i]! < 85 && vVals[i]! < 85 && yVals[i]! > 80) {
        return { clean: false, reason: 'green-screen dominant frame detected' };
      }
    }
  }

  return { clean: true };
}

/**
 * Generates or fetches the primary visual asset for a single scene (used by both Phase 1 & Phase 2 scene workers).
 */
export async function generateSingleSceneVisual(params: {
  scene: Scene;
  durationMs: number;
  mode: 'mock' | 'live';
  visualsDir: string;
  sampleDir: string;
  stockAdapters: StockMediaAdapter[];
  imageGen: ImageGenAdapter | null;
  enableImageGeneration: boolean;
  usedStockIds: Set<string>;
  forceRegenerate?: boolean;
  ffmpegPath?: string;
  aspectRatio?: '9:16' | '16:9';
  categoryKey?: string;
  motionScratchDir?: string;
  useMotionFallback?: boolean;
  onMotionProgress?: (p: MotionRenderProgress) => Promise<void> | void;
}): Promise<{ asset: AssetRecord; binding: SceneAssetBinding }> {
  const {
    scene,
    durationMs,
    mode,
    visualsDir,
    sampleDir,
    stockAdapters,
    imageGen,
    enableImageGeneration,
    usedStockIds,
    forceRegenerate = false,
    ffmpegPath,
    aspectRatio = '16:9',
    categoryKey,
    motionScratchDir,
    useMotionFallback = false,
    onMotionProgress,
  } = params;

  await mkdir(visualsDir, { recursive: true });
  const localSamples = mode === 'mock' ? await listLocalSampleVisuals(sampleDir) : [];
  const sceneMetaPath = path.join(visualsDir, `${scene.sceneId}.meta.json`);

  if (!forceRegenerate && existsSync(sceneMetaPath)) {
    try {
      const cachedAsset = AssetRecordSchema.parse(JSON.parse(await readFile(sceneMetaPath, 'utf8')));
      if (existsSync(cachedAsset.localPath)) {
        if (cachedAsset.externalId) {
          usedStockIds.add(`${cachedAsset.provider}:${cachedAsset.externalId}`);
        }
        return {
          asset: cachedAsset,
          binding: {
            sceneIndex: scene.sceneIndex,
            assetId: cachedAsset.id,
            role: 'primary_visual',
            sortOrder: 0,
            clipStartMs: 0,
            clipDurationMs: durationMs,
          },
        };
      }
    } catch {
      // Re-fetch if meta file is invalid
    }
  }

  // 0. Selective Bang Motion / Diagram scene rendering (hybrid FFmpeg + Chromium motion engine)
  if (
    (scene.visualStrategy === 'motion_graphic' || scene.visualStrategy === 'diagram') &&
    ffmpegPath &&
    aspectRatio === '9:16'
  ) {
    return renderSceneWithBangMotion({
      scene,
      durationMs,
      visualsDir,
      ffmpegPath,
      categoryKey,
      motionScratchDir,
      onProgress: onMotionProgress,
    });
  }

  // 1. Mock mode local sample visuals
  if (
    mode === 'mock' &&
    localSamples.length > 0 &&
    (scene.visualStrategy === 'local_sample' || scene.sceneIndex % 2 === 0)
  ) {
    const samplePath = localSamples[scene.sceneIndex % localSamples.length]!;
    const buf = await readFile(samplePath);
    const fileStat = await stat(samplePath);
    const checksum = createHash('sha256').update(buf).digest('hex');
    const ext = path.extname(samplePath).toLowerCase();

    const assetId = `visual_${scene.sceneId}`;
    const asset: AssetRecord = {
      id: assetId,
      assetType: ext === '.mp4' ? 'stock_video' : 'local_sample',
      sourceType: 'local_library',
      provider: 'local_sample_library',
      licenseType: 'Local Owned Sample Asset',
      attributionRequired: false,
      isAiGenerated: false,
      isRealistic: false,
      requiresDisclosure: false,
      localPath: samplePath,
      checksumSha256: checksum,
      width: 1920,
      height: 1080,
      fileSizeBytes: fileStat.size,
    };

    return {
      asset,
      binding: {
        sceneIndex: scene.sceneIndex,
        assetId,
        role: 'primary_visual',
        sortOrder: 0,
        clipStartMs: 0,
        clipDurationMs: durationMs,
      },
    };
  }

  // 2. Stock media providers (Pixabay / Pexels / MockStock) with pre-render FFmpeg screening
  if (scene.visualStrategy !== 'ai_image' || !enableImageGeneration) {
    let chosen: StockMediaCandidate | undefined;
    let chosenBuf: Buffer | undefined;
    let chosenPath: string | undefined;
    const wantPortrait = aspectRatio === '9:16';

    for (const adapter of stockAdapters) {
      let candidates: StockMediaCandidate[] = [];
      try {
        candidates = await adapter.searchVisuals(scene.stockSearchQuery, {
          orientation: wantPortrait ? 'portrait' : 'landscape',
          perPage: 10,
          stage: `scene_${scene.sceneIndex}_visual`,
        });
        if (wantPortrait && candidates.length === 0) {
          candidates = await adapter.searchVisuals(scene.stockSearchQuery, {
            orientation: 'landscape',
            perPage: 8,
            stage: `scene_${scene.sceneIndex}_visual_fallback_landscape`,
          });
        }
      } catch {
        continue;
      }
      const shortlisted = rankUnusedCandidates(
        candidates,
        usedStockIds,
        false,
        ffmpegPath && mode === 'live' ? 2 : 1,
        wantPortrait
      );
      for (const candidate of shortlisted) {
        let buf: Buffer;
        try {
          buf = await downloadToBuffer(candidate.downloadUrl);
        } catch {
          usedStockIds.add(`${candidate.provider}:${candidate.externalId}`);
          continue;
        }
        const ext = candidate.mediaType === 'stock_video' ? 'mp4' : 'png';
        const candidatePath = path.join(visualsDir, `${scene.sceneId}.${ext}`);
        await writeFile(candidatePath, buf);

        if (ffmpegPath && mode === 'live' && candidate.mediaType === 'stock_video') {
          const check = await screenStockClipWithFfmpeg(ffmpegPath, candidatePath);
          if (!check.clean && candidate !== shortlisted[shortlisted.length - 1]) {
            usedStockIds.add(`${candidate.provider}:${candidate.externalId}`);
            continue;
          }
        }

        usedStockIds.add(`${candidate.provider}:${candidate.externalId}`);
        chosen = candidate;
        chosenBuf = buf;
        chosenPath = candidatePath;
        break;
      }
      if (chosen) break;
    }

    if (chosen && chosenBuf && chosenPath) {
      const buf = chosenBuf;
      const localPath = chosenPath;
      const checksum = createHash('sha256').update(buf).digest('hex');

      const assetId = `visual_${scene.sceneId}`;
      const sourceType =
        chosen.provider === 'pexels'
          ? 'stock_pexels'
          : chosen.provider === 'pixabay'
            ? 'stock_pixabay'
            : 'mock_placeholder';

      const asset: AssetRecord = {
        id: assetId,
        assetType: chosen.mediaType,
        sourceType,
        provider: chosen.provider,
        externalId: chosen.externalId,
        sourceUrl: chosen.sourceUrl,
        creatorName: chosen.creatorName,
        creatorUrl: chosen.creatorUrl,
        licenseType: chosen.licenseType,
        licenseUrl: chosen.licenseUrl,
        attributionRequired: chosen.attributionRequired,
        requiredCreditText: chosen.attributionRequired
          ? `${chosen.mediaType === 'stock_video' ? 'Video' : 'Photo'} by ${chosen.creatorName} on ${chosen.provider} (${chosen.sourceUrl})`
          : undefined,
        isAiGenerated: false,
        isRealistic: false,
        requiresDisclosure: false,
        localPath,
        checksumSha256: checksum,
        width: chosen.width,
        height: chosen.height,
        durationMs: chosen.durationMs,
        fileSizeBytes: buf.length,
      };

      await writeFile(sceneMetaPath, JSON.stringify(asset, null, 2));
      return {
        asset,
        binding: {
          sceneIndex: scene.sceneIndex,
          assetId,
          role: 'primary_visual',
          sortOrder: 0,
          clipStartMs: 0,
          clipDurationMs: durationMs,
        },
      };
    }
  }

  // 3. AI-generated visuals (ONLY when explicitly enabled)
  if (enableImageGeneration && imageGen) {
    const generated = await imageGen.generateImage(scene.aiImagePrompt, {
      width: 1280,
      height: 720,
      stage: `scene_${scene.sceneIndex}_visual`,
    });
    const localPath = path.join(visualsDir, `${scene.sceneId}.png`);
    await writeFile(localPath, generated.imageBuffer);
    const checksum = createHash('sha256').update(generated.imageBuffer).digest('hex');

    const assetId = `visual_${scene.sceneId}`;
    const asset: AssetRecord = {
      id: assetId,
      assetType: 'ai_image',
      sourceType: mode === 'mock' ? 'mock_placeholder' : 'ai_generated',
      provider: imageGen.providerName,
      licenseType: 'Commercial AI Output',
      attributionRequired: false,
      isAiGenerated: true,
      isRealistic: scene.isRealisticDepiction,
      requiresDisclosure: scene.isRealisticDepiction,
      disclosureReason: scene.isRealisticDepiction
        ? `Scene ${scene.sceneIndex + 1} depicts a realistic synthetic visual.`
        : 'Illustrative/stylized AI visual (non-realistic).',
      localPath,
      checksumSha256: checksum,
      width: generated.width,
      height: generated.height,
      fileSizeBytes: generated.imageBuffer.length,
    };

    return {
      asset,
      binding: {
        sceneIndex: scene.sceneIndex,
        assetId,
        role: 'primary_visual',
        sortOrder: 0,
        clipStartMs: 0,
        clipDurationMs: durationMs,
      },
    };
  }

  // 4. Smart Bang Motion fallback when portrait/live stock has zero clean matches
  if (useMotionFallback && ffmpegPath && aspectRatio === '9:16') {
    return renderSceneWithBangMotion({
      scene,
      durationMs,
      visualsDir,
      ffmpegPath,
      categoryKey,
      motionScratchDir,
      onProgress: onMotionProgress,
    });
  }

  throw new Error(
    `No suitable stock footage or image returned for ${scene.sceneId} (query: "${scene.stockSearchQuery}") and image generation is disabled.`
  );
}

/**
 * Generates or fetches the thumbnail image asset for a video run.
 */
export async function generateThumbnailAsset(params: {
  ffmpegPath: string;
  stockAdapters: StockMediaAdapter[];
  imageGen: ImageGenAdapter | null;
  enableImageGeneration: boolean;
  mode: 'mock' | 'live';
  storyboard: Storyboard;
  thumbnailPath: string;
  usedStockIds: Set<string>;
  fallbackSceneAsset?: AssetRecord;
}): Promise<AssetRecord> {
  const {
    ffmpegPath,
    stockAdapters,
    imageGen,
    enableImageGeneration,
    mode,
    storyboard,
    thumbnailPath,
    usedStockIds,
    fallbackSceneAsset,
  } = params;

  await mkdir(path.dirname(thumbnailPath), { recursive: true });
  const sortedScenes = [...storyboard.scenes].sort((a, b) => a.sceneIndex - b.sceneIndex);

  if (enableImageGeneration && imageGen) {
    const genThumb = await imageGen.generateImage(storyboard.thumbnailPrompt, {
      width: 1920,
      height: 1080,
      stage: 'thumbnail_gen',
    });
    await writeFile(thumbnailPath, genThumb.imageBuffer);
    return {
      id: 'thumbnail_main',
      assetType: 'thumbnail',
      sourceType: mode === 'mock' ? 'mock_placeholder' : 'ai_generated',
      provider: imageGen.providerName,
      licenseType: 'Commercial AI Output',
      attributionRequired: false,
      isAiGenerated: mode !== 'mock',
      isRealistic: storyboard.thumbnailIsRealistic && mode !== 'mock',
      requiresDisclosure: storyboard.thumbnailIsRealistic && mode !== 'mock',
      disclosureReason:
        storyboard.thumbnailIsRealistic && mode !== 'mock'
          ? 'Thumbnail contains realistic synthetic imagery.'
          : 'Graphic/non-realistic thumbnail.',
      localPath: thumbnailPath,
      checksumSha256: createHash('sha256').update(genThumb.imageBuffer).digest('hex'),
      width: 1920,
      height: 1080,
      fileSizeBytes: genThumb.imageBuffer.length,
    };
  }

  if (mode === 'live') {
    let thumbCandidate: StockMediaCandidate | undefined;
    const thumbQuery = sortedScenes[0]?.stockSearchQuery ?? 'artificial intelligence technology';
    for (const adapter of stockAdapters) {
      const candidates = await adapter.searchVisuals(thumbQuery, {
        orientation: 'landscape',
        perPage: 10,
        stage: 'thumbnail_stock',
      });
      thumbCandidate = rankUnusedCandidates(candidates, usedStockIds, true, 1)[0];
      if (thumbCandidate) {
        usedStockIds.add(`${thumbCandidate.provider}:${thumbCandidate.externalId}`);
        break;
      }
    }

    if (!thumbCandidate) {
      throw new Error(`Pixabay returned no suitable landscape stock photo for thumbnail (query: "${thumbQuery}").`);
    }

    let thumbSourceMeta = thumbCandidate;
    try {
      const rawBuf = await downloadToBuffer(thumbCandidate.downloadUrl);
      const rawTemp = `${thumbnailPath}.raw`;
      await writeFile(rawTemp, rawBuf);
      try {
        const convRes = await runBinary(ffmpegPath, [
          '-y',
          '-i',
          rawTemp,
          '-vf',
          'scale=1920:1080:force_original_aspect_ratio=increase,crop=1920:1080',
          '-frames:v',
          '1',
          thumbnailPath,
        ]);
        if (convRes.exitCode !== 0) {
          throw new Error(`Failed converting Pixabay thumbnail to 1920x1080 PNG: ${convRes.stderr}`);
        }
      } finally {
        await rm(rawTemp, { force: true }).catch(() => undefined);
      }
    } catch (downloadErr) {
      if (!fallbackSceneAsset || !existsSync(fallbackSceneAsset.localPath)) {
        throw downloadErr;
      }
      const extractRes = await runBinary(ffmpegPath, [
        '-y',
        '-ss',
        '1.5',
        '-i',
        fallbackSceneAsset.localPath,
        '-vf',
        'scale=1920:1080:force_original_aspect_ratio=increase,crop=1920:1080',
        '-frames:v',
        '1',
        thumbnailPath,
      ]);
      if (extractRes.exitCode !== 0) {
        throw downloadErr;
      }
      thumbSourceMeta = {
        externalId: fallbackSceneAsset.externalId ?? 'scene_001',
        mediaType: 'stock_image',
        provider: fallbackSceneAsset.provider,
        downloadUrl: fallbackSceneAsset.sourceUrl ?? '',
        sourceUrl: fallbackSceneAsset.sourceUrl ?? '',
        creatorName: fallbackSceneAsset.creatorName ?? 'Pixabay Creator',
        creatorUrl: fallbackSceneAsset.creatorUrl ?? 'https://pixabay.com',
        width: 1920,
        height: 1080,
        licenseType: fallbackSceneAsset.licenseType,
        licenseUrl: fallbackSceneAsset.licenseUrl ?? 'https://pixabay.com/service/license-summary/',
        attributionRequired: fallbackSceneAsset.attributionRequired,
      };
    }

    const pngBuf = await readFile(thumbnailPath);
    return {
      id: 'thumbnail_main',
      assetType: 'thumbnail',
      sourceType: thumbSourceMeta.provider === 'pexels' ? 'stock_pexels' : 'stock_pixabay',
      provider: thumbSourceMeta.provider,
      externalId: thumbSourceMeta.externalId,
      sourceUrl: thumbSourceMeta.sourceUrl,
      creatorName: thumbSourceMeta.creatorName,
      creatorUrl: thumbSourceMeta.creatorUrl,
      licenseType: thumbSourceMeta.licenseType,
      licenseUrl: thumbSourceMeta.licenseUrl,
      attributionRequired: thumbSourceMeta.attributionRequired,
      requiredCreditText: thumbSourceMeta.attributionRequired
        ? `Thumbnail photo by ${thumbSourceMeta.creatorName} on ${thumbSourceMeta.provider} (${thumbSourceMeta.sourceUrl})`
        : undefined,
      isAiGenerated: false,
      isRealistic: false,
      requiresDisclosure: false,
      localPath: thumbnailPath,
      checksumSha256: createHash('sha256').update(pngBuf).digest('hex'),
      width: 1920,
      height: 1080,
      fileSizeBytes: pngBuf.length,
    };
  }

  const mockBuf = createSolidPngBuffer(1920, 1080, [18, 36, 68]);
  await writeFile(thumbnailPath, mockBuf);
  return {
    id: 'thumbnail_main',
    assetType: 'thumbnail',
    sourceType: 'mock_placeholder',
    provider: 'local_thumbnail_fallback',
    licenseType: 'Mock Placeholder Thumbnail',
    attributionRequired: false,
    isAiGenerated: false,
    isRealistic: false,
    requiresDisclosure: false,
    localPath: thumbnailPath,
    checksumSha256: createHash('sha256').update(mockBuf).digest('hex'),
    width: 1920,
    height: 1080,
    fileSizeBytes: mockBuf.length,
  };
}

/**
 * Resolves visuals per scene in strict preference order:
 * - In mock mode: local sample assets / mock stock / optional mock image gen.
 * - In live mode: real stock media (Pixabay/Pexels) -> optional AI gen (if enabled); NEVER placeholders.
 */
export async function generateVisualAssets(params: {
  ffmpegPath: string;
  stockAdapters: StockMediaAdapter[];
  imageGen: ImageGenAdapter | null;
  enableImageGeneration: boolean;
  mode: 'mock' | 'live';
  storyboard: Storyboard;
  sceneDurationsMs: Map<number, number>;
  visualsDir: string;
  thumbnailPath: string;
  sampleDir: string;
}): Promise<{ assets: AssetRecord[]; bindings: SceneAssetBinding[]; thumbnailAsset: AssetRecord }> {
  const {
    ffmpegPath,
    stockAdapters,
    imageGen,
    enableImageGeneration,
    mode,
    storyboard,
    sceneDurationsMs,
    visualsDir,
    thumbnailPath,
    sampleDir,
  } = params;

  const usedStockIds = new Set<string>();
  const sceneResults: Array<{ asset: AssetRecord; binding: SceneAssetBinding }> = [];
  const sortedScenes = [...storyboard.scenes].sort((a, b) => a.sceneIndex - b.sceneIndex);

  for (const scene of sortedScenes) {
    const durationMs = sceneDurationsMs.get(scene.sceneIndex) ?? scene.estimatedDurationMs;
    const single = await generateSingleSceneVisual({
      scene,
      durationMs,
      mode,
      visualsDir,
      sampleDir,
      stockAdapters,
      imageGen,
      enableImageGeneration,
      usedStockIds,
    });
    sceneResults.push(single);
  }

  const thumbAsset = await generateThumbnailAsset({
    ffmpegPath,
    stockAdapters,
    imageGen,
    enableImageGeneration,
    mode,
    storyboard,
    thumbnailPath,
    usedStockIds,
    fallbackSceneAsset: sceneResults[0]?.asset,
  });

  return {
    assets: [...sceneResults.map((r) => r.asset), thumbAsset],
    bindings: sceneResults.map((r) => r.binding),
    thumbnailAsset: thumbAsset,
  };
}
