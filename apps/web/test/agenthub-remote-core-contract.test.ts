/**
 * Forward Contract Verification: Osmat <-> `@xiaoran7/agenthub-remote-core`.
 * Validates that Osmat's remote folding, live turn progress, background-safe SSE batching,
 * chat viewport stage, preload cache, and LaTeX math pipeline obey the SSOT core.
 * Author: Tanner
 */
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { REMOTE_PROTOCOL_VERSION } from '@xiaoran7/agenthub-remote-core/protocol';
import {
  computeResumeStartCursor,
  extractReadyRunnerIds,
  fetchAgentHubFcmStatus,
  fetchRemoteEvents,
  foldRemoteEvents,
  formatRemoteErrorCode,
  parseDirectSseBatch,
  registerAgentHubFcmToken,
  resolvePositiveFrameCursor,
  sendAgentHubFcmTestPush,
  subscribeRemoteStream,
  unregisterAgentHubFcmToken,
  type RemoteEventEnvelope,
} from '../src/lib/agenthubRemoteClient';
import { DEFAULT_UI_PREFS } from '../src/state/uiPreferences';
import {
  applyBindingUpdatesToSessions,
  applyGlobalStreamFrameToInterventions,
  interventionKey,
  isRemoteFrameForSession,
  type GlobalRemoteApproval,
  type GlobalRemoteQuestion,
} from '../src/state/agentHubFsm';
import { signInAgentHubGateway } from '../src/state/productConfigActions';
import { RemoteMessageImages } from '../src/components/RemoteMessageImages';
import { buildTurnRenderBlocks } from '../src/lib/agenthubTurnBlocks';
import {
  extractRunningBackgroundTasks,
  resolveLiveActivityLabel,
  shouldShowLowerLiveShimmer,
} from '../src/lib/liveTurnProgress';
import { createRafBatcher } from '../src/state/ephemeralStores';
import {
  clearCachedRemoteSessionEvents,
  getCachedRemoteSessionEvents,
  getRemotePreloadCacheEpoch,
  REMOTE_PRELOAD_LIMIT,
  setCachedRemoteSessionEvents,
} from '../src/state/agentHubPreload';
import {
  extractDisplayMathBody,
  normalizeLatexDelimiters,
  splitInlineMathSegments,
} from '../src/components/MarkdownMath';
import { MarkdownView, splitMarkdownBlocks, stepStreamingMarkdownCache } from '../src/components/MarkdownView';

describe('AgentHub remote-core forward contract', () => {
  it('uses Remote v3 with three background sessions in Osmat', () => {
    expect(REMOTE_PROTOCOL_VERSION).toBe('v3');
    expect(REMOTE_PRELOAD_LIMIT).toBe(3);
  });

  it('preserves Codex/Claude background launches on item/completed and closes on explicit background=false', () => {
    const launchEvents: RemoteEventEnvelope[] = [
      {
        cursor: 10,
        runner_id: 'runner-1',
        payload: {
          type: 'event',
          event: {
            kind: 'item/completed',
            binding: { hub_session_id: 'hub-bg' },
            raw: {
              params: {
                item: {
                  id: 'cmd-bg-1',
                  type: 'commandExecution',
                  toolName: 'exec_command',
                  command: 'npm run dev',
                  status: 'completed',
                  aggregatedOutput: 'Process running with session ID 91',
                },
              },
            },
          },
        },
      },
      {
        cursor: 11,
        runner_id: 'runner-1',
        payload: {
          type: 'event',
          event: {
            kind: 'turn/completed',
            binding: { hub_session_id: 'hub-bg' },
            raw: { params: { turn: { id: 't1', status: 'completed' } } },
          },
        },
      },
    ];

    const foldedOpen = foldRemoteEvents(launchEvents, 'hub-bg');
    const bgTask = foldedOpen.items.find((it) => it.id === 'cmd-bg-1');
    expect(bgTask?.status).toBe('running');
    expect(bgTask?.background).toBe(true);
    expect(extractRunningBackgroundTasks(foldedOpen.items)).toHaveLength(1);
    expect(shouldShowLowerLiveShimmer(true)).toBe(false);

    const foldedClosed = foldRemoteEvents(
      [
        ...launchEvents,
        {
          cursor: 12,
          runner_id: 'runner-1',
          payload: {
            type: 'event',
            event: {
              kind: 'item/completed',
              binding: { hub_session_id: 'hub-bg' },
              raw: {
                params: {
                  item: {
                    id: 'cmd-bg-1',
                    type: 'commandExecution',
                    toolName: 'exec_command',
                    command: 'npm run dev',
                    status: 'completed',
                    background: false,
                    aggregatedOutput: 'Process running with session ID 91\nProcess exited with code 0',
                  },
                },
              },
            },
          },
        },
      ],
      'hub-bg',
    );
    const closedTask = foldedClosed.items.find((it) => it.id === 'cmd-bg-1');
    expect(closedTask?.status).toBe('completed');
    expect(closedTask?.background).toBe(false);
    expect(extractRunningBackgroundTasks(foldedClosed.items)).toHaveLength(0);
    expect(shouldShowLowerLiveShimmer(false)).toBe(true);
  });

  it('isolates previous-turn tools while optimistic prompt awaits server delivery', () => {
    const items = [
      { id: 'u1', kind: 'user', text: 'turn 1' },
      { id: 't1', kind: 'tool', title: 'run_command', command: 'npm test', status: 'completed' as const },
    ];
    expect(resolveLiveActivityLabel(items, null, { isolateEmptyTurn: true })).toBe('Thinking');
    expect(resolveLiveActivityLabel(items, null)).toBe('Working');
  });

  it('flushes createRafBatcher immediately via microtask when document.hidden is true', async () => {
    const prevDoc = (globalThis as { document?: unknown }).document;
    (globalThis as { document?: unknown }).document = {
      hidden: true,
      addEventListener() {},
      removeEventListener() {},
    };
    try {
      const batches: number[][] = [];
      const batcher = createRafBatcher<number>((batch) => batches.push(batch));
      batcher.push(1);
      batcher.push(2);
      await Promise.resolve();
      expect(batches).toEqual([[1, 2]]);
      batcher.cancel();
    } finally {
      if (prevDoc === undefined) delete (globalThis as { document?: unknown }).document;
      else (globalThis as { document?: unknown }).document = prevDoc;
    }
  });

  it('caches recent remote sessions in LRU order and increments cacheEpoch on clear', () => {
    clearCachedRemoteSessionEvents();
    const epochBefore = getRemotePreloadCacheEpoch();
    setCachedRemoteSessionEvents('r1', 'h1', [{ cursor: 5, runner_id: 'r1', payload: {} }], 5);
    const hit = getCachedRemoteSessionEvents('r1', 'h1');
    expect(hit?.cursor).toBe(5);
    expect(hit?.events).toHaveLength(1);
    clearCachedRemoteSessionEvents();
    expect(getRemotePreloadCacheEpoch()).toBe(epochBefore + 1);
    expect(getCachedRemoteSessionEvents('r1', 'h1')).toBeNull();
  });

  it('clears the code generation label on stop even when the fence is unfinished', () => {
    const render = (content: string, isStreaming: boolean) =>
      renderToStaticMarkup(createElement(MarkdownView, { content, isStreaming }));
    const code = '```markdown\n# 任务说明';
    const label = /生成中…|streaming…/;
    expect(render(code, true)).toMatch(label);
    expect(render(code, false)).not.toMatch(label);
    expect(render(code, false)).toContain('任务说明');
    expect(render(code + '\n```', true)).not.toMatch(label);
  });

  it('keeps streaming Markdown cache offsets exact when \\(...\\) shortens string length', () => {
    const chunk1 = 'Hello \\(x\\) and \\(y\\) world\n\nSecond';
    const chunk2 = 'Hello \\(x\\) and \\(y\\) world\n\nSecond paragraph!';
    const step1 = stepStreamingMarkdownCache({ settledPrefix: '', settledBlocks: [] }, chunk1);
    expect(step1.blocks).toEqual(['Hello $x$ and $y$ world', 'Second']);
    const step2 = stepStreamingMarkdownCache(step1.nextCache, chunk2);
    expect(step2.blocks).toEqual(['Hello $x$ and $y$ world', 'Second paragraph!']);
  });

  it('normalizes LaTeX delimiters, splits display math safely, and ignores currency literals', () => {
    const raw = 'Formula \\(a^2 + b^2 = c^2\\) costs $10 and `$not_math$`.\n\n\\[\n\\sum_{i=1}^n i = \\frac{n(n+1)}{2}\n\\]';
    const normalized = normalizeLatexDelimiters(raw);
    expect(normalized).toContain('$a^2 + b^2 = c^2$');
    expect(normalized).toContain('`$not_math$`');

    const blocks = splitMarkdownBlocks(raw);
    expect(blocks).toHaveLength(2);
    expect(extractDisplayMathBody(blocks[1]!)).toContain('\\sum_{i=1}^n');

    const inlineParts = splitInlineMathSegments('Value $x + y$ costs $25 today');
    expect(inlineParts?.filter((p) => p.type === 'math')).toEqual([{ type: 'math', value: 'x + y' }]);
    expect(splitInlineMathSegments('Total price is $10 and $20')).toBeNull();
  });

  it('keeps history notices outside assistant replies even when the same text appears in both', () => {
    const snapshot = (cursor: number, items: unknown[]) => ({
      cursor, runner_id: 'runner',
      payload: { type: 'event', event: { kind: 'history/snapshot', raw: { params: { items } } } },
    });
    const notice = { role: 'system', kind: 'status', status: 'completed', text: '部分记录未载入' };
    const reply = { role: 'assistant', kind: 'message', text: notice.text };
    const folded = foldRemoteEvents([
      snapshot(1, [notice]),
      snapshot(2, [reply, notice, reply, { ...notice, id: 'end' }]),
      snapshot(3, []),
    ], 'notice');
    expect(buildTurnRenderBlocks(folded.items).map(block => block.kind))
      .toEqual(['message', 'system', 'message', 'system']);
  });

  it('folds history/snapshot with validated inline images, strips SVG payloads, and renders image grid', () => {
    const validPng = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';
    const folded = foldRemoteEvents(
      [
        {
          cursor: 20,
          runner_id: 'r-img',
          payload: {
            type: 'event',
            event: {
              kind: 'history/snapshot',
              binding: { hub_session_id: 'hub-img' },
              raw: {
                params: {
                  items: [
                    {
                      id: 'h-u1',
                      kind: 'message',
                      role: 'user',
                      text: 'Check this screenshot',
                      images: [
                        { media_type: 'image/png', data: validPng, name: 'screen.png' },
                        { media_type: 'image/svg+xml', data: 'PHN2Zz48L3N2Zz4=', name: 'evil.svg' },
                      ],
                    },
                    {
                      id: 'h-a1',
                      kind: 'message',
                      role: 'assistant',
                      text: 'Looks good!',
                      images: [{ media_type: 'image/png', data: validPng, name: 'result.png' }],
                    },
                  ],
                },
              },
            },
          },
        },
      ],
      'hub-img',
    );

    expect(folded.items).toHaveLength(2);
    expect(folded.items[0]?.images).toEqual([{ media_type: 'image/png', data: validPng, name: 'screen.png' }]);
    expect(folded.items[1]?.images).toEqual([{ media_type: 'image/png', data: validPng, name: 'result.png' }]);

    const html = renderToStaticMarkup(
      createElement(RemoteMessageImages, { images: folded.items[0]?.images, align: 'user' }),
    );
    expect(html).toContain('data:image/png;base64,');
    expect(html).toContain('放大预览');
    expect(html).not.toContain('screen.png');
    expect(html).not.toContain('svg');
  });

  it.each([
    ['missing', undefined, true],
    ['empty', '', true],
    ['another session', 'hub-other', false],
  ])('reconciles receipts and turn ends whose session ID is %s', (_label, hub_session_id, reconciles) => {
    for (const payload of [
      { type: 'receipt', receipt: { client_cmd_id: 'c1', hub_session_id, status: 'completed' } },
      { type: 'event', event: { kind: 'turn/completed', hub_session_id } },
    ]) {
      const batch = parseDirectSseBatch(
        [{ id: '7', event: 'remote', data: JSON.stringify({ cursor: 7, runner_id: 'r1', payload }) }],
        'r1',
        'hub-1',
      );
      expect(batch.needsDetailReconcile).toBe(reconciles);
      expect(batch.relevant).toBe(reconciles);
      expect(batch.events).toHaveLength(0);
    }
  });

  it('handles history/snapshot_updated via parseDirectSseBatch, extractReadyRunnerIds, title hot-updates, and v2.8.61 errors', () => {
    const batch = parseDirectSseBatch(
      [
        {
          id: '42',
          event: 'remote',
          data: JSON.stringify({
            cursor: 42,
            runner_id: 'r1',
            payload: {
              type: 'event',
              event: {
                kind: 'history/snapshot_updated',
                hub_session_id: 'hub-big',
              },
            },
          }),
        },
      ],
      'r1',
      'hub-big',
    );
    expect(batch.relevant).toBe(true);
    expect(batch.needsDetailReconcile).toBe(true);
    expect(batch.events).toHaveLength(0);

    const readyIds = extractReadyRunnerIds([
      { id: '43', event: 'remote', data: JSON.stringify({ runner_id: 'r1', payload: { type: 'ready' } }) },
      { id: '44', event: 'remote', data: JSON.stringify({ runner_id: 'r1', payload: { type: 'ready' } }) },
      { id: '45', event: 'remote', data: JSON.stringify({ runner_id: 'r2', payload: { type: 'ready' } }) },
    ]);
    expect(readyIds).toEqual(['r1', 'r2']);

    const updatedSessions = applyBindingUpdatesToSessions(
      [
        {
          hubSessionId: 'hub-1',
          runnerId: 'r1',
          title: 'Initial Title',
          agent: 'codex',
          workspacePath: '/repo',
          executionState: 'idle',
          controlConnected: false,
          hostGeneration: 'g1',
          online: true,
        },
      ],
      [
        {
          runnerId: 'r1',
          binding: {
            hub_session_id: 'hub-1',
            provider_session_id: 'p1',
            workspace_path: '/repo',
            host_generation: 'g1',
            control_connected: true,
            execution_state: 'running',
            current_turn_id: 't9',
            title: 'Live Renamed Title',
          } as Parameters<typeof applyBindingUpdatesToSessions>[1][number]['binding'],
        },
      ],
      [],
    );
    expect(updatedSessions[0]?.title).toBe('Live Renamed Title');
    expect(updatedSessions[0]?.currentTurnId).toBe('t9');

    const preservedTitle = applyBindingUpdatesToSessions(
      updatedSessions,
      [
        {
          runnerId: 'r1',
          binding: {
            hub_session_id: 'hub-1',
            provider_session_id: 'p1',
            workspace_path: '/repo',
            host_generation: 'g1',
            control_connected: true,
            execution_state: 'idle',
            current_turn_id: null,
            title: '',
          } as Parameters<typeof applyBindingUpdatesToSessions>[1][number]['binding'],
        },
      ],
      [],
    );
    expect(preservedTitle[0]?.title).toBe('Live Renamed Title');

    expect(formatRemoteErrorCode('control_response_failed')).toContain('交互回应');
    expect(formatRemoteErrorCode('pending_request_not_found')).toContain('失效');
    expect(formatRemoteErrorCode('invalid_daemon_request_id')).toContain('标识无效');
  });

  it('paginates /v3/remote/events across has_more pages via fetchSessionEventsSince and isolates multi-runner ready approvals', async () => {
    const origFetch = globalThis.fetch;
    let calls = 0;
    globalThis.fetch = vi.fn(async () => {
      calls += 1;
      const body =
        calls === 1
          ? {
              events: [{ cursor: 1, runner_id: 'r1', payload: { type: 'event', event: { kind: 'turn/started' } } }],
              has_more: true,
            }
          : {
              events: [{ cursor: 2, runner_id: 'r1', payload: { type: 'event', event: { kind: 'turn/completed' } } }],
              has_more: false,
            };
      return new Response(JSON.stringify(body), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }) as typeof fetch;

    try {
      const res = await fetchRemoteEvents('r1', 'hub-page', 0);
      expect(res.ok).toBe(true);
      expect(calls).toBe(2);
      expect(res.data?.events.map((e) => e.cursor)).toEqual([1, 2]);
      expect(res.data?.cursor).toBe(2);
    } finally {
      globalThis.fetch = origFetch;
    }

    let approvals: Record<string, GlobalRemoteApproval> = {
      [interventionKey('r2', 'hub-r2', 'app-r2')]: {
        runnerId: 'r2',
        approvalId: 'app-r2',
        hubSessionId: 'hub-r2',
        hostGeneration: 'g2',
        turnId: 't2',
      },
    };
    let questions: Record<string, GlobalRemoteQuestion> = {};
    applyGlobalStreamFrameToInterventions(
      {
        runner_id: 'r1',
        payload: {
          type: 'ready',
          pending_approvals: [
            { approval_id: 'app-r1', hub_session_id: 'hub-r1', host_generation: 'g1', turn_id: 't1' },
          ],
          pending_questions: [
            { question_id: 'q-r1', hub_session_id: 'hub-r1', host_generation: 'g1', turn_id: 't1', prompt: 'Proceed?' },
          ],
        },
      },
      (upd) => { approvals = upd(approvals); },
      (upd) => { questions = upd(questions); },
      () => {},
    );
    expect(Object.keys(approvals).sort()).toEqual([
      interventionKey('r1', 'hub-r1', 'app-r1'),
      interventionKey('r2', 'hub-r2', 'app-r2'),
    ]);
    expect(Object.keys(questions)).toEqual([JSON.stringify(['r1', 'hub-r1', 'q-r1'])]);
    expect(Object.values(questions)).toMatchObject([{ runnerId: 'r1', hubSessionId: 'hub-r1', questionId: 'q-r1' }]);

    applyGlobalStreamFrameToInterventions(
      { runner_id: 'r1', payload: { type: 'host_lost' } },
      (upd) => { approvals = upd(approvals); },
      (upd) => { questions = upd(questions); },
      () => {},
    );
    expect(Object.keys(approvals)).toEqual([interventionKey('r2', 'hub-r2', 'app-r2')]);
    expect(Object.keys(questions)).toEqual([]);
  });

  it('strips standalone single-line and multi-line HTML comments outside code fences', () => {
    const md = [
      'Before',
      '<!-- GOAL_COMPLETE -->',
      '<!--',
      'multi-line internal note',
      '-->',
      '```html',
      '<!-- keep inside fence -->',
      '```',
      'After',
    ].join('\n');
    const blocks = splitMarkdownBlocks(md);
    expect(blocks).toEqual(['Before', '```html\n<!-- keep inside fence -->\n```', 'After']);
  });

  it('defaults AgentHub FCM push sync to off (anti-duplicate) and routes /v3/remote/push/fcm/* cleanly', async () => {
    expect(DEFAULT_UI_PREFS.notifications.agentHubFcmEnabled).toBe(false);

    const origFetch = globalThis.fetch;
    const seen: Array<{ url: string; method: string }> = [];
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      seen.push({ url, method: init?.method ?? 'GET' });
      return new Response(JSON.stringify({ ok: true, enabled: true, registered_devices: 1, removed: true, sent: 1 }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }) as typeof fetch;

    try {
      const st = await fetchAgentHubFcmStatus();
      expect(st.ok && st.data?.enabled).toBe(true);
      const reg = await registerAgentHubFcmToken({ token: 'tok_1234567890', device_label: 'Osmat · Pixel', platform: 'android' });
      expect(reg.ok && reg.data?.registered_devices).toBe(1);
      const tst = await sendAgentHubFcmTestPush();
      expect(tst.ok && tst.data?.sent).toBe(1);
      const unreg = await unregisterAgentHubFcmToken('tok_1234567890');
      expect(unreg.ok && unreg.data?.removed).toBe(true);
      expect(seen.map((s) => `${s.method} ${new URL(s.url, 'http://localhost').pathname}`)).toEqual([
        'GET /v3/remote/push/fcm/status',
        'POST /v3/remote/push/fcm/register',
        'POST /v3/remote/push/fcm/test',
        'POST /v3/remote/push/fcm/unregister',
      ]);
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  it('keeps HTTP session cursor separate from global server cursor and SSE bursts so history/snapshot is never skipped', async () => {
    clearCachedRemoteSessionEvents();
    const origFetch = globalThis.fetch;
    globalThis.fetch = vi.fn(async () => new Response(
      JSON.stringify({ events: [], cursor: 70255, has_more: false, truncated: false }),
      { status: 200, headers: { 'Content-Type': 'application/json' } },
    )) as typeof fetch;

    try {
      const emptyRes = await fetchRemoteEvents('r1', 'hub_resume', 0);
      expect(emptyRes.ok).toBe(true);
      expect(emptyRes.data?.cursor).toBe(0);
      expect(emptyRes.data?.serverCursor).toBe(70255);
    } finally {
      globalThis.fetch = origFetch;
    }

    // Seed cache from initial empty HTTP poll (httpCursor = 0)
    setCachedRemoteSessionEvents('r1', 'hub_resume', [], 0, {
      cursorMeta: { cursor: 0, lastPolledGlobalCursor: 70255, replayEpoch: 'ep1' },
    });
    // Live SSE burst delivers receipt (70256) + tokenUsage (70258) around compacted history/snapshot_updated (70257)
    setCachedRemoteSessionEvents(
      'r1',
      'hub_resume',
      [
        { cursor: 70256, runner_id: 'r1', payload: { type: 'receipt' } },
        { cursor: 70258, runner_id: 'r1', payload: { type: 'event', event: { kind: 'thread/tokenUsage/updated' } } },
      ],
      70258,
      { preserveHttpCursor: true },
    );
    const hit = getCachedRemoteSessionEvents('r1', 'hub_resume');
    expect(hit?.cursorMeta.cursor).toBe(0);
    const resumeStart = computeResumeStartCursor({ transcript: 70257, approvals: 70258 });
    expect(resumeStart).toBe(70256);
    expect(resumeStart).toBeGreaterThan(hit?.cursorMeta.cursor ?? 0);
    clearCachedRemoteSessionEvents();
  });

  it('preserves tool diff/output/title across partial item/completed events and isolates cross-session SSE frames', () => {
    const events: RemoteEventEnvelope[] = [
      {
        cursor: 1,
        runner_id: 'runner-1',
        payload: {
          type: 'event',
          event: {
            kind: 'item/started',
            binding: { hub_session_id: 'hub-sess-a' },
            raw: {
              params: {
                item: {
                  id: 'tool-1',
                  type: 'fileChange',
                  path: 'src/app.ts',
                  diff: '--- a/src/app.ts\n+++ b/src/app.ts\n@@ -1 +1 @@\n-old\n+new',
                  output: 'Applied 1 edit',
                  status: 'running',
                },
              },
            },
          },
        },
      },
      {
        cursor: 2,
        runner_id: 'runner-1',
        payload: {
          type: 'event',
          event: {
            kind: 'item/completed',
            binding: { hub_session_id: 'hub-sess-a' },
            raw: {
              params: {
                item: { id: 'tool-1', type: 'fileChange', path: 'src/app.ts', status: 'completed' },
              },
            },
          },
        },
      },
    ];

    const folded = foldRemoteEvents(events, 'hub-sess-a');
    expect(folded.items).toHaveLength(1);
    expect(folded.items[0]).toMatchObject({
      id: 'tool-1',
      kind: 'tool',
      title: '文件修改 · app.ts',
      diff: '--- a/src/app.ts\n+++ b/src/app.ts\n@@ -1 +1 @@\n-old\n+new',
      output: 'Applied 1 edit',
      status: 'completed',
    });

    const targetA = { runnerId: 'runner-1', hubSessionId: 'hub-sess-a' };
    expect(
      isRemoteFrameForSession(
        { runner_id: 'runner-1', payload: { event: { binding: { hub_session_id: 'hub-sess-b' } } } },
        targetA,
      ),
    ).toBe(false);
    expect(
      isRemoteFrameForSession(
        { runner_id: 'runner-1', payload: { event: { binding: { hub_session_id: 'hub-sess-a' } } } },
        targetA,
      ),
    ).toBe(true);
    expect(
      isRemoteFrameForSession(
        { runner_id: 'runner-2', payload: { event: { binding: { hub_session_id: 'hub-sess-a' } } } },
        targetA,
      ),
    ).toBe(false);
  });

  it('rejects false-success offline cookie-only AgentHub sign-in when cross-origin session probe fails', async () => {
    const origFetch = globalThis.fetch;
    globalThis.fetch = vi.fn(async (input: string | URL | Request) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.endsWith('/v1/auth/login')) {
        return new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      return new Response(JSON.stringify({ error: 'unauthorized' }), {
        status: 401,
        headers: { 'Content-Type': 'application/json' },
      });
    }) as typeof fetch;

    try {
      const res = await signInAgentHubGateway({
        baseUrl: 'https://hub.example.com',
        email: 'user@example.com',
        password: 'secret',
        isEn: false,
      });
      expect(res.ok).toBe(false);
      expect(res.message).toContain('HttpOnly');
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  it('prefers positive safe-integer SSE cursor over zero and falls back cleanly on invalid frame.id', async () => {
    expect(resolvePositiveFrameCursor(0, '42')).toBe(42);
    expect(resolvePositiveFrameCursor(55, undefined)).toBe(55);
    expect(resolvePositiveFrameCursor(55, '42')).toBe(55);
    expect(resolvePositiveFrameCursor(0, undefined)).toBe(0);
    expect(resolvePositiveFrameCursor(-1, '42')).toBe(42);
    expect(resolvePositiveFrameCursor(0, '-7')).toBe(0);
    expect(resolvePositiveFrameCursor(0, 'abc')).toBe(0);
    expect(resolvePositiveFrameCursor(0, '3.14')).toBe(0);
    expect(resolvePositiveFrameCursor(0, '   ')).toBe(0);
    expect(resolvePositiveFrameCursor(0, '9007199254740993')).toBe(0);
    expect(resolvePositiveFrameCursor(Number.NaN, 'abc')).toBe(0);

    const origFetch = globalThis.fetch;
    const received: RemoteEventEnvelope[] = [];
    const ssePayload = [
      'id: 42\nevent: message\ndata: {"cursor":0,"runner_id":"r1","payload":{"type":"event","event":{"kind":"approval/requested"}}}\n\n',
      'event: message\ndata: {"cursor":55,"runner_id":"r1","payload":{"type":"event","event":{"kind":"turn/started"}}}\n\n',
      'event: message\ndata: {"cursor":0,"runner_id":"r1","payload":{"type":"ready"}}\n\n',
      'id: -7\nevent: message\ndata: {"cursor":0,"runner_id":"r1","payload":{"type":"event","event":{"kind":"neg_id"}}}\n\n',
      'id: not-a-number\nevent: message\ndata: {"cursor":0,"runner_id":"r1","payload":{"type":"event","event":{"kind":"nan_id"}}}\n\n',
    ].join('');

    let resolveAll!: () => void;
    const allReceived = new Promise<void>((resolve) => {
      resolveAll = resolve;
    });

    globalThis.fetch = vi.fn(async () => {
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new TextEncoder().encode(ssePayload));
        },
      });
      return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } });
    }) as typeof fetch;

    const unsub = subscribeRemoteStream(0, (env) => {
      received.push(env);
      if (received.length >= 5) resolveAll();
    });
    try {
      await allReceived;
    } finally {
      unsub();
      globalThis.fetch = origFetch;
    }

    expect(received.map((e) => e.cursor)).toEqual([42, 55, 0, 0, 0]);
    expect(received[2]?.payload).toEqual({ type: 'ready' });
    expect(received[3]?.payload).toEqual({ type: 'event', event: { kind: 'neg_id' } });
    expect(received[4]?.payload).toEqual({ type: 'event', event: { kind: 'nan_id' } });

    const snapshotCursor = 100;
    const isBlockedBySnapshotGuard = (frame: RemoteEventEnvelope) =>
      frame.cursor > 0 && frame.cursor <= snapshotCursor;
    expect(isBlockedBySnapshotGuard(received[0]!)).toBe(true);
    expect(isBlockedBySnapshotGuard(received[1]!)).toBe(true);
    expect(isBlockedBySnapshotGuard(received[2]!)).toBe(false);
  });
});
