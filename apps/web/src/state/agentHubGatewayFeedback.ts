/**
 * Structured AgentHub cloud gateway status parsing and feedback reduction.
 * Keeps local-direct sessions readable while preserving remote cursors, backoff state,
 * and actionable auth-expired / rate-limit feedback across `401`, `403`, `429`, and `5xx`.
 * Author: Tanner
 */
export type GatewayState = 'pending' | 'unavailable' | 'partial';

export interface RemoteGatewayStatus {
  state: GatewayState;
  status?: number;
  error?: string;
  message?: string;
  authError?: boolean;
}

export function parseSnapshotGateway(raw: Record<string, unknown>): RemoteGatewayStatus | undefined {
  if (raw.gateway_pending === true) return { state: 'pending' };
  if (raw.gateway_unavailable === true) {
    const status = typeof raw.gateway_status === 'number' && Number.isFinite(raw.gateway_status)
      ? raw.gateway_status
      : undefined;
    const error = typeof raw.gateway_error === 'string' && raw.gateway_error.trim()
      ? raw.gateway_error.trim()
      : undefined;
    const message = typeof raw.gateway_message === 'string' && raw.gateway_message.trim()
      ? raw.gateway_message.trim()
      : undefined;
    const authError = typeof raw.gateway_auth_error === 'boolean'
      ? raw.gateway_auth_error
      : status === 401 || status === 403
        ? true
        : undefined;
    return {
      state: 'unavailable',
      ...(status !== undefined ? { status } : {}),
      ...(error !== undefined ? { error } : {}),
      ...(message !== undefined ? { message } : {}),
      ...(authError !== undefined ? { authError } : {}),
    };
  }
  if (raw.has_more === true || raw.truncated === true) return { state: 'partial' };
  return undefined;
}

export function isGatewayAuthError(gateway?: RemoteGatewayStatus): boolean {
  if (!gateway || gateway.state !== 'unavailable') return false;
  return gateway.authError === true || gateway.status === 401 || gateway.status === 403;
}

export function isGatewayRateLimited(gateway?: RemoteGatewayStatus): boolean {
  if (!gateway || gateway.state !== 'unavailable') return false;
  return gateway.status === 429 || /rate_limit|too_many_requests/i.test(gateway.error ?? '');
}

export function formatGatewayFeedbackMessage(gateway: RemoteGatewayStatus, fallbackError?: string): string {
  const codePart = gateway.error ? ` · ${gateway.error}` : '';
  const detailPart = gateway.message ? `: ${gateway.message}` : '';
  if (isGatewayAuthError(gateway)) {
    const status = gateway.status ?? 401;
    return `AgentHub 登录已失效，请重新登录 (HTTP ${status}${codePart})${detailPart}`;
  }
  if (isGatewayRateLimited(gateway)) {
    const status = gateway.status ?? 429;
    return `AgentHub 网关请求过于频繁，正在退避重试 (HTTP ${status}${codePart})${detailPart}`;
  }
  if (gateway.message) {
    return gateway.status ? `${gateway.message} (HTTP ${gateway.status})` : gateway.message;
  }
  if (fallbackError && fallbackError.trim()) return fallbackError.trim();
  if (gateway.status) return `AgentHub 网关离线 (HTTP ${gateway.status}${codePart})`;
  return 'AgentHub 网关离线';
}

export interface GatewaySnapshotFeedbackInput {
  gateway?: RemoteGatewayStatus;
  error?: string;
  currentBackoffAttempt: number;
  currentGlobalCursor: number;
  currentSnapshotCursor: number;
  incomingCursor: number;
}

export interface GatewaySnapshotFeedbackResult {
  pending: boolean;
  offline: boolean;
  nextBackoffAttempt: number;
  nextError: string | null;
  nextGlobalCursor: number;
  nextSnapshotCursor: number;
  cacheCursor: number;
}

export function resolveGatewaySnapshotFeedback(
  input: GatewaySnapshotFeedbackInput,
): GatewaySnapshotFeedbackResult {
  const { gateway, error, currentBackoffAttempt, currentGlobalCursor, currentSnapshotCursor, incomingCursor } = input;
  const pending = gateway?.state === 'pending';
  const offline = gateway?.state === 'unavailable';
  if (pending) {
    return {
      pending: true,
      offline: false,
      nextBackoffAttempt: currentBackoffAttempt,
      nextError: null,
      nextGlobalCursor: currentGlobalCursor,
      nextSnapshotCursor: currentSnapshotCursor,
      cacheCursor: currentGlobalCursor,
    };
  }
  if (offline && gateway) {
    return {
      pending: false,
      offline: true,
      nextBackoffAttempt: currentBackoffAttempt + 1,
      nextError: formatGatewayFeedbackMessage(gateway, error),
      nextGlobalCursor: currentGlobalCursor,
      nextSnapshotCursor: currentSnapshotCursor,
      cacheCursor: currentGlobalCursor,
    };
  }
  if (gateway?.state === 'partial') {
    return {
      pending: false,
      offline: false,
      nextBackoffAttempt: 0,
      nextError: '',
      nextGlobalCursor: currentGlobalCursor,
      nextSnapshotCursor: currentSnapshotCursor,
      cacheCursor: currentGlobalCursor,
    };
  }
  return {
    pending: false,
    offline: false,
    nextBackoffAttempt: 0,
    nextError: '',
    nextGlobalCursor: incomingCursor,
    nextSnapshotCursor: incomingCursor,
    cacheCursor: incomingCursor,
  };
}
