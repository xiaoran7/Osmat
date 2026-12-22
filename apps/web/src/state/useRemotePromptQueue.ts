import { useCallback, useEffect, useMemo, useRef, useState, type SetStateAction } from 'react';
import { makeClientCmdId, requestRemoteV3Json, type RemoteSessionInfo } from '../lib/agenthubRemoteClient';
import { remotePermissionSettings } from '../lib/composerPermissions';
import { isTerminalExecutionState } from '../lib/agenthubSessionTree';
import type { SendRemotePromptOptions } from './useAgentHubActions';
import type { OptimisticRemotePrompt } from './agentHubFsm';
import { rememberSentImages } from './remotePromptImages';

export type RemoteDraft = Pick<SendRemotePromptOptions, 'attachments' | 'model' | 'effort' | 'permissionMode'> & { prompt: string };
type Target = Pick<RemoteSessionInfo, 'runnerId' | 'hubSessionId'>;
type Entry = {
  id: string; state: 'waiting' | 'sending' | 'failed'; error?: string;
  command: { text: string; attachments?: RemoteDraft['attachments'] };
};
type Snapshot = { revision: string; items?: Entry[] };
type Attachments = NonNullable<RemoteDraft['attachments']>;
const EMPTY_ITEMS: Entry[] = [];
const EMPTY_ATTACHMENTS: Attachments = [];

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

export function useRemotePromptQueue(
  endpoint: string, ready: boolean, active: RemoteSessionInfo | null,
  prompts: readonly OptimisticRemotePrompt[], toast: (message: string) => void,
) {
  const path = active ? remoteQueuePath(active) : '';
  const key = path && JSON.stringify([endpoint, path]);
  const scope = useMemo(() => ({ key, revision: undefined as string | undefined, loading: false, writing: false }), [key]);
  const [saved, setSaved] = useState<{ key: string; items: Entry[] }>({ key: '', items: [] });
  const [mutating, setMutating] = useState('');
  const retry = useRef(new Map<string, { body: string; id: string }>());
  const [files, setFiles] = useState<Record<string, Attachments>>({});
  const current = useRef(scope);
  current.current = scope;
  const activeRef = useRef(active);
  activeRef.current = active;
  useEffect(() => {
    setFiles({});
    retry.current.clear();
    setSaved({ key: '', items: [] });
  }, [endpoint]);
  const setAttachments = useCallback((action: SetStateAction<Attachments>) => {
    if (!key) return;
    setFiles(previous => {
      const items = typeof action === 'function' ? action(previous[key] ?? EMPTY_ATTACHMENTS) : action;
      if (items.length) return { ...previous, [key]: items };
      if (!previous[key]) return previous;
      const next = { ...previous };
      delete next[key];
      return next;
    });
  }, [key]);
  const migrateAttachments = useCallback((fromTarget: Target, toTarget: Target) => {
    setFiles(previous => migrateStagedAttachmentsMap(previous, endpoint, fromTarget, toTarget));
  }, [endpoint]);
  const request = useCallback(async (body: { action: string; id?: string; command?: unknown; turn?: string }) => {
    const write = body.action !== 'list';
    if (!path || scope.writing || (!write && scope.loading)) return false;
    const revision = scope.revision;
    if (write) {
      scope.writing = true;
      setMutating(key);
    } else scope.loading = true;
    try {
      const result = await requestRemoteV3Json<Snapshot>(path, { ...body, revision }, undefined, undefined, AbortSignal.timeout(18_000));
      if (typeof result.revision !== 'string' || (result.revision !== revision && !Array.isArray(result.items))) {
        throw new Error('invalid_queue_response');
      }
      if (current.current === scope && (write || (!scope.writing && revision === scope.revision)) && result.items) {
        scope.revision = result.revision;
        setSaved({ key, items: result.items });
      }
      return true;
    } catch (error) {
      if (write) {
        const code = error instanceof Error ? error.message : '';
        toast(code === 'payload_too_large' || code === 'HTTP_413' ? '附件总量过大，请移除部分附件后重试'
          : code === 'queue_full' ? '队列已满，请先处理排队消息' : code === 'queue_conflict' ? '队列已变化，请刷新后重试'
          : code === 'authentication_required' ? '当前账号无权管理此队列' : '未能确认队列变更，请检查连接后重试');
      }
      return false;
    } finally {
      if (write) {
        scope.writing = false;
        setMutating(previous => previous === key ? '' : previous);
      } else scope.loading = false;
    }
  }, [key, path, scope, toast]);
  const items = saved.key === key ? saved.items : EMPTY_ITEMS;
  const idle = active && canStartQueuedTurn(active, prompts);
  useEffect(() => {
    if (!ready || !path) return;
    const refresh = () => { if (!document.hidden) void request({ action: 'list' }); };
    refresh();
    const timer = window.setInterval(refresh, items.length ? 3500 : 18000);
    document.addEventListener('visibilitychange', refresh);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener('visibilitychange', refresh);
    };
  }, [idle, items.length, path, ready, request]);
  const enqueue = useCallback(async (draft: RemoteDraft) => {
    const command = queueCommand(draft);
    const body = JSON.stringify(command);
    const pending = retry.current.get(key);
    const id = pending?.body === body ? pending.id : makeClientCmdId();
    retry.current.set(key, { body, id });
    const ok = await request({ action: 'enqueue', id, command });
    if (ok) {
      retry.current.delete(key);
      const cur = activeRef.current;
      if (cur && current.current === scope) rememberSentImages(cur.runnerId, cur.hubSessionId, id, draft.attachments);
    }
    return ok;
  }, [key, request, scope]);
  const remove = useCallback((id: string) => request({ action: 'remove', id }), [request]);
  const steer = useCallback((id: string, turn: string) => request({ action: 'steer', id, turn }), [request]);
  const attachments = files[key] ?? EMPTY_ATTACHMENTS;
  const busy = mutating === key;
  return useMemo(
    () => ({ items, enqueue, busy, attachments, setAttachments, migrateAttachments, remove, steer }),
    [items, enqueue, busy, attachments, setAttachments, migrateAttachments, remove, steer],
  );
}
