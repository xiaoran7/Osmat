/**
 * Regression tests for local-direct Codex occupancy reconciliation,
 * local runner capability projection on existing Cloud runners,
 * and generic provider hint / Codex UUID inference in conversation fallback.
 * Author: Tanner
 */
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { LocalOsmatRunnerDirectClient } from '../src/local-runner-direct.js';
import {
  inferFallbackConversationAgent,
  inferProviderFromBinding,
  mergeDedupedRemoteSessions,
  normalizeLocalSessionBinding,
  normalizeProviderHint,
  normalizeProviderSessionKey,
} from '../src/local-runner-merge.js';

const JSON_HEADERS = { 'Content-Type': 'application/json' };

describe('mergeDedupedRemoteSessions occupancy reconciliation', () => {
  it('clears stale Cloud desktop_active when authoritative local live binding reports control_connected: true (0/20 contradictions)', () => {
    let contradictions = 0;
    for (let i = 0; i < 20; i++) {
      const pid = `01950000-0000-7000-8000-${String(i).padStart(12, '0')}`;
      const hid = `hub-codex-${i}`;
      const merged = mergeDedupedRemoteSessions(
        [{
          runner_id: 'dev_1',
          hub_session_id: hid,
          provider_session_id: pid,
          provider: 'codex',
          online: true,
          desktop_active: true,
          control_connected: false,
          execution_state: 'running',
          last_activity_at_ms: 1_700_000_010_000 + i,
          binding: {
            hub_session_id: hid,
            provider_session_id: pid,
            desktop_active: true,
            control_connected: false,
            execution_state: 'running',
            last_activity_at_ms: 1_700_000_010_000 + i,
          },
        }],
        'dev_1',
        'gen-2',
        [{
          hub_session_id: hid,
          provider_session_id: pid,
          provider: 'codex',
          control_connected: true,
          execution_state: 'idle',
          last_activity_at_ms: 1_700_000_020_000 + i,
        }],
        new Map(),
      );
      expect(merged).toHaveLength(1);
      const row = merged[0]!;
      const binding = row.binding as Record<string, unknown>;
      expect(row.control_connected).toBe(true);
      expect(row.desktop_active).toBe(false);
      expect(binding.control_connected).toBe(true);
      expect(binding.desktop_active).toBe(false);
      if (row.control_connected === true && (row.desktop_active === true || binding.desktop_active === true)) {
        contradictions += 1;
      }
    }
    expect(contradictions).toBe(0);
  });

  it('clears stale Cloud desktop_active when local live binding explicitly provides desktop_active: false', () => {
    const merged = mergeDedupedRemoteSessions(
      [{
        runner_id: 'dev_1',
        hub_session_id: 'hub-released',
        provider_session_id: '01950000-0000-7000-8000-000000000101',
        provider: 'codex',
        online: true,
        desktop_active: true,
        control_connected: false,
        execution_state: 'running',
        last_activity_at_ms: 1_700_000_010_000,
        binding: {
          hub_session_id: 'hub-released',
          provider_session_id: '01950000-0000-7000-8000-000000000101',
          desktop_active: true,
          control_connected: false,
          execution_state: 'running',
          last_activity_at_ms: 1_700_000_010_000,
        },
      }],
      'dev_1',
      'gen-2',
      [{
        hub_session_id: 'hub-released',
        provider_session_id: '01950000-0000-7000-8000-000000000101',
        provider: 'codex',
        control_connected: false,
        desktop_active: false,
        execution_state: 'idle',
        last_activity_at_ms: 1_700_000_020_000,
      }],
      new Map(),
    );
    expect(merged).toHaveLength(1);
    expect(merged[0]?.control_connected).toBe(false);
    expect(merged[0]?.desktop_active).toBe(false);
    expect((merged[0]?.binding as Record<string, unknown>)?.desktop_active).toBe(false);
  });

  it('never preserves desktop_active: true alongside control_connected: true on cross-ID or prepended bindings while keeping unowned desktop_active', () => {
    const crossId = mergeDedupedRemoteSessions(
      [{
        runner_id: 'dev_1',
        hub_session_id: 'hub-cloud-ctrl',
        provider_session_id: '01950000-0000-7000-8000-000000000202',
        provider: 'codex',
        online: true,
        control_connected: true,
        desktop_active: true,
        execution_state: 'running',
        last_activity_at_ms: 1_700_000_050_000,
        binding: {
          hub_session_id: 'hub-cloud-ctrl',
          provider_session_id: '01950000-0000-7000-8000-000000000202',
          control_connected: true,
          desktop_active: true,
          execution_state: 'running',
          last_activity_at_ms: 1_700_000_050_000,
        },
      }],
      'dev_1',
      'gen-2',
      [
        {
          hub_session_id: 'hub-local-preview',
          provider_session_id: '01950000-0000-7000-8000-000000000202',
          provider: 'codex',
          control_connected: false,
          execution_state: 'idle',
          last_activity_at_ms: 1_700_000_050_000,
        },
        {
          hub_session_id: 'hub-local-prepended-ctrl',
          provider_session_id: '01950000-0000-7000-8000-000000000203',
          provider: 'codex',
          control_connected: true,
          desktop_active: true,
          execution_state: 'running',
        },
        {
          hub_session_id: 'hub-local-desktop-owned',
          provider_session_id: '01950000-0000-7000-8000-000000000204',
          provider: 'codex',
          control_connected: false,
          desktop_active: true,
          execution_state: 'running',
        },
      ],
      new Map(),
    );

    const cloudCtrl = crossId.find((s) => s.hub_session_id === 'hub-cloud-ctrl')!;
    expect(cloudCtrl.control_connected).toBe(true);
    expect(cloudCtrl.desktop_active).toBe(false);
    expect((cloudCtrl.binding as Record<string, unknown>).desktop_active).toBe(false);

    const prependedCtrl = crossId.find((s) => s.hub_session_id === 'hub-local-prepended-ctrl')!;
    expect(prependedCtrl.control_connected).toBe(true);
    expect(prependedCtrl.desktop_active).toBe(false);
    expect((prependedCtrl.binding as Record<string, unknown>).desktop_active).toBe(false);

    const desktopOwned = crossId.find((s) => s.hub_session_id === 'hub-local-desktop-owned')!;
    expect(desktopOwned.control_connected).toBe(false);
    expect(desktopOwned.desktop_active).toBe(true);
    expect((desktopOwned.binding as Record<string, unknown>).desktop_active).toBe(true);
  });

  it('preserves prior host_generation on unmatched cloud sessions after runner restart (0/20 forged generations)', () => {
    let forged = 0;
    for (let i = 0; i < 20; i++) {
      const hid = `hub-unmatched-${i}`;
      const pid = `01950000-0000-7000-8000-${String(1000 + i).padStart(12, '0')}`;
      const merged = mergeDedupedRemoteSessions(
        [{
          runner_id: 'dev_1',
          hub_session_id: hid,
          provider_session_id: pid,
          provider: 'codex',
          host_generation: 'gen-old-1',
          online: true,
          control_connected: true,
          desktop_active: true,
          execution_state: 'running',
          current_turn_id: `turn-old-${i}`,
          binding: {
            hub_session_id: hid,
            provider_session_id: pid,
            host_generation: 'gen-old-1',
            control_connected: true,
            desktop_active: true,
            execution_state: 'running',
            current_turn_id: `turn-old-${i}`,
          },
        }],
        'dev_1',
        'gen-live-2',
        [],
        new Map(),
      );
      expect(merged).toHaveLength(1);
      const row = merged[0]!;
      const binding = row.binding as Record<string, unknown>;
      if (row.host_generation === 'gen-live-2' || binding.host_generation === 'gen-live-2') {
        forged += 1;
      }
      expect(row.host_generation).toBe('gen-old-1');
      expect(binding.host_generation).toBe('gen-old-1');
      expect(row.execution_state).toBe('idle');
      expect(row.control_connected).toBe(false);
      expect(row.desktop_active).toBe(false);
      expect(row.current_turn_id).toBeNull();
      expect(binding.execution_state).toBe('idle');
      expect(binding.control_connected).toBe(false);
      expect(binding.desktop_active).toBe(false);
      expect(binding.current_turn_id).toBeNull();
    }
    expect(forged).toBe(0);
  });

  it('clears stale current_turn_id on sameHubId idle/terminal transitions while preserving running and stale snapshots (0/20 leaks)', () => {
    const idleOrTerminalStates = ['idle', 'completed', 'done', 'failed', 'interrupted', 'stopped', 'cancelled'];
    let leaked = 0;
    for (let i = 0; i < 20; i++) {
      const hid = `hub-same-${i}`;
      const pid = `01950000-0000-7000-8000-${String(2000 + i).padStart(12, '0')}`;
      const nextState = idleOrTerminalStates[i % idleOrTerminalStates.length]!;
      const merged = mergeDedupedRemoteSessions(
        [{
          runner_id: 'dev_1',
          hub_session_id: hid,
          provider_session_id: pid,
          provider: 'codex',
          online: true,
          control_connected: true,
          execution_state: 'running',
          current_turn_id: `turn-stale-${i}`,
          last_activity_at_ms: 1_700_000_010_000 + i,
          binding: {
            hub_session_id: hid,
            provider_session_id: pid,
            control_connected: true,
            execution_state: 'running',
            current_turn_id: `turn-stale-${i}`,
            last_activity_at_ms: 1_700_000_010_000 + i,
          },
        }],
        'dev_1',
        'gen-live-2',
        [{
          hub_session_id: hid,
          provider_session_id: pid,
          provider: 'codex',
          control_connected: true,
          execution_state: nextState,
          last_activity_at_ms: 1_700_000_020_000 + i,
        }],
        new Map(),
      );
      const row = merged[0]!;
      const binding = row.binding as Record<string, unknown>;
      if (row.current_turn_id !== null || binding.current_turn_id !== null) {
        leaked += 1;
      }
      expect(row.execution_state).toBe(nextState);
      expect(row.current_turn_id).toBeNull();
      expect(binding.current_turn_id).toBeNull();
    }
    expect(leaked).toBe(0);

    // Stale local idle snapshot (older timestamp) must NOT clear a fresher running turn_id.
    const staleMerged = mergeDedupedRemoteSessions(
      [{
        runner_id: 'dev_1',
        hub_session_id: 'hub-stale-keep',
        provider_session_id: '01950000-0000-7000-8000-000000009901',
        provider: 'codex',
        online: true,
        control_connected: true,
        execution_state: 'running',
        current_turn_id: 'turn-fresh',
        last_activity_at_ms: 2_000_000,
        binding: {
          hub_session_id: 'hub-stale-keep',
          provider_session_id: '01950000-0000-7000-8000-000000009901',
          control_connected: true,
          execution_state: 'running',
          current_turn_id: 'turn-fresh',
          last_activity_at_ms: 2_000_000,
        },
      }],
      'dev_1',
      'gen-live-2',
      [{
        hub_session_id: 'hub-stale-keep',
        provider_session_id: '01950000-0000-7000-8000-000000009901',
        provider: 'codex',
        control_connected: true,
        execution_state: 'idle',
        last_activity_at_ms: 1_000_000,
      }],
      new Map(),
    );
    expect(staleMerged[0]?.current_turn_id).toBe('turn-fresh');
    expect((staleMerged[0]?.binding as Record<string, unknown>).current_turn_id).toBe('turn-fresh');
  });
});

describe('LocalOsmatRunnerDirectClient capability forwarding and Codex UUID conversation fallback', () => {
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
    handler: (url: URL, req: Parameters<Parameters<typeof createServer>[0]>[0]) => { status: number; body: unknown },
  ): Promise<number> {
    const srv = createServer((req, res) => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      const out = handler(url, req);
      res.writeHead(out.status, JSON_HEADERS);
      res.end(JSON.stringify(out.body));
    });
    servers.push(srv);
    await new Promise<void>((done) => srv.listen(0, '127.0.0.1', () => done()));
    return (srv.address() as AddressInfo).port;
  }

  function createClient(port: number, runnerId: string) {
    return new LocalOsmatRunnerDirectClient({
      runnerSidecar: {
        getStatus: async () => ({
          running: true,
          port,
          deviceId: runnerId,
          deviceName: 'Local Workstation',
          hostGeneration: 'gen-local-1',
        }),
        getCandidateLocalWebTokens: () => [],
      } as unknown as ConstructorParameters<typeof LocalOsmatRunnerDirectClient>[0]['runnerSidecar'],
      productStore: {} as ConstructorParameters<typeof LocalOsmatRunnerDirectClient>[0]['productStore'],
    });
  }

  it('forwards local Codex capabilities onto existingRunnerIdx >= 0 even when Cloud reports false while preserving workspace_labels and gateway_history', async () => {
    const runnerId = 'runner_caps_existing';
    const port = await startMockRunner((url) => {
      if (url.pathname === '/api/status') {
        return { status: 200, body: { result: { host_generation: 'gen-local-1', workspaces: ['D:/work/osmat'] } } };
      }
      if (url.pathname === '/api/snapshot') {
        return {
          status: 200,
          body: {
            cursor: 12,
            sessions: [{
              hub_session_id: 'hub-existing-1',
              provider_session_id: '01950000-0000-7000-8000-000000000301',
              provider: 'codex',
              execution_state: 'idle',
              control_connected: true,
              last_activity_at_ms: 1_700_000_050_000,
            }],
            pending_approvals: [],
            pending_questions: [],
          },
        };
      }
      if (url.pathname === '/api/discover') {
        return {
          status: 200,
          body: {
            result: {
              candidates: [],
              available_agents: [{ id: 'codex', label: 'Codex', available: true }],
              codex_goal: true,
              codex_turn_steer: true,
            },
          },
        };
      }
      if (url.pathname === '/api/models') {
        return { status: 200, body: { result: { agents: {} } } };
      }
      return { status: 404, body: { error: 'not_found' } };
    });

    const client = createClient(port, runnerId);
    const enriched = await client.enrichRemoteSessionsResponse(
      200,
      {
        ok: true,
        cursor: 9,
        runners: [{
          runner_id: runnerId,
          online: true,
          codex_session_control: false,
          session_release: false,
          universal_preview: false,
          connect_initial_prompt: false,
          attach_running: false,
          codex_turn_steer: false,
          hello: {
            host_generation: 'gen-old',
            workspaces: ['ws-osmat-0123456789abcdef'],
            workspace_labels: { 'ws-osmat-0123456789abcdef': 'D:/work/osmat' },
            connect_initial_prompt: false,
            capabilities: {
              codex_session_control: false,
              session_release: false,
              universal_preview: false,
              connect_initial_prompt: false,
              attach_running: false,
            },
          },
        }],
        sessions: [{
          runner_id: runnerId,
          hub_session_id: 'hub-existing-1',
          provider_session_id: '01950000-0000-7000-8000-000000000301',
          provider: 'codex',
          online: true,
          desktop_active: true,
          control_connected: false,
          execution_state: 'running',
          last_activity_at_ms: 1_700_000_010_000,
          binding: {
            hub_session_id: 'hub-existing-1',
            provider_session_id: '01950000-0000-7000-8000-000000000301',
            desktop_active: true,
            control_connected: false,
          },
        }],
      },
      'catalog',
    );

    expect(enriched.status).toBe(200);
    const runner = (enriched.body.runners as Array<Record<string, unknown>>)[0]!;
    expect(runner.codex_session_control).toBe(true);
    expect(runner.session_release).toBe(true);
    expect(runner.universal_preview).toBe(true);
    expect(runner.connect_initial_prompt).toBe(true);
    expect(runner.attach_running).toBe(true);
    expect(runner.codex_turn_steer).toBe(true);

    const hello = runner.hello as Record<string, unknown>;
    expect(hello.workspaces).toEqual(['ws-osmat-0123456789abcdef']);
    expect(hello.workspace_labels).toEqual({ 'ws-osmat-0123456789abcdef': 'D:/work/osmat' });
    expect(hello.connect_initial_prompt).toBe(true);
    expect((hello.capabilities as Record<string, unknown>).codex_session_control).toBe(true);

    const session = (enriched.body.sessions as Array<Record<string, unknown>>)[0]!;
    expect(session.gateway_history).toBe(true);
    expect(session.control_connected).toBe(true);
    expect(session.desktop_active).toBe(false);
  });

  it('treats generic hints (agent/unknown/remote) as empty and resolves Codex UUIDs to agent=codex without breaking non-Codex providers', async () => {
    const runnerId = 'runner_provider_infer';
    const codexUuidFromBinding = '01950000-0000-7000-8000-000000000401';
    const codexUuidFromCandidate = '01950000-0000-7000-8000-000000000402';
    const codexUuidDirectFallback = '01950000-0000-7000-8000-000000000403';
    const agyUuid = 'f27f7929-4186-4f14-89b8-e1351d501111';
    const claudeId = 'claude_ed367a1c-7ff4-4579-99e2-11cce781c33d';
    const requestedQueries: Array<{ agent: string | null; sessionId: string | null }> = [];

    const port = await startMockRunner((url) => {
      if (url.pathname === '/api/status') {
        return { status: 200, body: { result: { host_generation: 'gen-local-1', workspaces: [] } } };
      }
      if (url.pathname === '/api/snapshot') {
        return {
          status: 200,
          body: {
            cursor: 33,
            sessions: [{
              hub_session_id: 'hub-codex-bound',
              provider_session_id: codexUuidFromBinding,
              provider: 'codex',
              execution_state: 'idle',
              control_connected: false,
            }],
            pending_approvals: [],
            pending_questions: [],
          },
        };
      }
      if (url.pathname === '/api/discover') {
        return {
          status: 200,
          body: {
            result: {
              candidates: [{
                provider: 'codex',
                provider_session_id: codexUuidFromCandidate,
              }],
            },
          },
        };
      }
      if (url.pathname === '/api/models') {
        return { status: 200, body: { result: { agents: {} } } };
      }
      if (url.pathname === '/api/conversation') {
        const agent = url.searchParams.get('agent');
        const sessionId = url.searchParams.get('session_id');
        requestedQueries.push({ agent, sessionId });
        if (agent === 'agent' || agent === 'unknown' || agent === 'remote') {
          return { status: 404, body: { error: 'unknown_agent' } };
        }
        return { status: 200, body: { result: [{ id: 'm1', kind: 'assistant', text: `ok:${agent}` }] } };
      }
      return { status: 404, body: { error: 'not_found' } };
    });

    const client = createClient(port, runnerId);

    // 1. Generic 'agent' hint with bound Codex session -> runs inferProviderFromBinding -> agent=codex
    const r1 = await client.fetchLocalConversationSnapshotFallback(runnerId, 'hub-codex-bound', 'agent', codexUuidFromBinding, true);
    expect(r1.handled).toBe(true);
    expect(r1.status).toBe(200);

    // 2. Generic 'unknown' hint without binding -> resolves via live candidate lookup -> agent=codex
    const r2 = await client.fetchLocalConversationSnapshotFallback(runnerId, codexUuidFromCandidate, 'unknown', codexUuidFromCandidate);
    expect(r2.handled).toBe(true);
    expect(r2.status).toBe(200);

    // 3. Generic 'remote' hint & empty hint without binding or candidate -> Codex UUID pattern -> agent=codex
    const r3 = await client.fetchLocalConversationSnapshotFallback(runnerId, 'hub-unbound-uuid', 'remote', codexUuidDirectFallback);
    expect(r3.handled).toBe(true);
    const r4 = await client.fetchLocalConversationSnapshotFallback(runnerId, 'hub-unbound-uuid', '', codexUuidDirectFallback);
    expect(r4.handled).toBe(true);

    // 4. Explicit non-Codex providers stay intact
    const r5 = await client.fetchLocalConversationSnapshotFallback(runnerId, 'hub-agy', 'antigravity', agyUuid, true);
    expect(r5.handled).toBe(true);
    const r6 = await client.fetchLocalConversationSnapshotFallback(runnerId, 'hub-claude', 'agent', claudeId);
    expect(r6.handled).toBe(true);

    expect(requestedQueries).toEqual([
      { agent: 'codex', sessionId: codexUuidFromBinding },
      { agent: 'codex', sessionId: codexUuidFromCandidate },
      { agent: 'codex', sessionId: codexUuidDirectFallback },
      { agent: 'codex', sessionId: codexUuidDirectFallback },
      { agent: 'antigravity', sessionId: agyUuid },
      { agent: 'claude_code', sessionId: claudeId },
    ]);

    // Pure helper unit assertions
    expect(normalizeProviderHint('agent')).toBe('');
    expect(normalizeProviderHint('UNKNOWN')).toBe('');
    expect(normalizeProviderHint(' remote ')).toBe('');
    expect(normalizeProviderHint('acp')).toBe('acp');
    expect(inferProviderFromBinding({ provider: 'agent', provider_session_id: codexUuidDirectFallback })).toBe('codex');
    expect(inferFallbackConversationAgent('', 'osmat_sess_1')).toBe('osmat');
    expect(inferFallbackConversationAgent('', 'conv-non-uuid')).toBe('antigravity');
    expect(normalizeProviderSessionKey(' 01950000-0000-7000-8000-ABCDEF123456 ')).toBe('01950000-0000-7000-8000-abcdef123456');
  });

  it('normalizes binding in fetchLocalSessionDetailFallback (host_generation backfill & desktop_active clear) and matches mixed-case UUIDs in conversation fallback (0/20 failures)', async () => {
    const runnerId = 'runner_detail_norm';
    const lowerUuid = '01950000-0000-7000-8000-abcdef000777';
    const upperUuid = lowerUuid.toUpperCase();
    const convQueries: Array<{ agent: string | null; sessionId: string | null }> = [];

    const port = await startMockRunner((url) => {
      if (url.pathname === '/api/status') {
        return { status: 200, body: { result: { host_generation: 'gen-detail-9', workspaces: [] } } };
      }
      if (url.pathname === '/api/snapshot') {
        return {
          status: 200,
          body: {
            cursor: 77,
            sessions: [{
              hub_session_id: 'hub-detail-1',
              provider_session_id: lowerUuid,
              provider: 'codex',
              execution_state: 'idle',
              control_connected: true,
              desktop_active: true,
            }],
            pending_approvals: [],
            pending_questions: [],
          },
        };
      }
      if (url.pathname === '/api/discover') {
        return {
          status: 200,
          body: {
            result: {
              candidates: [{
                provider: 'codex',
                provider_session_id: lowerUuid,
              }],
            },
          },
        };
      }
      if (url.pathname === '/api/models') {
        return { status: 200, body: { result: { agents: {} } } };
      }
      if (url.pathname === '/api/conversation') {
        convQueries.push({ agent: url.searchParams.get('agent'), sessionId: url.searchParams.get('session_id') });
        return { status: 200, body: { result: [{ id: 'm1', kind: 'assistant', text: 'ok' }] } };
      }
      return { status: 404, body: { error: 'not_found' } };
    });

    const client = createClient(port, runnerId);
    let unnormalized = 0;
    for (let i = 0; i < 20; i++) {
      const detail = await client.fetchLocalSessionDetailFallback(runnerId, 'hub-detail-1');
      expect(detail.handled).toBe(true);
      expect(detail.status).toBe(200);
      const b = detail.body.binding as Record<string, unknown>;
      if (b.host_generation !== 'gen-local-1' || b.desktop_active !== false) {
        unnormalized += 1;
      }
      expect(b.host_generation).toBe('gen-local-1');
      expect(b.desktop_active).toBe(false);
    }
    expect(unnormalized).toBe(0);

    // Direct helper check: preserves existing non-empty host_generation and unowned desktop_active.
    expect(
      normalizeLocalSessionBinding(
        { hub_session_id: 'h', host_generation: 'gen-explicit', control_connected: false, desktop_active: true },
        'gen-fallback',
      ),
    ).toMatchObject({ host_generation: 'gen-explicit', desktop_active: true });

    // Mixed-case UUID lookup in fetchLocalConversationSnapshotFallback resolves candidate provider & canonical session_id.
    const conv = await client.fetchLocalConversationSnapshotFallback(runnerId, upperUuid, '', '');
    expect(conv.handled).toBe(true);
    expect(conv.status).toBe(200);
    expect(convQueries).toEqual([{ agent: 'codex', sessionId: lowerUuid }]);
  });
});
