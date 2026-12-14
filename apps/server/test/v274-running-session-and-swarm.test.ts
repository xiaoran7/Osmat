/**
 * Regression suite for:
 * 1) Running desktop session live transcript fallback via local `:4200/api/conversation` -> canonical `history/snapshot`
 * 2) Antigravity Swarm read-only inspector (`swarm.json`, `members.json`, `plan.json`, `board.jsonl`, worker reverse lookup, UUID validation)
 * Author: Tanner
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  findAntigravitySwarmForConversation,
  listAntigravitySwarms,
  normalizeAntigravityUuid,
  readBoardTail,
} from '../src/antigravity-swarm.js';
import { LocalOsmatRunnerDirectClient } from '../src/local-runner-direct.js';

const JSON_HEADERS = { 'Content-Type': 'application/json' };

describe('Osmat v2.7.4 — Running Session Conversation Fallback & Antigravity Swarm Inspector', () => {
  const tempDirs: string[] = [];
  const rawServers: Array<ReturnType<typeof createServer>> = [];

  afterEach(async () => {
    while (rawServers.length > 0) {
      const s = rawServers.pop()!;
      await new Promise<void>((r) => s.close(() => r()));
    }
    while (tempDirs.length > 0) {
      rmSync(tempDirs.pop()!, { recursive: true, force: true });
    }
  });

  function makeTempDir(prefix: string): string {
    const dir = mkdtempSync(join(tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
  }

  it('folds local osmat-runner /api/conversation into a canonical history/snapshot envelope for running sessions', async () => {
    const runnerId = 'runner_local_test';
    const providerSessionId = 'abcd0101-1234-4000-8000-000000000011';
    const hubSessionId = 'hub_preview_running_1';

    const mockRunner = createServer((req, res) => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      if (url.pathname === '/api/config') {
        res.writeHead(200, JSON_HEADERS);
        res.end(JSON.stringify({ remote_runner_id: runnerId }));
        return;
      }
      if (url.pathname === '/api/conversation') {
        expect(url.searchParams.get('agent')).toBe('antigravity');
        expect(url.searchParams.get('session_id')).toBe(providerSessionId);
        res.writeHead(200, JSON_HEADERS);
        res.end(
          JSON.stringify({
            result: [
              { id: 'u1', kind: 'user', text: 'Inspect running session' },
              { id: 'a1', kind: 'assistant', text: 'Working on it right now.' },
            ],
          }),
        );
        return;
      }
      res.writeHead(404, JSON_HEADERS);
      res.end(JSON.stringify({ error: 'not_found' }));
    });
    rawServers.push(mockRunner);
    await new Promise<void>((resolve) => mockRunner.listen(0, '127.0.0.1', () => resolve()));
    const port = (mockRunner.address() as AddressInfo).port;

    const mockSidecar = {
      getStatus: async () => ({
        running: true,
        port,
        deviceId: runnerId,
        hostGeneration: 'gen-test-1',
        available: true,
        installed: true,
        online: true,
      }),
      getCandidateLocalWebTokens: () => ['test-token'],
    } as unknown as ConstructorParameters<typeof LocalOsmatRunnerDirectClient>[0]['runnerSidecar'];
    const mockProductStore = {} as unknown as ConstructorParameters<typeof LocalOsmatRunnerDirectClient>[0]['productStore'];

    const client = new LocalOsmatRunnerDirectClient({
      runnerSidecar: mockSidecar,
      productStore: mockProductStore,
    });

    const snap = await client.fetchLocalConversationSnapshotFallback(
      runnerId,
      hubSessionId,
      'antigravity',
      providerSessionId,
    );
    expect(snap.handled).toBe(true);
    expect(snap.status).toBe(200);
    const events = Array.isArray(snap.body.events) ? (snap.body.events as Array<Record<string, unknown>>) : [];
    expect(events).toHaveLength(1);
    const env = events[0] as { payload?: { type?: string; event?: { kind?: string; hub_session_id?: string; raw?: { params?: { items?: Array<{ kind?: string; text?: string }> } } } } };
    expect(env.payload?.type).toBe('event');
    expect(env.payload?.event?.kind).toBe('history/snapshot');
    expect(env.payload?.event?.hub_session_id).toBe(hubSessionId);
    expect(env.payload?.event?.raw?.params?.items).toHaveLength(2);
    expect(env.payload?.event?.raw?.params?.items?.[0]?.text).toBe('Inspect running session');
    expect(env.payload?.event?.raw?.params?.items?.[1]?.text).toBe('Working on it right now.');
  });

  it('reads Antigravity Swarm metadata, resolves worker -> coordinator reverse lookup, and rejects unsafe IDs', async () => {
    const brainRoot = makeTempDir('osmat-agy-brain-');
    const coordId = 'abcd0101-1234-4000-8000-000000000011';
    const workerId = 'abcd0102-1234-4abc-9def-001122334455';
    const swarmDir = join(brainRoot, coordId, '.system_generated', 'swarm');
    mkdirSync(swarmDir, { recursive: true });

    writeFileSync(
      join(swarmDir, 'swarm.json'),
      JSON.stringify({
        version: 1,
        backend: 'native',
        swarm_id: 'swarm-test-1',
        created_at: '2026-12-10T10:00:00Z',
      }),
      'utf8',
    );
    writeFileSync(
      join(swarmDir, 'members.json'),
      JSON.stringify({
        title: 'UI Alignment Swarm',
        members: {
          'worker-1': {
            conversation_id: workerId,
            role: 'worker',
            desired_state: 'running',
            phase: 'RUNNING',
            wake_mode: 'board',
            model: 'gemini-3-pro',
            killed: false,
          },
          coordinator: {
            conversation_id: coordId,
            role: 'coordinator',
            desired_state: 'waiting',
            phase: 'WAITING',
            wake_mode: 'board',
            model: 'gemini-3-pro',
            killed: false,
          },
        },
      }),
      'utf8',
    );
    writeFileSync(
      join(swarmDir, 'plan.json'),
      JSON.stringify({
        goal: { title: 'Polish Osmat UX', line: 'Fix alignment and slash commands' },
        tasks: { 'worker-1': 'Align sidebar dropdowns' },
        threads: [{ id: 't1', title: 'Frontend', goal: 'Align UI', tasks: ['worker-1'] }],
      }),
      'utf8',
    );
    writeFileSync(
      join(swarmDir, 'board.jsonl'),
      [
        JSON.stringify({ seq: 1, agent: 'coordinator', text: '@worker-1 please align CdsSelect', time: '2026-12-10T10:01:00Z', kind: 'brief' }),
        JSON.stringify({ seq: 2, agent: 'worker-1', text: 'Done, width now matches trigger.', time: '2026-12-10T10:03:00Z', kind: 'update' }),
      ].join('\n'),
      'utf8',
    );

    expect(normalizeAntigravityUuid('../etc/passwd')).toBeNull();
    expect(normalizeAntigravityUuid('not-a-uuid')).toBeNull();
    expect(normalizeAntigravityUuid(`antigravity_${coordId}`)).toBe(coordId);

    // Direct lookup by coordinator ID
    const direct = await findAntigravitySwarmForConversation(coordId, brainRoot);
    expect(direct).not.toBeNull();
    expect(direct?.title).toBe('UI Alignment Swarm');
    expect(direct?.goalTitle).toBe('Polish Osmat UX');
    expect(direct?.members).toHaveLength(2);
    expect(direct?.members[0]?.role).toBe('coordinator');
    expect(direct?.members[1]?.name).toBe('worker-1');
    expect(direct?.members[1]?.taskSummary).toBe('Align sidebar dropdowns');
    expect(direct?.board).toHaveLength(2);
    expect(direct?.activeCount).toBe(2);

    // Reverse lookup from worker conversation ID (with provider prefix)
    const fromWorker = await findAntigravitySwarmForConversation(`antigravity_${workerId}`, brainRoot);
    expect(fromWorker).not.toBeNull();
    expect(fromWorker?.coordinatorConversationId).toBe(coordId);
    expect(fromWorker?.isCurrentWorker).toBe(true);
    expect(fromWorker?.currentMemberName).toBe('worker-1');

    // Summary listing
    const list = await listAntigravitySwarms(brainRoot);
    expect(list).toHaveLength(1);
    expect(list[0]?.title).toBe('UI Alignment Swarm');
    expect(list[0]?.memberCount).toBe(2);

    // Bounded tail read drops partial first line when file exceeds maxTailBytes
    const bigBoard = join(brainRoot, 'big-board.jsonl');
    const bigLines: string[] = [];
    for (let i = 1; i <= 120; i += 1) {
      bigLines.push(JSON.stringify({ seq: i, agent: `worker-${i % 3}`, text: `Entry #${i} ${'x'.repeat(80)}`, time: '2026-12-10T10:00:00Z' }));
    }
    writeFileSync(bigBoard, bigLines.join('\n'), 'utf8');
    const tail = await readBoardTail(bigBoard, 10, 2048);
    expect(tail.entries.length).toBeGreaterThan(0);
    expect(tail.entries.length).toBeLessThanOrEqual(10);
    expect(tail.entries.at(-1)?.seq).toBe(120);
    expect(tail.total).toBeGreaterThanOrEqual(120);
  });
});
