import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { LiveTurnProgress } from '../src/components/LiveTurnProgress';
import { I18nProvider } from '../src/i18n/messages';
import { foldRemoteEvents } from '../src/lib/agenthubRemoteFold';
import { firstPromptTitle } from '../src/lib/codexTranscript';
import { executeUnknownOutcomeRetry, isUnknownOutcomeError, resolveRemoteCommandRetryStatus } from '../src/lib/remoteCommandRetry';
import { collectTurnRetries, reconnectLabel } from '../src/lib/remoteTurnRetry';
import { applyPromptReceipt, type OptimisticRemotePrompt } from '../src/state/agentHubFsm';
import { clearCachedRemoteSessionEvents, peekRemoteSession, setCachedRemoteSessionEvents } from '../src/state/agentHubPreload';
import { promptTitleFromEvents } from '../src/state/remoteSessionTitles';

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

    // Terminal failure clears retryCommand
    const rejected = applyPromptReceipt([sending], 'pc', {
      client_cmd_id: 'cmd_ind_1', status: 'rejected', code: 'turn_changed',
    });
    expect(rejected[0]?.retryCommand).toBeUndefined();

    // Stale failed/indeterminate receipt must never overwrite a prompt already bound to a turn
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

    // Pure helper covers accepted, running, in-flight (null receipt), terminal failed, and absent
    expect(resolveRemoteCommandRetryStatus({
      commands: [{ command: { client_cmd_id: 'c1', hub_session_id: 'hub', host_generation: 'g1', command: { action: 'interrupt' } }, receipt: null }],
    }, 'c1', 'hub')).toMatchObject({ action: 'reconcile', reason: 'in_flight' });
    expect(resolveRemoteCommandRetryStatus({
      commands: [{ command: { client_cmd_id: 'c2', hub_session_id: 'hub', host_generation: 'g1', command: { action: 'interrupt' } }, receipt: { status: 'failed', code: 'runner_offline' } }],
    }, 'c2', 'hub')).toMatchObject({ action: 'resend', reason: 'terminal_failure' });
  });

  it('replays with exact original clientCmdId and retryCommand when absent on server (including launch)', async () => {
    const launchCmd = { action: 'connect', mode: 'create', workspace_path: 'ws-1', initial_prompt: { text: '启动任务' } };
    const failedLaunch: OptimisticRemotePrompt = {
      id: 'opt_launch', runnerId: 'pc', hubSessionId: 'hub_new', text: '启动任务',
      clientCmdId: 'cmd_launch_1', createdAt: 1, status: 'failed', errorCode: 'command_outcome_unknown',
      retryCommand: { hostGeneration: 'g1', command: launchCmd },
      launch: { workspacePath: 'ws-1', label: 'Repo' },
    };
    let prompts = [failedLaunch];
    const postBodies: Array<Record<string, unknown>> = [];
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
    });
    expect(outcome).toBe('resent_ok');
    expect(postBodies).toHaveLength(1);
    expect(postBodies[0]).toMatchObject({
      client_cmd_id: 'cmd_launch_1',
      hub_session_id: 'hub_new',
      host_generation: 'g1',
      command: launchCmd,
    });
    expect(prompts[0]).toMatchObject({ status: 'sent', turnId: 'turn_new', retryCommand: undefined });
  });
});
