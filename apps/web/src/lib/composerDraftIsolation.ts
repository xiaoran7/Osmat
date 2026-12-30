/**
 * Osmat — Pure Remote Composer Draft-Isolation State (`composerDraftIsolation.ts`).
 * Tracks per-scope in-flight submit locks and indeterminate draft suppression so
 * pagehide flushes, deterministic rollbacks, re-renders, and queued edits never
 * wipe new drafts, resurrect indeterminate prompts, or glue sent prompts onto edits.
 * Author: Tanner
 */
import { registerPlatformTenantCacheResetHook } from './platformCacheReset';

export type ComposerDraftIsolationPhase = 'in_flight' | 'suppressed_indeterminate';

export interface ComposerDraftIsolationEntry {
  phase: ComposerDraftIsolationPhase;
  submittedText: string | null;
}

const entriesByScope = new Map<string, ComposerDraftIsolationEntry>();
const listeners = new Set<() => void>();

function notifyListeners(): void {
  for (const listener of listeners) {
    listener();
  }
}

export function subscribeComposerDraftIsolation(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function getComposerDraftIsolationEntry(scopeKey: string): ComposerDraftIsolationEntry | undefined {
  return entriesByScope.get(scopeKey);
}

export function isComposerSubmitInFlight(scopeKey: string): boolean {
  return entriesByScope.get(scopeKey)?.phase === 'in_flight';
}

export function getInFlightSubmittedDraft(scopeKey: string): string {
  const entry = entriesByScope.get(scopeKey);
  return entry?.phase === 'in_flight' && entry.submittedText !== null ? entry.submittedText : '';
}

export function isSuppressedComposerDraft(scopeKey: string, currentDraft: string): boolean {
  const entry = entriesByScope.get(scopeKey);
  return entry !== undefined && entry.submittedText !== null && currentDraft === entry.submittedText;
}

export function computePersistedComposerDraft(scopeKey: string, currentDraft: string): string {
  return isSuppressedComposerDraft(scopeKey, currentDraft) ? '' : currentDraft;
}

export function shouldFlushSharedDraftClearOnPageHide(scopeKey: string, currentDraft: string): boolean {
  return isSuppressedComposerDraft(scopeKey, currentDraft);
}

export function startComposerSubmitIsolation(scopeKey: string, submittedText: string): boolean {
  if (!scopeKey || isComposerSubmitInFlight(scopeKey)) return false;
  entriesByScope.set(scopeKey, { phase: 'in_flight', submittedText });
  notifyListeners();
  return true;
}

export function clearComposerDraftSuppression(scopeKey: string): boolean {
  const entry = entriesByScope.get(scopeKey);
  if (!entry || entry.submittedText === null) return false;
  if (entry.phase === 'in_flight') {
    entriesByScope.set(scopeKey, { phase: 'in_flight', submittedText: null });
  } else {
    entriesByScope.delete(scopeKey);
  }
  notifyListeners();
  return true;
}

export function clearComposerDraftSuppressionOnEdit(scopeKey: string, nextText: string): boolean {
  const entry = entriesByScope.get(scopeKey);
  if (!entry || entry.submittedText === null || nextText === entry.submittedText) return false;
  return clearComposerDraftSuppression(scopeKey);
}

export function markComposerDraftIndeterminate(scopeKey: string): void {
  const entry = entriesByScope.get(scopeKey);
  if (!entry) return;
  if (entry.submittedText === null) {
    entriesByScope.delete(scopeKey);
  } else {
    entriesByScope.set(scopeKey, {
      phase: 'suppressed_indeterminate',
      submittedText: entry.submittedText,
    });
  }
  notifyListeners();
}

export function clearComposerDraftIsolation(scopeKey: string): void {
  if (!entriesByScope.delete(scopeKey)) return;
  notifyListeners();
}

export function resetComposerDraftIsolation(): void {
  if (entriesByScope.size === 0) return;
  entriesByScope.clear();
  notifyListeners();
}

registerPlatformTenantCacheResetHook(resetComposerDraftIsolation);
