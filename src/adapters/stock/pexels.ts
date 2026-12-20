import { StockMediaAdapter, StockMediaCandidate } from '../interfaces.js';
import { fetchWithRetry } from '../../utils/http.js';
import { UsageTracker } from '../../utils/usageTracker.js';

interface PexelsVideoResponse {
  videos?: Array<{
    id: number;
    url: string;
    duration?: number;
    user?: { name?: string; url?: string };
    video_files?: Array<{ link?: string; width?: number; height?: number }>;
  }>;
}

interface PexelsPhotoResponse {
  photos?: Array<{
    id: number;
    url: string;
    photographer?: string;
    photographer_url?: string;
    width: number;
    height: number;
    src?: { large2x?: string; original?: string };
  }>;
}

/**
 * Pexels stock video and image adapter capturing full attribution metadata.
 */
export class PexelsStockAdapter implements StockMediaAdapter {
  readonly providerName = 'pexels';

  constructor(
    private readonly apiKey: string,
    private readonly usageTracker: UsageTracker
  ) {}

  async searchVisuals(
    query: string,
    options: { orientation: 'landscape' | 'portrait' | 'square'; perPage?: number; stage: string; isRetry?: boolean }
  ): Promise<StockMediaCandidate[]> {
    const perPage = options.perPage ?? 5;
    const candidates: StockMediaCandidate[] = [];
    const wantPortrait = options.orientation === 'portrait';

    const videoUrl = `https://api.pexels.com/videos/search?query=${encodeURIComponent(query)}&orientation=${options.orientation}&per_page=${perPage}`;
    const videoRes = await fetchWithRetry(
      videoUrl,
      { headers: { Authorization: this.apiKey } },
      { timeoutMs: 20_000, maxRetries: 2, label: 'Pexels Videos' }
    );
    if (videoRes.ok) {
      const videoJson = (await videoRes.json()) as PexelsVideoResponse;
      for (const vid of videoJson.videos ?? []) {
        const bestFile = (vid.video_files ?? [])
          .filter((f) =>
            wantPortrait
              ? Boolean(f.link && (f.width ?? 0) >= 720 && (f.height ?? 0) >= 1080)
              : Boolean(f.link && (f.width ?? 0) >= 1280 && (f.width ?? 0) > (f.height ?? 0))
          )
          .sort((a, b) => (wantPortrait ? (b.height ?? 0) - (a.height ?? 0) : (b.width ?? 0) - (a.width ?? 0)))[0];
        if (bestFile?.link && bestFile.width && bestFile.height) {
          candidates.push({
            externalId: String(vid.id),
            mediaType: 'stock_video',
            provider: this.providerName,
            downloadUrl: bestFile.link,
            sourceUrl: vid.url,
            creatorName: vid.user?.name ?? 'Pexels Creator',
            creatorUrl: vid.user?.url ?? 'https://www.pexels.com',
            width: bestFile.width,
            height: bestFile.height,
            durationMs: (vid.duration ?? 5) * 1000,
            licenseType: 'Pexels License',
            licenseUrl: 'https://www.pexels.com/license/',
            attributionRequired: true,
          });
        }
      }
    }

    const photoUrl = `https://api.pexels.com/v1/search?query=${encodeURIComponent(query)}&orientation=${options.orientation}&per_page=${perPage}`;
    const photoRes = await fetchWithRetry(
      photoUrl,
      { headers: { Authorization: this.apiKey } },
      { timeoutMs: 20_000, maxRetries: 2, label: 'Pexels Photos' }
    );
    if (photoRes.ok) {
      const photoJson = (await photoRes.json()) as PexelsPhotoResponse;
      for (const photo of photoJson.photos ?? []) {
        const imgUrl = photo.src?.large2x ?? photo.src?.original;
        const sizeOk = wantPortrait
          ? photo.width >= 720 && photo.height >= 1080
          : photo.width >= 1280 && photo.width > photo.height;
        if (imgUrl && sizeOk) {
          candidates.push({
            externalId: String(photo.id),
            mediaType: 'stock_image',
            provider: this.providerName,
            downloadUrl: imgUrl,
            sourceUrl: photo.url,
            creatorName: photo.photographer ?? 'Pexels Photographer',
            creatorUrl: photo.photographer_url ?? 'https://www.pexels.com',
            width: photo.width,
            height: photo.height,
            licenseType: 'Pexels License',
            licenseUrl: 'https://www.pexels.com/license/',
            attributionRequired: true,
          });
        }
      }
    }

    this.usageTracker.record({
      stage: options.stage,
      provider: this.providerName,
      operation: 'searchVisuals',
      unitType: 'requests',
      inputUnits: 2,
      outputUnits: candidates.length,
      estimatedCostUsd: 0,
      isRetry: options.isRetry ?? false,
      isMock: false,
    });

    return candidates;
  }
}
