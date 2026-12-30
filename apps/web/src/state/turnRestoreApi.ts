/**
 * Osmat — Turn-Scoped Checkpoint Preview & Batch Restore API + Store Hook (`turnRestoreApi.ts`).
 * Extracted from `productApiClient.ts` / `useProductStore.ts` to keep every file well below 800 lines.
 * Author: Tanner
 */
import { useCallback, type Dispatch, type MutableRefObject, type SetStateAction } from 'react';
import type {
  CompiledSystemPrompt,
  FileCheckpointRecord,
  PersistentChatSession,
  TurnRestoreMode,
  TurnRestoreRequest,
  TurnRestoreResponse,
} from '@osmat/protocol';
import { getActiveStoreMessages } from '../i18n/storeToastMessages';
import type { ActiveStreamingRun } from '../types/product';
import { clearSessionRunUsage } from './ephemeralStores';
import { getActiveConnectionInfo, resolveHubApiUrl } from './productApiClient';
import { fetchWithLoopbackTokenRetry } from './productSseReplayRecovery';
import { captureGatewayScopeGuard } from './productGatewaySwitch';

export async function requestTurnRestore(
  sessionId: string,
  turnId: string,
  req: TurnRestoreRequest,
  signal?: AbortSignal,
): Promise<TurnRestoreResponse> {
  const mode = req.mode;
  const preview = req.preview === true;
  if (getActiveConnectionInfo().mode !== 'server-hub') {
    return {
      ok: false,
      preview,
      mode,
      sessionId,
      turnId,
      affectedFiles: [],
      checkpointIds: [],
      conflicts: [],
      error: 'unsupported_mode',
      message: getActiveStoreMessages().turnRestoreRequiresServerHub,
    };
  }
  const url = resolveHubApiUrl(`/v1/sessions/${encodeURIComponent(sessionId)}/turns/${encodeURIComponent(turnId)}/restore`);
  try {
    const res = await fetchWithLoopbackTokenRetry(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        mode,
        preview,
        ...(req.previewToken ? { previewToken: req.previewToken } : {}),
      }),
      ...(signal ? { signal } : {}),
    });
    const data = (await res.json().catch(() => null)) as TurnRestoreResponse | null;
    if (data && typeof data === 'object' && typeof data.ok === 'boolean') {
      return data;
    }
    return {
      ok: false,
      preview,
      mode,
      sessionId,
      turnId,
      affectedFiles: [],
      checkpointIds: [],
      conflicts: [],
      error: `http_${res.status}`,
      message: res.statusText || getActiveStoreMessages().turnRestoreRequestFailed,
    };
  } catch (err) {
    return {
      ok: false,
      preview,
      mode,
      sessionId,
      turnId,
      affectedFiles: [],
      checkpointIds: [],
      conflicts: [],
      error: signal?.aborted ? 'aborted' : 'network_error',
      message: err instanceof Error ? err.message : String(err),
    };
  }
}

export interface TurnRestoreActionsDeps {
  gatewayScopeSeqRef: MutableRefObject<number>;
  streamingRunRef: MutableRefObject<ActiveStreamingRun | null>;
  activeSessionIdRef?: MutableRefObject<string>;
  setSessions: Dispatch<SetStateAction<PersistentChatSession[]>>;
  setCheckpoints: Dispatch<SetStateAction<FileCheckpointRecord[]>>;
  setCompiledPrompt?: Dispatch<SetStateAction<CompiledSystemPrompt | null>>;
  refreshCompiledPromptRef?: MutableRefObject<(invalidate?: boolean, overrideLeafId?: string | null) => Promise<void>>;
  pushToast: (message: string, actionLabel?: string, onAction?: () => void) => void;
}

export function useTurnRestoreActions(deps: TurnRestoreActionsDeps) {
  const {
    gatewayScopeSeqRef, streamingRunRef, activeSessionIdRef, setSessions, setCheckpoints,
    setCompiledPrompt, refreshCompiledPromptRef, pushToast,
  } = deps;

  const previewTurnRestore = useCallback(
    async (
      sessionId: string,
      turnId: string,
      mode: TurnRestoreMode = 'both',
      signal?: AbortSignal,
    ): Promise<TurnRestoreResponse> => requestTurnRestore(sessionId, turnId, { mode, preview: true }, signal),
    [],
  );

  const restoreTurn = useCallback(
    async (
      sessionId: string,
      turnId: string,
      mode: TurnRestoreMode,
      previewToken?: string,
    ): Promise<TurnRestoreResponse> => {
      if (streamingRunRef.current?.sessionId === sessionId) {
        const msg = getActiveStoreMessages().toastRunAlreadyActive;
        pushToast(msg);
        return {
          ok: false,
          preview: false,
          mode,
          sessionId,
          turnId,
          affectedFiles: [],
          checkpointIds: [],
          conflicts: [],
          error: 'run_active',
          message: msg,
        };
      }
      const scopeGuard = captureGatewayScopeGuard(gatewayScopeSeqRef);
      const res = await requestTurnRestore(sessionId, turnId, {
        mode,
        preview: false,
        ...(previewToken ? { previewToken } : {}),
      });
      if (!scopeGuard.isCurrent()) return res;

      if (Array.isArray(res.checkpoints)) {
        const bySession = res.checkpoints;
        setCheckpoints((prev) => [
          ...bySession,
          ...prev.filter((cp) => cp.sessionId !== sessionId),
        ]);
      }
      if (res.session) {
        const nextSession = res.session;
        setSessions((prev) => prev.map((s) => (s.sessionId === nextSession.sessionId ? nextSession : s)));
      }
      if (!res.ok) {
        pushToast(res.message ?? res.error ?? getActiveStoreMessages().toastRollbackFailed);
        return res;
      }
      if (res.session && mode !== 'files') {
        clearSessionRunUsage(sessionId);
        if (!activeSessionIdRef || activeSessionIdRef.current === sessionId) {
          setCompiledPrompt?.(null);
          void refreshCompiledPromptRef?.current(false, res.session.activeLeafId);
        }
      }
      const messages = getActiveStoreMessages();
      const count = res.rolledBackIds?.length ?? 0;
      const summary = mode === 'conversation'
        ? messages.toastTurnRestoredConversation
        : mode === 'files'
          ? messages.toastTurnRestoredFiles(count)
          : messages.toastTurnRestoredBoth(count);
      pushToast(summary);
      return res;
    },
    [activeSessionIdRef, gatewayScopeSeqRef, pushToast, refreshCompiledPromptRef, setCheckpoints, setCompiledPrompt, setSessions, streamingRunRef],
  );

  return { previewTurnRestore, restoreTurn };
}
