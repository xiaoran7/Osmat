import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  aggregateFileDiffs,
  extractAllToolDiffs,
  extractSessionDiffsFromItems,
} from '../src/lib/universalDiffParser';
import { computeStatusLabelTransitionDelayMs } from '../src/components/LiveTurnProgress';
import type { PersistentChatSession } from '@osmat/protocol';
import { buildAgentHubSidebarModel, enrichSessionsWithRunners } from '../src/lib/agenthubSessionTree';
import { combineConversations } from '../src/lib/conversationList';
import {
  buildConnectingSessionPlaceholder,
  shouldRejectRegressiveBackgroundSnapshot,
  stabilizeEvents,
  stabilizeSessions,
  stabilizeTranscriptItems,
} from '../src/state/agentHubDiff';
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
    const binding = { hub_session_id: 'one', execution_state: 'unknown', control_connected: true, current_turn_id: null };
    const updated = applyBindingUpdatesToSessions([session], [{ runnerId: 'pc', binding }], [], 100);
    const pending = enrichSessionsWithRunners(updated, [])[0]!;
    expect(remoteWorkState(pending)).toBe('unknown');
    const desktop = { ...pending, controlConnected: false, desktopActive: true };
    expect(remoteWorkState(enrichSessionsWithRunners([desktop], [])[0]!)).toBe('running');
    const preview = enrichSessionsWithRunners([{ ...desktop, providerSessionId: 'native' }], [{
      id: 'pc', online: true, hostGeneration: 'g', workspaces: [], workspaceLabels: {},
      candidates: [{ provider: 'codex', providerSessionId: 'native', workspacePath: '.', desktopActive: true }],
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
          title: 'Example-App Simil',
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
      title: 'Example-App Simil',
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
      candidates: [{ provider: 'codex', providerSessionId: 'native', workspacePath: '.', desktopActive: true, executionState: 'running', lastActivityAtMs: 100 }],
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

describe('Deterministic session list sorting tie-breakers', () => {
  const makeRunner = (
    id: string,
    candidates: RemoteRunnerInfo['candidates'] = [],
  ): RemoteRunnerInfo => ({
    id,
    deviceName: `Host ${id}`,
    online: true,
    hostGeneration: 'g1',
    workspaces: ['/work/project'],
    workspaceLabels: { '/work/project': 'project' },
    remoteFsSupported: true,
    candidates,
  });

  const makeBoundSession = (overrides: Partial<RemoteSessionInfo> & { hubSessionId: string }): RemoteSessionInfo => ({
    runnerId: 'runner-A',
    title: 'Same Title',
    agent: 'codex',
    workspacePath: '/work/project',
    executionState: 'idle',
    controlConnected: false,
    online: true,
    hostGeneration: 'g1',
    lastActivityAtMs: 1_700_000_000_000,
    ...overrides,
  });

  it('keeps identical-title equal-timestamp bound sessions deterministic in buildAgentHubSidebarModel and combineConversations', () => {
    const runner = makeRunner('runner-A');
    const s1 = makeBoundSession({ hubSessionId: 'hub-1', providerSessionId: 'p-1' });
    const s2 = makeBoundSession({ hubSessionId: 'hub-2', providerSessionId: 'p-2' });

    const buildKeys = (sessions: RemoteSessionInfo[]) =>
      buildAgentHubSidebarModel({
        runners: [runner],
        sessions,
        selectedRunnerId: 'all',
        selectedAgentId: 'all',
        searchQuery: '',
        pendingCountForSession: () => 0,
        activeTarget: null,
        isEn: true,
      });

    const fwdTree = buildKeys([s1, s2]);
    const revTree = buildKeys([s2, s1]);
    expect(fwdTree.items.map(item => item.key)).toEqual(['bound:runner-A:hub-1', 'bound:runner-A:hub-2']);
    expect(revTree.items.map(item => item.key)).toEqual(fwdTree.items.map(item => item.key));

    const fwdCombined = combineConversations([], fwdTree.items, undefined, undefined, undefined, true);
    const revCombined = combineConversations([], [...fwdTree.items].reverse(), undefined, undefined, undefined, true);
    expect(fwdCombined.map(item => item.key)).toEqual(['bound:runner-A:hub-1', 'bound:runner-A:hub-2']);
    expect(revCombined.map(item => item.key)).toEqual(fwdCombined.map(item => item.key));
  });

  it('sorts mixed local, bound, and candidate sessions deterministically with equal or missing timestamps and empty titles', () => {
    const ts = 1_700_000_000_000;
    const isoTs = new Date(ts).toISOString();

    const candA = {
      provider: 'codex',
      providerSessionId: 'cand-1',
      workspacePath: '/work/project',
      title: 'Same Title',
      executionState: 'idle' as const,
      resumable: true,
      lastActivityAtMs: ts,
    };
    const candB = {
      ...candA,
      providerSessionId: 'cand-2',
    };
    const candNoTs1 = {
      ...candA,
      providerSessionId: 'cand-nots-1',
      lastActivityAtMs: undefined,
    };
    const candNoTs2 = {
      ...candA,
      providerSessionId: 'cand-nots-2',
      lastActivityAtMs: undefined,
    };

    const runnerFwd = makeRunner('runner-A', [candA, candB, candNoTs1, candNoTs2]);
    const runnerRev = makeRunner('runner-A', [candNoTs2, candNoTs1, candB, candA]);

    const boundSessions: RemoteSessionInfo[] = [
      makeBoundSession({ hubSessionId: 'hub-1', providerSessionId: 'pb-1', lastActivityAtMs: ts }),
      makeBoundSession({ hubSessionId: 'hub-2', providerSessionId: 'pb-2', lastActivityAtMs: ts }),
      makeBoundSession({ hubSessionId: 'hub-nots-1', providerSessionId: 'pb-3', lastActivityAtMs: undefined }),
      makeBoundSession({ hubSessionId: 'hub-nots-2', providerSessionId: 'pb-4', lastActivityAtMs: undefined }),
    ];

    const treeFwd = buildAgentHubSidebarModel({
      runners: [runnerFwd],
      sessions: boundSessions,
      selectedRunnerId: 'all',
      selectedAgentId: 'all',
      searchQuery: '',
      pendingCountForSession: () => 0,
      activeTarget: null,
      isEn: true,
    });
    const treeRev = buildAgentHubSidebarModel({
      runners: [runnerRev],
      sessions: [...boundSessions].reverse(),
      selectedRunnerId: 'all',
      selectedAgentId: 'all',
      searchQuery: '',
      pendingCountForSession: () => 0,
      activeTarget: null,
      isEn: true,
    });
    expect(treeRev.items.map(item => item.key)).toEqual(treeFwd.items.map(item => item.key));
    expect(treeFwd.items.map(item => item.key)).toEqual([
      'bound:runner-A:hub-1',
      'bound:runner-A:hub-2',
      'cand:runner-A:cand-1',
      'cand:runner-A:cand-2',
      'bound:runner-A:hub-nots-1',
      'bound:runner-A:hub-nots-2',
      'cand:runner-A:cand-nots-1',
      'cand:runner-A:cand-nots-2',
    ]);

    const makeLocal = (sessionId: string, title: string, updatedAt: string): PersistentChatSession => ({
      sessionId,
      title,
      agentId: 'osmat',
      modelId: 'gpt-5',
      workspacePath: '/work/project',
      workspaceLabel: 'project',
      createdAt: updatedAt,
      updatedAt,
      messages: [],
    } as PersistentChatSession);

    const localSessions: PersistentChatSession[] = [
      makeLocal('loc-1', 'Same Title', isoTs),
      makeLocal('loc-2', 'Same Title', isoTs),
      makeLocal('loc-empty-1', '', ''),
      makeLocal('loc-empty-2', undefined as unknown as string, ''),
    ];

    const combinedFwd = combineConversations(localSessions, treeFwd.items, undefined, undefined, undefined, true);
    const combinedRev = combineConversations(
      [...localSessions].reverse(),
      [...treeRev.items].reverse(),
      undefined,
      undefined,
      undefined,
      true,
    );

    expect(combinedRev.map(item => item.key)).toEqual(combinedFwd.map(item => item.key));
    expect(new Set(combinedFwd.map(item => item.key)).size).toBe(combinedFwd.length);
    // Equal timestamp group (ts) sorts by title then key across bound/cand/local
    expect(combinedFwd.slice(0, 6).map(item => item.key)).toEqual([
      'bound:runner-A:hub-1',
      'bound:runner-A:hub-2',
      'cand:runner-A:cand-1',
      'cand:runner-A:cand-2',
      'local:loc-1',
      'local:loc-2',
    ]);
    // Missing timestamp group (0) sorts empty/undefined titles first, then 'Same Title' by key
    expect(combinedFwd.slice(6).map(item => item.key)).toEqual([
      'local:loc-empty-1',
      'local:loc-empty-2',
      'bound:runner-A:hub-nots-1',
      'bound:runner-A:hub-nots-2',
      'cand:runner-A:cand-nots-1',
      'cand:runner-A:cand-nots-2',
    ]);
  });
});
