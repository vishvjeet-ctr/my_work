import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { loadEnv } from '../src/config/env.js';
import { validateBangMotionHtml } from '../src/motion/antiPptValidator.js';
import { renderBangMotionToMp4 } from '../src/motion/puppeteerSceneRenderer.js';
import { resolveMediaBinaries } from '../src/utils/binaryPaths.js';
import { runBinary } from '../src/utils/processRunner.js';

const tempDirs: string[] = [];

afterAll(async () => {
  for (const dir of tempDirs) {
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
});

/**
 * Minimal offline-bundled vertical 1080x1920 Bang Motion prototype (MIT Bang Tutorial rig).
 */
function buildPrototypeVerticalHtml(): string {
  return `<!doctype html>
<html lang="en">
<!-- Adapted from Bang Motion (https://github.com/bangtutorial/bang-motion) - MIT - Copyright (c) 2026 Bang Tutorial -->
<head>
<meta charset="utf-8">
<style>
  html, body { margin: 0; width: 1080px; height: 1920px; background: #070b14; overflow: hidden; font-family: system-ui, "Segoe UI", Arial, sans-serif; color: #f8fafc; }
  #stage { position: relative; width: 1080px; height: 1920px; overflow: hidden; background: radial-gradient(circle at 30% 20%, #172554 0%, #070b14 68%); }
  #world { position: absolute; inset: 0; transform-origin: 540px 760px; will-change: transform; }
  .grid { position: absolute; inset: -300px; background-image: radial-gradient(rgba(56,189,248,0.22) 2px, transparent 2px); background-size: 48px 48px; }
  .card { position: absolute; left: 72px; width: 780px; top: 340px; padding: 48px; border-radius: 28px; background: rgba(15, 23, 42, 0.88); border: 2px solid rgba(56, 189, 248, 0.45); box-shadow: 0 28px 80px rgba(0, 0, 0, 0.55); opacity: 0; }
  .metric { font-size: 132px; font-weight: 800; letter-spacing: -0.04em; color: #38bdf8; line-height: 1; }
  .label { font-size: 36px; font-weight: 700; letter-spacing: 0.12em; text-transform: uppercase; color: #94a3b8; margin-top: 14px; }
  .line { position: absolute; left: 72px; width: 780px; top: 820px; font-size: 74px; font-weight: 800; line-height: 1.08; color: #f8fafc; opacity: 0; }
  .pill { display: inline-block; padding: 4px 18px; border-radius: 14px; background: #0284c7; color: #fff; }
  svg.conn { position: absolute; left: 72px; top: 220px; width: 820px; height: 960px; overflow: visible; }
  .vig { position: absolute; inset: 0; pointer-events: none; background: radial-gradient(circle at 50% 42%, transparent 52%, rgba(2,6,23,0.65) 100%); }
</style>
</head>
<body>
<div id="stage">
  <div id="world">
    <div class="grid" id="grid"></div>
    <svg class="conn" viewBox="0 0 820 960">
      <path id="trace" d="M 40 480 L 40 60 L 760 60 L 760 120" fill="none" stroke="#38bdf8" stroke-width="6" stroke-linecap="round" stroke-dasharray="1300" stroke-dashoffset="1300"/>
    </svg>
    <div class="card" id="cardA">
      <div class="metric" id="num">0ms</div>
      <div class="label">AGENT RESPONSE WINDOW</div>
    </div>
    <div class="line" id="line1">Agents fail when <span class="pill">state</span> breaks</div>
  </div>
  <div class="vig"></div>
</div>
<!-- GSAP_BUNDLE -->
<script>
  const W = 1080, H = 1920, DUR = 3.0;
  const world = document.getElementById('world');
  const grid = document.getElementById('grid');
  const numEl = document.getElementById('num');
  const cam = { x: -40, y: 30, scale: 1.06, gx: 0 };
  function applyCam() {
    world.style.transform = 'translate3d(' + cam.x.toFixed(2) + 'px,' + cam.y.toFixed(2) + 'px,0) scale(' + cam.scale.toFixed(4) + ')';
    grid.style.transform = 'translate3d(' + cam.gx.toFixed(2) + 'px,0,0)';
  }
  const tl = gsap.timeline({ paused: true });
  const counter = { v: 0 };
  tl.set('#cardA', { y: 40, opacity: 0 }, 0)
    .to(cam, { x: 0, y: 0, scale: 1.0, gx: -36, duration: 1.4, ease: 'power2.out', onUpdate: applyCam }, 0)
    .to('#cardA', { y: 0, opacity: 1, duration: 0.75, ease: 'power3.out' }, 0.15)
    .to('#trace', { strokeDashoffset: 0, duration: 1.1, ease: 'power2.inOut' }, 0.3)
    .to(counter, { v: 30, duration: 1.1, ease: 'power2.out', onUpdate: () => { numEl.textContent = Math.round(counter.v) + 'ms'; } }, 0.35)
    .to('#line1', { y: -12, opacity: 1, duration: 0.6, ease: 'power3.out' }, 0.9)
    .to(cam, { x: 14, y: -18, scale: 1.035, gx: -72, duration: 1.6, ease: 'sine.inOut', onUpdate: applyCam }, 1.4)
    .to({}, { duration: 0.01 }, DUR);

  window.OPENER = {
    W, H, DURATION: DUR, tl, ready: true,
    seek(t) { tl.pause(t, false); applyCam(); }
  };
  applyCam();
</script>
</body>
</html>`;
}

describe('Stage 5 Decision A — Bang Motion Vertical Prototype & Anti-PPT Gate', () => {
  it('rejects PowerPoint section fade-decks and external CDN references', () => {
    const pptSlideDeck = `
      <html><head><script src="https://cdnjs.cloudflare.com/ajax/libs/gsap/3.12.5/gsap.min.js"></script></head>
      <body>
        <section class="scene"></section><section class="scene"></section><section class="scene"></section>
        <script>gsap.set('.scene', { autoAlpha: 0 });</script>
      </body></html>
    `;
    const badResult = validateBangMotionHtml(pptSlideDeck);
    expect(badResult.passed).toBe(false);
    expect(badResult.checks.find((c) => c.name === 'no_fade_section_deck')?.passed).toBe(false);
    expect(badResult.checks.find((c) => c.name === 'zero_external_cdns')?.passed).toBe(false);

    const goodResult = validateBangMotionHtml(buildPrototypeVerticalHtml());
    expect(goodResult.passed).toBe(true);
  });

  it(
    'renders deterministic 1080x1920 30fps vertical Bang Motion MP4 offline via Puppeteer + local GSAP',
    async () => {
      const env = loadEnv({ PIPELINE_MODE: 'mock' });
      const { ffmpegPath, ffprobePath } = resolveMediaBinaries(env);

      const dir = await mkdtemp(path.join(os.tmpdir(), 'ytf-bang-proto-'));
      tempDirs.push(dir);
      const mp4Path = path.join(dir, 'proto_vertical.mp4');
      const framesDir = path.join(dir, 'frames');

      let progressTicks = 0;
      const res = await renderBangMotionToMp4({
        html: buildPrototypeVerticalHtml(),
        mp4Path,
        scratchFramesDir: framesDir,
        ffmpegPath,
        width: 1080,
        height: 1920,
        fps: 30,
        onProgress: async () => {
          progressTicks++;
        },
      });

      console.info('[Stage5 Prototype Benchmark]', {
        frameCount: res.frameCount,
        renderWallMs: res.renderWallMs,
        msPerFrame: res.msPerFrame,
        peakRssMb: res.peakRssMb,
        outputBytes: res.outputBytes,
        progressTicks,
      });

      expect(res.frameCount).toBe(90);
      expect(res.width).toBe(1080);
      expect(res.height).toBe(1920);
      expect(res.blockedExternalRequests).toHaveLength(0);
      expect(res.outputBytes).toBeGreaterThan(20_000);
      expect(progressTicks).toBeGreaterThanOrEqual(5);

      const probe = await runBinary(ffprobePath, [
        '-v',
        'error',
        '-show_entries',
        'stream=width,height,avg_frame_rate:format=duration',
        '-of',
        'json',
        mp4Path,
      ]);
      expect(probe.exitCode).toBe(0);
      const parsed = JSON.parse(probe.stdout) as {
        streams: Array<{ width: number; height: number; avg_frame_rate: string }>;
        format: { duration: string };
      };
      expect(parsed.streams[0]?.width).toBe(1080);
      expect(parsed.streams[0]?.height).toBe(1920);
      expect(Number(parsed.format.duration)).toBeCloseTo(3.0, 1);

      const snapPath = process.env.YTF_INSPECT_MOTION_FRAME ?? path.join(dir, 'motion_1_5s.png');
      const snap = await runBinary(ffmpegPath, [
        '-y',
        '-ss',
        '00:00:01.500',
        '-i',
        mp4Path,
        '-frames:v',
        '1',
        snapPath,
      ]);
      expect(snap.exitCode).toBe(0);
    },
    180_000
  );
});
