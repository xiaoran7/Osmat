import type {
  RemoteAttachment,
  RemoteAvailableAgent,
  RemoteBinding,
  RemoteCommand,
  RemotePendingApproval,
  RemotePendingQuestion,
  RemotePermissionMode,
} from "./protocol.js";

export type { RemoteAttachment, RemotePermissionMode };

export type RemoteRequest = <T>(
  path: string,
  body?: unknown,
  timeoutMs?: number,
  userId?: string,
  signal?: AbortSignal,
  priority?: "high" | "low" | "auto",
) => Promise<T>;

export interface DiscoverySubagent {
  id: string;
  provider_session_id?: string | null | undefined;
  kind?: string | null | undefined;
  agent_type?: string | null | undefined;
  description?: string | null | undefined;
  parent?: string | null | undefined;
  depth?: number | null | undefined;
  execution_state?: string | null | undefined;
  model?: string | null | undefined;
  total_tokens?: number | null | undefined;
  last_activity_at_ms?: number | null | undefined;
}

export interface DiscoveryCandidate {
  provider_session_id: string;
  workspace_path: string;
  title: string | null;
  provider?: string;
  resumable?: boolean;
  model?: string | null;
  input_tokens?: number | null;
  prompt_tokens?: number | null;
  completion_tokens?: number | null;
  total_tokens?: number | null;
  cache_read_tokens?: number | null;
  cache_write_tokens?: number | null;
  archived?: boolean | null;
  context_used_tokens?: number | null;
  context_window_tokens?: number | null;
  calls?: number | null;
  request_count?: number | null;
  last_activity_at_ms?: number | null;
  execution_state?: string | null;
  subagents?: DiscoverySubagent[] | undefined;
}

export interface RemoteRunnerModels {
  data: Array<{
    id: string;
    model?: string;
    displayName?: string;
    display_name?: string;
    name?: string;
  }>;
  agents?: Record<string, Array<{ id: string; display_name?: string }>>;
}

export type RemoteRunnerHello = null | {
  host_generation: string;
  device_name?: string;
  runner_version?: string;
  pending_approvals?: RemotePendingApproval[];
  pending_questions?: RemotePendingQuestion[];
  workspaces: string[];
  workspace_labels?: Record<string, string>;
  models?: RemoteRunnerModels;
  available_agents?: RemoteAvailableAgent[] | null;
  discovery?: {
    candidates: DiscoveryCandidate[];
  };
};

export interface RemoteRunnerHelloResponse {
  runner_id: string;
  online: boolean;
  revoked: boolean;
  hello: RemoteRunnerHello;
  codex_session_control?: boolean;
  codex_turn_steer?: boolean;
  universal_preview?: boolean;
  remote_fs?: boolean;
  session_release?: boolean;
  connect_initial_prompt?: boolean;
}

export interface RemoteRunner {
  runner_id: string;
  online: boolean;
  revoked: boolean;
  hello: RemoteRunnerHello;
  codex_session_control?: boolean;
  codex_turn_steer?: boolean;
  universal_preview?: boolean;
  remote_fs?: boolean;
  session_release?: boolean;
  connect_initial_prompt?: boolean;
}

export interface RemoteSession {
  runner_id: string;
  binding: RemoteBinding;
  online: boolean;
  provider?: string;
}

export interface RemoteSnapshot {
  cursor: number;
  runners: RemoteRunner[];
  sessions: RemoteSession[];
}

export interface RemoteEvent {
  cursor: number;
  runner_id: string;
  hub_session_id?: string | null;
  payload: {
    type: string;
    receipt_replay?: boolean;
    pending_approvals?: RemotePendingApproval[];
    pending_questions?: RemotePendingQuestion[];
    event?: {
      kind: string;
      hub_session_id?: string | null;
      raw?: { params?: Record<string, unknown> };
      approval_id?: string;
      approval?: RemotePendingApproval;
      question_id?: string;
      question?: RemotePendingQuestion;
      binding?: RemoteBinding | null;
    };
    receipt?: {
      client_cmd_id: string;
      hub_session_id?: string | null;
      status: string;
      code?: string;
      result?: {
        binding?: RemoteBinding;
        turn?: { id: string };
        approval_id?: string;
        question_id?: string;
        response_sent?: boolean;
        detached?: boolean;
      };
    };
  };
}

export interface RemoteCommandRecord {
  command: RemoteCommand;
  receipt: {
    status: string;
    code?: string | null;
    result?: { binding?: RemoteBinding; turn?: { id: string } };
  } | null;
}

export interface RemoteSessionDetail {
  provider?: string;
  binding: RemoteBinding | null;
  cursor: number;
  replay_epoch?: string;
  resume?: { transcript: number | null; approvals: number | null } | null;
  commands: RemoteCommandRecord[];
  events?: RemoteEvent[] | undefined;
  events_start_cursor?: number | undefined;
  events_has_more?: boolean | undefined;
  events_truncated?: boolean | undefined;
}

export interface MessageImage {
  media_type: string;
  data: string;
  name?: string | undefined;
}

export interface ConversationItem {
  id: string;
  kind: "user" | "assistant" | "tool";
  text: string;
  images?: MessageImage[] | undefined;
  title?: string | undefined;
  command?: string | undefined;
  output?: string | undefined;
  description?: string | undefined;
  status?: "running" | "completed" | "failed" | undefined;
  background?: boolean | undefined;
  turnId?: string | undefined;
}

export type PlanStepStatus =
  "completed" | "in_progress" | "pending" | "failed" | "skipped";

export interface PlanStepEntry {
  step: string;
  status: PlanStepStatus;
}

export interface TurnFailure {
  turnId: string | null;
  message: string;
  retrying: boolean;
}

export type ConversationActivityEntry =
  | { type: "tool"; item: ConversationItem }
  | { type: "thinking"; id: string; text: string; unclosed: boolean };

export type ConversationGroup =
  | { type: "single"; item: ConversationItem; answerText?: string }
  | { type: "activity_group"; entries: ConversationActivityEntry[] };
