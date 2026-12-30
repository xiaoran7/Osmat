/**
 * Pure module-scoped state for `AgentHubComposerDock` quote trays, active dock handoff,
 * and in-flight submit tracking (`remoteComposerDockState.ts`).
 * Extracted from `AgentHubComposerDock.tsx` so non-UI modules like `remoteCandidateConnect.ts`
 * can read/migrate quote and handoff state without pulling composer UI chunks into `App.js`.
 * Author: Tanner
 */
import type { OptimisticRemoteAttachment } from './agentHubFsm';
import type { QuotedSnippet } from '../types/product';
import { registerPlatformTenantCacheResetHook } from '../lib/platformCacheReset';

export interface ActiveComposerDockHandle {
  flush: () => void;
  markMigrated: () => void;
  syncAcceptedSubmit: (originalDraft: string, submittedQuoteIds: ReadonlySet<string> | null) => void;
  restoreRejectedSubmit: (originalDraft: string) => void;
  appendQueuedDraft: (text: string, attachments?: OptimisticRemoteAttachment[]) => boolean;
  addQuote: (label: string, text: string) => void;
}

export interface ComposerDraftHandoff {
  flush: () => void;
  markMigrated: () => void;
  clearIfMatches?: (
    submittedText: string,
    expectedScopeKey: string,
    submittedAttachments?: readonly OptimisticRemoteAttachment[],
    attemptId?: string,
  ) => void;
  addQuote?: (label: string, text: string) => void;
}

const MAX_REMOTE_QUOTE_SCOPES = 24;

export const remoteQuotesByScope = new Map<string, QuotedSnippet[]>();
export const activeDockByScope = new Map<string, ActiveComposerDockHandle>();
export const inFlightSubmitScopes = new Set<string>();
export const inFlightSubmittedDraftByScope = new Map<string, string>();

export function getActiveComposerDockHandoff(
  scopeKey: string,
): Pick<ComposerDraftHandoff, 'flush' | 'markMigrated'> | null {
  const handle = activeDockByScope.get(scopeKey);
  return handle ? { flush: handle.flush, markMigrated: handle.markMigrated } : null;
}

export function readRemoteSessionQuotes(scopeKey: string): QuotedSnippet[] {
  return remoteQuotesByScope.get(scopeKey) ?? [];
}

export function writeRemoteSessionQuotes(scopeKey: string, next: QuotedSnippet[]): void {
  if (next.length === 0) {
    remoteQuotesByScope.delete(scopeKey);
    return;
  }
  if (!remoteQuotesByScope.has(scopeKey) && remoteQuotesByScope.size >= MAX_REMOTE_QUOTE_SCOPES) {
    const oldestKey = remoteQuotesByScope.keys().next().value;
    if (oldestKey !== undefined) remoteQuotesByScope.delete(oldestKey);
  }
  remoteQuotesByScope.set(scopeKey, next);
}

export function migrateRemoteSessionQuotes(
  fromScopeKey: string,
  toScopeKey: string,
  overwriteIfPresent = false,
): boolean {
  if (!fromScopeKey || !toScopeKey || fromScopeKey === toScopeKey) return false;
  const source = remoteQuotesByScope.get(fromScopeKey);
  if (!source || source.length === 0) return false;
  const target = remoteQuotesByScope.get(toScopeKey);
  if (target && target.length > 0 && !overwriteIfPresent) return false;
  remoteQuotesByScope.delete(fromScopeKey);
  writeRemoteSessionQuotes(toScopeKey, source);
  return true;
}

registerPlatformTenantCacheResetHook(() => {
  remoteQuotesByScope.clear();
  inFlightSubmittedDraftByScope.clear();
});

/**
 * Enqueues a quote into a remote AgentHub session's `AgentHubComposerDock` quote tray.
 * Routes directly to the mounted dock when active, or persists into `remoteQuotesByScope`
 * so the dock hydrates it immediately on mount.
 */
export function addRemoteSessionQuote(
  scopeKey: string,
  label: string,
  text: string,
  isEn = false,
): boolean {
  const clean = text.trim();
  if (!scopeKey || !clean) return false;
  const activeDock = activeDockByScope.get(scopeKey);
  if (activeDock) {
    activeDock.addQuote(label, clean);
    return true;
  }
  const nextItem: QuotedSnippet = {
    id: `rqt_${Date.now()}_${Math.random().toString(36).slice(2, 5)}`,
    label: label.trim() || (isEn ? 'Quote' : '引用片段'),
    text: clean,
  };
  writeRemoteSessionQuotes(scopeKey, [...readRemoteSessionQuotes(scopeKey), nextItem]);
  return true;
}
