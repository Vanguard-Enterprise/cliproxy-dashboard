/**
 * 认证状态管理
 * 从原项目 src/modules/login.js 和 src/core/connection.js 迁移
 */

import { create } from 'zustand';
import { persist, createJSONStorage } from 'zustand/middleware';
import type { AuthMode, AuthState, LoginCredentials, ConnectionStatus } from '@/types';
import { STORAGE_KEY_AUTH } from '@/utils/constants';
import { isCurrentObfuscated } from '@/utils/encryption';
import { obfuscatedStorage } from '@/services/storage/secureStorage';
import { apiClient } from '@/services/api/client';
import { LegacyBackendError, probeLegacyBackend } from '@/services/api/legacyBackendProbe';
import { useConfigStore } from './useConfigStore';
import { useModelsStore } from './useModelsStore';
import { useQuotaStore } from './useQuotaStore';
import { detectApiBaseFromLocation, normalizeApiBase } from '@/utils/connection';
import {
  buildSignOutUrl,
  fetchSessionUserInfo,
  isSameOriginBase,
  probeSessionGateway,
  resolveUnauthorizedAction,
  type SessionGatewayState,
} from '@/services/api/sessionGateway';

interface AuthStoreState extends AuthState {
  connectionStatus: ConnectionStatus;

  /** Set when a Pocket ID session ended with a 401; the login page explains it instead of a key error. */
  sessionExpired: boolean;
  /** The `/oauth2/auth` answer from the last restore, so the login page does not probe twice. */
  restoreGatewayProbe: SessionGatewayState | null;
  /** Why the session restore failed after a signed-in probe, so the login page does not retry. */
  restoreSessionError: unknown;

  // 操作
  login: (credentials: LoginCredentials) => Promise<void>;
  /** Connects through the Pocket ID gateway on the dashboard's own origin, without a key. */
  /** Resolves false when a newer connection replaced this attempt before it finished. */
  loginWithSession: () => Promise<boolean>;
  /** Clears local connection state only. */
  logout: () => void;
  /** User sign-out: key mode is a local logout, session mode also ends the Pocket ID session. */
  signOut: () => void;
  /** Handles a 401 in session mode: clears local state without treating it as a wrong key. */
  expireSession: () => void;
  checkAuth: () => Promise<boolean>;
  restoreSession: () => Promise<boolean>;
  /** 同步判断 restoreSession 是否会尝试自动登录（不产生副作用），用于决定首屏显示启动画面还是表单 */
  hasRestorableSession: () => boolean;
  updateServerVersion: (version: string | null, buildDate?: string | null) => void;
  updateServerPluginSupport: (supportsPlugin: boolean) => void;
}

let restoreSessionPromise: Promise<boolean> | null = null;

/**
 * 自动登录的前提：上次登录时勾选了记住密码且未登出（isLoggedIn 标记），并且保存了密钥。
 * restoreSession 与 hasRestorableSession 共用此判断，保证"显示启动画面"与"真的去自动登录"一致。
 */
export const shouldAttemptAutoLogin = (
  wasLoggedIn: boolean,
  apiBase: string,
  managementKey: string
): boolean => wasLoggedIn && Boolean(apiBase) && Boolean(managementKey);

/** Session mode restores without a key, but only against the dashboard's own origin. */
export const shouldAttemptSessionRestore = (
  wasLoggedIn: boolean,
  authMode: AuthMode | undefined,
  apiBase: string,
  ownBase: string
): boolean =>
  wasLoggedIn && authMode === 'session' && isSameOriginBase(apiBase || ownBase, ownBase);

const clearConnectionCaches = () => {
  useConfigStore.getState().clearCache();
  useModelsStore.getState().clearCache();
  useQuotaStore.getState().clearQuotaCache();
  useQuotaStore.getState().clearCodexCreditOverageOperations();
};

export const useAuthStore = create<AuthStoreState>()(
  persist(
    (set, get) => ({
      // 初始状态
      isAuthenticated: false,
      apiBase: '',
      managementKey: '',
      authMode: 'key',
      sessionEmail: null,
      sessionExpired: false,
      restoreGatewayProbe: null,
      restoreSessionError: null,
      rememberPassword: false,
      serverVersion: null,
      serverBuildDate: null,
      supportsPlugin: false,
      connectionStatus: 'disconnected',

      // 恢复会话并自动登录
      restoreSession: () => {
        if (restoreSessionPromise) return restoreSessionPromise;

        restoreSessionPromise = (async () => {
          const wasLoggedIn = localStorage.getItem('isLoggedIn') === 'true';
          const ownBase = detectApiBaseFromLocation();
          set({ restoreGatewayProbe: null, restoreSessionError: null });
          if (shouldAttemptSessionRestore(wasLoggedIn, get().authMode, get().apiBase, ownBase)) {
            // Re-check the Pocket ID session before touching the management API.
            const probe = await probeSessionGateway();
            set({ restoreGatewayProbe: probe });
            if (probe !== 'signed-in') {
              localStorage.removeItem('isLoggedIn');
              return false;
            }
            try {
              return await get().loginWithSession();
            } catch (error) {
              console.warn('Session restore failed:', error);
              set({ restoreSessionError: error });
              return false;
            }
          }
          const legacyBase =
            obfuscatedStorage.getItem<string>('apiBase') ||
            obfuscatedStorage.getItem<string>('apiUrl', { encrypt: true });
          const { apiBase, managementKey, rememberPassword } = get();
          const resolvedBase = normalizeApiBase(
            apiBase || legacyBase || detectApiBaseFromLocation()
          );
          const resolvedKey = managementKey || '';
          const resolvedRememberPassword = rememberPassword;

          set({
            apiBase: resolvedBase,
            managementKey: resolvedKey,
            rememberPassword: resolvedRememberPassword,
          });
          apiClient.setConfig({ apiBase: resolvedBase, managementKey: resolvedKey });

          if (shouldAttemptAutoLogin(wasLoggedIn, resolvedBase, resolvedKey)) {
            try {
              await get().login({
                apiBase: resolvedBase,
                managementKey: resolvedKey,
                rememberPassword: resolvedRememberPassword,
              });
              return true;
            } catch (error) {
              console.warn('Auto login failed:', error);
              return false;
            }
          }

          return false;
        })();

        return restoreSessionPromise;
      },

      hasRestorableSession: () => {
        if (typeof localStorage === 'undefined') return false;
        const wasLoggedIn = localStorage.getItem('isLoggedIn') === 'true';
        const { apiBase, managementKey, authMode } = get();
        if (authMode === 'session') {
          return shouldAttemptSessionRestore(
            wasLoggedIn,
            authMode,
            apiBase,
            detectApiBaseFromLocation()
          );
        }
        // 与 restoreSession 相同：地址总能回退到当前访问地址，因此只需地址非空的占位判断
        const base = apiBase || detectApiBaseFromLocation();
        return shouldAttemptAutoLogin(wasLoggedIn, base, managementKey);
      },

      // 登录
      login: async (credentials) => {
        const apiBase = normalizeApiBase(credentials.apiBase);
        const managementKey = credentials.managementKey.trim();
        const rememberPassword = credentials.rememberPassword ?? get().rememberPassword ?? false;

        try {
          set({
            connectionStatus: 'connecting',
            authMode: 'key',
            sessionEmail: null,
            sessionExpired: false,
            serverVersion: null,
            serverBuildDate: null,
            supportsPlugin: false,
          });
          clearConnectionCaches();

          // 配置 API 客户端
          apiClient.setConfig({
            apiBase,
            managementKey,
            authMode: 'key',
          });

          // 测试连接 - 获取配置。只在 v8 路由不存在时诊断旧版后端。
          const revision = apiClient.getConnectionRevision();
          try {
            await useConfigStore.getState().fetchConfig(true);
          } catch (error) {
            if (
              (error as { status?: number })?.status === 404 &&
              revision === apiClient.getConnectionRevision() &&
              (await probeLegacyBackend(apiBase, managementKey)) &&
              revision === apiClient.getConnectionRevision()
            ) {
              throw new LegacyBackendError();
            }
            throw error;
          }

          // 登录成功
          set({
            isAuthenticated: true,
            apiBase,
            managementKey,
            rememberPassword,
            connectionStatus: 'connected',
          });
          if (rememberPassword) {
            localStorage.setItem('isLoggedIn', 'true');
          } else {
            localStorage.removeItem('isLoggedIn');
          }
        } catch (error: unknown) {
          set({ connectionStatus: 'error' });
          throw error;
        }
      },

      loginWithSession: async () => {
        const apiBase = detectApiBaseFromLocation();
        let revision = apiClient.getConnectionRevision();
        try {
          set({
            connectionStatus: 'connecting',
            authMode: 'session',
            managementKey: '',
            sessionEmail: null,
            sessionExpired: false,
            serverVersion: null,
            serverBuildDate: null,
            supportsPlugin: false,
          });
          clearConnectionCaches();
          apiClient.setConfig({ apiBase, managementKey: '', authMode: 'session' });
          revision = apiClient.getConnectionRevision();
          await useConfigStore.getState().fetchConfig(true);
          // A logout or another login replaced this attempt while it waited.
          if (revision !== apiClient.getConnectionRevision()) return false;

          set({
            isAuthenticated: true,
            apiBase,
            managementKey: '',
            authMode: 'session',
            connectionStatus: 'connected',
          });
          // The cookie carries the session, so a reload always tries session mode again.
          localStorage.setItem('isLoggedIn', 'true');

          void fetchSessionUserInfo().then((info) => {
            if (revision !== apiClient.getConnectionRevision() || get().authMode !== 'session') {
              return;
            }
            set({ sessionEmail: info?.email ?? info?.name ?? null });
          });
          return true;
        } catch (error: unknown) {
          if (revision !== apiClient.getConnectionRevision()) return false;
          set({ connectionStatus: 'error' });
          throw error;
        }
      },

      signOut: () => {
        const wasSession = get().authMode === 'session';
        get().logout();
        if (wasSession && typeof window !== 'undefined') {
          window.location.assign(buildSignOutUrl(window.location.pathname));
        }
      },

      expireSession: () => {
        get().logout();
        set({ authMode: 'session', sessionExpired: true });
      },

      // 登出
      logout: () => {
        restoreSessionPromise = null;
        apiClient.setConfig({ apiBase: '', managementKey: '' });
        clearConnectionCaches();
        set({
          isAuthenticated: false,
          apiBase: '',
          managementKey: '',
          authMode: 'key',
          sessionEmail: null,
          serverVersion: null,
          serverBuildDate: null,
          supportsPlugin: false,
          connectionStatus: 'disconnected',
        });
        localStorage.removeItem('isLoggedIn');
      },

      // 检查认证状态
      checkAuth: async () => {
        const { managementKey, apiBase, authMode } = get();

        if (!apiBase || (authMode === 'key' && !managementKey)) {
          return false;
        }

        try {
          // 重新配置客户端
          apiClient.setConfig({ apiBase, managementKey, authMode });
          set({ supportsPlugin: false });

          // 验证连接
          await useConfigStore.getState().fetchConfig();

          set({
            isAuthenticated: true,
            connectionStatus: 'connected',
          });

          return true;
        } catch {
          set({
            isAuthenticated: false,
            connectionStatus: 'error',
            supportsPlugin: false,
          });
          return false;
        }
      },

      // 更新服务器版本
      updateServerVersion: (version, buildDate) => {
        set({
          serverVersion: version || null,
          serverBuildDate: buildDate || null,
        });
      },

      updateServerPluginSupport: (supportsPlugin) => {
        set({ supportsPlugin });
      },
    }),
    {
      name: STORAGE_KEY_AUTH,
      storage: createJSONStorage(() => ({
        getItem: (name) => {
          // Retire all pre-v2 login credentials without decoding or migrating them.
          localStorage.removeItem('managementKey');
          const raw = localStorage.getItem(name);
          if (!raw || !isCurrentObfuscated(raw)) {
            localStorage.removeItem(name);
            localStorage.removeItem('isLoggedIn');
            return null;
          }
          const data = obfuscatedStorage.getItem<AuthStoreState>(name);
          return data ? JSON.stringify(data) : null;
        },
        setItem: (name, value) => {
          obfuscatedStorage.setItem(name, JSON.parse(value));
        },
        removeItem: (name) => {
          obfuscatedStorage.removeItem(name);
        },
      })),
      partialize: (state) => ({
        apiBase: state.apiBase,
        authMode: state.authMode,
        // Session mode never stores a key.
        ...(state.rememberPassword && state.authMode === 'key'
          ? { managementKey: state.managementKey }
          : {}),
        rememberPassword: state.rememberPassword,
        serverVersion: state.serverVersion,
        serverBuildDate: state.serverBuildDate,
      }),
    }
  )
);

// 监听全局未授权事件
if (typeof window !== 'undefined') {
  window.addEventListener('unauthorized', ((event: Event) => {
    const state = useAuthStore.getState();
    const detail = (event as CustomEvent<{ authMode?: AuthMode } | null>).detail;
    const mode = detail?.authMode ?? state.authMode;
    // A 401 from a request made under the other mode is stale and must not end this session.
    if (mode !== state.authMode) return;
    if (resolveUnauthorizedAction(mode) === 'session-expired') {
      state.expireSession();
    } else {
      state.logout();
    }
  }) as EventListener);

  window.addEventListener('server-version-update', ((e: CustomEvent) => {
    const detail = e.detail || {};
    useAuthStore.getState().updateServerVersion(detail.version || null, detail.buildDate || null);
  }) as EventListener);

  window.addEventListener('server-plugin-support-update', ((e: CustomEvent) => {
    useAuthStore.getState().updateServerPluginSupport(e.detail?.supportsPlugin === true);
  }) as EventListener);
}
