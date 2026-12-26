import { useCallback, useEffect, useMemo, useRef, useState, type SetStateAction } from 'react';
import {
  makeClientCmdId,
  requestRemoteV3Json,
  type RemoteSessionDetail,
  type RemoteSessionInfo,
} from '../lib/agenthubRemoteClient';
import { remotePermissionSettings } from '../lib/composerPermissions';
import { isTerminalExecutionState } from '../lib/agenthubSessionTree';
import type { SendRemotePromptOptions } from './useAgentHubActions';
import type { OptimisticRemotePrompt } from './agentHubFsm';
import { rememberSentImages } from './remotePromptImages';
import { isBrowserOnline, OSMAT_POWER_RESUMED_EVENT } from '../utils/experienceContinuity';

export type RemoteDraft = Pick<SendRemotePromptOptions, 'attachments' | 'model' | 'effort' | 'permissionMode'> & { prompt: string };
type Target = Pick<RemoteSessionInfo, 'runnerId' | 'hubSessionId'>;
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
const ON_BEFORE_DISPATCH = Symbol('onBeforeDispatch');
type QueueActionBodyWithHook = RemoteQueueActionBody & { [ON_BEFORE_DISPATCH]?: () => void };
type Attachments = NonNullable<RemoteDraft['attachments']>;
const EMPTY_ITEMS: RemoteQueueEntry[] = [];
const EMPTY_ATTACHMENTS: Attachments = [];
const DETERMINISTIC_QUEUE_ERRORS = new Set([
  'payload_too_large',
  'HTTP_413',
  'queue_full',
  'authentication_required',
]);

function isDeterministicQueueError(code: string): boolean {
  if (DETERMINISTIC_QUEUE_ERRORS.has(code)) return true;
  return /^HTTP_4\d\d$/.test(code) && code !== 'HTTP_408' && code !== 'HTTP_409' && code !== 'HTTP_429';
}

export function remoteQueuePath(target: Target) {
  return `/sessions/${encodeURIComponent(target.runnerId)}/${encodeURIComponent(target.hubSessionId)}/queue`;
}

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
  if (normalized === 'payload_too_large' || normalized === 'HTTP_413') {
    return isEn
      ? 'Attachments exceed size limit. Remove some files and retry.'
      : '附件总量过大，请移除部分附件后重试';
  }
  if (normalized === 'queue_full') {
    return isEn ? 'Queue is full. Handle pending items first.' : '队列已满，请先处理排队消息';
  }
  if (normalized === 'queue_conflict') {
    return isEn ? 'Queue changed. Refresh and retry.' : '队列已变化，请刷新后重试';
  }
  if (normalized === 'authentication_required' || normalized === 'HTTP_401' || normalized === 'HTTP_403') {
    return isEn ? 'Current account cannot manage this queue.' : '当前账号无权管理此队列';
  }
  if (normalized === 'runner_offline' || normalized === 'network_offline' || normalized === 'HTTP_503') {
    return isEn ? 'Workstation offline. Retry once reconnected.' : '工作站离线，恢复连接后可重试';
  }
  if (normalized === 'desktop_active' || normalized === 'desktop_occupied') {
    return isEn ? 'Active on desktop. Release it there and retry.' : '桌面端正在占用此会话，释放后可重试';
  }
  if (normalized === 'host_generation_mismatch' || normalized === 'stale_host_generation') {
    return isEn ? 'Workstation restarted. Retry sending.' : '工作站刚刚重启，请重试';
  }
  if (normalized === 'turn_changed') {
    return isEn ? 'Previous turn ended. Retry sending.' : '原任务已结束，可直接重试发送';
  }
  if (
    normalized === 'session_not_found' ||
    normalized === 'claude_session_not_found' ||
    normalized === 'acp_session_not_found' ||
    normalized === 'antigravity_session_not_found'
  ) {
    return isEn ? 'Remote session not found or closed.' : '远端会话不存在或已关闭';
  }
  if (normalized === 'command_rejected' || normalized === 'invalid_request' || normalized === 'invalid_field') {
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

export async function executeRemoteQueueRequest(
  path: string,
  scope: RemoteQueueScope,
  body: RemoteQueueActionBody,
  deps: {
    isCurrentScope: () => boolean;
    onSnapshot: (items: RemoteQueueEntry[]) => void;
    onMutatingChange?: (writing: boolean) => void;
    onBeforeDispatch?: () => void;
    toast: (message: string) => void;
    isEn?: boolean;
    requestJson?: typeof requestRemoteV3Json;
  },
): Promise<boolean> {
  const write = body.action !== 'list';
  if (!path) return false;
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
    } catch {
      return false;
    } finally {
      scope.loading = false;
    }
  }

  if (!deps.isCurrentScope()) return false;
  scope.pendingWrites = (scope.pendingWrites ?? 0) + 1;
  if (!scope.writing) {
    scope.writing = true;
    deps.onMutatingChange?.(true);
  }

  const executeWrite = async (): Promise<boolean> => {
    try {
      if (!deps.isCurrentScope()) return false;
      const beforeDispatch = deps.onBeforeDispatch ?? (body as QueueActionBodyWithHook)[ON_BEFORE_DISPATCH];
      beforeDispatch?.();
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
        if (deps.isCurrentScope() && result.items) {
          scope.revision = result.revision;
          deps.onSnapshot(result.items);
        }
        return true;
      } catch (error) {
        const code = error instanceof Error ? error.message : '';
        const isConflict = code === 'queue_conflict';
        const isQueueFull = code === 'queue_full';
        const isIndeterminate = !isConflict && !isDeterministicQueueError(code);
        if ((isConflict || isQueueFull || isIndeterminate) && deps.isCurrentScope()) {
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
            if (deps.isCurrentScope() && refreshed.items) {
              scope.revision = refreshed.revision;
              deps.onSnapshot(refreshed.items);
              if (isIndeterminate && body.id) {
                const present = refreshed.items.some(item => item.id === body.id);
                if (body.action === 'enqueue' && present) {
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
                    const accepted = body.action === 'steer'
                      ? hasAcceptedSteerReceipt(detail, body.id, body.turn!, sessionTarget.hubSessionId)
                      : hasAcceptedEnqueueReceipt(detail, body.id, sessionTarget.hubSessionId);
                    if (deps.isCurrentScope() && (checkRemove ? !accepted : accepted)) {
                      return true;
                    }
                  }
                }
              }
            }
          } catch {
            // Refresh failed; fall through to show the write error toast.
          }
        }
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
  Map<string, { body: string; id: string }>,
  Map<string, Promise<{ ok: boolean; id: string }>>
>();

export function enqueueRemoteQueueDraft(
  draft: RemoteDraft,
  key: string,
  retryMap: Map<string, { body: string; id: string }>,
  submit: (body: RemoteQueueActionBody, onDispatch?: () => void) => Promise<boolean>,
  makeId = makeClientCmdId,
  inFlightMap?: Map<string, Promise<{ ok: boolean; id: string }>>,
): Promise<{ ok: boolean; id: string }> {
  const command = queueCommand(draft);
  const body = JSON.stringify(command);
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
  const actionBody: RemoteQueueActionBody = { action: 'enqueue', id, command };
  const markDispatched = () => {
    if (dispatched) return;
    dispatched = true;
    const pending = retryMap.get(key);
    id = pending?.body === body ? pending.id : makeId();
    actionBody.id = id;
    retryMap.set(key, { body, id });
  };
  Object.defineProperty(actionBody, ON_BEFORE_DISPATCH, { value: markDispatched });
  let run!: Promise<{ ok: boolean; id: string }>;
  run = (async () => {
    try {
      const ok = await submit(actionBody, markDispatched);
      if (ok && retryMap.get(key)?.id === id) retryMap.delete(key);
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
) {
  const path = active ? remoteQueuePath(active) : '';
  const key = path && JSON.stringify([endpoint, path]);
  const scope = useMemo<RemoteQueueScope>(() => ({ key, revision: undefined, loading: false, writing: false }), [key]);
  const [saved, setSaved] = useState<{ key: string; items: RemoteQueueEntry[] }>({ key: '', items: [] });
  const [mutating, setMutating] = useState<RemoteQueueScope | null>(null);
  const retry = useRef(new Map<string, { body: string; id: string }>());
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
  useEffect(() => {
    setFiles({});
    retry.current.clear();
    inFlightEnqueue.current.clear();
    setSaved({ key: '', items: [] });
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
  const request = useCallback((body: RemoteQueueActionBody, onBeforeDispatch?: () => void) => executeRemoteQueueRequest(path, scope, body, {
    isCurrentScope: () => current.current === scope,
    onSnapshot: (items) => setSaved({ key, items }),
    onMutatingChange: (writing) => setMutating(previous => writing ? scope : previous === scope ? null : previous),
    onBeforeDispatch,
    toast,
    isEn: isEnRef.current,
  }), [key, path, scope, toast]);
  const items = saved.key === key ? saved.items : EMPTY_ITEMS;
  const idle = active && canStartQueuedTurn(active, prompts);
  const online = Boolean(active?.online);
  useEffect(() => {
    if (!ready || !path) return;
    const refresh = () => { if (!document.hidden) void request({ action: 'list' }); };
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
    const { ok, id } = await enqueueRemoteQueueDraft(draft, key, retry.current, request, makeClientCmdId, inFlightEnqueue.current);
    if (ok) {
      const cur = activeRef.current;
      if (cur && current.current === scope) rememberSentImages(cur.runnerId, cur.hubSessionId, id, draft.attachments);
    }
    return ok;
  }, [key, request, scope]);
  const remove = useCallback((id: string) => request({ action: 'remove', id }), [request]);
  const steer = useCallback((id: string, turn: string) => request({ action: 'steer', id, turn }), [request]);
  const attachments = files[key] ?? EMPTY_ATTACHMENTS;
  const busy = mutating === scope;
  return useMemo(
    () => ({ items, enqueue, busy, attachments, setAttachments, migrateAttachments, remove, steer }),
    [items, enqueue, busy, attachments, setAttachments, migrateAttachments, remove, steer],
  );
}
