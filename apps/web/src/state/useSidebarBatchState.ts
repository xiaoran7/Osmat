/**
 * Cohesive sidebar batch selection & destructive action state (`useSidebarBatchState.ts`).
 * Extracted from `SidebarAgentHubPanel.tsx` so batch selection resolves against the full
 * filtered `model.items` pool, preserves off-page checks on "Select visible", snapshots
 * delete targets, and guards in-flight deletion cleanly.
 * Author: Tanner
 */
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type Dispatch,
  type MouseEvent,
  type RefObject,
  type SetStateAction,
} from 'react';
import {
  resolveBatchSelection,
  sidebarEntryKey,
  type BatchSelectionSummary,
  type Conversation,
} from '../lib/conversationList';
import { triggerTactileFeedback } from '../utils/interactionPhysics';
import type { SidebarArchiveController } from './sidebarArchiveController';

const EMPTY_BATCH_SELECTION: BatchSelectionSummary = {
  selectedItems: [],
  selectedCount: 0,
  localSelectedCount: 0,
  remoteSelectedCount: 0,
  allVisibleSelected: false,
};

export interface UseSidebarBatchStateParams {
  batchMode: boolean;
  setBatchMode: Dispatch<SetStateAction<boolean>>;
  batchSelectedKeys: ReadonlySet<string>;
  setBatchSelectedKeys: Dispatch<SetStateAction<ReadonlySet<string>>>;
  poolItems: readonly Conversation[];
  visibleCount: number;
  visibleItems?: readonly Conversation[];
  archiveControllerRef: RefObject<SidebarArchiveController | null>;
  scopeResetKey: string;
}

export function useSidebarBatchState({
  batchMode,
  setBatchMode,
  batchSelectedKeys,
  setBatchSelectedKeys,
  poolItems,
  visibleCount,
  visibleItems,
  archiveControllerRef,
  scopeResetKey,
}: UseSidebarBatchStateParams) {
  const [batchDeleting, setBatchDeleting] = useState<boolean>(false);
  const batchDeletingRef = useRef<boolean>(false);
  const deleteRunIdRef = useRef<number>(0);
  const consumedPress = useRef(false);

  const resetBatchState = useCallback(() => {
    deleteRunIdRef.current += 1;
    batchDeletingRef.current = false;
    setBatchDeleting(false);
    setBatchSelectedKeys(new Set());
    setBatchMode(false);
  }, [setBatchMode, setBatchSelectedKeys]);

  useEffect(() => {
    deleteRunIdRef.current += 1;
    batchDeletingRef.current = false;
    setBatchDeleting(false);
  }, [scopeResetKey]);

  const batchVisibleItems = useMemo(
    () => (batchMode ? (visibleItems ?? poolItems.slice(0, visibleCount)) : []),
    [batchMode, visibleItems, poolItems, visibleCount],
  );

  const selection = useMemo(
    () => (batchMode
      ? resolveBatchSelection(poolItems, batchVisibleItems, batchSelectedKeys)
      : EMPTY_BATCH_SELECTION),
    [batchMode, poolItems, batchVisibleItems, batchSelectedKeys],
  );

  const toggleBatchMode = useCallback((firstKey?: string) => {
    if (batchDeletingRef.current || batchDeleting) return;
    consumedPress.current = Boolean(firstKey);
    triggerTactileFeedback('tick');
    setBatchMode(Boolean(firstKey));
    setBatchSelectedKeys(new Set(firstKey ? [firstKey] : []));
  }, [batchDeleting, setBatchMode, setBatchSelectedKeys]);

  const toggleBatchKey = useCallback((key: string) => {
    if (batchDeletingRef.current) return;
    setBatchSelectedKeys((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  }, [setBatchSelectedKeys]);

  const toggleAllVisibleBatch = useCallback(() => {
    if (batchDeletingRef.current) return;
    setBatchSelectedKeys((prev) => {
      if (selection.allVisibleSelected) {
        return new Set();
      }
      const next = new Set(prev);
      for (const item of batchVisibleItems) {
        next.add(sidebarEntryKey(item));
      }
      return next;
    });
  }, [selection.allVisibleSelected, batchVisibleItems, setBatchSelectedKeys]);

  const handleApplyBatchArchive = useCallback(async () => {
    if (batchDeletingRef.current) return;
    const picked = selection.selectedItems;
    if (picked.length === 0) return;
    setBatchSelectedKeys(new Set());
    setBatchMode(false);
    await archiveControllerRef.current?.applyBatchArchive(picked);
  }, [archiveControllerRef, selection.selectedItems, setBatchMode, setBatchSelectedKeys]);

  const handleApplyBatchDelete = useCallback(async (snapshot?: readonly Conversation[]) => {
    if (batchDeletingRef.current) return;
    const picked = snapshot ?? selection.selectedItems;
    if (!picked.some((item) => item.kind === 'local')) return;
    const runId = ++deleteRunIdRef.current;
    batchDeletingRef.current = true;
    setBatchDeleting(true);
    try {
      const result = await archiveControllerRef.current?.applyBatchDelete(picked);
      if (!result?.aborted) {
        setBatchSelectedKeys(new Set());
        setBatchMode(false);
      }
    } finally {
      if (deleteRunIdRef.current === runId) {
        batchDeletingRef.current = false;
        setBatchDeleting(false);
      }
    }
  }, [archiveControllerRef, selection.selectedItems, setBatchMode, setBatchSelectedKeys]);

  return {
    batchDeleting,
    batchPressGuard: {
      onPointerDownCapture: () => { consumedPress.current = false; },
      onClickCapture: (event: MouseEvent) => {
        if (!consumedPress.current || event.detail === 0) return;
        consumedPress.current = false;
        event.preventDefault();
        event.stopPropagation();
      },
    },
    selection,
    resetBatchState,
    toggleBatchMode,
    toggleBatchKey,
    toggleAllVisibleBatch,
    handleApplyBatchArchive,
    handleApplyBatchDelete,
  };
}
