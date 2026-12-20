/**
 * Executes fetch with an explicit timeout and bounded retries on 429/5xx/network errors.
 */
export async function fetchWithRetry(
  url: string,
  init: RequestInit,
  options: { timeoutMs?: number; maxRetries?: number; label?: string } = {}
): Promise<Response> {
  const timeoutMs = options.timeoutMs ?? 30_000;
  const maxRetries = options.maxRetries ?? 3;
  const label = options.label ?? url;

  let lastError: unknown;
  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    let retryDelayMs = 1000 * Math.pow(2, attempt);
    try {
      const res = await fetch(url, {
        ...init,
        signal: AbortSignal.timeout(timeoutMs),
      });

      if (res.ok || (res.status < 500 && res.status !== 429)) {
        return res;
      }

      const errSnippet = res.status >= 400 ? (await res.text().catch(() => '')).slice(0, 350) : '';
      if (res.status === 429) {
        const retryAfter = Number(res.headers.get('retry-after'));
        if (
          /per day|daily|quota|free tier|retry in \d+h/i.test(errSnippet) ||
          (Number.isFinite(retryAfter) && retryAfter > 90)
        ) {
          throw new Error(`${label} quota/daily limit exhausted (HTTP 429): ${errSnippet}`);
        }
        retryDelayMs = Number.isFinite(retryAfter) && retryAfter > 0
          ? Math.min(30_000, retryAfter * 1000)
          : 15_000 * (attempt + 1);
      }

      lastError = new Error(`${label} returned HTTP ${res.status}: ${errSnippet}`);
    } catch (err) {
      if (err instanceof Error && /quota\/daily limit exhausted/i.test(err.message)) {
        throw err;
      }
      lastError = err;
    }

    if (attempt < maxRetries) {
      await new Promise((r) => setTimeout(r, retryDelayMs));
    }
  }

  throw lastError instanceof Error ? lastError : new Error(`${label} failed after retries`);
}
