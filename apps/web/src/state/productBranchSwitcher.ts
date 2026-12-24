/**
 * Serialized branch-leaf switcher for Osmat product sessions (`productBranchSwitcher.ts`).
 * - Syncs server-projected branch `todos` and clears stale `compiledPrompt` immediately on switch.
 * Author: Tanner
 */
import type { Dispatch, MutableRefObject, SetStateAction } from 'react';
import type { CompiledSystemPrompt, PersistentChatSession } from '@osmat/protocol';
import { clearSessionRunUsage } from './ephemeralStores';
import { updateProductSession } from './productApiClient';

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
        pushToast('切换分支失败，请重试');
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
