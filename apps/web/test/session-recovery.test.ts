import { describe, expect, it } from 'vitest';
import { buildAgentHubSidebarModel, enrichSessionsWithRunners, sanitizeSessionTitle, type AgentHubSidebarItem } from '../src/lib/agenthubSessionTree';
import { clearCachedRemoteSessionEvents, peekRemoteSession, setCachedRemoteSessionEvents } from '../src/state/agentHubPreload';
import { clearPromptImages, rememberSentImages } from '../src/state/remotePromptImages';
import type { PersistentChatSession } from '@osmat/protocol';
import { combineConversations, filterConversations, nativeSessionId } from '../src/lib/conversationList';
import { resolveRunnerRemoteAgents, resolveEffectiveRemoteAgent } from '../src/lib/agenthubWorkspaceFormat';
import { dedupeAdjacentReplayUserItems, foldRemoteEvents, type RemoteRunnerInfo, type RemoteSessionInfo } from '../src/lib/agenthubRemoteFold';
import { mergeGlobalPendingApprovals, mergeOptimisticTranscript, pruneReconciledOptimisticPrompts, type OptimisticRemotePrompt } from '../src/state/agentHubFsm';
import { hasTranscriptContent, includePendingLaunches, stabilizeCommands, stabilizeTranscriptItems } from '../src/state/agentHubDiff';
import { createRemoteFsDir, dispatchRemoteCommand, fetchSessionFiles, type RemoteCommandRecord } from '../src/lib/agenthubRemoteClient';
import { codexDisplayItem } from '../src/lib/codexTranscript';
import { readFileAsRemoteAttachment } from '../src/components/AgentHubComposer';
import { buildTurnRenderBlocks } from '../src/lib/agenthubTurnBlocks';
import { remotePermissionSettings } from '../src/lib/composerPermissions';
import { applyPromptReceipt } from '../src/state/agentHubFsm';
import { runningSendIntent } from '../src/lib/sendIntent';
import { canStartQueuedTurn, queueCommand, remoteQueuePath } from '../src/state/useRemotePromptQueue';
import { canApplyTurnStart } from '../src/state/useAgentHubActions';
import { draftAction } from '../src/state/useSharedDraft';
import { refreshRoomPage } from '../src/state/useDovetPluginStore';
import { settleSessionQueue } from '../src/state/productSessionTree';
import { externalLinkUrl, localPageUrl } from '../src/utils/externalLinks';
import {
  buildRemoteArchiveKeys,
  getActiveArchiveScope,
  isRemoteItemArchived,
  popArchiveUndoForScope,
  pushArchiveUndo,
  readArchivedRemoteSessionKeys,
  resetArchivedRemoteSessionCacheForTests,
  syncMirroredArchives,
  syncRemoteArchives,
  writeArchivedRemoteSessionKeys,
  type ArchiveUndoEntry,
} from '../src/state/archivedSessionsStore';

describe('Dovet history refresh', () => {
  const item = (id: number) => ({ id, room: 'test', type: 'text' as const, text: String(id), sender: 'peer', time: id });

  it('bounds rolling refreshes while retaining the range chosen by a reader', () => {
    const latest = (last: number) => ({
      items: Array.from({ length: 40 }, (_, i) => item(last - 39 + i)), hasMore: true,
    });
    let current = latest(50);
    for (let last = 51; last <= 150; last++) {
      current = refreshRoomPage(current, latest(last), current);
    }
    expect(current.items).toEqual(latest(150).items);
    const paused = refreshRoomPage(current, latest(151), current, true);
    expect(paused.items).toEqual([...current.items, item(151)]);
    const expanded = { ...paused, limit: 41 };
    expect(refreshRoomPage(expanded, latest(152), expanded).items).toEqual([item(112), ...latest(152).items]);
    expect(refreshRoomPage(paused, latest(152), paused).items).toEqual(latest(152).items);
  });

  it('retains older pages, new arrivals and revocations during a refresh', () => {
    const before = { items: [2, 3, 4].map(item), hasMore: true };
    const current = { items: [item(1), before.items[0]!, before.items[2]!, item(5)], hasMore: false };
    const page = refreshRoomPage(current, { items: [4, 3, 2].map(item), hasMore: true }, before);
    expect(page.items.map(message => message.id)).toEqual([1, 2, 4, 5]);
    expect(page.hasMore).toBe(false);
  });

  it('honors a complete empty refresh and removes missing messages in the refreshed range', () => {
    const current = { items: [1, 2, 3, 4].map(item), hasMore: false };
    const page = refreshRoomPage(current, { items: [2, 4, 5].map(item), hasMore: true }, current);
    expect(page.items.map(message => message.id)).toEqual([1, 2, 4, 5]);
    expect(refreshRoomPage(current, { items: [], hasMore: false }, current).items).toEqual([]);
  });
});

describe('Remote session recovery', () => {
  it('routes only local web pages to the session device', () => {
    expect(localPageUrl('http://LOCALHOST:3000/path?query=ok#top')).toBe('http://localhost:3000/path?query=ok#top');
    expect(localPageUrl('http://0.0.0.0:8000')).toBe('http://127.0.0.1:8000/');
    expect(localPageUrl('https://[::1]:4100/')).toBe('https://[::1]:4100/');
    expect(localPageUrl('http://127.1/')).toBe('http://127.0.0.1/');
    for (const url of ['https://localhost.example.com', 'https://user@localhost', 'https://localhost@site.test',
      'https://example.com/localhost', 'mailto:example@localhost', 'javascript:alert(1)', 'file:///tmp/demo']) {
      expect(localPageUrl(url)).toBeNull();
    }
  });

  it('keeps matching IDs on different devices, merges this device’s mirror and shares live state and search', () => {
    const session = { sessionId: 'example', title: 'Draft', workspaceLabel: 'folder' } as PersistentChatSession;
    const mirror = {
      kind: 'candidate', key: 'mirror', title: 'Draft', runnerId: 'pc', providerSessionId: 'osmat_example',
      agent: 'osmat', normalizedAgent: 'osmat', status: { dotClass: 'running' }, pendingCount: 0,
    } as AgentHubSidebarItem;
    const other = { ...mirror, key: 'other', runnerId: 'other', status: { ...mirror.status, dotClass: 'idle' as const } };
    const items = combineConversations([session], [other, mirror], { id: 'pc', localDirect: true } as RemoteRunnerInfo, undefined, undefined, false);
    const native = new Set(['example']);
    expect(nativeSessionId(native, 'pc', mirror)).toBe('example');
    expect(nativeSessionId(native, 'pc', other)).toBeUndefined();
    expect(nativeSessionId(native, 'pc', { ...mirror, agent: 'codex' })).toBeUndefined();
    expect(nativeSessionId(native, undefined, mirror)).toBeUndefined();
    expect(items.map(item => item.key)).toEqual(['local:example', 'other']);
    expect(items[0]!.status.dotClass).toBe('running');
    expect(filterConversations(items, 'all', 'osmat', 'folder', false).items).toEqual([items[0]]);
    expect(filterConversations(items, 'other', 'all', 'Draft', false).items).toEqual([other]);
    expect(combineConversations([session], [], undefined, 'example', undefined, false)[0]?.status.badgeKind).toBe('shimmer');
    expect(combineConversations([session], [], undefined, 'example', 'example', false)[0]?.status.badgeKind).toBe('waiting');
  });

  it('retains unavailable agents in the picker without inventing launch support', () => {
    const runner = { id: 'pc', availableAgents: [
      { id: 'antigravity', label: 'Antigravity', available: false, launchable: false, reason: 'runtime_not_found' },
    ] } as RemoteRunnerInfo;
    expect(resolveRunnerRemoteAgents(runner, { includeUnavailable: true })).toMatchObject([
      { id: 'antigravity', reason: 'runtime_not_found', launchable: false },
    ]);
    expect(resolveRunnerRemoteAgents(runner)).toEqual([]);
    expect(resolveEffectiveRemoteAgent('antigravity', runner)).toBe('');
    expect(resolveRunnerRemoteAgents(null)).toEqual([]);
    const ready = { ...runner, availableAgents: [{ ...runner.availableAgents![0]!, available: true, launchable: true }] };
    expect(resolveEffectiveRemoteAgent('agy', ready)).toBe('antigravity');
  });

  it('pauses cancelled local work without losing it or resuming it from another conversation', () => {
    const item = { id: 'a', text: 'next', sessionId: 'one', createdAt: 1 };
    const other = { ...item, id: 'b', sessionId: 'two', createdAt: 2 };
    const paused = settleSessionQueue({ one: [item], two: [other] }, 'one', true);
    expect(paused.next).toBeUndefined();
    expect(settleSessionQueue(paused.queues, 'three', false).next).toEqual(other);
    expect(settleSessionQueue(paused.queues, 'one', false).next?.id).toBe('a');
  });

  it('freezes delivery settings and keeps conflicting drafts separate', () => {
    expect(remoteQueuePath({ runnerId: 'x/y', hubSessionId: 'a#b' })).toBe('/sessions/x%2Fy/a%23b/queue');
    expect(queueCommand({ prompt: 'one', model: 'm', effort: 'high', permissionMode: 'auto' })).toMatchObject({
      action: 'send_prompt', text: 'one', model: 'm', effort: 'high', permission_mode: 'acceptEdits', acquire_control: true,
    });
    const remote = { text: 'saved', revision: 4 };
    expect(draftAction('local', remote, null)).toBe('conflict');
    expect(draftAction('', remote, null)).toBe('pull');
    expect(draftAction('', remote, { revision: 4, dirty: true })).toBe('push');
    expect(draftAction('old', remote, { revision: 3, dirty: false })).toBe('pull');
    expect(draftAction('edit', remote, { revision: 3, dirty: true })).toBe('conflict');
  });

  it('keeps Enter and Ctrl+Enter complementary while excluding stale and waiting sessions from the queue', () => {
    expect([runningSendIntent(undefined), runningSendIntent(undefined, true)]).toEqual(['queue', 'steer']);
    expect([runningSendIntent('steer'), runningSendIntent('steer', true)]).toEqual(['steer', 'queue']);
    expect([runningSendIntent('queue'), runningSendIntent('queue', true)]).toEqual(['queue', 'steer']);
    const idle = { executionState: 'idle', online: true } as RemoteSessionInfo;
    expect(canStartQueuedTurn(idle)).toBe(true);
    for (const patch of [{ online: false }, { currentTurnId: 'another' }, { desktopActive: true },
      { executionState: 'awaiting_permission' }, { executionState: 'unknown' }]) {
      expect(canStartQueuedTurn({ ...idle, ...patch })).toBe(false);
    }
  });

  it('does not allow shell protocols, internal anchors or downloads to escape through the external link bridge', () => {
    expect(externalLinkUrl('https://example.org/a?q=1&x=2')).toBe('https://example.org/a?q=1&x=2');
    expect(externalLinkUrl('mailto:help@example.org')).toBe('mailto:help@example.org');
    for (const value of ['#part', '/download', 'file:///test', 'javascript:foo', 'ms-settings:', 'https://a\nb']) {
      expect(externalLinkUrl(value)).toBeNull();
    }
  });

  it('replays a steered turn without replacing its original user prompt or duplicating the follow-up', () => {
    const frame = (cursor: number, kind: string, params: object) => ({
      cursor, runner_id: 'pc', payload: { type: 'event', event: { kind, raw: { params } } },
    });
    const command = (id: string, text: string, steer = false) => ({
      command: { client_cmd_id: id, hub_session_id: 'hub', host_generation: 'g',
        command: { action: 'send_prompt' as const, text, ...(steer ? { expected_turn_id: 'turn' } : {}) } },
      receipt: { status: 'accepted', result: { turn: { id: 'turn' } } },
    });
    const commands = [command('first', '原始要求'), command('second', '补充要求', true)];
    const events = [frame(1, 'turn/started', { turn: { id: 'turn' } }),
      frame(2, 'item/completed', { turnId: 'turn', item: { id: 'original', type: 'userMessage', text: '原始要求' } })];
    const opt: OptimisticRemotePrompt = {
      id: 'opt', clientCmdId: 'second', runnerId: 'pc', hubSessionId: 'hub', expectedTurnId: 'turn',
      status: 'sending', createdAt: 0, text: '补充要求',
    };
    const ack = { client_cmd_id: 'second', ...commands[1]!.receipt };
    const sent = applyPromptReceipt([opt], 'pc', ack);
    const before = foldRemoteEvents(events, 'hub', commands, 'turn').items;
    expect(mergeOptimisticTranscript(before, sent, 'pc', 'hub', commands).map(item => item.text))
      .toEqual(['原始要求', '补充要求']);
    events.push(frame(3, 'item/completed', { turnId: 'turn', item: { id: 'additional', type: 'userMessage', text: '补充要求' } }));
    const after = foldRemoteEvents(events, 'hub', commands, 'turn').items;
    expect(after.map(item => item.text)).toEqual(['原始要求', '补充要求']);
    expect(pruneReconciledOptimisticPrompts(sent, after, 'pc', 'hub', commands)).toHaveLength(0);
    expect(applyPromptReceipt([opt], 'other', ack)[0]).toBe(opt);
  });

  it('retains separate same-text follow-ups and merges only a repeat of the same message', () => {
    const ids = ['user:turn', 'second', 'third'];
    const commands = ids.map((id, index) => ({
      command: { client_cmd_id: id, hub_session_id: 'hub', host_generation: 'g',
        command: { action: 'send_prompt' as const, text: '继续', ...(index ? { expected_turn_id: 'turn' } : {}) } },
      receipt: { status: 'accepted', result: { turn: { id: 'turn' } } },
    }));
    const users = ids.map(id => ({ id, turnId: 'turn', kind: 'user' as const, text: '继续' }));
    const images = [{ media_type: 'image/png', data: 'AQ==' }];
    const replay = dedupeAdjacentReplayUserItems([...users, { ...users[1]!, images }], commands);
    expect(replay.map(item => item.id)).toEqual(ids);
    expect(replay[1]?.images).toEqual(images);
    const opt: OptimisticRemotePrompt = { id: 'opt', runnerId: 'pc', hubSessionId: 'hub', text: '继续',
      clientCmdId: 'third', createdAt: 1, status: 'sent', expectedTurnId: 'turn', priorUserKeys: new Set(ids.slice(0, 2)) };
    expect(pruneReconciledOptimisticPrompts([opt], replay, 'pc', 'hub', commands)).toEqual([]);
  });

  it('attaches the delayed preview to the original user message when the turn id arrives later', () => {
    const pending = { id: 'pending', kind: 'user' as const, text: '检查' };
    const confirmed = { ...pending, id: 'user:turn', turnId: 'turn' };
    const answer = { id: 'response', kind: 'assistant' as const, text: '好的', turnId: 'turn' };
    const images = [{ media_type: 'image/png', data: 'AQ==' }];
    expect(dedupeAdjacentReplayUserItems([pending, confirmed, answer, { ...confirmed, images }]))
      .toEqual([{ ...pending, turnId: 'turn', images }, answer]);
  });

  it('makes indeterminate deliveries actionable through stream, history and direct receipts', async () => {
    const session = { runnerId: 'pc', hubSessionId: 'hub', executionState: 'idle', online: true } as RemoteSessionInfo;
    const opt: OptimisticRemotePrompt = { id: 'opt', runnerId: 'pc', hubSessionId: 'hub', text: '检查',
      clientCmdId: 'first', createdAt: 1, status: 'sent' };
    const receipt = { client_cmd_id: 'first', status: 'indeterminate', code: 'host_lost' };
    const command = { client_cmd_id: 'first', hub_session_id: 'hub', host_generation: 'g',
      command: { action: 'send_prompt' as const, text: opt.text } };
    const pending = applyPromptReceipt([opt], 'pc', receipt);
    expect(pending[0]).toMatchObject({ status: 'failed', errorCode: 'indeterminate' });
    expect(pruneReconciledOptimisticPrompts([opt], [], 'pc', 'hub', [{ command, receipt }])).toEqual(pending);
    expect(canStartQueuedTurn(session, pending)).toBe(false);
    expect(canStartQueuedTurn({ ...session, hubSessionId: 'other' }, pending)).toBe(true);
    expect(canStartQueuedTurn(session, applyPromptReceipt([opt], 'pc', { ...receipt, status: 'rejected' }))).toBe(true);
    expect(pruneReconciledOptimisticPrompts(pending, [{ id: 'first', kind: 'user', text: opt.text }], 'pc', 'hub')).toEqual([]);
    const original = globalThis.fetch;
    try {
      globalThis.fetch = async () => Response.json({ receipt });
      expect(await dispatchRemoteCommand('pc', 'hub', 'g', command.command, 'first'))
        .toMatchObject({ ok: false, errorCode: 'indeterminate' });
    } finally {
      globalThis.fetch = original;
    }
  });

  it('defaults new sessions to bypass and keeps explicit auto mode', () => {
    expect(remotePermissionSettings()).toEqual(remotePermissionSettings('bypassPermissions'));
    expect(remotePermissionSettings('auto')).toEqual({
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

  it('retires a stopped first prompt even when only the Codex abort marker survived the snapshot', () => {
    const old: OptimisticRemotePrompt = {
      id: 'old', runnerId: 'pc', hubSessionId: 'hub', clientCmdId: 'start', createdAt: 1,
      text: '第一版', status: 'sent', turnId: 'aborted',
    };
    const next = { ...old, id: 'new', clientCmdId: 'send', text: '修订版', turnId: 'current' };
    const other = { ...old, id: 'other', hubSessionId: 'other' };
    const failed = { ...old, id: 'failed', status: 'failed' as const, clientCmdId: 'failed' };
    const marker = '<turn_aborted>\nThe user interrupted the previous turn on purpose.\n</turn_aborted>';
    const frame = (kind: string, params: object) => ({ cursor: 1, runner_id: 'pc',
      payload: { type: 'event', event: { kind, hub_session_id: 'hub', raw: { params } } } });
    const stop = frame('turn/completed', { turn: { id: 'aborted', status: 'interrupted' } });
    const history = frame('history/snapshot', { items: [
      { kind: 'message', role: 'user', turn_id: 'aborted', text: marker },
      { kind: 'message', role: 'user', turn_id: 'current', text: next.text },
      { kind: 'message', role: 'assistant', turn_id: 'current', text: '正在回答', phase: 'final_answer' },
    ] });
    const live = foldRemoteEvents([stop], 'hub');
    expect(pruneReconciledOptimisticPrompts([old, next, other, failed], live.items, 'pc', 'hub', [], live.interruptedTurns))
      .toEqual([next, other, failed]);
    const result = foldRemoteEvents([history], 'hub', [], 'current');
    expect(mergeOptimisticTranscript(result.items, [old, next], 'pc', 'hub', [], result.interruptedTurns)
      .map(item => item.text)).toEqual(['修订版', '正在回答']);
    const late = { ...old, turnId: undefined, status: 'sending' as const };
    const commands = [{ command: { client_cmd_id: 'start', hub_session_id: 'hub', host_generation: 'gen',
      command: { action: 'connect' as const, mode: 'create' as const, workspace_path: '.', initial_prompt: { text: old.text } } },
      receipt: { status: 'accepted', result: { turn: { id: old.turnId! } } } }];
    expect(pruneReconciledOptimisticPrompts([late], result.items, 'pc', 'hub', commands, result.interruptedTurns)).toEqual([]);
    expect(foldRemoteEvents([stop], 'hub', commands, old.turnId).items).toEqual([]);
  });

  it('rejects a late start after a stop, a new turn or a workstation restart', () => {
    const session = { hostGeneration: 'gen', currentTurnId: null, bindingStateAtMs: 15 } as RemoteSessionInfo;
    expect(canApplyTurnStart(session, 'gen', 10, 'first')).toBe(false);
    expect(canApplyTurnStart(session, 'gen', 16, 'next')).toBe(true);
    expect(canApplyTurnStart({ ...session, currentTurnId: 'next' }, 'gen', 10, 'first')).toBe(false);
    expect(canApplyTurnStart({ ...session, currentTurnId: 'first' }, 'gen', 10, 'first')).toBe(true);
    expect(canApplyTurnStart(session, 'old-generation', 20, 'first')).toBe(false);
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
    expect(items.slice(0, 2).map(item => item.id)).toEqual(['pc::hub::prior', 'pc::hub::entry']);
    const aliasSnap = { ...events[0]!, payload: { type: 'event', event: { kind: 'history/snapshot', hub_session_id: 'hub-1', raw: { params: { items: [{ ...user, id: 'user:turn-1', turn_id: 'turn-1' }] } } } } };
    const aliasLive = { ...events[1]!, payload: { type: 'event', event: { kind: 'item/completed', hub_session_id: 'hub-1', raw: { params: { turnId: 'turn-1', item: { type: 'userMessage', id: 'native', text: user.text } } } } } };
    expect(foldRemoteEvents([aliasSnap, aliasLive], 'hub-1', [], 'turn-1').items.map(item => item.id)).toEqual(['pc::hub-1::user:turn-1']);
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
      globalThis.fetch = async () => Response.json({
        hub_session_id: 'hub',
        receipt: { status: 'accepted', client_cmd_id: 'cmd', result: { approval_id: 'other-id' } },
      });
      expect(await dispatchRemoteCommand('pc', 'hub', 'gen', { action: 'resolve_approval', approval_id: 'id', approved: true }, 'cmd'))
        .toMatchObject({ ok: false, data: null, errorCode: 'approval_unconfirmed', outcome: 'failed', clientCmdId: 'cmd' });
      globalThis.fetch = async () => Response.json({
        hub_session_id: 'other-hub',
        receipt: { status: 'accepted', client_cmd_id: 'cmd', result: { approval_id: 'id' } },
      });
      expect(await dispatchRemoteCommand('pc', 'hub', 'gen', { action: 'resolve_approval', approval_id: 'id', approved: true }, 'cmd'))
        .toMatchObject({ ok: false, data: null, errorCode: 'approval_unconfirmed', outcome: 'failed', clientCmdId: 'cmd' });
      globalThis.fetch = async () => Response.json({
        hub_session_id: 'hub',
        receipt: { status: 'accepted', client_cmd_id: 'other-cmd', result: { approval_id: 'id' } },
      });
      expect(await dispatchRemoteCommand('pc', 'hub', 'gen', { action: 'resolve_approval', approval_id: 'id', approved: true }, 'cmd'))
        .toMatchObject({ ok: false, data: null, errorCode: 'command_outcome_unknown', outcome: 'indeterminate', clientCmdId: 'cmd' });
      globalThis.fetch = async () => Response.json({
        hub_session_id: 'hub',
        receipt: { status: 'accepted', client_cmd_id: 'cmd', result: { approval_id: 'id' } },
      });
      expect(await dispatchRemoteCommand('pc', 'hub', 'gen', { action: 'resolve_approval', approval_id: 'id', approved: true }, 'cmd'))
        .toMatchObject({ ok: true, outcome: 'executed', clientCmdId: 'cmd' });
      globalThis.fetch = async () => Response.json({ hub_session_id: 'hub', status: 'queued' }, { status: 202 });
      expect(await dispatchRemoteCommand('pc', 'hub', 'gen', { action: 'resolve_approval', approval_id: 'id', approved: true }, 'cmd'))
        .toMatchObject({ ok: true, status: 202, outcome: 'executed', clientCmdId: 'cmd' });
    } finally {
      globalThis.fetch = original;
    }
  });

  it('tracks submitted approvals until the matching workstation confirms or rejects them', () => {
    const target = { runnerId: 'pc', hubSessionId: 'hub' };
    const approval = { ...target, hostGeneration: 'gen', approvalId: 'id', turnId: 'turn' };
    const actions = (status: string | null, hub = 'hub') => mergeGlobalPendingApprovals(
      { id: approval }, target, [approval], new Map(), [{
        command: { hub_session_id: hub, host_generation: 'gen', client_cmd_id: 'cmd', turn_id: 'turn',
          command: { action: 'resolve_approval', approval_id: 'id', approved: false } } as RemoteCommandRecord['command'],
        receipt: status ? { status } : null,
      }],
    );
    expect(actions(null)[0]?.decision).toEqual({ approved: false, status: 'pending', clientCmdId: 'cmd' });
    expect(actions('indeterminate')[0]?.decision).toEqual({ approved: false, status: 'pending', clientCmdId: 'cmd' });
    expect(actions('rejected')[0]?.decision?.status).toBe('failed');
    expect(actions('accepted')).toHaveLength(0);
    expect(actions('accepted', 'other')).toHaveLength(1);
    expect(mergeGlobalPendingApprovals({}, target, [approval], new Map())).toHaveLength(0);
    expect(mergeGlobalPendingApprovals({ id: approval }, target, [], new Map(), [], [
      { ...target, currentTurnId: 'new-turn', executionState: 'running' } as RemoteSessionInfo,
    ])).toHaveLength(0);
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

  it('joins the attachment label, the native user message and the sending preview by command and turn', () => {
    const photo = { name: 'photo.jpg', media_type: 'image/jpeg', encoding: 'base64' as const, data: 'aW1n' };
    const prompt = { text: '检查图片', attachments: [{ ...photo, data: '' }] };
    const record = {
      command: { client_cmd_id: 'start', hub_session_id: 'hub', host_generation: 'g',
        command: { action: 'connect' as const, mode: 'create' as const, workspace_path: '.', initial_prompt: prompt } },
      receipt: { status: 'accepted', result: { turn: { id: 'turn' } } },
    };
    const text = '[附件 photo.jpg: image/jpeg (已保存至本地临时路径: [local_path_redacted])]\n\n检查图片';
    const events = [
      { kind: 'turn/started', params: { turn: { id: 'turn' } } },
      { kind: 'item/completed', params: { turnId: 'turn', item: { type: 'userMessage', id: 'user:turn', text: '[附件: photo.jpg]\n检查图片' } } },
      { kind: 'item/completed', params: { turnId: 'turn', item: { type: 'userMessage', id: 'native', text } } },
    ].map(({ kind, params }, cursor) => ({ cursor: cursor + 1, runner_id: 'pc', payload: { type: 'event', event: { kind, raw: { params } } } }));
    const items = foldRemoteEvents(events, 'hub', [record], 'turn').items;
    expect(items).toHaveLength(1);
    const opt: OptimisticRemotePrompt = { id: 'pending', clientCmdId: 'start', runnerId: 'pc', hubSessionId: 'hub',
      status: 'sending', createdAt: 0, text: prompt.text, attachments: [photo] };
    const merged = mergeOptimisticTranscript(items, [opt], 'pc', 'hub', [record]);
    expect(merged.map(codexDisplayItem)).toMatchObject([{ text: '检查图片', missingImageCount: 0, images: [{ data: 'aW1n' }] }]);
    expect(mergeOptimisticTranscript(items, [], 'pc', 'hub')[0]?.images?.[0]?.data).toBe('aW1n');
    expect(pruneReconciledOptimisticPrompts([opt], items, 'pc', 'hub', [record])).toEqual([]);
    clearPromptImages();
    rememberSentImages('pc', 'hub', 'start', [photo]);
    const history = [{ id: 'history-1', kind: 'user' as const, turnId: 'turn', text }];
    expect(mergeOptimisticTranscript(history, [], 'pc', 'hub', [record])[0]?.images?.[0]?.data).toBe('aW1n');
    expect(mergeOptimisticTranscript(history, [], 'other', 'hub', [record])[0]?.images).toBeUndefined();
    expect(sanitizeSessionTitle(text, 'fallback')).toBe('检查图片');
    expect(sanitizeSessionTitle('[附件 photo.jpg: image/jpeg (已保存至本地临时路径: ...', 'fallback')).toBe('fallback');
    expect(sanitizeSessionTitle('[附件 report.csv ([local_path_redacted])]:\n```\nprivate\n```\n\n审阅报表', 'fallback')).toBe('审阅报表');
    expect(sanitizeSessionTitle('[附件 report.csv ([local_path_redacted])]:\n```\nprivate', 'fallback')).toBe('fallback');
    clearPromptImages();
    expect(mergeOptimisticTranscript(history, [], 'pc', 'hub', [record])[0]?.images).toBeUndefined();
  });

  it('uses the first prompt when discovery only provides an attachment and preserves deliberate titles', () => {
    const title = '[附件 photo.jpg: image/jpeg (已保存至本地临时路径: [local_path_redacted])]';
    const runner = { id: 'pc', online: true, candidates: [{ providerSessionId: 'native', title }] } as RemoteRunnerInfo;
    const session = { runnerId: 'pc', hubSessionId: 'hub', providerSessionId: 'native', workspacePath: 'project',
      title: 'project · 123456', agent: 'codex', online: true, executionState: 'idle' } as RemoteSessionInfo;
    const items = [{ role: 'user', kind: 'message', text: `${title}\n\n检查会话\n第二行` }];
    setCachedRemoteSessionEvents('pc', 'hub', [{ cursor: 1, runner_id: 'pc',
      payload: { event: { kind: 'history/snapshot', raw: { params: { items } } } } }], 1);
    const results = enrichSessionsWithRunners([session, { ...session, title: '我的标题', hasExplicitTitle: true }],
      [runner], target => peekRemoteSession(target)?.promptTitle);
    expect(results.map(item => item.title)).toEqual(['检查会话', '我的标题']);
    clearCachedRemoteSessionEvents();
  });

  it('matches an image-only echo before the receipt without merging different attachment names', () => {
    const opt: OptimisticRemotePrompt = { id: 'sending', runnerId: 'pc', hubSessionId: 'hub', text: '', createdAt: 0,
      status: 'sending', attachments: [{ name: 'one.jpg', media_type: 'image/jpeg', encoding: 'base64', data: 'aW1n' }] };
    const user = { id: 'native', kind: 'user' as const, turnId: 'turn', text: '[附件: one.jpg]' };
    expect(mergeOptimisticTranscript([user], [opt], 'pc', 'hub')).toHaveLength(1);
    const other = { ...user, text: '[附件: two.jpg]' };
    const result = mergeOptimisticTranscript([other], [opt], 'pc', 'hub');
    expect(result).toHaveLength(2);
    expect(result[0]?.images).toBeUndefined();
    clearPromptImages();
  });

  it('keeps a received preview when later snapshots omit it and separates repeated screenshots', () => {
    const user = { id: 'history-0', kind: 'user' as const, turnId: 'one', text: '[附件: first.png]\n看图' };
    const images = [{ name: 'first.png', media_type: 'image/png', data: 'AQ==' }];
    mergeOptimisticTranscript([{ ...user, images }], [], 'pc', 'hub');
    const second = { ...user, id: 'history-1', turnId: 'two', text: '[附件: second.png]\n看图' };
    const result = mergeOptimisticTranscript([user, second], [], 'pc', 'hub');
    expect(result[0]?.images).toEqual(images);
    expect(result[1]?.images).toBeUndefined();
    const followUp = { ...second, turnId: user.turnId, images: [{ ...images[0]!, name: 'second.png', data: 'Ag==' }] };
    expect(mergeOptimisticTranscript([user, followUp], [], 'pc', 'hub').map(item => item.images?.[0]?.data)).toEqual(['AQ==', 'Ag==']);
    const partial = { ...followUp, images: undefined };
    expect(mergeOptimisticTranscript([partial], [], 'pc', 'hub')[0]?.images).toBeUndefined();
    expect(mergeOptimisticTranscript([{ ...partial, text: '看图' }], [], 'pc', 'hub')[0]?.images).toBeUndefined();
    expect(dedupeAdjacentReplayUserItems([{ ...user, turnId: undefined }, second])).toHaveLength(2);
    clearPromptImages();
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

  it('maps structured HTTP 404 business errors in fetchSessionFiles without masking them as upgrade prompts', async () => {
    const original = globalThis.fetch;
    try {
      globalThis.fetch = async () => Response.json({ error: 'session_not_bound' }, { status: 404 });
      await expect(fetchSessionFiles('pc', 'hub', 'list', '')).rejects.toThrow('请先连接该远端会话，再查看项目文件');

      for (const code of ['path_not_found', 'session_not_found', 'device_not_found', 'runner_not_found']) {
        globalThis.fetch = async () => Response.json({ error: code }, { status: 404 });
        const err = await fetchSessionFiles('pc', 'hub', 'read', 'missing.txt').catch((e: unknown) => e as Error);
        expect(err).toBeInstanceOf(Error);
        expect(err.message).not.toContain('升级');
        expect(err.message.trim().length).toBeGreaterThan(0);
      }

      const upgradeResponses = [
        () => new Response('Not Found', { status: 404, headers: { 'content-type': 'text/plain' } }),
        () => Response.json({ error: 'route_not_found' }, { status: 404 }),
        () => Response.json({ error: 'not_found' }, { status: 404 }),
        () => Response.json({ error: 'not_implemented' }, { status: 501 }),
        () => Response.json({ error: 'unsupported_host_rpc_action' }, { status: 502 }),
      ];
      for (const buildResponse of upgradeResponses) {
        globalThis.fetch = async () => buildResponse();
        await expect(fetchSessionFiles('pc', 'hub', 'list', '')).rejects.toThrow('升级');
      }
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

  it('keeps archived/active lists unique across LIFO undo and isolates workstation mirror sync across scope switches', async () => {
    const bag = new Map<string, string>();
    const storage = {
      getItem: (k: string) => (bag.has(k) ? bag.get(k)! : null),
      setItem: (k: string, v: string) => { bag.set(k, String(v)); },
      removeItem: (k: string) => { bag.delete(k); },
      clear: () => { bag.clear(); },
      key: (i: number) => Array.from(bag.keys())[i] ?? null,
      get length() { return bag.size; },
    };
    Object.defineProperty(globalThis, 'localStorage', { value: storage, configurable: true, writable: true });
    Object.defineProperty(globalThis, 'window', {
      value: { localStorage: storage, addEventListener: () => {}, removeEventListener: () => {}, dispatchEvent: () => true },
      configurable: true, writable: true,
    });
    resetArchivedRemoteSessionCacheForTests();
    const send = async (scope: string, changes: Record<string, boolean>) => ({
      scope, revision: 1, keys: Object.keys(changes).filter((k) => changes[k]),
    });
    await syncRemoteArchives({ scope: 'ws-a', revision: 0, keys: [] }, [{ id: 'desk-a' }, { id: 'desk-b' }], send);
    const items = [
      { runnerId: 'desk-a', providerSessionId: 's-1', hubSessionId: 'h-1' },
      { runnerId: 'desk-b', providerSessionId: 's-2', hubSessionId: 'h-2' },
    ];
    const stack: ArchiveUndoEntry[] = [];
    // Archive s-1 then batch archive s-2, then undo in LIFO order.
    const step1 = readArchivedRemoteSessionKeys();
    for (const k of buildRemoteArchiveKeys(items[0]!)) step1.add(k);
    writeArchivedRemoteSessionKeys(step1);
    pushArchiveUndo(stack, { scope: getActiveArchiveScope(), targetArchived: false, remoteRefs: [items[0]!], localSessionIds: [] });

    const step2 = readArchivedRemoteSessionKeys();
    for (const k of buildRemoteArchiveKeys(items[1]!)) step2.add(k);
    writeArchivedRemoteSessionKeys(step2);
    pushArchiveUndo(stack, { scope: getActiveArchiveScope(), targetArchived: false, remoteRefs: [items[1]!], localSessionIds: [] });

    const undo2 = popArchiveUndoForScope(stack, getActiveArchiveScope())!;
    const afterUndo2 = readArchivedRemoteSessionKeys();
    for (const ref of undo2.remoteRefs) for (const k of buildRemoteArchiveKeys(ref)) afterUndo2.delete(k);
    writeArchivedRemoteSessionKeys(afterUndo2);
    expect(isRemoteItemArchived(items[1]!, readArchivedRemoteSessionKeys())).toBe(false);
    expect(isRemoteItemArchived(items[0]!, readArchivedRemoteSessionKeys())).toBe(true);

    const undo1 = popArchiveUndoForScope(stack, getActiveArchiveScope())!;
    const afterUndo1 = readArchivedRemoteSessionKeys();
    for (const ref of undo1.remoteRefs) for (const k of buildRemoteArchiveKeys(ref)) afterUndo1.delete(k);
    writeArchivedRemoteSessionKeys(afterUndo1);
    const activeIds = items.filter((it) => !isRemoteItemArchived(it, readArchivedRemoteSessionKeys())).map((it) => it.providerSessionId);
    expect(activeIds).toEqual(['s-1', 's-2']);

    // Workstation mirror sync with rejecting async callback cleans up applying and ignores stale scope.
    let rejectFirst!: (err: Error) => void;
    const failedApply = new Promise<boolean>((_, rej) => { rejectFirst = rej; });
    await syncRemoteArchives({ scope: 'ws-a', revision: 2, keys: ['p:desk-a:osmat_m1'] }, [{ id: 'desk-a' }], send);
    const mirrorRow = [{
      kind: 'local',
      session: { sessionId: 'm1', archived: false },
      mirror: { runnerId: 'desk-a', providerSessionId: 'osmat_m1' },
    }] as Parameters<typeof syncMirroredArchives>[0];
    syncMirroredArchives(mirrorRow, readArchivedRemoteSessionKeys(), () => failedApply);
    await syncRemoteArchives({ scope: 'ws-b', revision: 1, keys: [] }, [{ id: 'desk-b' }], send);
    rejectFirst(new Error('network_lost'));
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(storage.getItem('osmat.archivedRemoteSessions.v1.ws-a.native')).toBeNull();
  });
});
