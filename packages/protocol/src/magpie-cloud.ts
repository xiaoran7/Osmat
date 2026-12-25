/**
 * Osmat v2.4.8 — Magpie Cloud-Only Read-Only `:3425` Plugin Protocol Contracts (`magpie-cloud.ts`).
 * Aligned with Magpie Gateway read-only `:3425` endpoints (zero `:3430` control mutations).
 * Pure isomorphic types (zero Node/DOM dependencies).
 * Author: Tanner
 */

export interface MagpiePluginConfig {
  enabled: boolean;
  reusePrimaryEndpoint: boolean;
  baseUrl: string;
  apiKey: string;
  cfClientId: string;
  cfClientSecret: string;
  pinnedAccount: string;
  enabledMcpServers: string[];
}

export interface PublicMagpiePluginConfig {
  enabled: boolean;
  reusePrimaryEndpoint: boolean;
  baseUrl: string;
  effectiveBaseUrl: string;
  hasApiKey: boolean;
  apiKeyMasked: string;
  cfClientId: string;
  hasCfSecret: boolean;
  pinnedAccount: string;
  enabledMcpServers: string[];
}

export interface MagpiePluginConfigPatch {
  enabled?: boolean;
  reusePrimaryEndpoint?: boolean;
  baseUrl?: string;
  apiKey?: string;
  clearApiKey?: boolean;
  cfClientId?: string;
  cfClientSecret?: string;
  clearCfSecret?: boolean;
  pinnedAccount?: string;
  enabledMcpServers?: string[];
}

export interface MagpieHelloPayload {
  ok: boolean;
  service?: string;
  version?: string;
  commit?: string;
  modelsCount?: number;
  raw?: Record<string, unknown>;
}

export interface MagpieQuotaWindow {
  label?: string;
  usedPct?: number;
  remainingPct?: number;
  used?: number;
  amount?: number;
  limit?: number;
  display?: string;
  unit?: string;
  resetsAt?: string;
  runsOutAt?: string;
  resetInSec?: number;
  aside?: boolean;
}

export interface MagpieQuotaCard {
  id: string;
  provider: string;
  account?: string;
  alias?: string;
  label: string;
  plan?: string;
  kind?: string;
  balance?: string;
  from?: string;
  status?: string;
  usedPct?: number;
  remainingPct?: number;
  resetsAt?: string;
  windows: MagpieQuotaWindow[];
  stale?: boolean;
  notReadYet?: boolean;
  error?: string;
  raw?: Record<string, unknown>;
}

export interface MagpieQuotaCardsResponse {
  ok: boolean;
  cards: MagpieQuotaCard[];
  updatedAt?: string;
  raw?: unknown;
}

export interface MagpieStatuslinePayload {
  ok: boolean;
  text: string;
  compact: string;
  activeRequests?: number;
  todayCostUsd?: number;
  todayTokens?: number;
  lowestQuotaPct?: number;
  heldKey?: boolean;
  raw?: Record<string, unknown>;
}

export interface MagpieAccountEntry {
  id: string;
  provider: string;
  label: string;
  email?: string;
  status: string;
  active?: boolean;
  cooldownUntil?: string;
  models?: string[];
  raw?: Record<string, unknown>;
}

export interface MagpieUsageBucket {
  key: string;
  label: string;
  requests: number | null;
  inputTokens: number | null;
  outputTokens: number | null;
  cacheReadTokens: number | null;
  totalTokens: number | null;
  costUsd: number | null;
  errors?: number | null;
}

export interface MagpieUsageSummaryResponse {
  ok: boolean;
  window: string;
  requests: number | null;
  inputTokens: number | null;
  outputTokens: number | null;
  cacheReadTokens: number | null;
  cacheWriteTokens: number | null;
  totalTokens: number | null;
  costUsd: number | null;
  errors: number | null;
  byModel: MagpieUsageBucket[];
  byProvider: MagpieUsageBucket[];
  byAccount: MagpieUsageBucket[];
  raw?: Record<string, unknown>;
}

export interface MagpieUsageRequestRow {
  id: string;
  timestamp: string;
  model: string;
  provider?: string;
  account?: string;
  status?: number;
  inputTokens: number | null;
  outputTokens: number | null;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
  totalTokens?: number | null;
  costUsd?: number;
  latencyMs?: number;
  ttftMs?: number;
  sessionId?: string;
  error?: string;
}

export interface MagpieUsageLedgerPage {
  ok: boolean;
  items: MagpieUsageRequestRow[];
  total?: number;
  nextCursor?: string | null;
  raw?: Record<string, unknown>;
}

export interface MagpieConcurrencyResponse {
  ok: boolean;
  active: number | null;
  waiting: number | null;
  requests: Array<Record<string, unknown>>;
  keys: Array<Record<string, unknown>>;
  tools: Array<Record<string, unknown>>;
  raw?: Record<string, unknown>;
}

export interface MagpieKeyLimitResponse {
  ok: boolean;
  full: boolean;
  held?: boolean;
  label?: string;
  rpmLimit?: number;
  tpmLimit?: number;
  dailyBudgetUsd?: number;
  dailySpentUsd?: number;
  monthlyBudgetUsd?: number;
  monthlySpentUsd?: number;
  allowedModels?: string[];
  raw?: Record<string, unknown>;
}

export interface MagpieSessionRouteResponse {
  ok: boolean;
  sessionId: string;
  provider?: string;
  account?: string;
  model?: string;
  endpoint?: string;
  sticky?: boolean;
  pinned?: boolean;
  updatedAt?: string;
  raw?: Record<string, unknown>;
}

export interface MagpieTraceEntry {
  id: string;
  timestamp: string;
  method?: string;
  path?: string;
  model?: string;
  provider?: string;
  account?: string;
  status?: number;
  latencyMs?: number;
  ttftMs?: number;
  error?: string;
}

export interface MagpieTraceResponse {
  ok: boolean;
  entries: MagpieTraceEntry[];
  raw?: Record<string, unknown>;
}

export interface MagpieMcpServerInfo {
  name: string;
  endpoint: string;
  description?: string;
  enabled?: boolean;
  toolsCount?: number;
  tools?: Array<{ name: string; description?: string; inputSchema?: Record<string, unknown> }>;
}

export interface MagpieMcpCallResult {
  ok: boolean;
  server: string;
  tool: string;
  contentText: string;
  raw?: unknown;
  error?: string;
}

export interface MagpieDashboardSnapshot {
  ok: boolean;
  configured: boolean;
  enabled: boolean;
  probedAt: string;
  effectiveBaseUrl: string;
  heldKeyMode: boolean;
  degradedEndpoints: string[];
  error?: string;
  hello?: MagpieHelloPayload | null;
  statusline?: MagpieStatuslinePayload | null;
  limit?: MagpieKeyLimitResponse | null;
  quotas?: MagpieQuotaCardsResponse | null;
  accounts?: MagpieAccountEntry[];
  usage?: MagpieUsageSummaryResponse | null;
  recentRequests?: MagpieUsageRequestRow[];
  concurrency?: MagpieConcurrencyResponse | null;
  trace?: MagpieTraceEntry[];
  mcpServers?: MagpieMcpServerInfo[];
}
