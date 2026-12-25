/**
 * Osmat v2.4.8 — Pluggable Magpie Cloud Plugin React Store (`useMagpiePluginStore.ts`).
 * - Completely dormant (ZERO polling, ZERO UI residue) when `config.enabled === false`.
 * - Fetches lightweight statusline when enabled and full dashboard snapshot when telemetry sheet opens.
 * Author: Tanner
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type {
  MagpieDashboardSnapshot,
  MagpieMcpCallResult,
  MagpiePluginConfigPatch,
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

export type MagpieUsageWindow = '24h' | '7d' | '30d';

function isMagpieModeBlocked(connectionMode: string): boolean {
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
  const [config, setConfig] = useState<PublicMagpiePluginConfig>(DEFAULT_MAGPIE_PUBLIC_CONFIG);
  const [configLoaded, setConfigLoaded] = useState<boolean>(() => connectionMode === 'platform-gateway');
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
  const enabledRef = useRef<boolean>(config.enabled);
  enabledRef.current = config.enabled;
  const effectiveBaseUrlRef = useRef<string>(config.effectiveBaseUrl);
  effectiveBaseUrlRef.current = config.effectiveBaseUrl;
  const connectionModeRef = useRef<string>(connectionMode);
  connectionModeRef.current = connectionMode;

  const configGenRef = useRef<number>(0);
  const configAbortRef = useRef<AbortController | null>(null);
  const saveSeqRef = useRef<number>(0);
  const statuslineGenRef = useRef<number>(0);
  const statuslineAbortRef = useRef<AbortController | null>(null);
  const dashboardGenRef = useRef<number>(0);
  const dashboardAbortRef = useRef<AbortController | null>(null);
  const quotasGenRef = useRef<number>(0);
  const quotasAbortRef = useRef<AbortController | null>(null);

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

  const reloadConfig = useCallback(async () => {
    abortPendingConfigLoad();
    if (isMagpieModeBlocked(connectionMode)) {
      configRef.current = DEFAULT_MAGPIE_PUBLIC_CONFIG;
      enabledRef.current = DEFAULT_MAGPIE_PUBLIC_CONFIG.enabled;
      effectiveBaseUrlRef.current = DEFAULT_MAGPIE_PUBLIC_CONFIG.effectiveBaseUrl;
      setConfig(DEFAULT_MAGPIE_PUBLIC_CONFIG);
      if (connectionMode === 'platform-gateway') setConfigLoaded(true);
      return;
    }
    const gen = configGenRef.current;
    const controller = new AbortController();
    configAbortRef.current = controller;
    const cfg = await fetchMagpiePluginConfig({ signal: controller.signal });
    if (gen !== configGenRef.current || controller.signal.aborted) return;
    if (cfg) {
      setConfig(cfg);
      setConfigLoaded(true);
    }
  }, [connectionMode, abortPendingConfigLoad]);

  useEffect(() => {
    void reloadConfig();
  }, [connectionMode, primaryBaseUrl, reloadConfig]);

  // Abort and invalidate in-flight telemetry when disabled, endpoint changes, or connectionMode changes
  useEffect(() => {
    abortAndInvalidateTelemetry();
    setDashboard(null);
    setStatusline(null);
    if (!config.enabled || isMagpieModeBlocked(connectionMode)) setSheetOpen(false);
  }, [config.enabled, config.effectiveBaseUrl, connectionMode, abortAndInvalidateTelemetry]);

  // Abort everything on unmount
  useEffect(() => () => {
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

  const refreshDashboard = useCallback(async (winOverride?: MagpieUsageWindow, options?: { forceRefresh?: boolean }) => {
    if (!enabledRef.current || !effectiveBaseUrlRef.current || isMagpieModeBlocked(connectionModeRef.current)) {
      return;
    }
    const win = winOverride ?? windowRef.current;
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
        setDashboard(snap);
        setDashboardError(null);
        if (snap.statusline) {
          setStatusline(snap.statusline);
          if (snap.statusline.ok) setStatuslineError(null);
        }
      } else {
        setDashboardError(snap?.error?.trim() || '网关遥测刷新失败，当前显示可能已过期');
      }
    } finally {
      if (gen === dashboardGenRef.current) {
        setLoadingDashboard(false);
      }
    }
  }, []);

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
      const updated = await updateMagpiePluginConfig(patch);
      if (seq !== saveSeqRef.current) {
        return false;
      }
      if (!updated) {
        onToastRef.current('保存 Magpie 插件配置失败');
        return false;
      }
      abortPendingConfigLoad();
      configRef.current = updated;
      setConfig(updated);
      setConfigLoaded(true);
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

  const probeConnection = useCallback(
    (draft?: MagpieProbeDraft, options?: MagpieRequestOptions) => probeMagpiePlugin(draft, options),
    [],
  );

  const refreshQuotas = useCallback(async () => {
    if (!enabledRef.current || !effectiveBaseUrlRef.current || isMagpieModeBlocked(connectionModeRef.current)) {
      return;
    }
    dashboardGenRef.current += 1;
    dashboardAbortRef.current?.abort();
    dashboardAbortRef.current = null;
    setLoadingDashboard(false);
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
        setDashboard((prev) =>
          prev
            ? {
                ...prev,
                probedAt: nowIso,
                degradedEndpoints: (prev.degradedEndpoints ?? []).filter((ep) => ep !== 'quotas'),
                quotas: { ok: true, updatedAt: nowIso, cards },
              }
            : {
                ok: true,
                configured: true,
                enabled: enabledRef.current,
                probedAt: nowIso,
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
              },
        );
        onToastRef.current('已刷新 Magpie 配额快照');
      } else {
        onToastRef.current('刷新配额失败（若当前为受限 Caller Key，仅支持查看个人额度）');
      }
    } finally {
      if (gen === quotasGenRef.current) {
        setRefreshingQuotas(false);
      }
    }
  }, []);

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
    (server: string, options?: MagpieRequestOptions) => listMagpieMcpToolsRemote(server, options),
    [],
  );

  const invokeMcpTool = useCallback(
    (server: string, tool: string, args: Record<string, unknown> = {}) => callMagpieMcpRemote(server, tool, args),
    [],
  );

  const fetchSessionRoute = useCallback(
    (sessionId: string) => fetchMagpieSessionRouteRemote(sessionId),
    [],
  );

  return useMemo<MagpiePluginStore>(() => ({
    config,
    configLoaded,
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
    saveConfig,
    probeConnection,
    refreshDashboard,
    refreshQuotas,
    toggleMcpServer,
    listMcpTools,
    invokeMcpTool,
    fetchSessionRoute,
  }), [
    config, configLoaded, statusline, dashboard, statuslineError, dashboardError, telemetryVersion, windowVal, sheetOpen, loadingDashboard,
    refreshingQuotas, savingConfig, reloadConfig, saveConfig, probeConnection,
    refreshDashboard, refreshQuotas, toggleMcpServer, listMcpTools, invokeMcpTool, fetchSessionRoute,
  ]);
}
