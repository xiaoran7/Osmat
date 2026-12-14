import { describe, expect, it } from 'vitest';
import { buildAgentHubSidebarModel } from '../src/lib/agenthubSessionTree';
import { dedupeAdjacentReplayUserItems, foldRemoteEvents, type RemoteRunnerInfo, type RemoteSessionInfo } from '../src/lib/agenthubRemoteFold';
import { mergeGlobalPendingApprovals, mergeOptimisticTranscript, pruneReconciledOptimisticPrompts, type OptimisticRemotePrompt } from '../src/state/agentHubFsm';
import { hasTranscriptContent, includePendingLaunches, stabilizeCommands, stabilizeTranscriptItems } from '../src/state/agentHubDiff';
import { createRemoteFsDir, dispatchRemoteCommand, fetchSessionFiles } from '../src/lib/agenthubRemoteClient';
import { codexDisplayItem } from '../src/lib/codexTranscript';
import { readFileAsRemoteAttachment } from '../src/components/AgentHubComposer';
import { buildTurnRenderBlocks } from '../src/lib/agenthubTurnBlocks';
import { remotePermissionSettings } from '../src/lib/composerPermissions';

describe('Remote session recovery', () => {
  it('sends only supported permission values and never defaults to bypass', () => {
    expect(remotePermissionSettings()).toEqual({
      permission_mode: 'acceptEdits', sandbox: 'workspace-write', approval_policy: 'on-request',
    });
    expect(remotePermissionSettings('bypassPermissions')).toEqual({
      permission_mode: 'bypassPermissions', sandbox: 'danger-full-access', approval_policy: 'never',
    });
  });

  it('waits through metadata, empty snapshots and blank deltas', () => {
    const frame = (kind: string, params = {}) => ({
      cursor: 1, runner_id: 'pc', payload: { type: 'event', event: { kind, raw: { params } } },
    });
    expect(hasTranscriptContent([frame('thread/started'), frame('history/snapshot', { items: [] }),
      frame('item/started', { item: { type: 'agentMessage', text: '' } }),
      frame('item/agentMessage/delta', { delta: '  ' })])).toBe(false);
    expect(hasTranscriptContent([frame('item/agentMessage/delta', { delta: '正文' })])).toBe(true);
    expect(hasTranscriptContent([frame('history/snapshot', { items: [{ kind: 'message', role: 'user', text: '检查' }] })])).toBe(true);
  });

  it('excludes Codex interruption context from history, live messages and user turns', () => {
    const marker = '<turn_aborted>\r\nThe user interrupted the previous turn on purpose. Any running unified exec processes may still be running in the background. If any tools/commands were aborted, they may have partially executed.\r\n</turn_aborted>';
    const frame = (cursor: number, kind: string, params: object) => ({
      cursor, runner_id: 'pc', payload: { type: 'event', event: { kind, hub_session_id: 'hub', raw: { params } } },
    });
    const history = frame(1, 'history/snapshot', { items: [
      { kind: 'message', role: 'user', id: 'stop', text: marker },
    ] });
    const live = frame(2, 'item/completed', { turnId: 'turn', item: {
      type: 'userMessage', id: 'stop-live', content: [{ type: 'text', text: marker }],
    } });
    const real = frame(3, 'item/completed', { turnId: 'next', item: {
      type: 'userMessage', id: 'next', text: 'continue',
    } });
    const example = `解释这段标记\n${marker}`;
    const quoted = frame(4, 'item/completed', { turnId: 'quote', item: {
      type: 'userMessage', id: 'quote', text: example,
    } });
    expect(foldRemoteEvents([history, live, real, quoted], 'hub').items.map(item => item.text)).toEqual(['continue', example]);
    expect(hasTranscriptContent([history, live])).toBe(false);
  });

  it('merges a new echo before its receipt even if the earlier history fell out of the window', () => {
    const prompt: OptimisticRemotePrompt = {
      id: 'opt', runnerId: 'pc', hubSessionId: 'hub', text: '检查架构', createdAt: 1,
      clientCmdId: 'cmd', status: 'sent', priorUserKeys: new Set(['user:first', 'user:older']),
    };
    const older = { id: 'old', kind: 'user' as const, turnId: 'older', text: prompt.text };
    const current = { ...older, id: 'user:current', turnId: 'current' };
    expect(mergeOptimisticTranscript([older], [prompt], 'pc', 'hub')).toHaveLength(2);
    expect(mergeOptimisticTranscript([current], [prompt], 'pc', 'hub')).toEqual([current]);
    expect(pruneReconciledOptimisticPrompts([prompt], [current], 'pc', 'hub')).toEqual([]);
  });

  it('keeps one user turn across a snapshot, tool and late echo even with prior identical commands', () => {
    const user = { role: 'user', kind: 'message', id: 'entry', text: '继续', turn_id: 'new' };
    const commands = ['old', 'new'].map(id => ({
      command: { client_cmd_id: id, hub_session_id: 'hub', host_generation: 'gen', command: { action: 'send_prompt' as const, text: user.text } },
      receipt: { status: 'accepted', result: { turn: { id } } },
    }));
    const events = [
      { kind: 'history/snapshot', params: { items: [{ ...user, id: 'prior', turn_id: 'old' }, user,
        { kind: 'tool', role: 'assistant', id: 'step', label: 'read_file', text: 'read' }] } },
      { kind: 'item/completed', params: { turnId: 'new', item: { type: 'userMessage', id: 'user:new', text: user.text } } },
    ].map(({ kind, params }, index) => ({ cursor: index + 1, runner_id: 'pc',
      payload: { type: 'event', event: { kind, hub_session_id: 'hub', raw: { params } } } }));
    const { items } = foldRemoteEvents(events, 'hub', commands, 'new');
    expect(items.map(item => item.kind)).toEqual(['user', 'user', 'tool']);
    expect(items.slice(0, 2).map(item => item.turnId)).toEqual(['old', 'new']);
  });

  it('restores only the current acknowledged prompt on reentry before the transcript arrives', () => {
    const request = {
      command: { client_cmd_id: 'cmd', hub_session_id: 'hub', host_generation: 'gen',
        command: { action: 'connect' as const, mode: 'create' as const, workspace_path: 'project', initial_prompt: { text: '核对布局' } } },
      receipt: { status: 'accepted', result: { turn: { id: 'current' } } },
    };
    const { items } = foldRemoteEvents([], 'hub', [request], 'current');
    expect(items).toMatchObject([{ kind: 'user', id: 'cmd', turnId: 'current', text: '核对布局' }]);
    expect(foldRemoteEvents([], 'hub', [request], 'next').items).toEqual([]);
    expect(foldRemoteEvents([], 'other', [request], 'current').items).toEqual([]);
    expect(foldRemoteEvents([], 'hub', [{ ...request, receipt: null }], 'current').items).toEqual([]);
  });

  it('treats a rejected receipt as a failure even after a successful HTTP response', async () => {
    const original = globalThis.fetch;
    try {
      globalThis.fetch = async () => Response.json({ receipt: { status: 'rejected', code: 'native_writer_busy' } });
      expect(await dispatchRemoteCommand('pc', 'hub', 'gen', { action: 'send_prompt', text: '检查' }, 'cmd'))
        .toMatchObject({ ok: false, errorCode: 'native_writer_busy' });
      globalThis.fetch = async () => Response.json({ receipt: { status: 'accepted', result: { response_sent: false } } });
      expect(await dispatchRemoteCommand('pc', 'hub', 'gen', { action: 'resolve_approval', approval_id: 'id', approved: true }, 'cmd'))
        .toMatchObject({ ok: false });
    } finally {
      globalThis.fetch = original;
    }
  });

  it('tracks submitted approvals until the matching workstation confirms or rejects them', () => {
    const target = { runnerId: 'pc', hubSessionId: 'hub' };
    const approval = { ...target, hostGeneration: 'gen', approvalId: 'id', turnId: 'turn' };
    const actions = (status: string | null, hub = 'hub') => mergeGlobalPendingApprovals(
      { id: approval }, target, [approval], new Map(), [{
        command: { hub_session_id: hub, host_generation: 'gen', client_cmd_id: 'cmd',
          command: { action: 'resolve_approval', approval_id: 'id', approved: false } },
        receipt: status ? { status } : null,
      }],
    );
    expect(actions(null)[0]?.decision).toEqual({ approved: false, status: 'pending' });
    expect(actions('rejected')[0]?.decision?.status).toBe('failed');
    expect(actions('accepted')).toHaveLength(0);
    expect(actions('accepted', 'other')).toHaveLength(1);
  });

  it('keeps a delayed stop warning on its own session until the next command', () => {
    const stop = {
      command: { hub_session_id: 'hub', host_generation: 'gen', client_cmd_id: 'stop', command: { action: 'interrupt' as const } },
      receipt: { status: 'rejected', code: 'codex_command_stop_unconfirmed' },
    };
    expect(foldRemoteEvents([], 'hub', [stop]).items.at(-1)?.text).toContain('尚未确认命令已停止');
    expect(foldRemoteEvents([], 'other', [stop]).items).toHaveLength(0);
    const next = { ...stop, receipt: { status: 'accepted' } };
    expect(foldRemoteEvents([], 'hub', [stop, next]).items).toHaveLength(0);
  });

  it('keeps new turn identifiers from a delayed receipt', () => {
    const withoutTurn = [{ command: { client_cmd_id: 'id' }, receipt: { status: 'accepted' } }];
    const withTurn = [{ ...withoutTurn[0], receipt: { status: 'accepted', result: { turn: { id: 'actual' } } } }];
    expect(stabilizeCommands(withoutTurn as Parameters<typeof stabilizeCommands>[0], withTurn as Parameters<typeof stabilizeCommands>[1])).toBe(withTurn);
  });
  it('replaces a delivered bubble even when the replay window lost earlier turns', () => {
    const prompt: OptimisticRemotePrompt = {
      id: 'opt', runnerId: 'pc', hubSessionId: 'hub', text: '检查架构', createdAt: 1,
      clientCmdId: 'cmd', status: 'sent', priorUserKeys: new Set(['first', 'second', 'third']),
    };
    const commands = [{
      command: { client_cmd_id: 'cmd', command: { action: 'send_prompt', text: prompt.text } },
      receipt: { status: 'accepted', result: { turn: { id: 'turn-3' } } },
    }] as Parameters<typeof foldRemoteEvents>[2];
    const event = { cursor: 10, runner_id: 'pc', payload: { type: 'event', event: {
      hub_session_id: 'hub', kind: 'item/completed', raw: { params: { turnId: 'turn-3',
        item: { type: 'userMessage', id: 'native-item', text: prompt.text } } },
    } } };
    const { items } = foldRemoteEvents([event], 'hub', commands, 'turn-3');
    expect(items).toHaveLength(1);
    expect(mergeOptimisticTranscript(items, [prompt], 'pc', 'hub', commands)).toEqual(items);
    expect(pruneReconciledOptimisticPrompts([prompt], items, 'pc', 'hub', commands)).toEqual([]);
    expect(mergeOptimisticTranscript(items, [{ ...prompt, turnId: 'turn-3' }], 'pc', 'hub')).toEqual(items);
    expect(mergeOptimisticTranscript([{ id: 'cmd', kind: 'user', text: prompt.text }], [prompt], 'pc', 'hub')).toHaveLength(1);
    const unrelated = [{ id: 'other', kind: 'user' as const, text: prompt.text, turnId: 'earlier' }];
    expect(mergeOptimisticTranscript(unrelated, [prompt], 'pc', 'hub', commands)).toHaveLength(2);
  });

  it('keeps a pending send when a different request and answer arrive', () => {
    const prompt: OptimisticRemotePrompt = {
      id: 'opt', runnerId: 'pc', hubSessionId: 'hub', text: '下一步', createdAt: 1,
      clientCmdId: 'cmd', status: 'sent',
    };
    const history = [{ kind: 'user' as const, id: 'other', text: '另一个问题' },
      { kind: 'assistant' as const, id: 'answer', text: '已完成' }];
    expect(pruneReconciledOptimisticPrompts([prompt], history, 'pc', 'hub')).toEqual([prompt]);
  });

  it('hides the AgentHub temporary image path and keeps the actual Codex request', () => {
    const text = '[附件 photo.jpg: image/jpeg (已保存至本地临时路径: C:\\Temp\\photo.jpg)]\r\n\r\n检查图片';
    const item = codexDisplayItem({ id: 'photo', kind: 'user', text });
    expect(item).toMatchObject({ text: '检查图片', missingImageCount: 1 });
    expect(codexDisplayItem({ id: 'manual', kind: 'user', text: '示例\n' + text }).text).toBe('示例\n' + text);
  });

  it('keeps Codex commentary separate from the final answer and its duration', () => {
    const events = [
      { kind: 'item/completed', params: { turnId: 'turn', item: { type: 'agentMessage', id: 'note', phase: 'commentary', text: '检查中' } } },
      { kind: 'item/completed', params: { turnId: 'turn', item: { type: 'agentMessage', id: 'final', phase: 'final_answer', text: '检查完成' } } },
      { kind: 'turn/completed', params: { turn: { id: 'turn', status: 'completed', durationMs: 5000 } } },
    ].map(({ kind, params }, index) => ({ cursor: index + 1, runner_id: 'pc',
      payload: { type: 'event', event: { kind, hub_session_id: 'hub', raw: { params } } } }));
    const blocks = buildTurnRenderBlocks(foldRemoteEvents(events, 'hub').items);
    expect(blocks).toHaveLength(2);
    expect(blocks.at(-1)).toMatchObject({ item: { text: '检查完成' }, optimisticMeta: { durationMs: 5000 } });
  });

  it('shows the file name once without disclosing runner paths or inline file contents', () => {
    const text = '[附件 订单.csv ([local_path_redacted])]:\n```\nprivate row\n\n```\n\n[附件 report.pdf: 已保存至本地临时路径 [local_path_redacted]]\n\n核对';
    const display = codexDisplayItem({ id: 'files', kind: 'user', text });
    expect(display.text).toBe('[附件: 订单.csv] [附件: report.pdf]\n核对');
    expect(codexDisplayItem(display)).toEqual(display);
    const sample = '[附件 example.txt (example)]:\n```\n保留示例\n```\n\n检查语法';
    expect(codexDisplayItem({ id: 'manual', kind: 'user', text: sample }).text).toBe(sample);
    const binary = '[附件 data.csv: text/csv (已保存至本地临时路径: [local_path_redacted])]\n\n核对';
    expect(codexDisplayItem({ id: 'old', kind: 'user', text: binary }).text).toBe('[附件: data.csv]\n核对');
  });

  it('sends a small UTF-8 spreadsheet as readable Codex context', async () => {
    const data = '商品,数量\n茶叶,12\n';
    const file = new File([data], '订单.csv', { type: 'text/csv' });
    expect(await readFileAsRemoteAttachment(file)).toEqual({
      name: '订单.csv', media_type: 'text/csv', encoding: 'utf8', data,
    });
  });

  it('uses the gateway mkdir contract and scopes remote files to the bound session', async () => {
    const original = globalThis.fetch;
    const requests: unknown[] = [];
    try {
      globalThis.fetch = async (url, options) => {
        requests.push([new URL(String(url), 'http://localhost').pathname, JSON.parse(String(options?.body))]);
        return Response.json({ ok: true, entries: [] });
      };
      await createRemoteFsDir('pc', 'D:/project', 'child');
      await fetchSessionFiles('pc', 'hub', 'list', '');
      await fetchSessionFiles('pc', 'hub', 'read', 'child/check.txt');
      expect(requests).toEqual([
        ['/v3/remote/runners/pc/fs/mkdir', { path: 'D:/project', name: 'child' }],
        ['/v3/remote/runners/pc/fs/workspace', { action: 'list', hub_session_id: 'hub', path: '' }],
        ['/v3/remote/runners/pc/fs/workspace', { action: 'read', hub_session_id: 'hub', path: 'child/check.txt' }],
      ]);
      globalThis.fetch = async () => Response.json({ error: 'unsupported_host_rpc_action' }, { status: 502 });
      await expect(fetchSessionFiles('pc', 'hub', 'list', '')).rejects.toThrow('升级');
    } finally {
      globalThis.fetch = original;
    }
  });

  it('keeps first sends reachable until the authoritative binding replaces the temporary row', () => {
    const prompt: OptimisticRemotePrompt = {
      id: 'pending', runnerId: 'pc', hubSessionId: 'hub', text: 'new chat', createdAt: 500, status: 'sending',
      launch: { workspacePath: 'work', label: 'Work', agentType: 'codex' },
    };
    const pending = includePendingLaunches([], [prompt], []);
    expect(pending).toMatchObject([{ hubSessionId: 'hub', title: 'new chat', agent: 'codex' }]);
    const bound = [{ ...pending[0]!, providerSessionId: 'actual', title: 'Server title' }];
    expect(includePendingLaunches(bound, [prompt], [])).toBe(bound);
  });

  it('counts each accepted create once across repeated deliveries and rejects', () => {
    const messages = ['one', 'two'].map(id => ({ id, kind: 'user' as const, text: 'check' }));
    const command = {
      client_cmd_id: 'first', hub_session_id: 'hub', host_generation: 'gen',
      command: { action: 'connect' as const, mode: 'create' as const, workspace_path: 'work', initial_prompt: { text: 'check' } },
    };
    const accepted = { command, receipt: { status: 'accepted' } };
    const rejected = { command: { ...command, client_cmd_id: 'second' }, receipt: { status: 'rejected', code: 'native_writer_busy' } };
    expect(dedupeAdjacentReplayUserItems(messages, [accepted, accepted, rejected])).toHaveLength(1);
    expect(dedupeAdjacentReplayUserItems(messages, [accepted, { command: rejected.command, receipt: null }])).toHaveLength(2);
    const [failed] = pruneReconciledOptimisticPrompts([{
      id: 'pending', clientCmdId: 'second', runnerId: 'pc', hubSessionId: 'hub', text: 'check', createdAt: 1, status: 'sent',
    }], [], 'pc', 'hub', [rejected]);
    expect(failed).toMatchObject({ errorCode: 'native_writer_busy', status: 'failed' });
  });

  it('respects native archive on bound sessions and keeps independent same-title threads', () => {
    const threads = ['old', 'first', 'second', 'live'].map((providerSessionId) => ({
      providerSessionId, provider: 'codex', title: '相同首条消息', workspacePath: 'work',
      archived: ['old', 'live'].includes(providerSessionId),
      desktopActive: providerSessionId === 'live',
    }));
    const runner: RemoteRunnerInfo = {
      id: 'pc', online: true, candidates: threads, hostGeneration: 'gen', workspaces: [], workspaceLabels: {}, remoteFsSupported: false,
    };
    const sessions = threads.map((thread) => ({
      ...thread, hubSessionId: `hub_${thread.providerSessionId}`, agent: 'codex', runnerId: 'pc',
      executionState: 'idle', controlConnected: false, online: true, hostGeneration: 'gen',
    } satisfies RemoteSessionInfo));
    const model = buildAgentHubSidebarModel({
      runners: [runner], sessions, selectedRunnerId: 'pc', selectedAgentId: 'all',
      searchQuery: '', pendingCountForSession: () => 0,
    });
    expect(model.items.map(item => item.providerSessionId).sort()).toEqual(['first', 'live', 'second']);
  });

  it('removes an uncertain first send on history recovery without hiding a rejected send', () => {
    const pending: OptimisticRemotePrompt = {
      id: 'pending', runnerId: 'pc', hubSessionId: 'hub', text: '继续', createdAt: 1,
      status: 'failed', priorUserKeys: new Set(['first']), errorCode: 'command_outcome_unknown',
    };
    const history = [{ id: 'first', kind: 'user' as const, text: '继续' }];
    expect(mergeOptimisticTranscript(history, [pending], 'pc', 'hub')).toHaveLength(2);
    history.push({ id: 'second', kind: 'user', text: '继续' });
    expect(mergeOptimisticTranscript(history, [pending], 'pc', 'hub')).toEqual(history);
    const busy = { ...pending, errorCode: 'native_writer_busy' };
    expect(mergeOptimisticTranscript(history, [busy], 'pc', 'hub').at(-1)?.optimisticErrorCode).toBe('native_writer_busy');
  });

  it('refreshes completed turn timing even when the final text stays identical', () => {
    const snapshot = (duration_ms?: number) => foldRemoteEvents([{
      cursor: 1, runner_id: 'pc', payload: { type: 'event', event: {
        kind: 'history/snapshot', hub_session_id: 'hub', raw: { params: { items: [
          { role: 'user', kind: 'message', text: '检查' },
          { role: 'assistant', kind: 'message', text: '完成', duration_ms },
        ] } },
      } },
    }], 'hub').items;
    const before = snapshot();
    expect(before[1]?.durationMs).toBeUndefined();
    expect(stabilizeTranscriptItems(before, snapshot(1434539))[1]?.durationMs).toBe(1434539);
  });

  it('matches a live completion to the final response of that turn', () => {
    const events = [
      { kind: 'item/completed', params: { turnId: 'turn', item: { type: 'agentMessage', id: 'answer', text: '完成' } } },
      { kind: 'turn/completed', params: { turn: { id: 'turn', status: 'completed', durationMs: 12500 } } },
    ].map(({ kind, params }, index) => ({
      cursor: index + 1, runner_id: 'pc',
      payload: { type: 'event', event: { kind, hub_session_id: 'hub', raw: { params } } },
    }));
    expect(foldRemoteEvents(events, 'hub').items.at(-1)).toMatchObject({ text: '完成', durationMs: 12500 });
  });
});
