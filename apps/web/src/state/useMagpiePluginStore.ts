/**
 * Osmat v2.4.8 — Pluggable Magpie Cloud Plugin React Store (`useMagpiePluginStore.ts`).
 * - Completely dormant (ZERO polling, ZERO UI residue) when `config.enabled === false`.
 * - Fetches lightweight statusline when enabled and full dashboard snapshot when telemetry sheet opens.
 * Author: Tanner
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import '../i18n/registerMagpieMessages';
import { useI18n } from '../i18n/messages';
import type {
  MagpieDashboardSnapshot,
  MagpieMcpCallResult,
  MagpiePluginConfigPatch,
  MagpieQuotaCard,
  MagpieStatuslinePayload,
  PublicMagpiePluginConfig,
} from '@osmat/protocol';
import {
  DEFAULT_MAGPIE_PUBLIC_CONFIG,
  callMagpieMcpRemote,
  fetchMagpieDashboard,
  fetchMagpiePluginConfig,
  fetchMagpieSessionRouteRemote,
  fetchMagpieStatusline,
  listMagpieMcpToolsRemote,
  probeMagpiePlugin,
  refreshMagpieQuotasRemote,
  updateMagpiePluginConfig,
  type MagpieProbeDraft,
  type MagpieProbeOutcome,
  type MagpieRequestOptions,
} from '../lib/magpiePluginClient';
import {
  fetchMagpiePluginLifecycle,
  installMagpiePlugin,
  migrateMagpieLegacyPlugin,
  uninstallMagpiePlugin,
  type MagpiePluginLifecycleStatus,
} from '../lib/magpieLifecycleClient';
import { setClientMagpieProbeState } from './productModelProbe';

export type MagpieUsageWindow = '24h' | '7d' | '30d';

export interface MagpieLifecycleActionOutcome {
  ok: boolean;
  lifecycle: MagpiePluginLifecycleStatus | null;
  config: PublicMagpiePluginConfig | null;
  error?: string;
  message?: string;
}

const MAGPIE_UNAVAILABLE_ERROR = 'Magpie plugin is disabled or unavailable';

export function isMagpieModeBlocked(connectionMode: string): boolean {
  return connectionMode === 'browser-local' || connectionMode === 'platform-gateway';
}

export function shouldClearMagpieTelemetryOnConfigChange(
  prev: PublicMagpiePluginConfig,
  next: PublicMagpiePluginConfig,
  patch: MagpiePluginConfigPatch,
): boolean {
  if (!next.enabled) return true;
  if (
    prev.enabled !== next.enabled ||
    prev.effectiveBaseUrl !== next.effectiveBaseUrl ||
    prev.baseUrl !== next.baseUrl ||
    prev.reusePrimaryEndpoint !== next.reusePrimaryEndpoint ||
    prev.hasApiKey !== next.hasApiKey ||
    prev.apiKeyMasked !== next.apiKeyMasked ||
    prev.cfClientId !== next.cfClientId ||
    prev.hasCfSecret !== next.hasCfSecret
  ) {
    return true;
  }
  return Boolean(
    patch.apiKey !== undefined ||
    patch.clearApiKey ||
    patch.cfClientId !== undefined ||
    patch.cfClientSecret !== undefined ||
    patch.clearCfSecret,
  );
}

export interface MagpiePluginStore {
  config: PublicMagpiePluginConfig;
  configLoaded?: boolean;
  lifecycle?: MagpiePluginLifecycleStatus | null;
  lifecycleBusy?: boolean;
  statusline: MagpieStatuslinePayload | null;
  dashboard: MagpieDashboardSnapshot | null;
  statuslineError?: string | null;
  dashboardError?: string | null;
  telemetryVersion?: number;
  window: MagpieUsageWindow;
  setWindow: (win: MagpieUsageWindow) => void;
  sheetOpen: boolean;
  setSheetOpen: (open: boolean) => void;
  loadingDashboard: boolean;
  refreshingQuotas: boolean;
  savingConfig: boolean;
  reloadConfig: () => Promise<void>;
  reloadLifecycle?: () => Promise<MagpiePluginLifecycleStatus | null>;
  installPlugin?: (options?: { enabled?: boolean }) => Promise<MagpieLifecycleActionOutcome>;
  migrateLegacyPlugin?: (options?: { enabled?: boolean }) => Promise<MagpieLifecycleActionOutcome>;
  uninstallPlugin?: () => Promise<MagpieLifecycleActionOutcome>;
  saveConfig: (patch: MagpiePluginConfigPatch) => Promise<boolean>;
  probeConnection: (draft?: MagpieProbeDraft, options?: MagpieRequestOptions) => Promise<MagpieProbeOutcome>;
  refreshDashboard: (windowOverride?: MagpieUsageWindow, options?: { forceRefresh?: boolean }) => Promise<void>;
  refreshQuotas: () => Promise<void>;
  toggleMcpServer: (serverName: string) => Promise<void>;
  listMcpTools: (
    server: string,
    options?: MagpieRequestOptions,
  ) => Promise<{ ok: boolean; server: string; tools: Array<{ name: string; description?: string }>; error?: string }>;
  invokeMcpTool: (server: string, tool: string, args?: Record<string, unknown>) => Promise<MagpieMcpCallResult>;
  fetchSessionRoute: (sessionId: string) => Promise<import('@osmat/protocol').MagpieSessionRouteResponse | null>;
}

export function useMagpiePluginStore(params: {
  connectionMode: string;
  primaryBaseUrl: string;
  onToast: (message: string) => void;
  onToolsChanged?: () => void;
}): MagpiePluginStore {
  const { connectionMode, primaryBaseUrl, onToast, onToolsChanged } = params;
  const { m } = useI18n();
  const saveFailedFallbackRef = useRef(m.mpSaveFailedFallback);
  saveFailedFallbackRef.current = m.mpSaveFailedFallback;
  const [config, setConfig] = useState<PublicMagpiePluginConfig>(DEFAULT_MAGPIE_PUBLIC_CONFIG);
  const [configLoaded, setConfigLoaded] = useState<boolean>(() => connectionMode === 'platform-gateway');
  const [lifecycle, setLifecycle] = useState<MagpiePluginLifecycleStatus | null>(null);
  const [lifecycleBusy, setLifecycleBusy] = useState<boolean>(false);
  const [statusline, setStatusline] = useState<MagpieStatuslinePayload | null>(null);
  const [dashboard, setDashboard] = useState<MagpieDashboardSnapshot | null>(null);
  const [statuslineError, setStatuslineError] = useState<string | null>(null);
  const [dashboardError, setDashboardError] = useState<string | null>(null);
  const [telemetryVersion, setTelemetryVersion] = useState<number>(0);
  const [windowVal, setWindowVal] = useState<MagpieUsageWindow>('24h');
  const [sheetOpen, setSheetOpen] = useState<boolean>(false);
  const [loadingDashboard, setLoadingDashboard] = useState<boolean>(false);
  const [refreshingQuotas, setRefreshingQuotas] = useState<boolean>(false);
  const [savingConfig, setSavingConfig] = useState<boolean>(false);

  const onToastRef = useRef(onToast);
  onToastRef.current = onToast;
  const onToolsChangedRef = useRef(onToolsChanged);
  onToolsChangedRef.current = onToolsChanged;
  const windowRef = useRef<MagpieUsageWindow>(windowVal);
  windowRef.current = windowVal;
  const configRef = useRef<PublicMagpiePluginConfig>(config);
  configRef.current = config;
  const lifecycleRef = useRef<MagpiePluginLifecycleStatus | null>(lifecycle);
  lifecycleRef.current = lifecycle;
  const enabledRef = useRef<boolean>(config.enabled);
  enabledRef.current = config.enabled;
  const effectiveBaseUrlRef = useRef<string>(config.effectiveBaseUrl);
  effectiveBaseUrlRef.current = config.effectiveBaseUrl;
  const connectionModeRef = useRef<string>(connectionMode);
  connectionModeRef.current = connectionMode;

  const configGenRef = useRef<number>(0);
  const configAbortRef = useRef<AbortController | null>(null);
  const saveSeqRef = useRef<number>(0);
  const lifecycleSeqRef = useRef<number>(0);
  const statuslineGenRef = useRef<number>(0);
  const statuslineAbortRef = useRef<AbortController | null>(null);
  const dashboardGenRef = useRef<number>(0);
  const dashboardAbortRef = useRef<AbortController | null>(null);
  const quotasGenRef = useRef<number>(0);
  const quotasAbortRef = useRef<AbortController | null>(null);
  const quotasSeqRef = useRef<number>(0);
  const latestQuotasRef = useRef<{ seq: number; updatedAt: string; cards: MagpieQuotaCard[] } | null>(null);

  const abortAndInvalidateTelemetry = useCallback(() => {
    statuslineGenRef.current += 1;
    statuslineAbortRef.current?.abort();
    statuslineAbortRef.current = null;
    dashboardGenRef.current += 1;
    dashboardAbortRef.current?.abort();
    dashboardAbortRef.current = null;
    quotasGenRef.current += 1;
    quotasAbortRef.current?.abort();
    quotasAbortRef.current = null;
    quotasSeqRef.current += 1;
    latestQuotasRef.current = null;
    setLoadingDashboard(false);
    setRefreshingQuotas(false);
    setStatuslineError(null);
    setDashboardError(null);
  }, []);

  const abortPendingConfigLoad = useCallback(() => {
    configGenRef.current += 1;
    configAbortRef.current?.abort();
    configAbortRef.current = null;
  }, []);

  const invalidateConfigRequests = useCallback(() => {
    abortPendingConfigLoad();
    saveSeqRef.current += 1;
    setSavingConfig(false);
  }, [abortPendingConfigLoad]);

  const reloadConfig = useCallback(async () => {
    abortPendingConfigLoad();
    if (isMagpieModeBlocked(connectionMode)) {
      configRef.current = DEFAULT_MAGPIE_PUBLIC_CONFIG;
      enabledRef.current = DEFAULT_MAGPIE_PUBLIC_CONFIG.enabled;
      effectiveBaseUrlRef.current = DEFAULT_MAGPIE_PUBLIC_CONFIG.effectiveBaseUrl;
      lifecycleRef.current = null;
      setConfig(DEFAULT_MAGPIE_PUBLIC_CONFIG);
      setLifecycle(null);
      if (connectionMode === 'platform-gateway') setConfigLoaded(true);
      return;
    }
    const gen = configGenRef.current;
    const controller = new AbortController();
    configAbortRef.current = controller;
    const lifecycleRes = await fetchMagpiePluginLifecycle({ signal: controller.signal });
    if (gen !== configGenRef.current || controller.signal.aborted) return;
    if (lifecycleRes.ok && lifecycleRes.lifecycle) {
      lifecycleRef.current = lifecycleRes.lifecycle;
      setLifecycle(lifecycleRes.lifecycle);
      if (!lifecycleRes.lifecycle.installed) {
        invalidateConfigRequests();
        configRef.current = DEFAULT_MAGPIE_PUBLIC_CONFIG;
        enabledRef.current = DEFAULT_MAGPIE_PUBLIC_CONFIG.enabled;
        effectiveBaseUrlRef.current = DEFAULT_MAGPIE_PUBLIC_CONFIG.effectiveBaseUrl;
        setConfig(DEFAULT_MAGPIE_PUBLIC_CONFIG);
        setConfigLoaded(false);
        setClientMagpieProbeState(null);
        return;
      }
    } else if (lifecycleRes.supported || (lifecycleRes.status === 0 && lifecycleRef.current)) {
      return;
    } else {
      lifecycleRef.current = null;
      setLifecycle(null);
    }
    const cfg = await fetchMagpiePluginConfig({ signal: controller.signal });
    if (gen !== configGenRef.current || controller.signal.aborted || !cfg) return;
    configRef.current = cfg;
    enabledRef.current = cfg.enabled;
    effectiveBaseUrlRef.current = cfg.effectiveBaseUrl;
    setConfig(cfg);
    setConfigLoaded(true);
  }, [connectionMode, abortPendingConfigLoad, invalidateConfigRequests]);

  const reloadLifecycle = useCallback(async (): Promise<MagpiePluginLifecycleStatus | null> => {
    if (isMagpieModeBlocked(connectionModeRef.current)) {
      lifecycleRef.current = null;
      setLifecycle(null);
      return null;
    }
    const gen = configGenRef.current;
    const res = await fetchMagpiePluginLifecycle();
    if (gen !== configGenRef.current || !res.ok || !res.lifecycle) return null;
    lifecycleRef.current = res.lifecycle;
    setLifecycle(res.lifecycle);
    if (!res.lifecycle.installed) {
      invalidateConfigRequests();
      abortAndInvalidateTelemetry();
      configRef.current = DEFAULT_MAGPIE_PUBLIC_CONFIG;
      enabledRef.current = false;
      effectiveBaseUrlRef.current = '';
      setConfig(DEFAULT_MAGPIE_PUBLIC_CONFIG);
      setConfigLoaded(false);
      setDashboard(null);
      setStatusline(null);
      setSheetOpen(false);
      setClientMagpieProbeState(null);
    }
    return res.lifecycle;
  }, [abortAndInvalidateTelemetry, invalidateConfigRequests]);

  useEffect(() => {
    lifecycleSeqRef.current += 1;
    saveSeqRef.current += 1;
    setLifecycleBusy(false);
    setSavingConfig(false);
    void reloadConfig();
  }, [connectionMode, primaryBaseUrl, reloadConfig]);

  // Abort and invalidate in-flight telemetry when disabled, endpoint changes, or connectionMode changes
  useEffect(() => {
    abortAndInvalidateTelemetry();
    setDashboard(null);
    setStatusline(null);
    if (!config.enabled || isMagpieModeBlocked(connectionMode)) setSheetOpen(false);
    if (isMagpieModeBlocked(connectionMode)) {
      setClientMagpieProbeState(null);
    } else if (configLoaded) {
      setClientMagpieProbeState({
        enabled: config.enabled === true,
        origin: config.effectiveBaseUrl || config.baseUrl || null,
      });
    }
  }, [config.enabled, config.effectiveBaseUrl, config.baseUrl, configLoaded, connectionMode, abortAndInvalidateTelemetry]);

  // Abort everything on unmount
  useEffect(() => () => {
    lifecycleSeqRef.current += 1;
    saveSeqRef.current += 1;
    configGenRef.current += 1;
    configAbortRef.current?.abort();
    statuslineGenRef.current += 1;
    statuslineAbortRef.current?.abort();
    dashboardGenRef.current += 1;
    dashboardAbortRef.current?.abort();
    quotasGenRef.current += 1;
    quotasAbortRef.current?.abort();
  }, []);

  // Lightweight statusline poll ONLY when plugin is explicitly enabled
  useEffect(() => {
    if (!config.enabled || !config.effectiveBaseUrl || isMagpieModeBlocked(connectionMode)) {
      statuslineGenRef.current += 1;
      statuslineAbortRef.current?.abort();
      statuslineAbortRef.current = null;
      setStatusline(null);
      setStatuslineError(null);
      return;
    }
    const load = async () => {
      statuslineGenRef.current += 1;
      statuslineAbortRef.current?.abort();
      const gen = statuslineGenRef.current;
      const controller = new AbortController();
      statuslineAbortRef.current = controller;
      const s = await fetchMagpieStatusline({ signal: controller.signal });
      if (gen !== statuslineGenRef.current || controller.signal.aborted || !enabledRef.current) return;
      if (s) {
        setStatusline((prev) => (prev && JSON.stringify(prev) === JSON.stringify(s) ? prev : s));
        setStatuslineError(null);
      } else {
        setStatuslineError('状态摘要刷新失败，当前显示可能已过期');
      }
    };
    const onVisibilityChange = () => {
      if (typeof document !== 'undefined' && document.visibilityState === 'visible') {
        void load();
      }
    };
    if (typeof document === 'undefined' || document.visibilityState === 'visible') {
      void load();
    }
    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', onVisibilityChange);
    }
    const timer = window.setInterval(() => {
      if (typeof document === 'undefined' || document.visibilityState === 'visible') void load();
    }, 45_000);
    return () => {
      statuslineGenRef.current += 1;
      statuslineAbortRef.current?.abort();
      statuslineAbortRef.current = null;
      if (typeof document !== 'undefined') {
        document.removeEventListener('visibilitychange', onVisibilityChange);
      }
      window.clearInterval(timer);
    };
  }, [config.enabled, config.effectiveBaseUrl, connectionMode, telemetryVersion]);

  const isMagpieActionAllowed = useCallback(
    () => Boolean(enabledRef.current && effectiveBaseUrlRef.current.trim() && !isMagpieModeBlocked(connectionModeRef.current)),
    [],
  );

  const refreshDashboard = useCallback(async (winOverride?: MagpieUsageWindow, options?: { forceRefresh?: boolean }) => {
    if (!isMagpieActionAllowed()) {
      return;
    }
    const win = winOverride ?? windowRef.current;
    const dashQuotaSeq = quotasSeqRef.current;
    dashboardGenRef.current += 1;
    dashboardAbortRef.current?.abort();
    const gen = dashboardGenRef.current;
    const controller = new AbortController();
    dashboardAbortRef.current = controller;
    setLoadingDashboard(true);
    try {
      const snap = await fetchMagpieDashboard(win, {
        signal: controller.signal,
        ...(options?.forceRefresh === true ? { forceRefresh: true } : {}),
      });
      if (gen !== dashboardGenRef.current || controller.signal.aborted || !enabledRef.current) return;
      if (snap && snap.ok) {
        const newerQuotas =
          latestQuotasRef.current && latestQuotasRef.current.seq > dashQuotaSeq
            ? latestQuotasRef.current
            : null;
        const mergedSnap = newerQuotas
          ? {
              ...snap,
              degradedEndpoints: (snap.degradedEndpoints ?? []).filter((ep) => ep !== 'quotas'),
              quotas: { ok: true, updatedAt: newerQuotas.updatedAt, cards: newerQuotas.cards },
            }
          : snap;
        setDashboard(mergedSnap);
        setDashboardError(null);
        if (mergedSnap.statusline) {
          setStatusline(mergedSnap.statusline);
          if (mergedSnap.statusline.ok) setStatuslineError(null);
        }
      } else {
        setDashboardError(snap?.error?.trim() || '网关遥测刷新失败，当前显示可能已过期');
      }
    } finally {
      if (gen === dashboardGenRef.current) {
        if (dashboardAbortRef.current === controller) {
          dashboardAbortRef.current = null;
        }
        setLoadingDashboard(false);
      }
    }
  }, [isMagpieActionAllowed]);

  useEffect(() => {
    if (sheetOpen && config.enabled && config.effectiveBaseUrl && !isMagpieModeBlocked(connectionMode)) {
      void refreshDashboard(windowVal);
    }
  }, [sheetOpen, config.enabled, config.effectiveBaseUrl, connectionMode, windowVal, telemetryVersion, refreshDashboard]);

  const saveConfig = useCallback(async (patch: MagpiePluginConfigPatch) => {
    const seq = ++saveSeqRef.current;
    setSavingConfig(true);
    abortPendingConfigLoad();
    try {
      const prevConfig = configRef.current;
      const outcome = await updateMagpiePluginConfig(patch);
      if (seq !== saveSeqRef.current) {
        return false;
      }
      if (!outcome.ok || !outcome.config) {
        const detail = outcome.message?.trim() || outcome.error?.trim();
        onToastRef.current(detail || saveFailedFallbackRef.current);
        return false;
      }
      const updated = outcome.config;
      abortPendingConfigLoad();
      configRef.current = updated;
      enabledRef.current = updated.enabled;
      effectiveBaseUrlRef.current = updated.effectiveBaseUrl;
      setConfig(updated);
      setConfigLoaded(true);
      if (lifecycleRef.current) {
        const syncedLifecycle: MagpiePluginLifecycleStatus = {
          ...lifecycleRef.current,
          installed: true,
          enabled: updated.enabled,
          state: updated.enabled ? 'installed_enabled' : 'installed_disabled',
        };
        lifecycleRef.current = syncedLifecycle;
        setLifecycle(syncedLifecycle);
      }
      if (shouldClearMagpieTelemetryOnConfigChange(prevConfig, updated, patch)) {
        abortAndInvalidateTelemetry();
        setDashboard(null);
        setStatusline(null);
        setTelemetryVersion((v) => v + 1);
      }
      if (!updated.enabled) {
        setSheetOpen(false);
      }
      if (
        patch.enabled !== undefined ||
        patch.enabledMcpServers !== undefined ||
        patch.baseUrl !== undefined ||
        patch.reusePrimaryEndpoint !== undefined
      ) {
        onToolsChangedRef.current?.();
      }
      return true;
    } finally {
      if (seq === saveSeqRef.current) {
        setSavingConfig(false);
      }
    }
  }, [abortPendingConfigLoad, abortAndInvalidateTelemetry]);

  const runInstallOrMigrate = useCallback(
    async (
      kind: 'install' | 'migrate',
      options?: { enabled?: boolean },
    ): Promise<MagpieLifecycleActionOutcome> => {
      if (isMagpieModeBlocked(connectionModeRef.current)) {
        return {
          ok: false,
          lifecycle: null,
          config: null,
          error: 'MODE_BLOCKED',
          message: 'Plugin unavailable in current connection mode',
        };
      }
      const seq = ++lifecycleSeqRef.current;
      setLifecycleBusy(true);
      abortPendingConfigLoad();
      try {
        const res =
          kind === 'migrate'
            ? await migrateMagpieLegacyPlugin(options)
            : await installMagpiePlugin(options);
        if (seq !== lifecycleSeqRef.current) {
          return { ok: false, lifecycle: null, config: null, error: 'SUPERSEDED', message: 'Request superseded' };
        }
        if (!res.ok || !res.lifecycle) {
          const fallback = kind === 'migrate' ? '迁移 Magpie 旧版配置失败' : '安装 Magpie 插件失败';
          const detail = res.message?.trim() || res.error?.trim() || fallback;
          onToastRef.current(detail);
          return {
            ok: false,
            lifecycle: null,
            config: null,
            error: res.error,
            message: detail,
          };
        }
        const nextConfig = res.config ?? DEFAULT_MAGPIE_PUBLIC_CONFIG;
        invalidateConfigRequests();
        abortAndInvalidateTelemetry();
        lifecycleRef.current = res.lifecycle;
        configRef.current = nextConfig;
        enabledRef.current = nextConfig.enabled;
        effectiveBaseUrlRef.current = nextConfig.effectiveBaseUrl;
        setLifecycle(res.lifecycle);
        setConfig(nextConfig);
        setConfigLoaded(true);
        setDashboard(null);
        setStatusline(null);
        setTelemetryVersion((v) => v + 1);
        if (!nextConfig.enabled) setSheetOpen(false);
        setClientMagpieProbeState({
          enabled: nextConfig.enabled === true,
          origin: nextConfig.effectiveBaseUrl || nextConfig.baseUrl || null,
        });
        onToolsChangedRef.current?.();
        return { ok: true, lifecycle: res.lifecycle, config: nextConfig };
      } finally {
        if (seq === lifecycleSeqRef.current) setLifecycleBusy(false);
      }
    },
    [abortPendingConfigLoad, abortAndInvalidateTelemetry, invalidateConfigRequests],
  );

  const installPlugin = useCallback(
    (options?: { enabled?: boolean }) => runInstallOrMigrate('install', options),
    [runInstallOrMigrate],
  );

  const migrateLegacyPlugin = useCallback(
    (options?: { enabled?: boolean }) => runInstallOrMigrate('migrate', options),
    [runInstallOrMigrate],
  );

  const uninstallPlugin = useCallback(async (): Promise<MagpieLifecycleActionOutcome> => {
    if (isMagpieModeBlocked(connectionModeRef.current)) {
      return {
        ok: false,
        lifecycle: null,
        config: null,
        error: 'MODE_BLOCKED',
        message: 'Plugin unavailable in current connection mode',
      };
    }
    const seq = ++lifecycleSeqRef.current;
    setLifecycleBusy(true);
    abortPendingConfigLoad();
    try {
      const res = await uninstallMagpiePlugin();
      if (seq !== lifecycleSeqRef.current) {
        return { ok: false, lifecycle: null, config: null, error: 'SUPERSEDED', message: 'Request superseded' };
      }
      if (!res.ok || !res.lifecycle) {
        const detail = res.message?.trim() || res.error?.trim() || '卸载 Magpie 插件失败';
        onToastRef.current(detail);
        return {
          ok: false,
          lifecycle: null,
          config: null,
          error: res.error,
          message: detail,
        };
      }
      invalidateConfigRequests();
      abortAndInvalidateTelemetry();
      configRef.current = DEFAULT_MAGPIE_PUBLIC_CONFIG;
      enabledRef.current = false;
      effectiveBaseUrlRef.current = '';
      lifecycleRef.current = res.lifecycle;
      setConfig(DEFAULT_MAGPIE_PUBLIC_CONFIG);
      setConfigLoaded(false);
      setLifecycle(res.lifecycle);
      setDashboard(null);
      setStatusline(null);
      setSheetOpen(false);
      setTelemetryVersion((v) => v + 1);
      setClientMagpieProbeState(null);
      onToolsChangedRef.current?.();
      return { ok: true, lifecycle: res.lifecycle, config: null };
    } finally {
      if (seq === lifecycleSeqRef.current) setLifecycleBusy(false);
    }
  }, [abortPendingConfigLoad, abortAndInvalidateTelemetry, invalidateConfigRequests]);

  const probeConnection = useCallback(
    (draft?: MagpieProbeDraft, options?: MagpieRequestOptions) => probeMagpiePlugin(draft, options),
    [],
  );

  const refreshQuotas = useCallback(async () => {
    if (!isMagpieActionAllowed()) {
      return;
    }
    quotasGenRef.current += 1;
    quotasAbortRef.current?.abort();
    const gen = quotasGenRef.current;
    const controller = new AbortController();
    quotasAbortRef.current = controller;
    setRefreshingQuotas(true);
    try {
      const cards = await refreshMagpieQuotasRemote({ signal: controller.signal });
      if (gen !== quotasGenRef.current || controller.signal.aborted || !enabledRef.current) return;
      if (cards) {
        const nowIso = new Date().toISOString();
        quotasSeqRef.current += 1;
        latestQuotasRef.current = { seq: quotasSeqRef.current, updatedAt: nowIso, cards };
        const dashboardInFlight = Boolean(
          dashboardAbortRef.current && !dashboardAbortRef.current.signal.aborted,
        );
        setDashboard((prev) => {
          if (prev) {
            return {
              ...prev,
              degradedEndpoints: (prev.degradedEndpoints ?? []).filter((ep) => ep !== 'quotas'),
              quotas: { ok: true, updatedAt: nowIso, cards },
            };
          }
          if (dashboardInFlight) {
            return prev;
          }
          return {
            ok: true,
            configured: true,
            enabled: enabledRef.current,
            probedAt: '',
            effectiveBaseUrl: effectiveBaseUrlRef.current,
            heldKeyMode: false,
            degradedEndpoints: [],
            hello: null,
            statusline: null,
            limit: null,
            quotas: { ok: true, updatedAt: nowIso, cards },
            accounts: [],
            usage: null,
            recentRequests: [],
            concurrency: null,
            trace: [],
            mcpServers: [],
          };
        });
        onToastRef.current('已刷新 Magpie 配额快照');
      } else {
        onToastRef.current('刷新配额失败（若当前为受限 Caller Key，仅支持查看个人额度）');
      }
    } finally {
      if (gen === quotasGenRef.current) {
        if (quotasAbortRef.current === controller) {
          quotasAbortRef.current = null;
        }
        setRefreshingQuotas(false);
      }
    }
  }, [isMagpieActionAllowed]);

  const toggleMcpServer = useCallback(async (serverName: string) => {
    const current = configRef.current.enabledMcpServers;
    const next = current.includes(serverName)
      ? current.filter((s) => s !== serverName)
      : [...current, serverName];
    const ok = await saveConfig({ enabledMcpServers: next });
    if (ok) {
      onToastRef.current(next.includes(serverName) ? `已启用云端 MCP：${serverName}` : `已关闭云端 MCP：${serverName}`);
    }
  }, [saveConfig]);

  const listMcpTools = useCallback(
    async (server: string, options?: MagpieRequestOptions) => {
      if (!isMagpieActionAllowed()) {
        return { ok: false, server, tools: [], error: MAGPIE_UNAVAILABLE_ERROR };
      }
      return listMagpieMcpToolsRemote(server, options);
    },
    [isMagpieActionAllowed],
  );

  const invokeMcpTool = useCallback(
    async (server: string, tool: string, args: Record<string, unknown> = {}) => {
      if (!isMagpieActionAllowed()) {
        return { ok: false, server, tool, contentText: '', error: MAGPIE_UNAVAILABLE_ERROR };
      }
      return callMagpieMcpRemote(server, tool, args);
    },
    [isMagpieActionAllowed],
  );

  const fetchSessionRoute = useCallback(
    async (sessionId: string) => {
      if (!isMagpieActionAllowed()) {
        return null;
      }
      return fetchMagpieSessionRouteRemote(sessionId);
    },
    [isMagpieActionAllowed],
  );

  return useMemo<MagpiePluginStore>(() => ({
    config,
    configLoaded,
    lifecycle,
    lifecycleBusy,
    statusline,
    dashboard,
    statuslineError,
    dashboardError,
    telemetryVersion,
    window: windowVal,
    setWindow: setWindowVal,
    sheetOpen,
    setSheetOpen,
    loadingDashboard,
    refreshingQuotas,
    savingConfig,
    reloadConfig,
    reloadLifecycle,
    installPlugin,
    migrateLegacyPlugin,
    uninstallPlugin,
    saveConfig,
    probeConnection,
    refreshDashboard,
    refreshQuotas,
    toggleMcpServer,
    listMcpTools,
    invokeMcpTool,
    fetchSessionRoute,
  }), [
    config, configLoaded, lifecycle, lifecycleBusy, statusline, dashboard, statuslineError, dashboardError, telemetryVersion, windowVal, sheetOpen, loadingDashboard,
    refreshingQuotas, savingConfig, reloadConfig, reloadLifecycle, installPlugin, migrateLegacyPlugin, uninstallPlugin, saveConfig, probeConnection,
    refreshDashboard, refreshQuotas, toggleMcpServer, listMcpTools, invokeMcpTool, fetchSessionRoute,
  ]);
}
