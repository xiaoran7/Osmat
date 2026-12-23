import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  aggregateFileDiffs,
  extractAllToolDiffs,
  extractSessionDiffsFromItems,
} from '../src/lib/universalDiffParser';
import { computeStatusLabelTransitionDelayMs } from '../src/components/LiveTurnProgress';
import { enrichSessionsWithRunners, type AgentHubSidebarItem } from '../src/lib/agenthubSessionTree';
import {
  conversationSelectionKey,
  filterConversations,
  partitionConversationsByTab,
  pickVisibleBatchItems,
} from '../src/lib/conversationList';
import {
  buildConnectingSessionPlaceholder,
  mergeSlimRunnersWithoutFlash,
  shouldRejectRegressiveBackgroundSnapshot,
  stabilizeEvents,
  stabilizeRunners,
  stabilizeSessions,
  stabilizeTranscriptItems,
} from '../src/state/agentHubDiff';
import {
  createRunnerHelloTracker,
  HELLO_READY_THROTTLE_MS,
  HELLO_TTL_MS,
} from '../src/state/agentHubHelloTracker';
import { retainMissingSessions } from '../src/lib/agenthubRemoteClient';
import { applyBindingUpdatesToSessions } from '../src/state/agentHubFsm';
import { remoteWorkState, syncAndroidWork } from '../src/state/useAppNotifications';
import type { RemoteEventEnvelope, RemoteRunnerInfo, RemoteSessionInfo } from '../src/lib/agenthubRemoteFold';

describe('Android background work tracking', () => {
  const session: RemoteSessionInfo = {
    runnerId: 'pc', hubSessionId: 'one', title: 'First', agent: 'codex', workspacePath: '.',
    online: true, controlConnected: true, executionState: 'running', currentTurnId: 'turn', hostGeneration: 'g',
  };
  const store: Parameters<typeof syncAndroidWork>[0] = {
    configured: true, fromCache: false, sessions: [session], activeSession: session, activeItems: [], activePlanSteps: [],
    runners: [{ id: 'pc', deviceName: 'Studio', online: true, hostGeneration: 'g', workspaces: [], workspaceLabels: {},
      remoteFsSupported: false, candidates: [] }],
  };

  it('shows all running sessions in an enabled overlay without subscribing to extra notifications', () => {
    const updates: Array<Record<string, unknown>> = [];
    const sessions = [session, { ...session, hubSessionId: 'other' }];
    syncAndroidWork({ ...store, sessions }, new Map(), value => updates.push(JSON.parse(value)), true, false, true);
    expect(updates.map(item => [item.hubSessionId, item.notifyOnFinish])).toEqual([['one', true], ['other', false]]);
  });

  it('only notifies for observed work and keeps its identity when changing chats', () => {
    const updates: Array<Record<string, unknown>> = [];
    const tracked = new Map();
    const other = { ...session, hubSessionId: 'other', currentTurnId: 'different' };
    const sync = (sessions: RemoteSessionInfo[], activeSession: RemoteSessionInfo | null) =>
      syncAndroidWork({ ...store, sessions, activeSession },
        tracked, update => updates.push(JSON.parse(update)));
    sync([session, other], session);
    sync([session, other], null);
    expect(updates).toHaveLength(1);
    expect(updates[0]).toMatchObject({ start: true, turnId: 'turn', hubSessionId: 'one', state: 'running' });
    sync([{ ...session, online: false }], null);
    expect(updates.at(-1)).toMatchObject({ state: 'workstation_offline' });
    const done = { ...session, executionState: 'idle', currentTurnId: null };
    sync([done, other], other);
    sync([done, other], other);
    expect(updates.slice(2)).toMatchObject([
      { state: 'idle', hubSessionId: 'one', turnId: 'turn' },
      { state: 'running', hubSessionId: 'other', start: true },
    ]);
  });

  it('does not interpret stale desktop flags, connection states or approvals as executing', () => {
    for (const executionState of ['idle', 'completed', 'interrupted', 'cancelled', 'failed']) {
      expect(remoteWorkState({ ...session, controlConnected: false, desktopActive: true, executionState })).toBe(executionState);
    }
    expect(remoteWorkState({ ...session, executionState: 'not_running' })).toBe('unknown');
    expect(remoteWorkState({ ...session, executionState: 'waiting_approval' })).toBe('waiting');
    expect(remoteWorkState({ ...session, executionState: 'awaiting_input' })).toBe('waiting_input');
  });

  it('shows a window around the live plan step and does not attach an old plan to a replacement turn', () => {
    const tracked = new Map();
    const updates: string[] = [];
    const planned: typeof store = {
      ...store, activeItems: [{ id: 'u', kind: 'user' as const, text: 'private', turnId: 'turn' }],
      activePlanSteps: (['completed', 'completed', 'in_progress', 'pending', 'pending', 'pending'] as const).map((status, index) =>
        ({ step: `Step ${index + 1}`, status })),
    };
    syncAndroidWork(planned, tracked, update => updates.push(update));
    const first = JSON.parse(updates[0]!);
    expect(first).toMatchObject({ deviceName: 'Studio', agent: 'Codex', step: 'Step 3', totalSteps: 6, completedSteps: 2 });
    expect(first.steps).toMatchObject([{ label: 'Step 2' }, { label: 'Step 3', status: 'running' },
      { label: 'Step 4' }, { label: 'Step 5' }]);
    const next = { ...session, currentTurnId: 'next' };
    syncAndroidWork({ ...planned, sessions: [next], activeSession: next }, tracked, update => updates.push(update));
    expect(updates[1]).not.toContain('Step');
  });

  it('never sends tool arguments, unknown tool names or assistant text to the overlay and respects hidden tools', () => {
    const tracked = new Map();
    const updates: string[] = [];
    const items: typeof store.activeItems = [
      { id: 'old', turnId: 'old', kind: 'tool', text: '', title: 'read_file', status: 'running' },
      { id: 'unknown', kind: 'tool', text: '', title: 'private', status: 'completed' },
      { id: 'tool', kind: 'tool', text: 'private', title: '文件修改 · private', command: 'private', status: 'running' },
    ];
    const sync = (showTools: boolean) => syncAndroidWork({ ...store, activeItems: items }, tracked, update => updates.push(update), showTools);
    sync(true);
    expect(JSON.parse(updates[0]!)).toMatchObject({ step: '正在编辑文件', steps: [{ label: '使用工具' }, { label: '编辑文件' }] });
    sync(false);
    expect(JSON.parse(updates[1]!).steps).toBeUndefined();
    items[2]!.status = 'completed';
    items.push({ id: 'reply', kind: 'assistant', text: 'private answer', phase: 'final_answer' });
    sync(true);
    items[3]!.text += ' more';
    sync(true);
    expect(updates).toHaveLength(3);
    expect(JSON.parse(updates[2]!).step).toBe('正在回复');
    expect(updates.join('')).not.toContain('private');
  });

  it('keeps unknown status separate from completion when a turn disappears', () => {
    const binding = { hub_session_id: 'one', provider_session_id: '', workspace_path: '.', host_generation: 'g',
      execution_state: 'unknown', control_connected: true, current_turn_id: null };
    const updated = applyBindingUpdatesToSessions([session], [{ runnerId: 'pc', binding }], [], 100);
    const pending = enrichSessionsWithRunners(updated, [])[0]!;
    expect(remoteWorkState(pending)).toBe('unknown');
    const desktop = { ...pending, controlConnected: false, desktopActive: true };
    expect(remoteWorkState(enrichSessionsWithRunners([desktop], [])[0]!)).toBe('running');
    const preview = enrichSessionsWithRunners([{ ...desktop, providerSessionId: 'native' }], [{
      id: 'pc', online: true, hostGeneration: 'g', workspaces: [], workspaceLabels: {},
      remoteFsSupported: false,
      candidates: [{ provider: 'codex', providerSessionId: 'native', title: 'Desktop', workspacePath: '.', desktopActive: true }],
    }])[0]!;
    const updates: string[] = [];
    syncAndroidWork({ ...store, sessions: [preview], activeSession: preview },
      new Map(), update => updates.push(update));
    expect(JSON.parse(updates[0]!)).toMatchObject({ desktopSessionId: 'native', state: 'running', turnId: '' });
  });

  it('tracks a replacement turn even with an unchanged timestamp and releases missing sessions silently', () => {
    const tracked = new Map();
    const updates: Array<Record<string, unknown>> = [];
    const sync = (sessions: RemoteSessionInfo[], fromCache = false) =>
      syncAndroidWork({ ...store, sessions, activeSession: sessions[0] ?? null, fromCache },
        tracked, update => updates.push(JSON.parse(update)));
    const first = { ...session, hubSessionId: 'same-time', lastActivityAtMs: Date.now() - 500 };
    sync([first]);
    sync([{ ...first, currentTurnId: 'next' }]);
    sync([], true);
    expect(updates).toHaveLength(2);
    expect(updates[1]).toMatchObject({ turnId: 'next', start: true });
    sync([]);
    expect(updates.at(-1)).toMatchObject({ turnId: 'next', state: 'stopped' });
    expect(tracked.size).toBe(0);
  });
});

describe('Universal Multi-Agent Differ (ALL Agents + Osmat Native)', () => {
  it('extracts Claude Code Edit, MultiEdit, Write & NotebookEdit diffs', () => {
    const editRes = extractAllToolDiffs({
      title: 'Edit: src/app.ts',
      command: JSON.stringify({
        file_path: 'src/app.ts',
        old_string: 'const x = 1;\nconst y = 2;',
        new_string: 'const x = 1;\nconst y = 99;\nconst z = 3;',
      }),
    });
    expect(editRes?.diffs).toHaveLength(1);
    expect(editRes!.diffs[0]!.filePath).toBe('src/app.ts');
    expect(editRes!.diffs[0]!.added).toBe(2);
    expect(editRes!.diffs[0]!.removed).toBe(1);

    const multiRes = extractAllToolDiffs({
      title: 'MultiEdit: src/multi.ts',
      command: JSON.stringify({
        file_path: 'src/multi.ts',
        edits: [
          { old_string: 'a = 1', new_string: 'a = 2' },
          { old_string: 'b = 3', new_string: 'b = 4' },
        ],
      }),
    });
    expect(multiRes?.diffs).toHaveLength(1);
    expect(multiRes!.diffs[0]!.added).toBe(2);
    expect(multiRes!.diffs[0]!.removed).toBe(2);

    const writeRes = extractAllToolDiffs({
      title: 'Write: docs/new.md',
      command: JSON.stringify({
        file_path: 'docs/new.md',
        content: '# Hello\nLine 2\n',
      }),
    });
    expect(writeRes?.diffs[0]?.status).toBe('added');
    expect(writeRes?.diffs[0]?.added).toBe(2);
  });

  it('extracts Codex multi-file apply_patch diffs', () => {
    const patch = [
      '*** Begin Patch',
      '*** Update File: src/a.rs',
      '@@ -1,2 +1,2 @@',
      '-fn old() {}',
      '+fn fixed() {}',
      '*** Add File: src/b.rs',
      '+pub const OK: bool = true;',
      '*** Delete File: src/old.rs',
      '-pub const DEAD: bool = false;',
      '*** End Patch',
    ].join('\n');

    const res = extractAllToolDiffs({ title: 'apply_patch', command: patch });
    expect(res?.diffs).toHaveLength(3);
    expect(res!.diffs[0]!.filePath).toBe('src/a.rs');
    expect(res!.diffs[0]!.status).toBe('modified');
    expect(res!.diffs[1]!.filePath).toBe('src/b.rs');
    expect(res!.diffs[1]!.status).toBe('added');
    expect(res!.diffs[2]!.filePath).toBe('src/old.rs');
    expect(res!.diffs[2]!.status).toBe('deleted');
  });

  it('extracts Antigravity edit_file (single & Edits[]), replace_file_content & multi_replace_file_content', () => {
    const agEdits = extractAllToolDiffs({
      title: 'edit_file: apps/web/src/App.tsx',
      command: JSON.stringify({
        Path: 'apps/web/src/App.tsx',
        Edits: [
          { Target: 'oldOne()', Replacement: 'newOne()' },
          { Target: 'oldTwo()', Replacement: 'newTwo()\nextra()' },
        ],
      }),
    });
    expect(agEdits?.diffs).toHaveLength(1);
    expect(agEdits!.diffs[0]!.added).toBe(3);
    expect(agEdits!.diffs[0]!.removed).toBe(2);

    const agMultiReplace = extractAllToolDiffs({
      title: 'multi_replace_file_content',
      command: JSON.stringify({
        TargetFile: 'packages/core/mod.ts',
        ReplacementChunks: [
          { TargetContent: 'alpha', ReplacementContent: 'beta' },
        ],
      }),
    });
    expect(agMultiReplace?.diffs[0]?.filePath).toBe('packages/core/mod.ts');
    expect(agMultiReplace?.diffs[0]?.added).toBe(1);
    expect(agMultiReplace?.diffs[0]?.removed).toBe(1);
  });

  it('extracts Gemini / OpenCode / Cursor / Qwen / ACP & Search-Replace blocks', () => {
    const acp = extractAllToolDiffs({
      title: 'fileChange',
      command: JSON.stringify({
        changes: [
          { path: 'src/one.ts', oldText: 'v1', newText: 'v2' },
          { path: 'src/two.ts', old_str: 'foo', new_str: 'bar' },
        ],
      }),
    });
    expect(acp?.diffs).toHaveLength(2);

    const sr = extractAllToolDiffs({
      title: 'search_replace: src/qwen.py',
      command: '<<<<<<< SEARCH\nx = 1\n=======\nx = 2\ny = 3\n>>>>>>> REPLACE',
    });
    expect(sr?.diffs[0]?.filePath).toBe('src/qwen.py');
    expect(sr?.diffs[0]?.added).toBe(2);
    expect(sr?.diffs[0]?.removed).toBe(1);
  });

  it('aggregates multiple edits to the same file across a session cleanly', () => {
    const sessionDiffs = extractSessionDiffsFromItems([
      { kind: 'user', text: 'fix bug' },
      {
        kind: 'tool',
        title: 'Edit: src/a.ts',
        command: JSON.stringify({ file_path: 'src/a.ts', old_string: 'one', new_string: 'ONE' }),
      },
      {
        kind: 'tool',
        title: 'Edit: src/a.ts',
        command: JSON.stringify({ file_path: './src/a.ts', old_string: 'two', new_string: 'TWO\nTHREE' }),
      },
    ]);
    expect(sessionDiffs).toHaveLength(1);
    expect(sessionDiffs[0]!.added).toBe(3);
    expect(sessionDiffs[0]!.removed).toBe(2);

    const combined = aggregateFileDiffs(sessionDiffs);
    expect(combined).toHaveLength(1);
  });
});

describe('Live turn anti-flicker stability', () => {
  it('detects middle replacements and trimming even when both ends are reused', async () => {
    const items = ['a', 'b', 'c'].map(id => ({ id, images: [{ data: id }] }));
    const changed = [items[0], { id: 'b', images: [{ data: 'new' }] }, items[2]];
    const snapshot = (rows: unknown[]) => ({
      cursor: 1, runner_id: 'r', payload: { event: { kind: 'history/snapshot', raw: { params: { items: rows } } } },
    });
    const before = [snapshot(items)];
    for (const rows of [changed, [items[0], items[2]]]) {
      const next = [snapshot(rows)];
      expect(stabilizeEvents(before, next)).toBe(next);
    }
    const events = items.map((item, i) => ({ cursor: i, runner_id: 'r', payload: { item } }));
    const replaced = [...events];
    replaced[1] = { ...events[1]!, payload: { item: changed[1]! } };
    expect(stabilizeEvents(events, replaced)).toBe(replaced);
    expect(stabilizeEvents(events, structuredClone(events))).toBe(events);
    const other = [{ ...before[0]!, runner_id: 'other' }];
    expect(stabilizeEvents(before, other)).toBe(other);
    const cache = await import('../src/state/agentHubPreload');
    cache.setCachedRemoteSessionEvents('r', 'hub', before, 1);
    expect(cache.getCachedRemoteSessionEvents('r', 'hub')?.events).toBe(before);
    cache.clearCachedRemoteSessionEvents();
    expect(cache.getCachedRemoteSessionEvents('r', 'hub')).toBeFalsy();
  });

  it('stabilizeEvents ignores volatile cursor/binding ticks when snapshot items are unchanged', () => {
    const items = [{ id: '1', role: 'user', text: 'hi' }, { id: '2', role: 'assistant', text: 'hello' }];
    const prev: RemoteEventEnvelope[] = [
      {
        cursor: 1,
        runner_id: 'r1',
        payload: { type: 'event', event: { kind: 'history/snapshot', binding: { ts: 100 }, raw: { params: { items } } } },
      },
    ];
    const next: RemoteEventEnvelope[] = [
      {
        cursor: 99,
        runner_id: 'r1',
        payload: { type: 'event', event: { kind: 'history/snapshot', binding: { ts: 200 }, raw: { params: { items: structuredClone(items) } } } },
      },
    ];
    expect(stabilizeEvents(prev, next)).toBe(prev);
    expect(shouldRejectRegressiveBackgroundSnapshot(prev, [])).toBe(true);
  });

  it('keeps Codex rendering and the selected title while a discovered thread has no binding', () => {
    const target = { runnerId: 'local', hubSessionId: '00000000-0000-4000-8000-000000000001' };
    const candidate = {
      provider: 'codex', providerSessionId: target.hubSessionId, title: '看图', workspacePath: 'project',
    };
    const runner: RemoteRunnerInfo = {
      id: target.runnerId, online: true, hostGeneration: 'g1', workspaces: [], workspaceLabels: {},
      remoteFsSupported: true, candidates: [candidate],
    };
    expect(buildConnectingSessionPlaceholder(target, [runner])).toMatchObject({
      agent: 'codex', title: '看图', workspacePath: 'project', controlConnected: false,
    });
    expect(buildConnectingSessionPlaceholder(target, [{ ...runner, id: 'other' }]).agent).toBe('agenthub');
    expect(buildConnectingSessionPlaceholder(target, [{ ...runner, candidates: [{ ...candidate, provider: 'claude' }] }]).agent).toBe('agenthub');
  });

  it('clears a completed preview and ignores a stale running discovery while preserving the other active session', () => {
    const runner: RemoteRunnerInfo = {
      id: 'r1',
      online: true,
      localDirect: true,
      hostGeneration: 'g1',
      workspaces: [],
      workspaceLabels: {},
      remoteFsSupported: true,
      candidates: [
        {
          providerSessionId: 'ag_123',
          workspacePath: 'D:/DemoSpace',
          title: 'Agent-Nexus Simil',
          provider: 'antigravity',
          desktopActive: true,
          executionState: 'idle',
          lastActivityAtMs: 100,
        },
      ],
    };

    const baseSession: RemoteSessionInfo = {
      hubSessionId: 'h1',
      runnerId: 'r1',
      title: 'Agent-Nexus Simil',
      agent: 'antigravity',
      workspacePath: 'D:/DemoSpace',
      executionState: 'idle',
      controlConnected: false,
      hostGeneration: 'g1',
      online: true,
      providerSessionId: 'ag_123',
    };

    const enriched = enrichSessionsWithRunners([baseSession], [runner]);
    expect(enriched[0]!.executionState).toBe('running');
    expect(enriched[0]!.desktopActive).toBe(true);

    const afterBinding = applyBindingUpdatesToSessions(
      [...enriched, { ...baseSession, hubSessionId: 'h2', providerSessionId: 'ag_456', executionState: 'running' }],
      [
        {
          runnerId: 'r1',
          provider: 'antigravity',
          binding: {
            hub_session_id: 'h1',
            provider_session_id: 'ag_123',
            workspace_path: 'D:/DemoSpace',
            execution_state: 'completed',
            control_connected: false,
          } as Parameters<typeof applyBindingUpdatesToSessions>[1][number]['binding'],
        },
      ],
      [runner],
      200,
    );
    const hydrated = enrichSessionsWithRunners(afterBinding, [runner]);
    expect(hydrated.map(({ executionState, desktopActive }) => [executionState, desktopActive])).toEqual([
      ['completed', false], ['running', true],
    ]);
    const restarted = { ...runner, candidates: [{ ...runner.candidates[0]!, lastActivityAtMs: 300 }] };
    expect(enrichSessionsWithRunners(afterBinding, [restarted])[0]?.executionState).toBe('running');

    const settled = { ...runner, candidates: [{ ...runner.candidates[0]!, desktopActive: undefined }] };
    expect(enrichSessionsWithRunners([{ ...enriched[0]!, bindingStateAtMs: 200 }], [settled])[0]?.executionState).toBe('idle');
    const newHost = { ...runner, hostGeneration: 'g2', candidates: [] };
    expect(enrichSessionsWithRunners([
      { ...enriched[0]!, controlConnected: true, currentTurnId: 'old-turn' },
    ], [newHost])[0]).toMatchObject({ executionState: 'idle', controlConnected: false, currentTurnId: null, desktopActive: false });
  });

  it('shows an unowned Codex turn at equal catalog timestamps and preserves a newer binding event', () => {
    const session: RemoteSessionInfo = {
      hubSessionId: 'hub', providerSessionId: 'native', runnerId: 'pc', title: 'Desktop', agent: 'codex',
      executionState: 'idle', controlConnected: false, online: true, hostGeneration: 'g', workspacePath: '.', lastActivityAtMs: 100,
    };
    const runner: RemoteRunnerInfo = {
      id: 'pc', hostGeneration: 'g', online: true, workspaces: [], workspaceLabels: {}, remoteFsSupported: true,
      candidates: [{ provider: 'codex', providerSessionId: 'native', title: 'Desktop', workspacePath: '.', desktopActive: true, executionState: 'running', lastActivityAtMs: 100 }],
    };
    expect(enrichSessionsWithRunners([session], [runner])[0]?.executionState).toBe('running');
    const idleDetail = { runnerId: 'pc', binding: {
      hub_session_id: 'hub', provider_session_id: 'native', workspace_path: '.', host_generation: 'g',
      execution_state: 'idle', control_connected: false, current_turn_id: null,
    } };
    const polled = applyBindingUpdatesToSessions([session], [idleDetail], [runner], 200);
    expect(enrichSessionsWithRunners(polled, [runner])[0]?.executionState).toBe('running');
    const firstDetail = applyBindingUpdatesToSessions([], [idleDetail], [runner], 200);
    expect(enrichSessionsWithRunners(firstDetail, [runner])[0]?.executionState).toBe('running');
    const ended = applyBindingUpdatesToSessions([{ ...session, executionState: 'running' }], [idleDetail], [runner], 200);
    expect(enrichSessionsWithRunners(ended, [runner])[0]?.executionState).toBe('idle');
    expect(enrichSessionsWithRunners([{ ...session, executionState: 'completed', bindingStateAtMs: 200 }], [runner])[0]?.executionState).toBe('completed');
    runner.candidates = [{ ...runner.candidates[0]!, desktopActive: false, executionState: 'idle' }];
    const live = { ...session, executionState: 'running', lastActivityAtMs: undefined, currentTurnId: null };
    const stopped = stabilizeSessions([live], [session], 200);
    const staleHello = { ...runner, candidates: [{ ...runner.candidates[0]!, desktopActive: true, executionState: 'running' }] };
    expect(enrichSessionsWithRunners(stopped, [staleHello])[0]?.executionState).toBe('idle');
    expect(stabilizeSessions(stopped, [live], 150)).toBe(stopped);
    expect(stabilizeSessions(stopped, [session], 250)).toBe(stopped);
    const restarted = stabilizeSessions(stopped, [live], 300);
    expect(enrichSessionsWithRunners(restarted, [runner])[0]?.executionState).toBe('running');
    expect(enrichSessionsWithRunners([live], [runner])[0]).toMatchObject({ executionState: 'running', desktopActive: true });
    expect(enrichSessionsWithRunners([{ ...live, executionState: 'awaiting_input' }], [runner])[0]?.executionState).toBe('awaiting_input');
    expect(enrichSessionsWithRunners([{ ...live, executionState: 'cancelled' }], [runner])[0]?.executionState).toBe('cancelled');
    expect(enrichSessionsWithRunners([{ ...session, executionState: 'running', bindingStateAtMs: 200 }], [runner])[0]?.executionState).toBe('running');
    expect(enrichSessionsWithRunners([{ ...session, executionState: 'running' }], [runner])[0]?.executionState).toBe('idle');
  });

  it('refreshes a replaced image even when the attachment count stays the same', () => {
    const message = (data: string) => ({
      id: 'image', kind: 'user' as const, text: '看图', images: [{ media_type: 'image/png', data }],
    });
    const prev = [message('AQ==')];
    expect(stabilizeTranscriptItems(prev, [message('AQ==')])).toBe(prev);
    expect(stabilizeTranscriptItems(prev, [message('Ag==')])).toEqual([message('Ag==')]);
  });

  it('stabilizeTranscriptItems reuses unchanged item object references', () => {
    const a = { id: 'm1', kind: 'assistant' as const, text: 'hello' };
    const b = { id: 'm2', kind: 'tool' as const, text: '', title: 'read_file' };
    const prev = [a, b];
    const next = [
      { id: 'm1', kind: 'assistant' as const, text: 'hello' },
      { id: 'm2', kind: 'tool' as const, text: '', title: 'read_file' },
    ];
    expect(stabilizeTranscriptItems(prev, next)).toBe(prev);
  });
});

describe('UI layout & CSS invariants for Images 1-4', () => {
  const stylesDir = resolve(process.cwd(), 'apps/web/src/styles');
  const readCss = (name: string) => readFileSync(resolve(stylesDir, name), 'utf8');

  it('removes thick 3px clay left border bar from selected session rows (Image 2)', () => {
    const ahCss = readCss('agenthub-v263.css');
    const shellCss = readCss('remote-shell.css');
    const prodCss = readCss('product-v2.css');

    expect(ahCss).not.toMatch(/\.ah-tree-row\.selected[\s\S]{0,160}border-left/);
    expect(shellCss).not.toMatch(/\.remote-session\.selected[\s\S]{0,160}border-left/);
    expect(prodCss).not.toMatch(/\.session-row\.selected[\s\S]{0,160}border-left/);
  });

  it('enforces anti-wrap on right sidebar primary nav labels (Image 3) & thin arrowless scrollbar (Image 1)', () => {
    const ctxCss = readCss('context-sidebar.css');
    expect(ctxCss).toMatch(/\.ctx-nav-left\s*\{[\s\S]*?flex-shrink:\s*0;[\s\S]*?white-space:\s*nowrap;/);

    const tokensCss = readCss('cds-tokens.css');
    expect(tokensCss).toContain('::-webkit-scrollbar-button');
    expect(tokensCss).toContain('width: 5px;');
    expect(tokensCss).toContain('forced-colors: active');
  });

  it('uses unified fresh 1400ms generic-hold debounce in LiveTurnProgress and keeps all hooks before early return in OsmatContextSidebar', () => {
    // Specific -> Generic: fresh 1400ms hold even after a long-running (5s+) tool, so inter-tool gaps don't flash
    // while prolonged thinking transitions cleanly to "正在思考" after 1400ms.
    expect(computeStatusLabelTransitionDelayMs('正在观察手机屏幕', '正在思考', 5_000)).toBe(1400);
    expect(computeStatusLabelTransitionDelayMs('正在观察手机屏幕', '本机实时同步中…', 8_000)).toBe(1400);
    // Generic -> Specific: immediate transition.
    expect(computeStatusLabelTransitionDelayMs('正在思考', '正在操作手机界面', 100)).toBe(0);
    // Specific -> Specific: enforce 900ms dwell on rapid bursts, immediate after >= 900ms.
    expect(computeStatusLabelTransitionDelayMs('正在读取文件', '正在编辑文件', 200)).toBe(700);
    expect(computeStatusLabelTransitionDelayMs('正在读取文件', '正在编辑文件', 1_200)).toBe(0);

    const liveProgressSrc = readFileSync(
      resolve(process.cwd(), 'apps/web/src/components/LiveTurnProgress.tsx'),
      'utf8',
    );
    expect(liveProgressSrc).not.toContain('lastSpecificRef');

    const sidebarSrc = readFileSync(
      resolve(process.cwd(), 'apps/web/src/components/OsmatContextSidebar.tsx'),
      'utf8',
    );
    const earlyReturnIdx = sidebarSrc.indexOf('if (!store.rightSidebarOpen) return null;');
    expect(earlyReturnIdx).toBeGreaterThan(0);
    const afterEarlyReturn = sidebarSrc.slice(earlyReturnIdx);
    expect(afterEarlyReturn).not.toMatch(/\buse(?:Memo|State|Effect|Callback|Ref)\s*\(/);
  });
});

describe('Discovery metadata preservation, offline badge clearing, and hello TTL tracking', () => {
  it('preserves hydrated runner metadata on full-discovery payloads while authoritatively clearing genuine empty candidates', () => {
    const prev: RemoteRunnerInfo = {
      id: 'ws-1',
      deviceName: 'Studio-PC',
      online: true,
      localDirect: true,
      hostGeneration: 'gen-1',
      workspaces: ['/ws/app'],
      workspaceLabels: { '/ws/app': 'App' },
      availableAgents: [{ id: 'codex', available: true }],
      models: { agents: { codex: [{ id: 'gpt-5.4', displayName: 'GPT-5.4' }] } },
      connectInitialPrompt: true,
      universalPreview: true,
      codexSessionControl: true,
      codexGoal: true,
      sessionRelease: true,
      attachRunning: true,
      remoteFsSupported: true,
      hasFullDiscovery: true,
      discoveryPending: true,
      candidates: [
        { provider: 'codex', providerSessionId: 'stale-cand', workspacePath: '/ws/app', title: 'Stale' },
      ],
    };

    const incomingFullEmpty: RemoteRunnerInfo = {
      id: 'ws-1',
      online: true,
      hostGeneration: 'gen-1',
      workspaces: [],
      workspaceLabels: {},
      remoteFsSupported: true,
      candidates: [],
      hasFullDiscovery: true,
      discoveryPending: true,
    };

    const merged = mergeSlimRunnersWithoutFlash([prev], [incomingFullEmpty])[0]!;
    expect(merged.candidates).toEqual([]);
    expect(merged.hasFullDiscovery).toBe(true);
    expect(merged.discoveryPending).toBe(false);
    expect(merged.localDirect).toBe(true);
    expect(merged.deviceName).toBe('Studio-PC');
    expect(merged.workspaces).toEqual(['/ws/app']);
    expect(merged.workspaceLabels).toEqual({ '/ws/app': 'App' });
    expect(merged.availableAgents).toEqual(prev.availableAgents);
    expect(merged.models).toEqual(prev.models);
    expect(merged.universalPreview).toBe(true);
    expect(merged.codexGoal).toBe(true);

    const incomingNewGen = mergeSlimRunnersWithoutFlash(
      [prev],
      [{ ...incomingFullEmpty, hostGeneration: 'gen-2' }],
    )[0]!;
    expect(incomingNewGen.codexGoal).toBeUndefined();
    expect(incomingNewGen.models).toEqual(prev.models);

    const unchanged = mergeSlimRunnersWithoutFlash(
      [prev],
      [{ ...incomingFullEmpty, candidates: prev.candidates }],
    );
    expect(stabilizeRunners([prev], unchanged)).toEqual([{ ...prev, discoveryPending: false }]);
  });

  it('clears volatile live flags on offline retained runners and sessions while preserving terminal states and non-offline retention', () => {
    const prevRunner: RemoteRunnerInfo = {
      id: 'ws-off',
      online: true,
      hostGeneration: 'gen-1',
      workspaces: ['/ws/app'],
      workspaceLabels: {},
      remoteFsSupported: true,
      hasFullDiscovery: true,
      candidates: [
        {
          provider: 'codex',
          providerSessionId: 'cand-live',
          workspacePath: '/ws/app',
          title: 'Live Candidate',
          executionState: 'running',
          desktopActive: true,
        },
      ],
    };
    const runningSession: RemoteSessionInfo = {
      runnerId: 'ws-off',
      hubSessionId: 'hub-run',
      providerSessionId: 'native-run',
      title: 'Running',
      agent: 'codex',
      workspacePath: '/ws/app',
      executionState: 'running',
      currentTurnId: 'turn-1',
      desktopActive: true,
      controlConnected: true,
      hostGeneration: 'gen-1',
      online: true,
    };
    const completedSession: RemoteSessionInfo = {
      ...runningSession,
      hubSessionId: 'hub-done',
      providerSessionId: 'native-done',
      title: 'Completed',
      executionState: 'completed',
      currentTurnId: null,
      desktopActive: true,
      controlConnected: false,
    };

    const offline = retainMissingSessions(
      { cursor: 0, runners: [], sessions: [] },
      { cursor: 9, runners: [prevRunner], sessions: [runningSession, completedSession] },
      'unavailable',
    );
    expect(offline.runners[0]).toMatchObject({ online: false, hasFullDiscovery: false });
    expect(offline.runners[0]?.candidates[0]?.executionState).toBeUndefined();
    expect(offline.runners[0]?.candidates[0]?.desktopActive).toBeUndefined();
    expect(offline.sessions[0]).toMatchObject({
      hubSessionId: 'hub-run',
      online: false,
      controlConnected: false,
      desktopActive: false,
      executionState: 'idle',
      currentTurnId: null,
    });
    expect(offline.sessions[1]).toMatchObject({
      hubSessionId: 'hub-done',
      online: false,
      controlConnected: false,
      desktopActive: false,
      executionState: 'completed',
    });

    const pending = retainMissingSessions(
      { cursor: 0, runners: [], sessions: [] },
      { cursor: 9, runners: [prevRunner], sessions: [runningSession] },
      'pending',
    );
    expect(pending.runners[0]).toBe(prevRunner);
    expect(pending.sessions[0]).toBe(runningSession);
  });

  it('tracks hello TTL only on success, keeps 1.5s burst throttle across rapid failures, and enforces latest-wins ordering', () => {
    const tracker = createRunnerHelloTracker();
    const t0 = 100_000;
    expect(tracker.isStale('r1', t0)).toBe(true);

    // Failed wake attempt must not poison HELLO_TTL_MS, while preserving 1.5s burst throttle for non-forced events
    const first = tracker.beginAttempt('r1', t0, false);
    expect(first.allowed).toBe(true);
    if (!first.allowed) return;
    expect(tracker.finishAttempt('r1', first.token, false, t0 + 400)).toBe(true);
    expect(tracker.isStale('r1', t0 + 500)).toBe(true);

    const burstThrottled = tracker.beginAttempt('r1', t0 + 500, false);
    expect(burstThrottled.allowed).toBe(false);
    if (!burstThrottled.allowed) {
      expect(burstThrottled.retryAfterMs).toBeGreaterThanOrEqual(200);
      expect(burstThrottled.retryAfterMs).toBeLessThanOrEqual(HELLO_READY_THROTTLE_MS + 50);
    }

    // Forced retry or post-throttle retry succeeds and arms HELLO_TTL_MS
    const retry = tracker.beginAttempt('r1', t0 + HELLO_READY_THROTTLE_MS, false);
    expect(retry.allowed).toBe(true);
    if (!retry.allowed) return;
    expect(tracker.finishAttempt('r1', retry.token, true, t0 + HELLO_READY_THROTTLE_MS + 200)).toBe(true);
    expect(tracker.isStale('r1', t0 + HELLO_READY_THROTTLE_MS + 200 + HELLO_TTL_MS - 1)).toBe(false);
    expect(tracker.isStale('r1', t0 + HELLO_READY_THROTTLE_MS + 200 + HELLO_TTL_MS)).toBe(true);

    // Concurrent latest-wins ordering: older failure cannot clear newer in-flight token,
    // and older slow success cannot overwrite newer success
    const slow = tracker.beginAttempt('r2', t0, true);
    const fast = tracker.beginAttempt('r2', t0 + 10, true);
    expect(slow.allowed && fast.allowed).toBe(true);
    if (!slow.allowed || !fast.allowed) return;
    expect(tracker.finishAttempt('r2', slow.token, false, t0 + 20)).toBe(false);
    expect(tracker.finishAttempt('r2', fast.token, true, t0 + 30)).toBe(true);
    expect(tracker.isStale('r2', t0 + 30 + HELLO_TTL_MS - 1)).toBe(false);

    const slow2 = tracker.beginAttempt('r3', t0, true);
    const fast2 = tracker.beginAttempt('r3', t0 + 10, true);
    expect(slow2.allowed && fast2.allowed).toBe(true);
    if (!slow2.allowed || !fast2.allowed) return;
    expect(tracker.finishAttempt('r3', fast2.token, true, t0 + 30)).toBe(true);
    expect(tracker.finishAttempt('r3', slow2.token, true, t0 + 10_000)).toBe(false);
    expect(tracker.isStale('r3', t0 + 30 + HELLO_TTL_MS)).toBe(true);
  });
});

describe('Sidebar tab-scoped agent counts, visible batch actions & promotion-stable keys', () => {
  const makeRemoteItem = (
    idx: number,
    agent: string,
    kind: 'bound' | 'candidate' = 'bound',
    providerSessionId: string | undefined = `Prov-${idx}`,
  ): AgentHubSidebarItem => ({
    key: kind === 'candidate' ? `cand:r1:${providerSessionId ?? idx}` : `bound:r1:hub-${idx}`,
    kind,
    runnerId: 'r1',
    runnerLabel: 'Studio',
    hubSessionId: kind === 'bound' ? `hub-${idx}` : undefined,
    providerSessionId,
    title: `Session ${idx}`,
    agent,
    normalizedAgent: agent,
    workspacePath: '/repo',
    workspaceLeaf: 'repo',
    lastActivityAtMs: 10_000 - idx,
    status: { dotClass: 'idle', badgeKind: 'none', badgeLabel: '' },
    pendingCount: 0,
    canOpen: true,
  });

  it('scopes agent dropdown counts to the active tab and retains 0 only for an explicitly selected absent agent', () => {
    const items = [makeRemoteItem(1, 'codex'), makeRemoteItem(2, 'osmat'), makeRemoteItem(3, 'claude'), makeRemoteItem(4, 'claude')];
    const archived = new Set(['bound:r1:hub-3', 'bound:r1:hub-4']);
    const partitioned = partitionConversationsByTab(items, (it) => archived.has(it.key));

    const activeAll = filterConversations(partitioned.active, 'all', 'all', '', true);
    expect(activeAll.agentOptions.map((o) => [o.id, o.count])).toEqual([['all', 2], ['codex', 1], ['osmat', 1]]);

    const activeSelectedClaude = filterConversations(partitioned.active, 'all', 'claude', '', true);
    expect(activeSelectedClaude.agentOptions.find((o) => o.id === 'claude')?.count).toBe(0);
    expect(activeSelectedClaude.items).toHaveLength(0);

    const archivedAll = filterConversations(partitioned.archived, 'all', 'all', '', true);
    expect(archivedAll.agentOptions.map((o) => [o.id, o.count])).toEqual([['all', 2], ['claude', 2]]);
  });

  it('excludes off-page checked rows pushed past PAGE_SIZE = 24 from batch execution', () => {
    const pool = Array.from({ length: 26 }, (_, i) => makeRemoteItem(i, 'codex'));
    const selected = new Set([conversationSelectionKey(pool[0]!), conversationSelectionKey(pool[23]!)]);
    const shifted = [makeRemoteItem(99, 'codex'), ...pool];
    const visible = shifted.slice(0, 24);
    const picked = pickVisibleBatchItems(visible, selected);
    expect(picked.map((it) => it.key)).toEqual([pool[0]!.key]);
  });

  it('preserves batch checked state across candidate-to-bound promotion and falls back to item.key when providerSessionId is absent', () => {
    const cand = makeRemoteItem(7, 'codex', 'candidate', 'PROV-7');
    const promoted = makeRemoteItem(7, 'codex', 'bound', 'prov-7');
    const noProvider: AgentHubSidebarItem = { ...makeRemoteItem(8, 'codex', 'candidate'), providerSessionId: undefined };
    expect(conversationSelectionKey(cand)).toBe('r1/prov-7');
    expect(conversationSelectionKey(promoted)).toBe('r1/prov-7');
    expect(conversationSelectionKey(noProvider)).toBe(noProvider.key);

    const selected = new Set([conversationSelectionKey(cand), conversationSelectionKey(noProvider)]);
    const picked = pickVisibleBatchItems([promoted, noProvider], selected);
    expect(picked.map((it) => it.key)).toEqual([promoted.key, noProvider.key]);
  });
});
