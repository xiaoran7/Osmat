import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { LiveTurnProgress } from '../src/components/LiveTurnProgress';
import { I18nProvider } from '../src/i18n/messages';
import {
  MAX_KEEPALIVE_BYTES,
  requestRemoteV3Json,
  shouldUseKeepalive,
} from '../src/lib/agenthubRemoteClient';
import { foldRemoteEvents } from '../src/lib/agenthubRemoteFold';
import { firstPromptTitle } from '../src/lib/codexTranscript';
import { collectTurnRetries, reconnectLabel } from '../src/lib/remoteTurnRetry';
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

    // 1. enqueue hits queue_conflict -> immediate list refresh updates scope.revision & items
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

    // 2. Next retry immediately succeeds using refreshed revision rev-2 and same client id
    const second = await enqueueRemoteQueueDraft({ prompt: 'follow up' }, key, retryMap, submit, () => 'cmd-unused');
    expect(second.ok).toBe(true);
    expect(second.id).toBe('cmd-1');
    expect(scope.revision).toBe('rev-3');
    expect(retryMap.size).toBe(0);
    expect(items.map(i => i.id)).toEqual(['other-1', 'cmd-1']);

    // 3. remove and steer conflicts refresh list & revision but NEVER auto-resubmit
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

    // Case 1: Server committed enqueue before connection dropped -> reconciled via list, 0 extra writes, no error toast
    const committed = await enqueueRemoteQueueDraft({ prompt: 'persisted' }, key, retryMap, submit, () => 'cmd-committed');
    expect(committed).toEqual({ ok: true, id: 'cmd-committed' });
    expect(retryMap.size).toBe(0);
    expect(scope.revision).toBe('rev-2');
    expect(items.map(i => i.id)).toEqual(['cmd-committed']);
    expect(toasts).toEqual([]);
    expect(writeActions).toEqual(['enqueue']);

    // Case 2: Server did NOT commit enqueue -> preserves retry id and shows retryable toast
    serverItems = [];
    const notCommitted = await enqueueRemoteQueueDraft({ prompt: 'dropped' }, key, retryMap, submit, () => 'cmd-missing');
    expect(notCommitted).toEqual({ ok: false, id: 'cmd-missing' });
    expect(retryMap.get(key)?.id).toBe('cmd-missing');
    expect(toasts).toEqual(['未能确认队列变更，请检查连接后重试']);
  });

  it('(c) attaches keepalive: true on /queue POST <= 60 KiB UTF-8, omits it > 60 KiB, and preserves AbortSignal', async () => {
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

    // Small payload <= 60 KiB -> keepalive: true and signal preserved
    await requestRemoteV3Json(path, { action: 'enqueue', id: 'k1', command: { text: 'hello' } }, 5000, undefined, controller.signal);
    // List action -> keepalive omitted
    await requestRemoteV3Json(path, { action: 'list' }, undefined, undefined, controller.signal);
    // Multi-byte CJK payload whose UTF-8 size > 60 KiB even though UTF-16 length < 60 KiB -> keepalive omitted
    const cjkOver60KiB = '中'.repeat(21_000); // 21,000 chars, 63,000 UTF-8 bytes > 61,440
    expect(cjkOver60KiB.length).toBeLessThan(MAX_KEEPALIVE_BYTES);
    expect(shouldUseKeepalive(JSON.stringify({ text: cjkOver60KiB }))).toBe(false);
    await requestRemoteV3Json(path, { action: 'enqueue', id: 'k2', command: { text: cjkOver60KiB } }, 5000, undefined, controller.signal, { keepalive: true });
    // Exact 60 KiB boundary check
    expect(shouldUseKeepalive('a'.repeat(MAX_KEEPALIVE_BYTES))).toBe(true);
    expect(shouldUseKeepalive('a'.repeat(MAX_KEEPALIVE_BYTES + 1))).toBe(false);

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

    // Capacity bound: queue_full returns false with toast and does NOT trigger extra list refresh
    actions.length = 0;
    const full = await enqueueRemoteQueueDraft({ prompt: 'third' }, key, retryMap, submit, () => 'fifo-3');
    expect(full.ok).toBe(false);
    expect(actions).toEqual(['enqueue']);
    expect(toasts).toEqual(['队列已满，请先处理排队消息']);

    // Shared draft reconciliation remains completely independent of queue items/revisions
    expect(draftAction('unsent draft', { revision: 1, text: 'remote draft' }, { revision: 1, dirty: true })).toBe('push');
    expect(draftAction('unsent draft', { revision: 2, text: 'remote draft' }, { revision: 1, dirty: true })).toBe('conflict');
    expect(items.map(i => i.id)).toEqual(['fifo-1', 'fifo-2']);
  });
});
