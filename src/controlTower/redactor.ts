const SENSITIVE_KEY_PATTERN =
  /^(api[-_]?key|access[-_]?token|refresh[-_]?token|client[-_]?secret|secret|password|passwd|private[-_]?key|application[-_]?key|key[-_]?id|webhook[-_]?secret|bot[-_]?token|authorization|cookie|set[-_]?cookie|x-telegram-bot-api-secret-token|x-admin-token|x-control-tower-token|signedurl|presignedurl)$/i;

const TOKEN_PATTERNS: Array<[RegExp, string]> = [
  [/Bearer\s+[A-Za-z0-9._~+/-]+=*/gi, 'Bearer [REDACTED]'],
  [/\bAIza[0-9A-Za-z_-]{20,}\b/g, '[REDACTED_GEMINI_KEY]'],
  [/\bsk-[0-9A-Za-z_-]{16,}\b/g, '[REDACTED_API_KEY]'],
  [/\btvly-[0-9A-Za-z_-]{12,}\b/g, '[REDACTED_TAVILY_KEY]'],
  [/\bfal_[0-9A-Za-z:_-]{12,}\b/g, '[REDACTED_FAL_KEY]'],
  [/\bbot\d{5,}:[A-Za-z0-9_-]{20,}\b/g, 'bot[REDACTED_TELEGRAM_TOKEN]'],
  [/\b\d{5,}:[A-Za-z0-9_-]{25,}\b/g, '[REDACTED_TELEGRAM_TOKEN]'],
  [/(https?:\/\/[^/\s:@]+:)([^@\s/]+)(@)/gi, '$1[REDACTED]$3'],
  [/(mongodb(?:\+srv)?:\/\/[^/\s:@]+:)([^@\s/]+)(@)/gi, '$1[REDACTED]$3'],
  [/(rediss?:\/\/[^/\s:@]*:)([^@\s/]+)(@)/gi, '$1[REDACTED]$3'],
  [/([?&](?:X-Amz-Signature|X-Amz-Credential|X-Amz-Security-Token|Signature|AWSAccessKeyId|token|access_token|refresh_token)=)[^&\s"']+/gi, '$1[REDACTED]'],
];

/**
 * Scrubs API keys, OAuth tokens, passwords, connection credentials, Telegram bot tokens,
 * and S3/B2 presigned URL signature parameters from strings before storage or browser output.
 */
export function sanitizeStringForControlTower(value: string, maxLength = 8000): string {
  let cleaned = value;
  for (const [pattern, replacement] of TOKEN_PATTERNS) {
    cleaned = cleaned.replace(pattern, replacement);
  }
  if (cleaned.length > maxLength) {
    return `${cleaned.slice(0, maxLength)}... [truncated ${cleaned.length - maxLength} chars]`;
  }
  return cleaned;
}

/**
 * Strips query signatures from a URL while preserving bucket/key path visibility.
 */
export function redactSignedUrl(url: string): string {
  try {
    const parsed = new URL(url);
    const hasAmz =
      parsed.searchParams.has('X-Amz-Signature') ||
      parsed.searchParams.has('Signature') ||
      parsed.searchParams.has('token');
    if (hasAmz) {
      return `${parsed.origin}${parsed.pathname}?[PRESIGNED_PARAMS_REDACTED]`;
    }
    return sanitizeStringForControlTower(url);
  } catch {
    return sanitizeStringForControlTower(url);
  }
}

/**
 * Recursively sanitizes objects, arrays, Error instances, and strings so no credential,
 * authorization header, secret token, or raw buffer leaks into Control Tower logs, DB traces, or SSE.
 */
export function sanitizeForControlTower<T = unknown>(input: T, depth = 0): T {
  if (depth > 8) return '[MAX_DEPTH]' as unknown as T;
  if (input === null || input === undefined) return input;

  if (typeof input === 'string') {
    return sanitizeStringForControlTower(input) as unknown as T;
  }
  if (typeof input === 'number' || typeof input === 'boolean') {
    return input;
  }
  if (input instanceof Date) {
    return input;
  }
  if (Buffer.isBuffer(input)) {
    return `[Buffer ${input.length} bytes]` as unknown as T;
  }
  if (input instanceof Error) {
    return {
      name: input.name,
      message: sanitizeStringForControlTower(input.message),
      ...(input.stack ? { stack: sanitizeStringForControlTower(input.stack, 2000) } : {}),
    } as unknown as T;
  }
  if (Array.isArray(input)) {
    return input.slice(0, 100).map((item) => sanitizeForControlTower(item, depth + 1)) as unknown as T;
  }
  if (typeof input === 'object') {
    const out: Record<string, unknown> = {};
    for (const [key, val] of Object.entries(input as Record<string, unknown>)) {
      if (SENSITIVE_KEY_PATTERN.test(key)) {
        out[key] = '[REDACTED]';
      } else if (/url$/i.test(key) && typeof val === 'string') {
        out[key] = redactSignedUrl(val);
      } else {
        out[key] = sanitizeForControlTower(val, depth + 1);
      }
    }
    return out as unknown as T;
  }
  return String(input) as unknown as T;
}
