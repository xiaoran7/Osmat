/**
 * Osmat — Regenerate, Inline Edit & Retry Branch Actions (`productRunBranchActions.ts`).
 * Split from `productRunActions.ts` to keep every file well below the 800-line gate.
 * Author: Tanner
 */
import { useCallback, useRef, type MutableRefObject } from 'react';
import {
  resolveBranchParentIdForEntry,
  type PersistentChatSession,
  type SessionTreeEntry,
  type WireDocumentAttachment,
  type WireImageAttachment,
} from '@osmat/protocol';
import { getActiveStoreMessages, resolveActiveLocale } from '../i18n/storeToastMessages';
import { estimateBase64DecodedBytes } from '../lib/composerSubmitPreflight';
import { needsDocumentSubmitPreflight, resolveDocumentsForSubmit, type DocumentSubmitModelLike } from '../lib/documentSubmitPreflight';
import type { ActiveStreamingRun, ConnectionRuntimeMode } from '../types/product';
import { getSessionActiveBranchEntries } from './productSessionTree';

export interface SendPromptOptions {
  alreadyExpanded?: boolean;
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
  runEpochRef: MutableRefObject<number>;
  resolveDocumentModel: (session: PersistentChatSession, overrideId?: string) => DocumentSubmitModelLike | undefined;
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
    runEpochRef,
    resolveDocumentModel,
  } = deps;

  const extracting = useRef<{ sid: string; epoch: number } | null>(null);
  const sendBranch = useCallback(async (
    session: PersistentChatSession, text: string, opts: Omit<SendPromptOptions, 'onAccepted'>,
  ): Promise<boolean> => {
    const sid = session.sessionId;
    const documents = opts.documents;
    if (documents?.length) {
      const activeModel = resolveDocumentModel(session, opts.modelId);
      if (needsDocumentSubmitPreflight(documents, activeModel)) {
        const epoch = runEpochRef.current;
        if (extracting.current?.sid === sid && extracting.current.epoch === epoch) return false;
        const request = { sid, epoch };
        extracting.current = request;
        try {
          const result = await resolveDocumentsForSubmit({
            documents: documents.map((doc, i) => ({
              ...doc, id: sid + '-doc-' + i, name: doc.name || 'document.pdf',
              sizeBytes: estimateBase64DecodedBytes(doc.dataBase64),
            })),
            activeModel, connectionMode, isEn: resolveActiveLocale() === 'en',
          });
          if (extracting.current !== request || epoch !== runEpochRef.current || sid !== activeSessionIdRef.current
            || startingRunRef.current || streamingRunRef.current) return false;
          if (!result.ok) {
            pushToast(result.errorMessage);
            return false;
          }
          opts = { ...opts, documents: result.documents };
        } finally {
          if (extracting.current === request) extracting.current = null;
        }
      }
    }
    return dispatchPromptAndWaitForAcceptance(sendPromptRef.current, text, sid, opts);
  }, [activeSessionIdRef, connectionMode, pushToast, resolveDocumentModel, runEpochRef, sendPromptRef, startingRunRef, streamingRunRef]);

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
    return sendBranch(sess, userEntry.content ?? '', {
      ...(userEntry.images && userEntry.images.length > 0 ? { images: userEntry.images } : {}),
      ...(userEntry.documents && userEntry.documents.length > 0 ? { documents: userEntry.documents } : {}),
      alreadyExpanded: true,
      ...(overrideModelId ? { modelId: overrideModelId, persistModel: false } : {}),
      ...branchOpts,
    });
  }, [activeSessionIdRef, connectionMode, pushToast, sendBranch, sessionsRef, startingRunRef, streamingRunRef]);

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
    return sendBranch(sess, clean, {
      ...(target.images && target.images.length > 0 ? { images: target.images } : {}),
      ...(target.documents && target.documents.length > 0 ? { documents: target.documents } : {}),
      alreadyExpanded: clean === (target.content ?? '').trim(),
      ...branchOpts,
    });
  }, [activeSessionIdRef, connectionMode, pushToast, sendBranch, sessionsRef, startingRunRef, streamingRunRef]);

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
        return sendBranch(sess, e.content ?? '', {
          ...(e.images && e.images.length > 0 ? { images: e.images } : {}),
          ...(e.documents && e.documents.length > 0 ? { documents: e.documents } : {}),
          alreadyExpanded: true,
          ...branchOpts,
        });
      }
    }
    return false;
  }, [activeSessionIdRef, connectionMode, pushToast, sendBranch, sessionsRef, startingRunRef, streamingRunRef]);

  return { regenerateFromEntry, editUserEntryAndRerun, retryLastTurn };
}
