/**
 * Osmat — Pure Helpers & Formatting Utilities for Magpie Gateway Console (`magpieStageHelpers.ts`).
 * Author: Tanner
 */
import type {
  MagpieDashboardSnapshot,
  MagpieQuotaCard,
  MagpieQuotaWindow,
  MagpieStatuslinePayload,
} from '@osmat/protocol';
import { formatCompactTokens, formatUsd } from './agenthubRemoteClient';

export type MagpieStageTabId = 'quotas' | 'usage' | 'accounts' | 'models' | 'settings';
export type MagpieSectionAvailability = 'unconfigured' | 'loading' | 'degraded' | 'unsynced' | 'ready';
export type MagpieTelemetrySection = 'quotas' | 'requests' | 'traces' | 'mcp';
export type MagpieHealthStatus =
  | 'disabled'
  | 'unconfigured'
  | 'pending'
  | 'sync_failed'
  | 'stale'
  | 'degraded'
  | 'connected';

export interface MagpieHealthInput {
  config: { enabled: boolean; effectiveBaseUrl?: string | null };
  dashboard?: MagpieDashboardSnapshot | null;
  statusline?: MagpieStatuslinePayload | null;
  dashboardError?: string | null;
  statuslineError?: string | null;
  degradedEndpoints?: ReadonlyArray<string> | null;
}

export interface MagpieSectionAvailabilityInput {
  config: { enabled: boolean; effectiveBaseUrl?: string | null };
  dashboard: MagpieDashboardSnapshot | null;
  loadingDashboard: boolean;
  degradedSet?: ReadonlySet<string>;
}

export interface MagpieSectionAvailabilities {
  quotas: MagpieSectionAvailability;
  requests: MagpieSectionAvailability;
  traces: MagpieSectionAvailability;
  mcp: MagpieSectionAvailability;
}

export interface MagpieTelemetryViewStateInput {
  config: { enabled: boolean; effectiveBaseUrl?: string | null };
  dashboard: MagpieDashboardSnapshot | null;
  statusline?: MagpieStatuslinePayload | null;
  loadingDashboard: boolean;
  window: string;
  telemetryVersion?: number;
  dashboardError?: string | null;
  statuslineError?: string | null;
}

export interface MagpieTelemetryViewState {
  telemetryVersion: number;
  refreshError: string | null;
  canRefresh: boolean;
  hasHealthySnapshot: boolean;
  errorMessage: string | null;
  healthStatus: MagpieHealthStatus;
  isConnected: boolean;
  hasErrorState: boolean;
  cards: MagpieQuotaCard[];
  unreadCards: MagpieQuotaCard[];
  activeQuotaCards: MagpieQuotaCard[];
  issueCards: MagpieQuotaCard[];
  degradedSet: ReadonlySet<string>;
  sectionAvailability: MagpieSectionAvailabilities;
  usage: NonNullable<MagpieDashboardSnapshot['usage']> | null;
  requests: NonNullable<MagpieDashboardSnapshot['recentRequests']>;
  concurrency: NonNullable<MagpieDashboardSnapshot['concurrency']> | null;
  accounts: NonNullable<MagpieDashboardSnapshot['accounts']>;
  traces: NonNullable<MagpieDashboardSnapshot['trace']>;
  mcpServers: NonNullable<MagpieDashboardSnapshot['mcpServers']>;
  limit: NonNullable<MagpieDashboardSnapshot['limit']> | null;
  quotasHealthy: boolean;
  usageHealthy: boolean;
  concurrencyHealthy: boolean;
  accountsHealthy: boolean;
  usageWindowMismatch: boolean;
}

export function canRefreshMagpie(config: { enabled: boolean; effectiveBaseUrl?: string | null }): boolean {
  return config.enabled && Boolean(config.effectiveBaseUrl?.trim());
}

export function deriveMagpieHealthStatus(input: MagpieHealthInput): MagpieHealthStatus {
  if (!input.config.enabled) return 'disabled';
  if (!canRefreshMagpie(input.config)) return 'unconfigured';

  const degradedEndpoints = input.degradedEndpoints ?? input.dashboard?.degradedEndpoints ?? [];
  const hasDegraded = degradedEndpoints.length > 0;
  const { dashboard, statusline, dashboardError, statuslineError } = input;

  if (dashboard) {
    if (!dashboard.ok) return 'sync_failed';
    if (dashboardError || statuslineError || (statusline && !statusline.ok)) return 'stale';
    if (hasDegraded) return 'degraded';
    return 'connected';
  }

  if (dashboardError) return 'sync_failed';
  if (statusline && !statusline.ok) return 'sync_failed';
  if (statuslineError) return statusline?.ok ? 'stale' : 'sync_failed';
  if (hasDegraded) return 'degraded';
  if (statusline?.ok) return 'connected';
  return 'pending';
}

function hasDashboardTelemetry(dashboard: MagpieDashboardSnapshot): boolean {
  const hasProbedAt =
    typeof dashboard.probedAt === 'string'
      ? dashboard.probedAt.trim().length > 0
      : typeof dashboard.probedAt === 'number' && Number.isFinite(dashboard.probedAt);
  if (dashboard.ok === false || !hasProbedAt) return false;
  return Boolean(
    dashboard.statusline != null ||
    dashboard.usage != null ||
    dashboard.concurrency != null ||
    dashboard.limit != null ||
    dashboard.quotas != null ||
    (dashboard.degradedEndpoints?.length ?? 0) > 0 ||
    (dashboard.accounts?.length ?? 0) > 0 ||
    (dashboard.recentRequests?.length ?? 0) > 0 ||
    (dashboard.trace?.length ?? 0) > 0 ||
    (dashboard.mcpServers?.length ?? 0) > 0,
  );
}

export function getMagpieSectionAvailability(
  section: MagpieTelemetrySection,
  input: MagpieSectionAvailabilityInput,
): MagpieSectionAvailability {
  if (!input.config.enabled) return 'unconfigured';
  if (!canRefreshMagpie(input.config) && !input.dashboard?.effectiveBaseUrl?.trim()) return 'unconfigured';
  if (!input.dashboard) return input.loadingDashboard ? 'loading' : 'unsynced';
  const degraded = input.degradedSet ?? new Set(input.dashboard.degradedEndpoints ?? []);

  if (section === 'quotas') {
    if (degraded.has('quotas') || input.dashboard.quotas?.ok === false) return 'degraded';
    if (!input.dashboard.quotas) {
      if (input.dashboard.ok === false) return 'unsynced';
      return input.dashboard.heldKeyMode ? 'ready' : 'unsynced';
    }
    return 'ready';
  }

  if (section === 'requests') {
    if (degraded.has('usage_requests') || degraded.has('requests')) return 'degraded';
  } else if (section === 'traces') {
    if (degraded.has('trace')) return 'degraded';
  } else if (section === 'mcp') {
    if (degraded.has('mcp')) return 'degraded';
  }

  if (input.dashboard.ok === false || !hasDashboardTelemetry(input.dashboard)) return 'unsynced';
  return 'ready';
}

export function getMagpieSectionAvailabilities(
  input: MagpieSectionAvailabilityInput,
): MagpieSectionAvailabilities {
  const degradedSet = input.degradedSet ?? new Set(input.dashboard?.degradedEndpoints ?? []);
  const shared: MagpieSectionAvailabilityInput = { ...input, degradedSet };
  return {
    quotas: getMagpieSectionAvailability('quotas', shared),
    requests: getMagpieSectionAvailability('requests', shared),
    traces: getMagpieSectionAvailability('traces', shared),
    mcp: getMagpieSectionAvailability('mcp', shared),
  };
}

export function pickMagpieUnavailableMessage(
  availability: Exclude<MagpieSectionAvailability, 'ready'>,
  enabled: boolean,
  copy: {
    disabled: string;
    unconfigured: string;
    loading: string;
    degraded: string;
    unsynced: string;
  },
): string {
  if (!enabled) return copy.disabled;
  if (availability === 'unconfigured') return copy.unconfigured;
  if (availability === 'loading') return copy.loading;
  if (availability === 'degraded') return copy.degraded;
  return copy.unsynced;
}

export function isMagpieAccountsHealthy(
  dashboard: MagpieDashboardSnapshot | null,
  degradedSet: ReadonlySet<string>,
): boolean {
  if (!dashboard || dashboard.ok === false || degradedSet.has('accounts')) return false;
  return hasDashboardTelemetry(dashboard);
}

export function formatMagpieResetTime(iso?: string): string {
  if (!iso) return '';
  const dt = new Date(iso);
  if (Number.isNaN(dt.getTime())) return iso;
  try {
    return new Intl.DateTimeFormat('zh-CN', {
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
    }).format(dt);
  } catch {
    return iso;
  }
}

export function formatMagpieProbedAt(iso?: string): string {
  if (!iso) return '';
  const dt = new Date(iso);
  if (Number.isNaN(dt.getTime())) return iso;
  try {
    return new Intl.DateTimeFormat('zh-CN', {
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hour12: false,
    }).format(dt);
  } catch {
    return iso;
  }
}

export function isMagpieUnreadPlaceholder(card: MagpieQuotaCard): boolean {
  return Boolean(card.notReadYet || (card.error && /not read yet/i.test(card.error)));
}

export function cleanMagpieCardTitle(card: MagpieQuotaCard): string {
  return card.label.replace(/\s*·\s*Remote magpie$/i, '').trim() || card.provider;
}

export function cardAccountIdentity(card: MagpieQuotaCard): string {
  return (card.alias || card.account || '').trim();
}

export function selectMagpieDisplayWindows(card: MagpieQuotaCard): MagpieQuotaWindow[] {
  if (card.windows.length === 0) return [];
  const primary = card.windows.filter((w) => !w.aside);
  return (primary.length > 0 ? primary : card.windows).slice(0, 3);
}

export function resolveMagpieQuotaRemainingPct(remainingPct?: number, usedPct?: number): number | null {
  if (typeof remainingPct === 'number' && Number.isFinite(remainingPct)) {
    return Math.max(0, Math.min(100, Math.round(remainingPct)));
  }
  if (typeof usedPct === 'number' && Number.isFinite(usedPct)) {
    return Math.max(0, Math.min(100, Math.round(100 - usedPct)));
  }
  return null;
}

export function getMagpieQuotaTone(remain: number | null): 'low' | 'mid' | 'ok' | 'unknown' {
  if (remain === null || !Number.isFinite(remain)) return 'unknown';
  return remain <= 15 ? 'low' : remain <= 40 ? 'mid' : 'ok';
}

export function getMagpieQuotaScaleX(remain: number | null): number {
  if (remain === null || !Number.isFinite(remain) || remain <= 0) return 0;
  return Math.min(1, remain / 100);
}

export function getMagpieQuotaWidthPct(remain: number | null): number {
  if (remain === null || !Number.isFinite(remain) || remain <= 0) return 0;
  return Math.min(100, remain);
}

export function formatMagpieOptionalCount(value?: number | null): string {
  return typeof value === 'number' && Number.isFinite(value) ? String(value) : '--';
}

export function formatMagpieOptionalTokens(value?: number | null): string {
  return typeof value === 'number' && Number.isFinite(value) ? formatCompactTokens(value) : '--';
}

export function formatMagpieOptionalUsd(value?: number | null): string {
  return typeof value === 'number' && Number.isFinite(value) ? formatUsd(value) : '--';
}

export function formatMagpieHttpStatus(
  status?: number,
  prefix = '',
): { label: string; pillClass: 'pill-danger' | 'pill-ok' | 'pill-muted' } {
  if (typeof status === 'number' && Number.isFinite(status) && status > 0) {
    return {
      label: `${prefix}${status}`,
      pillClass: status >= 400 ? 'pill-danger' : 'pill-ok',
    };
  }
  return { label: '--', pillClass: 'pill-muted' };
}

export function partitionMagpieQuotaCards(cards: MagpieQuotaCard[]): {
  unreadCards: MagpieQuotaCard[];
  activeQuotaCards: MagpieQuotaCard[];
  issueCards: MagpieQuotaCard[];
} {
  const unreadCards: MagpieQuotaCard[] = [];
  const activeQuotaCards: MagpieQuotaCard[] = [];
  const issueCards: MagpieQuotaCard[] = [];
  for (const c of cards) {
    if (isMagpieUnreadPlaceholder(c)) unreadCards.push(c);
    else if (Boolean(c.balance) || c.windows.length > 0 || c.remainingPct !== undefined) activeQuotaCards.push(c);
    else issueCards.push(c);
  }
  return { unreadCards, activeQuotaCards, issueCards };
}

export function formatMagpieMcpTestOutput(
  serverName: string,
  res: { ok: boolean; tools: Array<{ name: string }>; error?: string },
  locale: 'zh' | 'en' = 'zh',
): string {
  if (locale === 'en') {
    if (!res.ok) return `[${serverName}] tools/list failed: ${res.error || 'check gateway credentials'}`;
    if (res.tools.length === 0) return `[${serverName}] connected (tools/list returned 0 tools)`;
    return `[${serverName}] found ${res.tools.length} ${res.tools.length === 1 ? 'tool' : 'tools'}: ${res.tools.map((t) => t.name).join(', ')}`;
  }
  if (!res.ok) return `[${serverName}] tools/list 失败：${res.error || '请检查网关鉴权'}`;
  if (res.tools.length === 0) return `[${serverName}] 已连通（tools/list 返回 0 个工具）`;
  return `[${serverName}] 已发现 ${res.tools.length} 个工具：${res.tools.map((t) => t.name).join(', ')}`;
}

export function deriveMagpieTelemetryViewState(
  input: MagpieTelemetryViewStateInput,
): MagpieTelemetryViewState {
  const { config, dashboard, loadingDashboard, window: win } = input;
  const telemetryVersion = input.telemetryVersion ?? 0;
  const refreshError = input.dashboardError || input.statuslineError || null;
  const canRefresh = canRefreshMagpie(config);
  const hasHealthySnapshot = Boolean(dashboard?.ok);
  const errorMessage = refreshError || dashboard?.error || null;
  const healthStatus = deriveMagpieHealthStatus({
    config,
    dashboard,
    statusline: input.statusline,
    dashboardError: input.dashboardError,
    statuslineError: input.statuslineError,
  });
  const isConnected = healthStatus === 'connected';
  const hasErrorState = healthStatus === 'sync_failed' || healthStatus === 'stale';
  const cards = dashboard?.quotas?.cards ?? [];
  const { unreadCards, activeQuotaCards, issueCards } = partitionMagpieQuotaCards(cards);
  const degradedSet = new Set(dashboard?.degradedEndpoints ?? []);
  const sectionAvailability = getMagpieSectionAvailabilities({
    config,
    dashboard,
    loadingDashboard,
    degradedSet,
  });
  const usage = dashboard?.usage ?? null;
  const requests = dashboard?.recentRequests ?? [];
  const concurrency = dashboard?.concurrency ?? null;
  const accounts = dashboard?.accounts ?? [];
  const traces = dashboard?.trace ?? [];
  const mcpServers = dashboard?.mcpServers ?? [];
  const limit = dashboard?.limit ?? null;
  const quotasHealthy = Boolean(dashboard && dashboard.quotas && dashboard.quotas.ok !== false && !degradedSet.has('quotas'));
  const usageHealthy = Boolean(dashboard && usage && usage.ok !== false && !degradedSet.has('usage'));
  const concurrencyHealthy = Boolean(dashboard && concurrency && concurrency.ok !== false && !degradedSet.has('concurrency'));
  const accountsHealthy = isMagpieAccountsHealthy(dashboard, degradedSet);
  const usageWindowMismatch = Boolean(usage?.window && usage.window !== win);

  return {
    telemetryVersion,
    refreshError,
    canRefresh,
    hasHealthySnapshot,
    errorMessage,
    healthStatus,
    isConnected,
    hasErrorState,
    cards,
    unreadCards,
    activeQuotaCards,
    issueCards,
    degradedSet,
    sectionAvailability,
    usage,
    requests,
    concurrency,
    accounts,
    traces,
    mcpServers,
    limit,
    quotasHealthy,
    usageHealthy,
    concurrencyHealthy,
    accountsHealthy,
    usageWindowMismatch,
  };
}

export function resolveRovingTabIndex(key: string, currentIndex: number, count: number): number | null {
  if (count <= 0) return null;
  if (key === 'ArrowRight') return (currentIndex + 1) % count;
  if (key === 'ArrowLeft') return (currentIndex - 1 + count) % count;
  if (key === 'Home') return 0;
  if (key === 'End') return count - 1;
  return null;
}

export async function probeMagpieMcpServer(params: {
  canRefresh: boolean;
  serverName: string;
  locale: 'zh' | 'en';
  runMcpProbe: (task: (signal: AbortSignal) => Promise<string>, key?: string) => Promise<string | undefined>;
  listMcpTools: (
    server: string,
    options?: { signal?: AbortSignal },
  ) => Promise<{ ok: boolean; tools: Array<{ name: string }>; error?: string }>;
}): Promise<string | undefined> {
  if (!params.canRefresh) return undefined;
  return params.runMcpProbe(async (signal) => {
    const res = await params.listMcpTools(params.serverName, { signal });
    return formatMagpieMcpTestOutput(params.serverName, res, params.locale);
  }, params.serverName);
}
