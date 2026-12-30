import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_DIY_PROFILE } from '@osmat/plugins';
import { OsmatDiskPersistence, type PersistedHubSnapshot } from '../src/persistence.js';
import type { OsmatHubEvent } from '../src/store.js';

function makeSnapshot(nextSeq: number): PersistedHubSnapshot {
  return {
    schemaVersion: 1,
    savedAt: '2026-12-25T00:00:00.000Z',
    nextSeq,
    shizukuArmed: false,
    termuxPaired: false,
    diyProfile: { ...DEFAULT_DIY_PROFILE },
    runs: [],
    parkedRuns: [],
    approvals: [],
    skills: [],
  };
}

function makeEvent(seq: number, payload: string): OsmatHubEvent {
  return {
    seq,
    type: 'test.event',
    timestamp: '2026-12-25T00:00:00.000Z',
    data: { payload },
  };
}

function hasWrittenEvents(path: string, count: number): boolean {
  if (!existsSync(path)) return false;
  const content = readFileSync(path, 'utf8');
  return content.endsWith('\n') && content.trimEnd().split('\n').length >= count;
}

async function waitForCondition(predicate: () => boolean, timeoutMs = 2_000, intervalMs = 15): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for condition`);
}

describe('OsmatDiskPersistence directory init, retry backoff, and events rotation', () => {
  const cleanups: Array<() => void> = [];

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    while (cleanups.length > 0) {
      cleanups.pop()?.();
    }
  });

  function makeTempRoot(prefix: string): string {
    const dir = mkdtempSync(join(tmpdir(), prefix));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    return dir;
  }

  it('creates missing nested data directories inside constructor with 0o700 permissions on POSIX', () => {
    const root = makeTempRoot('osmat-persist-ctor-');
    const nestedDir = join(root, 'nested', 'hub-data');
    expect(existsSync(nestedDir)).toBe(false);

    const persistence = new OsmatDiskPersistence(nestedDir, { debounceMs: 10 });
    expect(existsSync(persistence.dataDir)).toBe(true);
    if (process.platform !== 'win32') {
      expect(statSync(persistence.dataDir).mode & 0o777).toBe(0o700);
    }
  });

  it('cleans up temporary state.json.tmp.* files when atomic rename fails and keeps flush() fail-fast', async () => {
    const dataDir = makeTempRoot('osmat-persist-tmp-');
    const persistence = new OsmatDiskPersistence(dataDir, { debounceMs: 50, retryBaseMs: 25, retryMaxMs: 80 });
    persistence.bindSnapshotProvider(() => makeSnapshot(7));

    // Place a non-empty directory at state.json so writeFile(tmp) succeeds and rename(tmp, state.json) fails.
    mkdirSync(persistence.statePath);
    writeFileSync(join(persistence.statePath, 'blocker'), 'x', 'utf8');

    persistence.scheduleSave();
    await expect(persistence.flush()).rejects.toThrow();

    const leftoverTmpFiles = readdirSync(dataDir).filter((name) => name.startsWith('state.json.tmp.'));
    expect(leftoverTmpFiles).toEqual([]);

    // Removing the blocker allows a subsequent flush() to succeed cleanly.
    rmSync(persistence.statePath, { recursive: true, force: true });
    await persistence.flush();
    const persisted = JSON.parse(readFileSync(persistence.statePath, 'utf8')) as PersistedHubSnapshot;
    expect(persisted.nextSeq).toBe(7);
  });

  it('automatically retries and recovers after a transient snapshot write error without manual flush()', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    cleanups.push(() => warnSpy.mockRestore());

    const dataDir = makeTempRoot('osmat-persist-retry-snap-');
    const persistence = new OsmatDiskPersistence(dataDir, { debounceMs: 15, retryBaseMs: 25, retryMaxMs: 60 });
    persistence.bindSnapshotProvider(() => makeSnapshot(42));

    // Block state.json with a non-empty directory so initial debounced drain fails.
    mkdirSync(persistence.statePath);
    writeFileSync(join(persistence.statePath, 'blocker'), 'x', 'utf8');

    persistence.scheduleSave();
    persistence.appendEvent(makeEvent(1, 'queued-before-recovery'));

    await waitForCondition(() => warnSpy.mock.calls.length >= 1);

    // Clear the transient fault without calling flush() or triggering another write.
    rmSync(persistence.statePath, { recursive: true, force: true });

    await waitForCondition(() => existsSync(persistence.statePath) && hasWrittenEvents(persistence.eventsPath, 1));

    const persisted = JSON.parse(readFileSync(persistence.statePath, 'utf8')) as PersistedHubSnapshot;
    expect(persisted.nextSeq).toBe(42);
    const lines = readFileSync(persistence.eventsPath, 'utf8').trim().split('\n');
    expect(lines).toHaveLength(1);
    expect((JSON.parse(lines[0]!) as OsmatHubEvent).seq).toBe(1);
    // Throttled warning should not spam once per retry within 5s.
    expect(warnSpy.mock.calls.length).toBe(1);
  });

  it('automatically retries after transient event append error and recreates deleted dataDir on ENOENT', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    cleanups.push(() => warnSpy.mockRestore());

    // 1. Transient appendFile error on events.jsonl
    const dataDir = makeTempRoot('osmat-persist-retry-events-');
    const persistence = new OsmatDiskPersistence(dataDir, { debounceMs: 10, retryBaseMs: 20, retryMaxMs: 50 });
    mkdirSync(persistence.eventsPath);

    persistence.appendEvent(makeEvent(1, 'first'));
    persistence.appendEvent(makeEvent(2, 'second'));

    await waitForCondition(() => warnSpy.mock.calls.length >= 1);

    rmSync(persistence.eventsPath, { recursive: true, force: true });
    await waitForCondition(() => hasWrittenEvents(persistence.eventsPath, 2));

    const recoveredEvents = readFileSync(persistence.eventsPath, 'utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as OsmatHubEvent);
    expect(recoveredEvents.map((ev) => ev.seq)).toEqual([1, 2]);

    // 2. Post-startup directory removal triggers ENOENT, resets dirEnsured, and recreates dataDir on retry.
    const removedDirRoot = makeTempRoot('osmat-persist-enoent-');
    const missingAfterStart = join(removedDirRoot, 'hub-dir');
    const enoentPersistence = new OsmatDiskPersistence(missingAfterStart, {
      debounceMs: 10,
      retryBaseMs: 20,
      retryMaxMs: 50,
    });
    enoentPersistence.bindSnapshotProvider(() => makeSnapshot(99));

    rmSync(missingAfterStart, { recursive: true, force: true });
    expect(existsSync(missingAfterStart)).toBe(false);

    enoentPersistence.scheduleSave();
    enoentPersistence.appendEvent(makeEvent(9, 'after-dir-removed'));

    await waitForCondition(
      () => existsSync(enoentPersistence.statePath) && hasWrittenEvents(enoentPersistence.eventsPath, 1),
    );
    const snapshot = JSON.parse(readFileSync(enoentPersistence.statePath, 'utf8')) as PersistedHubSnapshot;
    expect(snapshot.nextSeq).toBe(99);
    const enoentLines = readFileSync(enoentPersistence.eventsPath, 'utf8').trim().split('\n');
    expect(enoentLines).toHaveLength(1);
    expect((JSON.parse(enoentLines[0]!) as OsmatHubEvent).seq).toBe(9);
  });

  it('rotates events.jsonl into a single events.jsonl.1 backup and preserves oversized single batches', async () => {
    const dataDir = makeTempRoot('osmat-persist-rotate-');
    const maxEventsBytes = 140;
    const persistence = new OsmatDiskPersistence(dataDir, { debounceMs: 0, maxEventsBytes });

    // Batch 1 fits within maxEventsBytes.
    persistence.appendEvent(makeEvent(1, 'a'.repeat(30)));
    await persistence.flush();
    expect(existsSync(persistence.eventsPath)).toBe(true);
    expect(existsSync(persistence.eventsBackupPath)).toBe(false);
    const batch1Raw = readFileSync(persistence.eventsPath, 'utf8');
    expect(Buffer.byteLength(batch1Raw, 'utf8')).toBeLessThanOrEqual(maxEventsBytes);

    // Batch 2 pushes size over maxEventsBytes -> batch 1 rotates to events.jsonl.1, batch 2 written to events.jsonl.
    persistence.appendEvent(makeEvent(2, 'b'.repeat(30)));
    await persistence.flush();
    expect(existsSync(persistence.eventsBackupPath)).toBe(true);
    expect(readFileSync(persistence.eventsBackupPath, 'utf8')).toBe(batch1Raw);
    const batch2Raw = readFileSync(persistence.eventsPath, 'utf8');
    expect((JSON.parse(batch2Raw.trim()) as OsmatHubEvent).seq).toBe(2);

    // Batch 3 rotates again -> overwrites events.jsonl.1 in place, never creating unbounded backups.
    persistence.appendEvent(makeEvent(3, 'c'.repeat(30)));
    await persistence.flush();
    expect(readFileSync(persistence.eventsBackupPath, 'utf8')).toBe(batch2Raw);
    const batch3Raw = readFileSync(persistence.eventsPath, 'utf8');
    expect((JSON.parse(batch3Raw.trim()) as OsmatHubEvent).seq).toBe(3);

    const eventFiles = readdirSync(dataDir).filter((name) => name.startsWith('events.jsonl'));
    expect(eventFiles.sort()).toEqual(['events.jsonl', 'events.jsonl.1']);

    // Single batch exceeding maxEventsBytes rotates existing events.jsonl once and still appends the full batch.
    persistence.appendEvent(makeEvent(4, 'd'.repeat(200)));
    await persistence.flush();
    expect(readFileSync(persistence.eventsBackupPath, 'utf8')).toBe(batch3Raw);
    const oversizedRaw = readFileSync(persistence.eventsPath, 'utf8');
    expect(Buffer.byteLength(oversizedRaw, 'utf8')).toBeGreaterThan(maxEventsBytes);
    expect((JSON.parse(oversizedRaw.trim()) as OsmatHubEvent).seq).toBe(4);
    expect(readdirSync(dataDir).filter((name) => name.startsWith('events.jsonl')).sort()).toEqual([
      'events.jsonl',
      'events.jsonl.1',
    ]);
  });

  it('respects pending retry backoff under continuous writes while keeping explicit flush() immediate', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const dataDir = makeTempRoot('osmat-persist-backoff-guard-');
    let failWrites = true;
    let drainAttempts = 0;

    const persistence = new OsmatDiskPersistence(dataDir, {
      debounceMs: 60,
      retryBaseMs: 200,
      retryMaxMs: 1_000,
    });
    persistence.bindSnapshotProvider(() => {
      drainAttempts += 1;
      if (failWrites) throw new Error('simulated hub persistence failure');
      return makeSnapshot(drainAttempts);
    });

    vi.useFakeTimers();

    // t=0ms: schedule write -> initial debounced drain runs at t=60ms and arms 200ms retry (t=260ms)
    persistence.scheduleSave();
    await vi.advanceTimersByTimeAsync(60);
    expect(drainAttempts).toBe(1);
    expect(warnSpy).toHaveBeenCalledTimes(1);
    expect(warnSpy.mock.calls[0]?.[0]).toContain('[osmat] Disk persistence write failed');

    // Continuously schedule writes and events during the 200ms backoff window (t=70..259ms)
    for (let step = 0; step < 3; step += 1) {
      await vi.advanceTimersByTimeAsync(10);
      persistence.scheduleSave();
      persistence.appendEvent(makeEvent(step + 1, `during-backoff-1-${step}`));
      await vi.advanceTimersByTimeAsync(50);
      expect(drainAttempts).toBe(1);
    }
    await vi.advanceTimersByTimeAsync(19);
    expect(drainAttempts).toBe(1);

    // t=260ms: first backoff retry fires and arms 400ms retry (t=660ms)
    await vi.advanceTimersByTimeAsync(1);
    expect(drainAttempts).toBe(2);

    // Continuously write during the 400ms backoff window (t=270..659ms)
    for (let step = 0; step < 6; step += 1) {
      await vi.advanceTimersByTimeAsync(10);
      persistence.scheduleSave();
      persistence.appendEvent(makeEvent(step + 10, `during-backoff-2-${step}`));
      await vi.advanceTimersByTimeAsync(50);
      expect(drainAttempts).toBe(2);
    }
    await vi.advanceTimersByTimeAsync(39);
    expect(drainAttempts).toBe(2);

    // t=660ms: second backoff retry fires and arms 800ms retry (t=1460ms)
    await vi.advanceTimersByTimeAsync(1);
    expect(drainAttempts).toBe(3);

    // Explicit flush() must bypass the pending retryTimer and fail fast
    await expect(persistence.flush()).rejects.toThrow('simulated hub persistence failure');
    expect(drainAttempts).toBe(4);

    // Once fault clears, explicit flush() persists immediately
    failWrites = false;
    await persistence.flush();
    expect(drainAttempts).toBe(5);
    const persisted = JSON.parse(readFileSync(persistence.statePath, 'utf8')) as PersistedHubSnapshot;
    expect(persisted.nextSeq).toBe(5);
  });
});
