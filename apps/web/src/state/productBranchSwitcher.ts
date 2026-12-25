/**
 * Serialized branch-leaf switcher for Osmat product sessions (`productBranchSwitcher.ts`).
 * - Syncs server-projected branch `todos` and clears stale `compiledPrompt` immediately on switch.
 * Author: Tanner
 */
import type { Dispatch, MutableRefObject, SetStateAction } from 'react';
import type { CompiledSystemPrompt, PersistentChatSession } from '@osmat/protocol';
import { getActiveStoreMessages } from '../i18n/storeToastMessages';
import type { MainPageId } from '../types/product';
import { clearSessionRunUsage } from './ephemeralStores';
import { branchProductSession, sortSessionsList, updateProductSession } from './productApiClient';

export interface BranchGatewayScopeSnapshot {
  gatewaySeq: number;
  scopeKey: string;
  scopeEpoch: number;
  gatewayBaseUrl: string;
  selectSeq: number;
  activeSessionId: string;
}

export type BranchCompletionDecision = 'discard' | 'merge-only' | 'merge-and-activate';

export function evaluateBranchCompletion(
  before: BranchGatewayScopeSnapshot,
  after: BranchGatewayScopeSnapshot,
  sourceSessionId: string,
): BranchCompletionDecision {
  if (
    after.gatewaySeq !== before.gatewaySeq ||
    after.scopeKey !== before.scopeKey ||
    after.scopeEpoch !== before.scopeEpoch ||
    after.gatewayBaseUrl !== before.gatewayBaseUrl
  ) {
    return 'discard';
  }
  if (
    after.selectSeq !== before.selectSeq ||
    after.activeSessionId !== before.activeSessionId ||
    after.activeSessionId !== sourceSessionId
  ) {
    return 'merge-only';
  }
  return 'merge-and-activate';
}

export async function runGuardedBranchFromEntry(params: {
  sessionId: string;
  entryId: string;
  sessionsRef: MutableRefObject<PersistentChatSession[]>;
  activeSessionIdRef: MutableRefObject<string>;
  selectSessionSeqRef: MutableRefObject<number>;
  gatewayScopeSeqRef: MutableRefObject<number>;
  captureGatewayScope: () => Pick<BranchGatewayScopeSnapshot, 'scopeKey' | 'scopeEpoch' | 'gatewayBaseUrl'>;
  setSessions: Dispatch<SetStateAction<PersistentChatSession[]>>;
  setActiveSessionId: (id: string) => void;
  setActivePageState: Dispatch<SetStateAction<MainPageId>>;
  pushToast: (message: string) => void;
}): Promise<void> {
  const readSnapshot = (): BranchGatewayScopeSnapshot => ({
    gatewaySeq: params.gatewayScopeSeqRef.current,
    ...params.captureGatewayScope(),
    selectSeq: params.selectSessionSeqRef.current,
    activeSessionId: params.activeSessionIdRef.current,
  });
  const before = readSnapshot();
  const source = params.sessionsRef.current.find((s) => s.sessionId === params.sessionId);
  const branched = await branchProductSession(params.sessionId, params.entryId, source);
  const decision = evaluateBranchCompletion(before, readSnapshot(), params.sessionId);
  if (decision === 'discard') return;
  if (!branched) {
    params.pushToast(getActiveStoreMessages().toastBranchCreateFailed);
    return;
  }
  params.setSessions((prev) =>
    sortSessionsList([branched, ...prev.filter((s) => s.sessionId !== branched.sessionId)]),
  );
  if (decision === 'merge-and-activate') {
    params.setActiveSessionId(branched.sessionId);
    params.setActivePageState('chat');
  }
  params.pushToast(getActiveStoreMessages().toastBranchCreated);
}

export interface BranchSwitcherHooks {
  activeSessionIdRef?: MutableRefObject<string>;
  setCompiledPrompt?: Dispatch<SetStateAction<CompiledSystemPrompt | null>>;
  refreshCompiledPrompt?: (invalidate?: boolean, overrideLeafId?: string | null) => Promise<void> | void;
}

// Serialize PATCH requests for each session so the last selection also wins on the server.
export function createBranchSwitcher(
  setSessions: Dispatch<SetStateAction<PersistentChatSession[]>>,
  pushToast: (message: string) => void,
  hooks?: BranchSwitcherHooks,
) {
  const pending = new Map<string, Promise<void>>();
  return async (sessionId: string, leafId: string) => {
    const sid = sessionId.trim(), leaf = leafId.trim();
    if (!sid || !leaf) return;
    const save = async () => {
      const updated = await updateProductSession(sid, { activeLeafId: leaf }).catch(() => null);
      if (!updated || updated.sessionId !== sid || updated.activeLeafId !== leaf) {
        pushToast(getActiveStoreMessages().toastBranchSwitchFailed);
        return;
      }
      clearSessionRunUsage(sid);
      setSessions((prev) =>
        prev.map((s) =>
          s.sessionId === sid
            ? { ...s, activeLeafId: leaf, ...(Array.isArray(updated.todos) ? { todos: updated.todos } : {}) }
            : s,
        ),
      );
      if (!hooks?.activeSessionIdRef || hooks.activeSessionIdRef.current === sid) {
        hooks?.setCompiledPrompt?.(null);
        void hooks?.refreshCompiledPrompt?.(false, leaf);
      }
    };
    const previous = pending.get(sid);
    const request = previous ? previous.then(save) : save();
    pending.set(sid, request);
    await request;
    if (pending.get(sid) === request) pending.delete(sid);
  };
}
