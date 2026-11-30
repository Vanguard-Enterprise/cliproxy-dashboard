/**
 * Pocket ID session gateway (oauth2-proxy on the dashboard's own origin).
 *
 * When the gateway is deployed, management requests without a key header are routed through
 * oauth2-proxy, which checks the HttpOnly session cookie and injects the management key on the
 * server side. The dashboard then never holds a key. Without the gateway, `/oauth2/auth` reaches
 * the proxy itself and answers with something other than 202 or 401.
 */

import type { AuthMode } from '@/types';
import { normalizeApiBase } from '@/utils/connection';

export const SESSION_GATEWAY_PATHS = {
  auth: '/oauth2/auth',
  userInfo: '/oauth2/userinfo',
  start: '/oauth2/start',
  signOut: '/oauth2/sign_out',
} as const;

/** Where oauth2-proxy sends the browser back to when the dashboard path is unknown. */
export const DEFAULT_DASHBOARD_PATH = '/management.html';

const PROBE_TIMEOUT_MS = 5000;

export type SessionGatewayState = 'signed-in' | 'signed-out' | 'unavailable';

/** 202 means a valid session, 401 a gateway without a session; anything else means no gateway. */
export function classifyGatewayProbe(status: number | null | undefined): SessionGatewayState {
  if (status === 202) return 'signed-in';
  if (status === 401) return 'signed-out';
  return 'unavailable';
}

/** Session mode only applies when the dashboard talks to the origin it was served from. */
export function isSameOriginBase(apiBase: string, ownBase: string): boolean {
  const target = normalizeApiBase(apiBase);
  const own = normalizeApiBase(ownBase);
  if (!target || !own) return false;
  try {
    const targetUrl = new URL(target);
    return targetUrl.origin === new URL(own).origin && targetUrl.pathname === '/';
  } catch {
    return false;
  }
}

/** Decides what the login page offers once the probe has answered. */
export function resolveLoginOffer(
  gateway: SessionGatewayState,
  apiBase: string,
  ownBase: string
): 'auto-session' | 'offer-session' | 'key-only' {
  if (!isSameOriginBase(apiBase, ownBase)) return 'key-only';
  if (gateway === 'signed-in') return 'auto-session';
  if (gateway === 'signed-out') return 'offer-session';
  return 'key-only';
}

type FetchLike = (input: string, init?: RequestInit) => Promise<Pick<Response, 'status'>>;

/** Probes `/oauth2/auth` without auth headers; network errors and timeouts count as no gateway. */
export async function probeSessionGateway(
  fetchImpl: FetchLike = (input, init) => fetch(input, init),
  timeoutMs = PROBE_TIMEOUT_MS
): Promise<SessionGatewayState> {
  const controller = typeof AbortController === 'function' ? new AbortController() : null;
  const timer = controller ? setTimeout(() => controller.abort(), timeoutMs) : null;
  try {
    const response = await fetchImpl(SESSION_GATEWAY_PATHS.auth, {
      method: 'GET',
      credentials: 'same-origin',
      cache: 'no-store',
      redirect: 'manual',
      signal: controller?.signal,
    });
    return classifyGatewayProbe(response.status);
  } catch {
    return 'unavailable';
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export interface SessionUserInfo {
  email: string | null;
  name: string | null;
}

const text = (value: unknown): string | null =>
  typeof value === 'string' && value.trim() ? value.trim() : null;

export function parseSessionUserInfo(data: unknown): SessionUserInfo {
  if (!data || typeof data !== 'object') return { email: null, name: null };
  const record = data as Record<string, unknown>;
  return {
    email: text(record.email),
    name: text(record.preferredUsername) ?? text(record.user),
  };
}

export async function fetchSessionUserInfo(
  fetchImpl: (input: string, init?: RequestInit) => Promise<Response> = (input, init) =>
    fetch(input, init)
): Promise<SessionUserInfo | null> {
  try {
    const response = await fetchImpl(SESSION_GATEWAY_PATHS.userInfo, {
      credentials: 'same-origin',
      cache: 'no-store',
      headers: { Accept: 'application/json' },
    });
    if (!response.ok) return null;
    return parseSessionUserInfo(await response.json());
  } catch {
    return null;
  }
}

const dashboardPath = (pathname: string | undefined): string =>
  pathname && pathname !== '/' ? pathname : DEFAULT_DASHBOARD_PATH;

/** `/oauth2/start` with a same-origin return path, optionally back to a hash route. */
export function buildSignInUrl(pathname?: string, route?: string): string {
  const hash = route && route !== '/' ? `#${route.startsWith('/') ? route : `/${route}`}` : '';
  const rd = `${dashboardPath(pathname)}${hash}`;
  return `${SESSION_GATEWAY_PATHS.start}?rd=${encodeURIComponent(rd)}`;
}

export function buildSignOutUrl(pathname?: string): string {
  return `${SESSION_GATEWAY_PATHS.signOut}?rd=${encodeURIComponent(dashboardPath(pathname))}`;
}

/** Key mode sends the bearer key; session mode sends no key header and relies on the cookie. */
export function buildAuthHeaders(mode: AuthMode, managementKey: string): Record<string, string> {
  if (mode === 'session') return {};
  return managementKey ? { Authorization: `Bearer ${managementKey}` } : {};
}

/**
 * A 401 in key mode means the key was rejected and the client logs out as before.
 * In session mode it means the Pocket ID session ended, which is not a key error.
 */
export function resolveUnauthorizedAction(mode: AuthMode): 'logout' | 'session-expired' {
  return mode === 'session' ? 'session-expired' : 'logout';
}
