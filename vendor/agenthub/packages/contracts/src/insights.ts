export type UsagePeriod = "today" | "7d" | "30d" | "all";

export function isUsagePeriod(value: unknown): value is UsagePeriod {
  return (
    value === "today" || value === "7d" || value === "30d" || value === "all"
  );
}

export interface RemoteUsageSeriesPoint {
  t: number;
  calls: number;
  input: number;
  output: number;
  cache_read: number;
  cache_write: number;
  tokens: number;
  cost: number;
  errors: number;
  decode_out?: number;
  decode_ms?: number;
  decode_n?: number;
  ttft_ms?: number;
  ttft_n?: number;
  floor_out: number;
  floor_ms: number;
  floor_n: number;
}

export interface RemoteUsageRankRow {
  id: string;
  name: string;
  agent?: string;
  calls: number;
  input: number;
  output: number;
  cache_read: number;
  cache_write: number;
  tokens: number;
  cost: number;
  errors: number;
  decode_out?: number;
  decode_ms?: number;
  decode_n?: number;
  ttft_ms?: number;
  ttft_n?: number;
  floor_out: number;
  floor_ms: number;
  floor_n: number;
}

export interface RemoteUsageDayPoint {
  date: string;
  calls: number;
  tokens: number;
  cost: number;
  errors: number;
}

export interface RemoteUsageSessionRow {
  id: string;
  agent: string;
  agent_name: string;
  label: string;
  workspace?: string;
  calls: number;
  tokens: number;
  cost: number;
  errors: number;
  first: number;
  last: number;
  model: string;
  models: string[];
  context: number;
}

export interface RemoteUsageBreakdown {
  model: RemoteUsageRankRow[];
  agent: RemoteUsageRankRow[];
  provider: RemoteUsageRankRow[];
}

export interface RemoteUsageDigest {
  period: UsagePeriod;
  from: string;
  to: string;
  heat_from: string;
  heat_to: string;
  calls: number;
  sessions: number;
  input: number;
  output: number;
  cache_read: number;
  cache_write: number;
  tokens: number;
  cost: number;
  errors: number;
  recovered: number;
  retried: number;
  decode_out?: number;
  decode_ms?: number;
  decode_n?: number;
  ttft_ms?: number;
  ttft_n?: number;
  floor_out: number;
  floor_ms: number;
  floor_n: number;
  series: RemoteUsageSeriesPoint[];
  by: RemoteUsageBreakdown;
  heat: RemoteUsageDayPoint[];
  session_rows: RemoteUsageSessionRow[];
}

export interface RemoteSkillItem {
  id: string;
  name: string;
  description: string;
  source: string;
  agents: string[];
  enabled: boolean;
  has_scripts: boolean;
}

export interface RemoteMcpServerItem {
  id: string;
  name: string;
  transport: string;
  command?: string;
  args: string[];
  env_keys: string[];
  url?: string;
  header_keys: string[];
  source: string;
  agents: string[];
  status: string;
}

export interface RemoteHookItem {
  id: string;
  name: string;
  event: string;
  event_display: string;
  matcher?: string;
  command_preview?: string;
  timeout_sec: number;
  source: string;
  agents: string[];
  enabled: boolean;
}

export interface RemoteCapabilitiesSnapshot {
  skills: RemoteSkillItem[];
  mcp_servers: RemoteMcpServerItem[];
  hooks: RemoteHookItem[];
  total_skills: number;
  total_mcp_servers: number;
  total_hooks: number;
}

export interface RemoteAgentStatusItem {
  id: string;
  label: string;
  kind: "native" | "plugin";
  available: boolean;
  launchable: boolean;
  reason?: string | null;
}

export type InsightsCommandAction = "usage" | "capabilities";

export interface InsightsResultPayload {
  type: "insights_result";
  request_id: string;
  action: InsightsCommandAction;
  period?: UsagePeriod;
  ok: boolean;
  error?: string;
  usage?: RemoteUsageDigest;
  capabilities?: RemoteCapabilitiesSnapshot;
  agents?: RemoteAgentStatusItem[];
}

export interface RemoteRunnerUsageResponse {
  ok: true;
  runner: string;
  period: UsagePeriod;
  stale: boolean;
  stale_reason?: string;
  cached_at: string;
  usage: RemoteUsageDigest;
}

export interface RemoteRunnerCapabilitiesResponse {
  ok: true;
  runner: string;
  stale: boolean;
  stale_reason?: string;
  cached_at: string;
  capabilities: RemoteCapabilitiesSnapshot;
  agents: RemoteAgentStatusItem[];
}

export interface RemoteUsageSummaryRunnerItem {
  runner: string;
  device_name?: string;
  online: boolean;
  stale: boolean;
  stale_reason?: string;
  cached_at?: string;
  usage?: RemoteUsageDigest;
}

export interface RemoteUsageSummaryResponse {
  ok: true;
  period: UsagePeriod;
  runners: RemoteUsageSummaryRunnerItem[];
  aggregate: RemoteUsageDigest;
}

export function emptyRemoteUsageDigest(period: UsagePeriod): RemoteUsageDigest {
  return {
    period,
    from: "",
    to: "",
    heat_from: "",
    heat_to: "",
    calls: 0,
    sessions: 0,
    input: 0,
    output: 0,
    cache_read: 0,
    cache_write: 0,
    tokens: 0,
    cost: 0,
    errors: 0,
    recovered: 0,
    retried: 0,
    decode_out: 0,
    decode_ms: 0,
    decode_n: 0,
    ttft_ms: 0,
    ttft_n: 0,
    floor_out: 0,
    floor_ms: 0,
    floor_n: 0,
    series: [],
    by: { model: [], agent: [], provider: [] },
    heat: [],
    session_rows: [],
  };
}
