import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it } from 'vitest';
import type { SessionSummary } from '@osmat/protocol';
import { SidebarSessionRow } from '../src/components/SidebarSessionRow';
import type { RemoteEventEnvelope, RemoteRunnerInfo, RemoteSessionInfo } from '../src/lib/agenthubRemoteClient';
import { buildAgentHubSidebarModel, enrichSessionsWithRunners } from '../src/lib/agenthubSessionTree';
import { combineConversations, filterConversations, type Conversation } from '../src/lib/conversationList';
import { buildSessionTitleMap, includePendingLaunches } from '../src/state/agentHubDiff';
import {
  clearCachedRemoteSessionEvents,
  getPromptTitleVersion,
  peekRemoteSession,
  setCachedRemoteSessionEvents,
  subscribePromptTitleVersion,
} from '../src/state/agentHubPreload';
import { titleKey, usePromptTitleVersion } from '../src/state/remoteSessionTitles';
import type { ActiveRemoteTarget } from '../src/state/useAgentHubActions';

function userPromptEvent(cursor: number, runnerId: string, text: string): RemoteEventEnvelope {
  return {
    cursor,
    runner_id: runnerId,
    payload: {
      type: 'event',
      event: {
        kind: 'history/snapshot',
        raw: { params: { items: [{ id: `u-${cursor}`, role: 'user', text }] } },
      },
    },
  };
}

function assistantEvent(cursor: number, runnerId: string, text: string): RemoteEventEnvelope {
  return {
    cursor,
    runner_id: runnerId,
    payload: {
      type: 'event',
      event: {
        kind: 'item/completed',
        raw: { params: { item: { id: `a-${cursor}`, role: 'assistant', text } } },
      },
    },
  };
}

function makeRunner(id: string): RemoteRunnerInfo {
  return {
    id,
    deviceName: `Workstation-${id}`,
    online: true,
    hostGeneration: `gen-${id}`,
    workspaces: ['/repo'],
    workspaceLabels: { '/repo': 'repo' },
    remoteFsSupported: true,
    candidates: [],
  };
}

function makeSession(index: number, runnerId = 'ws-1', title = ''): RemoteSessionInfo {
  return {
    runnerId,
    hubSessionId: `hub-${index}`,
    providerSessionId: `prov-${index}`,
    title,
    agent: 'codex',
    workspacePath: '/repo',
    executionState: 'idle',
    controlConnected: false,
    hostGeneration: `gen-${runnerId}`,
    online: true,
    lastActivityAtMs: 1_000_000 - index * 10,
  };
}

function makeNativeSession(index: number): SessionSummary {
  return {
    sessionId: `native-${index}`,
    title: `Local Chat ${index}`,
    updatedAt: new Date(1_000_000 - index * 100).toISOString(),
    createdAt: new Date(900_000 - index * 100).toISOString(),
    messageCount: 2,
    archived: false,
    pinned: false,
  } as SessionSummary;
}

function countRerenderedMemoRows(
  prevItems: readonly Conversation[],
  nextItems: readonly Conversation[],
  prevSelectedKey: string,
  nextSelectedKey: string,
): number {
  let rerenders = 0;
  const len = Math.max(prevItems.length, nextItems.length);
  for (let i = 0; i < len; i += 1) {
    const prevItem = prevItems[i];
    const nextItem = nextItems[i];
    const prevSelected = prevItem?.key === prevSelectedKey;
    const nextSelected = nextItem?.key === nextSelectedKey;
    if (!Object.is(prevItem, nextItem) || !Object.is(prevSelected, nextSelected)) {
      rerenders += 1;
    }
  }
  return rerenders;
}

describe('promptTitleVersion decoupling for hydratedSessions', () => {
  afterEach(() => {
    clearCachedRemoteSessionEvents();
  });

  it('increments promptTitleVersion only when a promptTitle is newly discovered or cache is cleared', () => {
    const notifications: number[] = [];
    const unsubscribe = subscribePromptTitleVersion(() => {
      notifications.push(getPromptTitleVersion());
    });

    const v0 = getPromptTitleVersion();

    // Events without a user prompt must not bump version or notify subscribers
    setCachedRemoteSessionEvents('ws-1', 'hub-0', [assistantEvent(1, 'ws-1', 'ready')], 1);
    expect(getPromptTitleVersion()).toBe(v0);
    expect(notifications).toEqual([]);

    // First promptTitle discovery for hub-0 bumps version once
    const eventsA = [userPromptEvent(2, 'ws-1', 'Investigate memory leak')];
    setCachedRemoteSessionEvents('ws-1', 'hub-0', eventsA, 2);
    expect(peekRemoteSession({ runnerId: 'ws-1', hubSessionId: 'hub-0' })?.promptTitle).toBe('Investigate memory leak');
    expect(getPromptTitleVersion()).toBe(v0 + 1);
    expect(notifications).toEqual([v0 + 1]);

    // Subsequent event updates on the same session with unchanged promptTitle must not bump version
    setCachedRemoteSessionEvents('ws-1', 'hub-0', [...eventsA, assistantEvent(3, 'ws-1', 'done')], 3);
    expect(getPromptTitleVersion()).toBe(v0 + 1);
    expect(notifications).toEqual([v0 + 1]);

    // Discovering a distinct promptTitle on another session bumps version once
    setCachedRemoteSessionEvents('ws-1', 'hub-1', [userPromptEvent(1, 'ws-1', 'Refactor sidebar memo')], 1);
    expect(getPromptTitleVersion()).toBe(v0 + 2);
    expect(notifications).toEqual([v0 + 1, v0 + 2]);

    // Clearing the cache bumps version and notifies active listeners
    clearCachedRemoteSessionEvents();
    expect(getPromptTitleVersion()).toBe(v0 + 3);
    expect(notifications).toEqual([v0 + 1, v0 + 2, v0 + 3]);

    // Unsubscribed listener receives no further notifications
    unsubscribe();
    setCachedRemoteSessionEvents('ws-1', 'hub-2', [userPromptEvent(1, 'ws-1', 'After unsubscribe')], 1);
    expect(getPromptTitleVersion()).toBe(v0 + 4);
    expect(notifications).toEqual([v0 + 1, v0 + 2, v0 + 3]);
  });

  it('supports SSR safely via usePromptTitleVersion without render-time state mutations', () => {
    const expected = getPromptTitleVersion();
    function Probe() {
      const version = usePromptTitleVersion();
      return createElement('span', null, `v:${version}`);
    }
    const html = renderToStaticMarkup(createElement(Probe));
    expect(html).toBe(`<span>v:${expected}</span>`);
    expect(getPromptTitleVersion()).toBe(expected);
  });

  it('preserves hydratedSessions and downstream memo identity across cached A -> B -> A switches while updating on new promptTitle', () => {
    const runners = [makeRunner('ws-1')];
    const sessions = Array.from({ length: 100 }, (_, i) => makeSession(i, 'ws-1', i < 3 ? '' : `Session ${i}`));
    const nativeSessions = Array.from({ length: 5 }, (_, i) => makeNativeSession(i));
    const titles = new Map<string, string>();
    const pendingCountForSession = () => 0;

    // Pre-cache sessions A (hub-0) and B (hub-1) with distinct promptTitles
    setCachedRemoteSessionEvents('ws-1', 'hub-0', [userPromptEvent(1, 'ws-1', 'Prompt Alpha')], 1);
    setCachedRemoteSessionEvents('ws-1', 'hub-1', [userPromptEvent(1, 'ws-1', 'Prompt Beta')], 1);

    let lastDepVersion = -1;
    let hydratedSessions: RemoteSessionInfo[] = [];
    let sessionTitleMap = new Map<string, string>();
    let remote = buildAgentHubSidebarModel({
      runners, sessions: [], selectedRunnerId: 'all', selectedAgentId: 'all', searchQuery: '', pendingCountForSession, isEn: true,
    });
    let conversations: Conversation[] = [];
    let model = filterConversations([], 'all', 'all', '', true);
    let hydratedRebuilds = 0;

    const evaluatePipeline = (_activeTarget: ActiveRemoteTarget) => {
      const version = getPromptTitleVersion();
      if (version !== lastDepVersion) {
        lastDepVersion = version;
        hydratedRebuilds += 1;
        hydratedSessions = includePendingLaunches(
          enrichSessionsWithRunners(
            sessions,
            runners,
            (s) => peekRemoteSession(s)?.promptTitle ?? titles.get(titleKey(s.runnerId, s.providerSessionId ?? '')),
          ),
          [],
          runners,
        );
        sessionTitleMap = buildSessionTitleMap(hydratedSessions);
        remote = buildAgentHubSidebarModel({
          runners,
          sessions: hydratedSessions,
          selectedRunnerId: 'all',
          selectedAgentId: 'all',
          searchQuery: '',
          pendingCountForSession,
          isEn: true,
        });
        conversations = combineConversations(nativeSessions, remote.items, undefined, undefined, undefined, true);
        model = filterConversations(conversations, 'all', 'all', '', true);
      }
      return { hydratedSessions, sessionTitleMap, remote, conversations, model, visible: model.items.slice(0, 24) };
    };

    const targetA: ActiveRemoteTarget = { runnerId: 'ws-1', hubSessionId: 'hub-0' };
    const targetB: ActiveRemoteTarget = { runnerId: 'ws-1', hubSessionId: 'hub-1' };

    const snapA1 = evaluatePipeline(targetA);
    expect(hydratedRebuilds).toBe(1);
    expect(snapA1.sessionTitleMap.get('ws-1::hub-0')).toBe('Prompt Alpha');
    expect(snapA1.sessionTitleMap.get('ws-1::hub-1')).toBe('Prompt Beta');

    // Switch A -> B: zero rebuilds, identical references, strictly 2 SidebarSessionRow re-renders
    const snapB = evaluatePipeline(targetB);
    expect(hydratedRebuilds).toBe(1);
    expect(snapB.hydratedSessions).toBe(snapA1.hydratedSessions);
    expect(snapB.sessionTitleMap).toBe(snapA1.sessionTitleMap);
    expect(snapB.remote).toBe(snapA1.remote);
    expect(snapB.conversations).toBe(snapA1.conversations);
    expect(snapB.model).toBe(snapA1.model);
    expect(countRerenderedMemoRows(snapA1.visible, snapB.visible, 'bound:ws-1:hub-0', 'bound:ws-1:hub-1')).toBe(2);

    // Switch B -> A: zero rebuilds, identical references, strictly 2 SidebarSessionRow re-renders
    const snapA2 = evaluatePipeline(targetA);
    expect(hydratedRebuilds).toBe(1);
    expect(snapA2.hydratedSessions).toBe(snapA1.hydratedSessions);
    expect(snapA2.remote).toBe(snapA1.remote);
    expect(snapA2.conversations).toBe(snapA1.conversations);
    expect(snapA2.model).toBe(snapA1.model);
    expect(countRerenderedMemoRows(snapB.visible, snapA2.visible, 'bound:ws-1:hub-1', 'bound:ws-1:hub-0')).toBe(2);

    // Opening untitled session C (hub-2) and discovering its promptTitle updates hydratedSessions & titleMap
    let notified = 0;
    const unsub = subscribePromptTitleVersion(() => { notified += 1; });
    setCachedRemoteSessionEvents('ws-1', 'hub-2', [userPromptEvent(1, 'ws-1', 'Fix WebSocket reconnect')], 1);
    unsub();
    expect(notified).toBe(1);

    const snapC = evaluatePipeline({ runnerId: 'ws-1', hubSessionId: 'hub-2' });
    expect(hydratedRebuilds).toBe(2);
    expect(snapC.hydratedSessions).not.toBe(snapA2.hydratedSessions);
    expect(snapC.sessionTitleMap.get('ws-1::hub-2')).toBe('Fix WebSocket reconnect');
    expect(snapC.remote.items.find((it) => it.hubSessionId === 'hub-2')?.title).toBe('Fix WebSocket reconnect');
  });

  it('wires usePromptTitleVersion into useAgentHubStore and keeps SidebarSessionRow memoized', () => {
    expect((SidebarSessionRow as unknown as { $$typeof?: symbol }).$$typeof).toBe(Symbol.for('react.memo'));
    const storeSrc = readFileSync(resolve(import.meta.dirname, '../src/state/useAgentHubStore.ts'), 'utf8');
    expect(storeSrc).not.toContain('activePromptTitle');
    expect(storeSrc).toContain('usePromptTitleVersion()');
    const memoBlock = storeSrc.slice(
      storeSrc.indexOf('const hydratedSessions = useMemo('),
      storeSrc.indexOf('preloader.update('),
    );
    expect(memoBlock).toContain('promptTitleVersion');
  });
});
