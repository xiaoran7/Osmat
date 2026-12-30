import { useEffect, useMemo, useRef, type RefObject } from 'react';
import { canAutoFocusInput } from './useImeCompositionGuard';
import { approvalAttemptKey, questionAttemptKey } from '../state/agentHubFsm';
import type { GlobalRemoteApproval, GlobalRemoteQuestion } from '../state/agentHubInterventions';
import { nativeApprovalKey, setReviewedNativeApprovalKey } from '../state/nativeApprovalStore';
import type { PendingRuntimeApproval } from '../types/product';

export const INTERVENTION_ATTR = 'data-osmat-intervention';
export const INTERVENTION_KEY_ATTR = 'data-intervention-key';

export type InterventionKind = 'approval' | 'question' | 'native-approval';

function cssEscapeValue(value: string): string {
  if (typeof CSS !== 'undefined' && typeof CSS.escape === 'function') {
    return CSS.escape(value);
  }
  return value.replace(/["\\]/g, '\\$&');
}

function isFocusLostToRoot(active: Element | null, body: Element | null): boolean {
  if (!active || active === body) return true;
  if ('isConnected' in active && !active.isConnected) return true;
  return false;
}

export interface FindInterventionCardOptions {
  allowFallback?: boolean;
}

export function findRemoteInterventionCard(
  kind: InterventionKind,
  key?: string,
  root: ParentNode | null = typeof document !== 'undefined' ? document : null,
  options?: FindInterventionCardOptions,
): HTMLElement | null {
  if (!root || typeof root.querySelector !== 'function') return null;
  if (key) {
    const exact = root.querySelector<HTMLElement>(
      `[${INTERVENTION_ATTR}="${kind}"][${INTERVENTION_KEY_ATTR}="${cssEscapeValue(key)}"]`,
    );
    if (exact) return exact;
    if (options?.allowFallback === false || kind === 'native-approval') {
      return null;
    }
  }
  return root.querySelector<HTMLElement>(`[${INTERVENTION_ATTR}="${kind}"]`);
}

export function focusRemoteInterventionCard(
  kind: InterventionKind,
  key?: string,
  root?: ParentNode | null,
  options?: FindInterventionCardOptions,
): boolean {
  const el = findRemoteInterventionCard(kind, key, root, options);
  if (!el) return false;
  if (typeof el.scrollIntoView === 'function') {
    el.scrollIntoView({ behavior: 'smooth', block: 'center' });
  }
  el.focus({ preventScroll: true });
  return true;
}

export function scheduleRemoteInterventionFocus(
  kind: InterventionKind,
  key?: string,
  options?: FindInterventionCardOptions,
): void {
  if (typeof window === 'undefined' || typeof document === 'undefined') return;
  const run = () => {
    focusRemoteInterventionCard(kind, key, undefined, options);
  };
  if (typeof window.requestAnimationFrame === 'function') {
    window.requestAnimationFrame(() => window.requestAnimationFrame(run));
  } else {
    run();
  }
}

export type UrgentInterventionJumpTarget =
  | { kind: 'approval'; item: GlobalRemoteApproval }
  | { kind: 'question'; item: GlobalRemoteQuestion }
  | { kind: 'native-approval'; item: PendingRuntimeApproval };

export interface UrgentInterventionJumpHandlers {
  openRemoteSession?: (runnerId: string, hubSessionId: string) => void;
  openLocalSession?: (sessionId?: string) => void;
}

export function jumpToUrgentIntervention(
  target: UrgentInterventionJumpTarget,
  handlers: UrgentInterventionJumpHandlers,
): void {
  if (target.kind === 'native-approval') {
    const key = nativeApprovalKey(target.item);
    handlers.openLocalSession?.(target.item.sessionId);
    setReviewedNativeApprovalKey(key);
    scheduleRemoteInterventionFocus('native-approval', key);
    return;
  }
  handlers.openRemoteSession?.(target.item.runnerId, target.item.hubSessionId);
  if (target.kind === 'approval') {
    scheduleRemoteInterventionFocus('approval', approvalAttemptKey(target.item.runnerId, target.item));
    return;
  }
  scheduleRemoteInterventionFocus('question', questionAttemptKey(target.item.runnerId, target.item));
}

export interface WelcomeUrgentBannerSuppressionOptions {
  showInAppBanner: boolean;
  hasRemoteUrgent: boolean;
  hasPrimaryNativeApproval?: boolean;
  isMobile?: boolean;
  drawerOpen?: boolean;
}

export function shouldSuppressWelcomeUrgentBanner(
  options: WelcomeUrgentBannerSuppressionOptions,
): boolean {
  if (!options.showInAppBanner || !options.hasRemoteUrgent) return false;
  if (options.drawerOpen) return false;
  if (options.hasPrimaryNativeApproval && options.isMobile !== false) return false;
  return true;
}

export function handoffInterventionFocus(options: {
  container: ParentNode | null;
  fallbackTarget: HTMLElement | null;
  hadInterventionFocus: boolean;
  doc?: Pick<Document, 'activeElement' | 'body'> | null;
}): 'intervention' | 'composer' | 'none' {
  const doc = options.doc ?? (typeof document !== 'undefined' ? document : null);
  if (!doc || !options.hadInterventionFocus) return 'none';
  if (!isFocusLostToRoot(doc.activeElement, doc.body)) return 'none';

  const nextCard = options.container?.querySelector<HTMLElement>(`[${INTERVENTION_ATTR}]`) ?? null;
  if (nextCard) {
    nextCard.focus({ preventScroll: true });
    return 'intervention';
  }
  if (options.fallbackTarget) {
    if (options.fallbackTarget.tagName !== 'TEXTAREA' || canAutoFocusInput()) options.fallbackTarget.focus({ preventScroll: true });
    return 'composer';
  }
  return 'none';
}

export function useInterventionFocusHandoff(options: {
  activeKeys: ReadonlyArray<string>;
  getContainer: () => ParentNode | null;
  getFallbackTarget: () => HTMLElement | null;
}): void {
  const hadFocusRef = useRef(false);
  const prevKeysRef = useRef<ReadonlyArray<string>>(options.activeKeys);
  const getContainerRef = useRef(options.getContainer);
  const getFallbackRef = useRef(options.getFallbackTarget);
  getContainerRef.current = options.getContainer;
  getFallbackRef.current = options.getFallbackTarget;

  useEffect(() => {
    if (typeof document === 'undefined') return;
    const onFocusIn = (event: FocusEvent) => {
      const target = event.target as HTMLElement | null;
      if (!target || target === document.body) return;
      const inIntervention = Boolean(target.closest?.(`[${INTERVENTION_ATTR}]`));
      if (inIntervention) {
        const container = getContainerRef.current();
        hadFocusRef.current = !container || container.contains(target);
      } else {
        hadFocusRef.current = false;
      }
    };
    document.addEventListener('focusin', onFocusIn, true);
    return () => document.removeEventListener('focusin', onFocusIn, true);
  }, []);

  const signature = options.activeKeys.join('\0');
  useEffect(() => {
    const prev = prevKeysRef.current;
    prevKeysRef.current = options.activeKeys;
    const nextSet = new Set(options.activeKeys);
    const removed = prev.some((key) => !nextSet.has(key));
    if (!removed || !hadFocusRef.current) return;

    const movedTo = handoffInterventionFocus({
      container: getContainerRef.current(),
      fallbackTarget: getFallbackRef.current(),
      hadInterventionFocus: hadFocusRef.current,
    });
    if (movedTo === 'composer') {
      hadFocusRef.current = false;
    } else if (movedTo === 'intervention') {
      hadFocusRef.current = true;
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [signature]);
}

export function useRemoteInterventionFocusHandoff(
  runnerId: string,
  approvals: ReadonlyArray<Parameters<typeof approvalAttemptKey>[1]>,
  questions: ReadonlyArray<Parameters<typeof questionAttemptKey>[1]>,
): {
  composerDockRef: RefObject<HTMLDivElement | null>;
  interventionsRef: RefObject<HTMLDivElement | null>;
} {
  const composerDockRef = useRef<HTMLDivElement | null>(null);
  const interventionsRef = useRef<HTMLDivElement | null>(null);
  const activeKeys = useMemo(
    () => [
      ...approvals.map((approval) => approvalAttemptKey(runnerId, approval)),
      ...questions.map((question) => questionAttemptKey(runnerId, question)),
    ],
    [approvals, questions, runnerId],
  );
  useInterventionFocusHandoff({
    activeKeys,
    getContainer: () => interventionsRef.current,
    getFallbackTarget: () =>
      composerDockRef.current?.querySelector<HTMLElement>('textarea') ?? null,
  });
  return { composerDockRef, interventionsRef };
}
