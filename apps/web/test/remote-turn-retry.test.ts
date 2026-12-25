import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AgentHubComposerDock } from '../src/components/AgentHubComposerDock';
import { LiveTurnProgress } from '../src/components/LiveTurnProgress';
import { I18nProvider } from '../src/i18n/messages';
import { requestRemoteV3Json, type RemoteSessionInfo } from '../src/lib/agenthubRemoteClient';
import { foldRemoteEvents } from '../src/lib/agenthubRemoteFold';
import { firstPromptTitle } from '../src/lib/codexTranscript';
import {
  canInterruptAfterStart,
  executeUnknownOutcomeRetry,
  hasPendingAsyncStart,
  isUnknownOutcomeError,
  resolveRemoteCommandRetryStatus,
} from '../src/lib/remoteCommandRetry';
import { collectTurnRetries, reconnectLabel } from '../src/lib/remoteTurnRetry';
import { applyPromptReceipt, type AgentHubControlPhase, type OptimisticRemotePrompt } from '../src/state/agentHubFsm';
import { createTimerBag } from '../src/state/ephemeralStores';
import { useAgentHubActions, type ActiveRemoteTarget } from '../src/state/useAgentHubActions';
import { createIdempotencyGuard } from '../src/utils/experienceContinuity';
import type { AgentHubGlobalStore } from '../src/state/useAgentHubStore';
import { clearCachedRemoteSessionEvents, peekRemoteSession, setCachedRemoteSessionEvents } from '../src/state/agentHubPreload';
import { promptTitleFromEvents } from '../src/state/remoteSessionTitles';
import {
  enqueueRemoteQueueDraft,
  executeRemoteQueueRequest,
  remoteQueuePath,
  type RemoteQueueEntry,
  type RemoteQueueScope,
} from '../src/state/useRemotePromptQueue';
import { draftAction } from '../src/state/useSharedDraft';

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

describe('Remote prompt queue conflict refresh and keepalive', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  function jsonResponse(body: unknown, status = 200) {
    return new Response(JSON.stringify(body), {
      status,
      headers: { 'content-type': 'application/json' },
    });
  }

  it('(a) refreshes queue list and revision immediately on queue_conflict without auto-resubmitting remove/steer', async () => {
    const path = remoteQueuePath(target);
    const key = JSON.stringify(['ep', path]);
    const scope: RemoteQueueScope = { key, revision: 'rev-1', loading: false, writing: false };
    let items: RemoteQueueEntry[] = [{ id: 'old-1', state: 'waiting', command: { text: 'old' } }];
    const retryMap = new Map<string, { body: string; id: string }>();
    const toasts: string[] = [];
    const calls: Array<{ action: string; revision?: string; id?: string; keepalive?: boolean }> = [];

    let serverRev = 'rev-2';
    let serverItems: RemoteQueueEntry[] = [{ id: 'other-1', state: 'waiting', command: { text: 'from-other-device' } }];

    vi.stubGlobal('fetch', vi.fn(async (_url: string, init?: RequestInit) => {
      const payload = JSON.parse(String(init?.body ?? '{}')) as {
        action: string; revision?: string; id?: string; command?: { text: string };
      };
      calls.push({ action: payload.action, revision: payload.revision, id: payload.id, keepalive: init?.keepalive });
      if (payload.action === 'list') {
        return jsonResponse({ revision: serverRev, items: serverItems });
      }
      if (payload.revision !== serverRev) {
        return jsonResponse({ error: 'queue_conflict' }, 409);
      }
      if (payload.action === 'enqueue' && payload.id && payload.command) {
        serverRev = 'rev-3';
        serverItems = [...serverItems, { id: payload.id, state: 'waiting', command: { text: payload.command.text } }];
        return jsonResponse({ revision: serverRev, items: serverItems });
      }
      return jsonResponse({ revision: serverRev, items: serverItems });
    }));

    const submit = (body: Parameters<typeof executeRemoteQueueRequest>[2]) =>
      executeRemoteQueueRequest(path, scope, body, {
        isCurrentScope: () => true,
        onSnapshot: (next) => { items = next; },
        toast: (msg) => { toasts.push(msg); },
      });

    const first = await enqueueRemoteQueueDraft({ prompt: 'follow up' }, key, retryMap, submit, () => 'cmd-1');
    expect(first.ok).toBe(false);
    expect(scope.revision).toBe('rev-2');
    expect(items.map(i => i.id)).toEqual(['other-1']);
    expect(retryMap.get(key)?.id).toBe('cmd-1');
    expect(toasts).toEqual(['队列已变化，请刷新后重试']);
    expect(calls.map(c => [c.action, c.revision, c.keepalive])).toEqual([
      ['enqueue', 'rev-1', true],
      ['list', undefined, undefined],
    ]);

    const second = await enqueueRemoteQueueDraft({ prompt: 'follow up' }, key, retryMap, submit, () => 'cmd-unused');
    expect(second.ok).toBe(true);
    expect(second.id).toBe('cmd-1');
    expect(scope.revision).toBe('rev-3');
    expect(retryMap.size).toBe(0);
    expect(items.map(i => i.id)).toEqual(['other-1', 'cmd-1']);

    serverRev = 'rev-4';
    calls.length = 0;
    expect(await submit({ action: 'remove', id: 'other-1' })).toBe(false);
    expect(scope.revision).toBe('rev-4');
    expect(calls.map(c => c.action)).toEqual(['remove', 'list']);

    serverRev = 'rev-5';
    calls.length = 0;
    expect(await submit({ action: 'steer', id: 'cmd-1', turn: 'turn-1' })).toBe(false);
    expect(scope.revision).toBe('rev-5');
    expect(calls.map(c => c.action)).toEqual(['steer', 'list']);
  });

  it('(b) reconciles already-queued enqueue id after lost HTTP response with 0 duplicate writes', async () => {
    const path = remoteQueuePath(target);
    const key = JSON.stringify(['ep', path]);
    const scope: RemoteQueueScope = { key, revision: 'rev-1', loading: false, writing: false };
    let items: RemoteQueueEntry[] = [];
    const retryMap = new Map<string, { body: string; id: string }>();
    const toasts: string[] = [];
    const writeActions: string[] = [];

    let serverItems: RemoteQueueEntry[] = [];
    vi.stubGlobal('fetch', vi.fn(async (_url: string, init?: RequestInit) => {
      const payload = JSON.parse(String(init?.body ?? '{}')) as {
        action: string; id?: string; command?: { text: string };
      };
      if (payload.action === 'enqueue' && payload.id && payload.command) {
        writeActions.push(payload.action);
        if (payload.id === 'cmd-committed') {
          serverItems = [{ id: payload.id, state: 'waiting', command: { text: payload.command.text } }];
        }
        throw new TypeError('network connection lost');
      }
      if (payload.action === 'list') {
        return jsonResponse({ revision: serverItems.length ? 'rev-2' : 'rev-1', items: serverItems });
      }
      return jsonResponse({ revision: 'rev-1', items: serverItems });
    }));

    const submit = (body: Parameters<typeof executeRemoteQueueRequest>[2]) =>
      executeRemoteQueueRequest(path, scope, body, {
        isCurrentScope: () => true,
        onSnapshot: (next) => { items = next; },
        toast: (msg) => { toasts.push(msg); },
      });

    const committed = await enqueueRemoteQueueDraft({ prompt: 'persisted' }, key, retryMap, submit, () => 'cmd-committed');
    expect(committed).toEqual({ ok: true, id: 'cmd-committed' });
    expect(retryMap.size).toBe(0);
    expect(scope.revision).toBe('rev-2');
    expect(items.map(i => i.id)).toEqual(['cmd-committed']);
    expect(toasts).toEqual([]);
    expect(writeActions).toEqual(['enqueue']);

    serverItems = [];
    const notCommitted = await enqueueRemoteQueueDraft({ prompt: 'dropped' }, key, retryMap, submit, () => 'cmd-missing');
    expect(notCommitted).toEqual({ ok: false, id: 'cmd-missing' });
    expect(retryMap.get(key)?.id).toBe('cmd-missing');
    expect(toasts).toEqual(['未能确认队列变更，请检查连接后重试']);
  });

  it('(c) attaches keepalive: true when explicitly enabled <= 60 KiB UTF-8, omits it > 60 KiB, and preserves AbortSignal', async () => {
    const captured: Array<{ keepalive?: boolean; hasSignal: boolean; signalAborted: boolean }> = [];
    vi.stubGlobal('fetch', vi.fn(async (_url: string, init?: RequestInit) => {
      captured.push({
        keepalive: init?.keepalive,
        hasSignal: Boolean(init?.signal),
        signalAborted: Boolean(init?.signal?.aborted),
      });
      return jsonResponse({ revision: 'rev-1', items: [] });
    }));

    const path = remoteQueuePath(target);
    const controller = new AbortController();

    await requestRemoteV3Json(path, { action: 'enqueue', id: 'k1', command: { text: 'hello' } }, 5000, undefined, controller.signal, true);
    await requestRemoteV3Json(path, { action: 'list' }, undefined, undefined, controller.signal, false);
    const cjkOver60KiB = '中'.repeat(21_000);
    await requestRemoteV3Json(path, { action: 'enqueue', id: 'k2', command: { text: cjkOver60KiB } }, 5000, undefined, controller.signal, true);

    expect(captured).toEqual([
      { keepalive: true, hasSignal: true, signalAborted: false },
      { keepalive: undefined, hasSignal: true, signalAborted: false },
      { keepalive: undefined, hasSignal: true, signalAborted: false },
    ]);
  });

  it('(d) preserves FIFO order on recovery, respects queue_full capacity bounds, and isolates shared draft state', async () => {
    const path = remoteQueuePath(target);
    const key = JSON.stringify(['ep', path]);
    const scope: RemoteQueueScope = { key, revision: 'rev-1', loading: false, writing: false };
    let items: RemoteQueueEntry[] = [];
    const retryMap = new Map<string, { body: string; id: string }>();
    const toasts: string[] = [];
    const actions: string[] = [];

    const maxCapacity = 2;
    let rev = 1;
    let serverItems: RemoteQueueEntry[] = [];
    let dropSecondResponseOnce = true;

    vi.stubGlobal('fetch', vi.fn(async (_url: string, init?: RequestInit) => {
      const payload = JSON.parse(String(init?.body ?? '{}')) as {
        action: string; id?: string; command?: { text: string };
      };
      actions.push(payload.action);
      if (payload.action === 'list') {
        return jsonResponse({ revision: `rev-${rev}`, items: serverItems });
      }
      if (payload.action === 'enqueue' && payload.id && payload.command) {
        if (serverItems.length >= maxCapacity) {
          return jsonResponse({ error: 'queue_full' }, 409);
        }
        rev++;
        serverItems = [...serverItems, { id: payload.id, state: 'waiting', command: { text: payload.command.text } }];
        if (payload.id === 'fifo-2' && dropSecondResponseOnce) {
          dropSecondResponseOnce = false;
          throw new TypeError('timeout');
        }
        return jsonResponse({ revision: `rev-${rev}`, items: serverItems });
      }
      return jsonResponse({ revision: `rev-${rev}`, items: serverItems });
    }));

    const submit = (body: Parameters<typeof executeRemoteQueueRequest>[2]) =>
      executeRemoteQueueRequest(path, scope, body, {
        isCurrentScope: () => true,
        onSnapshot: (next) => { items = next; },
        toast: (msg) => { toasts.push(msg); },
      });

    expect((await enqueueRemoteQueueDraft({ prompt: 'first' }, key, retryMap, submit, () => 'fifo-1')).ok).toBe(true);
    expect((await enqueueRemoteQueueDraft({ prompt: 'second' }, key, retryMap, submit, () => 'fifo-2')).ok).toBe(true);
    expect(items.map(i => i.id)).toEqual(['fifo-1', 'fifo-2']);

    actions.length = 0;
    const full = await enqueueRemoteQueueDraft({ prompt: 'third' }, key, retryMap, submit, () => 'fifo-3');
    expect(full.ok).toBe(false);
    expect(actions).toEqual(['enqueue']);
    expect(toasts).toEqual(['队列已满，请先处理排队消息']);

    expect(draftAction('unsent draft', { revision: 1, text: 'remote draft' }, { revision: 1, dirty: true })).toBe('push');
    expect(draftAction('unsent draft', { revision: 2, text: 'remote draft' }, { revision: 1, dirty: true })).toBe('conflict');
    expect(items.map(i => i.id)).toEqual(['fifo-1', 'fifo-2']);
  });
});

describe('Remote v3 command status check before retry', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('preserves retryCommand and clientCmdId on indeterminate receipt and ignores stale receipts on turn-bound prompts', () => {
    const retryCommand = { hostGeneration: 'g1', command: { action: 'send_prompt', text: '继续执行' } };
    const sending: OptimisticRemotePrompt = {
      id: 'opt_1', runnerId: 'pc', hubSessionId: 'hub', text: '继续执行',
      clientCmdId: 'cmd_ind_1', createdAt: 1, status: 'sending', retryCommand,
    };
    const indeterminate = applyPromptReceipt([sending], 'pc', {
      client_cmd_id: 'cmd_ind_1', status: 'indeterminate', code: 'host_lost',
    });
    expect(indeterminate[0]).toMatchObject({
      status: 'failed',
      errorCode: 'indeterminate',
      clientCmdId: 'cmd_ind_1',
      retryCommand,
    });
    expect(isUnknownOutcomeError(indeterminate[0]?.errorCode)).toBe(true);

    const rejected = applyPromptReceipt([sending], 'pc', {
      client_cmd_id: 'cmd_ind_1', status: 'rejected', code: 'turn_changed',
    });
    expect(rejected[0]?.retryCommand).toBeUndefined();

    const confirmed = applyPromptReceipt(indeterminate, 'pc', {
      client_cmd_id: 'cmd_ind_1', status: 'accepted', result: { turn: { id: 'turn_99' } },
    });
    expect(confirmed[0]).toMatchObject({ status: 'sent', turnId: 'turn_99', retryCommand: undefined });
    expect(applyPromptReceipt(confirmed, 'pc', {
      client_cmd_id: 'cmd_ind_1', status: 'failed', code: 'host_lost',
    })).toBe(confirmed);
    expect(applyPromptReceipt(confirmed, 'pc', {
      client_cmd_id: 'cmd_ind_1', status: 'indeterminate',
    })).toBe(confirmed);
  });

  it('resolves already-succeeded/accepted/running commands via detail lookup with zero extra POST writes', async () => {
    const retryCommand = { hostGeneration: 'g1', command: { action: 'send_prompt', text: '修复重试' } };
    const failedPrompt: OptimisticRemotePrompt = {
      id: 'opt_ok', runnerId: 'pc', hubSessionId: 'hub', text: '修复重试',
      clientCmdId: 'cmd_done_1', createdAt: 1, status: 'failed', errorCode: 'indeterminate', retryCommand,
    };
    let prompts = [failedPrompt];
    const postBodies: unknown[] = [];
    const detailUrls: string[] = [];
    vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
      if (init?.method === 'POST') {
        postBodies.push(JSON.parse(String(init.body)));
        return Response.json({ receipt: { status: 'accepted' } });
      }
      detailUrls.push(url);
      return Response.json({
        binding: null,
        cursor: 12,
        commands: [{
          command: { client_cmd_id: 'cmd_done_1', hub_session_id: 'hub', host_generation: 'g1', command: retryCommand.command },
          receipt: { status: 'succeeded', result: { turn: { id: 'turn_42' } } },
        }],
      });
    });

    const refreshed = vi.fn(async () => {});
    const outcome = await executeUnknownOutcomeRetry({
      prompt: failedPrompt,
      inFlightIds: new Set(),
      setOptimisticPrompts: (updater) => { prompts = updater(prompts); },
      refreshActiveHistory: refreshed,
    });
    expect(outcome).toBe('reconciled');
    expect(detailUrls).toHaveLength(1);
    expect(detailUrls[0]).toContain('/v3/remote/sessions/pc/hub?osmat_gateway=1');
    expect(postBodies).toHaveLength(0);
    expect(prompts[0]).toMatchObject({ status: 'sent', turnId: 'turn_42', errorCode: undefined, retryCommand: undefined });
    expect(refreshed).toHaveBeenCalledWith(true);

    expect(resolveRemoteCommandRetryStatus({
      commands: [{ command: { client_cmd_id: 'c1', hub_session_id: 'hub', host_generation: 'g1', command: { action: 'interrupt' } }, receipt: null }],
    }, 'c1', 'hub')).toMatchObject({ action: 'reconcile', reason: 'in_flight' });
    expect(resolveRemoteCommandRetryStatus({
      commands: [{ command: { client_cmd_id: 'c2', hub_session_id: 'hub', host_generation: 'g1', command: { action: 'interrupt' } }, receipt: { status: 'failed', code: 'runner_offline' } }],
    }, 'c2', 'hub')).toMatchObject({ action: 'resend', reason: 'terminal_failure' });
  });

  it('replays with exact original clientCmdId, triggers accepted callback, and surfaces failure toast', async () => {
    const launchCmd = { action: 'connect', mode: 'create', workspace_path: 'ws-1', initial_prompt: { text: '启动任务' } };
    const failedLaunch: OptimisticRemotePrompt = {
      id: 'opt_launch', runnerId: 'pc', hubSessionId: 'hub_new', text: '启动任务',
      clientCmdId: 'cmd_launch_1', createdAt: 1, status: 'failed', errorCode: 'command_outcome_unknown',
      retryCommand: { hostGeneration: 'g1', command: launchCmd },
      launch: { workspacePath: 'ws-1', label: 'Repo' },
    };
    let prompts = [failedLaunch];
    const postBodies: Array<Record<string, unknown>> = [];
    const onResentAccepted = vi.fn();
    vi.stubGlobal('fetch', async (_url: string, init?: RequestInit) => {
      if (init?.method === 'POST') {
        const body = JSON.parse(String(init.body)) as Record<string, unknown>;
        postBodies.push(body);
        return Response.json({ receipt: { client_cmd_id: body.client_cmd_id, status: 'accepted', result: { turn: { id: 'turn_new' } } } });
      }
      return Response.json({ binding: null, cursor: 0, commands: [] });
    });

    const outcome = await executeUnknownOutcomeRetry({
      prompt: failedLaunch,
      inFlightIds: new Set(),
      setOptimisticPrompts: (updater) => { prompts = updater(prompts); },
      refreshActiveHistory: async () => {},
      onResentAccepted,
    });
    expect(outcome).toBe('resent_ok');
    expect(onResentAccepted).toHaveBeenCalledWith('turn_new');
    expect(postBodies).toHaveLength(1);
    expect(postBodies[0]).toMatchObject({
      client_cmd_id: 'cmd_launch_1',
      hub_session_id: 'hub_new',
      host_generation: 'g1',
      command: launchCmd,
    });
    expect(prompts[0]).toMatchObject({ status: 'sent', turnId: 'turn_new', retryCommand: undefined });

    // Failure toast on rejected resend
    const toasts: string[] = [];
    let failedList = [failedLaunch];
    const failedOutcome = await executeUnknownOutcomeRetry({
      prompt: failedLaunch,
      inFlightIds: new Set(),
      setOptimisticPrompts: (updater) => { failedList = updater(failedList); },
      refreshActiveHistory: async () => {},
      onToast: (msg) => toasts.push(msg),
      fetchDetail: async () => ({ ok: true, status: 200, data: { binding: null, cursor: 0, commands: [] } }),
      dispatchCommand: async () => ({ ok: false, status: 400, data: null, errorCode: 'runner_offline', errorMessage: '工作站离线' }),
    });
    expect(failedOutcome).toBe('resent_failed');
    expect(toasts).toEqual(['工作站离线']);
  });

  it('locks rapid double-click Retry in flight, transitions to sending immediately, and fires at most one request', async () => {
    const retryCommand = { hostGeneration: 'g1', command: { action: 'send_prompt', text: '双击重试' } };
    const failedPrompt: OptimisticRemotePrompt = {
      id: 'opt_dbl',
      runnerId: 'pc',
      hubSessionId: 'hub_dbl',
      text: '双击重试',
      clientCmdId: 'cmd_dbl_1',
      createdAt: 1,
      status: 'failed',
      errorCode: 'indeterminate',
      retryCommand,
    };
    let prompts = [failedPrompt];
    const inFlightIds = new Set<string>();
    let resolveDetail!: (value: { ok: boolean; status: number; data: { binding: null; cursor: number; commands: [] } }) => void;
    let detailCalls = 0;
    let dispatchCalls = 0;

    const firstAttempt = executeUnknownOutcomeRetry({
      prompt: failedPrompt,
      inFlightIds,
      setOptimisticPrompts: (updater) => { prompts = updater(prompts); },
      refreshActiveHistory: async () => {},
      fetchDetail: async () => {
        detailCalls += 1;
        return new Promise((resolve) => { resolveDetail = resolve; });
      },
      dispatchCommand: async () => {
        dispatchCalls += 1;
        return { ok: true, status: 200, data: { receipt: { status: 'accepted', result: { turn: { id: 'turn_dbl' } } } } };
      },
    });

    expect(prompts[0]?.status).toBe('sending');
    expect(inFlightIds.has('opt_dbl')).toBe(true);

    const secondAttempt = await executeUnknownOutcomeRetry({
      prompt: failedPrompt,
      inFlightIds,
      setOptimisticPrompts: (updater) => { prompts = updater(prompts); },
      refreshActiveHistory: async () => {},
      fetchDetail: async () => { detailCalls += 1; return { ok: true, status: 200, data: { binding: null, cursor: 0, commands: [] } }; },
      dispatchCommand: async () => { dispatchCalls += 1; return { ok: true, status: 200, data: null }; },
    });
    expect(secondAttempt).toBe('locked');
    expect(detailCalls).toBe(1);
    expect(dispatchCalls).toBe(0);

    resolveDetail({ ok: true, status: 200, data: { binding: null, cursor: 0, commands: [] } });
    expect(await firstAttempt).toBe('resent_ok');
    expect(detailCalls).toBe(1);
    expect(dispatchCalls).toBe(1);
    expect(inFlightIds.has('opt_dbl')).toBe(false);
    expect(prompts[0]).toMatchObject({ status: 'sent', turnId: 'turn_dbl' });
    expect(resolveRemoteCommandRetryStatus(null, 'cmd_dbl_1', 'hub_dbl')).toEqual({
      action: 'resend',
      reason: 'detail_unavailable',
    });
  });
});

describe('Async start interrupt helpers', () => {
  const baseSession: RemoteSessionInfo = {
    hubSessionId: 'hub',
    runnerId: 'pc',
    title: 'Demo',
    agent: 'codex',
    workspacePath: '/repo',
    executionState: 'idle',
    controlConnected: false,
    hostGeneration: 'gen-1',
    online: true,
    currentTurnId: null,
    bindingStateAtMs: 1000,
  };

  it('allows interrupt on HTTP 202 across SSE races and on failed start with active turn, while fencing stale receipts', () => {
    const http202 = { ok: true, status: 202, data: null };
    // HTTP 202 racing with SSE turn/started
    expect(canInterruptAfterStart({ ...baseSession, executionState: 'running', currentTurnId: 'turn-sse' }, 'gen-1', 1000, http202)).toBe(true);
    // HTTP 202 racing with newer bindingStateAtMs
    expect(canInterruptAfterStart({ ...baseSession, bindingStateAtMs: 2500 }, 'gen-1', 1000, http202)).toBe(true);
    // Failed HTTP start when SSE already populated currentTurnId
    expect(canInterruptAfterStart({ ...baseSession, executionState: 'running', currentTurnId: 'turn-live' }, 'gen-1', 1000, { ok: false, status: 504, data: null })).toBe(true);
    // Failed HTTP start without active currentTurnId
    expect(canInterruptAfterStart(baseSession, 'gen-1', 1000, { ok: false, status: 504, data: null })).toBe(false);
    // Host generation mismatch rejected even on HTTP 202 or active turn
    expect(canInterruptAfterStart({ ...baseSession, currentTurnId: 'turn-sse' }, 'gen-old', 1000, http202)).toBe(false);
    expect(canInterruptAfterStart({ ...baseSession, currentTurnId: 'turn-sse' }, 'gen-old', 1000, { ok: false, status: 504, data: null })).toBe(false);
    // releasing_control rejected even on HTTP 202 or active turn
    expect(canInterruptAfterStart({ ...baseSession, executionState: 'releasing_control', currentTurnId: 'turn-sse' }, 'gen-1', 1000, http202)).toBe(false);
    // Synchronous stale receipt rejected by canApplyTurnStart delegation
    const syncOld = { ok: true, status: 200, data: { receipt: { status: 'accepted', result: { turn: { id: 'turn-old' } } } } };
    expect(canInterruptAfterStart({ ...baseSession, currentTurnId: 'turn-new' }, 'gen-1', 1000, syncOld)).toBe(false);
    expect(canInterruptAfterStart({ ...baseSession, bindingStateAtMs: 2000 }, 'gen-1', 1000, syncOld)).toBe(false);
    // Synchronous matching receipt allowed
    expect(canInterruptAfterStart({ ...baseSession, currentTurnId: 'turn-old' }, 'gen-1', 1000, syncOld)).toBe(true);
    // Undefined live session falls back to started.ok
    expect(canInterruptAfterStart(undefined, 'gen-1', 1000, http202)).toBe(true);
    expect(canInterruptAfterStart(undefined, 'gen-1', 1000, { ok: false, status: 500, data: null })).toBe(false);
  });

  it('detects pending async starts on idle sessions after HTTP 202 and excludes reconciled or releasing sessions', () => {
    const sentUnreconciled: OptimisticRemotePrompt = {
      id: 'opt_1', runnerId: 'pc', hubSessionId: 'hub', text: 'run', createdAt: 1, status: 'sent',
    };
    const sentReconciled: OptimisticRemotePrompt = { ...sentUnreconciled, turnId: 'turn-1' };
    const otherSession: OptimisticRemotePrompt = { ...sentUnreconciled, hubSessionId: 'hub-other' };

    expect(hasPendingAsyncStart(baseSession, [sentUnreconciled])).toBe(true);
    expect(hasPendingAsyncStart(baseSession, [sentReconciled])).toBe(false);
    expect(hasPendingAsyncStart({ ...baseSession, executionState: 'connecting' }, [sentReconciled])).toBe(true);
    expect(hasPendingAsyncStart({ ...baseSession, executionState: 'releasing_control' }, [sentUnreconciled])).toBe(false);
    expect(hasPendingAsyncStart(baseSession, [{ ...sentUnreconciled, status: 'sending' }, otherSession])).toBe(false);
  });

  it('keeps Stop visible in AgentHubComposerDock after HTTP 202 on existing idle sessions until reconciled or releasing', () => {
    const renderDock = (session: RemoteSessionInfo, activeItems: AgentHubGlobalStore['activeItems']) => renderToStaticMarkup(
      createElement(I18nProvider, { locale: 'zh', setLocale: () => {} }, createElement(AgentHubComposerDock, {
        agentHub: {
          startingTurn: false,
          controlPhase: 'readonly',
          activeItems,
          queue: { items: [], busy: false, attachments: [], setAttachments: () => {}, enqueue: async () => true, remove: async () => true, steer: async () => true },
          sendSessionCommand: async () => true,
        } as unknown as AgentHubGlobalStore,
        session,
        sessionScopeKey: 'ah:pc::hub',
        runnerLabel: 'pc',
        modelOptions: [],
        codexGoal: false,
        canSendGoalNow: false,
        isMobile: false,
        isEn: false,
        isRemoteRunning: false,
        cmdBusy: false,
        controlPending: false,
        browserOnline: true,
        canDeliverNow: true,
        canSteer: false,
        syncDrafts: false,
        onDispatchPayload: async () => true,
      })),
    );
    const stopButton = /<button[^>]*class="remote-interrupt-btn"[^>]*>/;
    const after202 = renderDock(baseSession, [{ id: 'opt_1', kind: 'user', text: 'run', optimisticStatus: 'sent' }]);
    expect(after202.match(stopButton)?.[0]).toContain('aria-label="停止"');
    expect(after202.match(stopButton)?.[0]).not.toContain('disabled');
    expect(renderDock(baseSession, [{ id: 'u1', kind: 'user', text: 'run', turnId: 'turn-1' }])).not.toMatch(stopButton);
    expect(renderDock({ ...baseSession, executionState: 'releasing_control' }, [{ id: 'opt_1', kind: 'user', text: 'run', optimisticStatus: 'sent' }])).not.toMatch(stopButton);
  });
});

describe('Remote prompt queue FIFO serialization and retryMap preservation', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  const jsonRes = (body: unknown, status = 200) =>
    new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

  it('serializes overlapping enqueue/remove/steer in FIFO order, cancels on scope switch, and preserves retryMap prior to dispatch', async () => {
    const path = remoteQueuePath(target);
    const key = JSON.stringify(['ep', path]);
    const scope: RemoteQueueScope = { key, revision: 'rev-0', loading: false, writing: false };
    let serverRev = 0;
    let serverItems: RemoteQueueEntry[] = [];
    let currentScope = true;
    const seen: Array<{ action: string; id?: string; revision?: string }> = [];
    const mutatingEvents: boolean[] = [];
    let releaseFirst!: () => void;
    const firstStarted = new Promise<void>(resolve => {
      vi.stubGlobal('fetch', vi.fn(async (_url: string, init?: RequestInit) => {
        const p = JSON.parse(String(init?.body ?? '{}')) as { action: string; id?: string; revision?: string; command?: { text: string } };
        seen.push({ action: p.action, id: p.id, revision: p.revision });
        if (p.action === 'enqueue' && p.id === 'q-1') {
          resolve();
          await new Promise<void>(r => { releaseFirst = r; });
        }
        if (p.revision !== `rev-${serverRev}`) return jsonRes({ error: 'queue_conflict' }, 409);
        serverRev += 1;
        if (p.action === 'enqueue' && p.id && p.command) {
          serverItems = [...serverItems, { id: p.id, state: 'waiting', command: { text: p.command.text } }];
        } else if (p.action === 'remove' || p.action === 'steer') {
          serverItems = serverItems.filter(i => i.id !== p.id);
        }
        return jsonRes({ revision: `rev-${serverRev}`, items: serverItems });
      }));
    });
    const retryMap = new Map<string, { body: string; id: string }>();
    const submit = (body: Parameters<typeof executeRemoteQueueRequest>[2]) =>
      executeRemoteQueueRequest(path, scope, body, {
        isCurrentScope: () => currentScope,
        onSnapshot: () => {},
        onMutatingChange: (w) => mutatingEvents.push(w),
        toast: () => {},
      });

    const p1 = enqueueRemoteQueueDraft({ prompt: 'first' }, key, retryMap, submit, () => 'q-1');
    await firstStarted;
    const p2 = enqueueRemoteQueueDraft({ prompt: 'second' }, key, retryMap, submit, () => 'q-2');
    const p3 = submit({ action: 'remove', id: 'q-1' });
    const p4 = submit({ action: 'steer', id: 'q-2', turn: 'turn-1' });
    releaseFirst();
    const [r1, r2, r3, r4] = await Promise.all([p1, p2, p3, p4]);
    expect([r1.ok, r2.ok, r3, r4]).toEqual([true, true, true, true]);
    expect(seen).toEqual([
      { action: 'enqueue', id: 'q-1', revision: 'rev-0' },
      { action: 'enqueue', id: 'q-2', revision: 'rev-1' },
      { action: 'remove', id: 'q-1', revision: 'rev-2' },
      { action: 'steer', id: 'q-2', revision: 'rev-3' },
    ]);
    expect(mutatingEvents).toEqual([true, false]);
    expect(scope.writing).toBe(false);

    // Scope-switch cancellation preserves prior failed retryMap entry and skips dispatch
    seen.length = 0;
    retryMap.set(key, { body: JSON.stringify({ action: 'send_prompt', text: 'failed-before' }), id: 'cmd-failed-prev' });
    let releaseHold!: () => void;
    const holdStarted = new Promise<void>(resolve => {
      vi.stubGlobal('fetch', vi.fn(async (_url: string, init?: RequestInit) => {
        const p = JSON.parse(String(init?.body ?? '{}')) as { action: string; id?: string };
        seen.push({ action: p.action, id: p.id });
        if (p.id === 'hold-1') {
          resolve();
          await new Promise<void>(r => { releaseHold = r; });
        }
        return jsonRes({ revision: 'rev-5', items: [] });
      }));
    });
    const hold = submit({ action: 'remove', id: 'hold-1' });
    await holdStarted;
    const cancelled = enqueueRemoteQueueDraft({ prompt: 'other-draft' }, key, retryMap, submit, () => 'cmd-never-sent');
    currentScope = false;
    releaseHold();
    expect(await hold).toBe(true);
    expect(await cancelled).toEqual({ ok: false, id: '' });
    expect(seen).toEqual([{ action: 'remove', id: 'hold-1' }]);
    expect(retryMap.get(key)?.id).toBe('cmd-failed-prev');
    expect(scope.writing).toBe(false);
  });
});

describe('Retry reconciliation authoritative binding & stale turn fencing', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  const makeSession = (hubSessionId: string): RemoteSessionInfo => ({
    runnerId: 'pc', hubSessionId, title: hubSessionId, online: true, hostGeneration: 'g1',
    workspacePath: 'ws-1', agent: 'codex', controlConnected: true, executionState: 'idle',
    currentTurnId: null, providerSessionId: `prov_${hubSessionId}`,
  });

  it('keeps completed turns idle with synced controlPhase across session switches and skips running fallback on succeeded without binding', async () => {
    const retryCommand = { hostGeneration: 'g1', command: { action: 'send_prompt', text: '已完成回合' } };
    const basePrompt: OptimisticRemotePrompt = {
      id: 'opt_done', runnerId: 'pc', hubSessionId: 'hub_a', text: '已完成回合',
      clientCmdId: 'cmd_done_rec', createdAt: 1, status: 'failed', errorCode: 'indeterminate',
      acquireControl: true, retryCommand,
    };
    const runCase = async (binding: Record<string, unknown> | null, receiptStatus: 'succeeded' | 'accepted', switchMidFlight = false) => {
      let sessions = [makeSession('hub_a'), makeSession('hub_b')];
      let prompts = [{ ...basePrompt }];
      let phase: AgentHubControlPhase = 'controlled';
      const navigationEpochRef = { current: 1 };
      const activeTargetRef: { current: ActiveRemoteTarget | null } = { current: { runnerId: 'pc', hubSessionId: 'hub_a' } };
      const refreshActiveHistory = vi.fn(async () => {});
      const setControlPhaseSpy = vi.fn((u: AgentHubControlPhase | ((p: AgentHubControlPhase) => AgentHubControlPhase)) => {
        phase = typeof u === 'function' ? u(phase) : u;
      });
      let postCount = 0;
      let resolveDetail!: (res: Response) => void;
      vi.stubGlobal('fetch', vi.fn((_url: string, init?: RequestInit) => (
        init?.method === 'POST'
          ? (postCount += 1, Promise.resolve(Response.json({ receipt: { status: 'accepted' } })))
          : new Promise<Response>((resolve) => { resolveDetail = resolve; })
      )));
      let retryOptimisticPrompt!: ReturnType<typeof useAgentHubActions>['retryOptimisticPrompt'];
      renderToStaticMarkup(createElement(function Harness() {
        retryOptimisticPrompt = useAgentHubActions({
          runners: [], sessionsRef: { current: sessions }, navigationEpochRef, connectionEpochRef: { current: 1 },
          activeTargetRef, activeSession: sessions[0]!, activeRunner: null, canonicalItems: [], optimisticPrompts: prompts,
          setOptimisticPrompts: (u) => { prompts = typeof u === 'function' ? u(prompts) : u; },
          setSessions: (u) => { sessions = typeof u === 'function' ? u(sessions) : u; },
          setActiveTarget: vi.fn(), setControlPhase: setControlPhaseSpy, setGlobalApprovals: vi.fn(), setGlobalQuestions: vi.fn(),
          refreshSnapshot: vi.fn(async () => {}), refreshActiveHistory,
          idempotencyRef: { current: createIdempotencyGuard() }, timersRef: { current: createTimerBag() }, onToastRef: { current: vi.fn() },
        }).retryOptimisticPrompt;
        return null;
      }));
      const promise = retryOptimisticPrompt('opt_done');
      await vi.waitFor(() => expect(resolveDetail).toBeTypeOf('function'));
      if (switchMidFlight) {
        navigationEpochRef.current += 1;
        activeTargetRef.current = { runnerId: 'pc', hubSessionId: 'hub_b' };
      }
      resolveDetail(Response.json({
        binding, cursor: 20,
        commands: [{
          command: { client_cmd_id: 'cmd_done_rec', hub_session_id: 'hub_a', host_generation: 'g1', command: retryCommand.command },
          receipt: { status: receiptStatus, result: { turn: { id: 'turn_old_1' } } },
        }],
      }));
      expect(await promise).toBe(true);
      expect(postCount).toBe(0);
      expect(prompts[0]).toMatchObject({ status: 'sent', turnId: 'turn_old_1' });
      return { sessionA: sessions[0]!, phase, setControlPhaseSpy, refreshActiveHistory };
    };

    const idleBinding = { hub_session_id: 'hub_a', execution_state: 'idle', control_connected: false, current_turn_id: null };
    const active = await runCase(idleBinding, 'succeeded');
    expect(active.sessionA).toMatchObject({ executionState: 'idle', currentTurnId: null, controlConnected: false });
    expect(active.phase).toBe('readonly');
    expect(active.refreshActiveHistory).toHaveBeenCalledWith(true);

    const switched = await runCase(idleBinding, 'succeeded', true);
    expect(switched.sessionA).toMatchObject({ executionState: 'idle', currentTurnId: null, controlConnected: false });
    expect(switched.setControlPhaseSpy).not.toHaveBeenCalled();
    expect(switched.refreshActiveHistory).not.toHaveBeenCalled();

    const succeededNoBinding = await runCase(null, 'succeeded');
    expect(succeededNoBinding.sessionA).toMatchObject({ executionState: 'idle', currentTurnId: null });
    const inFlightNoBinding = await runCase(null, 'accepted');
    expect(inFlightNoBinding.sessionA).toMatchObject({ executionState: 'running', currentTurnId: 'turn_old_1', controlConnected: true });
  });
});

