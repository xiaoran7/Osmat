/**
 * Osmat — Android Shizuku status derivation, bridge result parsing & authenticated `/v1/events` SSE approval listener.
 * Author: Tanner
 */
import type { NativeShizukuLiveStatus } from '@osmat/protocol';
import { fetchWithAndroidLoopbackAuth, resolveAndroidNativeUrl, resolveHubApiUrl } from './productApiClient';

export const DEFAULT_SHIZUKU_APPROVAL_TIMEOUT_MS = 60_000;

export interface ShizukuViewState {
  shizuku: NativeShizukuLiveStatus | null;
  ready: boolean;
  armed: boolean;
}

export interface BridgeEmergencyStopResult {
  ok: boolean;
  disarmed?: boolean;
  shizuku?: NativeShizukuLiveStatus;
  error?: string;
  message?: string;
}

export interface BridgeBiometricApprovalResult {
  ok: boolean;
  nonce?: string;
  error?: string;
  message?: string;
}

export interface ShizukuApprovalSignedEvent {
  ok: boolean;
  action: string;
  nonce: string;
  armed?: boolean;
  shizuku?: NativeShizukuLiveStatus;
  code?: string;
  error?: string;
}

export interface ShizukuApprovalFailedEvent {
  ok: false;
  action: string;
  nonce: string;
  error?: string;
}

export function asShizukuSnapshot(raw: unknown): NativeShizukuLiveStatus | null {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return null;
  return raw as NativeShizukuLiveStatus;
}

/**
 * Derive Shizuku ready/armed UI flags from a single resolved snapshot (`hostCapabilities.shizuku ?? androidStatus?.shizuku`).
 * Ready requires BOTH `binderAlive === true` and `permissionGranted === true`.
 */
export function resolveShizukuViewState(
  hostShizuku: NativeShizukuLiveStatus | null | undefined,
  androidStatusShizuku: unknown,
): ShizukuViewState {
  const shizuku = asShizukuSnapshot(hostShizuku) ?? asShizukuSnapshot(androidStatusShizuku);
  return {
    shizuku,
    ready: shizuku?.binderAlive === true && shizuku?.permissionGranted === true,
    armed: Boolean(shizuku?.armed),
  };
}

export function parseBridgeEmergencyStopResult(raw: unknown): BridgeEmergencyStopResult | null {
  if (typeof raw === 'boolean') return { ok: raw, disarmed: raw };
  if (typeof raw !== 'string' || !raw.trim()) return null;
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    const shizuku = asShizukuSnapshot(parsed.shizuku) ?? undefined;
    return {
      ok: Boolean(parsed.ok),
      ...(typeof parsed.disarmed === 'boolean' ? { disarmed: parsed.disarmed } : {}),
      ...(shizuku ? { shizuku } : {}),
      ...(typeof parsed.error === 'string' && parsed.error.trim() ? { error: parsed.error.trim() } : {}),
      ...(typeof parsed.message === 'string' && parsed.message.trim() ? { message: parsed.message.trim() } : {}),
    };
  } catch {
    return null;
  }
}

export function parseBridgeBiometricApprovalResult(raw: unknown): BridgeBiometricApprovalResult {
  if (typeof raw !== 'string' || !raw.trim()) {
    return { ok: false, error: 'invalid_bridge_response' };
  }
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { ok: false, error: 'invalid_bridge_response' };
    }
    const nonce = typeof parsed.nonce === 'string' && parsed.nonce.trim() ? parsed.nonce.trim() : undefined;
    const error = typeof parsed.error === 'string' && parsed.error.trim() ? parsed.error.trim() : undefined;
    const message = typeof parsed.message === 'string' && parsed.message.trim() ? parsed.message.trim() : undefined;
    return {
      ok: parsed.ok === true,
      ...(nonce ? { nonce } : {}),
      ...(error ? { error } : {}),
      ...(message ? { message } : {}),
    };
  } catch {
    return { ok: false, error: 'invalid_bridge_response' };
  }
}

export function evaluateShizukuDisarmOutcome(
  actionRes: Record<string, unknown> | null | undefined,
  bridgeRes?: BridgeEmergencyStopResult | null,
): { ok: boolean; error?: string } {
  const res = actionRes ?? {};
  const resShizuku = asShizukuSnapshot(res.shizuku);
  const resolvedArmed = typeof resShizuku?.armed === 'boolean'
    ? resShizuku.armed
    : typeof res.armed === 'boolean'
      ? res.armed
      : bridgeRes?.shizuku?.armed;
  if (Boolean(res.ok) && resolvedArmed !== true) {
    return { ok: true };
  }
  const err = [res.message, res.error, bridgeRes?.message, bridgeRes?.error]
    .find((v): v is string => typeof v === 'string' && v.trim().length > 0);
  return { ok: false, ...(err ? { error: err.trim() } : {}) };
}

export interface SubscribeShizukuApprovalParams {
  nonce: string;
  action?: string;
  timeoutMs?: number;
  eventsUrl?: string;
  onSigned: (event: ShizukuApprovalSignedEvent) => void;
  onFailed: (event: ShizukuApprovalFailedEvent) => void;
  onTimeoutOrEnded?: () => void;
}

function parseSseBlock(block: string): { eventName: string; data: Record<string, unknown> } | null {
  const trimmed = block.trim();
  if (!trimmed || trimmed.startsWith(':')) return null;
  let eventName = 'message';
  const dataLines: string[] = [];
  for (const line of trimmed.split('\n')) {
    if (line.startsWith('event:')) eventName = line.slice(6).trim();
    else if (line.startsWith('data:')) dataLines.push(line.slice(5).trimStart());
  }
  if (!dataLines.length) return null;
  try {
    const parsed = JSON.parse(dataLines.join('\n')) as unknown;
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return null;
    return { eventName, data: parsed as Record<string, unknown> };
  } catch {
    return null;
  }
}

/**
 * Subscribe to authenticated Android loopback `/v1/events` SSE for a specific biometric approval `nonce` and `action`.
 * Returns an idempotent cleanup callback that aborts the stream and clears the fallback timer.
 */
export function subscribeShizukuApprovalEvents(params: SubscribeShizukuApprovalParams): () => void {
  const {
    nonce,
    action = 'shizuku_arm',
    timeoutMs = DEFAULT_SHIZUKU_APPROVAL_TIMEOUT_MS,
    onSigned,
    onFailed,
    onTimeoutOrEnded,
  } = params;

  const url = params.eventsUrl ?? resolveAndroidNativeUrl('/v1/events') ?? resolveHubApiUrl('/v1/events');
  const controller = new AbortController();
  let settled = false;
  let disposed = false;

  const clearTimer = () => {
    if (timerId !== undefined) {
      clearTimeout(timerId);
      timerId = undefined;
    }
  };

  let timerId: ReturnType<typeof setTimeout> | undefined = setTimeout(() => {
    timerId = undefined;
    controller.abort();
  }, Math.max(50, timeoutMs));

  const cleanup = () => {
    disposed = true;
    clearTimer();
    controller.abort();
  };

  const handleBlock = (block: string): boolean => {
    if (settled || disposed) return true;
    const frame = parseSseBlock(block);
    if (!frame) return false;
    if (frame.eventName !== 'approval.hardware_signed' && frame.eventName !== 'approval.hardware_failed') {
      return false;
    }
    const payload = frame.data;
    if (payload.nonce !== nonce || payload.action !== action) return false;

    settled = true;
    clearTimer();
    controller.abort();

    if (frame.eventName === 'approval.hardware_signed') {
      const shizuku = asShizukuSnapshot(payload.shizuku) ?? undefined;
      onSigned({
        ok: Boolean(payload.ok),
        action,
        nonce,
        ...(typeof payload.armed === 'boolean' ? { armed: payload.armed } : {}),
        ...(shizuku ? { shizuku } : {}),
        ...(typeof payload.code === 'string' && payload.code.trim() ? { code: payload.code.trim() } : {}),
        ...(typeof payload.error === 'string' && payload.error.trim() ? { error: payload.error.trim() } : {}),
      });
    } else {
      onFailed({
        ok: false,
        action,
        nonce,
        ...(typeof payload.error === 'string' && payload.error.trim() ? { error: payload.error.trim() } : {}),
      });
    }
    return true;
  };

  void (async () => {
    try {
      const res = await fetchWithAndroidLoopbackAuth(url, {
        method: 'GET',
        headers: { Accept: 'text/event-stream' },
        signal: controller.signal,
      });
      if (!res.ok || !res.body) {
        if (!settled && !disposed) onTimeoutOrEnded?.();
        return;
      }
      const reader = res.body.getReader();
      const decoder = new TextDecoder('utf-8');
      let buffer = '';
      try {
        while (!settled && !disposed) {
          const { value, done } = await reader.read();
          if (done) break;
          const decoded = decoder.decode(value, { stream: true });
          buffer += decoded.indexOf('\r') === -1 ? decoded : decoded.replace(/\r\n/g, '\n');
          let start = 0;
          let sep = buffer.indexOf('\n\n', start);
          while (sep !== -1) {
            if (handleBlock(buffer.slice(start, sep))) return;
            start = sep + 2;
            sep = buffer.indexOf('\n\n', start);
          }
          if (start > 0) buffer = start >= buffer.length ? '' : buffer.slice(start);
        }
        const tail = decoder.decode();
        if (tail) buffer += tail.indexOf('\r') === -1 ? tail : tail.replace(/\r\n/g, '\n');
        if (buffer && !settled && !disposed) {
          for (const block of buffer.split('\n\n')) {
            if (handleBlock(block)) return;
          }
        }
      } finally {
        void reader.cancel().catch(() => {});
      }
    } catch {
      // Aborted by timeout, cleanup, or network error
    } finally {
      clearTimer();
      if (!settled && !disposed) {
        onTimeoutOrEnded?.();
      }
    }
  })();

  return cleanup;
}
