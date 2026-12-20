/**
 * Control Tower API client (same-origin cookie / header auth, zero secret persistence).
 */
export async function ctFetch(path, options = {}) {
  const url = path.startsWith('/api/') ? path : `/api/control-tower${path}`;
  const headers = { ...(options.headers || {}) };
  if (options.body && !headers['Content-Type']) {
    headers['Content-Type'] = 'application/json';
  }
  const res = await fetch(url, {
    ...options,
    headers,
    credentials: 'same-origin',
  });

  const contentType = res.headers.get('content-type') || '';
  if (!res.ok) {
    let errPayload = null;
    if (contentType.includes('application/json')) {
      errPayload = await res.json().catch(() => null);
    }
    const err = new Error(errPayload?.error || `HTTP ${res.status} (${url})`);
    err.status = res.status;
    err.authRequired = Boolean(errPayload?.authRequired);
    throw err;
  }

  if (contentType.includes('application/json')) {
    return res.json();
  }
  return res.text();
}

export function fmtUsd(value) {
  if (value === null || value === undefined || Number.isNaN(Number(value))) return 'Not reported';
  return `$${Number(value).toFixed(4)}`;
}

export function fmtMs(value) {
  if (value === null || value === undefined || Number.isNaN(Number(value))) return 'Not reported';
  const n = Number(value);
  if (n < 1000) return `${Math.round(n)} ms`;
  return `${(n / 1000).toFixed(2)} s`;
}

export function fmtBytes(bytes) {
  if (bytes === null || bytes === undefined || Number.isNaN(Number(bytes))) return 'Not reported';
  const b = Number(bytes);
  if (b === 0) return '0 B';
  if (b < 1024) return `${b} B`;
  if (b < 1024 * 1024) return `${(b / 1024).toFixed(1)} KB`;
  if (b < 1024 * 1024 * 1024) return `${(b / (1024 * 1024)).toFixed(2)} MB`;
  return `${(b / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

export function fmtTime(iso) {
  if (!iso) return 'Not reported';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return 'Not reported';
  return d.toLocaleString();
}

export function esc(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}
