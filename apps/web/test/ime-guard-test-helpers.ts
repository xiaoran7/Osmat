/**
 * Shared behavioral assertions for IME composition guard (`Enter`/`Escape`/`Tab`),
 * same-event capture/bubble idempotency, and `ComposerRemoteTargetPicker` search parity.
 * Author: Tanner
 */
import { createElement, type ReactElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { expect, vi } from 'vitest';
import { ComposerRemoteTargetPicker } from '../src/components/ComposerRemoteTargetPicker';
import type { RemoteRunnerInfo } from '../src/lib/agenthubRemoteFold';
import type { AgentHubGlobalStore } from '../src/state/useAgentHubStore';
import type { OsmatProductStore } from '../src/types/product';
import { createImeCompositionGuard } from '../src/utils/useImeCompositionGuard';

export function findReactElement(
  node: ReactNode,
  predicate: (el: ReactElement<Record<string, unknown>>) => boolean,
): ReactElement<Record<string, unknown>> | null {
  if (!node || typeof node !== 'object') return null;
  if (Array.isArray(node)) {
    for (const child of node) {
      const found = findReactElement(child, predicate);
      if (found) return found;
    }
    return null;
  }
  const el = node as ReactElement<Record<string, unknown>>;
  if (predicate(el)) return el;
  return el.props?.children ? findReactElement(el.props.children as ReactNode, predicate) : null;
}

export function assertPostCompositionEscapeTabAndIdempotency(): void {
  let nowMs = 1000;
  const guard = createImeCompositionGuard({ now: () => nowMs });

  // Post-compositionend Escape within 100 ms is suppressed and idempotent for the exact same KeyboardEvent
  guard.onCompositionStart();
  guard.onCompositionEnd({ timeStamp: 1000 });
  nowMs = 1020;
  const nativeEsc = { key: 'Escape', timeStamp: 1020, isComposing: false, keyCode: 27 };
  expect(guard.isComposingKeyEvent(nativeEsc)).toBe(true);
  // Capture-phase native event followed by bubble-phase React synthetic event wrapping the same nativeEvent
  expect(guard.isComposingKeyEvent({ key: 'Escape', timeStamp: 1020, nativeEvent: nativeEsc })).toBe(true);
  // A subsequent distinct Escape press is NOT suppressed
  nowMs = 1035;
  expect(guard.isComposingKeyEvent({ key: 'Escape', timeStamp: 1035, nativeEvent: { isComposing: false, keyCode: 27 } })).toBe(false);

  // Post-compositionend Tab within 100 ms is suppressed and idempotent for the same event
  nowMs = 2000;
  guard.onCompositionStart();
  guard.onCompositionEnd({ timeStamp: 2000 });
  nowMs = 2040;
  const nativeTab = { key: 'Tab', timeStamp: 2040, isComposing: false, keyCode: 9 };
  expect(guard.isComposingKeyEvent(nativeTab)).toBe(true);
  expect(guard.isComposingKeyEvent({ key: 'Tab', timeStamp: 2040, nativeEvent: nativeTab })).toBe(true);
  nowMs = 2055;
  expect(guard.isComposingKeyEvent({ key: 'Tab', timeStamp: 2055, nativeEvent: { isComposing: false, keyCode: 9 } })).toBe(false);

  // Normal handling after 100 ms window expires
  nowMs = 3000;
  guard.onCompositionStart();
  guard.onCompositionEnd({ timeStamp: 3000 });
  nowMs = 3100;
  expect(guard.isComposingKeyEvent({ key: 'Escape', timeStamp: 3100, nativeEvent: { isComposing: false } })).toBe(false);

  nowMs = 4000;
  guard.onCompositionStart();
  guard.onCompositionEnd({ timeStamp: 4000 });
  nowMs = 4105;
  expect(guard.isComposingKeyEvent({ key: 'Tab', timeStamp: 4105, nativeEvent: { isComposing: false } })).toBe(false);
}

export function assertRemoteTargetPickerWsSearchImeParity(): void {
  const runner: RemoteRunnerInfo = {
    id: 'dev_ime_ws',
    deviceName: 'workstation-ime',
    online: true,
    agents: ['codex'],
    workspaces: Array.from({ length: 8 }, (_, i) => `ws-${i}`),
    workspaceLabels: Object.fromEntries(
      Array.from({ length: 8 }, (_, i) => [`ws-${i}`, `D:/Workspace/project-${i}`]),
    ),
  };
  const agentHub = {
    configured: true,
    loading: false,
    error: '',
    runners: [runner],
    onlineRunners: [runner],
    sessions: [],
    activeTarget: null,
    allPendingApprovals: [],
    allPendingQuestions: [],
    pendingCountForSession: () => 0,
    refreshSnapshot: async () => {},
    selectRemoteSession: () => {},
  } as unknown as AgentHubGlobalStore;
  const store = {
    connectionMode: 'desktop',
    hostCapabilities: { platform: 'win32' },
  } as unknown as OsmatProductStore;

  let tree: ReactNode = null;
  function PickerInspector() {
    tree = ComposerRemoteTargetPicker({
      store,
      agentHub,
      currentTarget: null,
      isEn: false,
      isMobile: false,
      onSelectTarget: vi.fn(),
      onBrowseRemoteFolder: vi.fn(),
      onOpenGatewaySettings: vi.fn(),
      onClose: vi.fn(),
    });
    return null;
  }
  renderToStaticMarkup(createElement(PickerInspector));

  const searchInput = findReactElement(tree, (el) => el.type === 'input' && el.props.type === 'search');
  expect(searchInput).not.toBeNull();
  expect(searchInput!.props.onCompositionStart).toBeTypeOf('function');
  expect(searchInput!.props.onCompositionEnd).toBeTypeOf('function');
  expect(searchInput!.props.onBlur).toBeTypeOf('function');
  expect(searchInput!.props.onKeyDown).toBeTypeOf('function');

  // Active composition Escape is guarded
  (searchInput!.props.onCompositionStart as () => void)();
  const activeEscStop = vi.fn();
  (searchInput!.props.onKeyDown as (e: unknown) => void)({
    key: 'Escape',
    timeStamp: 1000,
    stopPropagation: activeEscStop,
    nativeEvent: { isComposing: false, keyCode: 27 },
  });
  expect(activeEscStop).toHaveBeenCalledTimes(1);

  // Post-compositionend Escape within 100 ms is guarded; next plain Escape passes through
  (searchInput!.props.onCompositionEnd as (e: unknown) => void)({ timeStamp: 1010 });
  const postEndEscStop = vi.fn();
  (searchInput!.props.onKeyDown as (e: unknown) => void)({
    key: 'Escape',
    timeStamp: 1030,
    stopPropagation: postEndEscStop,
    nativeEvent: { isComposing: false, keyCode: 27 },
  });
  expect(postEndEscStop).toHaveBeenCalledTimes(1);

  const plainEscStop = vi.fn();
  (searchInput!.props.onKeyDown as (e: unknown) => void)({
    key: 'Escape',
    timeStamp: 1060,
    stopPropagation: plainEscStop,
    nativeEvent: { isComposing: false, keyCode: 27 },
  });
  expect(plainEscStop).not.toHaveBeenCalled();
}
