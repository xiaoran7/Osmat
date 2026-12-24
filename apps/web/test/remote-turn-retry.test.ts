import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { LiveTurnProgress } from '../src/components/LiveTurnProgress';
import { I18nProvider } from '../src/i18n/messages';
import { requestRemoteV3Json, type RemoteSessionInfo } from '../src/lib/agenthubRemoteClient';
import { foldRemoteEvents } from '../src/lib/agenthubRemoteFold';
import { firstPromptTitle } from '../src/lib/codexTranscript';
import { executeUnknownOutcomeRetry, isUnknownOutcomeError, resolveRemoteCommandRetryStatus } from '../src/lib/remoteCommandRetry';
import { collectTurnRetries, reconnectLabel } from '../src/lib/remoteTurnRetry';
import { applyPromptReceipt, type OptimisticRemotePrompt } from '../src/state/agentHubFsm';
import { clearCachedRemoteSessionEvents, peekRemoteSession, setCachedRemoteSessionEvents } from '../src/state/agentHubPreload';
import { createTimerBag } from '../src/state/ephemeralStores';
import { promptTitleFromEvents } from '../src/state/remoteSessionTitles';
import { useAgentHubActions, type ActiveRemoteTarget, type UseAgentHubActionsParams } from '../src/state/useAgentHubActions';
import { createIdempotencyGuard } from '../src/utils/experienceContinuity';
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

  it('skips refreshActiveHistory(true) on session B when user switches sessions mid-retry via retryOptimisticPrompt', async () => {
    const makeSession = (hubSessionId: string): RemoteSessionInfo => ({
      runnerId: 'pc',
      hubSessionId,
      runnerName: 'PC',
      online: true,
      hostGeneration: 'g1',
      workspacePath: 'ws-1',
      agent: 'codex',
      controlConnected: true,
      executionState: 'idle',
      providerSessionId: `prov_${hubSessionId}`,
    });
    const sessionA = makeSession('hub_a');
    const sessionB = makeSession('hub_b');
    const retryCommand = { hostGeneration: 'g1', command: { action: 'send_prompt', text: '跨会话重试' } };
    const failedPrompt: OptimisticRemotePrompt = {
      id: 'opt_switch',
      runnerId: 'pc',
      hubSessionId: 'hub_a',
      text: '跨会话重试',
      clientCmdId: 'cmd_switch_1',
      createdAt: 1,
      status: 'failed',
      errorCode: 'indeterminate',
      acquireControl: true,
      retryCommand,
    };

    for (const mode of ['reconcile', 'resend'] as const) {
      let prompts = [failedPrompt];
      const navigationEpochRef = { current: 1 };
      const connectionEpochRef = { current: 1 };
      const activeTargetRef: { current: ActiveRemoteTarget | null } = {
        current: { runnerId: 'pc', hubSessionId: 'hub_a' },
      };
      const refreshedTargets: Array<ActiveRemoteTarget | null> = [];
      const setControlPhase = vi.fn();
      const setSessions = vi.fn();
      let resolveDetail!: (res: Response) => void;
      vi.stubGlobal('fetch', vi.fn((_url: string, init?: RequestInit) => {
        if (init?.method === 'POST') {
          return Promise.resolve(Response.json({
            receipt: { client_cmd_id: 'cmd_switch_1', status: 'accepted', result: { turn: { id: 'turn_b_bg' } } },
          }));
        }
        return new Promise<Response>((resolve) => { resolveDetail = resolve; });
      }));

      const params: UseAgentHubActionsParams = {
        runners: [],
        sessionsRef: { current: [sessionA, sessionB] },
        navigationEpochRef,
        connectionEpochRef,
        activeTargetRef,
        activeSession: sessionA,
        activeRunner: null,
        canonicalItems: [],
        optimisticPrompts: prompts,
        setOptimisticPrompts: (updater) => {
          prompts = typeof updater === 'function' ? updater(prompts) : updater;
        },
        setSessions,
        setActiveTarget: vi.fn(),
        setControlPhase,
        setGlobalApprovals: vi.fn(),
        setGlobalQuestions: vi.fn(),
        refreshSnapshot: vi.fn(async () => {}),
        refreshActiveHistory: vi.fn(async () => { refreshedTargets.push(activeTargetRef.current); }),
        idempotencyRef: { current: createIdempotencyGuard() },
        timersRef: { current: createTimerBag() },
        onToastRef: { current: vi.fn() },
      };

      let retryOptimisticPrompt!: ReturnType<typeof useAgentHubActions>['retryOptimisticPrompt'];
      function Harness() {
        retryOptimisticPrompt = useAgentHubActions(params).retryOptimisticPrompt;
        return null;
      }
      renderToStaticMarkup(createElement(Harness));

      const retryPromise = retryOptimisticPrompt('opt_switch');
      await vi.waitFor(() => expect(resolveDetail).toBeTypeOf('function'));

      // User switches to session B while retry detail lookup is in flight
      navigationEpochRef.current += 1;
      activeTargetRef.current = { runnerId: 'pc', hubSessionId: 'hub_b' };

      resolveDetail(Response.json({
        binding: null,
        cursor: 10,
        commands: mode === 'reconcile'
          ? [{
              command: { client_cmd_id: 'cmd_switch_1', hub_session_id: 'hub_a', host_generation: 'g1', command: retryCommand.command },
              receipt: { status: 'accepted', result: { turn: { id: 'turn_rec' } } },
            }]
          : [],
      }));

      expect(await retryPromise).toBe(true);
      expect(prompts[0]?.status).toBe('sent');
      expect(setSessions).toHaveBeenCalledTimes(1); // onReconciled / onResentAccepted updated session A turn state
      expect(refreshedTargets).toEqual([]);
      expect(setControlPhase).not.toHaveBeenCalled();
    }
  });

  it('drops stale optimistic updates, haptics, toasts, onReconciled, and onResentAccepted when connection epoch advances or offline', async () => {
    const retryCommand = { hostGeneration: 'g1', command: { action: 'send_prompt', text: '切号重连' } };
    const failedPrompt: OptimisticRemotePrompt = {
      id: 'opt_epoch',
      runnerId: 'pc',
      hubSessionId: 'hub_a',
      text: '切号重连',
      clientCmdId: 'cmd_epoch_1',
      createdAt: 1,
      status: 'failed',
      errorCode: 'command_outcome_unknown',
      acquireControl: true,
      retryCommand,
    };

    // 0) Offline interception fires when connection is current, and stays silent when connection is already stale
    vi.stubGlobal('navigator', { onLine: false });
    const offToast = vi.fn();
    const offHaptic = vi.fn();
    expect(await executeUnknownOutcomeRetry({
      prompt: failedPrompt, inFlightIds: new Set(), setOptimisticPrompts: vi.fn(),
      refreshActiveHistory: vi.fn(async () => {}), isConnectionCurrent: () => false, onHaptic: offHaptic, onToast: offToast,
    })).toBe('resent_failed');
    expect(offHaptic).not.toHaveBeenCalled();
    expect(offToast).not.toHaveBeenCalled();
    expect(await executeUnknownOutcomeRetry({
      prompt: failedPrompt, inFlightIds: new Set(), setOptimisticPrompts: vi.fn(),
      refreshActiveHistory: vi.fn(async () => {}), isConnectionCurrent: () => true, onHaptic: offHaptic, onToast: offToast,
    })).toBe('resent_failed');
    expect(offHaptic).toHaveBeenCalledWith('reject');
    expect(offToast).toHaveBeenCalledTimes(1);
    vi.stubGlobal('navigator', { onLine: true });

    // 1) Accepted with late receipt (reconcile path): calls onReconciled when current, suppresses when connection epoch advances
    const onReconciledCurrent = vi.fn();
    expect(await executeUnknownOutcomeRetry({
      prompt: failedPrompt, inFlightIds: new Set(), setOptimisticPrompts: vi.fn(),
      refreshActiveHistory: vi.fn(async () => {}), isConnectionCurrent: () => true, canRefreshActiveHistory: () => true,
      onReconciled: onReconciledCurrent,
      fetchDetail: async () => ({
        ok: true, status: 200,
        data: {
          binding: { hub_session_id: 'hub_a', execution_state: 'running', control_connected: true },
          cursor: 2,
          commands: [{
            command: { client_cmd_id: 'cmd_epoch_1', hub_session_id: 'hub_a', host_generation: 'g1', command: retryCommand.command },
            receipt: { status: 'accepted', result: { turn: { id: 't_late_ok' } } },
          }],
        },
      }),
    })).toBe('reconciled');
    expect(onReconciledCurrent).toHaveBeenCalledWith('t_late_ok', expect.objectContaining({ hub_session_id: 'hub_a' }));

    let connEpoch = 1;
    const setPromptsReconcile = vi.fn();
    const hapticReconcile = vi.fn();
    const toastReconcile = vi.fn();
    const refreshReconcile = vi.fn(async () => {});
    const onAcceptedReconcile = vi.fn();
    const onReconciledStale = vi.fn();
    let resolveDetail!: (value: { ok: boolean; status: number; data: { binding: null; cursor: number; commands: unknown[] } }) => void;

    const p1 = executeUnknownOutcomeRetry({
      prompt: failedPrompt, inFlightIds: new Set(), setOptimisticPrompts: setPromptsReconcile,
      refreshActiveHistory: refreshReconcile, isConnectionCurrent: () => connEpoch === 1, canRefreshActiveHistory: () => true,
      onHaptic: hapticReconcile, onToast: toastReconcile, onResentAccepted: onAcceptedReconcile, onReconciled: onReconciledStale,
      fetchDetail: async () => new Promise((resolve) => { resolveDetail = resolve as typeof resolveDetail; }),
    });
    expect(setPromptsReconcile).toHaveBeenCalledTimes(1); // initial failed -> sending
    connEpoch = 2;
    resolveDetail({
      ok: true, status: 200,
      data: {
        binding: null, cursor: 1,
        commands: [{
          command: { client_cmd_id: 'cmd_epoch_1', hub_session_id: 'hub_a', host_generation: 'g1', command: retryCommand.command },
          receipt: { status: 'succeeded', result: { turn: { id: 't_stale' } } },
        }],
      },
    });
    expect(await p1).toBe('resent_failed');
    expect(setPromptsReconcile).toHaveBeenCalledTimes(1);
    expect(hapticReconcile).not.toHaveBeenCalled();
    expect(toastReconcile).not.toHaveBeenCalled();
    expect(onReconciledStale).not.toHaveBeenCalled();
    expect(onAcceptedReconcile).not.toHaveBeenCalled();
    expect(refreshReconcile).not.toHaveBeenCalled();

    // 2) Connection epoch advances during dispatchCommand (resend + catch paths)
    for (const shouldThrow of [false, true]) {
      let epoch = 1;
      const setPrompts = vi.fn();
      const onHaptic = vi.fn();
      const onToast = vi.fn();
      const onResentAccepted = vi.fn();
      const refresh = vi.fn(async () => {});
      let settleDispatch!: () => void;

      const attempt = executeUnknownOutcomeRetry({
        prompt: failedPrompt, inFlightIds: new Set(), setOptimisticPrompts: setPrompts, refreshActiveHistory: refresh,
        isConnectionCurrent: () => epoch === 1, canRefreshActiveHistory: () => true,
        onHaptic, onToast, onResentAccepted,
        fetchDetail: async () => ({ ok: true, status: 200, data: { binding: null, cursor: 0, commands: [] } }),
        dispatchCommand: () => new Promise((resolve, reject) => {
          settleDispatch = () => {
            if (shouldThrow) reject(new Error('network reset'));
            else resolve({ ok: true, status: 200, data: { receipt: { status: 'accepted', result: { turn: { id: 't_stale_2' } } } } });
          };
        }),
      });
      await vi.waitFor(() => expect(settleDispatch).toBeTypeOf('function'));
      expect(setPrompts).toHaveBeenCalledTimes(1);
      epoch = 2;
      settleDispatch();
      expect(await attempt).toBe('resent_failed');
      expect(setPrompts).toHaveBeenCalledTimes(1);
      expect(onHaptic).not.toHaveBeenCalled();
      expect(onToast).not.toHaveBeenCalled();
      expect(onResentAccepted).not.toHaveBeenCalled();
      expect(refresh).not.toHaveBeenCalled();
    }

    // 3) retryOptimisticPrompt suppresses stale onReconciled/onResentAccepted/refresh when connectionEpochRef advances mid-retry
    const sessionA: RemoteSessionInfo = {
      runnerId: 'pc', hubSessionId: 'hub_a', runnerName: 'PC', online: true, hostGeneration: 'g1',
      workspacePath: 'ws-1', agent: 'codex', controlConnected: true, executionState: 'idle', providerSessionId: 'prov_a',
    };
    const connectionEpochRef = { current: 1 };
    const navigationEpochRef = { current: 1 };
    const activeTargetRef: { current: ActiveRemoteTarget | null } = { current: { runnerId: 'pc', hubSessionId: 'hub_a' } };
    const setSessions = vi.fn();
    const setControlPhase = vi.fn();
    const refreshActiveHistory = vi.fn(async () => {});
    const onToast = vi.fn();
    let resolveHookDetail!: (res: Response) => void;
    vi.stubGlobal('fetch', vi.fn(() => new Promise<Response>((resolve) => { resolveHookDetail = resolve; })));

    let retryOptimisticPrompt!: ReturnType<typeof useAgentHubActions>['retryOptimisticPrompt'];
    renderToStaticMarkup(createElement(function Harness() {
      retryOptimisticPrompt = useAgentHubActions({
        runners: [], sessionsRef: { current: [sessionA] }, navigationEpochRef, connectionEpochRef, activeTargetRef,
        activeSession: sessionA, activeRunner: null, canonicalItems: [], optimisticPrompts: [failedPrompt],
        setOptimisticPrompts: vi.fn(), setSessions, setActiveTarget: vi.fn(), setControlPhase,
        setGlobalApprovals: vi.fn(), setGlobalQuestions: vi.fn(), refreshSnapshot: vi.fn(async () => {}),
        refreshActiveHistory, idempotencyRef: { current: createIdempotencyGuard() },
        timersRef: { current: createTimerBag() }, onToastRef: { current: onToast },
      }).retryOptimisticPrompt;
      return null;
    }));
    const hookRetry = retryOptimisticPrompt('opt_epoch');
    await vi.waitFor(() => expect(resolveHookDetail).toBeTypeOf('function'));
    connectionEpochRef.current += 1;
    resolveHookDetail(Response.json({
      binding: null, cursor: 5,
      commands: [{ command: { client_cmd_id: 'cmd_epoch_1', hub_session_id: 'hub_a', host_generation: 'g1', command: retryCommand.command }, receipt: { status: 'accepted', result: { turn: { id: 't_hook_stale' } } } }],
    }));
    expect(await hookRetry).toBe(false);
    expect(setSessions).not.toHaveBeenCalled();
    expect(setControlPhase).not.toHaveBeenCalled();
    expect(refreshActiveHistory).not.toHaveBeenCalled();
    expect(onToast).not.toHaveBeenCalled();
  });
});
