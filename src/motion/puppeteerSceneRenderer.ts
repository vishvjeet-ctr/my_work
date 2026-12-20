import { existsSync } from 'node:fs';
import { mkdir, readFile, rm, stat } from 'node:fs/promises';
import path from 'node:path';
import puppeteer from 'puppeteer';
import { logger } from '../utils/logger.js';
import { runBinary } from '../utils/processRunner.js';
import { validateBangMotionHtml } from './antiPptValidator.js';

export const DEFAULT_LOCAL_GSAP_PATH = path.resolve('assets/vendor/gsap.min.js');

// Enforce Decision A: single browser-rendering worker / queue per Node process to bound RAM & CPU.
let motionRenderQueue: Promise<void> = Promise.resolve();
async function withSingleBrowserLock<T>(fn: () => Promise<T>): Promise<T> {
  const prev = motionRenderQueue;
  let release!: () => void;
  motionRenderQueue = new Promise<void>((resolve) => {
    release = resolve;
  });
  await prev;
  try {
    return await fn();
  } finally {
    release();
  }
}

export interface MotionRenderProgress {
  frame: number;
  totalFrames: number;
  timeSec: number;
  elapsedMs: number;
}

export interface MotionRenderResult {
  mp4Path: string;
  frameCount: number;
  fps: number;
  width: number;
  height: number;
  durationMs: number;
  renderWallMs: number;
  msPerFrame: number;
  peakRssMb: number;
  outputBytes: number;
  blockedExternalRequests: string[];
}

/**
 * Bundles local GSAP (zero external CDN) into Bang Motion HTML templates using `<!-- GSAP_BUNDLE -->`.
 */
export async function bundleLocalGsapIntoHtml(
  html: string,
  gsapPath = DEFAULT_LOCAL_GSAP_PATH
): Promise<string> {
  if (!existsSync(gsapPath)) {
    throw new Error(`Missing local GSAP bundle at ${gsapPath}. Expected assets/vendor/gsap.min.js.`);
  }
  const gsapSource = await readFile(gsapPath, 'utf8');
  const scriptTag = `<script>${gsapSource}</script>`;
  if (html.includes('<!-- GSAP_BUNDLE -->')) {
    return html.replace('<!-- GSAP_BUNDLE -->', () => scriptTag);
  }
  if (html.includes('</body>')) {
    return html.replace('</body>', () => `${scriptTag}\n</body>`);
  }
  return `${html}\n${scriptTag}`;
}

/**
 * Renders a deterministic Bang Motion HTML scene frame-by-frame with Puppeteer + local GSAP
 * and encodes a clean H.264 MP4 clip with FFmpeg. Cleans up PNG frame scratch automatically.
 */
export async function renderBangMotionToMp4(params: {
  html: string;
  mp4Path: string;
  scratchFramesDir: string;
  ffmpegPath: string;
  width?: number;
  height?: number;
  fps?: number;
  scale?: number;
  gsapPath?: string;
  skipAntiPptCheck?: boolean;
  onProgress?: (progress: MotionRenderProgress) => Promise<void> | void;
}): Promise<MotionRenderResult> {
  const {
    html,
    mp4Path,
    scratchFramesDir,
    ffmpegPath,
    width = 1080,
    height = 1920,
    fps = 30,
    scale = 1,
    gsapPath = DEFAULT_LOCAL_GSAP_PATH,
    skipAntiPptCheck = false,
    onProgress,
  } = params;

  if (!skipAntiPptCheck) {
    const antiPpt = validateBangMotionHtml(html);
    if (!antiPpt.passed) {
      const failed = antiPpt.checks.filter((c) => !c.passed).map((c) => `${c.name}: ${c.details}`);
      throw new Error(`Bang Motion Anti-PPT gate rejected scene HTML: ${failed.join('; ')}`);
    }
  }

  const bundledHtml = await bundleLocalGsapIntoHtml(html, gsapPath);

  return withSingleBrowserLock(async () => {
    const startMs = Date.now();
    let peakRssBytes = process.memoryUsage().rss;
    const blockedExternalRequests: string[] = [];

    await mkdir(scratchFramesDir, { recursive: true });
    await mkdir(path.dirname(mp4Path), { recursive: true });

    const executableOverride = process.env.PUPPETEER_EXECUTABLE_PATH?.trim() || undefined;
    logger.debug({ headless: executableOverride ? true : 'shell' }, 'Motion render: launching browser');
    const browser = await puppeteer.launch({
      headless: executableOverride ? true : 'shell',
      ...(executableOverride ? { executablePath: executableOverride } : {}),
      args: [
        '--no-sandbox',
        '--disable-setuid-sandbox',
        '--disable-gpu',
        '--disable-dev-shm-usage',
        '--disable-background-timer-throttling',
        '--disable-renderer-backgrounding',
      ],
    });

    try {
      logger.debug('Motion render: opening page');
      const page = await browser.newPage();
      await page.setViewport({ width, height, deviceScaleFactor: scale });
      await page.setRequestInterception(true);
      page.on('request', (req) => {
        const url = req.url();
        if (url.startsWith('data:') || url.startsWith('blob:') || url.startsWith('about:')) {
          void req.continue();
          return;
        }
        blockedExternalRequests.push(url);
        void req.abort('blockedbyclient');
      });

      logger.debug('Motion render: setting content');
      await page.setContent(bundledHtml, { waitUntil: 'domcontentloaded' });
      logger.debug('Motion render: waiting OPENER');
      await page.waitForFunction(
        'Boolean(window.OPENER && window.OPENER.ready && typeof window.OPENER.DURATION === "number")',
        { timeout: 30_000 }
      );
      logger.debug('Motion render: fonts ready');
      await page.evaluate('document.fonts.ready.then(function(){ return true; })');
      await page.evaluate('(window.OPENER.tl.pause(0), true)');

      const durationSec = Number(await page.evaluate('Number(window.OPENER.DURATION)'));
      const totalFrames = Math.max(1, Math.ceil(durationSec * fps));
      logger.debug({ totalFrames, durationSec }, 'Motion render: starting frame loop');

      for (let i = 0; i < totalFrames; i++) {
        const t = i / fps;
        if (i === 0) logger.debug('Motion render: seeking frame 0');
        await page.evaluate(
          `(async function(timeSec) {
            var api = window.OPENER;
            if (api.seekFrame) {
              await api.seekFrame(timeSec);
            } else if (api.seek) {
              api.seek(timeSec);
            } else {
              api.tl.time(timeSec);
            }
            await new Promise(function(resolve) {
              var done = false;
              var finish = function() { if (!done) { done = true; resolve(); } };
              setTimeout(finish, 32);
              if (typeof requestAnimationFrame === 'function') {
                requestAnimationFrame(function() { requestAnimationFrame(finish); });
              }
            });
          })(${t})`
        );

        if (i === 0) logger.debug('Motion render: screenshotting frame 0');
        const frameFile = path.join(scratchFramesDir, `f${String(i).padStart(5, '0')}.png`);
        await page.screenshot({
          path: frameFile,
          clip: { x: 0, y: 0, width, height },
          optimizeForSpeed: true,
        });
        if (i === 0) logger.debug('Motion render: frame 0 done');

        peakRssBytes = Math.max(peakRssBytes, process.memoryUsage().rss);

        if (onProgress && (i % 15 === 0 || i === totalFrames - 1)) {
          await onProgress({
            frame: i + 1,
            totalFrames,
            timeSec: Number(t.toFixed(2)),
            elapsedMs: Date.now() - startMs,
          });
        }
      }

      const outW = Math.round(width * scale);
      const outH = Math.round(height * scale);
      const ff = await runBinary(
        ffmpegPath,
        [
          '-y',
          '-framerate',
          String(fps),
          '-i',
          path.join(scratchFramesDir, 'f%05d.png'),
          '-vf',
          `scale=${outW}:${outH}:flags=lanczos,setsar=1,format=yuv420p`,
          '-c:v',
          'libx264',
          '-preset',
          'veryfast',
          '-crf',
          '18',
          '-movflags',
          '+faststart',
          '-an',
          mp4Path,
        ],
        120_000
      );

      if (ff.exitCode !== 0) {
        throw new Error(`FFmpeg encoding of Bang Motion frames failed (${ff.exitCode}): ${ff.stderr.slice(-500)}`);
      }

      const outStat = await stat(mp4Path);
      const renderWallMs = Date.now() - startMs;

      logger.info(
        {
          totalFrames,
          fps,
          durationSec,
          renderWallMs,
          msPerFrame: Number((renderWallMs / totalFrames).toFixed(1)),
          peakRssMb: Number((peakRssBytes / (1024 * 1024)).toFixed(1)),
          outputBytes: outStat.size,
        },
        'Bang Motion Puppeteer scene rendered'
      );

      return {
        mp4Path,
        frameCount: totalFrames,
        fps,
        width: outW,
        height: outH,
        durationMs: Math.round(durationSec * 1000),
        renderWallMs,
        msPerFrame: Number((renderWallMs / totalFrames).toFixed(1)),
        peakRssMb: Number((peakRssBytes / (1024 * 1024)).toFixed(1)),
        outputBytes: outStat.size,
        blockedExternalRequests,
      };
    } finally {
      await browser.close().catch(() => undefined);
      await rm(scratchFramesDir, { recursive: true, force: true }).catch(() => undefined);
    }
  });
}
