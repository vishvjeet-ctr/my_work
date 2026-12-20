import { createHmac, timingSafeEqual } from 'node:crypto';
import type { NextFunction, Request, Response } from 'express';
import { AppEnv } from '../config/env.js';

export const CONTROL_TOWER_COOKIE_NAME = 'ct_session';

function getSigningSecret(env: AppEnv): string {
  return (
    env.CONTROL_TOWER_SESSION_SECRET ||
    env.CONTROL_TOWER_ADMIN_TOKEN ||
    env.TELEGRAM_WEBHOOK_SECRET ||
    'local-dev-control-tower-ephemeral-signing-key'
  );
}

export function safeCompareStrings(a: string, b: string): boolean {
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) return false;
  return timingSafeEqual(bufA, bufB);
}

export function signSessionCookieValue(env: AppEnv, issuedAtMs = Date.now()): string {
  const payload = `admin.${issuedAtMs}`;
  const sig = createHmac('sha256', getSigningSecret(env)).update(payload).digest('hex');
  return `${payload}.${sig}`;
}

export function verifySessionCookieValue(
  env: AppEnv,
  cookieValue: string | undefined,
  maxAgeMs = 7 * 24 * 60 * 60 * 1000
): boolean {
  if (!cookieValue) return false;
  const parts = cookieValue.split('.');
  if (parts.length !== 3 || parts[0] !== 'admin') return false;
  const issuedAtMs = Number(parts[1]);
  if (!Number.isFinite(issuedAtMs) || Date.now() - issuedAtMs > maxAgeMs) {
    return false;
  }
  const payload = `${parts[0]}.${parts[1]}`;
  const expectedSig = createHmac('sha256', getSigningSecret(env)).update(payload).digest('hex');
  return safeCompareStrings(parts[2] ?? '', expectedSig);
}

export function parseCookieHeader(cookieHeader: string | undefined, name: string): string | undefined {
  if (!cookieHeader) return undefined;
  for (const chunk of cookieHeader.split(';')) {
    const idx = chunk.indexOf('=');
    if (idx <= 0) continue;
    const key = chunk.slice(0, idx).trim();
    if (key === name) {
      return decodeURIComponent(chunk.slice(idx + 1).trim());
    }
  }
  return undefined;
}

export interface ControlTowerAuthStatus {
  authRequired: boolean;
  authenticated: boolean;
  actor: string;
}

export function evaluateControlTowerRequestAuth(
  req: Request,
  env: AppEnv
): ControlTowerAuthStatus {
  const configuredToken = env.CONTROL_TOWER_ADMIN_TOKEN?.trim();
  if (!configuredToken) {
    return {
      authRequired: false,
      authenticated: true,
      actor: 'local-operator',
    };
  }

  const cookieToken = parseCookieHeader(req.headers.cookie, CONTROL_TOWER_COOKIE_NAME);
  if (verifySessionCookieValue(env, cookieToken)) {
    return { authRequired: true, authenticated: true, actor: 'control-tower-admin' };
  }

  const headerToken =
    typeof req.headers['x-control-tower-token'] === 'string'
      ? req.headers['x-control-tower-token'].trim()
      : undefined;
  if (headerToken && safeCompareStrings(headerToken, configuredToken)) {
    return { authRequired: true, authenticated: true, actor: 'control-tower-admin' };
  }

  const authHeader =
    typeof req.headers.authorization === 'string' ? req.headers.authorization.trim() : '';
  if (authHeader.toLowerCase().startsWith('bearer ')) {
    const bearer = authHeader.slice(7).trim();
    if (bearer && safeCompareStrings(bearer, configuredToken)) {
      return { authRequired: true, authenticated: true, actor: 'control-tower-admin' };
    }
  }

  return {
    authRequired: true,
    authenticated: false,
    actor: 'anonymous',
  };
}

/**
 * Enforces Control Tower admin authentication (when CONTROL_TOWER_ADMIN_TOKEN is set)
 * and rejects cross-origin browser mutations (CSRF mitigation).
 */
export function createControlTowerAuthMiddleware(env: AppEnv) {
  return (req: Request, res: Response, next: NextFunction): void => {
    // Allow auth login/logout/session status endpoints without session yet
    if (req.path.startsWith('/auth/')) {
      next();
      return;
    }

    // Same-origin CSRF protection for state-changing requests when an Origin header is supplied
    if (['POST', 'PUT', 'PATCH', 'DELETE'].includes(req.method.toUpperCase())) {
      const origin = req.headers.origin;
      const host = req.headers.host;
      if (origin && host) {
        try {
          const originHost = new URL(origin).host;
          if (originHost !== host) {
            res.status(403).json({ error: 'Cross-origin mutating request rejected.' });
            return;
          }
        } catch {
          res.status(403).json({ error: 'Invalid Origin header.' });
          return;
        }
      }
    }

    const auth = evaluateControlTowerRequestAuth(req, env);
    if (!auth.authenticated) {
      res.status(401).json({
        error: 'Control Tower authentication required.',
        authRequired: true,
      });
      return;
    }

    (req as Request & { controlTowerActor?: string }).controlTowerActor = auth.actor;
    next();
  };
}
