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
  type MagpieProbeOutcome,
} from '../lib/magpiePluginClient';

export type MagpieUsageWindow = '24h' | '7d' | '30d';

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
  statusline: MagpieStatuslinePayload | null;
  dashboard: MagpieDashboardSnapshot | null;
  window: MagpieUsageWindow;
  setWindow: (win: MagpieUsageWindow) => void;
  sheetOpen: boolean;
  setSheetOpen: (open: boolean) => void;
  loadingDashboard: boolean;
  refreshingQuotas: boolean;
  savingConfig: boolean;
  reloadConfig: () => Promise<void>;
  saveConfig: (patch: MagpiePluginConfigPatch) => Promise<boolean>;
  probeConnection: (draft?: {
    baseUrl?: string;
    apiKey?: string;
    cfClientId?: string;
    cfClientSecret?: string;
  }) => Promise<MagpieProbeOutcome>;
  refreshDashboard: (windowOverride?: MagpieUsageWindow) => Promise<void>;
  refreshQuotas: () => Promise<void>;
  toggleMcpServer: (serverName: string) => Promise<void>;
  listMcpTools: (server: string) => Promise<{ ok: boolean; server: string; tools: Array<{ name: string; description?: string }>; error?: string }>;
  invokeMcpTool: (server: string, tool: string, args?: Record<string, unknown>) => Promise<MagpieMcpCallResult>;
  fetchSessionRoute: (sessionId: string) => Promise<import('@osmat/protocol').MagpieSessionRouteResponse | null>;
}

export function useMagpiePluginStore(params: {
  connectionMode: string;
  primaryBaseUrl: string;
  onToast: (message: string) => void;
}): MagpiePluginStore {
  const { connectionMode, primaryBaseUrl, onToast } = params;
  const [config, setConfig] = useState<PublicMagpiePluginConfig>(DEFAULT_MAGPIE_PUBLIC_CONFIG);
  const [statusline, setStatusline] = useState<MagpieStatuslinePayload | null>(null);
  const [dashboard, setDashboard] = useState<MagpieDashboardSnapshot | null>(null);
  const [windowVal, setWindowVal] = useState<MagpieUsageWindow>('24h');
  const [sheetOpen, setSheetOpen] = useState<boolean>(false);
  const [loadingDashboard, setLoadingDashboard] = useState<boolean>(false);
  const [refreshingQuotas, setRefreshingQuotas] = useState<boolean>(false);
  const [savingConfig, setSavingConfig] = useState<boolean>(false);

  const onToastRef = useRef(onToast);
  onToastRef.current = onToast;
  const windowRef = useRef<MagpieUsageWindow>(windowVal);
  windowRef.current = windowVal;
  const configRef = useRef<PublicMagpiePluginConfig>(config);
  configRef.current = config;
  const dashboardReqSeqRef = useRef<number>(0);
  const dashboardAbortRef = useRef<AbortController | null>(null);

  useEffect(() => () => {
    dashboardAbortRef.current?.abort();
    dashboardAbortRef.current = null;
  }, []);

  const reloadConfig = useCallback(async () => {
    if (connectionMode === 'browser-local' || connectionMode === 'platform-gateway') return;
    const cfg = await fetchMagpiePluginConfig();
    if (cfg) setConfig(cfg);
  }, [connectionMode]);

  useEffect(() => {
    void reloadConfig();
  }, [connectionMode, primaryBaseUrl, reloadConfig]);

  // Lightweight statusline poll ONLY when plugin is explicitly enabled
  useEffect(() => {
    if (!config.enabled || !config.effectiveBaseUrl || connectionMode === 'browser-local' || connectionMode === 'platform-gateway') {
      setStatusline(null);
      return;
    }
    let cancelled = false;
    const load = async () => {
      const s = await fetchMagpieStatusline();
      if (!cancelled && s) {
        setStatusline((prev) => (prev && JSON.stringify(prev) === JSON.stringify(s) ? prev : s));
      }
    };
    void load();
    const timer = window.setInterval(() => {
      if (document.visibilityState === 'visible') void load();
    }, 45_000);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, [config.enabled, config.effectiveBaseUrl, connectionMode]);

  const refreshDashboard = useCallback(async (winOverride?: MagpieUsageWindow) => {
    const win = winOverride ?? windowRef.current;
    dashboardAbortRef.current?.abort();
    const controller = new AbortController();
    dashboardAbortRef.current = controller;
    const seq = ++dashboardReqSeqRef.current;
    setLoadingDashboard(true);
    try {
      const snap = await fetchMagpieDashboard(win, controller.signal);
      if (seq !== dashboardReqSeqRef.current || controller.signal.aborted) return;
      if (snap) {
        setDashboard(snap);
        if (snap.statusline) setStatusline(snap.statusline);
      }
    } finally {
      if (seq === dashboardReqSeqRef.current) {
        if (dashboardAbortRef.current === controller) dashboardAbortRef.current = null;
        setLoadingDashboard(false);
      }
    }
  }, []);

  useEffect(() => {
    if (sheetOpen && config.enabled) {
      void refreshDashboard(windowVal);
    }
  }, [sheetOpen, config.enabled, config.effectiveBaseUrl, windowVal, refreshDashboard]);

  const saveConfig = useCallback(async (patch: MagpiePluginConfigPatch) => {
    setSavingConfig(true);
    try {
      const prevConfig = configRef.current;
      const updated = await updateMagpiePluginConfig(patch);
      if (!updated) {
        onToastRef.current('保存 Magpie 插件配置失败');
        return false;
      }
      setConfig(updated);
      if (shouldClearMagpieTelemetryOnConfigChange(prevConfig, updated, patch)) {
        dashboardAbortRef.current?.abort();
        dashboardAbortRef.current = null;
        dashboardReqSeqRef.current += 1;
        setLoadingDashboard(false);
        setDashboard(null);
        setStatusline(null);
      }
      if (!updated.enabled) {
        setSheetOpen(false);
      }
      return true;
    } finally {
      setSavingConfig(false);
    }
  }, []);

  const probeConnection = useCallback((draft?: {
    baseUrl?: string;
    apiKey?: string;
    cfClientId?: string;
    cfClientSecret?: string;
  }) => probeMagpiePlugin(draft), []);

  const refreshQuotas = useCallback(async () => {
    setRefreshingQuotas(true);
    try {
      const cards = await refreshMagpieQuotasRemote();
      if (cards) {
        setDashboard((prev) => (prev ? { ...prev, quotas: { ok: true, cards } } : prev));
        onToastRef.current('已刷新 Magpie 配额快照');
      } else {
        onToastRef.current('刷新配额失败（若当前为受限 Caller Key，仅支持查看个人额度）');
      }
    } finally {
      setRefreshingQuotas(false);
    }
  }, []);

  const toggleMcpServer = useCallback(async (serverName: string) => {
    const current = config.enabledMcpServers;
    const next = current.includes(serverName)
      ? current.filter((s) => s !== serverName)
      : [...current, serverName];
    const ok = await saveConfig({ enabledMcpServers: next });
    if (ok) {
      onToastRef.current(next.includes(serverName) ? `已启用云端 MCP：${serverName}` : `已关闭云端 MCP：${serverName}`);
    }
  }, [config.enabledMcpServers, saveConfig]);

  const listMcpTools = useCallback((server: string) => listMagpieMcpToolsRemote(server), []);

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
    statusline,
    dashboard,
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
    config, statusline, dashboard, windowVal, sheetOpen, loadingDashboard,
    refreshingQuotas, savingConfig, reloadConfig, saveConfig, probeConnection,
    refreshDashboard, refreshQuotas, toggleMcpServer, listMcpTools, invokeMcpTool, fetchSessionRoute,
  ]);
}
