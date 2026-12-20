import { SearchAdapter, WebSearchResult } from '../interfaces.js';
import { recordActiveBoundaryCall } from '../../controlTower/telemetryHooks.js';
import { fetchWithRetry } from '../../utils/http.js';
import { UsageTracker } from '../../utils/usageTracker.js';

const TAVILY_CREDIT_USD = 0.008;

interface TavilyApiResponse {
  results?: Array<{
    title?: string;
    url?: string;
    content?: string;
    score?: number;
  }>;
}

/**
 * Tavily web search adapter for grounded fact-checking.
 */
export class TavilySearchAdapter implements SearchAdapter {
  readonly providerName = 'tavily';

  constructor(
    private readonly apiKey: string,
    private readonly usageTracker: UsageTracker
  ) {}

  async search(
    query: string,
    options: { maxResults?: number; depth?: 'basic' | 'advanced'; stage: string; isRetry?: boolean }
  ): Promise<WebSearchResult[]> {
    const startedAt = new Date();
    const depth = options.depth ?? 'basic';
    const credits = depth === 'advanced' ? 2 : 1;
    const costUsd = credits * TAVILY_CREDIT_USD;
    this.usageTracker.assertBudgetAvailable(costUsd);

    try {
      const res = await fetchWithRetry(
        'https://api.tavily.com/search',
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            api_key: this.apiKey,
            query,
            search_depth: depth,
            max_results: options.maxResults ?? 5,
          }),
        },
        { timeoutMs: 25_000, maxRetries: 2, label: 'Tavily Search API' }
      );

      if (!res.ok) {
        const text = await res.text();
        throw new Error(`Tavily API HTTP ${res.status}: ${text.slice(0, 300)}`);
      }

      const data = (await res.json()) as TavilyApiResponse;
      const results = (data.results ?? [])
        .filter((r): r is { title: string; url: string; content: string; score?: number } =>
          Boolean(r.title && r.url && r.content)
        )
        .map((r) => ({
          title: r.title,
          url: r.url,
          snippet: r.content,
          score: r.score,
        }));

      this.usageTracker.record({
        stage: options.stage,
        provider: this.providerName,
        operation: `search_${depth}`,
        unitType: 'credits',
        inputUnits: credits,
        outputUnits: results.length,
        estimatedCostUsd: costUsd,
        isRetry: options.isRetry ?? false,
        isMock: false,
      });

      await recordActiveBoundaryCall({
        provider: this.providerName,
        modelName: `tavily-${depth}`,
        toolName: 'search',
        stageIdOverride: options.stage,
        startedAt,
        status: 'completed',
        inputSummary: `query="${query.slice(0, 120)}" (depth=${depth})`,
        outputSummary: `Returned ${results.length} verified search results`,
        sanitizedInput: { query: query.slice(0, 200), depth, maxResults: options.maxResults ?? 5 },
        sanitizedOutput: { resultsCount: results.length, topUrls: results.slice(0, 3).map((r) => r.url) },
        usage: { credits, resultsCount: results.length },
        costUsd,
        costAvailable: true,
        retryAttempt: options.isRetry ? 1 : 0,
      }).catch(() => undefined);

      return results;
    } catch (err) {
      await recordActiveBoundaryCall({
        provider: this.providerName,
        modelName: `tavily-${depth}`,
        toolName: 'search',
        stageIdOverride: options.stage,
        startedAt,
        status: 'failed',
        inputSummary: `query="${query.slice(0, 120)}" (depth=${depth})`,
        outputSummary: 'Tavily search failed',
        costUsd: null,
        costAvailable: false,
        error: err,
        retryAttempt: options.isRetry ? 1 : 0,
      }).catch(() => undefined);
      throw err;
    }
  }
}
