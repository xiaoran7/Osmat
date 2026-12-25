/**
 * Regression tests for server-side local live and merged session envelope normalization
 * (`local-runner-direct.ts` & `local-runner-merge.ts`).
 * Author: Tanner
 */
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { LocalOsmatRunnerDirectClient } from '../src/local-runner-direct.js';
import {
  buildLocalSessionEnvelope,
  buildWorkspacePathToIdMap,
  mergeDedupedRemoteSessions,
} from '../src/local-runner-merge.js';

const JSON_HEADERS = { 'Content-Type': 'application/json' };

describe('local live and merged session envelope normalization', () => {
  const servers: Array<ReturnType<typeof createServer>> = [];

  afterEach(async () => {
    await Promise.all(
      servers.splice(0).map(
        (srv) =>
          new Promise<void>((resolve) => {
            srv.close(() => resolve());
          }),
      ),
    );
  });

  async function startMockRunner(
    handler: (url: URL) => { status: number; body: unknown },
  ): Promise<number> {
    const srv = createServer((req, res) => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      const out = handler(url);
      res.writeHead(out.status, JSON_HEADERS);
      res.end(JSON.stringify(out.body));
    });
    servers.push(srv);
    await new Promise<void>((done) => srv.listen(0, '127.0.0.1', () => done()));
    return (srv.address() as AddressInfo).port;
  }

  function createClient(port: number, runnerId: string, hostGeneration = 'gen-live-1') {
    return new LocalOsmatRunnerDirectClient({
      runnerSidecar: {
        getStatus: async () => ({
          running: true,
          port,
          deviceId: runnerId,
          deviceName: 'Local Workstation',
          hostGeneration,
        }),
        getCandidateLocalWebTokens: () => [],
      } as unknown as ConstructorParameters<typeof LocalOsmatRunnerDirectClient>[0]['runnerSidecar'],
      productStore: {} as ConstructorParameters<typeof LocalOsmatRunnerDirectClient>[0]['productStore'],
    });
  }

  it('hoists top-level desktop_active, last_activity_at_ms, and mapped workspace_path in live mode without deduplicating multi-binding threads', async () => {
    const runnerId = 'runner_live_env';
    const wsId = 'ws-osmat-0123456789abcdef';
    const sharedThreadId = '01950000-0000-7000-8000-000000000901';
    const controlledThreadId = '01950000-0000-7000-8000-000000000902';

    const port = await startMockRunner((url) => {
      if (url.pathname === '/api/status') {
        return { status: 200, body: { result: { host_generation: 'gen-live-1', workspaces: ['D:/work/osmat'] } } };
      }
      if (url.pathname === '/api/snapshot') {
        return {
          status: 200,
          body: {
            cursor: 42,
            sessions: [
              {
                hub_session_id: 'hub-preview-idle',
                provider_session_id: sharedThreadId,
                provider: 'codex',
                workspace_path: '\\\\?\\D:\\work\\osmat',
                execution_state: 'unknown',
                control_connected: false,
                desktop_active: false,
                last_activity_at_ms: 1_700_000_040_000,
              },
              {
                hub_session_id: 'hub-desktop-busy',
                provider_session_id: sharedThreadId,
                provider: 'codex',
                workspace_path: 'D:/work/osmat',
                execution_state: 'running',
                control_connected: false,
                desktop_active: true,
                last_activity_at_ms: 1_700_000_050_000,
              },
              {
                hub_session_id: 'hub-controlled',
                provider_session_id: controlledThreadId,
                provider: 'codex',
                workspace_path: 'D:/work/osmat',
                execution_state: 'running',
                control_connected: true,
                desktop_active: true,
                last_activity_at_ms: 0,
              },
            ],
            pending_approvals: [],
            pending_questions: [],
          },
        };
      }
      if (url.pathname === '/api/discover') {
        return { status: 200, body: { result: { candidates: [], available_agents: [] } } };
      }
      if (url.pathname === '/api/models') {
        return { status: 200, body: { result: { agents: {} } } };
      }
      return { status: 404, body: { error: 'not_found' } };
    });

    const client = createClient(port, runnerId);
    // Prime cachedPathToWsId from Cloud workspace_labels
    await client.enrichRemoteSessionsResponse(200, {
      ok: true,
      cursor: 1,
      runners: [{
        runner_id: runnerId,
        online: true,
        hello: {
          workspaces: [wsId],
          workspace_labels: { [wsId]: 'D:/work/osmat' },
        },
      }],
      sessions: [],
    });

    const liveRes = await client.enrichRemoteSessionsResponse(
      404,
      { ok: false, error: 'local_snapshot_unavailable' },
      'live',
    );
    expect(liveRes.status).toBe(200);
    const sessions = liveRes.body.sessions as Array<Record<string, unknown>>;
    // All 3 bindings preserved (no sidebar deduplication of the 2 bindings sharing sharedThreadId)
    expect(sessions).toHaveLength(3);

    const preview = sessions.find((s) => s.hub_session_id === 'hub-preview-idle')!;
    expect(preview).toMatchObject({
      runner_id: runnerId,
      hub_session_id: 'hub-preview-idle',
      provider: 'codex',
      online: true,
      local_direct: true,
      host_generation: 'gen-live-1',
      workspace_path: wsId,
      execution_state: 'unknown',
      control_connected: false,
      desktop_active: false,
      last_activity_at_ms: 1_700_000_040_000,
    });
    expect(preview.binding).toMatchObject({
      workspace_path: wsId,
      host_generation: 'gen-live-1',
      desktop_active: false,
      last_activity_at_ms: 1_700_000_040_000,
    });

    const busy = sessions.find((s) => s.hub_session_id === 'hub-desktop-busy')!;
    expect(busy).toMatchObject({
      runner_id: runnerId,
      hub_session_id: 'hub-desktop-busy',
      provider: 'codex',
      online: true,
      local_direct: true,
      host_generation: 'gen-live-1',
      workspace_path: wsId,
      execution_state: 'running',
      control_connected: false,
      desktop_active: true,
      last_activity_at_ms: 1_700_000_050_000,
    });
    expect(busy.binding).toMatchObject({
      workspace_path: wsId,
      desktop_active: true,
      last_activity_at_ms: 1_700_000_050_000,
    });

    const controlled = sessions.find((s) => s.hub_session_id === 'hub-controlled')!;
    expect(controlled).toMatchObject({
      runner_id: runnerId,
      hub_session_id: 'hub-controlled',
      control_connected: true,
      desktop_active: false,
      workspace_path: wsId,
    });
    expect(controlled.last_activity_at_ms).toBeUndefined();
    expect((controlled.binding as Record<string, unknown>).desktop_active).toBe(false);
  });

  it('hoists top-level last_activity_at_ms on local-only prepended bindings and omits non-positive timestamps', () => {
    const wsId = 'ws-repo-0123456789abcdef';
    const pathToWsId = buildWorkspacePathToIdMap({ [wsId]: 'D:/work/repo' });

    const merged = mergeDedupedRemoteSessions(
      [],
      'dev_1',
      'gen-3',
      [
        {
          hub_session_id: 'hub-local-timed',
          provider_session_id: '01950000-0000-7000-8000-000000000911',
          provider: 'codex',
          workspace_path: 'D:/work/repo',
          execution_state: 'idle',
          control_connected: false,
          desktop_active: true,
          last_activity_at_ms: 1_700_000_123_000,
        },
        {
          hub_session_id: 'hub-local-untimed',
          provider_session_id: '01950000-0000-7000-8000-000000000912',
          provider: 'codex',
          workspace_path: 'D:/work/repo',
          execution_state: 'idle',
          control_connected: false,
          last_activity_at_ms: -5,
        },
      ],
      pathToWsId,
    );

    expect(merged).toHaveLength(2);
    const timed = merged.find((s) => s.hub_session_id === 'hub-local-timed')!;
    expect(timed).toMatchObject({
      runner_id: 'dev_1',
      hub_session_id: 'hub-local-timed',
      local_direct: true,
      workspace_path: wsId,
      desktop_active: true,
      last_activity_at_ms: 1_700_000_123_000,
    });
    expect(timed.binding).toMatchObject({
      workspace_path: wsId,
      desktop_active: true,
      last_activity_at_ms: 1_700_000_123_000,
    });

    const untimed = merged.find((s) => s.hub_session_id === 'hub-local-untimed')!;
    expect(untimed.last_activity_at_ms).toBeUndefined();
    expect(untimed.desktop_active).toBeUndefined();
  });

  it('clears stale desktop_active to false on top-level and nested binding when unmatched Cloud sessions reconcile to idle', () => {
    const cloudSessions = [
      {
        runner_id: 'dev_1',
        hub_session_id: 'hub-cloud-gone-nested',
        provider_session_id: 'codex_gone_1',
        provider: 'codex',
        online: true,
        host_generation: 'gen-old',
        execution_state: 'running',
        control_connected: false,
        desktop_active: true,
        current_turn_id: 'turn-1',
        last_activity_at_ms: 1_700_000_030_000,
        binding: {
          hub_session_id: 'hub-cloud-gone-nested',
          provider_session_id: 'codex_gone_1',
          host_generation: 'gen-old',
          execution_state: 'running',
          control_connected: false,
          desktop_active: true,
          current_turn_id: 'turn-1',
        },
      },
      {
        runner_id: 'dev_1',
        hub_session_id: 'hub-cloud-gone-flat',
        provider_session_id: 'codex_gone_2',
        provider: 'codex',
        online: true,
        execution_state: 'running',
        control_connected: false,
        desktop_active: true,
      },
      {
        runner_id: 'dev_2',
        hub_session_id: 'hub-other-runner',
        provider_session_id: 'codex_other',
        provider: 'codex',
        online: true,
        execution_state: 'running',
        control_connected: false,
        desktop_active: true,
        binding: {
          hub_session_id: 'hub-other-runner',
          desktop_active: true,
          execution_state: 'running',
        },
      },
    ];

    const merged = mergeDedupedRemoteSessions(cloudSessions, 'dev_1', 'gen-new', [], new Map());
    expect(merged).toHaveLength(3);

    const goneNested = merged.find((s) => s.hub_session_id === 'hub-cloud-gone-nested')!;
    expect(goneNested.execution_state).toBe('idle');
    expect(goneNested.control_connected).toBe(false);
    expect(goneNested.desktop_active).toBe(false);
    expect(goneNested.current_turn_id).toBeNull();
    expect((goneNested.binding as Record<string, unknown>).desktop_active).toBe(false);
    expect((goneNested.binding as Record<string, unknown>).execution_state).toBe('idle');

    const goneFlat = merged.find((s) => s.hub_session_id === 'hub-cloud-gone-flat')!;
    expect(goneFlat.execution_state).toBe('idle');
    expect(goneFlat.desktop_active).toBe(false);
    expect(goneFlat.binding).toBeUndefined();

    const other = merged.find((s) => s.hub_session_id === 'hub-other-runner')!;
    expect(other.execution_state).toBe('running');
    expect(other.desktop_active).toBe(true);
    expect((other.binding as Record<string, unknown>).desktop_active).toBe(true);
  });

  it('projects canonical fields via buildLocalSessionEnvelope including control_connected override and nested timestamp hoisting', () => {
    const wsId = 'ws-app-0123456789abcdef';
    const pathToWsId = buildWorkspacePathToIdMap({ [wsId]: 'D:/work/app' });

    const env = buildLocalSessionEnvelope(
      '  dev_1  ',
      '  gen-9  ',
      {
        hub_session_id: 'hub-direct-1',
        provider_session_id: 'claude_abc123',
        workspace_path: 'D:/work/app',
        control_connected: true,
        desktop_active: true,
        last_activity_at_ms: 1_700_000_999_000,
      },
      pathToWsId,
    );
    expect(env).toMatchObject({
      runner_id: 'dev_1',
      hub_session_id: 'hub-direct-1',
      provider: 'claude_code',
      online: true,
      local_direct: true,
      host_generation: 'gen-9',
      workspace_path: wsId,
      execution_state: 'idle',
      control_connected: true,
      desktop_active: false,
      last_activity_at_ms: 1_700_000_999_000,
    });
    expect(env.binding).toMatchObject({
      host_generation: 'gen-9',
      workspace_path: wsId,
      desktop_active: false,
      last_activity_at_ms: 1_700_000_999_000,
    });
  });

  it('preserves explicit binding.host_generation across live snapshots and local-only prepends, falling back to snapshot generation only when absent or blank', async () => {
    const runnerId = 'runner_mixed_gen';
    const wsId = 'ws-mixed-0123456789abcdef';
    const pathToWsId = buildWorkspacePathToIdMap({ [wsId]: 'D:/work/mixed' });

    // Unit check: explicit trimmed binding.host_generation wins over snapshot hostGeneration
    const staleUnit = buildLocalSessionEnvelope(
      runnerId,
      'gen-new',
      {
        hub_session_id: 'hub-stale-unit',
        provider_session_id: '01950000-0000-7000-8000-000000000921',
        provider: 'codex',
        host_generation: '  gen-old  ',
        workspace_path: 'D:/work/mixed',
        execution_state: 'running',
        control_connected: true,
      },
      pathToWsId,
    );
    expect(staleUnit.host_generation).toBe('gen-old');
    expect((staleUnit.binding as Record<string, unknown>).host_generation).toBe('gen-old');

    // Unit check: blank binding.host_generation falls back to snapshot hostGeneration
    const blankUnit = buildLocalSessionEnvelope(
      runnerId,
      'gen-new',
      {
        hub_session_id: 'hub-blank-unit',
        provider_session_id: '01950000-0000-7000-8000-000000000922',
        provider: 'codex',
        host_generation: '   ',
        workspace_path: 'D:/work/mixed',
        execution_state: 'idle',
        control_connected: false,
      },
      pathToWsId,
    );
    expect(blankUnit.host_generation).toBe('gen-new');
    expect((blankUnit.binding as Record<string, unknown>).host_generation).toBe('gen-new');

    // Merge local-only prepend check: mixed generations in liveSessions keep stale binding generation
    const merged = mergeDedupedRemoteSessions(
      [],
      runnerId,
      'gen-new',
      [
        {
          hub_session_id: 'hub-prepend-stale',
          provider_session_id: '01950000-0000-7000-8000-000000000923',
          provider: 'codex',
          host_generation: 'gen-old',
          workspace_path: 'D:/work/mixed',
          execution_state: 'running',
          control_connected: true,
        },
        {
          hub_session_id: 'hub-prepend-missing-gen',
          provider_session_id: '01950000-0000-7000-8000-000000000924',
          provider: 'codex',
          workspace_path: 'D:/work/mixed',
          execution_state: 'idle',
          control_connected: false,
        },
      ],
      pathToWsId,
    );
    const mergedStale = merged.find((s) => s.hub_session_id === 'hub-prepend-stale')!;
    expect(mergedStale.host_generation).toBe('gen-old');
    expect((mergedStale.binding as Record<string, unknown>).host_generation).toBe('gen-old');
    const mergedMissing = merged.find((s) => s.hub_session_id === 'hub-prepend-missing-gen')!;
    expect(mergedMissing.host_generation).toBe('gen-new');
    expect((mergedMissing.binding as Record<string, unknown>).host_generation).toBe('gen-new');

    // End-to-end live mode check: runner reports gen-new while an old-generation running binding coexists
    const port = await startMockRunner((url) => {
      if (url.pathname === '/api/status') {
        return { status: 200, body: { result: { host_generation: 'gen-new', workspaces: ['D:/work/mixed'] } } };
      }
      if (url.pathname === '/api/snapshot') {
        return {
          status: 200,
          body: {
            cursor: 55,
            sessions: [
              {
                hub_session_id: 'hub-live-stale',
                provider_session_id: '01950000-0000-7000-8000-000000000925',
                provider: 'codex',
                host_generation: 'gen-old',
                workspace_path: 'D:/work/mixed',
                execution_state: 'running',
                control_connected: true,
                last_activity_at_ms: 1_700_000_200_000,
              },
              {
                hub_session_id: 'hub-live-no-gen',
                provider_session_id: '01950000-0000-7000-8000-000000000926',
                provider: 'codex',
                workspace_path: 'D:/work/mixed',
                execution_state: 'running',
                control_connected: false,
                desktop_active: true,
                last_activity_at_ms: 1_700_000_210_000,
              },
            ],
            pending_approvals: [],
            pending_questions: [],
          },
        };
      }
      if (url.pathname === '/api/discover') {
        return { status: 200, body: { result: { candidates: [], available_agents: [] } } };
      }
      if (url.pathname === '/api/models') {
        return { status: 200, body: { result: { agents: {} } } };
      }
      return { status: 404, body: { error: 'not_found' } };
    });

    const client = createClient(port, runnerId, 'gen-new');
    const liveRes = await client.enrichRemoteSessionsResponse(
      404,
      { ok: false, error: 'local_snapshot_unavailable' },
      'live',
    );
    expect(liveRes.status).toBe(200);
    const runners = liveRes.body.runners as Array<Record<string, unknown>>;
    const runner = runners.find((r) => r.runner_id === runnerId)!;
    expect(runner.host_generation).toBe('gen-new');

    const sessions = liveRes.body.sessions as Array<Record<string, unknown>>;
    const liveStale = sessions.find((s) => s.hub_session_id === 'hub-live-stale')!;
    expect(liveStale.host_generation).toBe('gen-old');
    expect((liveStale.binding as Record<string, unknown>).host_generation).toBe('gen-old');
    expect(liveStale.host_generation).not.toBe(runner.host_generation);

    const liveNoGen = sessions.find((s) => s.hub_session_id === 'hub-live-no-gen')!;
    expect(liveNoGen.host_generation).toBe('gen-new');
    expect((liveNoGen.binding as Record<string, unknown>).host_generation).toBe('gen-new');
  });
});
