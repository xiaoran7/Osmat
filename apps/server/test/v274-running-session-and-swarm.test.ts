/**
 * Regression suite for:
 * 1) Running desktop session live transcript fallback via local `:4200/api/conversation` -> canonical `history/snapshot`
 * 2) Antigravity Swarm read-only inspector (`swarm.json`, `members.json`, `plan.json`, `board.jsonl`, worker reverse lookup, UUID validation)
 * Author: Tanner
 */
import { mkdirSync, mkdtempSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import fsPromises from 'node:fs/promises';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  classifySwarmMemberPhase,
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
    vi.restoreAllMocks();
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
    const providerSessionId = 'f27f7929-4186-4f14-89b8-e1351d501111';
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
    const coordId = 'f27f7929-4186-4f14-89b8-e1351d501111';
    const workerId = '042eee58-1234-4abc-9def-001122334455';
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

  function writeSwarmFixture(
    brainRoot: string,
    opts: {
      coordId: string;
      swarmId: string;
      title?: string;
      goalTitle?: string;
      createdAt: string;
      members: Record<string, Record<string, unknown>>;
      boardContent?: string;
    },
  ): string {
    const swarmDir = join(brainRoot, opts.coordId, '.system_generated', 'swarm');
    mkdirSync(swarmDir, { recursive: true });
    writeFileSync(
      join(swarmDir, 'swarm.json'),
      JSON.stringify({ version: 1, backend: 'native', swarm_id: opts.swarmId, created_at: opts.createdAt }),
      'utf8',
    );
    writeFileSync(
      join(swarmDir, 'members.json'),
      JSON.stringify({ ...(opts.title ? { title: opts.title } : {}), members: opts.members }),
      'utf8',
    );
    writeFileSync(
      join(swarmDir, 'plan.json'),
      JSON.stringify({
        goal: { title: opts.goalTitle ?? 'Default Goal', line: 'Goal line' },
        tasks: { 'worker-1': 'Do task' },
        threads: [{ id: 't1', title: 'Thread 1', goal: 'Goal', tasks: ['worker-1'] }],
      }),
      'utf8',
    );
    if (opts.boardContent !== undefined) {
      writeFileSync(join(swarmDir, 'board.jsonl'), opts.boardContent, 'utf8');
    }
    return swarmDir;
  }

  it('reuses cached worker index across 6-second polls, deduplicates concurrent refreshes, and invalidates on brainRoot mtime change', async () => {
    const brainRoot = makeTempDir('osmat-agy-cache-');
    const coordA = '11111111-1111-4111-8111-111111111111';
    const workerA = '22222222-2222-4222-8222-222222222222';
    const coordB = '33333333-3333-4333-8333-333333333333';
    const workerB = '44444444-4444-4444-8444-444444444444';

    writeSwarmFixture(brainRoot, {
      coordId: coordA,
      swarmId: 'swarm-a',
      title: 'Swarm A',
      createdAt: '2026-12-10T10:00:00Z',
      members: {
        coordinator: { conversation_id: coordA, role: 'coordinator', phase: 'WAITING', killed: false },
        'worker-a': { conversation_id: workerA, role: 'worker', phase: 'RUNNING', killed: false },
      },
    });

    let fakeNow = 1_700_000_000_000;
    vi.spyOn(Date, 'now').mockImplementation(() => fakeNow);
    const readdirSpy = vi.spyOn(fsPromises, 'readdir');

    // Concurrent lookups on a cold cache share a single directory scan
    const [concurrent1, concurrent2] = await Promise.all([
      findAntigravitySwarmForConversation(workerA, brainRoot),
      findAntigravitySwarmForConversation(workerA, brainRoot),
    ]);
    expect(concurrent1?.coordinatorConversationId).toBe(coordA);
    expect(concurrent2?.coordinatorConversationId).toBe(coordA);
    expect(readdirSpy).toHaveBeenCalledTimes(1);

    // 5 consecutive 6-second polls (total +30s < 60s TTL) reuse the cached worker index with 0 rescans
    for (let tick = 1; tick <= 5; tick += 1) {
      fakeNow += 6_000;
      const hit = await findAntigravitySwarmForConversation(workerA, brainRoot);
      expect(hit?.coordinatorConversationId).toBe(coordA);
      expect(hit?.isCurrentWorker).toBe(true);
    }
    expect(readdirSpy).toHaveBeenCalledTimes(1);

    // Adding a new swarm directory changes brainRoot mtime and invalidates the cache immediately
    writeSwarmFixture(brainRoot, {
      coordId: coordB,
      swarmId: 'swarm-b',
      title: 'Swarm B',
      createdAt: '2026-12-10T11:00:00Z',
      members: {
        coordinator: { conversation_id: coordB, role: 'coordinator', phase: 'WAITING', killed: false },
        'worker-b': { conversation_id: workerB, role: 'worker', phase: 'RUNNING', killed: false },
      },
    });
    const bumped = new Date(statSync(brainRoot).mtimeMs + 2_000);
    utimesSync(brainRoot, bumped, bumped);

    const foundB = await findAntigravitySwarmForConversation(workerB, brainRoot);
    expect(foundB?.coordinatorConversationId).toBe(coordB);
    expect(foundB?.currentMemberName).toBe('worker-b');
    expect(readdirSpy).toHaveBeenCalledTimes(2);

    // After the 60s TTL expires, the next poll refreshes the index
    fakeNow += 61_000;
    const afterTtl = await findAntigravitySwarmForConversation(workerA, brainRoot);
    expect(afterTtl?.coordinatorConversationId).toBe(coordA);
    expect(readdirSpy).toHaveBeenCalledTimes(3);
  });

  it('self-heals stale worker mappings immediately when a coordinator is removed or worker moves between existing swarms', async () => {
    const brainRoot = makeTempDir('osmat-agy-stale-');
    const coordA = '55555555-5555-4555-8555-555555555555';
    const coordB = '66666666-6666-4666-8666-666666666666';
    const workerId = '77777777-7777-4777-8777-777777777777';

    const swarmDirA = writeSwarmFixture(brainRoot, {
      coordId: coordA,
      swarmId: 'swarm-a',
      title: 'Swarm A',
      createdAt: '2026-12-10T10:00:00Z',
      members: {
        coordinator: { conversation_id: coordA, role: 'coordinator', phase: 'WAITING', killed: false },
        'worker-a': { conversation_id: workerId, role: 'worker', phase: 'RUNNING', killed: false },
      },
    });
    const swarmDirB = writeSwarmFixture(brainRoot, {
      coordId: coordB,
      swarmId: 'swarm-b',
      title: 'Swarm B',
      createdAt: '2026-12-10T12:00:00Z',
      members: {
        coordinator: { conversation_id: coordB, role: 'coordinator', phase: 'WAITING', killed: false },
      },
    });

    let fakeNow = 1_700_000_000_000;
    vi.spyOn(Date, 'now').mockImplementation(() => fakeNow);

    const initial = await findAntigravitySwarmForConversation(workerId, brainRoot);
    expect(initial?.coordinatorConversationId).toBe(coordA);
    expect(initial?.currentMemberName).toBe('worker-a');

    // Move workerId from A -> B by rewriting only nested members.json (brainRoot mtime unchanged, A's swarm.json still exists)
    writeFileSync(
      join(swarmDirA, 'members.json'),
      JSON.stringify({
        title: 'Swarm A',
        members: {
          coordinator: { conversation_id: coordA, role: 'coordinator', phase: 'WAITING', killed: false },
        },
      }),
      'utf8',
    );
    writeFileSync(
      join(swarmDirB, 'members.json'),
      JSON.stringify({
        title: 'Swarm B',
        members: {
          coordinator: { conversation_id: coordB, role: 'coordinator', phase: 'WAITING', killed: false },
          'worker-b': { conversation_id: workerId, role: 'worker', phase: 'RUNNING', killed: false },
        },
      }),
      'utf8',
    );

    const readdirSpy = vi.spyOn(fsPromises, 'readdir');
    fakeNow += 6_000;
    const moved = await findAntigravitySwarmForConversation(workerId, brainRoot);
    expect(moved?.coordinatorConversationId).toBe(coordB);
    expect(moved?.swarmId).toBe('swarm-b');
    expect(moved?.isCurrentWorker).toBe(true);
    expect(moved?.currentMemberName).toBe('worker-b');
    expect(readdirSpy).toHaveBeenCalledTimes(1);

    // Subsequent poll within 60s TTL hits refreshed cache with 0 rescans
    fakeNow += 6_000;
    const cachedB = await findAntigravitySwarmForConversation(workerId, brainRoot);
    expect(cachedB?.coordinatorConversationId).toBe(coordB);
    expect(cachedB?.currentMemberName).toBe('worker-b');
    expect(readdirSpy).toHaveBeenCalledTimes(1);

    // Removing coordB swarm.json and moving workerId back under coordA also recovers immediately
    rmSync(join(swarmDirB, 'swarm.json'));
    writeFileSync(
      join(swarmDirA, 'members.json'),
      JSON.stringify({
        title: 'Swarm A',
        members: {
          coordinator: { conversation_id: coordA, role: 'coordinator', phase: 'WAITING', killed: false },
          'worker-a-again': { conversation_id: workerId, role: 'worker', phase: 'RUNNING', killed: false },
        },
      }),
      'utf8',
    );

    fakeNow += 6_000;
    const recoveredA = await findAntigravitySwarmForConversation(workerId, brainRoot);
    expect(recoveredA?.coordinatorConversationId).toBe(coordA);
    expect(recoveredA?.currentMemberName).toBe('worker-a-again');
    expect(readdirSpy).toHaveBeenCalledTimes(2);

    // Removing workerId from A without assigning it anywhere else returns null immediately
    writeFileSync(
      join(swarmDirA, 'members.json'),
      JSON.stringify({
        title: 'Swarm A',
        members: {
          coordinator: { conversation_id: coordA, role: 'coordinator', phase: 'WAITING', killed: false },
        },
      }),
      'utf8',
    );
    fakeNow += 6_000;
    const removed = await findAntigravitySwarmForConversation(workerId, brainRoot);
    expect(removed).toBeNull();
    expect(readdirSpy).toHaveBeenCalledTimes(3);
  });

  it('refreshes index on cache miss after 5s so a worker joining an existing swarm is discovered promptly', async () => {
    const brainRoot = makeTempDir('osmat-agy-miss-');
    const coordA = '12121212-1212-4121-8121-121212121212';
    const newWorker = '34343434-3434-4343-8343-343434343434';

    const swarmDirA = writeSwarmFixture(brainRoot, {
      coordId: coordA,
      swarmId: 'swarm-existing',
      title: 'Existing Swarm',
      createdAt: '2026-12-10T10:00:00Z',
      members: {
        coordinator: { conversation_id: coordA, role: 'coordinator', phase: 'WAITING', killed: false },
      },
    });

    let fakeNow = 1_700_000_000_000;
    vi.spyOn(Date, 'now').mockImplementation(() => fakeNow);
    const readdirSpy = vi.spyOn(fsPromises, 'readdir');

    // Initial lookup misses and populates the cache
    expect(await findAntigravitySwarmForConversation(newWorker, brainRoot)).toBeNull();
    expect(readdirSpy).toHaveBeenCalledTimes(1);

    // Add newWorker to existing swarm's nested members.json without changing brainRoot mtime
    writeFileSync(
      join(swarmDirA, 'members.json'),
      JSON.stringify({
        title: 'Existing Swarm',
        members: {
          coordinator: { conversation_id: coordA, role: 'coordinator', phase: 'WAITING', killed: false },
          'worker-joined': { conversation_id: newWorker, role: 'worker', phase: 'RUNNING', killed: false },
        },
      }),
      'utf8',
    );

    // Within 5s burst window, miss does not trigger a rescan
    fakeNow += 2_000;
    expect(await findAntigravitySwarmForConversation(newWorker, brainRoot)).toBeNull();
    expect(readdirSpy).toHaveBeenCalledTimes(1);

    // At +6s (>= 5s miss refresh threshold), miss refreshes the index and discovers the joined swarm
    fakeNow += 4_000;
    const joined = await findAntigravitySwarmForConversation(newWorker, brainRoot);
    expect(joined?.coordinatorConversationId).toBe(coordA);
    expect(joined?.isCurrentWorker).toBe(true);
    expect(joined?.currentMemberName).toBe('worker-joined');
    expect(readdirSpy).toHaveBeenCalledTimes(2);
  });

  it('lists swarm summaries without reading board.jsonl and falls back cleanly for missing brainRoot', async () => {
    const brainRoot = makeTempDir('osmat-agy-summary-');
    const coordOlder = '88888888-8888-4888-8888-888888888888';
    const coordNewer = '99999999-9999-4999-8999-999999999999';
    const bigBoard = Array.from({ length: 50 }, (_, i) =>
      JSON.stringify({ seq: i + 1, agent: 'worker-1', text: `Log ${i} ${'z'.repeat(120)}`, time: '2026-12-10T10:00:00Z' }),
    ).join('\n');

    writeSwarmFixture(brainRoot, {
      coordId: coordOlder,
      swarmId: 'swarm-older',
      goalTitle: 'Fallback Goal Title',
      createdAt: '2026-12-10T08:00:00Z',
      members: {
        coordinator: { conversation_id: coordOlder, role: 'coordinator', phase: 'IDLE', killed: false },
        'worker-killed': { conversation_id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', role: 'worker', phase: 'RUNNING', killed: true },
      },
      boardContent: bigBoard,
    });
    writeSwarmFixture(brainRoot, {
      coordId: coordNewer,
      swarmId: 'swarm-newer',
      title: 'Explicit Newer Swarm',
      goalTitle: 'Newer Goal',
      createdAt: '2026-12-10T12:00:00Z',
      members: {
        coordinator: { conversation_id: coordNewer, role: 'coordinator', phase: 'WAITING', killed: false },
        'worker-run': { conversation_id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', role: 'worker', desired_state: 'working', killed: false },
        'worker-idle': { conversation_id: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc', role: 'worker', phase: 'IDLE', killed: false },
      },
      boardContent: bigBoard,
    });

    const readFileSpy = vi.spyOn(fsPromises, 'readFile');
    const statSpy = vi.spyOn(fsPromises, 'stat');
    const openSpy = vi.spyOn(fsPromises, 'open');

    const summaries = await listAntigravitySwarms(brainRoot);
    expect(summaries).toEqual([
      {
        swarmId: 'swarm-newer',
        coordinatorConversationId: coordNewer,
        title: 'Explicit Newer Swarm',
        goalTitle: 'Newer Goal',
        memberCount: 3,
        activeCount: 3,
        createdAt: '2026-12-10T12:00:00Z',
      },
      {
        swarmId: 'swarm-older',
        coordinatorConversationId: coordOlder,
        title: 'Fallback Goal Title',
        goalTitle: 'Fallback Goal Title',
        memberCount: 2,
        activeCount: 1,
        createdAt: '2026-12-10T08:00:00Z',
      },
    ]);

    const touchedPaths = [
      ...readFileSpy.mock.calls.map((c) => String(c[0])),
      ...statSpy.mock.calls.map((c) => String(c[0])),
      ...openSpy.mock.calls.map((c) => String(c[0])),
    ];
    expect(touchedPaths.some((p) => p.endsWith('board.jsonl'))).toBe(false);

    // Missing brainRoot falls back cleanly without throwing
    const missingRoot = join(brainRoot, 'does-not-exist');
    expect(await listAntigravitySwarms(missingRoot)).toEqual([]);
    expect(await findAntigravitySwarmForConversation(coordNewer, missingRoot)).toBeNull();
  });

  it('classifies all 7 swarm member phases consistently and aligns activeCount with working + waiting members', async () => {
    const brainRoot = makeTempDir('osmat-agy-phases-');
    const coordId = 'abababab-abab-4bab-8bab-abababababab';
    writeSwarmFixture(brainRoot, {
      coordId,
      swarmId: 'swarm-phases',
      title: 'All Phases Swarm',
      createdAt: '2026-12-10T14:00:00Z',
      members: {
        coordinator: { conversation_id: coordId, role: 'coordinator', phase: 'RUNNING', killed: false },
        worker_active: { conversation_id: '10000000-0000-4000-8000-000000000001', role: 'worker', phase: 'ACTIVE', killed: false },
        worker_idle: { conversation_id: '10000000-0000-4000-8000-000000000002', role: 'worker', phase: 'IDLE', killed: false },
        worker_ready: { conversation_id: '10000000-0000-4000-8000-000000000003', role: 'worker', phase: 'READY', killed: false },
        worker_waiting: { conversation_id: '10000000-0000-4000-8000-000000000004', role: 'worker', phase: 'WAITING', killed: false },
        worker_stopped: { conversation_id: '10000000-0000-4000-8000-000000000005', role: 'worker', phase: 'STOPPED', killed: false },
        worker_killed: { conversation_id: '10000000-0000-4000-8000-000000000006', role: 'worker', phase: 'KILLED', killed: true },
        worker_ended: { conversation_id: '10000000-0000-4000-8000-000000000007', role: 'worker', phase: 'ENDED', killed: false },
      },
    });

    expect(classifySwarmMemberPhase(false, 'RUNNING')).toBe('working');
    expect(classifySwarmMemberPhase(false, 'ACTIVE')).toBe('working');
    expect(classifySwarmMemberPhase(false, 'IDLE')).toBe('waiting');
    expect(classifySwarmMemberPhase(false, 'READY')).toBe('waiting');
    expect(classifySwarmMemberPhase(false, 'WAITING')).toBe('waiting');
    expect(classifySwarmMemberPhase(false, 'STOPPED')).toBe('stopped');
    expect(classifySwarmMemberPhase(true, 'KILLED')).toBe('ended');
    expect(classifySwarmMemberPhase(false, 'ENDED')).toBe('ended');

    const snapshot = await findAntigravitySwarmForConversation(coordId, brainRoot);
    expect(snapshot).not.toBeNull();
    expect(snapshot?.members).toHaveLength(8);
    expect(snapshot?.activeCount).toBe(5);
  });
});
