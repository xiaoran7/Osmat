/**
 * Regression suite for Osmat v2.7.4 UI & Agent parity upgrades:
 * 1) Running desktop session does NOT visually mimic `.selected` in CSS
 * 2) User message images render ABOVE text in a separate sibling DOM node (both AgentHub & local Osmat)
 * 3) Persistent non-destructive session archive & batch archive store (`archivedSessionsStore`)
 * 4) Agent-aware native `/` slash commands (Antigravity `/swarm`, Claude Code, Codex 0.174+, Osmat)
 * 5) `CdsSelect` symmetric icon slot & `matchTriggerWidth` alignment
 * Author: Tanner
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { beforeEach, describe, expect, it } from 'vitest';
import type { PersistentChatSession } from '@osmat/protocol';
import { AgentHubMessageCard } from '../src/components/AgentHubMessageCard';
import { CdsSelect } from '../src/components/CdsSelect';
import {
  computeAcceptedSlashDismissKey,
  resolveComposerAutocomplete,
} from '../src/components/ComposerSlashAndFileMenu';
import { OsmatRemoteTimeline } from '../src/components/OsmatRemoteTimeline';
import { I18nProvider } from '../src/i18n/messages';
import { formatCompactToolDetail } from '../src/lib/liveTurnProgress';
import {
  buildRemoteArchiveKeys,
  getActiveArchiveScope,
  isRemoteItemArchived,
  popArchiveUndoForScope,
  pushArchiveUndo,
  readArchivedRemoteSessionKeys,
  resetArchivedRemoteSessionCacheForTests,
  syncMirroredArchives,
  syncRemoteArchives,
  writeArchivedRemoteSessionKeys,
  type ArchiveUndoEntry,
} from '../src/state/archivedSessionsStore';
import {
  resetAndroidLoopbackTokenCacheForTest,
  resolveLoopbackStreamAuthHeaders,
  setDesktopHubToken,
} from '../src/state/productAndroidBridge';
import { setStoredGatewayBaseUrl } from '../src/state/productApiClient';
import {
  createSidebarArchiveController,
  type SidebarArchiveDeps,
} from '../src/state/sidebarArchiveController';
import type { AgentHubSidebarItem } from '../src/lib/agenthubSessionTree';
import type { OsmatProductStore } from '../src/types/product';

function installMemoryLocalStorage() {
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
      addEventListener: () => {},
      removeEventListener: () => {},
      dispatchEvent: () => true,
    },
    configurable: true,
    writable: true,
  });
}

describe('Osmat v2.7.4 — Running Session Separation, Separate User Media DOM, Persistent Archive & Native Slash Commands', () => {
  beforeEach(() => {
    installMemoryLocalStorage();
    resetArchivedRemoteSessionCacheForTests();
  });

  it('keeps unselected running sessions visually distinct from selected sessions in CSS', () => {
    const css = readFileSync(resolve(import.meta.dirname, '../src/styles/ux-v264.css'), 'utf8');
    expect(css).toMatch(/\.ah-tree-row\.is-live-active:not\(\.selected\)\s*\{[^}]*background:\s*transparent;/s);
    expect(css).toMatch(/\.ah-tree-row\.is-live-active:not\(\.selected\)\s*\{[^}]*border-color:\s*transparent;/s);
  });

  it('renders AgentHub user images above text in a separate sibling DOM container (never inside .ah-user-bubble)', () => {
    const html = renderToStaticMarkup(
      createElement(
        I18nProvider,
        null,
        createElement(AgentHubMessageCard, {
          item: {
            id: 'u-media-1',
            kind: 'user',
            text: 'Check these screenshots please',
            images: [
              { media_type: 'image/png', data: 'AAAA', name: 'shot1.png' },
              { media_type: 'image/png', data: 'BBBB', name: 'shot2.png' },
            ],
          },
          agent: 'antigravity',
          runnerLabel: 'demo-pc',
          isStreaming: false,
          isEn: false,
        }),
      ),
    );
    const mediaPos = html.indexOf('user-msg-media-row');
    const bubblePos = html.indexOf('ah-user-bubble');
    expect(mediaPos).toBeGreaterThan(-1);
    expect(bubblePos).toBeGreaterThan(mediaPos);
    const bubbleSlice = html.slice(bubblePos);
    expect(bubbleSlice).toContain('Check these screenshots please');
    expect(bubbleSlice).not.toContain('<img');
    expect(html.slice(mediaPos, bubblePos)).toContain('<img');

    // Whitespace-only text with images must not render an empty bubble
    const imgOnlyHtml = renderToStaticMarkup(
      createElement(
        I18nProvider,
        null,
        createElement(AgentHubMessageCard, {
          item: {
            id: 'u-media-only',
            kind: 'user',
            text: '   ',
            images: [{ media_type: 'image/png', data: 'AAAA', name: 'only.png' }],
          },
          agent: 'antigravity',
          runnerLabel: 'demo-pc',
          isStreaming: false,
          isEn: false,
        }),
      ),
    );
    expect(imgOnlyHtml).toContain('user-msg-media-row');
    expect(imgOnlyHtml).not.toContain('ah-user-bubble');
  });

  it('renders local Osmat user images above text in a separate sibling DOM container (never inside .remote-message.user)', () => {
    const now = new Date().toISOString();
    const session: PersistentChatSession = {
      sessionId: 'sess-local-img',
      title: 'Image Layout Check',
      workspacePath: '/tmp/ws',
      workspaceLabel: 'ws',
      createdAt: now,
      updatedAt: now,
      pinned: false,
      archived: false,
      messageCount: 1,
      entries: [
        {
          id: 'e1',
          kind: 'user',
          content: 'Local message below image row',
          createdAt: now,
          images: [{ name: 'pic.png', mediaType: 'image/png', dataBase64: 'AAAA' }],
        },
      ],
    };
    const stubStore = {
      activeSession: session,
      models: [],
      streamingRun: null,
      loadingSession: false,
      pendingApproval: null,
      findInChatOpen: false,
      findInChatQuery: '',
      queuedPrompts: [],
      quotes: [],
      checkpoints: [],
      branchPoints: {},
      setFindInChatOpen: () => {},
      setFindInChatQuery: () => {},
      addQuote: () => {},
      editAndResend: async () => {},
      regenerateFromTurn: async () => {},
      switchBranch: async () => {},
      resolvePendingApproval: async () => {},
      pushToast: () => {},
    } as unknown as OsmatProductStore;

    const html = renderToStaticMarkup(
      createElement(
        I18nProvider,
        null,
        createElement(OsmatRemoteTimeline, {
          store: stubStore,
          isMobile: false,
          onSelectPrompt: () => {},
        }),
      ),
    );
    const mediaPos = html.indexOf('user-msg-media-row');
    const articlePos = html.indexOf('class="remote-message user');
    expect(mediaPos).toBeGreaterThan(-1);
    expect(articlePos).toBeGreaterThan(mediaPos);
    const articleSlice = html.slice(articlePos);
    expect(articleSlice).toContain('Local message below image row');
    expect(articleSlice).not.toContain('<img');
  });

  it('merges remote marks, retries offline edits and respects undo during a pending archive', async () => {
    const first = { scope: 'account', revision: 0, keys: [] as string[] };
    const runners = [{ id: 'r1' }];
    const provider = 'p:r1:one';
    const hub = 'h:r1:first';
    writeArchivedRemoteSessionKeys(new Set([provider, hub, 'p:other:local']));
    const offline = async () => { throw new Error('offline'); };
    await syncRemoteArchives(first, runners, offline);
    expect([...readArchivedRemoteSessionKeys()]).toEqual([provider, hub]);
    resetArchivedRemoteSessionCacheForTests();
    expect([...readArchivedRemoteSessionKeys()]).toEqual([provider, hub]);
    const fromPhone = { ...first, revision: 1, keys: ['p:r1:phone'] };
    const sent: Record<string, boolean>[] = [];
    let resolve!: () => void;
    const pause = new Promise<void>(done => { resolve = done; });
    const sync = syncRemoteArchives(fromPhone, runners, async (scope, changes) => {
      sent.push(changes);
      await pause;
      return { scope, revision: sent.length + 1, keys: changes[provider] ? [provider, hub, ...fromPhone.keys] : fromPhone.keys };
    });
    expect(readArchivedRemoteSessionKeys().size).toBe(3);
    writeArchivedRemoteSessionKeys(new Set(fromPhone.keys));
    resolve();
    await sync;
    expect(sent).toEqual([{ [provider]: true, [hub]: true }, { [provider]: false, [hub]: false }]);
    await syncRemoteArchives(first, runners, offline);
    expect([...readArchivedRemoteSessionKeys()]).toEqual(fromPhone.keys);
    await syncRemoteArchives({ ...first, scope: 'different' }, runners, offline);
    expect(readArchivedRemoteSessionKeys().size).toBe(0);
  });

  it('drops a pending mark when a newer phone restore arrives before its acknowledgement', async () => {
    const snapshot = { scope: 'account', revision: 0, keys: [] as string[] };
    const key = 'p:desk:one';
    writeArchivedRemoteSessionKeys(new Set([key]));
    let release!: () => void;
    const pause = new Promise<void>(done => { release = done; });
    const send = async () => {
      await pause;
      return { ...snapshot, revision: 1, keys: [key] };
    };
    const archive = syncRemoteArchives(snapshot, [{ id: 'desk' }], send);
    await syncRemoteArchives({ ...snapshot, revision: 2 }, [], send);
    release();
    await archive;
    expect([...readArchivedRemoteSessionKeys()]).toEqual([]);
  });

  it('allows a second account to sync during a delayed first upload and retires each patch once', async () => {
    const runners = [{ id: 'desk' }];
    const first = { scope: 'first', revision: 0, keys: [] as string[] };
    const second = { scope: 'second', revision: 0, keys: [] as string[] };
    const sent: string[] = [];
    let release!: () => void;
    const pause = new Promise<void>(done => { release = done; });
    const send = async (scope: string, changes: Record<string, boolean>) => {
      sent.push(scope);
      if (scope === first.scope) await pause;
      return { scope, revision: 1, keys: Object.keys(changes) };
    };
    writeArchivedRemoteSessionKeys(new Set(['p:desk:first']));
    const firstUpload = syncRemoteArchives(first, runners, send);
    await syncRemoteArchives(second, runners, send);
    writeArchivedRemoteSessionKeys(new Set(['p:desk:second']));
    release();
    await firstUpload;
    expect([...readArchivedRemoteSessionKeys()]).toEqual(['p:desk:second']);
    await syncRemoteArchives({ ...first, revision: 2 }, runners, send);
    expect(sent).toEqual(['first', 'second']);
    expect([...readArchivedRemoteSessionKeys()]).toEqual([]);
  });

  it('reconciles an archived native Osmat row with the phone view and applies a remote restore', async () => {
    const scope = 'mirror-account';
    const key = 'p:desk:osmat_session';
    const rows = [{ kind: 'local', session: { sessionId: 'session', archived: true },
      mirror: { runnerId: 'desk', providerSessionId: 'osmat_session' } }] as Parameters<typeof syncMirroredArchives>[0];
    const sent: unknown[] = [];
    const send = async (scope: string, changes: Record<string, boolean>) => {
      sent.push(changes);
      return { scope, revision: 1, keys: [key] };
    };
    const received: unknown[] = [];
    const apply = async (id: string, archived?: boolean) => {
      received.push([id, archived]);
      return received.length > 1;
    };
    await syncRemoteArchives({ scope, revision: 0, keys: [] }, [{ id: 'desk' }], send);
    syncMirroredArchives(rows, readArchivedRemoteSessionKeys(), apply);
    await Promise.resolve();
    expect(sent).toEqual([{ [key]: true }]);
    await syncRemoteArchives({ scope, revision: 2, keys: [] }, [{ id: 'desk' }], send);
    syncMirroredArchives(rows, readArchivedRemoteSessionKeys(), apply);
    await Promise.resolve();
    expect(received).toEqual([['session', false]]);
    // A failed local restore must not re-archive the session on the phone.
    await syncRemoteArchives({ scope, revision: 2, keys: [] }, [{ id: 'desk' }], send);
    syncMirroredArchives(rows, readArchivedRemoteSessionKeys(), apply);
    syncMirroredArchives(rows, readArchivedRemoteSessionKeys(), apply);
    await Promise.resolve();
    expect(received).toEqual([['session', false], ['session', false]]);
    expect(sent).toHaveLength(1);
  });

  it('preserves ABA re-archive under interleaved rev 2 restore and stale rev 1 ack without duplicate resends', async () => {
    const scope = 'aba-account';
    const key = 'p:desk:aba-session';
    const sent: Record<string, boolean>[] = [];
    let releaseRev1!: () => void;
    const pauseRev1 = new Promise<void>((done) => { releaseRev1 = done; });
    const send = async (sc: string, changes: Record<string, boolean>) => {
      sent.push(changes);
      if (sent.length === 1) {
        await pauseRev1;
        return { scope: sc, revision: 1, keys: [key] };
      }
      const keys = Object.entries(changes).filter(([, v]) => v).map(([k]) => k);
      return { scope: sc, revision: 3, keys };
    };
    await syncRemoteArchives({ scope, revision: 0, keys: [] }, [{ id: 'desk' }], send);
    // Archive (rev 1 in-flight), then remote rev 2 restore arrives, then user toggles off & back on (ABA).
    writeArchivedRemoteSessionKeys(new Set([key]));
    await syncRemoteArchives({ scope, revision: 2, keys: [] }, [{ id: 'desk' }], send);
    writeArchivedRemoteSessionKeys(new Set());
    writeArchivedRemoteSessionKeys(new Set([key]));
    releaseRev1();
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect([...readArchivedRemoteSessionKeys()]).toEqual([key]);
    expect(sent).toEqual([{ [key]: true }, { [key]: true }]);
    // Confirming again with no new edits must never resend confirmed operations.
    await syncRemoteArchives({ scope, revision: 3, keys: [key] }, [{ id: 'desk' }], send);
    expect(sent).toHaveLength(2);
    expect(JSON.parse(localStorage.getItem(`osmat.archivedRemoteSessions.v1.${scope}.pending`) || '{}')).toEqual({});
  });

  it('migrates legacy boolean pending maps and flushes offline batch archives across restart once', async () => {
    const scope = 'legacy-batch';
    const legacyPendingKey = `osmat.archivedRemoteSessions.v1.${scope}.pending`;
    localStorage.setItem('osmat.archivedRemoteSessions.v1.scope', JSON.stringify(scope));
    localStorage.setItem(legacyPendingKey, JSON.stringify({ 'p:r1:old': true, 'p:r1:drop': false }));
    resetArchivedRemoteSessionCacheForTests();
    const sent: Record<string, boolean>[] = [];
    const offline = async () => { throw new Error('offline'); };
    await syncRemoteArchives({ scope, revision: 0, keys: ['p:r1:drop'] }, [{ id: 'r1' }], offline);
    // Offline batch archive adds two more items and survives restart.
    const next = readArchivedRemoteSessionKeys();
    next.add('p:r1:b1');
    next.add('p:r1:b2');
    writeArchivedRemoteSessionKeys(next);
    resetArchivedRemoteSessionCacheForTests();
    expect([...readArchivedRemoteSessionKeys()].sort()).toEqual(['p:r1:b1', 'p:r1:b2', 'p:r1:old']);
    const send = async (sc: string, changes: Record<string, boolean>) => {
      sent.push(changes);
      const keys = Object.entries(changes).filter(([, v]) => v).map(([k]) => k).sort();
      return { scope: sc, revision: 1, keys };
    };
    await syncRemoteArchives({ scope, revision: 0, keys: ['p:r1:drop'] }, [{ id: 'r1' }], send);
    expect(sent).toEqual([{ 'p:r1:old': true, 'p:r1:drop': false, 'p:r1:b1': true, 'p:r1:b2': true }]);
    expect([...readArchivedRemoteSessionKeys()].sort()).toEqual(['p:r1:b1', 'p:r1:b2', 'p:r1:old']);
    // Second sync after confirmation sends zero duplicate patches.
    await syncRemoteArchives({ scope, revision: 1, keys: ['p:r1:b1', 'p:r1:b2', 'p:r1:old'] }, [{ id: 'r1' }], send);
    expect(sent).toHaveLength(1);
  });

  it('guards async mirror callbacks by account scope so switching accounts never leaks state', async () => {
    const send = async (scope: string, changes: Record<string, boolean>) => ({
      scope, revision: 1, keys: Object.keys(changes).filter((k) => changes[k]),
    });
    const rows = [{
      kind: 'local',
      session: { sessionId: 'shared-id', archived: false },
      mirror: { runnerId: 'desk', providerSessionId: 'osmat_shared-id' },
    }] as Parameters<typeof syncMirroredArchives>[0];
    await syncRemoteArchives({ scope: 'acct-a', revision: 1, keys: ['p:desk:osmat_shared-id'] }, [{ id: 'desk' }], send);
    let resolveA!: (saved: boolean) => void;
    const pauseA = new Promise<boolean>((done) => { resolveA = done; });
    syncMirroredArchives(rows, readArchivedRemoteSessionKeys(), () => pauseA);
    // Switch to account B while account A's mirror write is still in flight.
    await syncRemoteArchives({ scope: 'acct-b', revision: 1, keys: ['p:desk:osmat_shared-id'] }, [{ id: 'desk' }], send);
    const bApplied: Array<[string, boolean | undefined]> = [];
    syncMirroredArchives(rows, readArchivedRemoteSessionKeys(), async (id, archived) => {
      bApplied.push([id, archived]);
      return true;
    });
    await Promise.resolve();
    expect(bApplied).toEqual([['shared-id', true]]);
    // Resolving account A's stale callback after switching to B must not write acct-a.native.
    resolveA(true);
    await Promise.resolve();
    expect(localStorage.getItem('osmat.archivedRemoteSessions.v1.acct-a.native')).toBeNull();
    expect(JSON.parse(localStorage.getItem('osmat.archivedRemoteSessions.v1.acct-b.native') || '[]')).toEqual(['shared-id']);
  });

  it('reverses single and batch archive undo entries in LIFO order, preserves uniqueness, and no-ops after account switch', async () => {
    const send = async (scope: string, changes: Record<string, boolean>) => ({
      scope, revision: 1, keys: Object.keys(changes).filter((k) => changes[k]),
    });
    await syncRemoteArchives({ scope: 'acct-undo', revision: 0, keys: [] }, [{ id: 'r1' }], send);
    const scope = getActiveArchiveScope();
    const stack: ArchiveUndoEntry[] = [];
    const s1 = { runnerId: 'r1', providerSessionId: 'u1' };
    const s2 = { runnerId: 'r1', providerSessionId: 'u2' };
    // Push single archive (s1), then mixed batch archive (s2 + duplicate s2 + local l1, l2).
    pushArchiveUndo(stack, { scope, targetArchived: false, remoteRefs: [s1], localSessionIds: [] });
    pushArchiveUndo(stack, { scope, targetArchived: false, remoteRefs: [s2, s2], localSessionIds: ['l1', 'l2', 'l1'] });
    const firstUndo = popArchiveUndoForScope(stack, getActiveArchiveScope());
    expect(firstUndo).toEqual({ scope, targetArchived: false, remoteRefs: [s2], localSessionIds: ['l1', 'l2'] });
    // Switching account must cause remaining undo entries from the old scope to no-op safely.
    await syncRemoteArchives({ scope: 'acct-other', revision: 0, keys: [] }, [{ id: 'r1' }], send);
    expect(popArchiveUndoForScope(stack, getActiveArchiveScope())).toBeNull();
    expect(stack).toHaveLength(0);
  });

  it('routes single local archive and restore through the LIFO sidebar undo stack with scope guard and idempotent undo', async () => {
    const send = async (scope: string, changes: Record<string, boolean>) => ({
      scope, revision: 1, keys: Object.keys(changes).filter((k) => changes[k]),
    });
    await syncRemoteArchives({ scope: 'acct-a', revision: 0, keys: [] }, [{ id: 'r1' }], send);
    const undoStack: ArchiveUndoEntry[] = [];
    const archivedRemote = new Set<string>();
    const localCalls: Array<[string, boolean | undefined, boolean | undefined]> = [];
    const selectedIds: string[] = [];
    const toasts: Array<{ msg: string; actionLabel?: string; onAction?: () => void }> = [];
    let activeSessionId = 'local-1';
    let archiveResult = true;

    const remoteItem = {
      key: 'bound:r1:h1',
      kind: 'bound',
      runnerId: 'r1',
      runnerLabel: 'PC',
      hubSessionId: 'h1',
      providerSessionId: 'p1',
      agent: 'codex',
      title: 'Remote Session',
      workspacePath: '/repo',
      canOpen: true,
      pendingCount: 0,
      status: { dotClass: 'idle', badgeKind: 'none', badgeLabel: '' },
    } as unknown as AgentHubSidebarItem;

    const deps: SidebarArchiveDeps = {
      showArchived: false,
      isEn: false,
      archiveLocation: '',
      get activeSessionId() { return activeSessionId; },
      isRemoteArchived: (ref) => archivedRemote.has(buildRemoteArchiveKeys(ref).join('|')),
      archiveOne: (ref) => {
        const k = buildRemoteArchiveKeys(ref).join('|');
        if (archivedRemote.has(k)) return false;
        archivedRemote.add(k);
        return true;
      },
      unarchiveOne: (ref) => archivedRemote.delete(buildRemoteArchiveKeys(ref).join('|')),
      archiveMany: (refs) => refs.reduce((n, r) => n + (deps.archiveOne(r) ? 1 : 0), 0),
      unarchiveMany: (refs) => refs.reduce((n, r) => n + (deps.unarchiveOne(r) ? 1 : 0), 0),
      archiveLocalSession: async (id, archived, fromMirror) => {
        localCalls.push([id, archived, fromMirror]);
        return archiveResult;
      },
      selectSession: (id) => {
        activeSessionId = id;
        selectedIds.push(id);
      },
      pushToast: (msg, actionLabel, onAction) => {
        toasts.push({ msg, actionLabel, onAction });
      },
    };

    const controller = createSidebarArchiveController(undoStack, () => deps);

    // 1. Archive a remote session, then archive a single local session (interleaved).
    controller.toggleRemoteArchive(remoteItem);
    expect(await controller.archiveLocalSession('local-1', true)).toBe(true);
    expect(localCalls).toEqual([['local-1', true, true]]);
    expect(selectedIds).toEqual(['']);
    expect(undoStack).toHaveLength(2);

    // First Undo pops the single local archive (LIFO), leaving the remote session archived.
    expect(toasts[1]?.actionLabel).toBe('撤销');
    toasts[1]?.onAction?.();
    await Promise.resolve();
    expect(localCalls).toEqual([['local-1', true, true], ['local-1', false, true]]);
    expect(deps.isRemoteArchived(remoteItem)).toBe(true);
    expect(undoStack).toHaveLength(1);

    // Second Undo pops the earlier remote archive; third Undo is an idempotent no-op.
    await controller.runLatestUndo();
    expect(deps.isRemoteArchived(remoteItem)).toBe(false);
    expect(undoStack).toHaveLength(0);
    await controller.runLatestUndo();
    expect(localCalls).toHaveLength(2);

    // 2. Single local restore emits a toast with a working Undo action that re-archives and clears active session.
    activeSessionId = 'local-1';
    expect(await controller.archiveLocalSession('local-1', false)).toBe(true);
    const restoreToast = toasts[toasts.length - 1]!;
    expect(restoreToast.msg).toBe('已恢复对话');
    expect(restoreToast.actionLabel).toBe('撤销');
    restoreToast.onAction?.();
    await Promise.resolve();
    expect(localCalls[localCalls.length - 1]).toEqual(['local-1', true, true]);
    expect(activeSessionId).toBe('');

    // Double-clicking the same restore Undo button is idempotent.
    const callsBeforeDoubleClick = localCalls.length;
    restoreToast.onAction?.();
    await Promise.resolve();
    expect(localCalls).toHaveLength(callsBeforeDoubleClick);

    // 3. Switching account scope blocks stale local undo entries.
    expect(await controller.archiveLocalSession('local-2', true)).toBe(true);
    const staleToast = toasts[toasts.length - 1]!;
    const callsBeforeSwitch = localCalls.length;
    await syncRemoteArchives({ scope: 'acct-b', revision: 0, keys: [] }, [{ id: 'r1' }], send);
    staleToast.onAction?.();
    await Promise.resolve();
    expect(localCalls).toHaveLength(callsBeforeSwitch);
    expect(undoStack).toHaveLength(0);

    // 4. Failed store.archiveSession emits an error toast without Undo and does not push onto undoStack.
    archiveResult = false;
    expect(await controller.archiveLocalSession('local-3', true)).toBe(false);
    const failToast = toasts[toasts.length - 1]!;
    expect(failToast.actionLabel).toBeUndefined();
    expect(undoStack).toHaveLength(0);
  });

  it('drops stale undo entry and toast when account scope switches while single local archive is in flight', async () => {
    const send = async (scope: string, changes: Record<string, boolean>) => ({
      scope, revision: 1, keys: Object.keys(changes).filter((k) => changes[k]),
    });
    await syncRemoteArchives({ scope: 'acct-flight-a', revision: 0, keys: [] }, [{ id: 'r1' }], send);
    const undoStack: ArchiveUndoEntry[] = [];
    const toasts: string[] = [];
    let selected = 'local-flight';
    let finishArchive!: (ok: boolean) => void;
    const inflight = new Promise<boolean>((resolve) => { finishArchive = resolve; });

    const controller = createSidebarArchiveController(undoStack, () => ({
      showArchived: false,
      isEn: true,
      archiveLocation: '',
      activeSessionId: selected,
      isRemoteArchived: () => false,
      archiveOne: () => false,
      unarchiveOne: () => false,
      archiveMany: () => 0,
      unarchiveMany: () => 0,
      archiveLocalSession: () => inflight,
      selectSession: (id) => { selected = id; },
      pushToast: (msg) => { toasts.push(msg); },
    }));

    const pending = controller.archiveLocalSession('local-flight', true);
    await syncRemoteArchives({ scope: 'acct-flight-b', revision: 0, keys: [] }, [{ id: 'r1' }], send);
    finishArchive(true);
    expect(await pending).toBe(true);
    expect(undoStack).toHaveLength(0);
    expect(toasts).toHaveLength(0);
    expect(selected).toBe('local-flight');
  });

  it('blocks stale sidebar archive Undo and drops in-flight undo/toast when gateway URL switches', async () => {
    setStoredGatewayBaseUrl('http://127.0.0.1:4101');
    const undoStack: ArchiveUndoEntry[] = [];
    const localCalls: Array<[string, boolean, boolean]> = [];
    const toasts: Array<{ msg: string; actionLabel?: string; onAction?: () => void }> = [];
    let selected = 'local-gw-1';
    let pendingResolve: ((ok: boolean) => void) | null = null;

    const controller = createSidebarArchiveController(undoStack, () => ({
      showArchived: false,
      isEn: true,
      archiveLocation: '',
      activeSessionId: selected,
      isRemoteArchived: () => false,
      archiveOne: () => false,
      unarchiveOne: () => false,
      archiveMany: () => 0,
      unarchiveMany: () => 0,
      archiveLocalSession: async (id, archived = true, fromMirror = false) => {
        localCalls.push([id, archived, fromMirror]);
        if (pendingResolve) return new Promise<boolean>((resolve) => { pendingResolve = resolve; });
        return true;
      },
      selectSession: (id) => { selected = id; },
      pushToast: (msg, actionLabel, onAction) => { toasts.push({ msg, actionLabel, onAction }); },
    }));

    // 1. Archive on Gateway A, then switch to Gateway B before clicking Undo.
    expect(await controller.archiveLocalSession('local-gw-1', true)).toBe(true);
    expect(undoStack).toHaveLength(1);
    const staleUndoToast = toasts[toasts.length - 1]!;
    expect(staleUndoToast.actionLabel).toBe('Undo');

    setStoredGatewayBaseUrl('http://127.0.0.1:4102');
    staleUndoToast.onAction?.();
    await Promise.resolve();
    expect(localCalls).toEqual([['local-gw-1', true, true]]);
    expect(undoStack).toHaveLength(0);

    // 2. Switching gateway while archiveLocalSession is in flight drops undo entry, toast, and selection clear.
    selected = 'local-gw-2';
    pendingResolve = () => {};
    const inflight = controller.archiveLocalSession('local-gw-2', true);
    setStoredGatewayBaseUrl('http://127.0.0.1:4103');
    pendingResolve(true);
    expect(await inflight).toBe(true);
    expect(undoStack).toHaveLength(0);
    expect(toasts).toHaveLength(1);
    expect(selected).toBe('local-gw-2');
    setStoredGatewayBaseUrl('');
  });

  it('persists single and batch remote session archive state non-destructively across restarts', () => {
    const s1 = { runnerId: 'r1', providerSessionId: 'uuid-1', hubSessionId: 'hub-1' };
    const s2 = { runnerId: 'r1', providerSessionId: 'uuid-2', hubSessionId: 'hub-2' };
    const s3 = { runnerId: 'r2', providerSessionId: 'uuid-3' };

    expect(isRemoteItemArchived(s1, readArchivedRemoteSessionKeys())).toBe(false);

    const next1 = readArchivedRemoteSessionKeys();
    for (const k of buildRemoteArchiveKeys(s1)) next1.add(k);
    writeArchivedRemoteSessionKeys(next1);
    resetArchivedRemoteSessionCacheForTests();
    const afterRestart = readArchivedRemoteSessionKeys();
    expect(isRemoteItemArchived(s1, afterRestart)).toBe(true);
    expect(isRemoteItemArchived({ runnerId: 'r1', providerSessionId: 'uuid-1' }, afterRestart)).toBe(true);
    expect(isRemoteItemArchived({ runnerId: 'r1', hubSessionId: 'hub-1' }, afterRestart)).toBe(true);

    const nextBatch = readArchivedRemoteSessionKeys();
    for (const item of [s2, s3]) {
      for (const k of buildRemoteArchiveKeys(item)) nextBatch.add(k);
    }
    writeArchivedRemoteSessionKeys(nextBatch);
    resetArchivedRemoteSessionCacheForTests();
    const afterBatch = readArchivedRemoteSessionKeys();
    expect(isRemoteItemArchived(s1, afterBatch)).toBe(true);
    expect(isRemoteItemArchived(s2, afterBatch)).toBe(true);
    expect(isRemoteItemArchived(s3, afterBatch)).toBe(true);

    const nextRestore = readArchivedRemoteSessionKeys();
    for (const item of [s1, s3]) {
      for (const k of buildRemoteArchiveKeys(item)) nextRestore.delete(k);
    }
    writeArchivedRemoteSessionKeys(nextRestore);
    resetArchivedRemoteSessionCacheForTests();
    const afterRestore = readArchivedRemoteSessionKeys();
    expect(isRemoteItemArchived(s1, afterRestore)).toBe(false);
    expect(isRemoteItemArchived(s2, afterRestore)).toBe(true);
    expect(isRemoteItemArchived(s3, afterRestore)).toBe(false);
  });

  it('offers routed Codex and ACP commands and keeps Osmat actions local', () => {
    const input = { text: '/', skills: [], workspaceFiles: [], isEn: false };
    for (const agentId of ['antigravity', 'claude_code', 'codex', 'gemini', 'opencode']) {
      expect(resolveComposerAutocomplete({ ...input, agentId })).toBeNull();
    }
    const codexMatch = resolveComposerAutocomplete({
      ...input,
      text: '/go',
      agentId: 'codex',
      codexGoal: true,
    });
    expect(codexMatch?.items).toEqual([expect.objectContaining({ label: '/goal', insertText: '/goal ' })]);
    const pluginMatch = resolveComposerAutocomplete({
      ...input, agentId: 'opencode', nativeCommands: [{ name: 'review', description: 'Review this change' }],
    });
    expect(pluginMatch?.items).toEqual([expect.objectContaining({ label: '/review', action: 'insert_text', description: 'Review this change' })]);

    const osmatMatch = resolveComposerAutocomplete({
      text: '/rev',
      skills: [],
      workspaceFiles: [],
      isEn: false,
      agentId: 'osmat',
    });
    expect(osmatMatch?.items[0]?.action).toBe('open_review');

    // Parameterless commands (no trailing space, e.g. /diff or /fork) compute dismiss key so next Enter submits cleanly
    expect(computeAcceptedSlashDismissKey('/diff', 5)).toBe('slash:0:diff');
    expect(computeAcceptedSlashDismissKey('/fork', 5)).toBe('slash:0:fork');
    expect(computeAcceptedSlashDismissKey('/swarm ', 7)).toBeNull();
  });

  it('renders CdsSelect with uniform centered icon slot for symmetric sidebar alignment', () => {
    const html = renderToStaticMarkup(
      createElement(CdsSelect, {
        value: 'r1',
        label: '选择工作站',
        variant: 'compact',
        matchTriggerWidth: true,
        options: [
          {
            value: 'r1',
            label: 'demo-pc',
            badge: '在线',
            icon: createElement('span', { className: 'remote-status-dot online' }),
          },
        ],
        onChange: () => {},
      }),
    );
    expect(html).toContain('cds-select-icon-slot');
    expect(html).toContain('demo-pc');
    expect(html).not.toContain('demo-pc · 在线');
  });

  it('attaches X-Osmat-Token for desktop :4390 SSE streams (fixes permanent Reconnecting 401 loop)', () => {
    resetAndroidLoopbackTokenCacheForTest();
    expect(resolveLoopbackStreamAuthHeaders('http://127.0.0.1:4390/v3/remote/stream')).toEqual({});
    setDesktopHubToken('desktop-ephemeral-secret');
    expect(resolveLoopbackStreamAuthHeaders('http://127.0.0.1:4390/v3/remote/stream')).toEqual({
      'X-Osmat-Token': 'desktop-ephemeral-secret',
    });
    expect(resolveLoopbackStreamAuthHeaders('https://platform.example.com/v3/remote/stream')).toEqual({});
    resetAndroidLoopbackTokenCacheForTest();
  });

  it('suppresses redacted JSON tool blobs in LiveTurnProgress while preserving real commands and paths', () => {
    expect(
      formatCompactToolDetail({
        id: 't1',
        kind: 'tool',
        command: '{ "EndLine": 160, "Path": "[local_path_redacted]", "StartLine": 1 }',
      }),
    ).toBeNull();
    expect(
      formatCompactToolDetail({
        id: 't2',
        kind: 'tool',
        command: '{ "focus": "Verifying running session events loading" }',
      }),
    ).toBeNull();
    expect(
      formatCompactToolDetail({
        id: 't3',
        kind: 'tool',
        command: '{ "CommandLine": "npm run verify" }',
      }),
    ).toBe('npm run verify');
    expect(
      formatCompactToolDetail({
        id: 't4',
        kind: 'tool',
        command: '{ "Path": "apps/web/src/App.tsx", "StartLine": 10, "EndLine": 40 }',
      }),
    ).toBe('apps/web/src/App.tsx (L10-40)');
  });

  it('uses mathematically seamless 300% 100%->0% no-repeat shimmer loops across sidebar and stage', () => {
    const sbCss = readFileSync(resolve(import.meta.dirname, '../src/styles/agenthub-v263.css'), 'utf8');
    expect(sbCss).toMatch(/\.remote-session-shimmer-label\s*\{[^}]*background-size:\s*300%\s+100%;/s);
    expect(sbCss).toMatch(/\.remote-session-shimmer-label\s*\{[^}]*background-repeat:\s*no-repeat;/s);
    expect(sbCss).toMatch(/@keyframes ah-text-shimmer\s*\{[^}]*0%\s*\{\s*background-position:\s*100%\s+0;\s*\}[^}]*100%\s*\{\s*background-position:\s*0%\s+0;\s*\}/s);

    const craftCss = readFileSync(resolve(import.meta.dirname, '../src/styles/ux-craft.css'), 'utf8');
    expect(craftCss).toMatch(/\.osmat-text-shimmer\s*\{[^}]*background-size:\s*300%\s+100%;/s);
    expect(craftCss).toMatch(/@keyframes osmat-text-shimmer-sweep\s*\{\s*from\s*\{\s*background-position:\s*100%\s+0;\s*\}\s*to\s*\{\s*background-position:\s*0%\s+0;\s*\}\s*\}/);
  });
});
