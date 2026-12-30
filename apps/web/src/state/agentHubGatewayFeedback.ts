/**
 * Structured AgentHub cloud gateway status parsing, offline retention, and feedback reduction.
 * Keeps local-direct sessions readable while preserving remote cursors, backoff state,
 * and actionable auth-expired / rate-limit feedback across `401`, `403`, `429`, and `5xx`.
 * Author: Tanner
 */
import { DEFAULT_RETRY_AFTER_CAP_MS } from '@osmat/plugins/http-resilience';
import type { RemoteSessionInfo, RemoteSessionsSnapshot } from '../lib/agenthubRemoteFold';
import { isAnyLiveExecutionState } from '../lib/agenthubSessionTree';

export type GatewayState = 'pending' | 'unavailable' | 'partial';

export interface RemoteGatewayStatus {
  state: GatewayState;
  status?: number;
  error?: string;
  message?: string;
  authError?: boolean;
  retryAfterMs?: number;
}

type SessionList = Pick<RemoteSessionsSnapshot, 'cursor' | 'runners' | 'sessions'>;

// An incomplete list only describes the rows it contains. A local binding may also
// replace a gateway alias for the same native session.
export function retainMissingSessions(current: SessionList, previous: SessionList, state: GatewayState) {
  const offline = state === 'unavailable';
  const present = new Set(current.runners.map(runner => runner.id));
  const runners = [...current.runners];
  for (const runner of previous.runners) {
    if (!present.has(runner.id)) {
      runners.push(offline ? {
        ...runner, online: false, hasFullDiscovery: false,
        candidates: (runner.candidates ?? []).map(c => ({ ...c, executionState: undefined, desktopActive: undefined })),
      } : runner);
    }
  }
  const hubKey = (item: RemoteSessionInfo) => `${item.runnerId}::${item.hubSessionId}`;
  const nativeKey = (item: RemoteSessionInfo) => `${item.runnerId}::${item.providerSessionId?.toLowerCase()}`;
  const sessions = current.sessions.map(item => ({ ...item }));
  const byHub = new Map(sessions.map(item => [hubKey(item), item]));
  const byNative = new Map(sessions.filter(item => item.providerSessionId).map(item => [nativeKey(item), item]));
  const localDirectRunners = new Set(current.runners.filter(runner => runner.localDirect === true).map(runner => runner.id));
  const localDirectSessionKeys = new Set<string>();
  for (const item of current.sessions) {
    if (localDirectRunners.has(item.runnerId)) localDirectSessionKeys.add(hubKey(item));
  }
  const retainedSessionKeys = new Set<string>();
  for (const old of previous.sessions) {
    const key = hubKey(old);
    const fresh = byHub.get(key) ?? (old.providerSessionId && byNative.get(nativeKey(old)));
    if (!fresh) {
      retainedSessionKeys.add(key);
      sessions.push(offline ? {
        ...old, online: false, controlConnected: false, desktopActive: false, currentTurnId: null,
        ...(isAnyLiveExecutionState(old.executionState) ? { executionState: 'idle' } : {}),
      } : old);
      continue;
    }
    if (!fresh.hasExplicitTitle && old.hasExplicitTitle) {
      fresh.title = old.title;
      fresh.hasExplicitTitle = true;
    }
    fresh.lastActivityAtMs ??= old.lastActivityAtMs;
    if (fresh.hubSessionId === old.hubSessionId) {
      if (fresh.composer === undefined) fresh.composer = old.composer;
      if (state === 'pending') fresh.gatewayHistory ||= old.gatewayHistory;
    }
  }
  return {
    runners,
    sessions,
    retainedSessionKeys,
    localDirectSessionKeys,
    cursor: previous.cursor,
    snapshotCursor: state === 'partial' ? current.cursor : 0,
  };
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
    const retryAfterMs = typeof raw.gateway_retry_after_ms === 'number'
      && Number.isFinite(raw.gateway_retry_after_ms)
      && raw.gateway_retry_after_ms >= 0
      ? Math.min(DEFAULT_RETRY_AFTER_CAP_MS, Math.round(raw.gateway_retry_after_ms))
      : undefined;
    return {
      state: 'unavailable',
      ...(status !== undefined ? { status } : {}),
      ...(error !== undefined ? { error } : {}),
      ...(message !== undefined ? { message } : {}),
      ...(authError !== undefined ? { authError } : {}),
      ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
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
    const waitSec = typeof gateway.retryAfterMs === 'number' && gateway.retryAfterMs > 0
      ? Math.max(1, Math.ceil(gateway.retryAfterMs / 1000))
      : 0;
    const waitPart = waitSec > 0 ? `，约 ${waitSec} 秒后自动重试` : '，正在退避重试';
    return `AgentHub 网关请求过于频繁${waitPart} (HTTP ${status}${codePart})${detailPart}`;
  }
  if (gateway.message) {
    return gateway.status ? `${gateway.message} (HTTP ${gateway.status})` : gateway.message;
  }
  if (fallbackError && fallbackError.trim()) return fallbackError.trim();
  if (gateway.status) return `AgentHub 网关离线 (HTTP ${gateway.status}${codePart})`;
  return 'AgentHub 网关离线';
}

export interface GatewayCursorRegressionState {
  armed: boolean;
  regressedWatermark: number | null;
  regressedSnapshotWatermark?: number;
}

export interface GatewaySnapshotFeedbackInput {
  gateway?: RemoteGatewayStatus;
  error?: string;
  currentBackoffAttempt: number;
  currentGlobalCursor: number;
  currentSnapshotCursor: number;
  incomingCursor: number;
  regression?: GatewayCursorRegressionState;
}

export interface GatewaySnapshotFeedbackResult {
  pending: boolean;
  offline: boolean;
  authError: boolean;
  rateLimited?: boolean;
  retryAfterMs?: number;
  nextBackoffAttempt: number;
  nextError: string | null;
  nextGlobalCursor: number;
  nextSnapshotCursor: number;
  cacheCursor: number;
  cursorReset?: boolean;
}

function clearCursorRegression(regression?: GatewayCursorRegressionState): void {
  if (!regression) return;
  regression.armed = false;
  regression.regressedWatermark = null;
  delete regression.regressedSnapshotWatermark;
}

function shouldResetRegressedCursor(
  incomingCursor: number,
  currentGlobalCursor: number,
  currentSnapshotCursor: number,
  regression?: GatewayCursorRegressionState,
): boolean {
  if (!regression) return false;
  if (incomingCursor >= currentGlobalCursor) {
    clearCursorRegression(regression);
    return false;
  }
  if (regression.regressedWatermark !== null) {
    const snapshotFloor = regression.regressedSnapshotWatermark ?? currentSnapshotCursor;
    const stillBelowSnapshot = snapshotFloor === 0 || incomingCursor < snapshotFloor;
    const confirmed = currentGlobalCursor === regression.regressedWatermark && stillBelowSnapshot;
    clearCursorRegression(regression);
    return confirmed;
  }
  if (regression.armed && currentSnapshotCursor > 0 && incomingCursor < currentSnapshotCursor) {
    clearCursorRegression(regression);
    return true;
  }
  if (currentSnapshotCursor === 0 || incomingCursor < currentSnapshotCursor) {
    regression.armed = false;
    regression.regressedWatermark = currentGlobalCursor;
    regression.regressedSnapshotWatermark = currentSnapshotCursor;
    return false;
  }
  clearCursorRegression(regression);
  return false;
}

export function resolveGatewaySnapshotFeedback(
  input: GatewaySnapshotFeedbackInput,
): GatewaySnapshotFeedbackResult {
  const {
    gateway, error, currentBackoffAttempt, currentGlobalCursor, currentSnapshotCursor, incomingCursor, regression,
  } = input;
  const pending = gateway?.state === 'pending';
  const offline = gateway?.state === 'unavailable';
  if (pending) {
    return {
      pending: true,
      offline: false,
      authError: false,
      nextBackoffAttempt: currentBackoffAttempt,
      nextError: null,
      nextGlobalCursor: currentGlobalCursor,
      nextSnapshotCursor: currentSnapshotCursor,
      cacheCursor: currentGlobalCursor,
    };
  }
  if (offline && gateway) {
    if (regression) regression.armed = true;
    return {
      pending: false,
      offline: true,
      authError: isGatewayAuthError(gateway),
      ...(isGatewayRateLimited(gateway) ? { rateLimited: true } : {}),
      ...(gateway.retryAfterMs !== undefined ? { retryAfterMs: gateway.retryAfterMs } : {}),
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
      authError: false,
      nextBackoffAttempt: 0,
      nextError: '',
      nextGlobalCursor: currentGlobalCursor,
      nextSnapshotCursor: currentSnapshotCursor,
      cacheCursor: currentGlobalCursor,
    };
  }
  if (shouldResetRegressedCursor(incomingCursor, currentGlobalCursor, currentSnapshotCursor, regression)) {
    return {
      pending: false,
      offline: false,
      authError: false,
      nextBackoffAttempt: 0,
      nextError: '',
      nextGlobalCursor: incomingCursor,
      nextSnapshotCursor: incomingCursor,
      cacheCursor: incomingCursor,
      cursorReset: true,
    };
  }
  const nextGlobalCursor = Math.max(currentGlobalCursor, incomingCursor);
  const nextSnapshotCursor = Math.max(currentSnapshotCursor, incomingCursor);
  return {
    pending: false,
    offline: false,
    authError: false,
    nextBackoffAttempt: 0,
    nextError: '',
    nextGlobalCursor,
    nextSnapshotCursor,
    cacheCursor: nextGlobalCursor,
  };
}
