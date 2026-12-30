/**
 * Osmat — Shared keyboard focus handoff helpers for chat reading controls (`readingControlFocus.ts`).
 * Keeps focus predictable with `focus({ preventScroll: true })` across Find-in-Chat,
 * Jump-to-Latest, and branch pager switches without causing scroll-anchor drift.
 * Author: Tanner
 */
import { useEffect, useLayoutEffect, type RefObject } from 'react';

export type BranchPagerDirection = 'prev' | 'next';

export interface PendingBranchPagerFocus {
  targetEntryId: string;
  direction: BranchPagerDirection;
}

type FocusDocLike = Pick<Document, 'activeElement' | 'body' | 'documentElement'>;

let pendingBranchPagerFocus: PendingBranchPagerFocus | null = null;

function cssEscapeValue(value: string): string {
  if (typeof CSS !== 'undefined' && typeof CSS.escape === 'function') {
    return CSS.escape(value);
  }
  return value.replace(/["\\]/g, '\\$&');
}

function getFocusDocument(doc?: FocusDocLike | null): FocusDocLike | null {
  if (doc !== undefined) return doc;
  return typeof document !== 'undefined' ? document : null;
}

export function focusWithoutScroll(el: HTMLElement | null | undefined): boolean {
  if (!el || typeof el.focus !== 'function') return false;
  if ('isConnected' in el && el.isConnected === false) return false;
  if ((el as HTMLButtonElement | HTMLTextAreaElement).disabled) return false;
  el.focus({ preventScroll: true });
  return true;
}

export function isElementFocused(
  el: EventTarget | null | undefined,
  doc?: FocusDocLike | null,
): boolean {
  if (!el) return false;
  const targetDoc = getFocusDocument(doc);
  if (!targetDoc?.activeElement) return false;
  if (targetDoc.activeElement === el) return true;
  const container = el as { contains?: (node: Node | null) => boolean };
  return typeof container.contains === 'function' && container.contains(targetDoc.activeElement as Node);
}

export function isFocusInsideOrLost(
  container: HTMLElement | null | undefined,
  doc?: FocusDocLike | null,
): boolean {
  const targetDoc = getFocusDocument(doc);
  if (!targetDoc) return false;
  const active = targetDoc.activeElement;
  if (!active || active === targetDoc.body || active === targetDoc.documentElement) return true;
  if ('isConnected' in active && active.isConnected === false) return true;
  return Boolean(container && typeof container.contains === 'function' && container.contains(active as Node));
}

export function capturePriorActiveElement(
  excludeRoot?: HTMLElement | null,
  doc?: FocusDocLike | null,
): HTMLElement | null {
  const targetDoc = getFocusDocument(doc);
  const active = targetDoc?.activeElement as HTMLElement | null | undefined;
  if (!active || active === targetDoc?.body || active === targetDoc?.documentElement) return null;
  if (excludeRoot && typeof excludeRoot.contains === 'function' && excludeRoot.contains(active)) return null;
  if (typeof active.closest === 'function' && active.closest('.timeline-find-bar')) return null;
  return active;
}

export function restoreFindBarFocus(
  prior: HTMLElement | null | undefined,
  fallback: HTMLElement | null | undefined,
  barRoot?: HTMLElement | null,
): boolean {
  if (prior && (!barRoot || typeof barRoot.contains !== 'function' || !barRoot.contains(prior))) {
    if (focusWithoutScroll(prior)) return true;
  }
  return focusWithoutScroll(fallback);
}

export function resolveJumpToLatestFallback(host: HTMLElement | null | undefined): HTMLElement | null {
  if (!host) return null;
  const sidechatRoot = typeof host.closest === 'function' ? host.closest<HTMLElement>('.sidechat') : null;
  if (sidechatRoot) {
    const sidechatInput = sidechatRoot.querySelector<HTMLElement>('form textarea:not(:disabled)') ?? null;
    if (sidechatInput) return sidechatInput;
  }
  const stageRoot =
    (typeof host.closest === 'function' ? host.closest<HTMLElement>('.ah-stage-root, .osmat-stage-pane') : null)
    ?? host.parentElement?.parentElement
    ?? host.parentElement
    ?? null;
  const composerInput = stageRoot?.querySelector<HTMLElement>('.remote-composer-dock textarea:not(:disabled)') ?? null;
  if (composerInput) return composerInput;
  const timelineLandmark =
    host.querySelector<HTMLElement>('.ah-stage-inner[tabindex], .remote-timeline[tabindex]') ?? null;
  if (timelineLandmark) return timelineLandmark;
  if (typeof host.hasAttribute === 'function' && host.hasAttribute('tabindex')) return host;
  return null;
}

export function handoffJumpToLatestFocus(
  host: HTMLElement | null | undefined,
  doc?: FocusDocLike | null,
): boolean {
  const targetDoc = getFocusDocument(doc);
  const active = targetDoc?.activeElement as HTMLElement | null | undefined;
  if (!active || typeof active.closest !== 'function' || !active.closest('.remote-scroll-bottom-btn')) {
    return false;
  }
  return focusWithoutScroll(resolveJumpToLatestFallback(host));
}

export function recordPendingBranchPagerFocus(intent: PendingBranchPagerFocus): void {
  pendingBranchPagerFocus = intent;
}

export function clearPendingBranchPagerFocus(): void {
  pendingBranchPagerFocus = null;
}

export function getPendingBranchPagerFocus(): PendingBranchPagerFocus | null {
  return pendingBranchPagerFocus;
}

export function restoreBranchPagerFocus(root: ParentNode | null | undefined): boolean {
  const intent = pendingBranchPagerFocus;
  if (!intent || !root || typeof root.querySelector !== 'function') return false;
  const row = root.querySelector<HTMLElement>(`[data-message-id="${cssEscapeValue(intent.targetEntryId)}"]`);
  if (!row) return false;
  pendingBranchPagerFocus = null;
  const opposite: BranchPagerDirection = intent.direction === 'prev' ? 'next' : 'prev';
  const sameDirBtn = row.querySelector<HTMLElement>(`.msg-branch-pager button[data-branch-dir="${intent.direction}"]:not(:disabled)`);
  if (focusWithoutScroll(sameDirBtn)) return true;
  const oppositeBtn = row.querySelector<HTMLElement>(`.msg-branch-pager button[data-branch-dir="${opposite}"]:not(:disabled)`);
  if (focusWithoutScroll(oppositeBtn)) return true;
  const compactMenuBtn = row.querySelector<HTMLElement>('.msg-more-wrap button:not(:disabled)');
  return focusWithoutScroll(compactMenuBtn);
}

const useIsomorphicLayoutEffect = typeof window !== 'undefined' ? useLayoutEffect : useEffect;

export function useBranchPagerFocusRestore(
  timelineRef: RefObject<HTMLElement | null>,
  sessionId: string,
  activeLeafId?: string | null,
): void {
  useEffect(() => {
    clearPendingBranchPagerFocus();
  }, [sessionId]);

  useIsomorphicLayoutEffect(() => {
    restoreBranchPagerFocus(timelineRef.current);
  }, [timelineRef, sessionId, activeLeafId]);
}
