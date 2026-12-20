import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { LLMAdapter, TTSAdapter, TTSSynthesisResult } from '../src/adapters/interfaces.js';
import { createSolidPngBuffer, createToneWavBuffer } from '../src/adapters/mock/mockProviders.js';
import { loadEnv } from '../src/config/env.js';
import {
  calibrateShortsScriptDuration,
  evaluateShortsDurationWindow,
} from '../src/pipeline/durationController.js';
import { runQualityAssurance } from '../src/pipeline/qa.js';
import { renderVideoWithFfmpeg } from '../src/pipeline/renderer.js';
import { buildVerticalVideoFilter } from '../src/pipeline/safeZones.js';
import { buildDurationProportionalCues, formatAssDocument } from '../src/pipeline/subtitles.js';
import { AssetRecord, Scene, SceneAssetBinding, ScriptDocument } from '../src/types/pipeline.js';
import { resolveMediaBinaries } from '../src/utils/binaryPaths.js';
import { runBinary } from '../src/utils/processRunner.js';

const tempDirs: string[] = [];

afterAll(async () => {
  for (const dir of tempDirs) {
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
});

describe('Stage 4 Vertical 9:16 Shorts Renderer & Duration Controller', () => {
  it('enforces 27-33s compliance window on the 30s Shorts preset', () => {
    const tooShort = evaluateShortsDurationWindow(25_000, 30);
    expect(tooShort.withinWindow).toBe(false);
    expect(tooShort.undershootMs).toBe(2000);

    const tooLong = evaluateShortsDurationWindow(40_300, 30);
    expect(tooLong.withinWindow).toBe(false);
    expect(tooLong.overshootMs).toBe(7300);

    const compliant = evaluateShortsDurationWindow(29_500, 30);
    expect(compliant.withinWindow).toBe(true);
    expect(compliant.overshootMs).toBe(0);
    expect(compliant.undershootMs).toBe(0);
  });

  it('calibrates Shorts script naturally using measured WAV duration until inside 27-33s', async () => {
    let synthesizeCount = 0;
    const fakeTts: TTSAdapter = {
      providerName: 'fake_kokoro',
      async synthesizeText(text: string): Promise<TTSSynthesisResult> {
        synthesizeCount++;
        const words = text.trim().split(/\s+/).length;
        // Simulate ~2.3 words/sec speaking rate so 92 words = 40s, 68 words = 29.5s
        const durationMs = Math.round((words / 2.3) * 1000);
        return {
          audioBuffer: createToneWavBuffer(500, 320),
          sampleRateHz: 24000,
          durationMs,
          provider: 'fake_kokoro',
        };
      },
    };

    const initialScript: ScriptDocument = {
      workingTitle: 'Why AI Agents Fail Silent Loops',
      hook: 'Most AI agents loop forever until one state guard catches them.',
      introduction: 'Your agent burns tokens when tools return ambiguous errors.',
      chapters: [
        {
          heading: 'Bounded Retries',
          narration: Array.from({ length: 65 }, (_, i) => `word${i}`).join(' '),
          visualNotes: 'Workflow state machine',
          estimatedDurationSec: 22,
        },
      ],
      conclusion: 'Always fence every stage.',
      callToAction: 'Follow for more engineering breakdowns.',
      fullNarrationText: Array.from({ length: 92 }, (_, i) => `word${i}`).join(' '),
      estimatedDurationSec: 40,
      targetAudience: 'engineers',
      narrationStyle: 'analytical',
    };

    const fakeLlm: LLMAdapter = {
      providerName: 'fake_gemini',
      async generateStructured<T>(): Promise<T> {
        const revisedWords = Array.from({ length: 68 }, (_, i) => `clean${i}`).join(' ');
        const revised: ScriptDocument = {
          ...initialScript,
          chapters: [
            {
              heading: 'Bounded Retries',
              narration: revisedWords,
              visualNotes: 'Workflow state machine',
              estimatedDurationSec: 28,
            },
          ],
          fullNarrationText: revisedWords,
          estimatedDurationSec: 30,
        };
        return revised as T;
      },
    };

    const calibrated = await calibrateShortsScriptDuration({
      llm: fakeLlm,
      tts: fakeTts,
      topicInput: {
        topic: 'AI Agents',
        audience: 'engineers',
        language: 'en',
        targetDurationSec: 30,
        narrationStyle: 'analytical',
        aspectRatio: '9:16',
      },
      initialScript,
      voice: 'am_michael',
    });

    expect(synthesizeCount).toBe(2);
    expect(calibrated.revisionCount).toBe(1);
    expect(calibrated.evaluation.withinWindow).toBe(true);
    expect(calibrated.evaluation.measuredNarrationMs).toBeGreaterThanOrEqual(27_000);
    expect(calibrated.evaluation.measuredNarrationMs).toBeLessThanOrEqual(33_000);
  });

  it('builds 9:16 cover crop and blurred backdrop filters for wide UI assets without stretching', () => {
    const standardFilter = buildVerticalVideoFilter({ sourceWidth: 1920, sourceHeight: 1080, fps: 30 });
    expect(standardFilter).toContain('scale=1080:1920:force_original_aspect_ratio=increase,crop=1080:1920,fps=30');

    const diagramFilter = buildVerticalVideoFilter({
      sourceWidth: 1920,
      sourceHeight: 1080,
      preserveLandscapeCenter: true,
      fps: 30,
    });
    expect(diagramFilter).toContain('gblur=sigma=24');
    expect(diagramFilter).toContain('overlay=(W-w)/2:(H-h)/2-110');
    expect(diagramFilter).toContain('fps=30');
  });

  it('formats 1080x1920 ASS subtitles inside safe margins with zero intro/outro slates', () => {
    const cues = buildDurationProportionalCues(
      'Most AI pipelines fail silently without strict database leases.',
      4000,
      0,
      0
    );
    const ass = formatAssDocument(cues, {
      aspectRatio: '9:16',
      sceneCallouts: [{ startMs: 200, endMs: 3000, text: 'DATABASE LEASES' }],
    });

    expect(ass).toContain('PlayResX: 1080');
    expect(ass).toContain('PlayResY: 1920');
    expect(ass).toContain(',72,180,470,1');
    expect(ass).not.toContain(',CardTitle,');
    expect(ass).not.toContain(',CardOutro,');
    expect(ass).toContain('Dialogue: 0,0:00:00.00');
    expect(ass).toContain('SceneCallout');
  });

  it(
    'renders a real 1080x1920 30fps 28s Shorts MP4 with immediate 0:00 hook and passes QA',
    async () => {
      const env = loadEnv({ PIPELINE_MODE: 'mock' });
      const { ffmpegPath, ffprobePath } = resolveMediaBinaries(env);

      const dir = await mkdtemp(path.join(os.tmpdir(), 'ytf-shorts-stage4-'));
      tempDirs.push(dir);
      const assetsDir = path.join(dir, 'assets');
      await mkdir(assetsDir, { recursive: true });

      const sceneColors: Array<[number, number, number]> = [
        [28, 72, 168],
        [18, 128, 112],
        [142, 62, 168],
        [188, 92, 34],
      ];

      const scenes: Scene[] = [];
      const assets: AssetRecord[] = [];
      const bindings: SceneAssetBinding[] = [];
      const subtitleCues = [];
      let cursorMs = 0;

      for (let i = 0; i < 4; i++) {
        const sceneDurMs = 7000;
        const wavPath = path.join(assetsDir, `voice_${i}.wav`);
        const imgPath = path.join(assetsDir, `visual_${i}.png`);
        await writeFile(wavPath, createToneWavBuffer(sceneDurMs, 260 + i * 50));
        await writeFile(imgPath, createSolidPngBuffer(1080, 1920, sceneColors[i]!));

        const narrationText = `Scene ${i + 1} delivers crisp vertical Shorts pacing right from zero seconds.`;
        const voiceAssetId = `voice_${i}`;
        const visAssetId = `vis_${i}`;

        scenes.push({
          sceneId: `scene_00${i + 1}`,
          sceneIndex: i,
          narrationText,
          subtitleText: narrationText,
          visualDescription: `Vertical abstract gradient ${i + 1}`,
          visualStrategy: 'local_fallback',
          onScreenText: `KEY FACT ${i + 1}`,
          stockSearchQuery: 'technology server',
          aiImagePrompt: 'Clean tech gradient',
          isRealisticDepiction: false,
          animationType: 'ken_burns_in',
          transitionType: i === 0 ? 'cut' : 'crossfade',
          estimatedDurationMs: sceneDurMs,
          assetRequirements: ['9:16 vertical visual'],
        });

        assets.push(
          {
            id: voiceAssetId,
            assetType: 'voiceover_audio',
            sourceType: 'tts',
            provider: 'kokoro',
            licenseType: 'local_tts',
            attributionRequired: false,
            isAiGenerated: false,
            isRealistic: false,
            requiresDisclosure: false,
            localPath: wavPath,
            checksumSha256: '0'.repeat(64),
            sampleRateHz: 24000,
            durationMs: sceneDurMs,
          },
          {
            id: visAssetId,
            assetType: 'stock_image',
            sourceType: 'local_fallback',
            provider: 'local_fallback',
            licenseType: 'internal',
            attributionRequired: false,
            isAiGenerated: false,
            isRealistic: false,
            requiresDisclosure: false,
            localPath: imgPath,
            checksumSha256: '0'.repeat(64),
            width: 1080,
            height: 1920,
          }
        );

        bindings.push(
          { sceneIndex: i, assetId: voiceAssetId, role: 'voiceover', clipStartMs: 0, clipDurationMs: sceneDurMs },
          { sceneIndex: i, assetId: visAssetId, role: 'primary_visual', clipStartMs: 0, clipDurationMs: sceneDurMs }
        );

        subtitleCues.push(...buildDurationProportionalCues(narrationText, sceneDurMs, cursorMs, subtitleCues.length + 1));
        cursorMs += sceneDurMs;
      }

      const masterPath = path.join(dir, 'master_shorts.mp4');
      const previewPath = path.join(dir, 'preview_shorts.mp4');
      const assPath = path.join(dir, 'shorts.ass');
      const scratchDir = path.join(dir, 'scratch');

      const rendered = await renderVideoWithFfmpeg({
        ffmpegPath,
        videoTitle: 'Vertical Shorts Proof',
        outroText: '',
        scenes,
        assets,
        bindings,
        subtitleCues,
        totalNarrationDurationMs: cursorMs,
        masterPath,
        previewPath,
        assPath,
        scratchDir,
        aspectRatio: '9:16',
        fps: 30,
      });

      expect(rendered.expectedTotalDurationMs).toBe(28_000);

      const qa = await runQualityAssurance({
        ffmpegPath,
        ffprobePath,
        masterPath,
        previewPath,
        scenes,
        subtitleCues,
        assets,
        bindings,
        compiledCredits: '',
        expectedTotalDurationMs: rendered.expectedTotalDurationMs,
        totalNarrationDurationMs: cursorMs,
        expectedAspectRatio: '9:16',
        expectedNarrationStartMs: 0,
        expectedFps: 30,
        targetDurationRangeMs: { minMs: 27_000, maxMs: 33_000 },
      });

      expect(qa.passed).toBe(true);
      expect(qa.masterWidth).toBe(1080);
      expect(qa.masterHeight).toBe(1920);
      expect(qa.aspectRatio).toBe('9:16');
      expect(qa.blackFrameSegments).toBe(0);
      expect(qa.checks.find((c) => c.name === 'frame_rate_match')?.passed).toBe(true);

      // Extract a visible sample frame to scratch for inspection and verify it generates cleanly
      const frameOut =
        process.env.YTF_INSPECT_FRAME_PATH ?? path.join(dir, 'frame_02s.png');
      const snap = await runBinary(ffmpegPath, [
        '-y',
        '-ss',
        '00:00:02.000',
        '-i',
        masterPath,
        '-frames:v',
        '1',
        frameOut,
      ]);
      expect(snap.exitCode).toBe(0);
    },
    120_000
  );
});
