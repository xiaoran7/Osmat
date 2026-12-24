import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { LiveTurnProgress } from '../src/components/LiveTurnProgress';
import { I18nProvider } from '../src/i18n/messages';
import { requestRemoteV3Json, type RemoteRunnerInfo, type RemoteSessionInfo } from '../src/lib/agenthubRemoteClient';
import { foldRemoteEvents } from '../src/lib/agenthubRemoteFold';
import { firstPromptTitle } from '../src/lib/codexTranscript';
import {
  clearMatchingSessionDraft,
  executeUnknownOutcomeRetry,
  isUnknownOutcomeError,
  resolveLiveRetryHostGeneration,
  resolveRemoteCommandRetryStatus,
} from '../src/lib/remoteCommandRetry';
import { collectTurnRetries, reconnectLabel } from '../src/lib/remoteTurnRetry';
import { applyPromptReceipt, type AgentHubControlPhase, type OptimisticRemotePrompt } from '../src/state/agentHubFsm';
import { clearCachedRemoteSessionEvents, peekRemoteSession, setCachedRemoteSessionEvents } from '../src/state/agentHubPreload';
import { promptTitleFromEvents } from '../src/state/remoteSessionTitles';
import { useAgentHubActions, type UseAgentHubActionsParams } from '../src/state/useAgentHubActions';
import {
  enqueueRemoteQueueDraft,
  executeRemoteQueueRequest,
  remoteQueuePath,
  type RemoteQueueEntry,
  type RemoteQueueScope,
} from '../src/state/useRemotePromptQueue';
import { buildSessionDraftScopeKey, draftAction } from '../src/state/useSharedDraft';
import { createIdempotencyGuard, readSessionDraft, writeSessionDraft } from '../src/utils/experienceContinuity';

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

  it('dispatches live currentHostGeneration instead of stale retryCommand.hostGeneration while keeping clientCmdId', async () => {
    const command = { action: 'send_prompt', text: '重启后重试', acquire_control: true };
    const failedPrompt: OptimisticRemotePrompt = {
      id: 'opt_gen',
      runnerId: 'pc',
      hubSessionId: 'hub_gen',
      text: '重启后重试',
      clientCmdId: 'cmd_gen_1',
      createdAt: 1,
      status: 'failed',
      errorCode: 'command_outcome_unknown',
      retryCommand: { hostGeneration: 'gen_old', command },
    };
    let prompts = [failedPrompt];
    const dispatched: Array<{ hostGen: string; clientCmdId?: string; command: Record<string, unknown> }> = [];
    const onResentAccepted = vi.fn();

    const outcome = await executeUnknownOutcomeRetry({
      prompt: failedPrompt,
      currentHostGeneration: 'gen_live',
      inFlightIds: new Set(),
      setOptimisticPrompts: (updater) => { prompts = updater(prompts); },
      refreshActiveHistory: async () => {},
      onResentAccepted,
      fetchDetail: async () => ({ ok: true, status: 200, data: { binding: null, cursor: 0, commands: [] } }),
      dispatchCommand: async (_runnerId, _hubSessionId, hostGen, cmd, clientCmdId) => {
        dispatched.push({ hostGen, clientCmdId, command: cmd });
        return { ok: true, status: 200, data: { receipt: { status: 'accepted', result: { turn: { id: 'turn_live' } } } } };
      },
    });

    expect(outcome).toBe('resent_ok');
    expect(dispatched).toEqual([{ hostGen: 'gen_live', clientCmdId: 'cmd_gen_1', command }]);
    expect(onResentAccepted).toHaveBeenCalledWith('turn_live');
    expect(prompts[0]).toMatchObject({ status: 'sent', turnId: 'turn_live', retryCommand: undefined });
  });

  it('updates stored retryCommand.hostGeneration when resend returns unknown outcome, 202, or throws', async () => {
    const command = { action: 'send_prompt', text: '再次不确定' };
    const makePrompt = (id: string): OptimisticRemotePrompt => ({
      id,
      runnerId: 'pc',
      hubSessionId: 'hub_gen',
      text: '再次不确定',
      clientCmdId: `cmd_${id}`,
      createdAt: 1,
      status: 'failed',
      errorCode: 'command_outcome_unknown',
      retryCommand: { hostGeneration: 'gen_old', command },
    });

    for (const errorCode of ['command_outcome_unknown', 'indeterminate'] as const) {
      let prompts = [makePrompt(errorCode)];
      const outcome = await executeUnknownOutcomeRetry({
        prompt: prompts[0]!,
        currentHostGeneration: 'gen_new',
        inFlightIds: new Set(),
        setOptimisticPrompts: (updater) => { prompts = updater(prompts); },
        refreshActiveHistory: async () => {},
        fetchDetail: async () => ({ ok: true, status: 200, data: { binding: null, cursor: 0, commands: [] } }),
        dispatchCommand: async () => ({ ok: false, status: 504, data: null, errorCode, errorMessage: '超时' }),
      });
      expect(outcome).toBe('resent_failed');
      expect(prompts[0]?.retryCommand).toEqual({ hostGeneration: 'gen_new', command });
    }

    let accepted202 = [makePrompt('202')];
    const outcome202 = await executeUnknownOutcomeRetry({
      prompt: accepted202[0]!,
      currentHostGeneration: 'gen_new',
      inFlightIds: new Set(),
      setOptimisticPrompts: (updater) => { accepted202 = updater(accepted202); },
      refreshActiveHistory: async () => {},
      fetchDetail: async () => ({ ok: true, status: 200, data: { binding: null, cursor: 0, commands: [] } }),
      dispatchCommand: async () => ({ ok: true, status: 202, data: { receipt: { status: 'running' } } }),
    });
    expect(outcome202).toBe('resent_ok');
    expect(accepted202[0]?.retryCommand).toEqual({ hostGeneration: 'gen_new', command });

    let thrown = [makePrompt('throw')];
    const outcomeThrow = await executeUnknownOutcomeRetry({
      prompt: thrown[0]!,
      currentHostGeneration: 'gen_new',
      inFlightIds: new Set(),
      setOptimisticPrompts: (updater) => { thrown = updater(thrown); },
      refreshActiveHistory: async () => {},
      fetchDetail: async () => ({ ok: true, status: 200, data: { binding: null, cursor: 0, commands: [] } }),
      dispatchCommand: async () => { throw new Error('network down'); },
    });
    expect(outcomeThrow).toBe('resent_failed');
    expect(thrown[0]?.retryCommand).toEqual({ hostGeneration: 'gen_new', command });
  });

  it('falls back to prompt.retryCommand.hostGeneration when currentHostGeneration is omitted or empty', async () => {
    const command = { action: 'send_prompt', text: '回退旧代次' };
    for (const currentHostGeneration of [undefined, '']) {
      const prompt: OptimisticRemotePrompt = {
        id: `opt_fb_${currentHostGeneration === undefined ? 'undef' : 'empty'}`,
        runnerId: 'pc',
        hubSessionId: 'hub_fb',
        text: '回退旧代次',
        clientCmdId: 'cmd_fb_1',
        createdAt: 1,
        status: 'failed',
        errorCode: 'indeterminate',
        retryCommand: { hostGeneration: 'gen_saved', command },
      };
      let prompts = [prompt];
      let usedHostGen = '';
      const outcome = await executeUnknownOutcomeRetry({
        prompt,
        ...(currentHostGeneration !== undefined ? { currentHostGeneration } : {}),
        inFlightIds: new Set(),
        setOptimisticPrompts: (updater) => { prompts = updater(prompts); },
        refreshActiveHistory: async () => {},
        fetchDetail: async () => ({ ok: true, status: 200, data: { binding: null, cursor: 0, commands: [] } }),
        dispatchCommand: async (_runnerId, _hubSessionId, hostGen) => {
          usedHostGen = hostGen;
          return { ok: true, status: 200, data: { receipt: { status: 'accepted', result: { turn: { id: 'turn_fb' } } } } };
        },
      });
      expect(outcome).toBe('resent_ok');
      expect(usedHostGen).toBe('gen_saved');
    }
  });

  it('resolves live hostGeneration strictly from the same online runner snapshot and clears matching draft on confirmed retry/reconcile', async () => {
    const mkRunner = (id: string, online: boolean, hostGeneration: string): RemoteRunnerInfo => ({
      id, online, hostGeneration, workspaces: [], workspaceLabels: {}, remoteFsSupported: false, candidates: [],
    });
    expect(resolveLiveRetryHostGeneration(
      'pc',
      [mkRunner('other', true, 'gen_other'), mkRunner('pc', false, 'gen_offline')],
      mkRunner('other', true, 'gen_other'),
      'gen_session',
      'gen_saved',
    )).toBe('gen_session');
    expect(resolveLiveRetryHostGeneration(
      'pc',
      [mkRunner('other', true, 'gen_other'), mkRunner('pc', true, 'gen_live')],
      mkRunner('pc', false, 'gen_offline'),
      'gen_old',
      'gen_saved',
    )).toBe('gen_live');

    const storage = new Map<string, string>();
    const localStorageStub = {
      getItem: (k: string) => storage.get(k) ?? null,
      setItem: (k: string, v: string) => { storage.set(k, v); },
      removeItem: (k: string) => { storage.delete(k); },
    };
    vi.stubGlobal('window', {
      localStorage: localStorageStub,
      sessionStorage: localStorageStub,
      location: { origin: 'http://localhost:3430', href: 'http://localhost:3430/', protocol: 'http:', hostname: 'localhost', pathname: '/', search: '' },
      matchMedia: () => ({ matches: false }),
      setTimeout,
      clearTimeout,
    });
    vi.stubGlobal('localStorage', localStorageStub);
    vi.stubGlobal('navigator', { onLine: true });

    const runAction = (prompt: OptimisticRemotePrompt, runners: RemoteRunnerInfo[], sessionHostGen: string) => {
      const activeSession = {
        runnerId: 'pc', hubSessionId: 'hub_1', hostGeneration: sessionHostGen,
        controlConnected: false, agent: 'codex', online: true, executionState: 'idle',
      } as RemoteSessionInfo;
      let sessions: RemoteSessionInfo[] = [activeSession];
      let prompts: OptimisticRemotePrompt[] = [prompt];
      let phase: AgentHubControlPhase = 'readonly';
      const schedule = vi.fn();
      const draftScope = { endpoint: 'https://hub.example', account: 'alice' };
      const params: UseAgentHubActionsParams = {
        runners, activeRunner: runners.find((r) => r.id === 'pc') ?? null, activeSession,
        sessionsRef: { current: sessions }, navigationEpochRef: { current: 1 },
        canonicalItems: [], optimisticPrompts: prompts, draftScope,
        setOptimisticPrompts: (u) => { prompts = typeof u === 'function' ? u(prompts) : u; },
        setSessions: (u) => { sessions = typeof u === 'function' ? u(sessions) : u; },
        setActiveTarget: vi.fn(), setGlobalApprovals: vi.fn(), setGlobalQuestions: vi.fn(),
        setControlPhase: (u) => { phase = typeof u === 'function' ? u(phase) : u; },
        refreshSnapshot: vi.fn(async () => {}), refreshActiveHistory: vi.fn(async () => {}),
        idempotencyRef: { current: createIdempotencyGuard() },
        timersRef: { current: { schedule, clearAll: vi.fn() } },
        onToastRef: { current: vi.fn() },
      };
      let actions!: ReturnType<typeof useAgentHubActions>;
      function Harness() { actions = useAgentHubActions(params); return null; }
      renderToStaticMarkup(createElement(Harness));
      return { actions, draftKey: buildSessionDraftScopeKey(prompt, draftScope), getState: () => ({ sessions, prompts, phase, schedule }) };
    };

    try {
      // 1) Workstation restart -> first-click retry sends live online runner hostGeneration, keeps clientCmdId, runs onAccepted & clears draft
      const restartPrompt: OptimisticRemotePrompt = {
        id: 'opt_restart', runnerId: 'pc', hubSessionId: 'hub_1', text: '重启后首击重试', rawText: '重启后首击重试',
        clientCmdId: 'cmd_restart_1', createdAt: 1, status: 'failed', errorCode: 'command_outcome_unknown',
        acquireControl: true, retryCommand: { hostGeneration: 'gen_old', command: { action: 'send_prompt', text: '重启后首击重试', acquire_control: true } },
      };
      const restartCtx = runAction(restartPrompt, [mkRunner('other', true, 'gen_other'), mkRunner('pc', true, 'gen_live')], 'gen_live');
      writeSessionDraft(restartCtx.draftKey, '重启后首击重试');
      expect(readSessionDraft(restartCtx.draftKey)).toBe('重启后首击重试');
      const sentBodies: Array<Record<string, unknown>> = [];
      vi.stubGlobal('fetch', vi.fn(async (_url: string, init?: RequestInit) => {
        if (init?.method === 'POST') {
          sentBodies.push(JSON.parse(String(init.body)) as Record<string, unknown>);
          return Response.json({ receipt: { status: 'accepted', client_cmd_id: 'cmd_restart_1', result: { turn: { id: 'turn_live_1' } } } });
        }
        return Response.json({ binding: null, cursor: 0, commands: [] });
      }));
      expect(await restartCtx.actions.retryOptimisticPrompt('opt_restart')).toBe(true);
      expect(sentBodies).toEqual([expect.objectContaining({ host_generation: 'gen_live', client_cmd_id: 'cmd_restart_1' })]);
      expect(restartCtx.getState().phase).toBe('controlled');
      expect(restartCtx.getState().sessions[0]?.currentTurnId).toBe('turn_live_1');
      expect(restartCtx.getState().schedule).toHaveBeenCalledWith('snap', expect.any(Function), 600);
      expect(readSessionDraft(restartCtx.draftKey)).toBe('');

      // 2) Reconciled command -> invokes onReconciled (onAccepted) without POST and clears matching draft, without clobbering edited draft
      const reconPrompt: OptimisticRemotePrompt = {
        ...restartPrompt, id: 'opt_recon', text: '已对账消息', rawText: '已对账消息', clientCmdId: 'cmd_recon_1',
      };
      const reconCtx = runAction(reconPrompt, [mkRunner('pc', true, 'gen_live')], 'gen_live');
      writeSessionDraft(reconCtx.draftKey, '已对账消息');
      const reconFetch = vi.fn(async () => Response.json({
        binding: { hub_session_id: 'hub_1', execution_state: 'running', control_connected: true, current_turn_id: 'turn_recon_1' },
        cursor: 5,
        commands: [{ command: { client_cmd_id: 'cmd_recon_1', hub_session_id: 'hub_1' }, receipt: { status: 'accepted', result: { turn: { id: 'turn_recon_1' } } } }],
      }));
      vi.stubGlobal('fetch', reconFetch);
      expect(await reconCtx.actions.retryOptimisticPrompt('opt_recon')).toBe(true);
      expect(reconFetch).toHaveBeenCalledTimes(1);
      expect(reconCtx.getState().phase).toBe('controlled');
      expect(reconCtx.getState().sessions[0]?.currentTurnId).toBe('turn_recon_1');
      expect(reconCtx.getState().schedule).toHaveBeenCalledWith('snap', expect.any(Function), 600);
      expect(readSessionDraft(reconCtx.draftKey)).toBe('');

      writeSessionDraft(reconCtx.draftKey, '用户后续新草稿');
      expect(clearMatchingSessionDraft(reconCtx.draftKey, '已对账消息')).toBe(false);
      expect(readSessionDraft(reconCtx.draftKey)).toBe('用户后续新草稿');
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
