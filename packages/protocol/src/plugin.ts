import type { ExecutionPlane, ModelCapabilityTier } from './model.js';
import type { GuardrailId, HarnessMode } from './harness.js';

/**
 * Decoupled Plugin Ecosystem (Magpie, AgentHub, Hermes, Custom MCP/DIY) & Self-Hosted DIY Config.
 */

export type PluginCategory =
  | 'gateway'
  | 'workstation-fleet'
  | 'cloud-runtime'
  | 'mobile-edge'
  | 'mcp-capability'
  | 'artifact-bridge';

export interface OsmatPluginManifest {
  id: string;
  name: string;
  version: string;
  category: PluginCategory;
  enabled: boolean;
  status: 'ready' | 'degraded' | 'disconnected' | 'disabled';
  endpoint?: string;
  description: string;
  capabilities: string[];
  redlineNote?: string;
}

export interface MagpieRouteHop {
  candidate: string;
  effort?: string;
  status: 'selected' | 'rate_limited_429' | 'timeout' | 'healthy_fallback';
  latencyMs: number;
}

export interface MagpieRouteTelemetry {
  sessionId: string;
  askedModel: string;
  resolvedModel: string;
  resolvedProvider: string;
  cacheAffinityHit: boolean;
  ttftMs: number;
  hops: MagpieRouteHop[];
  mountedMcpRelays: string[];
}

export interface AgentHubWorkstation {
  runnerId: string;
  deviceName: string;
  platform: 'windows' | 'linux' | 'android';
  online: boolean;
  hostGeneration: string;
  availableAgents: string[];
  workspaces: Array<{
    workspaceId: string;
    label: string;
    activeSessions: number;
  }>;
  pendingApprovals: number;
}

export interface AgentHubRemoteSession {
  hubSessionId: string;
  runnerId: string;
  workspaceLabel: string;
  provider: 'codex' | 'claude' | 'antigravity' | 'osmat';
  title: string;
  controlState: 'preview_readonly' | 'taken_over' | 'released';
  updatedAt: string;
}

export interface DiyConfigDiagnostic {
  path: string;
  message: string;
  action: 'pruned_invalid_leaf' | 'applied_fallback';
}

export interface OsmatDiyProfile {
  profileName: string;
  selfHostedSiteUrl: string;
  defaultExecutionPlane: ExecutionPlane;
  defaultHarnessMode: HarnessMode;
  liveApiEndpoint: string;
  liveApiKey: string;
  compactionThresholdPct: number;
  enableModelSelfCompaction: boolean;
  enableHashlineOnWeakModels: boolean;
  customSystemPreamble: string;
  tierOverrides: Record<string, ModelCapabilityTier>;
  forcedGuards: GuardrailId[];
  enabledPlugins: string[];
}
