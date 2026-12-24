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
  disconnectArchiveSync,
  flushArchiveChanges,
  getActiveArchiveScope,
  getArchiveSyncCapability,
  isRemoteItemArchived,
  isUnsupportedArchiveGatewayError,
  popArchiveUndoForScope,
  pushArchiveUndo,
  readArchivedRemoteSessionKeys,
  resetArchivedRemoteSessionCacheForTests,
  subscribeArchiveSyncCapability,
  syncMirroredArchives,
  syncRemoteArchives,
  writeArchivedRemoteSessionKeys,
  type ArchiveFailureKind,
  type ArchiveUndoEntry,
} from '../src/state/archivedSessionsStore';
import {
  resetAndroidLoopbackTokenCacheForTest,
  resolveLoopbackStreamAuthHeaders,
  setDesktopHubToken,
} from '../src/state/productAndroidBridge';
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

  it('classifies HTTP 404/405/501 as unsupported archive endpoints while excluding business 404 codes', () => {
    expect(isUnsupportedArchiveGatewayError(Object.assign(new Error('HTTP_404'), { status: 404, code: 'HTTP_404' }))).toBe(true);
    expect(isUnsupportedArchiveGatewayError(Object.assign(new Error('HTTP_405'), { status: 405, code: 'method_not_allowed' }))).toBe(true);
    expect(isUnsupportedArchiveGatewayError(Object.assign(new Error('HTTP_501'), { status: 501, code: 'not_implemented' }))).toBe(true);
    for (const bizCode of ['session_not_found', 'device_not_found', 'runner_not_found']) {
      expect(isUnsupportedArchiveGatewayError(Object.assign(new Error(bizCode), { status: 404, code: bizCode }))).toBe(false);
      expect(isUnsupportedArchiveGatewayError(Object.assign(new Error('HTTP_404'), { status: 404, payload: { error: bizCode } }))).toBe(false);
    }
    expect(isUnsupportedArchiveGatewayError(Object.assign(new Error('HTTP_503'), { status: 503, code: 'HTTP_503' }))).toBe(false);
    expect(isUnsupportedArchiveGatewayError(new Error('Failed to fetch'))).toBe(false);
  });

  it('stops archive retry loops on HTTP 404/405/501, clears pending queue, preserves local marks, and notifies once reactively', async () => {
    for (const status of [404, 405, 501] as const) {
      installMemoryLocalStorage();
      resetArchivedRemoteSessionCacheForTests();
      const scope = `old-gw-${status}`;
      const runners = [{ id: 'r1' }];
      let attempts = 0;
      const warnings: Array<ArchiveFailureKind | undefined> = [];
      const capEvents: boolean[] = [];
      const unsubscribe = subscribeArchiveSyncCapability(() => {
        capEvents.push(getArchiveSyncCapability().localOnly);
      });
      const sendUnsupported = async () => {
        attempts += 1;
        throw Object.assign(new Error(`HTTP_${status}`), { status, code: `HTTP_${status}` });
      };
      await syncRemoteArchives({ scope, revision: 0, keys: [] }, runners, sendUnsupported, (k) => warnings.push(k), 'https://old.example.com');
      expect(getArchiveSyncCapability().localOnly).toBe(false);
      for (let i = 1; i <= 3; i += 1) {
        const next = readArchivedRemoteSessionKeys();
        next.add(`p:r1:s${i}`);
        writeArchivedRemoteSessionKeys(next);
        await Promise.resolve();
      }
      for (let poll = 0; poll < 5; poll += 1) {
        const res = await syncRemoteArchives({ scope, revision: 0, keys: [] }, runners, sendUnsupported, (k) => warnings.push(k), 'https://old.example.com');
        expect(res).toBe('unsupported');
      }
      expect(await flushArchiveChanges()).toBe('unsupported');
      unsubscribe();
      expect(attempts).toBe(1);
      expect(warnings).toEqual(['unsupported']);
      expect(JSON.parse(localStorage.getItem(`osmat.archivedRemoteSessions.v1.${scope}.pending`) || '{}')).toEqual({});
      expect([...readArchivedRemoteSessionKeys()].sort()).toEqual(['p:r1:s1', 'p:r1:s2', 'p:r1:s3']);
      expect(getArchiveSyncCapability()).toMatchObject({ status: 'unsupported', localOnly: true, reason: `HTTP_${status}` });
      expect(capEvents).toContain(true);
    }
  });

  it('keeps retry queue intact on business 404s and transient errors, then syncs on recovery', async () => {
    const scope = 'modern-gw';
    const runners = [{ id: 'r1' }];
    const warnings: Array<ArchiveFailureKind | undefined> = [];
    let call = 0;
    const send = async (sc: string, changes: Record<string, boolean>) => {
      call += 1;
      if (call === 1) throw Object.assign(new Error('session_not_found'), { status: 404, code: 'session_not_found' });
      if (call === 2) throw Object.assign(new Error('device_not_found'), { status: 404, code: 'device_not_found' });
      if (call === 3) throw Object.assign(new Error('runner_not_found'), { status: 404, code: 'runner_not_found' });
      return { scope: sc, revision: 1, keys: Object.keys(changes).filter((k) => changes[k]) };
    };
    await syncRemoteArchives({ scope, revision: 0, keys: [] }, runners, send, (k) => warnings.push(k), 'https://new.example.com');
    writeArchivedRemoteSessionKeys(new Set(['p:r1:keep']));
    await Promise.resolve();
    expect(getArchiveSyncCapability().status).toBe('unknown');
    expect(getArchiveSyncCapability().localOnly).toBe(false);
    expect(warnings).toEqual(['failed']);
    expect(Object.keys(JSON.parse(localStorage.getItem(`osmat.archivedRemoteSessions.v1.${scope}.pending`) || '{}'))).toEqual(['p:r1:keep']);
    expect(await syncRemoteArchives({ scope, revision: 0, keys: [] }, runners, send, (k) => warnings.push(k), 'https://new.example.com')).toBe('failed');
    expect(await syncRemoteArchives({ scope, revision: 0, keys: [] }, runners, send, (k) => warnings.push(k), 'https://new.example.com')).toBe('failed');
    expect(await syncRemoteArchives({ scope, revision: 0, keys: [] }, runners, send, (k) => warnings.push(k), 'https://new.example.com')).toBe('synced');
    expect(getArchiveSyncCapability()).toMatchObject({ status: 'supported', localOnly: false });
    expect(JSON.parse(localStorage.getItem(`osmat.archivedRemoteSessions.v1.${scope}.pending`) || '{}')).toEqual({});
  });

  it('resets unsupported archive capability when switching account, gateway origin, or reconnecting', async () => {
    const runners = [{ id: 'r1' }];
    const sendUnsupported = async () => {
      throw Object.assign(new Error('HTTP_404'), { status: 404, code: 'HTTP_404' });
    };
    const syncedScopes: string[] = [];
    const sendOk = async (sc: string, changes: Record<string, boolean>) => {
      syncedScopes.push(sc);
      return { scope: sc, revision: 1, keys: Object.keys(changes).filter((k) => changes[k]) };
    };
    await syncRemoteArchives({ scope: 'acct-a', revision: 0, keys: [] }, runners, sendUnsupported, undefined, 'https://old.example.com');
    writeArchivedRemoteSessionKeys(new Set(['p:r1:a1']));
    await Promise.resolve();
    expect(getArchiveSyncCapability().status).toBe('unsupported');
    // Switching to another account clears unsupported capability and resumes sync.
    await syncRemoteArchives({ scope: 'acct-b', revision: 0, keys: [] }, runners, sendOk, undefined, 'https://old.example.com');
    expect(getArchiveSyncCapability().localOnly).toBe(false);
    writeArchivedRemoteSessionKeys(new Set(['p:r1:b1']));
    await Promise.resolve();
    expect(getArchiveSyncCapability().status).toBe('supported');
    // Switching to a newer gateway origin with the same account scope resumes sync.
    await syncRemoteArchives({ scope: 'acct-a', revision: 0, keys: [] }, runners, sendOk, undefined, 'https://new.example.com');
    expect(getArchiveSyncCapability().localOnly).toBe(false);
    writeArchivedRemoteSessionKeys(new Set(['p:r1:a2']));
    await Promise.resolve();
    expect(getArchiveSyncCapability().status).toBe('supported');
    // Returning to old origin still remembers unsupported, until disconnectArchiveSync() resets it.
    await syncRemoteArchives({ scope: 'acct-a', revision: 0, keys: [] }, runners, sendUnsupported, undefined, 'https://old.example.com');
    expect(getArchiveSyncCapability().status).toBe('unsupported');
    disconnectArchiveSync();
    await syncRemoteArchives({ scope: 'acct-a', revision: 0, keys: [] }, runners, sendOk, undefined, 'https://old.example.com');
    expect(getArchiveSyncCapability().localOnly).toBe(false);
    writeArchivedRemoteSessionKeys(new Set(['p:r1:a3']));
    await Promise.resolve();
    expect(getArchiveSyncCapability().status).toBe('supported');
    expect(syncedScopes).toEqual(['acct-b', 'acct-a', 'acct-a']);
  });
});
