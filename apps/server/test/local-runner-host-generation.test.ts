/**
 * Behavioral regression tests for runner host-generation mapping and generation-fenced
 * session deduplication (`local-runner-host-generation.test.ts`).
 * Author: Tanner
 */
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { LocalOsmatRunnerDirectClient } from '../src/local-runner-direct.js';
import { mergeDedupedRemoteSessions } from '../src/local-runner-merge.js';
import { buildRunnerHostGenerationMap } from '../src/local-runner-session-dedup.js';

const JSON_HEADERS = { 'Content-Type': 'application/json' };
const serversToClose: Array<ReturnType<typeof createServer>> = [];

afterEach(async () => {
  while (serversToClose.length > 0) {
    const server = serversToClose.pop()!;
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

async function startMockRunner(
  handler: (url: URL) => { status: number; body: Record<string, unknown> },
): Promise<number> {
  const server = createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    const result = handler(url);
    res.writeHead(result.status, JSON_HEADERS);
    res.end(JSON.stringify(result.body));
  });
  serversToClose.push(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  return (server.address() as AddressInfo).port;
}

function createDirectClient(port: number, deviceId: string, hostGeneration: string): LocalOsmatRunnerDirectClient {
  return new LocalOsmatRunnerDirectClient({
    runnerSidecar: {
      getStatus: async () => ({
        running: true,
        port,
        deviceId,
        hostGeneration,
        deviceName: 'Local Workstation',
      }),
      getLocalWebToken: () => '',
      getCandidateLocalWebTokens: () => [],
    } as unknown as ConstructorParameters<typeof LocalOsmatRunnerDirectClient>[0]['runnerSidecar'],
    productStore: {} as ConstructorParameters<typeof LocalOsmatRunnerDirectClient>[0]['productStore'],
  });
}

describe('buildRunnerHostGenerationMap', () => {
  it('maps runner_id and fallback id to trimmed top-level or hello.host_generation', () => {
    const map = buildRunnerHostGenerationMap([
      { runner_id: '  dev_top  ', host_generation: ' gen-top-2 ', hello: { host_generation: 'gen-hello-1' } },
      { id: 'dev_hello', host_generation: '   ', hello: { host_generation: ' gen-hello-3 ' } },
      { runner_id: '', id: 'dev_fallback_id', hello: { host_generation: 'gen-fb-1' } },
      { runner_id: 'dev_blank_gen', host_generation: '  ', hello: { host_generation: '' } },
      { runner_id: '   ', host_generation: 'gen-ignored' },
    ]);

    expect(map.size).toBe(3);
    expect(map.get('dev_top')).toBe('gen-top-2');
    expect(map.get('dev_hello')).toBe('gen-hello-3');
    expect(map.get('dev_fallback_id')).toBe('gen-fb-1');
    expect(map.has('dev_blank_gen')).toBe(false);
  });
});

describe('mergeDedupedRemoteSessions host_generation fencing', () => {
  it('prevents same-hub dead-generation cloud running rows from overwriting restarted local idle bindings', () => {
    const cloudSessions = [
      {
        runner_id: 'dev_local',
        hub_session_id: 'hub-same-1',
        provider_session_id: 'codex-thread-same',
        provider: 'codex',
        gateway_history: true,
        online: true,
        host_generation: 'gen-1',
        control_connected: true,
        execution_state: 'running',
        desktop_active: true,
        current_turn_id: 'turn-dead-1',
        last_activity_at_ms: 1_700_000_090_000,
        binding: {
          hub_session_id: 'hub-same-1',
          provider_session_id: 'codex-thread-same',
          host_generation: 'gen-1',
          control_connected: true,
          execution_state: 'running',
          desktop_active: true,
          current_turn_id: 'turn-dead-1',
          last_activity_at_ms: 1_700_000_090_000,
        },
      },
    ];
    const localSessions = [
      {
        hub_session_id: 'hub-same-1',
        provider_session_id: 'codex-thread-same',
        provider: 'codex',
        control_connected: false,
        execution_state: 'idle',
        last_activity_at_ms: 1_700_000_010_000,
      },
    ];

    const merged = mergeDedupedRemoteSessions(cloudSessions, 'dev_local', 'gen-2', localSessions, new Map());
    expect(merged).toHaveLength(1);
    expect(merged[0]).toMatchObject({
      hub_session_id: 'hub-same-1',
      gateway_history: true,
      host_generation: 'gen-2',
      execution_state: 'idle',
      control_connected: false,
      desktop_active: false,
      current_turn_id: null,
    });
    expect(merged[0]?.binding).toMatchObject({
      hub_session_id: 'hub-same-1',
      host_generation: 'gen-2',
      execution_state: 'idle',
      control_connected: false,
      desktop_active: false,
      current_turn_id: null,
    });
  });

  it('still protects newer same-generation cloud running rows against older same-hub local idle snapshots', () => {
    const cloudSessions = [
      {
        runner_id: 'dev_local',
        hub_session_id: 'hub-same-gen',
        provider_session_id: 'codex-same-gen',
        provider: 'codex',
        online: true,
        host_generation: 'gen-2',
        control_connected: true,
        execution_state: 'running',
        current_turn_id: 'turn-live',
        last_activity_at_ms: 1_700_000_090_000,
        binding: {
          hub_session_id: 'hub-same-gen',
          provider_session_id: 'codex-same-gen',
          host_generation: 'gen-2',
          control_connected: true,
          execution_state: 'running',
          current_turn_id: 'turn-live',
          last_activity_at_ms: 1_700_000_090_000,
        },
      },
    ];
    const staleLocal = [
      {
        hub_session_id: 'hub-same-gen',
        provider_session_id: 'codex-same-gen',
        provider: 'codex',
        control_connected: false,
        execution_state: 'idle',
        last_activity_at_ms: 1_700_000_010_000,
      },
    ];

    const merged = mergeDedupedRemoteSessions(cloudSessions, 'dev_local', 'gen-2', staleLocal, new Map());
    expect(merged).toHaveLength(1);
    expect(merged[0]).toMatchObject({
      execution_state: 'running',
      control_connected: true,
      current_turn_id: 'turn-live',
      host_generation: 'gen-2',
    });
  });

  it('drops remote workstation dead-generation running bindings in favor of live-generation idle bindings regardless of order', () => {
    const deadRunning = {
      runner_id: 'dev_remote',
      hub_session_id: 'hub-remote-dead',
      provider_session_id: 'codex-remote-1',
      provider: 'codex',
      online: true,
      host_generation: 'gen-remote-1',
      control_connected: true,
      execution_state: 'running',
      current_turn_id: 'turn-dead',
      last_activity_at_ms: 1_700_000_090_000,
      binding: {
        hub_session_id: 'hub-remote-dead',
        provider_session_id: 'codex-remote-1',
        host_generation: 'gen-remote-1',
        control_connected: true,
        execution_state: 'running',
        current_turn_id: 'turn-dead',
        last_activity_at_ms: 1_700_000_090_000,
      },
    };
    const liveIdle = {
      runner_id: 'dev_remote',
      hub_session_id: 'hub-remote-live',
      provider_session_id: 'codex-remote-1',
      provider: 'codex',
      online: true,
      host_generation: 'gen-remote-2',
      control_connected: false,
      execution_state: 'idle',
      current_turn_id: null,
      last_activity_at_ms: 1_700_000_010_000,
      binding: {
        hub_session_id: 'hub-remote-live',
        provider_session_id: 'codex-remote-1',
        host_generation: 'gen-remote-2',
        control_connected: false,
        execution_state: 'idle',
        current_turn_id: null,
        last_activity_at_ms: 1_700_000_010_000,
      },
    };
    const runnerGens = new Map([['dev_remote', 'gen-remote-2']]);

    for (const pair of [[deadRunning, liveIdle], [liveIdle, deadRunning]]) {
      const merged = mergeDedupedRemoteSessions(pair, 'dev_local', 'gen-local-1', [], new Map(), runnerGens);
      expect(merged).toHaveLength(1);
      expect(merged[0]).toMatchObject({
        runner_id: 'dev_remote',
        hub_session_id: 'hub-remote-live',
        host_generation: 'gen-remote-2',
        execution_state: 'idle',
        control_connected: false,
      });
    }
  });

  it('falls back to priority score and recency when remote rows share generation freshness, and merges liveRunnerId into 5-arg callers', () => {
    const runnerGens = new Map([['dev_remote', 'gen-remote-2']]);
    const sameGenRemote = [
      {
        runner_id: 'dev_remote',
        hub_session_id: 'hub-r-idle',
        provider_session_id: 'codex-tie',
        online: true,
        host_generation: 'gen-remote-2',
        control_connected: false,
        execution_state: 'idle',
        last_activity_at_ms: 1_700_000_090_000,
      },
      {
        runner_id: 'dev_remote',
        hub_session_id: 'hub-r-running',
        provider_session_id: 'codex-tie',
        online: true,
        host_generation: 'gen-remote-2',
        control_connected: true,
        execution_state: 'running',
        last_activity_at_ms: 1_700_000_010_000,
      },
    ];
    const remoteMerged = mergeDedupedRemoteSessions(sameGenRemote, 'dev_local', 'gen-local-1', [], new Map(), runnerGens);
    expect(remoteMerged).toHaveLength(1);
    expect(remoteMerged[0]?.hub_session_id).toBe('hub-r-running');

    // 5-argument caller without runnerHostGenerations still fences baseSessions for liveRunnerId
    const localBaseOnly = [
      {
        runner_id: 'dev_local',
        hub_session_id: 'hub-local-dead',
        provider_session_id: 'codex-local-dup',
        online: true,
        host_generation: 'gen-local-1',
        control_connected: true,
        execution_state: 'running',
        last_activity_at_ms: 1_700_000_090_000,
      },
      {
        runner_id: 'dev_local',
        hub_session_id: 'hub-local-live',
        provider_session_id: 'codex-local-dup',
        online: true,
        host_generation: 'gen-local-2',
        control_connected: false,
        execution_state: 'idle',
        last_activity_at_ms: 1_700_000_010_000,
      },
    ];
    const fiveArgMerged = mergeDedupedRemoteSessions(localBaseOnly, 'dev_local', 'gen-local-2', [], new Map());
    expect(fiveArgMerged).toHaveLength(1);
    expect(fiveArgMerged[0]?.hub_session_id).toBe('hub-local-live');
    expect(fiveArgMerged[0]?.host_generation).toBe('gen-local-2');
  });

  it('preserves explicit trimmed binding.host_generation on matched local merges and falls back to liveHostGen only when blank', () => {
    const cloudSessions = [
      {
        runner_id: 'dev_local',
        hub_session_id: 'hub-explicit',
        provider_session_id: 'codex-explicit',
        provider: 'codex',
        online: true,
        host_generation: 'gen-1',
        control_connected: false,
        execution_state: 'idle',
        last_activity_at_ms: 1_700_000_010_000,
        binding: {
          hub_session_id: 'hub-explicit',
          provider_session_id: 'codex-explicit',
          host_generation: 'gen-1',
          control_connected: false,
          execution_state: 'idle',
          last_activity_at_ms: 1_700_000_010_000,
        },
      },
      {
        runner_id: 'dev_local',
        hub_session_id: 'hub-blank-fallback',
        provider_session_id: 'codex-blank',
        provider: 'codex',
        online: true,
        host_generation: 'gen-1',
        control_connected: false,
        execution_state: 'idle',
        last_activity_at_ms: 1_700_000_010_000,
        binding: {
          hub_session_id: 'hub-blank-fallback',
          provider_session_id: 'codex-blank',
          host_generation: 'gen-1',
          control_connected: false,
          execution_state: 'idle',
          last_activity_at_ms: 1_700_000_010_000,
        },
      },
    ];
    const liveSessions = [
      {
        hub_session_id: 'hub-explicit',
        provider_session_id: 'codex-explicit',
        provider: 'codex',
        host_generation: '  gen-explicit-custom  ',
        control_connected: false,
        execution_state: 'idle',
        last_activity_at_ms: 1_700_000_050_000,
      },
      {
        hub_session_id: 'hub-blank-fallback',
        provider_session_id: 'codex-blank',
        provider: 'codex',
        host_generation: '   ',
        control_connected: false,
        execution_state: 'idle',
        last_activity_at_ms: 1_700_000_050_000,
      },
    ];

    const merged = mergeDedupedRemoteSessions(cloudSessions, 'dev_local', 'gen-live-2', liveSessions, new Map());
    const explicitRow = merged.find((s) => s.hub_session_id === 'hub-explicit');
    const fallbackRow = merged.find((s) => s.hub_session_id === 'hub-blank-fallback');

    expect(explicitRow?.host_generation).toBe('gen-explicit-custom');
    expect((explicitRow?.binding as Record<string, unknown>)?.host_generation).toBe('gen-explicit-custom');
    expect(fallbackRow?.host_generation).toBe('gen-live-2');
    expect((fallbackRow?.binding as Record<string, unknown>)?.host_generation).toBe('gen-live-2');

    // Blank binding.host_generation + empty liveHostGen preserves existing prev generation
    const emptyLive = mergeDedupedRemoteSessions([cloudSessions[1]!], 'dev_local', '', [liveSessions[1]!], new Map());
    expect(emptyLive[0]?.host_generation).toBe('gen-1');
    expect((emptyLive[0]?.binding as Record<string, unknown>)?.host_generation).toBe('gen-1');
  });
});

describe('enrichRemoteSessionsResponse runner host_generation map wiring', () => {
  it('passes baseRunners host generations into mergeDedupedRemoteSessions to drop dead-generation remote rows', async () => {
    const localRunnerId = 'dev_local_wired';
    const port = await startMockRunner((url) => {
      if (url.pathname === '/api/status') {
        return { status: 200, body: { result: { host_generation: 'gen-local-2', workspaces: [] } } };
      }
      if (url.pathname === '/api/snapshot') {
        return {
          status: 200,
          body: {
            cursor: 5,
            sessions: [
              {
                hub_session_id: 'hub-local-same',
                provider_session_id: 'codex-local-1',
                provider: 'codex',
                execution_state: 'idle',
                control_connected: false,
                last_activity_at_ms: 1_700_000_010_000,
              },
            ],
            pending_approvals: [],
            pending_questions: [],
          },
        };
      }
      return { status: 404, body: { error: 'not_found' } };
    });

    const client = createDirectClient(port, localRunnerId, 'gen-local-2');
    const enriched = await client.enrichRemoteSessionsResponse(200, {
      ok: true,
      cursor: 10,
      runners: [
        { runner_id: localRunnerId, online: true, hello: { host_generation: 'gen-local-1' } },
        { runner_id: 'dev_remote_wired', online: true, hello: { host_generation: 'gen-remote-2' } },
      ],
      sessions: [
        {
          runner_id: localRunnerId,
          hub_session_id: 'hub-local-same',
          provider_session_id: 'codex-local-1',
          provider: 'codex',
          online: true,
          host_generation: 'gen-local-1',
          control_connected: true,
          execution_state: 'running',
          current_turn_id: 'turn-dead-local',
          last_activity_at_ms: 1_700_000_090_000,
          binding: {
            hub_session_id: 'hub-local-same',
            provider_session_id: 'codex-local-1',
            host_generation: 'gen-local-1',
            control_connected: true,
            execution_state: 'running',
            current_turn_id: 'turn-dead-local',
            last_activity_at_ms: 1_700_000_090_000,
          },
        },
        {
          runner_id: 'dev_remote_wired',
          hub_session_id: 'hub-remote-dead',
          provider_session_id: 'codex-remote-restarted',
          provider: 'codex',
          online: true,
          host_generation: 'gen-remote-1',
          control_connected: true,
          execution_state: 'running',
          last_activity_at_ms: 1_700_000_090_000,
          binding: {
            hub_session_id: 'hub-remote-dead',
            provider_session_id: 'codex-remote-restarted',
            host_generation: 'gen-remote-1',
            control_connected: true,
            execution_state: 'running',
            last_activity_at_ms: 1_700_000_090_000,
          },
        },
        {
          runner_id: 'dev_remote_wired',
          hub_session_id: 'hub-remote-live',
          provider_session_id: 'codex-remote-restarted',
          provider: 'codex',
          online: true,
          host_generation: 'gen-remote-2',
          control_connected: false,
          execution_state: 'idle',
          last_activity_at_ms: 1_700_000_010_000,
          binding: {
            hub_session_id: 'hub-remote-live',
            provider_session_id: 'codex-remote-restarted',
            host_generation: 'gen-remote-2',
            control_connected: false,
            execution_state: 'idle',
            last_activity_at_ms: 1_700_000_010_000,
          },
        },
      ],
    });

    expect(enriched.status).toBe(200);
    const sessions = enriched.body.sessions as Array<Record<string, unknown>>;
    expect(sessions).toHaveLength(2);
    const localRow = sessions.find((s) => s.runner_id === localRunnerId);
    const remoteRow = sessions.find((s) => s.runner_id === 'dev_remote_wired');
    expect(localRow).toMatchObject({
      hub_session_id: 'hub-local-same',
      host_generation: 'gen-local-2',
      execution_state: 'idle',
      control_connected: false,
      current_turn_id: null,
    });
    expect(remoteRow).toMatchObject({
      hub_session_id: 'hub-remote-live',
      host_generation: 'gen-remote-2',
      execution_state: 'idle',
      control_connected: false,
    });
  });
});
