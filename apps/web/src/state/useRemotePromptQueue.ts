import { useCallback, useEffect, useMemo, useRef, useState, type SetStateAction } from 'react';
import { sha256Hex } from '@osmat/mobile-bridge';
import {
  makeClientCmdId,
  requestRemoteV3Json,
  type RemoteSessionDetail,
  type RemoteSessionInfo,
} from '../lib/agenthubRemoteClient';
import { resolveRemoteCommandRetryStatus } from '../lib/remoteCommandReconcile';
import { remotePermissionSettings } from '../lib/composerPermissions';
import { isTerminalExecutionState } from '../lib/agenthubSessionTree';
import type { SendRemotePromptOptions } from './useAgentHubActions';
import type { OptimisticRemotePrompt } from './agentHubFsm';
import { rememberSentImages } from './remotePromptImages';
import {
  deleteQueueRetryJournalEntry,
  readQueueRetryJournalEntries,
  writeQueueRetryJournalEntry,
} from '../lib/remoteInFlightJournal';
import { isBrowserOnline, OSMAT_POWER_RESUMED_EVENT } from '../utils/experienceContinuity';
import {
  classifyRemoteQueueError,
  consumeRemoteEnqueueOutcome,
  recordRemoteEnqueueOutcome,
  remoteQueuePath,
  type RemoteEnqueueOutcome,
  type RemoteQueueTarget,
} from './remoteQueueOutcome';

export {
  consumeRemoteEnqueueOutcome,
  recordRemoteEnqueueOutcome,
  remoteQueuePath,
  type RemoteEnqueueOutcome,
};

export type RemoteDraft = Pick<SendRemotePromptOptions, 'attachments' | 'model' | 'effort' | 'permissionMode'> & { prompt: string };
type Target = RemoteQueueTarget;
export type RemoteQueueEntry = {
  id: string; state: 'waiting' | 'sending' | 'failed'; error?: string;
  command: {
    text: string;
    attachments?: RemoteDraft['attachments'];
    model?: string;
    effort?: string;
    permission_mode?: string;
  };
};
export type RemoteQueueSnapshot = { revision: string; items?: RemoteQueueEntry[] };
export type RemoteQueueScope = {
  key: string;
  revision: string | undefined;
  loading: boolean;
  writing: boolean;
  writeTail?: Promise<void>;
  pendingWrites?: number;
};
export type RemoteQueueActionBody = { action: 'list' | 'enqueue' | 'remove' | 'steer'; id?: string; command?: unknown; turn?: string };
export type QueueRetryEntry = { body: string; id: string; hydrated?: boolean };
const ON_BEFORE_DISPATCH = Symbol('onBeforeDispatch');
const ON_OUTCOME = Symbol('onOutcome');
const RECONCILE_BEFORE_DISPATCH = Symbol('reconcileBeforeDispatch');
type QueueActionBodyWithHook = RemoteQueueActionBody & {
  [ON_BEFORE_DISPATCH]?: () => void;
  [ON_OUTCOME]?: (outcome: RemoteEnqueueOutcome) => void;
  [RECONCILE_BEFORE_DISPATCH]?: boolean;
};

export function hydrateRemoteQueueRetryMap(
  target: Map<string, QueueRetryEntry>,
  endpoint?: string,
): void {
  for (const entry of readQueueRetryJournalEntries(endpoint)) {
    if (!target.has(entry.key)) {
      target.set(entry.key, { body: entry.digest, id: entry.id, hydrated: true });
    }
  }
}
type Attachments = NonNullable<RemoteDraft['attachments']>;
const EMPTY_ITEMS: RemoteQueueEntry[] = [];
const EMPTY_ATTACHMENTS: Attachments = [];

export function queueCommand(draft: RemoteDraft) {
  return {
    action: 'send_prompt', text: draft.prompt, acquire_control: true,
    permission_mode: remotePermissionSettings(draft.permissionMode).permission_mode,
    model: draft.model || undefined, effort: draft.effort || undefined, attachments: draft.attachments,
  };
}

const sameTarget = (left: Target, right: Target) =>
  left.runnerId === right.runnerId && left.hubSessionId === right.hubSessionId;

export function migrateStagedAttachmentsMap(
  previous: Record<string, Attachments>,
  endpoint: string,
  fromTarget: Target,
  toTarget: Target,
): Record<string, Attachments> {
  if (sameTarget(fromTarget, toTarget)) return previous;
  const fromKey = JSON.stringify([endpoint, remoteQueuePath(fromTarget)]);
  const staged = previous[fromKey];
  if (!staged?.length) return previous;
  const toKey = JSON.stringify([endpoint, remoteQueuePath(toTarget)]);
  const existing = previous[toKey];
  const next = { ...previous };
  delete next[fromKey];
  next[toKey] = existing?.length ? [...existing, ...staged] : staged;
  return next;
}

export function canStartQueuedTurn(session: RemoteSessionInfo, prompts: readonly OptimisticRemotePrompt[] = []) {
  return session.online && !session.currentTurnId && !session.desktopActive &&
    (session.executionState === 'idle' || isTerminalExecutionState(session.executionState)) &&
    !prompts.some(prompt => sameTarget(session, prompt) && !prompt.expectedTurnId &&
      (prompt.status === 'sending' || (prompt.status === 'sent' && !prompt.turnId) ||
        prompt.errorCode === 'command_outcome_unknown' || prompt.errorCode === 'indeterminate'));
}

export function isIndeterminateRemoteQueueError(code?: string): boolean {
  const normalized = (code || '').trim();
  return normalized === 'indeterminate' || normalized === 'command_outcome_unknown';
}

export function formatRemoteQueueError(code: string, isEn = false): string {
  const normalized = (code || '').trim();
  const lower = normalized.toLowerCase();
  if (lower === 'payload_too_large' || lower === 'http_413') {
    return isEn
      ? 'Attachments exceed size limit. Remove some files and retry.'
      : '附件总量过大，请移除部分附件后重试';
  }
  if (lower === 'queue_full') {
    return isEn ? 'Queue is full. Handle pending items first.' : '队列已满，请先处理排队消息';
  }
  if (lower === 'queue_conflict') {
    return isEn ? 'Queue changed. Refresh and retry.' : '队列已变化，请刷新后重试';
  }
  if (lower === 'authentication_required' || lower === 'http_401' || lower === 'http_403') {
    return isEn ? 'Current account cannot manage this queue.' : '当前账号无权管理此队列';
  }
  if (lower === 'daemon_starting') {
    return isEn ? 'Workstation service is starting. Retry in a moment.' : '工作站服务正在启动，请稍后重试';
  }
  if (lower === 'host_queue_full' || lower === 'host_queue_timeout') {
    return isEn ? 'Workstation queue is busy or timed out. Retry in a moment.' : '工作站指令队列繁忙或等待超时，请稍后重试';
  }
  if (
    lower === 'host_not_running' ||
    lower === 'host_unreachable' ||
    lower === 'runner_not_running' ||
    lower === 'local_runner_unavailable'
  ) {
    return isEn ? 'Workstation unavailable. Check that the runner is running and retry.' : '工作站不可用，请确认工作站运行后重试';
  }
  if (lower === 'agenthub_not_configured') {
    return isEn ? 'Remote gateway is not configured. Check settings and retry.' : '远程工作站网关未配置，请先完成配置后重试';
  }
  if (lower === 'runner_offline' || lower === 'network_offline' || lower === 'http_503') {
    return isEn ? 'Workstation offline. Retry once reconnected.' : '工作站离线，恢复连接后可重试';
  }
  if (lower === 'desktop_active' || lower === 'desktop_occupied') {
    return isEn ? 'Active on desktop. Release it there and retry.' : '桌面端正在占用此会话，释放后可重试';
  }
  if (lower === 'host_generation_mismatch' || lower === 'stale_host_generation') {
    return isEn ? 'Workstation restarted. Retry sending.' : '工作站刚刚重启，请重试';
  }
  if (lower === 'turn_changed') {
    return isEn ? 'Previous turn ended. Retry sending.' : '原任务已结束，可直接重试发送';
  }
  if (
    lower === 'session_not_found' ||
    lower === 'claude_session_not_found' ||
    lower === 'acp_session_not_found' ||
    lower === 'antigravity_session_not_found'
  ) {
    return isEn ? 'Remote session not found or closed.' : '远端会话不存在或已关闭';
  }
  if (lower === 'command_rejected' || lower === 'invalid_request' || lower === 'invalid_field') {
    return isEn ? 'Workstation rejected this prompt. Edit and retry.' : '工作站拒绝了该指令，请编辑后重试';
  }
  if (isIndeterminateRemoteQueueError(normalized)) {
    return isEn ? 'Delivery outcome unknown. Check transcript before retrying.' : '未能确认送达结果，请核对对话后再重试';
  }
  return isEn ? 'Delivery failed. Check connection and retry.' : '未能确认队列变更，请检查连接后重试';
}

function validateQueueSnapshot(result: RemoteQueueSnapshot, revision: string | undefined): void {
  if (typeof result.revision !== 'string' || (result.revision !== revision && !Array.isArray(result.items))) {
    throw new Error('invalid_queue_response');
  }
}

function parseQueueSessionTarget(path: string): { detailPath: string; hubSessionId: string } | null {
  const match = /^(?:\/v3\/remote)?\/sessions\/([^/]+)\/([^/]+)\/queue$/.exec(path);
  if (!match) return null;
  try {
    return {
      detailPath: `/sessions/${match[1]}/${match[2]}?osmat_gateway=1`,
      hubSessionId: decodeURIComponent(match[2]!),
    };
  } catch {
    return null;
  }
}

function confirmQueueRemoval(detail: RemoteSessionDetail, clientCmdId: string, hubSessionId: string): boolean {
  // An empty queue can also mean the runner picked up this prompt before the removal.
  const { reason } = resolveRemoteCommandRetryStatus(detail, clientCmdId, hubSessionId);
  return reason === 'not_found' || reason === 'terminal_failure';
}

export function hasAcceptedEnqueueReceipt(
  detail: Pick<RemoteSessionDetail, 'commands'> | null | undefined,
  clientCmdId: string,
  hubSessionId: string,
): boolean {
  if (!detail || !Array.isArray(detail.commands)) return false;
  return detail.commands.some(({ command, receipt }) => {
    if (!command || command.client_cmd_id !== clientCmdId) return false;
    if (command.hub_session_id && command.hub_session_id !== hubSessionId) return false;
    const action = command.command;
    if (!action || action.action !== 'send_prompt') return false;
    const status = receipt?.status?.trim().toLowerCase();
    return status === 'accepted' || status === 'succeeded';
  });
}

function hasAcceptedSteerReceipt(
  detail: Pick<RemoteSessionDetail, 'commands'> | null | undefined,
  clientCmdId: string,
  expectedTurnId: string,
  hubSessionId: string,
): boolean {
  if (!detail || !Array.isArray(detail.commands)) return false;
  return detail.commands.some(({ command, receipt }) => {
    if (!command || command.client_cmd_id !== clientCmdId) return false;
    if (command.hub_session_id && command.hub_session_id !== hubSessionId) return false;
    const action = command.command;
    if (!action || action.action !== 'send_prompt' || action.expected_turn_id !== expectedTurnId) return false;
    const status = receipt?.status?.trim().toLowerCase();
    if (status !== 'accepted' && status !== 'succeeded') return false;
    const turnId = receipt?.result?.turn?.id;
    return !turnId || turnId === expectedTurnId;
  });
}

export type RemotePromptQueueGuard = {
  shouldSkipPoll?: () => boolean;
  onAuthError?: () => void;
  onRateLimited?: (retryAfterMs?: number) => void;
};

function notifyQueueErrorGuard(
  error: unknown,
  deps: { onAuthError?: () => void; onRateLimited?: (retryAfterMs?: number) => void },
): number | undefined {
  if (!error || typeof error !== 'object') return undefined;
  const status = typeof (error as { status?: unknown }).status === 'number'
    ? (error as { status: number }).status
    : undefined;
  if (status === 401 || status === 403) {
    deps.onAuthError?.();
  } else if (status === 429) {
    const retryAfterMs = typeof (error as { retryAfterMs?: unknown }).retryAfterMs === 'number'
      ? (error as { retryAfterMs: number }).retryAfterMs
      : undefined;
    deps.onRateLimited?.(retryAfterMs);
  }
  return status;
}

export async function executeRemoteQueueRequest(
  path: string,
  scope: RemoteQueueScope,
  body: RemoteQueueActionBody,
  deps: {
    isCurrentScope: () => boolean;
    isScopeValid?: () => boolean;
    onSnapshot: (items: RemoteQueueEntry[]) => void;
    onMutatingChange?: (writing: boolean) => void;
    onBeforeDispatch?: () => void;
    onOutcome?: (outcome: RemoteEnqueueOutcome) => void;
    onAuthError?: () => void;
    onRateLimited?: (retryAfterMs?: number) => void;
    toast: (message: string) => void;
    isEn?: boolean;
    requestJson?: typeof requestRemoteV3Json;
  },
): Promise<boolean> {
  const write = body.action !== 'list';
  if (!path) return false;
  const isScopeValid = deps.isScopeValid ?? deps.isCurrentScope;
  const requestJson = deps.requestJson ?? requestRemoteV3Json;
  if (!write) {
    if (scope.writing || scope.loading || (scope.pendingWrites ?? 0) > 0) return false;
    const revision = scope.revision;
    scope.loading = true;
    try {
      const result = await requestJson<RemoteQueueSnapshot>(
        path,
        { ...body, revision },
        undefined,
        undefined,
        AbortSignal.timeout(18_000),
        false,
      );
      validateQueueSnapshot(result, revision);
      if (deps.isCurrentScope() && !scope.writing && (scope.pendingWrites ?? 0) === 0 && revision === scope.revision && result.items) {
        scope.revision = result.revision;
        deps.onSnapshot(result.items);
      }
      return true;
    } catch (error) {
      if (deps.isCurrentScope()) notifyQueueErrorGuard(error, deps);
      return false;
    } finally {
      scope.loading = false;
    }
  }

  if (!isScopeValid()) return false;
  scope.pendingWrites = (scope.pendingWrites ?? 0) + 1;
  if (!scope.writing) {
    scope.writing = true;
    deps.onMutatingChange?.(true);
  }

  const executeWrite = async (): Promise<boolean> => {
    const hookBody = body as QueueActionBodyWithHook;
    const reportOutcome = (outcome: RemoteEnqueueOutcome) => {
      deps.onOutcome?.(outcome);
      hookBody[ON_OUTCOME]?.(outcome);
    };
    try {
      if (!isScopeValid()) {
        reportOutcome('not_delivered');
        return false;
      }
      const beforeDispatch = deps.onBeforeDispatch ?? hookBody[ON_BEFORE_DISPATCH];
      beforeDispatch?.();
      if (body.action === 'enqueue' && body.id && hookBody[RECONCILE_BEFORE_DISPATCH]) {
        try {
          const refreshed = await requestJson<RemoteQueueSnapshot>(
            path,
            { action: 'list' },
            undefined,
            undefined,
            AbortSignal.timeout(18_000),
            false,
          );
          validateQueueSnapshot(refreshed, undefined);
          if (isScopeValid() && refreshed.items) {
            scope.revision = refreshed.revision;
            deps.onSnapshot(refreshed.items);
            if (refreshed.items.some((item) => item.id === body.id)) {
              reportOutcome('accepted');
              return true;
            }
            const sessionTarget = parseQueueSessionTarget(path);
            if (sessionTarget) {
              const detail = await requestJson<RemoteSessionDetail>(
                sessionTarget.detailPath,
                undefined,
                undefined,
                undefined,
                AbortSignal.timeout(18_000),
                false,
              );
              if (isScopeValid() && hasAcceptedEnqueueReceipt(detail, body.id, sessionTarget.hubSessionId)) {
                reportOutcome('accepted');
                return true;
              }
            }
          }
        } catch (reconcileError) {
          const status = isScopeValid() ? notifyQueueErrorGuard(reconcileError, deps) : undefined;
          if (status === 401 || status === 403 || status === 429) {
            const code = reconcileError instanceof Error ? reconcileError.message : `HTTP_${status}`;
            reportOutcome(status === 429 ? 'indeterminate' : 'not_delivered');
            deps.toast(formatRemoteQueueError(code, deps.isEn));
            return false;
          }
          // Pre-dispatch reconciliation failed; proceed with idempotent enqueue using persisted clientCmdId.
        }
        if (!isScopeValid()) {
          reportOutcome('indeterminate');
          return false;
        }
      }
      const revision = scope.revision;
      try {
        const result = await requestJson<RemoteQueueSnapshot>(
          path,
          { ...body, revision },
          undefined,
          undefined,
          AbortSignal.timeout(18_000),
          true,
        );
        validateQueueSnapshot(result, revision);
        if (isScopeValid() && result.items) {
          scope.revision = result.revision;
          deps.onSnapshot(result.items);
        }
        reportOutcome('accepted');
        return true;
      } catch (error) {
        const status = isScopeValid() ? notifyQueueErrorGuard(error, deps) : undefined;
        const code = error instanceof Error ? error.message : '';
        const outcome = classifyRemoteQueueError(error);
        const isConflict = outcome === 'conflict';
        const isQueueFull = code === 'queue_full';
        const isAuthOrRateLimit = status === 401 || status === 403 || status === 429;
        const isIndeterminate = outcome === 'indeterminate';
        if (!isAuthOrRateLimit && (isConflict || isQueueFull || isIndeterminate) && isScopeValid()) {
          try {
            const refreshed = await requestJson<RemoteQueueSnapshot>(
              path,
              { action: 'list' },
              undefined,
              undefined,
              AbortSignal.timeout(18_000),
              false,
            );
            validateQueueSnapshot(refreshed, undefined);
            if (isScopeValid() && refreshed.items) {
              scope.revision = refreshed.revision;
              deps.onSnapshot(refreshed.items);
              if (isIndeterminate && body.id) {
                const present = refreshed.items.some(item => item.id === body.id);
                if (body.action === 'enqueue' && present) {
                  reportOutcome('accepted');
                  return true;
                }
                const checkRemove = body.action === 'remove' && !present && (revision === undefined || refreshed.revision !== revision);
                const checkDispatch = !present && (body.action === 'enqueue' || (body.action === 'steer' && Boolean(body.turn)));
                if (checkRemove || checkDispatch) {
                  const sessionTarget = parseQueueSessionTarget(path);
                  if (sessionTarget) {
                    const detail = await requestJson<RemoteSessionDetail>(
                      sessionTarget.detailPath,
                      undefined,
                      undefined,
                      undefined,
                      AbortSignal.timeout(18_000),
                      false,
                    );
                    const confirmed = checkRemove
                      ? confirmQueueRemoval(detail, body.id, sessionTarget.hubSessionId)
                      : body.action === 'steer'
                        ? hasAcceptedSteerReceipt(detail, body.id, body.turn!, sessionTarget.hubSessionId)
                        : hasAcceptedEnqueueReceipt(detail, body.id, sessionTarget.hubSessionId);
                    if (isScopeValid() && confirmed) {
                      reportOutcome('accepted');
                      return true;
                    }
                  }
                }
              }
            }
          } catch (reconcileError) {
            if (isScopeValid()) notifyQueueErrorGuard(reconcileError, deps);
            // Refresh failed; fall through to show the write error toast.
          }
        }
        reportOutcome(outcome);
        deps.toast(formatRemoteQueueError(code, deps.isEn));
        return false;
      }
    } finally {
      scope.pendingWrites = Math.max(0, (scope.pendingWrites ?? 1) - 1);
      if (scope.pendingWrites === 0) {
        scope.writing = false;
        deps.onMutatingChange?.(false);
      }
    }
  };

  const prev = scope.writeTail ?? Promise.resolve();
  const run = prev.then(executeWrite, executeWrite);
  scope.writeTail = run.then(() => undefined, () => undefined);
  return run;
}

const defaultInFlightEnqueues = new WeakMap<
  Map<string, QueueRetryEntry>,
  Map<string, Promise<{ ok: boolean; id: string }>>
>();

export function enqueueRemoteQueueDraft(
  draft: RemoteDraft,
  key: string,
  retryMap: Map<string, QueueRetryEntry>,
  submit: (body: RemoteQueueActionBody, onDispatch?: () => void) => Promise<boolean>,
  makeId = makeClientCmdId,
  inFlightMap?: Map<string, Promise<{ ok: boolean; id: string }>>,
  onOutcome?: (outcome: RemoteEnqueueOutcome) => void,
): Promise<{ ok: boolean; id: string }> {
  const command = queueCommand(draft);
  const body = sha256Hex(JSON.stringify(command));
  let activeMap = inFlightMap;
  if (!activeMap) {
    activeMap = defaultInFlightEnqueues.get(retryMap);
    if (!activeMap) {
      activeMap = new Map();
      defaultInFlightEnqueues.set(retryMap, activeMap);
    }
  }
  const inFlightKey = `${key}\0${body}`;
  const existing = activeMap.get(inFlightKey);
  if (existing) return existing;

  let id = '';
  let dispatched = false;
  let reportedOutcome: RemoteEnqueueOutcome | undefined;
  const actionBody: QueueActionBodyWithHook = { action: 'enqueue', id, command };
  const markDispatched = () => {
    if (dispatched) return;
    dispatched = true;
    const pending = retryMap.get(key);
    const matchedPending = pending?.body === body;
    id = matchedPending ? pending!.id : makeId();
    actionBody.id = id;
    if (matchedPending && pending?.hydrated) {
      Object.defineProperty(actionBody, RECONCILE_BEFORE_DISPATCH, { value: true });
    }
    retryMap.set(key, { body, id });
    writeQueueRetryJournalEntry(key, body, id);
  };
  Object.defineProperty(actionBody, ON_BEFORE_DISPATCH, { value: markDispatched });
  Object.defineProperty(actionBody, ON_OUTCOME, {
    value: (outcome: RemoteEnqueueOutcome) => { reportedOutcome = outcome; },
  });
  let run!: Promise<{ ok: boolean; id: string }>;
  run = (async () => {
    try {
      const ok = await submit(actionBody, markDispatched);
      const outcome: RemoteEnqueueOutcome = ok ? 'accepted' : (reportedOutcome ?? 'indeterminate');
      onOutcome?.(outcome);
      if (ok || outcome === 'not_delivered') {
        if (id && retryMap.get(key)?.id === id) retryMap.delete(key);
        if (id) deleteQueueRetryJournalEntry(key, id);
      }
      return { ok, id };
    } finally {
      if (activeMap.get(inFlightKey) === run) activeMap.delete(inFlightKey);
    }
  })();
  activeMap.set(inFlightKey, run);
  return run;
}

export function useRemotePromptQueue(
  endpoint: string, ready: boolean, active: RemoteSessionInfo | null,
  prompts: readonly OptimisticRemotePrompt[], toast: (message: string) => void,
  isEn?: boolean,
  guard?: RemotePromptQueueGuard,
) {
  const path = active ? remoteQueuePath(active) : '';
  const key = path && JSON.stringify([endpoint, path]);
  const scopesByKey = useRef(new Map<string, RemoteQueueScope>());
  const scope = useMemo<RemoteQueueScope>(() => {
    if (!key) return { key: '', revision: undefined, loading: false, writing: false };
    const existing = scopesByKey.current.get(key);
    if (existing) return existing;
    const created: RemoteQueueScope = { key, revision: undefined, loading: false, writing: false };
    scopesByKey.current.set(key, created);
    return created;
  }, [key]);
  const [saved, setSaved] = useState<Record<string, RemoteQueueEntry[]>>({});
  const [, setMutatingVersion] = useState(0);
  const retry = useRef<Map<string, QueueRetryEntry> | null>(null);
  if (!retry.current) {
    const initialRetry = new Map<string, QueueRetryEntry>();
    hydrateRemoteQueueRetryMap(initialRetry, endpoint);
    retry.current = initialRetry;
  }
  const inFlightEnqueue = useRef(new Map<string, Promise<{ ok: boolean; id: string }>>());
  const [files, setFiles] = useState<Record<string, Attachments>>({});
  const current = useRef(scope);
  current.current = scope;
  const activeRef = useRef(active);
  activeRef.current = active;
  const endpointRef = useRef(endpoint);
  endpointRef.current = endpoint;
  const isEnRef = useRef(Boolean(isEn));
  isEnRef.current = Boolean(isEn);
  const guardRef = useRef(guard);
  guardRef.current = guard;
  useEffect(() => {
    setFiles({});
    retry.current!.clear();
    hydrateRemoteQueueRetryMap(retry.current!, endpoint);
    inFlightEnqueue.current.clear();
    scopesByKey.current.clear();
    if (current.current.key) scopesByKey.current.set(current.current.key, current.current);
    setSaved({});
  }, [endpoint]);
  const setAttachments = useCallback((action: SetStateAction<Attachments>, targetOverride?: Target) => {
    if (endpointRef.current !== endpoint) return;
    const targetKey = targetOverride
      ? JSON.stringify([endpoint, remoteQueuePath(targetOverride)])
      : key;
    if (!targetKey) return;
    setFiles(previous => {
      if (endpointRef.current !== endpoint) return previous;
      const items = typeof action === 'function' ? action(previous[targetKey] ?? EMPTY_ATTACHMENTS) : action;
      if (items.length) return { ...previous, [targetKey]: items };
      if (!previous[targetKey]) return previous;
      const next = { ...previous };
      delete next[targetKey];
      return next;
    });
  }, [endpoint, key]);
  const migrateAttachments = useCallback((fromTarget: Target, toTarget: Target) => {
    setFiles(previous => migrateStagedAttachmentsMap(previous, endpoint, fromTarget, toTarget));
  }, [endpoint]);
  const isScopeValid = useCallback(
    () => endpointRef.current === endpoint && scopesByKey.current.get(scope.key) === scope,
    [endpoint, scope],
  );
  const request = useCallback((body: RemoteQueueActionBody, onBeforeDispatch?: () => void) => {
    const isCurrentScope = () =>
      current.current === scope && current.current.key === scope.key && endpointRef.current === endpoint;
    return executeRemoteQueueRequest(path, scope, body, {
      isCurrentScope,
      isScopeValid,
      onSnapshot: (items) => {
        if (!isScopeValid()) return;
        const pending = key ? retry.current?.get(key) : undefined;
        if (pending && items.some((item) => item.id === pending.id)) {
          retry.current?.delete(key);
          deleteQueueRetryJournalEntry(key, pending.id);
        }
        setSaved(previous => (isScopeValid() ? { ...previous, [key]: items } : previous));
      },
      onMutatingChange: () => setMutatingVersion(v => v + 1),
      onBeforeDispatch,
      onAuthError: () => { if (isScopeValid()) guardRef.current?.onAuthError?.(); },
      onRateLimited: (retryAfterMs) => { if (isScopeValid()) guardRef.current?.onRateLimited?.(retryAfterMs); },
      toast: (message) => { if (isScopeValid()) toast(message); },
      isEn: isEnRef.current,
    });
  }, [endpoint, isScopeValid, key, path, scope, toast]);
  const items = key ? (saved[key] ?? EMPTY_ITEMS) : EMPTY_ITEMS;
  const idle = active && canStartQueuedTurn(active, prompts);
  const online = Boolean(active?.online);
  useEffect(() => {
    if (!ready || !path) return;
    const refresh = () => {
      if (document.hidden || guardRef.current?.shouldSkipPoll?.()) return;
      void request({ action: 'list' });
    };
    const onPowerResumed = () => { if (isBrowserOnline()) refresh(); };
    refresh();
    const timer = window.setInterval(refresh, items.length ? 3500 : 18000);
    document.addEventListener('visibilitychange', refresh);
    window.addEventListener('online', refresh);
    window.addEventListener(OSMAT_POWER_RESUMED_EVENT, onPowerResumed);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener('visibilitychange', refresh);
      window.removeEventListener('online', refresh);
      window.removeEventListener(OSMAT_POWER_RESUMED_EVENT, onPowerResumed);
    };
  }, [idle, items.length, online, path, ready, request]);
  const enqueue = useCallback(async (draft: RemoteDraft) => {
    const currentSession = activeRef.current;
    if (
      currentSession &&
      (currentSession.executionState === 'releasing_control' ||
        (currentSession.agent === 'codex' &&
          !currentSession.controlConnected &&
          Boolean(currentSession.desktopActive)))
    ) {
      return false;
    }
    const origin = currentSession
      ? { runnerId: currentSession.runnerId, hubSessionId: currentSession.hubSessionId }
      : null;
    let outcome: RemoteEnqueueOutcome | undefined;
    const { ok, id } = await enqueueRemoteQueueDraft(
      draft, key, retry.current!, request, makeClientCmdId, inFlightEnqueue.current,
      (nextOutcome) => { outcome = nextOutcome; },
    );
    if (outcome && isScopeValid()) recordRemoteEnqueueOutcome(path, outcome);
    if (ok && origin && isScopeValid()) {
      rememberSentImages(origin.runnerId, origin.hubSessionId, id, draft.attachments);
    }
    return ok;
  }, [isScopeValid, key, path, request]);
  const remove = useCallback((id: string) => request({ action: 'remove', id }), [request]);
  const steer = useCallback((id: string, turn: string) => request({ action: 'steer', id, turn }), [request]);
  const attachments = files[key] ?? EMPTY_ATTACHMENTS;
  const busy = (scope.pendingWrites ?? 0) > 0;
  return useMemo(
    () => ({ items, enqueue, busy, attachments, setAttachments, migrateAttachments, remove, steer }),
    [items, enqueue, busy, attachments, setAttachments, migrateAttachments, remove, steer],
  );
}
