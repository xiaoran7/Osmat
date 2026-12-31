/**
 * Regression tests for workstation message search failure classification
 * (per-session skip vs global pause and mid-batch offline/cache/scope guards).
 * Author: Tanner
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { RemoteEventEnvelope, RemoteRunnerInfo, RemoteSessionInfo } from '../src/lib/agenthubRemoteClient';
import { readSyncedTranscript, searchWorkstationBatch } from '../src/lib/searchSyncedMessages';
import { clearCachedRemoteSessionEvents } from '../src/state/agentHubPreload';
import type { AgentHubGlobalStore } from '../src/state/useAgentHubStore';

const RUNNER_ID = 'desk-search';
const WORKSPACE = 'ws-search';

const runner: RemoteRunnerInfo = {
  id: RUNNER_ID,
  deviceName: 'Workstation',
  online: true,
  hostGeneration: 'gen-1',
  universalPreview: true,
  hasFullDiscovery: true,
  workspaces: [WORKSPACE],
  workspaceLabels: {},
  remoteFsSupported: true,
  candidates: [],
};

function makeSession(hubSessionId: string, providerSessionId: string): RemoteSessionInfo {
  return {
    runnerId: RUNNER_ID,
    hubSessionId,
    providerSessionId,
    agent: 'codex',
    title: hubSessionId,
    workspacePath: WORKSPACE,
    hostGeneration: 'gen-1',
    executionState: 'idle',
    controlConnected: true,
    lastActivityAtMs: 1_000,
  };
}

function makeDetailResponse(
  session: RemoteSessionInfo,
  bindingOverrides: Partial<{ hub_session_id: string; host_generation: string; provider_session_id: string }> = {},
) {
  return {
    runner_id: session.runnerId,
    hub_session_id: session.hubSessionId,
    provider: session.agent,
    cursor: 100,
    replay_epoch: 'epoch-1',
    commands: [],
    binding: {
      hub_session_id: bindingOverrides.hub_session_id ?? session.hubSessionId,
      host_generation: bindingOverrides.host_generation ?? session.hostGeneration,
      provider_session_id: bindingOverrides.provider_session_id ?? session.providerSessionId,
      execution_state: 'idle',
    },
  };
}

function makeMessageEvent(session: RemoteSessionInfo, cursor: number, text: string): RemoteEventEnvelope {
  return {
    runner_id: session.runnerId,
    hub_session_id: session.hubSessionId,
    cursor,
    payload: {
      event: {
        kind: 'item/completed',
        raw: {
          method: 'item/completed',
          params: {
            turnId: `turn-${cursor}`,
            item: { id: `msg-${cursor}`, type: 'agentMessage', text },
          },
        },
      },
    },
  } as unknown as RemoteEventEnvelope;
}

function makeHub(
  sessions: RemoteSessionInfo[],
  overrides: Partial<AgentHubGlobalStore> = {},
): AgentHubGlobalStore {
  return {
    sessions,
    runners: [runner],
    browserOnline: true,
    lastSyncedAt: 1,
    fromCache: false,
    endpointKey: 'ep-1',
    draftScope: { account: 'acct-1' },
    ...overrides,
  } as AgentHubGlobalStore;
}

describe('workstation message search failure classification', () => {
  beforeEach(() => {
    clearCachedRemoteSessionEvents();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    clearCachedRemoteSessionEvents();
  });

  it.each([404, 410])('skips per-session HTTP %i and returns hit from the next target', async (status) => {
    const missing = makeSession('hub-missing', 'native-missing');
    const healthy = makeSession('hub-healthy', 'native-healthy');
    const hub = makeHub([missing, healthy]);

    const fetcher = vi.fn(async (input: string | URL) => {
      const url = new URL(String(input), 'https://osmat.test');
      if (url.pathname.endsWith(`/${missing.hubSessionId}`) || url.searchParams.get('hub') === missing.hubSessionId) {
        return Response.json({ error: 'session_not_found' }, { status });
      }
      if (url.pathname.endsWith(`/${healthy.hubSessionId}`)) {
        return Response.json(makeDetailResponse(healthy));
      }
      return Response.json({
        cursor: 100,
        has_more: false,
        events: [makeMessageEvent(healthy, 100, 'Found Needle in healthy session')],
      });
    });
    vi.stubGlobal('fetch', fetcher);

    const result = await searchWorkstationBatch(hub, [missing, healthy], 'needle', new AbortController().signal);
    expect(result).toEqual({
      checked: 2,
      hits: [{
        session: healthy,
        snippet: 'Found Needle in healthy session',
        role: 'assistant',
        matchCount: 1,
        matches: [{ itemId: 'msg-100', role: 'assistant', snippet: 'Found Needle in healthy session' }],
      }],
    });
  });

  it.each([
    ['hub_session_id', { hub_session_id: 'hub-rebound' }],
    ['host_generation', { host_generation: 'gen-2' }],
    ['provider_session_id', { provider_session_id: 'native-rebound' }],
  ])('skips per-session binding mismatch (%s) and searches remaining targets', async (_label, bindingOverrides) => {
    const mismatched = makeSession('hub-rebound-src', 'native-src');
    const healthy = makeSession('hub-ok', 'native-ok');
    const hub = makeHub([mismatched, healthy]);

    vi.stubGlobal('fetch', vi.fn(async (input: string | URL) => {
      const url = new URL(String(input), 'https://osmat.test');
      if (url.pathname.endsWith(`/${mismatched.hubSessionId}`)) {
        return Response.json(makeDetailResponse(mismatched, bindingOverrides));
      }
      if (url.searchParams.get('hub') === mismatched.hubSessionId) {
        return Response.json({
          cursor: 100,
          has_more: false,
          events: [makeMessageEvent(mismatched, 100, 'Stale Needle that must not match')],
        });
      }
      if (url.pathname.endsWith(`/${healthy.hubSessionId}`)) {
        return Response.json(makeDetailResponse(healthy));
      }
      return Response.json({
        cursor: 100,
        has_more: false,
        events: [makeMessageEvent(healthy, 100, 'Valid Needle after mismatch')],
      });
    }));

    const signal = new AbortController().signal;
    expect(await readSyncedTranscript(hub, mismatched, signal)).toBeUndefined();

    const result = await searchWorkstationBatch(hub, [mismatched, healthy], 'needle', signal);
    expect(result).toEqual({
      checked: 2,
      hits: [{
        session: healthy,
        snippet: 'Valid Needle after mismatch',
        role: 'assistant',
        matchCount: 1,
        matches: [{ itemId: 'msg-100', role: 'assistant', snippet: 'Valid Needle after mismatch' }],
      }],
    });
  });

  it('skips unavailable local snapshots and continues to the next session', async () => {
    const snapshotMissing = makeSession('hub-snap-missing', 'native-snap-missing');
    const healthy = makeSession('hub-snap-ok', 'native-snap-ok');
    const hub = makeHub([snapshotMissing, healthy]);

    vi.stubGlobal('fetch', vi.fn(async (input: string | URL) => {
      const url = new URL(String(input), 'https://osmat.test');
      if (url.pathname.endsWith(`/${snapshotMissing.hubSessionId}`)) {
        return Response.json(makeDetailResponse(snapshotMissing));
      }
      if (url.searchParams.get('hub') === snapshotMissing.hubSessionId) {
        if (url.searchParams.get('osmat_snapshot') === '1') {
          return Response.json({ local_direct: true, events: [] });
        }
        return Response.json({ local_direct: true, snapshot_required: true, events: [] });
      }
      if (url.pathname.endsWith(`/${healthy.hubSessionId}`)) {
        return Response.json(makeDetailResponse(healthy));
      }
      return Response.json({
        cursor: 100,
        has_more: false,
        events: [makeMessageEvent(healthy, 100, 'Needle after missing snapshot')],
      });
    }));

    const result = await searchWorkstationBatch(hub, [snapshotMissing, healthy], 'needle', new AbortController().signal);
    expect(result).toEqual({
      checked: 2,
      hits: [{
        session: healthy,
        snippet: 'Needle after missing snapshot',
        role: 'assistant',
        matchCount: 1,
        matches: [{ itemId: 'msg-100', role: 'assistant', snippet: 'Needle after missing snapshot' }],
      }],
    });
  });

  it.each([
    { label: 'HTTP 401', status: 401, headers: undefined },
    { label: 'HTTP 403', status: 403, headers: undefined },
    { label: 'HTTP 408', status: 408, headers: undefined },
    { label: 'HTTP 499', status: 499, headers: undefined },
    { label: 'HTTP 429 with Retry-After', status: 429, headers: { 'Retry-After': '10' } },
    { label: 'HTTP 429 headerless', status: 429, headers: undefined },
    { label: 'HTTP 502', status: 502, headers: undefined },
    { label: 'network error (status 0)', status: 0, headers: undefined },
  ])('pauses immediately without advancing checked on $label', async ({ status, headers }) => {
    const first = makeSession('hub-first', 'native-first');
    const second = makeSession('hub-second', 'native-second');
    const hub = makeHub([first, second]);
    const requestedHubs: string[] = [];

    const fetcher = vi.fn(async (input: string | URL) => {
      const url = new URL(String(input), 'https://osmat.test');
      const targetHub = url.searchParams.get('hub') ?? url.pathname.split('/').pop() ?? '';
      requestedHubs.push(targetHub);
      if (status === 0) throw new TypeError('Failed to fetch');
      return Response.json({ error: `err-${status}` }, { status, headers });
    });
    vi.stubGlobal('fetch', fetcher);

    const result = await searchWorkstationBatch(hub, [first, second], 'needle', new AbortController().signal);
    expect(result).toEqual({ checked: 0, hits: [] });
    expect(requestedHubs.every(id => id === first.hubSessionId)).toBe(true);
    expect(requestedHubs).not.toContain(second.hubSessionId);
  });

  it.each([401, 429, 503])('keeps the target for retry when the required local snapshot returns HTTP %i', async status => {
    const session = makeSession('hub-snapshot', 'native-snapshot');
    vi.stubGlobal('fetch', vi.fn(async (input: string | URL) => {
      const url = new URL(String(input), 'https://osmat.test');
      if (url.pathname.endsWith(`/${session.hubSessionId}`)) return Response.json(makeDetailResponse(session));
      if (url.searchParams.has('osmat_snapshot')) return Response.json({ error: 'unavailable' }, { status });
      return Response.json({ local_direct: true, snapshot_required: true, events: [] });
    }));
    const result = await searchWorkstationBatch(makeHub([session]), [session], 'needle', new AbortController().signal);
    expect(result).toEqual({ checked: 0, hits: [] });
  });

  it('stops immediately on a rate-limited local preview instead of issuing a fallback request', async () => {
    const session = makeSession('hub-local', 'native-local');
    const hub = makeHub([session], { runners: [{ ...runner, localDirect: true }] });
    const fetcher = vi.fn(async () => Response.json({ error: 'rate_limited' }, { status: 429 }));
    vi.stubGlobal('fetch', fetcher);
    expect(await searchWorkstationBatch(hub, [session], 'needle', new AbortController().signal))
      .toEqual({ checked: 0, hits: [] });
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it('does not count an HTML gateway error page as a successful search', async () => {
    const session = makeSession('hub-html', 'native-html');
    vi.stubGlobal('fetch', vi.fn(async () => new Response('<html>unavailable</html>', {
      headers: { 'content-type': 'text/html' },
    })));
    const result = await searchWorkstationBatch(makeHub([session]), [session], 'needle', new AbortController().signal);
    expect(result).toEqual({ checked: 0, hits: [] });
  });

  it.each([
    { label: 'browserOnline: false', nextPatch: { browserOnline: false } },
    { label: 'fromCache: true', nextPatch: { fromCache: true } },
    { label: 'endpointKey changed', nextPatch: { endpointKey: 'ep-2' } },
    { label: 'draftScope.account changed', nextPatch: { draftScope: { account: 'acct-2' } } },
  ])('pauses mid-batch via latest() when $label after first target without dropping remaining targets', async ({ nextPatch }) => {
    const first = makeSession('hub-1', 'native-1');
    const second = makeSession('hub-2', 'native-2');
    const third = makeSession('hub-3', 'native-3');
    const initialHub = makeHub([first, second, third]);
    let liveHub: AgentHubGlobalStore = initialHub;
    const requestedHubs: string[] = [];

    vi.stubGlobal('fetch', vi.fn(async (input: string | URL) => {
      const url = new URL(String(input), 'https://osmat.test');
      const targetHub = url.searchParams.get('hub') ?? url.pathname.split('/').pop() ?? '';
      requestedHubs.push(targetHub);
      if (url.pathname.endsWith(`/${first.hubSessionId}`)) {
        return Response.json(makeDetailResponse(first));
      }
      liveHub = makeHub([first, second, third], nextPatch);
      return Response.json({
        cursor: 100,
        has_more: false,
        events: [makeMessageEvent(first, 100, 'no match here')],
      });
    }));

    const result = await searchWorkstationBatch(
      initialHub,
      [first, second, third],
      'needle',
      new AbortController().signal,
      () => liveHub,
    );
    expect(result).toEqual({ checked: 1, hits: [] });
    expect(requestedHubs.every(id => id === first.hubSessionId)).toBe(true);
    expect(requestedHubs).not.toContain(second.hubSessionId);
  });
});
