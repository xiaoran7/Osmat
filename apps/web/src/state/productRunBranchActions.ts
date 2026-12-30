/**
 * Osmat — Regenerate, Inline Edit & Retry Branch Actions (`productRunBranchActions.ts`).
 * Split from `productRunActions.ts` to keep every file well below the 800-line gate.
 * Author: Tanner
 */
import { useCallback, type MutableRefObject } from 'react';
import {
  resolveBranchParentIdForEntry,
  type PersistentChatSession,
  type SessionTreeEntry,
  type WireDocumentAttachment,
  type WireImageAttachment,
} from '@osmat/protocol';
import { getActiveStoreMessages } from '../i18n/storeToastMessages';
import type { ActiveStreamingRun, ConnectionRuntimeMode } from '../types/product';
import { getSessionActiveBranchEntries } from './productSessionTree';

export interface SendPromptOptions {
  queuedId?: string;
  images?: WireImageAttachment[];
  documents?: WireDocumentAttachment[];
  truncateBeforeEntryId?: string;
  branchParentId?: string | null;
  modelId?: string;
  persistModel?: boolean;
  onAccepted?: () => void;
}

export type SendPromptFn = (
  overrideText?: string,
  targetSessionId?: string,
  opts?: SendPromptOptions,
) => Promise<boolean>;

export interface ProductRunBranchActionsDeps {
  connectionMode: ConnectionRuntimeMode;
  activeSessionIdRef: MutableRefObject<string>;
  sessionsRef: MutableRefObject<PersistentChatSession[]>;
  streamingRunRef: MutableRefObject<ActiveStreamingRun | null>;
  startingRunRef: MutableRefObject<boolean>;
  sendPromptRef: MutableRefObject<SendPromptFn>;
  pushToast: (message: string, actionLabel?: string, onAction?: () => void) => void;
}

export function dispatchPromptAndWaitForAcceptance(
  sendPromptFn: SendPromptFn,
  text: string,
  sid: string,
  opts: Omit<SendPromptOptions, 'onAccepted'>,
): Promise<boolean> {
  return new Promise<boolean>((resolve) => {
    let settled = false;
    const finish = (accepted: boolean) => {
      if (settled) return;
      settled = true;
      resolve(accepted);
    };
    try {
      Promise.resolve(
        sendPromptFn(text, sid, {
          ...opts,
          onAccepted: () => finish(true),
        }),
      ).then(
        (result) => finish(result === true),
        () => finish(false),
      );
    } catch {
      finish(false);
    }
  });
}

export function useProductRunBranchActions(deps: ProductRunBranchActionsDeps) {
  const {
    connectionMode,
    activeSessionIdRef,
    sessionsRef,
    streamingRunRef,
    startingRunRef,
    sendPromptRef,
    pushToast,
  } = deps;

  const regenerateFromEntry = useCallback(async (
    assistantEntryId: string,
    opts?: { modelId?: string },
  ): Promise<boolean> => {
    const sid = activeSessionIdRef.current;
    if (!sid) return false;
    if (streamingRunRef.current || startingRunRef.current) {
      pushToast(getActiveStoreMessages().toastRunAlreadyActive);
      return false;
    }
    const sess = sessionsRef.current.find((s) => s.sessionId === sid);
    if (!sess) return false;
    const branch = getSessionActiveBranchEntries(sess.entries, sess.activeLeafId);
    const idx = branch.findIndex((e) => e.id === assistantEntryId);
    if (idx === -1) return false;
    let userEntry: SessionTreeEntry | null = null;
    for (let i = idx; i >= 0; i -= 1) {
      if (branch[i]?.kind === 'user') { userEntry = branch[i]!; break; }
    }
    if (!userEntry) return false;
    const branchOpts = connectionMode === 'server-hub'
      ? { branchParentId: resolveBranchParentIdForEntry(sess.entries, userEntry.id, sess.activeLeafId) }
      : { truncateBeforeEntryId: userEntry.id };
    const overrideModelId = opts?.modelId?.trim() || undefined;
    return dispatchPromptAndWaitForAcceptance(sendPromptRef.current, userEntry.content ?? '', sid, {
      ...(userEntry.images && userEntry.images.length > 0 ? { images: userEntry.images } : {}),
      ...(userEntry.documents && userEntry.documents.length > 0 ? { documents: userEntry.documents } : {}),
      ...(overrideModelId ? { modelId: overrideModelId, persistModel: false } : {}),
      ...branchOpts,
    });
  }, [activeSessionIdRef, connectionMode, pushToast, sendPromptRef, sessionsRef, startingRunRef, streamingRunRef]);

  const editUserEntryAndRerun = useCallback(async (userEntryId: string, nextText: string): Promise<boolean> => {
    const clean = nextText.trim();
    const sid = activeSessionIdRef.current;
    if (!clean || !sid) return false;
    if (streamingRunRef.current || startingRunRef.current) {
      pushToast(getActiveStoreMessages().toastRunAlreadyActive);
      return false;
    }
    const sess = sessionsRef.current.find((s) => s.sessionId === sid);
    const target = sess?.entries.find((e) => e.id === userEntryId && e.kind === 'user');
    if (!sess || !target) return false;
    const branchOpts = connectionMode === 'server-hub'
      ? { branchParentId: resolveBranchParentIdForEntry(sess.entries, target.id, sess.activeLeafId) }
      : { truncateBeforeEntryId: target.id };
    return dispatchPromptAndWaitForAcceptance(sendPromptRef.current, clean, sid, {
      ...(target.images && target.images.length > 0 ? { images: target.images } : {}),
      ...(target.documents && target.documents.length > 0 ? { documents: target.documents } : {}),
      ...branchOpts,
    });
  }, [activeSessionIdRef, connectionMode, pushToast, sendPromptRef, sessionsRef, startingRunRef, streamingRunRef]);

  const retryLastTurn = useCallback(async (): Promise<boolean> => {
    const sid = activeSessionIdRef.current;
    if (!sid) return false;
    if (streamingRunRef.current || startingRunRef.current) {
      pushToast(getActiveStoreMessages().toastRunAlreadyActive);
      return false;
    }
    const sess = sessionsRef.current.find((s) => s.sessionId === sid);
    if (!sess) return false;
    const branch = getSessionActiveBranchEntries(sess.entries, sess.activeLeafId);
    for (let i = branch.length - 1; i >= 0; i -= 1) {
      const e = branch[i];
      if (e?.kind === 'user') {
        const branchOpts = connectionMode === 'server-hub'
          ? { branchParentId: resolveBranchParentIdForEntry(sess.entries, e.id, sess.activeLeafId) }
          : { truncateBeforeEntryId: e.id };
        return dispatchPromptAndWaitForAcceptance(sendPromptRef.current, e.content ?? '', sid, {
          ...(e.images && e.images.length > 0 ? { images: e.images } : {}),
          ...(e.documents && e.documents.length > 0 ? { documents: e.documents } : {}),
          ...branchOpts,
        });
      }
    }
    return false;
  }, [activeSessionIdRef, connectionMode, pushToast, sendPromptRef, sessionsRef, startingRunRef, streamingRunRef]);

  return { regenerateFromEntry, editUserEntryAndRerun, retryLastTurn };
}
