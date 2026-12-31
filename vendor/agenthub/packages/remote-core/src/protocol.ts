/**
 * Self-contained Remote v3, Insights, and Plugin protocol contracts.
 * Kept structurally identical to `@agent-pulse/contracts` (verified by bidirectional
 * assignability tests) with zero private-workspace or runtime dependencies.
 * Author: Tanner
 */

export const REMOTE_PROTOCOL_VERSION = "v3" as const;
export const REMOTE_CORE_SCHEMA_REVISION = 1 as const;

export const AGENT_TYPE_PATTERN = /^[a-z][a-z0-9_-]{1,63}$/u;

export function isValidAgentType(value: unknown): value is string {
  return typeof value === "string" && AGENT_TYPE_PATTERN.test(value);
}

export interface RemoteAttachment {
  name: string;
  media_type: string;
  data: string;
  encoding?: "base64" | "utf8";
}

export type RemotePermissionMode =
  "default" | "acceptEdits" | "plan" | "bypassPermissions";

export interface RemoteInitialPrompt {
  text: string;
  effort?: string;
  model?: string;
  permission_mode?: RemotePermissionMode;
  attachments?: RemoteAttachment[];
}

export interface RemoteCommand {
  client_cmd_id: string;
  hub_session_id: string;
  host_generation: string | null;
  command:
    | {
        action: "connect";
        mode: "create" | "resume" | "preview" | "take_control" | "attach";
        workspace_path: string;
        provider_session_id?: string;
        model?: string;
        agent_type?: string;
        sandbox?: "read-only" | "workspace-write" | "danger-full-access";
        approval_policy?: "untrusted" | "on-request" | "never";
        permission_mode?: RemotePermissionMode;
        initial_prompt?: RemoteInitialPrompt;
      }
    | {
        action: "send_prompt";
        text: string;
        expected_turn_id?: string;
        acquire_control?: boolean;
        effort?: string;
        model?: string;
        permission_mode?: RemotePermissionMode;
        attachments?: RemoteAttachment[];
      }
    | { action: "resolve_approval"; approval_id: string; approved: boolean }
    | {
        action: "answer_question";
        question_id: string;
        answer: string | string[];
      }
    | { action: "release_control" }
    | { action: "detach_session" }
    | { action: "interrupt" };
}

export interface RemotePendingApproval {
  approval_id: string;
  hub_session_id: string;
  host_generation: string;
  turn_id: string;
  can_approve: boolean;
  can_decline: boolean;
  tool_name?: string;
  command_preview?: string;
  path?: string;
  diff?: string;
  description?: string;
  risk_level?: "low" | "medium" | "high";
}

export interface RemoteQuestionOption {
  label: string;
  description?: string;
  preview?: string;
}

export interface RemotePendingQuestion {
  question_id: string;
  hub_session_id: string;
  host_generation: string;
  turn_id: string;
  prompt: string;
  header?: string;
  options?: RemoteQuestionOption[];
  multi_select?: boolean;
}

export interface RemoteBinding {
  hub_session_id: string;
  provider_session_id: string;
  workspace_path: string;
  host_generation: string;
  control_connected: boolean;
  execution_state: string;
  current_turn_id: string | null;
}

export interface RemoteAvailableAgent {
  id: string;
  label: string;
  kind: "native" | "plugin";
  available: boolean;
  launchable: boolean;
  reason?: string;
}

export interface RemoteReady {
  type: "ready";
  provider?: string;
  host_generation: string;
  device_name?: string;
  runner_version?: string;
  workspaces: string[];
  workspace_labels?: Record<string, string>;
  sessions: RemoteBinding[];
  models?: unknown;
  discovery?: unknown;
  plugins?: unknown;
  available_agents?: RemoteAvailableAgent[] | null;
  pending_approvals?: RemotePendingApproval[];
  pending_questions?: RemotePendingQuestion[];
  attach_running?: boolean;
}

// ---- Insights & Usage Contracts ----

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

// ---- Plugin Contracts ----

export const PLUGIN_CATEGORIES = ["agent", "gateway", "tool"] as const;

export type PluginCategory = (typeof PLUGIN_CATEGORIES)[number];

const PLUGIN_CATEGORY_SET: ReadonlySet<string> = new Set(PLUGIN_CATEGORIES);

export function isValidPluginCategory(value: unknown): value is PluginCategory {
  return typeof value === "string" && PLUGIN_CATEGORY_SET.has(value);
}

export const PLUGIN_CAPABILITY_KEYS = [
  "discover",
  "launch",
  "resume",
  "models",
  "history",
  "approvals",
] as const;

export type PluginCapabilityKey = (typeof PLUGIN_CAPABILITY_KEYS)[number];

const PLUGIN_CAPABILITY_KEY_SET: ReadonlySet<string> = new Set(
  PLUGIN_CAPABILITY_KEYS,
);

export function isValidPluginCapabilityKey(
  value: unknown,
): value is PluginCapabilityKey {
  return typeof value === "string" && PLUGIN_CAPABILITY_KEY_SET.has(value);
}

export interface PluginCapabilities {
  discover: boolean;
  launch: boolean;
  resume: boolean;
  models: boolean;
  history: boolean;
  approvals: boolean;
}

export function validatePluginCapabilities(input: unknown): string[] {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    return ["capabilities must be a JSON object"];
  }
  const errors: string[] = [];
  for (const [key, value] of Object.entries(input as Record<string, unknown>)) {
    if (!PLUGIN_CAPABILITY_KEY_SET.has(key)) {
      errors.push(`capabilities contains unknown key "${key}"`);
    } else if (typeof value !== "boolean") {
      errors.push(`capabilities.${key} must be a boolean`);
    }
  }
  return errors;
}

export function isValidPluginCapabilities(
  input: unknown,
): input is Partial<PluginCapabilities> {
  return validatePluginCapabilities(input).length === 0;
}

export type PluginRuntimeStatus =
  | "not_installed"
  | "idle"
  | "ready"
  | "running"
  | "downloading"
  | "error"
  | "disabled";

export interface AgentPlugin {
  id: string;
  name: string;
  displayName?: string;
  category: PluginCategory;
  description: string;
  version: string;
  installedVersion?: string;
  installed?: boolean;
  enabled: boolean;
  runtimeStatus: PluginRuntimeStatus;
  error?: string | undefined;
  sessionPrefix?: string;
  sessionPrefixes?: string[];
  aliases?: string[];
  icon?: string;
  capabilities?: PluginCapabilities;
  available?: boolean;
  binaryPath?: string;
  sourceUrl?: string;
  minRunnerVersion?: string;
  author?: string;
  license?: string;
  homepage?: string;
  updatedAt: string;
  runner?: string;
}

export type PluginCommandAction =
  | "list"
  | "catalog"
  | "refresh_catalog"
  | "install"
  | "uninstall"
  | "toggle"
  | "enable"
  | "disable"
  | "set_registry";

export interface PluginActionRequest {
  action: PluginCommandAction;
  plugin_id?: string;
  enabled?: boolean;
  source_url?: string;
  registry_url?: string;
}

export interface PluginStatePayload {
  type: "plugin_state";
  request_id?: string;
  runner?: string;
  registry_url?: string;
  plugins: AgentPlugin[];
  ok?: boolean;
  error?: string;
}

export interface RemotePluginsResponse {
  plugins: AgentPlugin[];
  runners: Array<{
    runner: string;
    registry_url?: string;
    updated_at: string;
    plugins: AgentPlugin[];
  }>;
}
