import { StockMediaAdapter, StockMediaCandidate } from '../interfaces.js';
import { fetchWithRetry } from '../../utils/http.js';
import { UsageTracker } from '../../utils/usageTracker.js';

interface PixabayVideoResponse {
  hits?: Array<{
    id: number;
    pageURL: string;
    duration?: number;
    user?: string;
    user_id?: number;
    videos?: {
      large?: { url?: string; width?: number; height?: number };
      medium?: { url?: string; width?: number; height?: number };
    };
  }>;
}

interface PixabayImageResponse {
  hits?: Array<{
    id: number;
    pageURL: string;
    user?: string;
    user_id?: number;
    largeImageURL?: string;
    imageWidth?: number;
    imageHeight?: number;
  }>;
}

/**
 * Pixabay stock video & image adapter (images and videos only per official REST API).
 */
export class PixabayStockAdapter implements StockMediaAdapter {
  readonly providerName = 'pixabay';

  constructor(
    private readonly apiKey: string,
    private readonly usageTracker: UsageTracker
  ) {}

  async searchVisuals(
    query: string,
    options: { orientation: 'landscape' | 'portrait' | 'square'; perPage?: number; stage: string; isRetry?: boolean }
  ): Promise<StockMediaCandidate[]> {
    const perPage = Math.max(3, Math.min(20, options.perPage ?? 5));
    const candidates: StockMediaCandidate[] = [];
    const wantPortrait = options.orientation === 'portrait';

    const videoUrl = `https://pixabay.com/api/videos/?key=${encodeURIComponent(this.apiKey)}&q=${encodeURIComponent(query)}&per_page=${perPage}&safesearch=true`;
    const videoRes = await fetchWithRetry(videoUrl, { method: 'GET' }, { label: 'Pixabay Videos' });
    if (videoRes.ok) {
      const json = (await videoRes.json()) as PixabayVideoResponse;
      for (const hit of json.hits ?? []) {
        const large = hit.videos?.large;
        const medium = hit.videos?.medium;
        // Prefer 1080p/720p over huge 4K streams so downloads are fast and crisp for 1080p output
        const vid =
          large?.url && (large.width ?? 0) >= 720 && (large.width ?? 0) <= 1920
            ? large
            : medium?.url && (medium.width ?? 0) >= 720
              ? medium
              : large;
        const dimOk = wantPortrait
          ? (vid?.width ?? 0) >= 720 && (vid?.height ?? 0) >= 720
          : (vid?.width ?? 0) >= 1280 && (vid?.width ?? 0) > (vid?.height ?? 0);
        if (vid?.url && dimOk) {
          candidates.push({
            externalId: String(hit.id),
            mediaType: 'stock_video',
            provider: this.providerName,
            downloadUrl: vid.url,
            sourceUrl: hit.pageURL,
            creatorName: hit.user ?? 'Pixabay Creator',
            creatorUrl: hit.user_id
              ? `https://pixabay.com/users/${hit.user}-${hit.user_id}/`
              : 'https://pixabay.com',
            width: vid.width ?? 1920,
            height: vid.height ?? 1080,
            durationMs: (hit.duration ?? 5) * 1000,
            licenseType: 'Pixabay Content License',
            licenseUrl: 'https://pixabay.com/service/license-summary/',
            attributionRequired: false,
          });
        }
      }
    }

    const pixabayOrient = wantPortrait ? 'vertical' : 'horizontal';
    const imageUrl = `https://pixabay.com/api/?key=${encodeURIComponent(this.apiKey)}&q=${encodeURIComponent(query)}&image_type=photo&orientation=${pixabayOrient}&per_page=${perPage}&safesearch=true`;
    const imageRes = await fetchWithRetry(imageUrl, { method: 'GET' }, { label: 'Pixabay Images' });
    if (imageRes.ok) {
      const json = (await imageRes.json()) as PixabayImageResponse;
      for (const hit of json.hits ?? []) {
        const imgDimOk = wantPortrait
          ? (hit.imageWidth ?? 0) >= 720 && (hit.imageHeight ?? 0) >= 1000
          : (hit.imageWidth ?? 0) >= 1280 && (hit.imageWidth ?? 0) > (hit.imageHeight ?? 0);
        if (hit.largeImageURL && imgDimOk) {
          candidates.push({
            externalId: String(hit.id),
            mediaType: 'stock_image',
            provider: this.providerName,
            downloadUrl: hit.largeImageURL,
            sourceUrl: hit.pageURL,
            creatorName: hit.user ?? 'Pixabay Contributor',
            creatorUrl: hit.user_id
              ? `https://pixabay.com/users/${hit.user}-${hit.user_id}/`
              : 'https://pixabay.com',
            width: hit.imageWidth ?? 1280,
            height: hit.imageHeight ?? 720,
            licenseType: 'Pixabay Content License',
            licenseUrl: 'https://pixabay.com/service/license-summary/',
            attributionRequired: false,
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
