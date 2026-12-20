import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { StockMediaAdapter } from '../src/adapters/interfaces.js';
import { createSolidPngBuffer, createToneWavBuffer } from '../src/adapters/mock/mockProviders.js';
import { loadEnv } from '../src/config/env.js';
import { validateBangMotionHtml } from '../src/motion/antiPptValidator.js';
import { bundleLocalGsapIntoHtml } from '../src/motion/puppeteerSceneRenderer.js';
import {
  MotionTemplateId,
  renderMotionTemplateHtml,
  selectMotionTemplateForScene,
} from '../src/motion/templates.js';
import { runQualityAssurance } from '../src/pipeline/qa.js';
import { renderVideoWithFfmpeg } from '../src/pipeline/renderer.js';
import { buildDurationProportionalCues } from '../src/pipeline/subtitles.js';
import { generateSingleSceneVisual } from '../src/pipeline/visualGenerator.js';
import { AssetRecord, Scene, SceneAssetBinding } from '../src/types/pipeline.js';
import { resolveMediaBinaries } from '../src/utils/binaryPaths.js';

const tempDirs: string[] = [];

afterAll(async () => {
  for (const dir of tempDirs) {
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
});

describe('Stage 5 — Bang Motion 6 Templates & Smart Visual Selection', () => {
  it('validates all 6 category-matched Bang Motion templates and bundles local GSAP offline', async () => {
    const templates: MotionTemplateId[] = [
      'editorial_journalism',
      'tech_hud',
      'collage_paper',
      'punchy_pop',
      'scoreboard_telemetry',
      'data_flow_diagram',
    ];

    for (const templateId of templates) {
      const html = renderMotionTemplateHtml({
        templateId,
        headline: 'How Queue Fencing Stops 2x Billing',
        calloutBadge: templateId.replace(/_/g, ' '),
        durationSec: 2.5,
      });

      const validation = validateBangMotionHtml(html);
      expect(validation.passed, `${templateId} failed: ${JSON.stringify(validation.checks)}`).toBe(true);

      const bundled = await bundleLocalGsapIntoHtml(html);
      expect(bundled).toContain('gsap');
      expect(bundled).not.toContain('https://cdnjs');
    }

    expect(selectMotionTemplateForScene({ categoryKey: 'politics' })).toBe('editorial_journalism');
    expect(selectMotionTemplateForScene({ categoryKey: 'technology_ai' })).toBe('tech_hud');
    expect(selectMotionTemplateForScene({ categoryKey: 'interesting_facts' })).toBe('collage_paper');
    expect(selectMotionTemplateForScene({ categoryKey: 'comedy_memes' })).toBe('punchy_pop');
    expect(selectMotionTemplateForScene({ categoryKey: 'sports' })).toBe('scoreboard_telemetry');
    expect(
      selectMotionTemplateForScene({
        categoryKey: 'technology_ai',
        visualStrategy: 'diagram',
        visualDescription: 'Queue -> Worker -> Storage architecture workflow',
      })
    ).toBe('data_flow_diagram');
  });

  it('prefers portrait candidates on 9:16 and falls back to Bang Motion instead of blank placeholders', async () => {
    const env = loadEnv({ PIPELINE_MODE: 'mock' });
    const { ffmpegPath, ffprobePath } = resolveMediaBinaries(env);
    const dir = await mkdtemp(path.join(os.tmpdir(), 'ytf-stage5-vis-'));
    tempDirs.push(dir);
    const visualsDir = path.join(dir, 'visuals');
    const audioDir = path.join(dir, 'audio');
    await mkdir(visualsDir, { recursive: true });
    await mkdir(audioDir, { recursive: true });

    const mixedStockAdapter: StockMediaAdapter = {
      providerName: 'pexels',
      async searchVisuals() {
        const landscapeB64 = createSolidPngBuffer(1920, 1080, [80, 90, 120]).toString('base64');
        const portraitB64 = createSolidPngBuffer(1080, 1920, [20, 120, 170]).toString('base64');
        return [
          {
            externalId: 'land-1',
            mediaType: 'stock_image',
            provider: 'pexels',
            downloadUrl: `data:image/png;base64,${landscapeB64}`,
            sourceUrl: 'https://www.pexels.com/photo/land-1/',
            creatorName: 'Land Author',
            creatorUrl: 'https://www.pexels.com/@land',
            width: 1920,
            height: 1080,
            licenseType: 'Pexels License',
            licenseUrl: 'https://www.pexels.com/license/',
            attributionRequired: true,
          },
          {
            externalId: 'port-2',
            mediaType: 'stock_image',
            provider: 'pexels',
            downloadUrl: `data:image/png;base64,${portraitB64}`,
            sourceUrl: 'https://www.pexels.com/photo/port-2/',
            creatorName: 'Port Author',
            creatorUrl: 'https://www.pexels.com/@port',
            width: 1080,
            height: 1920,
            licenseType: 'Pexels License',
            licenseUrl: 'https://www.pexels.com/license/',
            attributionRequired: true,
          },
        ];
      },
    };

    const emptyStockAdapter: StockMediaAdapter = {
      providerName: 'pixabay',
      async searchVisuals() {
        return [];
      },
    };

    const sceneDiagram: Scene = {
      sceneId: 'scene_001',
      sceneIndex: 0,
      narrationText: 'Requests enter the queue, pass database lease checks, then trigger FFmpeg cleanly.',
      subtitleText: 'Requests enter the queue, pass database lease checks, then trigger FFmpeg cleanly.',
      visualDescription: 'System flow diagram: Queue -> Lease Guard -> FFmpeg',
      visualStrategy: 'diagram',
      onScreenText: 'LEASE PIPELINE',
      stockSearchQuery: 'server architecture',
      aiImagePrompt: 'Diagram',
      isRealisticDepiction: false,
      animationType: 'ken_burns_in',
      transitionType: 'cut',
      estimatedDurationMs: 2500,
      assetRequirements: ['9:16 vertical visual'],
    };

    const sceneFallbackMotion: Scene = {
      sceneId: 'scene_002',
      sceneIndex: 1,
      narrationText: '92% of silent failures vanish once each stage validates real outputs.',
      subtitleText: '92% of silent failures vanish once each stage validates real outputs.',
      visualDescription: 'Metric callout showing 92% fewer failures',
      visualStrategy: 'stock',
      onScreenText: '92% FEWER BUGS',
      stockSearchQuery: 'no results match query',
      aiImagePrompt: 'Chart',
      isRealisticDepiction: false,
      animationType: 'ken_burns_in',
      transitionType: 'crossfade',
      estimatedDurationMs: 2500,
      assetRequirements: ['9:16 vertical visual'],
    };

    const scenePortraitStock: Scene = {
      sceneId: 'scene_003',
      sceneIndex: 2,
      narrationText: 'Portrait stock footage fills vertical Shorts cleanly without awkward side cropping.',
      subtitleText: 'Portrait stock footage fills vertical Shorts cleanly without awkward side cropping.',
      visualDescription: 'Portrait engineer coding on laptop',
      visualStrategy: 'stock',
      onScreenText: 'PORTRAIT FIT',
      stockSearchQuery: 'software developer',
      aiImagePrompt: 'Developer',
      isRealisticDepiction: false,
      animationType: 'ken_burns_in',
      transitionType: 'crossfade',
      estimatedDurationMs: 2500,
      assetRequirements: ['9:16 vertical visual'],
    };

    const usedStockIds = new Set<string>();
    const resDiagram = await generateSingleSceneVisual({
      scene: sceneDiagram,
      durationMs: 2500,
      mode: 'live',
      visualsDir,
      sampleDir: path.join(dir, 'samples'),
      stockAdapters: [mixedStockAdapter],
      imageGen: null,
      enableImageGeneration: false,
      usedStockIds,
      ffmpegPath,
      aspectRatio: '9:16',
      categoryKey: 'technology_ai',
    });
    expect(resDiagram.asset.assetType).toBe('motion_graphic');
    expect(resDiagram.asset.sourceType).toBe('bang_motion');
    expect(resDiagram.asset.width).toBe(1080);
    expect(resDiagram.asset.height).toBe(1920);

    const resFallback = await generateSingleSceneVisual({
      scene: sceneFallbackMotion,
      durationMs: 2500,
      mode: 'live',
      visualsDir,
      sampleDir: path.join(dir, 'samples'),
      stockAdapters: [emptyStockAdapter],
      imageGen: null,
      enableImageGeneration: false,
      usedStockIds,
      ffmpegPath,
      aspectRatio: '9:16',
      categoryKey: 'interesting_facts',
      useMotionFallback: true,
    });
    expect(resFallback.asset.assetType).toBe('motion_graphic');
    expect(resFallback.asset.sourceType).toBe('bang_motion');

    const resPortrait = await generateSingleSceneVisual({
      scene: scenePortraitStock,
      durationMs: 2500,
      mode: 'live',
      visualsDir,
      sampleDir: path.join(dir, 'samples'),
      stockAdapters: [mixedStockAdapter],
      imageGen: null,
      enableImageGeneration: false,
      usedStockIds,
      ffmpegPath,
      aspectRatio: '9:16',
      categoryKey: 'technology_ai',
    });
    expect(resPortrait.asset.externalId).toBe('port-2');
    expect(resPortrait.asset.width).toBe(1080);
    expect(resPortrait.asset.height).toBe(1920);
    expect(resPortrait.asset.attributionRequired).toBe(true);

    // Hybrid render of Bang Motion MP4s + Portrait stock into final 1080x1920 30fps Shorts MP4
    const scenes = [sceneDiagram, sceneFallbackMotion, scenePortraitStock];
    const assets: AssetRecord[] = [resDiagram.asset, resFallback.asset, resPortrait.asset];
    const bindings: SceneAssetBinding[] = [resDiagram.binding, resFallback.binding, resPortrait.binding];
    const subtitleCues = [];
    let cursorMs = 0;

    for (const s of scenes) {
      const voicePath = path.join(audioDir, `${s.sceneId}.wav`);
      await writeFile(voicePath, createToneWavBuffer(2500, 300 + s.sceneIndex * 40));
      const voiceId = `voice_${s.sceneId}`;
      assets.push({
        id: voiceId,
        assetType: 'voiceover',
        sourceType: 'kokoro_tts',
        provider: 'kokoro',
        licenseType: 'local',
        attributionRequired: false,
        isAiGenerated: false,
        isRealistic: false,
        requiresDisclosure: false,
        localPath: voicePath,
        checksumSha256: '0'.repeat(64),
        sampleRateHz: 24000,
        durationMs: 2500,
      });
      bindings.push({
        sceneIndex: s.sceneIndex,
        assetId: voiceId,
        role: 'voiceover',
        sortOrder: 0,
        clipStartMs: 0,
        clipDurationMs: 2500,
      });
      subtitleCues.push(...buildDurationProportionalCues(s.narrationText, 2500, cursorMs, subtitleCues.length + 1));
      cursorMs += 2500;
    }

    const masterPath = path.join(dir, 'hybrid_shorts.mp4');
    const previewPath = path.join(dir, 'hybrid_preview.mp4');
    const rendered = await renderVideoWithFfmpeg({
      ffmpegPath,
      videoTitle: 'Hybrid Bang Motion Shorts',
      outroText: '',
      scenes,
      assets,
      bindings,
      subtitleCues,
      totalNarrationDurationMs: cursorMs,
      masterPath,
      previewPath,
      assPath: path.join(dir, 'hybrid.ass'),
      scratchDir: path.join(dir, 'render_scratch'),
      aspectRatio: '9:16',
      fps: 30,
    });

    const qa = await runQualityAssurance({
      ffmpegPath,
      ffprobePath,
      masterPath,
      previewPath,
      scenes,
      subtitleCues,
      assets,
      bindings,
      compiledCredits: resPortrait.asset.requiredCreditText ?? '',
      expectedTotalDurationMs: rendered.expectedTotalDurationMs,
      totalNarrationDurationMs: cursorMs,
      expectedAspectRatio: '9:16',
      expectedNarrationStartMs: 0,
      expectedFps: 30,
    });

    expect(qa.passed).toBe(true);
    expect(qa.masterWidth).toBe(1080);
    expect(qa.masterHeight).toBe(1920);
    expect(qa.blackFrameSegments).toBe(0);
  }, 180_000);
});
