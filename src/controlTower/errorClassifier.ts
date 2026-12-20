import { sanitizeStringForControlTower } from './redactor.js';

export type ErrorClassification =
  | 'AUTH_ERROR'
  | 'QUOTA_EXCEEDED'
  | 'RATE_LIMIT'
  | 'PROVIDER_UNAVAILABLE'
  | 'VALIDATION_ERROR'
  | 'STORAGE_ERROR'
  | 'TIMEOUT'
  | 'MEDIA_RENDER_ERROR'
  | 'QA_FAILED'
  | 'APPROVAL_REJECTED'
  | 'WORKER_CRASHED'
  | 'DUPLICATE_EXECUTION'
  | 'UNKNOWN_ERROR';

export interface ClassifiedError {
  classification: ErrorClassification;
  retryable: boolean;
  sanitizedMessage: string;
  recoverySuggestion: string;
}

/**
 * Classifies an error deterministically into an actionable Control Tower failure taxonomy.
 */
export function classifyControlTowerError(err: unknown): ClassifiedError {
  const rawMessage = err instanceof Error ? err.message : String(err ?? 'Unknown error');
  const sanitizedMessage = sanitizeStringForControlTower(rawMessage, 1200);
  const lower = sanitizedMessage.toLowerCase();

  if (
    /\b(401|403|unauthorized|invalid_client|invalid_grant|authentication|invalid api key|bad credentials|forbidden)\b/i.test(
      lower
    )
  ) {
    return {
      classification: 'AUTH_ERROR',
      retryable: false,
      sanitizedMessage,
      recoverySuggestion:
        'Verify provider API keys or OAuth refresh token in environment settings; do not retry until credentials are valid.',
    };
  }

  if (
    /\b(quota|exhausted|insufficient balance|billing|exceeded your current quota|neurons.*limit|budget circuit breaker|max_job_cost)\b/i.test(
      lower
    )
  ) {
    return {
      classification: 'QUOTA_EXCEEDED',
      retryable: false,
      sanitizedMessage,
      recoverySuggestion:
        'Provider quota or configured job/daily budget limit reached. Inspect Cost Center or wait for daily quota reset.',
    };
  }

  if (/\b(429|rate limit|too many requests|throttle)\b/i.test(lower)) {
    return {
      classification: 'RATE_LIMIT',
      retryable: true,
      sanitizedMessage,
      recoverySuggestion:
        'Reduce agent concurrency or wait for exponential backoff retry.',
    };
  }

  if (/\b(timeout|timed out|etimedout|aborted|econnaborted|deadline exceeded)\b/i.test(lower)) {
    return {
      classification: 'TIMEOUT',
      retryable: true,
      sanitizedMessage,
      recoverySuggestion:
        'Check provider latency or increase stage/agent timeout configuration before retrying.',
    };
  }

  if (/\b(500|502|503|504|service unavailable|econnrefused|enotfound|bad gateway|network error)\b/i.test(lower)) {
    return {
      classification: 'PROVIDER_UNAVAILABLE',
      retryable: true,
      sanitizedMessage,
      recoverySuggestion:
        'External provider or upstream dependency is temporarily unreachable. Safe to retry from last checkpoint.',
    };
  }

  if (/\b(b2|r2|s3|nosuchkey|nosuchbucket|storage|presigned|headobject|putobject|upload failed)\b/i.test(lower)) {
    return {
      classification: 'STORAGE_ERROR',
      retryable: true,
      sanitizedMessage,
      recoverySuggestion:
        'Check B2/R2 object storage connectivity, bucket permissions, and temporary upload verification.',
    };
  }

  if (/\b(ffmpeg|ffprobe|puppeteer|chromium|codec|pixel|moov atom|render|nvenc|libx264)\b/i.test(lower)) {
    return {
      classification: 'MEDIA_RENDER_ERROR',
      retryable: true,
      sanitizedMessage,
      recoverySuggestion:
        'Inspect FFmpeg stderr logs, scene clip inputs, and subtitle encoding in Run Inspector.',
    };
  }

  if (/\b(qa failed|technical qa|creative qa|story qa|audio qa|black frame|silent section)\b/i.test(lower)) {
    return {
      classification: 'QA_FAILED',
      retryable: false,
      sanitizedMessage,
      recoverySuggestion:
        'Review scene QA report and trigger targeted regeneration for the failing episode or stage.',
    };
  }

  if (/\b(rejected by|approval_rejected|rejected|not approved|stale.*button|invalidated)\b/i.test(lower)) {
    return {
      classification: 'APPROVAL_REJECTED',
      retryable: false,
      sanitizedMessage,
      recoverySuggestion:
        'Blocked by human approval policy. Submit revision instructions or approve a valid version in Approval Center.',
    };
  }

  if (/\b(lease expired|stalled|worker.*died|sigterm|sigkill|reclaimed)\b/i.test(lower)) {
    return {
      classification: 'WORKER_CRASHED',
      retryable: true,
      sanitizedMessage,
      recoverySuggestion:
        'Worker lease expired or crashed; safe to resume incomplete stage from durable MongoDB checkpoint.',
    };
  }

  if (/\b(duplicate|already processed|e11000|idempotency|fencing token)\b/i.test(lower)) {
    return {
      classification: 'DUPLICATE_EXECUTION',
      retryable: false,
      sanitizedMessage,
      recoverySuggestion:
        'Idempotency guard prevented duplicate execution or upload. Verify existing completed stage artifact.',
    };
  }

  if (/\b(zod|validation|schema|invalid input|missing required|malformed json)\b/i.test(lower)) {
    return {
      classification: 'VALIDATION_ERROR',
      retryable: false,
      sanitizedMessage,
      recoverySuggestion:
        'Inspect input payload or LLM structured output schema violations in Run Inspector.',
    };
  }

  return {
    classification: 'UNKNOWN_ERROR',
    retryable: true,
    sanitizedMessage,
    recoverySuggestion:
      'Inspect full sanitized stack trace and tool-call history in Run Inspector before retrying.',
  };
}
