import { ProviderUsageEntry } from '../types/pipeline.js';

/**
 * Tracks per-provider usage & enforces hard job-level budget caps.
 */
export class UsageTracker {
  private readonly entries: ProviderUsageEntry[] = [];

  constructor(
    private readonly maxJobCostUsd: number,
    private readonly priorCostUsd = 0
  ) {}

  /**
   * Asserts remaining budget is positive before calling a paid external API.
   */
  assertBudgetAvailable(estimatedNextCostUsd = 0): void {
    const current = this.getTotalCostUsd();
    if (current + estimatedNextCostUsd > this.maxJobCostUsd) {
      throw new Error(
        `Budget circuit breaker triggered: current=$${current.toFixed(4)}, next=$${estimatedNextCostUsd.toFixed(4)}, max=$${this.maxJobCostUsd.toFixed(4)}`
      );
    }
  }

  record(entry: Omit<ProviderUsageEntry, 'recordedAt'>): ProviderUsageEntry {
    const fullEntry: ProviderUsageEntry = {
      ...entry,
      recordedAt: new Date().toISOString(),
    };
    this.entries.push(fullEntry);
    return fullEntry;
  }

  getEntries(): readonly ProviderUsageEntry[] {
    return this.entries;
  }

  getNewCostUsd(): number {
    return this.entries.reduce((sum, item) => sum + item.estimatedCostUsd, 0);
  }

  getTotalCostUsd(): number {
    return this.priorCostUsd + this.getNewCostUsd();
  }
}
