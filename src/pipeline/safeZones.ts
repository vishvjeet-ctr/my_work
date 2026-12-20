/**
 * Configurable Mobile Safe-Zone and Vertical 9:16 Composition Helpers.
 *
 * Margins below are initial engineering estimates based on standard YouTube Shorts UI chrome
 * (top search/channel header, bottom title/description/audio bar, right engagement rail) and are
 * configurable so operators can refine them after inspecting real mobile preview screenshots.
 */

export interface ShortsSafeZoneConfig {
  canvasWidth: number;
  canvasHeight: number;
  fps: number;
  topMarginPx: number;
  bottomMarginPx: number;
  leftMarginPx: number;
  rightMarginPx: number;
}

export const DEFAULT_SHORTS_SAFE_ZONE: ShortsSafeZoneConfig = {
  canvasWidth: 1080,
  canvasHeight: 1920,
  fps: 30,
  topMarginPx: 150,
  bottomMarginPx: 440,
  leftMarginPx: 72,
  rightMarginPx: 180,
};

/**
 * Selects an FFmpeg filter graph for native 1080x1920 9:16 rendering without stretching or rotating.
 * - For vertical/square sources or general b-roll: clean center cover crop (1080x1920).
 * - For wide UI/code/diagram landscape visuals: blurred ambient 9:16 backdrop with sharp uncropped
 *   landscape centerpiece centered in the vertical safe zone so text/charts are never clipped off.
 */
export function buildVerticalVideoFilter(params: {
  sourceWidth?: number;
  sourceHeight?: number;
  preserveLandscapeCenter?: boolean;
  fadeFilter?: string;
  fps?: number;
}): string {
  const fps = params.fps ?? 30;
  const fade = params.fadeFilter ?? '';
  const w = params.sourceWidth ?? 1920;
  const h = params.sourceHeight ?? 1080;
  const isWideLandscape = w > h * 1.25;

  if (isWideLandscape && params.preserveLandscapeCenter) {
    // Backdrop fills 1080x1920 via crop+blur; sharp foreground scales to 1008px wide inside safe zone
    return (
      `split=2[bg_src][fg_src];` +
      `[bg_src]scale=1080:1920:force_original_aspect_ratio=increase,crop=1080:1920,gblur=sigma=24,eq=brightness=-0.12:saturation=0.8[bg];` +
      `[fg_src]scale=1040:-2:force_original_aspect_ratio=decrease[fg];` +
      `[bg][fg]overlay=(W-w)/2:(H-h)/2-110,fps=${fps},setsar=1${fade},format=yuv420p`
    );
  }

  return `scale=1080:1920:force_original_aspect_ratio=increase,crop=1080:1920,fps=${fps},setsar=1${fade},format=yuv420p`;
}
