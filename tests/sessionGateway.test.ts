import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import type { AxiosAdapter } from 'axios';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import '@/i18n';
import { SessionSignIn } from '@/pages/login/SessionSignIn';
import { apiClient } from '@/services/api/client';
import {
  buildAuthHeaders,
  buildSignInUrl,
  buildSignOutUrl,
  classifyGatewayProbe,
  isSameOriginBase,
  parseSessionUserInfo,
  probeSessionGateway,
  resolveLoginOffer,
  resolveUnauthorizedAction,
} from '@/services/api/sessionGateway';
import { shouldAttemptSessionRestore, useAuthStore } from '@/stores/useAuthStore';
import { useConfigStore } from '@/stores/useConfigStore';

const OWN = 'https://cliproxy.example.com';

describe('gateway probe to login mode', () => {
  test('202 is signed in, 401 is signed out, anything else means no gateway', () => {
    expect(classifyGatewayProbe(202)).toBe('signed-in');
    expect(classifyGatewayProbe(401)).toBe('signed-out');
    for (const status of [200, 204, 302, 403, 404, 500, 0, null, undefined]) {
      expect(classifyGatewayProbe(status)).toBe('unavailable');
    }
  });

  test('connects automatically, offers Pocket ID, or keeps the key form', () => {
    expect(resolveLoginOffer('signed-in', OWN, OWN)).toBe('auto-session');
    expect(resolveLoginOffer('signed-out', OWN, OWN)).toBe('offer-session');
    expect(resolveLoginOffer('unavailable', OWN, OWN)).toBe('key-only');
  });

  test('never offers Pocket ID for another server', () => {
    expect(resolveLoginOffer('signed-in', 'https://other.example.com', OWN)).toBe('key-only');
    expect(resolveLoginOffer('signed-out', 'http://cliproxy.example.com', OWN)).toBe('key-only');
    expect(resolveLoginOffer('signed-out', `${OWN}:8317`, OWN)).toBe('key-only');
    expect(resolveLoginOffer('signed-out', `${OWN}/prefix`, OWN)).toBe('key-only');
    expect(isSameOriginBase(`${OWN}/v8/management/`, OWN)).toBe(true);
    expect(isSameOriginBase('', OWN)).toBe(false);
  });

  test('probes same-origin without auth headers and maps the answer', async () => {
    const calls: Array<{ input: string; init?: RequestInit }> = [];
    const respond = (status: number) => async (input: string, init?: RequestInit) => {
      calls.push({ input, init });
      return { status };
    };
    expect(await probeSessionGateway(respond(202))).toBe('signed-in');
    expect(await probeSessionGateway(respond(401))).toBe('signed-out');
    expect(await probeSessionGateway(respond(404))).toBe('unavailable');
    expect(
      await probeSessionGateway(async () => {
        throw new TypeError('Failed to fetch');
      })
    ).toBe('unavailable');

    expect(calls[0].input).toBe('/oauth2/auth');
    expect(calls[0].init?.credentials).toBe('same-origin');
    expect(calls[0].init?.headers).toBeUndefined();
  });

  test('a hung gateway times out as unavailable', async () => {
    const hang = (_input: string, init?: RequestInit) =>
      new Promise<{ status: number }>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(new Error('aborted')));
      });
    expect(await probeSessionGateway(hang, 5)).toBe('unavailable');
  });
});

describe('gateway URLs and identity', () => {
  test('sign-in returns to the dashboard and the current hash route', () => {
    expect(buildSignInUrl('/management.html')).toBe('/oauth2/start?rd=%2Fmanagement.html');
    expect(buildSignInUrl('/management.html', '/logs?tab=x')).toBe(
      `/oauth2/start?rd=${encodeURIComponent('/management.html#/logs?tab=x')}`
    );
    expect(buildSignInUrl('/', '/')).toBe('/oauth2/start?rd=%2Fmanagement.html');
  });

  test('sign-out clears the session and returns to the dashboard', () => {
    expect(buildSignOutUrl('/management.html')).toBe('/oauth2/sign_out?rd=%2Fmanagement.html');
    expect(buildSignOutUrl(undefined)).toBe('/oauth2/sign_out?rd=%2Fmanagement.html');
  });

  test('reads the email from userinfo and ignores junk', () => {
    expect(parseSessionUserInfo({ email: 'frank@example.com', user: 'frank' })).toEqual({
      email: 'frank@example.com',
      name: 'frank',
    });
    expect(parseSessionUserInfo({ preferredUsername: 'f', email: ' ' })).toEqual({
      email: null,
      name: 'f',
    });
    expect(parseSessionUserInfo('nope')).toEqual({ email: null, name: null });
  });
});

describe('header building', () => {
  test('key mode sends the bearer key, session mode sends no key header', () => {
    expect(buildAuthHeaders('key', 'fixture-only')).toEqual({
      Authorization: 'Bearer fixture-only',
    });
    expect(buildAuthHeaders('key', '')).toEqual({});
    expect(buildAuthHeaders('session', 'fixture-only')).toEqual({});
  });
});

describe('api client in session mode', () => {
  const originalWindow = Object.getOwnPropertyDescriptor(globalThis, 'window');
  afterEach(() => {
    apiClient.setConfig({ apiBase: '', managementKey: '' });
    if (originalWindow) Object.defineProperty(globalThis, 'window', originalWindow);
    else Reflect.deleteProperty(globalThis, 'window');
  });

  test('strips key headers, sends cookies, and drops any key it is given', async () => {
    apiClient.setConfig({ apiBase: OWN, managementKey: 'fixture-only', authMode: 'session' });
    const adapter: AxiosAdapter = async (config) => {
      expect(config.baseURL).toBe(`${OWN}/v8/management`);
      expect(config.headers.Authorization).toBeUndefined();
      expect(config.headers['X-Management-Key']).toBeUndefined();
      expect(config.withCredentials).toBe(true);
      return { data: {}, status: 200, statusText: 'OK', headers: {}, config };
    };
    await apiClient.get('/config', {
      adapter,
      headers: { Authorization: 'Bearer stray', 'X-Management-Key': 'stray' },
    });
    await apiClient.captureConnection().get('/config', { adapter });
  });

  test('key mode still sends the bearer key', async () => {
    apiClient.setConfig({ apiBase: OWN, managementKey: 'fixture-only' });
    const adapter: AxiosAdapter = async (config) => {
      expect(config.headers.Authorization).toBe('Bearer fixture-only');
      return { data: {}, status: 200, statusText: 'OK', headers: {}, config };
    };
    await apiClient.get('/config', { adapter });
  });

  test('switching modes invalidates the connection revision', () => {
    apiClient.setConfig({ apiBase: OWN, managementKey: '' });
    const before = apiClient.getConnectionRevision();
    apiClient.setConfig({ apiBase: OWN, managementKey: '', authMode: 'session' });
    expect(apiClient.getConnectionRevision()).toBe(before + 1);
  });

  test('a 401 reports the session mode so it is not treated as a wrong key', async () => {
    const events: Array<{ type: string; detail: unknown }> = [];
    Object.defineProperty(globalThis, 'window', {
      configurable: true,
      value: {
        dispatchEvent: (event: Event) => {
          events.push({ type: event.type, detail: (event as CustomEvent).detail });
          return true;
        },
      },
    });
    apiClient.setConfig({ apiBase: OWN, managementKey: '', authMode: 'session' });
    const unauthorized: AxiosAdapter = async (config) => {
      throw { isAxiosError: true, message: 'Unauthorized', config, response: { status: 401 } };
    };
    await expect(apiClient.get('/config', { adapter: unauthorized })).rejects.toMatchObject({
      status: 401,
    });
    expect(events).toEqual([{ type: 'unauthorized', detail: { authMode: 'session' } }]);
    expect(resolveUnauthorizedAction('session')).toBe('session-expired');
    expect(resolveUnauthorizedAction('key')).toBe('logout');
  });
});

describe('stale 401s across a mode switch', () => {
  const originalWindow = Object.getOwnPropertyDescriptor(globalThis, 'window');
  afterEach(() => {
    apiClient.setConfig({ apiBase: '', managementKey: '' });
    if (originalWindow) Object.defineProperty(globalThis, 'window', originalWindow);
    else Reflect.deleteProperty(globalThis, 'window');
  });

  const captureEvents = () => {
    const events: unknown[] = [];
    Object.defineProperty(globalThis, 'window', {
      configurable: true,
      value: {
        dispatchEvent: (event: Event) => {
          events.push((event as CustomEvent).detail);
          return true;
        },
      },
    });
    return events;
  };

  /** An adapter whose 401 is released by the test, after the request has been sent. */
  const pending401 = () => {
    let fail: () => void = () => undefined;
    let markSent: () => void = () => undefined;
    const sent = new Promise<void>((resolve) => {
      markSent = resolve;
    });
    const adapter: AxiosAdapter = (config) =>
      new Promise((_resolve, reject) => {
        fail = () =>
          reject({
            isAxiosError: true,
            message: 'Unauthorized',
            config,
            response: { status: 401 },
          });
        markSent();
      });
    return { adapter, sent, fail: () => fail() };
  };

  test('a session 401 that lands after switching to key mode is not reported', async () => {
    const events = captureEvents();
    apiClient.setConfig({ apiBase: OWN, managementKey: '', authMode: 'session' });
    const request = pending401();
    const inflight = apiClient.get('/config', { adapter: request.adapter });
    await request.sent;
    apiClient.setConfig({ apiBase: OWN, managementKey: 'fixture-only' });
    request.fail();
    await expect(inflight).rejects.toMatchObject({ status: 401 });
    expect(events).toEqual([]);
  });

  test('a key 401 that lands after switching to session mode is not reported', async () => {
    const events = captureEvents();
    apiClient.setConfig({ apiBase: OWN, managementKey: 'fixture-only' });
    const request = pending401();
    const inflight = apiClient.get('/config', { adapter: request.adapter });
    await request.sent;
    apiClient.setConfig({ apiBase: OWN, managementKey: '', authMode: 'session' });
    request.fail();
    await expect(inflight).rejects.toMatchObject({ status: 401 });
    expect(events).toEqual([]);
  });
});

describe('session sign-in view', () => {
  const render = (props: Partial<Parameters<typeof SessionSignIn>[0]> = {}) =>
    renderToStaticMarkup(
      createElement(
        SessionSignIn,
        {
          redirecting: false,
          expired: false,
          keyFormOpen: false,
          onSignIn: () => undefined,
          onKeyFormOpenChange: () => undefined,
          ...props,
        },
        createElement('form', { id: 'key-form' })
      )
    );

  test('keeps the key form behind a closed disclosure', () => {
    const markup = render();
    expect(markup).toContain('aria-expanded="false"');
    expect(markup).not.toContain('key-form');
  });

  test('shows a failed automatic connection while the key form is closed', () => {
    const markup = render({ error: 'HTTP 500: backend failed' });
    expect(markup).toContain('role="alert"');
    expect(markup).toContain('HTTP 500: backend failed');
    expect(markup).not.toContain('key-form');
  });
});

describe('auth store session handling', () => {
  const originalStorage = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
  let values: Map<string, string>;

  beforeEach(() => {
    values = new Map();
    Object.defineProperty(globalThis, 'localStorage', {
      configurable: true,
      value: {
        getItem: (key: string) => values.get(key) ?? null,
        setItem: (key: string, value: string) => values.set(key, value),
        removeItem: (key: string) => values.delete(key),
      },
    });
  });

  afterEach(() => {
    useAuthStore.getState().logout();
    useAuthStore.setState({ sessionExpired: false });
    if (originalStorage) Object.defineProperty(globalThis, 'localStorage', originalStorage);
    else Reflect.deleteProperty(globalThis, 'localStorage');
  });

  test('restores session mode only for its own origin after a sign-in', () => {
    expect(shouldAttemptSessionRestore(true, 'session', OWN, OWN)).toBe(true);
    expect(shouldAttemptSessionRestore(true, 'session', '', OWN)).toBe(true);
    expect(shouldAttemptSessionRestore(false, 'session', OWN, OWN)).toBe(false);
    expect(shouldAttemptSessionRestore(true, 'key', OWN, OWN)).toBe(false);
    expect(shouldAttemptSessionRestore(true, 'session', 'https://other.example.com', OWN)).toBe(
      false
    );
  });

  test('a session restore keeps its probe answer for the login page', async () => {
    const originalWindow = Object.getOwnPropertyDescriptor(globalThis, 'window');
    const originalFetch = globalThis.fetch;
    const probes: string[] = [];
    Object.defineProperty(globalThis, 'window', {
      configurable: true,
      value: {
        location: { protocol: 'https:', hostname: 'cliproxy.example.com', port: '' },
      },
    });
    globalThis.fetch = (async (input: string) => {
      probes.push(String(input));
      return { status: 401 };
    }) as unknown as typeof fetch;
    try {
      useAuthStore.getState().logout();
      useAuthStore.setState({ apiBase: OWN, authMode: 'session' });
      values.set('isLoggedIn', 'true');

      expect(await useAuthStore.getState().restoreSession()).toBe(false);
      expect(useAuthStore.getState().restoreGatewayProbe).toBe('signed-out');
      expect(probes).toEqual(['/oauth2/auth']);
      expect(values.has('isLoggedIn')).toBe(false);
    } finally {
      globalThis.fetch = originalFetch;
      if (originalWindow) Object.defineProperty(globalThis, 'window', originalWindow);
      else Reflect.deleteProperty(globalThis, 'window');
    }
  });

  test('a failed session restore is recorded so the login page does not retry it', async () => {
    const originalWindow = Object.getOwnPropertyDescriptor(globalThis, 'window');
    const originalFetch = globalThis.fetch;
    const originalFetchConfig = useConfigStore.getState().fetchConfig;
    const failure = Object.assign(new Error('backend failed'), { status: 500 });
    Object.defineProperty(globalThis, 'window', {
      configurable: true,
      value: {
        location: { protocol: 'https:', hostname: 'cliproxy.example.com', port: '' },
      },
    });
    globalThis.fetch = (async () => ({ status: 202 })) as unknown as typeof fetch;
    useConfigStore.setState({
      fetchConfig: async () => {
        throw failure;
      },
    });
    const warn = console.warn;
    console.warn = () => undefined;
    try {
      useAuthStore.getState().logout();
      useAuthStore.setState({ apiBase: OWN, authMode: 'session' });
      values.set('isLoggedIn', 'true');

      expect(await useAuthStore.getState().restoreSession()).toBe(false);
      expect(useAuthStore.getState().restoreGatewayProbe).toBe('signed-in');
      expect(useAuthStore.getState().restoreSessionError).toBe(failure);
      expect(useAuthStore.getState().isAuthenticated).toBe(false);
    } finally {
      console.warn = warn;
      useConfigStore.setState({ fetchConfig: originalFetchConfig });
      globalThis.fetch = originalFetch;
      if (originalWindow) Object.defineProperty(globalThis, 'window', originalWindow);
      else Reflect.deleteProperty(globalThis, 'window');
    }
  });

  test('an expired session clears local state and flags it, without a key', () => {
    useAuthStore.setState({
      isAuthenticated: true,
      apiBase: OWN,
      managementKey: '',
      authMode: 'session',
      sessionEmail: 'frank@example.com',
      connectionStatus: 'connected',
    });
    values.set('isLoggedIn', 'true');

    useAuthStore.getState().expireSession();

    const state = useAuthStore.getState();
    expect(state.isAuthenticated).toBe(false);
    expect(state.sessionExpired).toBe(true);
    expect(state.authMode).toBe('session');
    expect(state.sessionEmail).toBeNull();
    expect(state.managementKey).toBe('');
    expect(values.has('isLoggedIn')).toBe(false);
  });

  test('never persists a key in session mode', () => {
    useAuthStore.setState({
      apiBase: OWN,
      managementKey: 'fixture-only',
      rememberPassword: true,
      authMode: 'session',
    });
    const partialize = useAuthStore.persist.getOptions().partialize;
    const persisted = partialize?.(useAuthStore.getState()) as Record<string, unknown>;
    expect(persisted.authMode).toBe('session');
    expect('managementKey' in persisted).toBe(false);

    useAuthStore.setState({ authMode: 'key' });
    const keyPersisted = partialize?.(useAuthStore.getState()) as Record<string, unknown>;
    expect(keyPersisted.managementKey).toBe('fixture-only');
  });

  test('session mode sign-out also ends the Pocket ID session', () => {
    const originalWindow = Object.getOwnPropertyDescriptor(globalThis, 'window');
    const assigned: string[] = [];
    Object.defineProperty(globalThis, 'window', {
      configurable: true,
      value: {
        location: { pathname: '/management.html', assign: (url: string) => assigned.push(url) },
      },
    });
    try {
      useAuthStore.setState({ isAuthenticated: true, apiBase: OWN, authMode: 'session' });
      useAuthStore.getState().signOut();
      expect(useAuthStore.getState().isAuthenticated).toBe(false);
      expect(assigned).toEqual(['/oauth2/sign_out?rd=%2Fmanagement.html']);
    } finally {
      if (originalWindow) Object.defineProperty(globalThis, 'window', originalWindow);
      else Reflect.deleteProperty(globalThis, 'window');
    }
  });

  test('key mode sign-out stays a local logout', () => {
    useAuthStore.setState({ isAuthenticated: true, apiBase: OWN, authMode: 'key' });
    // No window in this environment: a session sign-out would need window.location.
    useAuthStore.getState().signOut();
    expect(useAuthStore.getState().isAuthenticated).toBe(false);
  });
});
