/**
 * Unit tests for sidebar bulk local session deletion:
 * 1) `deleteSession(id, { silent: true })` toast suppression & boolean return
 * 2) `extractSidebarProductSlice` deleteSession passthrough
 * 3) `applyBatchDelete` sequential local-only deletion, remote exclusion, partial/full failure toasts,
 *    no undoStack entry, and mid-batch gateway/account scope interruption
 * 4) `SidebarBatchBar` disabled state for remote-only selection, confirmation modal cancel/confirm,
 *    and excluded remote sessions notice
 * Author: Tanner
 */
import type { ReactElement, ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PersistentChatSession } from '@osmat/protocol';
import type { AgentHubSidebarItem } from '../src/lib/agenthubSessionTree';
import type { Conversation } from '../src/lib/conversationList';
import {
  resetArchivedRemoteSessionCacheForTests,
  syncRemoteArchives,
  type ArchiveUndoEntry,
} from '../src/state/archivedSessionsStore';
import { setStoredGatewayBaseUrl } from '../src/state/productApiClient';
import {
  createSidebarArchiveController,
  type SidebarArchiveDeps,
} from '../src/state/sidebarArchiveController';
import { extractSidebarProductSlice } from '../src/state/sidebarStoreSlice';
import type { OsmatProductStore } from '../src/types/product';

type AnyEl = ReactElement<Record<string, unknown>>;

function installMemoryStorage() {
  const bag = new Map<string, string>();
  const mock = {
    getItem: (k: string) => (bag.has(k) ? bag.get(k)! : null),
    setItem: (k: string, v: string) => { bag.set(k, String(v)); },
    removeItem: (k: string) => { bag.delete(k); },
    clear: () => { bag.clear(); },
    key: (i: number) => Array.from(bag.keys())[i] ?? null,
    get length() { return bag.size; },
  };
  Object.defineProperty(globalThis, 'localStorage', { value: mock, configurable: true, writable: true });
  Object.defineProperty(globalThis, 'window', {
    value: {
      localStorage: mock,
      location: { origin: 'http://localhost:5173', hostname: 'localhost', pathname: '/' },
      addEventListener: () => {},
      removeEventListener: () => {},
      dispatchEvent: () => true,
      matchMedia: () => ({ matches: false, addEventListener: () => {}, removeEventListener: () => {} }),
    },
    configurable: true,
    writable: true,
  });
}

function makeLocalConv(id: string, title = `Local ${id}`): Conversation {
  const now = new Date().toISOString();
  const session: PersistentChatSession = {
    sessionId: id,
    title,
    workspacePath: '/repo',
    workspaceLabel: 'repo',
    createdAt: now,
    updatedAt: now,
    pinned: false,
    archived: false,
    messageCount: 1,
    entries: [],
  };
  return {
    kind: 'local',
    key: `local:${id}`,
    runnerId: 'local',
    runnerLabel: 'This device',
    agent: 'osmat',
    title,
    workspacePath: '/repo',
    updatedAtMs: Date.now(),
    session,
  } as unknown as Conversation;
}

function makeRemoteConv(id: string): Conversation {
  return {
    kind: 'bound',
    key: `bound:r1:${id}`,
    runnerId: 'r1',
    runnerLabel: 'Workstation',
    hubSessionId: id,
    providerSessionId: `p-${id}`,
    agent: 'codex',
    title: `Remote ${id}`,
    workspacePath: '/repo',
    canOpen: true,
    pendingCount: 0,
    status: { dotClass: 'idle', badgeKind: 'none', badgeLabel: '' },
  } as unknown as AgentHubSidebarItem;
}

function makeArchiveDeps(overrides: Partial<SidebarArchiveDeps> = {}): {
  deps: SidebarArchiveDeps;
  toasts: Array<{ msg: string; actionLabel?: string }>;
} {
  const toasts: Array<{ msg: string; actionLabel?: string }> = [];
  const deps: SidebarArchiveDeps = {
    showArchived: false,
    isEn: false,
    archiveLocation: '',
    activeSessionId: '',
    isRemoteArchived: () => false,
    archiveOne: () => true,
    unarchiveOne: () => true,
    archiveMany: () => 0,
    unarchiveMany: () => 0,
    archiveLocalSession: async () => true,
    deleteLocalSession: async () => true,
    selectSession: () => {},
    pushToast: (msg, actionLabel) => { toasts.push({ msg, actionLabel }); },
    ...overrides,
  };
  return { deps, toasts };
}

function extractText(node: ReactNode): string {
  if (node == null || typeof node === 'boolean') return '';
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (Array.isArray(node)) return node.map(extractText).join('');
  if (typeof node === 'object') {
    const el = node as AnyEl;
    if (typeof el.type === 'function') {
      return extractText((el.type as (props: Record<string, unknown>) => ReactNode)(el.props));
    }
    return extractText(el.props?.children as ReactNode);
  }
  return '';
}

function collectElements(node: ReactNode, out: AnyEl[] = []): AnyEl[] {
  if (!node || typeof node !== 'object') return out;
  if (Array.isArray(node)) {
    for (const child of node) collectElements(child, out);
    return out;
  }
  const el = node as AnyEl;
  if (typeof el.type === 'function') {
    collectElements((el.type as (props: Record<string, unknown>) => ReactNode)(el.props), out);
    return out;
  }
  if (el.props) {
    out.push(el);
    collectElements(el.props.children as ReactNode, out);
  }
  return out;
}

describe('sidebar bulk local session delete', () => {
  beforeEach(() => {
    installMemoryStorage();
    resetArchivedRemoteSessionCacheForTests();
    setStoredGatewayBaseUrl('');
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.resetModules();
  });

  it('extractSidebarProductSlice forwards silent deleteSession options and returns boolean', async () => {
    const deleteSpy = vi.fn(async (_id: string, _opts?: { silent?: boolean }) => true);
    const slice = extractSidebarProductSlice({ deleteSession: deleteSpy } as unknown as OsmatProductStore);
    expect(await slice.deleteSession('s1', { silent: true })).toBe(true);
    expect(deleteSpy).toHaveBeenCalledWith('s1', { silent: true });

    const fallbackSlice = extractSidebarProductSlice({} as unknown as OsmatProductStore);
    expect(await fallbackSlice.deleteSession('s2', { silent: true })).toBe(false);
  });

  it('applyBatchDelete deletes only local sessions sequentially, excludes remote items, emits one summary toast, and skips undoStack', async () => {
    const deletedOrder: Array<{ id: string; silent?: boolean }> = [];
    const undoStack: ArchiveUndoEntry[] = [];
    const { deps, toasts } = makeArchiveDeps({
      isEn: true,
      deleteLocalSession: async (id, opts) => {
        deletedOrder.push({ id, silent: opts?.silent });
        return true;
      },
    });
    const controller = createSidebarArchiveController(undoStack, () => deps);

    const mixed: Conversation[] = [
      makeLocalConv('l1'),
      makeRemoteConv('r1'),
      makeLocalConv('l2'),
      makeLocalConv('l1'), // duplicate local id should be deduped
    ];
    const result = await controller.applyBatchDelete(mixed);

    expect(result).toEqual({ deleted: 2, failed: 0, aborted: false });
    expect(deletedOrder).toEqual([
      { id: 'l1', silent: true },
      { id: 'l2', silent: true },
    ]);
    expect(undoStack).toHaveLength(0);
    expect(toasts).toEqual([{ msg: 'Deleted 2 local conversations', actionLabel: undefined }]);
  });

  it('applyBatchDelete is a no-op with zero toasts when only remote sessions are selected', async () => {
    const deleteSpy = vi.fn(async () => true);
    const undoStack: ArchiveUndoEntry[] = [];
    const { deps, toasts } = makeArchiveDeps({ deleteLocalSession: deleteSpy });
    const controller = createSidebarArchiveController(undoStack, () => deps);

    const result = await controller.applyBatchDelete([makeRemoteConv('r1'), makeRemoteConv('r2')]);

    expect(result).toEqual({ deleted: 0, failed: 0, aborted: false });
    expect(deleteSpy).not.toHaveBeenCalled();
    expect(toasts).toHaveLength(0);
    expect(undoStack).toHaveLength(0);
  });

  it('applyBatchDelete emits a single partial-failure or full-failure summary toast in ZH and EN', async () => {
    const undoStack: ArchiveUndoEntry[] = [];
    const { deps: zhDeps, toasts: zhToasts } = makeArchiveDeps({
      isEn: false,
      deleteLocalSession: async (id) => id === 'l1',
    });
    const zhCtrl = createSidebarArchiveController(undoStack, () => zhDeps);
    const partialZh = await zhCtrl.applyBatchDelete([makeLocalConv('l1'), makeLocalConv('l2')]);
    expect(partialZh).toEqual({ deleted: 1, failed: 1, aborted: false });
    expect(zhToasts).toEqual([{ msg: '已删除 1 个，1 个删除失败', actionLabel: undefined }]);

    const { deps: enDeps, toasts: enToasts } = makeArchiveDeps({
      isEn: true,
      deleteLocalSession: async () => false,
    });
    const enCtrl = createSidebarArchiveController(undoStack, () => enDeps);
    const fullFailEn = await enCtrl.applyBatchDelete([makeLocalConv('l1'), makeLocalConv('l2')]);
    expect(fullFailEn).toEqual({ deleted: 0, failed: 2, aborted: false });
    expect(enToasts).toEqual([{ msg: 'Failed to delete 2 conversations', actionLabel: undefined }]);
    expect(undoStack).toHaveLength(0);
  });

  it('applyBatchDelete stops remaining deletions and suppresses stale toasts when gateway or account scope changes mid-batch', async () => {
    const send = async (scope: string, changes: Record<string, boolean>) => ({
      scope,
      revision: 1,
      keys: Object.keys(changes).filter((k) => changes[k]),
    });
    await syncRemoteArchives({ scope: 'acct-a', revision: 0, keys: [] }, [{ id: 'r1' }], send);

    let releaseFirst!: (ok: boolean) => void;
    const calledIds: string[] = [];
    const undoStack: ArchiveUndoEntry[] = [];
    const { deps, toasts } = makeArchiveDeps({
      isEn: true,
      deleteLocalSession: (id) => {
        calledIds.push(id);
        return new Promise<boolean>((resolve) => { releaseFirst = resolve; });
      },
    });
    const controller = createSidebarArchiveController(undoStack, () => deps);

    const pending = controller.applyBatchDelete([makeLocalConv('l1'), makeLocalConv('l2')]);
    await Promise.resolve();
    expect(calledIds).toEqual(['l1']);

    // Switch account scope while the first deletion is in flight.
    await syncRemoteArchives({ scope: 'acct-b', revision: 0, keys: [] }, [{ id: 'r1' }], send);
    releaseFirst(true);
    const result = await pending;

    expect(result).toEqual({ deleted: 0, failed: 0, aborted: true });
    expect(calledIds).toEqual(['l1']);
    expect(toasts).toHaveLength(0);
    expect(undoStack).toHaveLength(0);
  });

  it('useProductSessionActions().deleteSession suppresses toasts when silent is true and returns boolean', async () => {
    vi.resetModules();
    const deleteProductSessionMock = vi.fn(async (id: string) => id === 'ok-1');
    vi.doMock('react', async () => {
      const actual = await vi.importActual<typeof import('react')>('react');
      return {
        ...actual,
        useCallback: <T,>(fn: T) => fn,
      };
    });
    vi.doMock('../src/state/productApiClient', async () => {
      const actual = await vi.importActual<typeof import('../src/state/productApiClient')>('../src/state/productApiClient');
      return {
        ...actual,
        deleteProductSession: deleteProductSessionMock,
      };
    });

    const { useProductSessionActions } = await import('../src/state/useProductSessionActions');
    const toasts: string[] = [];
    let sessions: PersistentChatSession[] = [
      (makeLocalConv('ok-1') as Extract<Conversation, { kind: 'local' }>).session,
      (makeLocalConv('fail-1') as Extract<Conversation, { kind: 'local' }>).session,
    ];
    const sessionsRef = { current: sessions };
    const actions = useProductSessionActions({
      connectionMode: 'server-hub',
      selectedWorkspacePath: '/repo',
      selectedAgentId: 'osmat',
      strengthProfile: 'balanced',
      selectedModelId: '',
      effortLevel: 'medium',
      harnessMode: 'auto',
      executionPlane: 'local',
      sessionsRef,
      activeSessionIdRef: { current: '' },
      pendingRestoreSessionIdRef: { current: null },
      selectSessionSeqRef: { current: 0 },
      gatewayScopeSeqRef: { current: 0 },
      deletedSessionIdsRef: { current: new Set<string>() },
      quotesByScopeRef: { current: {} },
      imagesByScopeRef: { current: {} },
      queuedBySessionRef: { current: {} },
      streamingRunRef: { current: null },
      runAbortRef: { current: null },
      manualAbortedRef: { current: false },
      runEpochRef: { current: 0 },
      activeRunSettledRef: { current: null },
      sendPromptRef: { current: async () => true },
      setSessions: (updater) => {
        sessions = typeof updater === 'function' ? updater(sessions) : updater;
        sessionsRef.current = sessions;
      },
      setActiveSessionId: () => {},
      setPendingRestoreSessionId: () => {},
      setActivePageState: () => {},
      setDrawerOpen: () => {},
      setQuotesByScope: () => {},
      setImagesByScope: () => {},
      setQueuedBySession: () => {},
      clearSessionApproval: () => {},
      setLastRunAborted: () => {},
      setStreamingRun: () => {},
      clearQuotes: () => {},
      clearImageAttachments: () => {},
      pushToast: (msg) => { toasts.push(msg); },
    });

    expect(await actions.deleteSession('ok-1', { silent: true })).toBe(true);
    expect(await actions.deleteSession('fail-1', { silent: true })).toBe(false);
    expect(toasts).toHaveLength(0);
    expect(sessions.map((s) => s.sessionId)).toEqual(['fail-1']);

    // Default single-session delete still emits toast
    expect(await actions.deleteSession('fail-1')).toBe(false);
    expect(toasts).toHaveLength(1);
  });

  it('SidebarBatchBar disables Delete (0) for remote-only selection and supports modal cancel/confirm with remote exclusion note', async () => {
    vi.resetModules();
    const states: Array<{ value: unknown }> = [];
    let stateIdx = 0;
    vi.doMock('react', async () => {
      const actual = await vi.importActual<typeof import('react')>('react');
      return {
        ...actual,
        useState: <T,>(init: T | (() => T)) => {
          const idx = stateIdx++;
          if (!states[idx]) states[idx] = { value: typeof init === 'function' ? (init as () => T)() : init };
          return [
            states[idx]!.value as T,
            (next: T | ((prev: T) => T)) => {
              states[idx]!.value = typeof next === 'function' ? (next as (p: T) => T)(states[idx]!.value as T) : next;
            },
          ] as const;
        },
        useEffect: () => {},
      };
    });
    vi.doMock('../src/components/Primitives', () => ({
      BottomSheet: ({ open, title, subtitle, children }: {
        open: boolean; title: string; subtitle?: string; children: ReactNode;
      }) => (open
        ? { type: 'div', props: { role: 'dialog', 'aria-modal': 'true', 'data-title': title, 'data-subtitle': subtitle, children } }
        : null),
    }));

    const { SidebarBatchBar } = await import('../src/components/SidebarBatchBar');

    const renderBar = (props: Parameters<typeof SidebarBatchBar>[0]) => {
      stateIdx = 0;
      return SidebarBatchBar(props);
    };

    // 1. Remote-only selection: Delete (0) disabled, no dialog
    const remoteOnlyTree = renderBar({
      isEn: true,
      showArchived: false,
      visibleCount: 2,
      selectedCount: 2,
      localSelectedCount: 0,
      remoteSelectedCount: 2,
      allVisibleSelected: true,
      onToggleSelectAll: () => {},
      onApplyArchive: () => {},
      onConfirmDelete: vi.fn(),
    });
    const remoteDeleteBtn = collectElements(remoteOnlyTree).find(
      (el) => el.type === 'button' && el.props.className === 'ah-sb-batch-delete',
    );
    expect(remoteDeleteBtn?.props.disabled).toBe(true);
    expect(extractText(remoteDeleteBtn?.props.children as ReactNode)).toContain('Delete (0)');
    expect(collectElements(remoteOnlyTree).some((el) => el.props.role === 'dialog')).toBe(false);

    // 2. Mixed local + remote selection: open modal, verify exclusion note, cancel
    const onConfirmDelete = vi.fn(async () => {});
    const mixedProps: Parameters<typeof SidebarBatchBar>[0] = {
      isEn: true,
      showArchived: false,
      visibleCount: 3,
      selectedCount: 3,
      localSelectedCount: 2,
      remoteSelectedCount: 1,
      allVisibleSelected: true,
      onToggleSelectAll: () => {},
      onApplyArchive: () => {},
      onConfirmDelete,
    };
    const mixedTree = renderBar(mixedProps);
    const deleteBtn = collectElements(mixedTree).find(
      (el) => el.type === 'button' && el.props.className === 'ah-sb-batch-delete',
    );
    expect(deleteBtn?.props.disabled).toBe(false);
    (deleteBtn?.props.onClick as () => void)();

    const openTree = renderBar(mixedProps);
    const dialog = collectElements(openTree).find((el) => el.props.role === 'dialog');
    expect(dialog).toBeDefined();
    const dialogText = extractText(dialog?.props.children as ReactNode);
    expect(dialogText).toContain('2 selected local conversations');
    expect(dialogText).toContain('1 selected remote session is archive-only');

    const cancelBtn = collectElements(openTree).find(
      (el) => el.type === 'button' && extractText(el.props.children as ReactNode).trim() === 'Cancel',
    );
    (cancelBtn?.props.onClick as () => void)();
    expect(onConfirmDelete).not.toHaveBeenCalled();
    expect(collectElements(renderBar(mixedProps)).some((el) => el.props.role === 'dialog')).toBe(false);

    // 3. Re-open and confirm
    (deleteBtn?.props.onClick as () => void)();
    const confirmTree = renderBar(mixedProps);
    const confirmBtn = collectElements(confirmTree).find(
      (el) => el.type === 'button' && el.props.className === 'btn btn-danger',
    );
    (confirmBtn?.props.onClick as () => void)();
    await Promise.resolve();
    await Promise.resolve();
    expect(onConfirmDelete).toHaveBeenCalledTimes(1);
    expect(collectElements(renderBar(mixedProps)).some((el) => el.props.role === 'dialog')).toBe(false);
  });

  it('SidebarBatchBar freezes modal counts and snapshot under live churn and blocks dismissal while deleting', async () => {
    vi.resetModules();
    const states: Array<{ value: unknown }> = [];
    let stateIdx = 0;
    let lastSheetOnClose: (() => void) | undefined;
    vi.doMock('react', async () => {
      const actual = await vi.importActual<typeof import('react')>('react');
      return {
        ...actual,
        useState: <T,>(init: T | (() => T)) => {
          const idx = stateIdx++;
          if (!states[idx]) states[idx] = { value: typeof init === 'function' ? (init as () => T)() : init };
          return [
            states[idx]!.value as T,
            (next: T | ((prev: T) => T)) => {
              states[idx]!.value = typeof next === 'function' ? (next as (p: T) => T)(states[idx]!.value as T) : next;
            },
          ] as const;
        },
      };
    });
    vi.doMock('../src/components/Primitives', () => ({
      BottomSheet: ({ open, onClose, title, subtitle, children }: {
        open: boolean; onClose: () => void; title: string; subtitle?: string; children: ReactNode;
      }) => {
        lastSheetOnClose = open ? onClose : undefined;
        return open
          ? { type: 'div', props: { role: 'dialog', 'aria-modal': 'true', 'data-title': title, 'data-subtitle': subtitle, children } }
          : null;
      },
    }));

    const { SidebarBatchBar } = await import('../src/components/SidebarBatchBar');
    const renderBar = (props: Parameters<typeof SidebarBatchBar>[0]) => {
      stateIdx = 0;
      return SidebarBatchBar(props);
    };

    const local1 = makeLocalConv('l1');
    const local2 = makeLocalConv('l2');
    const remote1 = makeRemoteConv('r1');
    let resolveDelete!: () => void;
    const onConfirmDelete = vi.fn(() => new Promise<void>((resolve) => { resolveDelete = resolve; }));

    const initialProps: Parameters<typeof SidebarBatchBar>[0] = {
      isEn: true,
      showArchived: false,
      visibleCount: 3,
      selectedCount: 3,
      localSelectedCount: 2,
      remoteSelectedCount: 1,
      allVisibleSelected: true,
      selectedItems: [local1, local2, remote1],
      onToggleSelectAll: () => {},
      onApplyArchive: () => {},
      onConfirmDelete,
    };

    const initialTree = renderBar(initialProps);
    const deleteBtn = collectElements(initialTree).find(
      (el) => el.type === 'button' && el.props.className === 'ah-sb-batch-delete',
    );
    (deleteBtn?.props.onClick as () => void)();

    // Live churn drops localSelectedCount to 0 and changes selectedItems while modal is open.
    const churnedProps: Parameters<typeof SidebarBatchBar>[0] = {
      ...initialProps,
      selectedCount: 1,
      localSelectedCount: 0,
      remoteSelectedCount: 1,
      selectedItems: [remote1],
    };
    const churnedOpenTree = renderBar(churnedProps);
    const dialog = collectElements(churnedOpenTree).find((el) => el.props.role === 'dialog');
    expect(dialog).toBeDefined();
    const dialogText = extractText(dialog?.props.children as ReactNode);
    expect(dialogText).toContain('2 selected local conversations');
    expect(dialogText).toContain('1 selected remote session is archive-only');
    expect(dialogText).toContain('Delete (2)');

    // Confirm sends the frozen snapshot captured when the modal opened.
    const confirmBtn = collectElements(churnedOpenTree).find(
      (el) => el.type === 'button' && el.props.className === 'btn btn-danger',
    );
    (confirmBtn?.props.onClick as () => void)();
    expect(onConfirmDelete).toHaveBeenCalledTimes(1);
    expect(onConfirmDelete).toHaveBeenCalledWith([local1, local2, remote1]);

    // While deletion is in flight, keyboard Escape / touch swipe-down / backdrop / Cancel cannot dismiss modal.
    const deletingTree = renderBar({ ...churnedProps, deleting: true });
    const cancelWhileDeleting = collectElements(deletingTree).find(
      (el) => el.type === 'button' && extractText(el.props.children as ReactNode).trim() === 'Cancel',
    );
    const confirmWhileDeleting = collectElements(deletingTree).find(
      (el) => el.type === 'button' && el.props.className === 'btn btn-danger',
    );
    expect(cancelWhileDeleting?.props.disabled).toBe(true);
    expect(confirmWhileDeleting?.props.disabled).toBe(true);
    expect(extractText(confirmWhileDeleting?.props.children as ReactNode)).toContain('Deleting');
    lastSheetOnClose?.();
    expect(collectElements(renderBar({ ...churnedProps, deleting: true })).some((el) => el.props.role === 'dialog')).toBe(true);

    // Once deletion resolves, modal closes cleanly.
    resolveDelete();
    await Promise.resolve();
    await Promise.resolve();
    expect(collectElements(renderBar(churnedProps)).some((el) => el.props.role === 'dialog')).toBe(false);
  });

  it('useSidebarBatchState preserves off-page checks on Select visible, guards toggleBatchMode during delete, and clears on scope reset', async () => {
    vi.resetModules();
    const states: Array<{ value: unknown }> = [];
    const refs: Array<{ current: unknown }> = [];
    let stateIdx = 0;
    let refIdx = 0;
    let lastScopeDeps: unknown[] | undefined;
    vi.doMock('react', async () => {
      const actual = await vi.importActual<typeof import('react')>('react');
      return {
        ...actual,
        useState: <T,>(init: T | (() => T)) => {
          const idx = stateIdx++;
          if (!states[idx]) states[idx] = { value: typeof init === 'function' ? (init as () => T)() : init };
          return [
            states[idx]!.value as T,
            (next: T | ((prev: T) => T)) => {
              states[idx]!.value = typeof next === 'function' ? (next as (p: T) => T)(states[idx]!.value as T) : next;
            },
          ] as const;
        },
        useRef: <T,>(init: T) => {
          const idx = refIdx++;
          if (!refs[idx]) refs[idx] = { current: init };
          return refs[idx] as { current: T };
        },
        useEffect: (fn: () => void, deps?: unknown[]) => {
          const changed = !lastScopeDeps || !deps || deps.some((d, i) => !Object.is(d, lastScopeDeps![i]));
          if (changed) {
            lastScopeDeps = deps;
            fn();
          }
        },
        useMemo: <T,>(fn: () => T) => fn(),
        useCallback: <T,>(fn: T) => fn,
      };
    });

    const { useSidebarBatchState } = await import('../src/state/useSidebarBatchState');
    const pool = Array.from({ length: 25 }, (_, i) => (i === 24 ? makeLocalConv('loc-24') : makeRemoteConv(`r-${i}`)));
    let releaseDelete!: (res: { deleted: number; failed: number; aborted: boolean }) => void;
    const applyBatchDelete = vi.fn(() => new Promise<{ deleted: number; failed: number; aborted: boolean }>((resolve) => {
      releaseDelete = resolve;
    }));
    const archiveControllerRef = {
      current: {
        runLatestUndo: async () => {},
        toggleRemoteArchive: () => {},
        archiveLocalSession: async () => true,
        applyBatchArchive: async () => {},
        applyBatchDelete,
      },
    };

    let batchMode = false;
    let batchSelectedKeys: ReadonlySet<string> = new Set();
    let scopeResetKey = 'scope-a';
    const setBatchMode = (next: boolean | ((prev: boolean) => boolean)) => {
      batchMode = typeof next === 'function' ? next(batchMode) : next;
    };
    const setBatchSelectedKeys = (next: ReadonlySet<string> | ((prev: ReadonlySet<string>) => ReadonlySet<string>)) => {
      batchSelectedKeys = typeof next === 'function' ? next(batchSelectedKeys) : next;
    };

    const runHook = () => {
      stateIdx = 0;
      refIdx = 0;
      return useSidebarBatchState({
        batchMode,
        setBatchMode,
        batchSelectedKeys,
        setBatchSelectedKeys,
        poolItems: pool,
        visibleCount: 24,
        archiveControllerRef,
        scopeResetKey,
      });
    };

    let hook = runHook();
    hook.toggleBatchMode('local:loc-24');
    hook = runHook();
    expect(batchMode).toBe(true);
    expect(hook.selection.localSelectedCount).toBe(1);
    expect(hook.selection.allVisibleSelected).toBe(false);

    hook.toggleAllVisibleBatch();
    hook = runHook();
    expect(hook.selection.allVisibleSelected).toBe(true);
    expect(hook.selection.selectedCount).toBe(25);
    expect(hook.selection.localSelectedCount).toBe(1);

    // Clicking again (Clear) empties batchSelectedKeys completely.
    hook.toggleAllVisibleBatch();
    hook = runHook();
    expect(batchSelectedKeys.size).toBe(0);
    expect(hook.selection.selectedCount).toBe(0);

    // Start deletion with frozen snapshot: batchDeleting locks toggleBatchMode.
    const snapshot = [pool[24]!];
    const deletePromise = hook.handleApplyBatchDelete(snapshot);
    hook = runHook();
    expect(hook.batchDeleting).toBe(true);
    expect(applyBatchDelete).toHaveBeenCalledWith(snapshot);

    hook.toggleBatchMode();
    hook = runHook();
    expect(batchMode).toBe(true);

    // Scope reset mid-delete clears batchDeleting and exits batch mode cleanly.
    scopeResetKey = 'scope-b';
    hook.resetBatchState();
    hook = runHook();
    expect(hook.batchDeleting).toBe(false);
    expect(batchMode).toBe(false);
    expect(batchSelectedKeys.size).toBe(0);

    releaseDelete({ deleted: 0, failed: 0, aborted: true });
    await deletePromise;
    hook = runHook();
    expect(hook.batchDeleting).toBe(false);
    expect(batchMode).toBe(false);
  });

  it('disables Done while batchDeleting is true', async () => {
    const { createElement } = await import('react');
    const { renderToStaticMarkup } = await import('react-dom/server');
    const { SidebarTabActionBar } = await import('../src/components/SidebarGroupSection');
    const html = renderToStaticMarkup(createElement(SidebarTabActionBar, {
      isEn: true, activeTab: 'all', activeCount: 1, hasPinnedItems: false, showPinned: false,
      batchMode: true, batchDeleting: true, selectedCount: 1,
      filterAllLabel: 'All', filterPinnedLabel: 'Pinned', filterArchivedLabel: 'Archived',
      onSelectTab: vi.fn(), onFinishBatch: vi.fn(),
    }));
    expect(html).toMatch(/<button[^>]*class="ah-sb-batch-done"[^>]*disabled=""/);
  });
});
