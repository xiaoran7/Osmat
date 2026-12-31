/**
 * Osmat Lifecycle Hooks Contract (`hooks.ts`).
 * Zero-dependency types shared across `@osmat/harness`, `@osmat/server`, and `@osmat/web`.
 * Author: Tanner
 */

export const AGENT_HOOK_EVENT_NAMES = [
  'PreToolUse',
  'PostToolUse',
  'TaskStart',
  'TaskComplete',
] as const;

export type AgentHookEventName = (typeof AGENT_HOOK_EVENT_NAMES)[number];

export type HookScope = 'global' | 'workspace';

export type HookTrustStatus = 'trusted' | 'untrusted' | 'modified';

export interface AgentHookInput {
  hookName: AgentHookEventName;
  timestamp: string;
  sessionId: string;
  runId?: string;
  workspaceRoot?: string;
  prompt?: string;
  toolName?: string;
  toolCallId?: string;
  toolInput?: unknown;
  toolResult?: string;
  toolStatus?: 'completed' | 'blocked' | 'failed';
  toolIsError?: boolean;
  durationMs?: number;
  turnsExecuted?: number;
  ok?: boolean;
  workspaceFilesModified?: string[];
  errorMessage?: string;
}

export interface AgentHookOutput {
  /** When true on `PreToolUse`, blocks tool dispatch fail-closed. */
  cancel?: boolean;
  /** Optional context note injected into the subsequent model turn. */
  contextModification?: string;
  /** Reason surfaced to the model (when blocking) or as a non-fatal warning. */
  errorMessage?: string;
  /** Non-fatal warnings (e.g. untrusted workspace hook skipped, PostToolUse/TaskComplete errors). */
  warnings?: string[];
}

export type AgentHookRunner = (
  input: AgentHookInput,
  options?: { signal?: AbortSignal },
) => Promise<AgentHookOutput | null | undefined>;

export interface HookDocument {
  /** Deterministic hook identifier: `<scope>:<filename>` (e.g. `global:PreToolUse.mjs`, `workspace:PreToolUse`). */
  id: string;
  /** Lifecycle event handled by this script. */
  eventName: AgentHookEventName;
  /** Script filename on disk (e.g. `PreToolUse`, `PreToolUse.sh`, `PreToolUse.mjs`). */
  name: string;
  /** Discovery scope: global (`~/.Osmat/hooks/`) or workspace (`<workspace>/.Osmat/hooks/`). */
  scope: HookScope;
  /** Display-safe relative path (e.g. `~/.Osmat/hooks/PreToolUse`, `.Osmat/hooks/PreToolUse`). */
  relativePath: string;
  /** Whether this hook is currently enabled in `<osmatHomeDir>/hooks-state.json`. */
  enabled: boolean;
  /** Hex SHA-256 digest of raw script file bytes. */
  sha256: string;
  /** Global hooks are always `trusted`; workspace hooks require explicit SHA-256 approval. */
  trustStatus: HookTrustStatus;
  /** ISO-8601 timestamp when the workspace hook hash was approved, if trusted. */
  approvedAt?: string;
  /** Raw UTF-8 script source. */
  content: string;
  /** ISO-8601 modification timestamp. */
  updatedAt: string;
}

export interface HooksSummary {
  hooks: HookDocument[];
  enabledCount: number;
  totalCount: number;
  untrustedCount: number;
}

export interface HookCreateInput {
  scope: HookScope;
  eventName: AgentHookEventName;
  /** Optional filename override (must start with `eventName`, e.g. `PreToolUse`, `PreToolUse.mjs`, `PreToolUse.sh`). */
  name?: string;
  content: string;
  enabled?: boolean;
}

export interface HookPatchInput {
  id: string;
  content?: string;
  enabled?: boolean;
}

export interface HookTrustInput {
  id: string;
  approved: boolean;
}
