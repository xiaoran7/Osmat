import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it } from 'vitest';
import { LiveTurnProgress } from '../src/components/LiveTurnProgress';
import { I18nProvider } from '../src/i18n/messages';
import type { RemoteRunnerInfo, RemoteSessionInfo } from '../src/lib/agenthubRemoteClient';
import { foldRemoteEvents } from '../src/lib/agenthubRemoteFold';
import { firstPromptTitle } from '../src/lib/codexTranscript';
import { collectTurnRetries, reconnectLabel } from '../src/lib/remoteTurnRetry';
import { applyPromptReceipt, type AgentHubControlPhase, type OptimisticRemotePrompt } from '../src/state/agentHubFsm';
import { clearCachedRemoteSessionEvents, peekRemoteSession, setCachedRemoteSessionEvents } from '../src/state/agentHubPreload';
import { createTimerBag } from '../src/state/ephemeralStores';
import { promptTitleFromEvents } from '../src/state/remoteSessionTitles';
import { isPreReceiptOptimisticPrompt, useAgentHubActions } from '../src/state/useAgentHubActions';
import { createIdempotencyGuard } from '../src/utils/experienceContinuity';

const target = { runnerId: 'pc', hubSessionId: 'hub' };
const frame = (cursor: number, kind: string, params: object, hub = 'hub') => ({
  cursor, runner_id: 'pc', payload: { type: 'event', event: {
    kind, hub_session_id: hub, raw: { emittedAtMs: cursor * 1000, params: { turnId: 'turn', ...params } },
  } },
});
const first = frame(2, 'error', { willRetry: true, error: { message: 'Reconnecting... 1/5' } });
const second = frame(3, 'error', { error: { message: 'Reconnecting… 2/5' } });
const answer = frame(7, 'item/completed', { item: { id: 'reply', type: 'agentMessage', text: '恢复输出' } });

afterEach(clearCachedRemoteSessionEvents);

describe('Remote turn retry timing', () => {
  it('suspends the working label and elapsed time through repeated retries and background output', () => {
    const events = [first, second, frame(4, 'item/commandExecution/outputDelta', { delta: 'progress' }),
      frame(5, 'item/agentMessage/delta', {}, 'other')];
    const { items, retry } = foldRemoteEvents(events, 'hub', [], 'turn');
    expect(items.some(item => item.kind === 'system')).toBe(false);
    expect(retry).toMatchObject({ sinceMs: 2000, pausedMs: 0, attempt: '2/5' });
    const retryingText = reconnectLabel({ browserOnline: true, streamState: 'connected', activeRetry: retry }, false);
    const html = renderToStaticMarkup(createElement(I18nProvider, { locale: 'zh', setLocale: () => {} },
      createElement(LiveTurnProgress, { items: [], isTurnExecuting: true, startedAtMs: Date.now() - 50000, retryingText })));
    expect(html).toContain('正在重连 2/5');
    expect(html).not.toMatch(/remote-live-elapsed|正在处理|正在思考/);
    expect(foldRemoteEvents(events, 'hub', [], 'next').retry).toBeUndefined();
  });

  it('resumes on real output, subtracts a retry interval once and retains it across snapshot compaction', () => {
    const events = [first, second, answer];
    setCachedRemoteSessionEvents('pc', 'hub', events, 7);
    const retries = peekRemoteSession(target)?.retries;
    expect(collectTurnRetries(events, 'hub', retries).get('turn')).toEqual({ cursor: 7, pausedMs: 5000 });
    const completed = frame(12, 'turn/completed', { turn: { id: 'turn', status: 'completed', durationMs: 12000 } });
    expect(foldRemoteEvents([...events, completed], 'hub').items.at(-1)).toMatchObject({ durationMs: 7000 });
    const snapshot = frame(13, 'history/snapshot', { items: [
      { id: 'reply', kind: 'message', role: 'assistant', text: '恢复输出', turn_id: 'turn', duration_ms: 12000 },
    ] });
    setCachedRemoteSessionEvents('pc', 'hub', [snapshot], 13);
    expect(foldRemoteEvents([snapshot], 'hub', [], null, peekRemoteSession(target)?.retries).items.at(-1)?.durationMs).toBe(7000);
    expect(foldRemoteEvents([snapshot], 'hub').items.at(-1)?.durationMs).toBe(12000);
  });

  it('keeps terminal errors even if the final message repeats an earlier retry', () => {
    for (const last of [
      frame(4, 'error', { willRetry: false, error: { message: 'Reconnecting... 1/5' } }),
      frame(4, 'turn/completed', { turn: { id: 'turn', status: 'failed' } }),
      frame(4, 'error', { error: { message: 'Request failed' } }),
    ]) {
      const folded = foldRemoteEvents([first, last], 'hub', [], 'turn');
      expect(folded.retry?.sinceMs).toBeUndefined();
      expect(folded.items.at(-1)?.kind).toBe('system');
    }
  });

  it('handles a delayed turn binding and clears anonymous retries when the next turn starts', () => {
    expect(foldRemoteEvents([first], 'hub').retry?.attempt).toBe('1/5');
    const missing = frame(2, 'error', { turnId: undefined, willRetry: true, error: { message: 'retrying' } });
    expect(foldRemoteEvents([missing], 'hub', [], 'turn').retry?.sinceMs).toBe(2000);
    expect(collectTurnRetries([missing, answer], 'hub').get('turn')?.pausedMs).toBe(5000);
    expect(collectTurnRetries([missing, frame(4, 'turn/started', { turnId: 'next' })], 'hub').size).toBe(0);
  });
});

describe('First prompt titles', () => {
  it('uses the same request from a native image prompt, live message and redacted snapshot', () => {
    const prompt = 'Osmat问题\n这个session加载不出来是为什么啊，排查原因修复\n然后处理其他问题';
    const text = `[附件 example.jpg: image/jpeg (已保存至本地临时路径: [local_path_redacted])]\n\n${prompt}`;
    const title = 'Osmat 会话加载失败';
    expect(firstPromptTitle(`# Files mentioned by the user:\n## x.png\nImage attachment: true\n## My request for Codex:\n${prompt}`)).toBe(title);
    expect(promptTitleFromEvents([frame(1, 'history/snapshot', { items: [{ role: 'user', text }] })])).toBe(title);
    expect(promptTitleFromEvents([frame(2, 'item/completed', { item: { type: 'userMessage', content: [{ text }] } })])).toBe(title);
    expect(firstPromptTitle('[附件 secret.jpg: image/jpeg')).toBe('');
    expect(firstPromptTitle('请帮我优化图库滚动。还有别的事情')).toBe('优化图库滚动');
  });
});

describe('Pre-receipt remote Stop and stale receipt isolation', () => {
  const originalFetch = globalThis.fetch;

  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  function createActionsHarness(fetchImpl: typeof fetch) {
    globalThis.fetch = fetchImpl;
    const runner: RemoteRunnerInfo = {
      id: 'pc',
      deviceName: 'demo-pc',
      online: true,
      hostGeneration: 'gen-1',
      workspaces: ['/repo'],
      candidates: [],
    };
    const initialSession: RemoteSessionInfo = {
      runnerId: 'pc',
      hubSessionId: 'hub',
      title: 'Remote Stop Test',
      agent: 'codex',
      workspacePath: '/repo',
      executionState: 'idle',
      controlConnected: true,
      hostGeneration: 'gen-1',
      online: true,
      currentTurnId: null,
    };
    let sessions: RemoteSessionInfo[] = [initialSession];
    let optimisticPrompts: OptimisticRemotePrompt[] = [];
    let controlPhase: AgentHubControlPhase = 'controlled';
    const toasts: string[] = [];
    const sessionsRef = { current: sessions };
    const navigationEpochRef = { current: 1 };
    const idempotencyRef = { current: createIdempotencyGuard(500) };
    const timersRef = { current: createTimerBag() };
    const onToastRef = { current: (msg: string) => { toasts.push(msg); } };
    let actions!: ReturnType<typeof useAgentHubActions>;

    function Harness() {
      actions = useAgentHubActions({
        runners: [runner],
        sessionsRef,
        navigationEpochRef,
        activeSession: sessions[0]!,
        activeRunner: runner,
        canonicalItems: [],
        optimisticPrompts,
        setOptimisticPrompts: (updater) => {
          optimisticPrompts = typeof updater === 'function' ? updater(optimisticPrompts) : updater;
        },
        setSessions: (updater) => {
          sessions = typeof updater === 'function' ? updater(sessions) : updater;
          sessionsRef.current = sessions;
        },
        setActiveTarget: () => {},
        setControlPhase: (updater) => {
          controlPhase = typeof updater === 'function' ? updater(controlPhase) : updater;
        },
        setGlobalApprovals: () => {},
        setGlobalQuestions: () => {},
        refreshSnapshot: async () => {},
        refreshActiveHistory: async () => {},
        idempotencyRef,
        timersRef,
        onToastRef,
      });
      return null;
    }

    renderToStaticMarkup(createElement(Harness));
    return {
      actions,
      getSessions: () => sessions,
      getOptimisticPrompts: () => optimisticPrompts,
      setOptimisticPromptsDirectly: (next: OptimisticRemotePrompt[]) => { optimisticPrompts = next; },
      getControlPhase: () => controlPhase,
      getToasts: () => toasts,
      cleanup: () => timersRef.current.clearAll(),
    };
  }

  it('deduplicates rapid double-click Stop while sending and ignores stale receipts from the stopped prompt', async () => {
    let resolveFirstPrompt!: () => void;
    let firstCmdId = '';
    let interruptPosts = 0;

    const harness = createActionsHarness(async (_url, init) => {
      const body = JSON.parse(String(init?.body ?? '{}')) as {
        client_cmd_id: string;
        command: { action: string; text?: string };
      };
      if (body.command.action === 'send_prompt' && body.command.text === 'first prompt') {
        firstCmdId = body.client_cmd_id;
        return await new Promise<Response>((resolve) => {
          resolveFirstPrompt = () => resolve(new Response(JSON.stringify({
            receipt: { client_cmd_id: firstCmdId, status: 'accepted', result: { turn: { id: 'turn-1' } } },
          }), { status: 200, headers: { 'content-type': 'application/json' } }));
        });
      }
      if (body.command.action === 'interrupt') {
        interruptPosts += 1;
        await new Promise((r) => setTimeout(r, 5));
        return new Response(JSON.stringify({ status: 'accepted' }), {
          status: 200, headers: { 'content-type': 'application/json' },
        });
      }
      return new Response(JSON.stringify({
        receipt: { client_cmd_id: body.client_cmd_id, status: 'accepted', result: { turn: { id: 'turn-2' } } },
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    });

    try {
      const firstSend = harness.actions.sendOptimisticPrompt('first prompt');
      expect(harness.getOptimisticPrompts()).toHaveLength(1);
      expect(isPreReceiptOptimisticPrompt(harness.getOptimisticPrompts()[0]!)).toBe(true);

      // Rapid double-click Stop fires only one interrupt POST and clears pre-receipt optimistic prompt
      const [firstStop, secondStop] = await Promise.all([
        harness.actions.sendSessionCommand({ action: 'interrupt' }, '中断当前轮次'),
        harness.actions.sendSessionCommand({ action: 'interrupt' }, '中断当前轮次'),
      ]);
      expect(firstStop).toBe(true);
      expect(secondStop).toBe(false);
      expect(interruptPosts).toBe(1);
      expect(harness.getOptimisticPrompts()).toHaveLength(0);

      // Immediately send a second prompt
      const secondOk = await harness.actions.sendOptimisticPrompt('second prompt');
      expect(secondOk).toBe(true);
      expect(harness.getSessions()[0]?.currentTurnId).toBe('turn-2');
      expect(harness.getSessions()[0]?.executionState).toBe('running');

      // Delayed HTTP receipt from the stopped first prompt arrives after second turn started
      resolveFirstPrompt();
      expect(await firstSend).toBe(false);
      expect(harness.getSessions()[0]?.currentTurnId).toBe('turn-2');
      expect(harness.getOptimisticPrompts().map((p) => p.text)).toEqual(['second prompt']);

      // Delayed SSE receipt from the stopped first prompt also does not touch the second turn
      const afterSse = applyPromptReceipt(harness.getOptimisticPrompts(), 'pc', {
        client_cmd_id: firstCmdId,
        status: 'rejected',
        code: 'interrupted',
      });
      expect(afterSse).toEqual(harness.getOptimisticPrompts());
      expect(afterSse[0]?.status).toBe('sent');
      expect(afterSse[0]?.turnId).toBe('turn-2');
    } finally {
      harness.cleanup();
    }
  });

  it('allows Stop after HTTP 202 acceptance before receipt and handles runner error cleanly without throwing', async () => {
    const actionsSent: string[] = [];
    const harness = createActionsHarness(async (_url, init) => {
      const body = JSON.parse(String(init?.body ?? '{}')) as {
        client_cmd_id: string;
        command: { action: string };
      };
      actionsSent.push(body.command.action);
      if (body.command.action === 'send_prompt') {
        return new Response(JSON.stringify({ status: 'queued' }), {
          status: 202, headers: { 'content-type': 'application/json' },
        });
      }
      return new Response(JSON.stringify({ error: 'no_active_turn', message: '当前无执行中轮次' }), {
        status: 409, headers: { 'content-type': 'application/json' },
      });
    });

    try {
      const sent = await harness.actions.sendOptimisticPrompt('queued prompt');
      expect(sent).toBe(true);
      // HTTP 202 leaves executionState idle and optimistic prompt in pre-receipt 'sent' state
      expect(harness.getSessions()[0]?.executionState).toBe('idle');
      expect(harness.getOptimisticPrompts()).toHaveLength(1);
      expect(isPreReceiptOptimisticPrompt(harness.getOptimisticPrompts()[0]!)).toBe(true);

      // Clicking Stop before runner persists the prompt delivers interrupt and returns false without throwing
      const stopped = await harness.actions.sendSessionCommand({ action: 'interrupt' }, '中断当前轮次');
      expect(stopped).toBe(false);
      expect(actionsSent).toEqual(['send_prompt', 'interrupt']);
      expect(harness.getOptimisticPrompts()).toHaveLength(0);
      expect(harness.getControlPhase()).toBe('controlled');
    } finally {
      harness.cleanup();
    }
  });
});
