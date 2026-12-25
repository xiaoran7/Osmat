/**
 * Focused helpers for cross-device `read_session` cursor validation, payload enrichment,
 * and HTTP error status mapping (`cross-device-session-helpers.ts`).
 * Author: Tanner
 */

export interface ReadSessionValidationParams {
  runnerId: string;
  hubSessionId: string;
  after: number;
  commandId: string;
  body: Record<string, unknown>;
}

export type ReadSessionValidationResult =
  | { ok: true; data: Record<string, unknown> }
  | { ok: false; code: string; message: string };

const BAD_REQUEST_TOOL_CODES = new Set([
  'MISSING_RUNNER_ID',
  'PROMPT_REQUIRED',
  'HUB_SESSION_ID_REQUIRED',
  'INVALID_WORKSPACE_ID',
  'INVALID_SESSION_CURSOR',
  'INVALID_MEDIA_ACTION',
  'UNSUPPORTED_ACTION',
  'UNKNOWN_CROSS_DEVICE_TOOL',
]);

export function parseReadSessionCursor(value: unknown): number | null {
  const candidate = value === undefined || value === null ? 0 : value;
  if (typeof candidate !== 'number' || !Number.isSafeInteger(candidate) || candidate < 0) {
    return null;
  }
  return candidate;
}

export function validateAndEnrichReadSessionPage(
  params: ReadSessionValidationParams,
): ReadSessionValidationResult {
  const { runnerId, hubSessionId, after, commandId, body } = params;
  const cursor = body.cursor;
  if (typeof cursor !== 'number' || !Number.isSafeInteger(cursor) || cursor < 0) {
    return {
      ok: false,
      code: 'GATEWAY_INVALID_CURSOR',
      message: 'Gateway returned an invalid session cursor.',
    };
  }
  const isReset = body.reset === true;
  if (cursor < after && !isReset) {
    return {
      ok: false,
      code: 'CURSOR_REGRESSION',
      message: `Gateway returned regressive session cursor ${cursor} < ${after}.`,
    };
  }
  if (commandId && (body.commandId !== commandId || !body.status)) {
    return {
      ok: false,
      code: 'COMMAND_STATUS_UNAVAILABLE',
      message: 'Gateway did not return the requested command status.',
    };
  }
  return {
    ok: true,
    data: {
      ...body,
      runnerId,
      hubSessionId,
    },
  };
}

const PRESERVED_UPSTREAM_ERROR_STATUSES = new Set([400, 401, 403, 404, 429, 499, 501, 503, 504]);

export function crossDeviceToolErrorStatus(result: { ok: boolean; code?: string; status?: number }): number {
  if (result.ok) return 200;
  if (result.code === 'CLIENT_ABORTED') return 499;
  if (result.code === 'CROSS_DEVICE_TOOL_DISABLED') return 403;
  if (result.code && BAD_REQUEST_TOOL_CODES.has(result.code)) return 400;
  if (result.code === 'UNSUPPORTED_GATEWAY_FEATURE') return 501;
  if (
    result.code === 'RUNNER_OFFLINE' ||
    result.code === 'NO_ONLINE_PHONE_NODE' ||
    result.code === 'RUNNER_NOT_FOUND' ||
    result.code === 'MOBILE_NODE_NOT_FOUND'
  ) {
    return 404;
  }
  if (typeof result.status === 'number' && PRESERVED_UPSTREAM_ERROR_STATUSES.has(result.status)) {
    return result.status;
  }
  return 502;
}
