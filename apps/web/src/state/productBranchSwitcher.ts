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
import { captureGatewayScopeGuard, type GatewayScopeGuard } from './productGatewaySwitch';
import { applyConfirmedSessionPatch } from './sessionPatchMerge';

export type BranchCompletionDecision = 'discard' | 'merge-only' | 'merge-and-activate';

export async function runGuardedBranchFromEntry(params: {
  sessionId: string;
  entryId: string;
  sessionsRef: MutableRefObject<PersistentChatSession[]>;
  activeSessionIdRef: MutableRefObject<string>;
  selectSessionSeqRef: MutableRefObject<number>;
  gatewayScopeSeqRef: MutableRefObject<number>;
  setSessions: Dispatch<SetStateAction<PersistentChatSession[]>>;
  setActiveSessionId: (id: string) => void;
  setActivePageState: Dispatch<SetStateAction<MainPageId>>;
  pushToast: (message: string) => void;
}): Promise<void> {
  const scopeGuard = captureGatewayScopeGuard(params.gatewayScopeSeqRef);
  const beforeSelectSeq = params.selectSessionSeqRef.current;
  const beforeActiveSessionId = params.activeSessionIdRef.current;
  const source = params.sessionsRef.current.find((s) => s.sessionId === params.sessionId);
  const branched = await branchProductSession(params.sessionId, params.entryId, source, scopeGuard.isCurrent);
  if (!scopeGuard.isCurrent()) return;
  const decision: BranchCompletionDecision =
    params.selectSessionSeqRef.current !== beforeSelectSeq ||
    params.activeSessionIdRef.current !== beforeActiveSessionId ||
    params.activeSessionIdRef.current !== params.sessionId
      ? 'merge-only'
      : 'merge-and-activate';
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
  captureGatewayScopeGuard?: () => GatewayScopeGuard;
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
    const scopeGuard = hooks?.captureGatewayScopeGuard
      ? hooks.captureGatewayScopeGuard()
      : captureGatewayScopeGuard();
    const save = async () => {
      if (!scopeGuard.isCurrent()) return;
      const updated = await updateProductSession(sid, { activeLeafId: leaf }).catch(() => null);
      if (!scopeGuard.isCurrent()) return;
      if (!updated || updated.sessionId !== sid || updated.activeLeafId !== leaf) {
        pushToast(getActiveStoreMessages().toastBranchSwitchFailed);
        return;
      }
      clearSessionRunUsage(sid);
      setSessions((prev) => applyConfirmedSessionPatch(prev, sid, updated, { fields: { activeLeafId: leaf }, syncTodos: true }));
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
