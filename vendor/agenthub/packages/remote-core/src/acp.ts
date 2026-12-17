/**
 * AgentHub Runner ACP Schema v1 contract types & validators.
 * Shared so external ACP plugin servers (such as Osmat's `npm run acp`) can
 * verify reverse compatibility against the official AgentHub Runner protocol.
 * Author: Tanner
 */

import { isValidAgentType } from "./protocol.js";

export const ACP_SCHEMA_VERSION = 1 as const;

export const ACP_STANDARD_METHODS = [
  "initialize",
  "session/new",
  "session/load",
  "session/prompt",
  "session/cancel",
] as const;

export const ACP_EXTENSION_METHODS = [
  "agenthub/discover",
  "agenthub/history",
  "agenthub/models",
  "agenthub/approval",
] as const;

export const ACP_SESSION_UPDATE_KINDS = [
  "agent_message_chunk",
  "agent_thought_chunk",
  "tool_call",
  "tool_call_update",
  "plan",
] as const;

export interface AcpPluginManifest {
  schema_version: 1;
  id: string;
  name: string;
  version: string;
  author?: string | undefined;
  session_prefix?: string | undefined;
  description?: string | undefined;
  runtime: {
    protocol: "acp";
    command: string;
    args?: string[] | undefined;
  };
}

export interface AcpJsonRpcRequest {
  jsonrpc: "2.0";
  id?: string | number | undefined;
  method: string;
  params?: Record<string, unknown> | undefined;
}

export interface AcpJsonRpcResponse {
  jsonrpc: "2.0";
  id: string | number | null;
  result?: unknown;
  error?: {
    code: number;
    message: string;
    data?: unknown;
  };
}

export interface AcpValidationResult {
  ok: boolean;
  errors: string[];
}

export function validateAcpPluginManifest(input: unknown): AcpValidationResult {
  const errors: string[] = [];
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    return { ok: false, errors: ["manifest must be a JSON object"] };
  }
  const m = input as Record<string, unknown>;
  if (m.schema_version !== ACP_SCHEMA_VERSION) {
    errors.push(`schema_version must equal ${ACP_SCHEMA_VERSION}`);
  }
  if (!isValidAgentType(m.id)) {
    errors.push("id must be a lowercase agent identifier (2-64 chars)");
  }
  if (typeof m.name !== "string" || !m.name.trim()) {
    errors.push("name must be a non-empty string");
  }
  if (typeof m.version !== "string" || !m.version.trim()) {
    errors.push("version must be a non-empty string");
  }
  const rt = m.runtime;
  if (!rt || typeof rt !== "object" || Array.isArray(rt)) {
    errors.push("runtime must be an object");
  } else {
    const r = rt as Record<string, unknown>;
    if (r.protocol !== "acp") {
      errors.push('runtime.protocol must equal "acp"');
    }
    if (typeof r.command !== "string" || !r.command.trim()) {
      errors.push("runtime.command must be a non-empty string");
    }
    if (
      r.args !== undefined &&
      (!Array.isArray(r.args) ||
        !r.args.every((item) => typeof item === "string"))
    ) {
      errors.push("runtime.args must be an array of strings when present");
    }
  }
  return { ok: errors.length === 0, errors };
}

export function validateAcpJsonRpcResponse(
  input: unknown,
): AcpValidationResult {
  const errors: string[] = [];
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    return { ok: false, errors: ["response must be a JSON object"] };
  }
  const res = input as Record<string, unknown>;
  if (res.jsonrpc !== "2.0") {
    errors.push('jsonrpc must equal "2.0"');
  }
  const idValid =
    res.id === null || typeof res.id === "string" || typeof res.id === "number";
  if (!idValid) {
    errors.push("id must be a string, number, or null");
  }
  const hasResult = Object.prototype.hasOwnProperty.call(res, "result");
  const hasError = Object.prototype.hasOwnProperty.call(res, "error");
  if (hasResult === hasError) {
    errors.push("response must contain exactly one of result or error");
  }
  if (hasError) {
    const err = res.error;
    if (!err || typeof err !== "object" || Array.isArray(err)) {
      errors.push("error must be an object");
    } else {
      const e = err as Record<string, unknown>;
      if (typeof e.code !== "number") errors.push("error.code must be numeric");
      if (typeof e.message !== "string") {
        errors.push("error.message must be a string");
      }
    }
  }
  return { ok: errors.length === 0, errors };
}

export function validateAcpSessionUpdateNotification(
  input: unknown,
): AcpValidationResult {
  const errors: string[] = [];
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    return { ok: false, errors: ["notification must be a JSON object"] };
  }
  const n = input as Record<string, unknown>;
  if (n.jsonrpc !== "2.0") errors.push('jsonrpc must equal "2.0"');
  if (n.method !== "session/update") {
    errors.push('method must equal "session/update"');
  }
  const params = n.params;
  if (!params || typeof params !== "object" || Array.isArray(params)) {
    errors.push("params must be an object");
    return { ok: false, errors };
  }
  const p = params as Record<string, unknown>;
  if (typeof p.sessionId !== "string" || !p.sessionId.trim()) {
    errors.push("params.sessionId must be a non-empty string");
  }
  const update = p.update;
  if (!update || typeof update !== "object" || Array.isArray(update)) {
    errors.push("params.update must be an object");
  } else {
    const u = update as Record<string, unknown>;
    if (typeof u.sessionUpdate !== "string" || !u.sessionUpdate.trim()) {
      errors.push("params.update.sessionUpdate must be a non-empty string");
    }
  }
  return { ok: errors.length === 0, errors };
}
