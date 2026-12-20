import path from 'node:path';

/**
 * Builds deterministic object keys matching the approved youtube-factory/ hierarchy.
 */
export const ObjectKeys = {
  masterVideo: (videoId: string) => `youtube-factory/videos/${videoId}/master.mp4`,
  // Dedicated previews/ prefix enables prefix-only B2 lifecycle expiry without wildcards
  previewVideo: (videoId: string) => `youtube-factory/previews/${videoId}/preview.mp4`,
  thumbnail: (videoId: string, ext = '.png') => {
    const normalizedExt = ext.startsWith('.') ? ext.toLowerCase() : `.${ext.toLowerCase()}`;
    return `youtube-factory/thumbnails/${videoId}/thumbnail${normalizedExt}`;
  },
  sceneVoiceover: (videoId: string, sceneId: string) =>
    `youtube-factory/audio/${videoId}/voiceover_${sceneId}.wav`,
  mergedVoiceover: (videoId: string) => `youtube-factory/audio/${videoId}/voiceover.wav`,
  subtitles: (videoId: string, ext = '.ass') => {
    const normalizedExt = ext.startsWith('.') ? ext.toLowerCase() : `.${ext.toLowerCase()}`;
    return `youtube-factory/subtitles/${videoId}/subtitles${normalizedExt}`;
  },
  sceneImageAsset: (videoId: string, sceneId: string, ext = '.png') => {
    const normalizedExt = ext.startsWith('.') ? ext.toLowerCase() : `.${ext.toLowerCase()}`;
    return `youtube-factory/assets/${videoId}/images/${sceneId}${normalizedExt}`;
  },
  sceneStockFootageAsset: (videoId: string, sceneId: string, ext = '.mp4') => {
    const normalizedExt = ext.startsWith('.') ? ext.toLowerCase() : `.${ext.toLowerCase()}`;
    return `youtube-factory/assets/${videoId}/stock-footage/${sceneId}${normalizedExt}`;
  },
  qaReport: (videoId: string) => `youtube-factory/reports/${videoId}/qa-report.json`,
  factCheckReport: (videoId: string) => `youtube-factory/reports/${videoId}/factcheck.json`,

  // Story Series hierarchy
  storyBible: (seriesId: string) => `youtube-factory/series/${seriesId}/story-bible.json`,
  storyResearchReport: (seriesId: string) => `youtube-factory/series/${seriesId}/reports/research-report.json`,
  characterSheet: (seriesId: string, characterId: string, label = 'sheet') =>
    `youtube-factory/series/${seriesId}/characters/${characterId}_${label}.png`,
  episodeSceneImage: (seriesId: string, epNum: number, version: number, sceneId: string) =>
    `youtube-factory/series/${seriesId}/ep${epNum}/v${version}/scenes/${sceneId}.png`,
  episodeSceneAudio: (seriesId: string, epNum: number, version: number, lineKey: string) =>
    `youtube-factory/series/${seriesId}/ep${epNum}/v${version}/audio/${lineKey}.wav`,
  episodeAnimClip: (seriesId: string, epNum: number, version: number, sceneId: string) =>
    `youtube-factory/series/${seriesId}/ep${epNum}/v${version}/anim/${sceneId}.mp4`,
  episodeScreenplay: (seriesId: string, epNum: number, version: number) =>
    `youtube-factory/series/${seriesId}/ep${epNum}/v${version}/screenplay.json`,
  episodeContactSheet: (seriesId: string, epNum: number, version: number) =>
    `youtube-factory/series/${seriesId}/ep${epNum}/v${version}/contact-sheet.png`,
  episodeMasterVideo: (seriesId: string, epNum: number, version: number) =>
    `youtube-factory/series/${seriesId}/ep${epNum}/v${version}/master.mp4`,
  episodePreviewVideo: (seriesId: string, epNum: number, version: number) =>
    `youtube-factory/series/${seriesId}/ep${epNum}/v${version}/preview.mp4`,
  episodeThumbnail: (seriesId: string, epNum: number, version: number) =>
    `youtube-factory/series/${seriesId}/ep${epNum}/v${version}/thumbnail.png`,
  episodeSubtitles: (seriesId: string, epNum: number, version: number) =>
    `youtube-factory/series/${seriesId}/ep${epNum}/v${version}/subtitles.ass`,
  episodeQaReport: (seriesId: string, epNum: number, version: number) =>
    `youtube-factory/series/${seriesId}/ep${epNum}/v${version}/qa-report.json`,
  episodeManifest: (seriesId: string, epNum: number, version: number) =>
    `youtube-factory/series/${seriesId}/ep${epNum}/v${version}/manifest.json`,
};

/**
 * Resolves standard MIME content type for pipeline media and reports.
 */
export function inferMimeType(filePath: string): string {
  const ext = path.extname(filePath).toLowerCase();
  switch (ext) {
    case '.mp4':
      return 'video/mp4';
    case '.wav':
      return 'audio/wav';
    case '.png':
      return 'image/png';
    case '.jpg':
    case '.jpeg':
      return 'image/jpeg';
    case '.ass':
    case '.srt':
      return 'text/plain; charset=utf-8';
    case '.json':
      return 'application/json; charset=utf-8';
    default:
      return 'application/octet-stream';
  }
}
