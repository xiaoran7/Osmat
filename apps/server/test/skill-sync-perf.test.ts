/**
 * Regression and performance-contract tests for async disk skill sync and TTL/signature caching.
 * Author: Tanner
 */
import { mkdtempSync, mkdirSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SkillsRegistry } from '@osmat/harness';

const osmatHomeSpies = vi.hoisted(() => ({
  computeSigSync: vi.fn(),
  computeSigAsync: vi.fn(),
  loadSync: vi.fn(),
  loadAsync: vi.fn(),
  computeSigAsyncHook: null as null | (() => Promise<void>),
  loadAsyncHook: null as null | (() => Promise<void>),
}));

vi.mock('../src/osmat-home.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/osmat-home.js')>();
  return {
    ...actual,
    computeDiskSkillsSignature: (...args: Parameters<typeof actual.computeDiskSkillsSignature>) => {
      osmatHomeSpies.computeSigSync(...args);
      return actual.computeDiskSkillsSignature(...args);
    },
    computeDiskSkillsSignatureAsync: async (...args: Parameters<typeof actual.computeDiskSkillsSignatureAsync>) => {
      osmatHomeSpies.computeSigAsync(...args);
      if (osmatHomeSpies.computeSigAsyncHook) await osmatHomeSpies.computeSigAsyncHook();
      return actual.computeDiskSkillsSignatureAsync(...args);
    },
    loadDiskSkillsFromOsmatHome: (...args: Parameters<typeof actual.loadDiskSkillsFromOsmatHome>) => {
      osmatHomeSpies.loadSync(...args);
      return actual.loadDiskSkillsFromOsmatHome(...args);
    },
    loadDiskSkillsFromOsmatHomeAsync: async (...args: Parameters<typeof actual.loadDiskSkillsFromOsmatHomeAsync>) => {
      osmatHomeSpies.loadAsync(...args);
      if (osmatHomeSpies.loadAsyncHook) await osmatHomeSpies.loadAsyncHook();
      return actual.loadDiskSkillsFromOsmatHomeAsync(...args);
    },
  };
});

import { computeDiskSkillsSignature, computeDiskSkillsSignatureAsync, loadDiskSkillsFromOsmatHomeAsync } from '../src/osmat-home.js';
import { ProductStore } from '../src/product-store.js';
import { DiskSkillSynchronizer, resolveWorkspaceSkillsAsync } from '../src/skill-sync.js';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function writeSkillFile(dir: string, id: string, body: string, mtimeMs?: number): string {
  mkdirSync(dir, { recursive: true });
  const filePath = join(dir, `${id}.md`);
  writeFileSync(
    filePath,
    `---\nid: ${id}\nname: Skill ${id}\ncategory: custom\nsummary: Summary for ${id}\nautoLoad: false\nenabled: true\n---\n${body}\n`,
    'utf8',
  );
  if (mtimeMs !== undefined) {
    const dt = new Date(mtimeMs);
    utimesSync(filePath, dt, dt);
  }
  return filePath;
}

function resetSpies(): void {
  osmatHomeSpies.computeSigSync.mockClear();
  osmatHomeSpies.computeSigAsync.mockClear();
  osmatHomeSpies.loadSync.mockClear();
  osmatHomeSpies.loadAsync.mockClear();
  osmatHomeSpies.computeSigAsyncHook = null;
  osmatHomeSpies.loadAsyncHook = null;
}

beforeEach(() => {
  resetSpies();
});

afterEach(() => {
  vi.restoreAllMocks();
  osmatHomeSpies.computeSigAsyncHook = null;
  osmatHomeSpies.loadAsyncHook = null;
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('DiskSkillSynchronizer async TTL & signature caching', () => {
  it('avoids reloading unchanged disk skills after 2 seconds in both sync and async paths', async () => {
    const skillsDir = join(makeTempDir('osmat-skill-unchanged-'), 'skills');
    writeSkillFile(skillsDir, 'alpha', 'ALPHA_V1');

    let fakeNow = 1_700_000_000_000;
    vi.spyOn(Date, 'now').mockImplementation(() => fakeNow);

    const registry = new SkillsRegistry(await loadDiskSkillsFromOsmatHomeAsync(skillsDir, 'global'));
    const sync = new DiskSkillSynchronizer(skillsDir);
    const onChanged = vi.fn();
    resetSpies();

    // Advance past 2,000 ms TTL without changing disk files
    fakeNow += 5_000;
    expect(sync.reconcileIfStale(registry, onChanged)).toBe(false);
    expect(osmatHomeSpies.computeSigSync).toHaveBeenCalledTimes(1);
    expect(osmatHomeSpies.loadSync).toHaveBeenCalledTimes(0);
    expect(onChanged).not.toHaveBeenCalled();

    resetSpies();
    // Advance past 2,000 ms TTL again and check async path
    fakeNow += 5_000;
    expect(await sync.reconcileIfStaleAsync(registry, onChanged)).toBe(false);
    expect(osmatHomeSpies.computeSigAsync).toHaveBeenCalledTimes(1);
    expect(osmatHomeSpies.loadAsync).toHaveBeenCalledTimes(0);
    expect(osmatHomeSpies.computeSigSync).toHaveBeenCalledTimes(0);
    expect(osmatHomeSpies.loadSync).toHaveBeenCalledTimes(0);
    expect(onChanged).not.toHaveBeenCalled();
  });

  it('performs zero filesystem calls within the 2,000 ms TTL window', async () => {
    const skillsDir = join(makeTempDir('osmat-skill-ttl-'), 'skills');
    writeSkillFile(skillsDir, 'alpha', 'ALPHA_V1');

    let fakeNow = 1_700_000_000_000;
    vi.spyOn(Date, 'now').mockImplementation(() => fakeNow);

    const registry = new SkillsRegistry(await loadDiskSkillsFromOsmatHomeAsync(skillsDir, 'global'));
    const sync = new DiskSkillSynchronizer(skillsDir);
    resetSpies();

    // Multiple calls within 2,000 ms TTL must short-circuit with zero FS calls
    fakeNow += 500;
    expect(await sync.reconcileIfStaleAsync(registry, vi.fn())).toBe(false);
    fakeNow += 1_000;
    expect(await sync.reconcileIfStaleAsync(registry, vi.fn())).toBe(false);
    fakeNow += 499;
    expect(await sync.reconcileIfStaleAsync(registry, vi.fn())).toBe(false);

    expect(osmatHomeSpies.computeSigSync).toHaveBeenCalledTimes(0);
    expect(osmatHomeSpies.computeSigAsync).toHaveBeenCalledTimes(0);
    expect(osmatHomeSpies.loadSync).toHaveBeenCalledTimes(0);
    expect(osmatHomeSpies.loadAsync).toHaveBeenCalledTimes(0);
  });

  it('deduplicates concurrent async refreshes with a single in-flight scan', async () => {
    const skillsDir = join(makeTempDir('osmat-skill-dedup-'), 'skills');
    writeSkillFile(skillsDir, 'alpha', 'ALPHA_V1');

    let fakeNow = 1_700_000_000_000;
    vi.spyOn(Date, 'now').mockImplementation(() => fakeNow);

    const registry = new SkillsRegistry(await loadDiskSkillsFromOsmatHomeAsync(skillsDir, 'global'));
    const sync = new DiskSkillSynchronizer(skillsDir);
    resetSpies();

    // Modify file on disk and advance past TTL
    writeSkillFile(skillsDir, 'alpha', 'ALPHA_V2_UPDATED', fakeNow + 10_000);
    fakeNow += 3_000;

    let releaseBarrier!: () => void;
    const barrier = new Promise<void>((resolve) => {
      releaseBarrier = resolve;
    });
    osmatHomeSpies.computeSigAsyncHook = () => barrier;

    const onChanged = vi.fn();
    const p1 = sync.reconcileIfStaleAsync(registry, onChanged);
    const p2 = sync.reconcileIfStaleAsync(registry, onChanged);
    const p3 = sync.reconcileIfStaleAsync(registry, onChanged);

    releaseBarrier();
    const results = await Promise.all([p1, p2, p3]);
    expect(results).toEqual([true, true, true]);
    expect(osmatHomeSpies.computeSigAsync).toHaveBeenCalledTimes(1);
    expect(osmatHomeSpies.loadAsync).toHaveBeenCalledTimes(1);
    expect(onChanged).toHaveBeenCalledTimes(1);
    expect(registry.view('alpha')?.content).toContain('ALPHA_V2_UPDATED');
  });

  it('discards stale in-flight async snapshots when mutate() runs concurrently', async () => {
    const skillsDir = join(makeTempDir('osmat-skill-race-'), 'skills');
    writeSkillFile(skillsDir, 'alpha', 'ALPHA_V1');

    let fakeNow = 1_700_000_000_000;
    vi.spyOn(Date, 'now').mockImplementation(() => fakeNow);

    const registry = new SkillsRegistry(await loadDiskSkillsFromOsmatHomeAsync(skillsDir, 'global'));
    const sync = new DiskSkillSynchronizer(skillsDir);
    resetSpies();

    // External edit triggers async reload
    writeSkillFile(skillsDir, 'alpha', 'EXTERNAL_STALE_EDIT', fakeNow + 10_000);
    fakeNow += 3_000;

    let enteredLoad!: () => void;
    const loadEntered = new Promise<void>((resolve) => {
      enteredLoad = resolve;
    });
    let releaseLoad!: () => void;
    const loadBarrier = new Promise<void>((resolve) => {
      releaseLoad = resolve;
    });
    osmatHomeSpies.loadAsyncHook = async () => {
      enteredLoad();
      await loadBarrier;
    };

    const onChanged = vi.fn();
    const asyncReconcile = sync.reconcileIfStaleAsync(registry, onChanged);
    await loadEntered;

    // Concurrent mutation runs while async disk load is in flight
    const patchRes = sync.mutate(
      registry,
      vi.fn(),
      vi.fn(),
      { kind: 'patch', id: 'alpha', patch: { content: 'AUTHORITATIVE_MUTATION' } },
    );
    expect(patchRes.ok).toBe(true);

    releaseLoad();
    expect(await asyncReconcile).toBe(false);
    expect(onChanged).not.toHaveBeenCalled();
    expect(registry.view('alpha')?.content).toBe('AUTHORITATIVE_MUTATION');
  });

  it('detects external edits, deletions, and deleted skillsDir after TTL while preserving builtins', async () => {
    const skillsDir = join(makeTempDir('osmat-skill-ext-'), 'skills');
    writeSkillFile(skillsDir, 'custom-one', 'CUSTOM_V1');

    let fakeNow = 1_700_000_000_000;
    vi.spyOn(Date, 'now').mockImplementation(() => fakeNow);

    const registry = new SkillsRegistry();
    for (const s of await loadDiskSkillsFromOsmatHomeAsync(skillsDir, 'global')) {
      registry.upsertFromDisk(s);
    }
    const builtinCount = registry.list().filter((s) => s.builtin).length;
    expect(builtinCount).toBeGreaterThan(0);

    const sync = new DiskSkillSynchronizer(skillsDir);
    const onChanged = vi.fn();

    // 1. External edit detected after TTL
    writeSkillFile(skillsDir, 'custom-one', 'CUSTOM_V2_EDITED', fakeNow + 5_000);
    fakeNow += 2_500;
    expect(await sync.reconcileIfStaleAsync(registry, onChanged)).toBe(true);
    expect(registry.view('custom-one')?.content).toContain('CUSTOM_V2_EDITED');

    // 2. Deleting entire skillsDir returns 'empty' signature and purges custom skills but keeps builtins
    rmSync(skillsDir, { recursive: true, force: true });
    expect(await computeDiskSkillsSignatureAsync(skillsDir)).toBe('empty');
    expect(computeDiskSkillsSignature(skillsDir)).toBe('empty');

    fakeNow += 2_500;
    expect(await sync.reconcileIfStaleAsync(registry, onChanged)).toBe(true);
    expect(registry.view('custom-one')).toBeUndefined();
    expect(registry.list().filter((s) => s.builtin).length).toBe(builtinCount);
  });
});

describe('resolveWorkspaceSkillsAsync project skill caching & sync-free port', () => {
  it('caches project skills by TTL and signature, invalidates on edit/delete, and avoids sync I/O on port reads', async () => {
    const homeDir = makeTempDir('osmat-ws-home-');
    const wsDir = makeTempDir('osmat-ws-proj-');
    const projSkillsDir = join(wsDir, '.Osmat', 'skills');
    writeSkillFile(join(homeDir, 'skills'), 'global-one', 'GLOBAL_V1');
    const projFile = writeSkillFile(projSkillsDir, 'proj-one', 'PROJ_V1');

    let fakeNow = 1_700_000_000_000;
    vi.spyOn(Date, 'now').mockImplementation(() => fakeNow);

    const store = new ProductStore({ dataDir: homeDir, workspaceRoot: wsDir });
    try {
      resetSpies();

      // Initial async resolution loads project skill once, global is already within TTL
      const first = await resolveWorkspaceSkillsAsync(store, wsDir);
      expect(first.projectSkillIds).toEqual(['proj-one']);
      expect(first.skills.find((s) => s.id === 'proj-one')?.content).toContain('PROJ_V1');
      expect(osmatHomeSpies.computeSigSync).toHaveBeenCalledTimes(0);
      expect(osmatHomeSpies.loadSync).toHaveBeenCalledTimes(0);
      expect(osmatHomeSpies.loadAsync).toHaveBeenCalledTimes(1);

      // Port list() and view() must perform zero synchronous disk I/O
      resetSpies();
      expect(first.registry.list().some((s) => s.id === 'global-one')).toBe(true);
      expect(first.registry.view('global-one')?.content).toContain('GLOBAL_V1');
      expect(first.registry.view('proj-one')?.content).toContain('PROJ_V1');
      expect(osmatHomeSpies.computeSigSync).toHaveBeenCalledTimes(0);
      expect(osmatHomeSpies.loadSync).toHaveBeenCalledTimes(0);

      // Within 2,000 ms TTL -> zero FS calls at all
      fakeNow += 1_000;
      const withinTtl = await resolveWorkspaceSkillsAsync(store, wsDir);
      expect(withinTtl.skills.find((s) => s.id === 'proj-one')?.content).toContain('PROJ_V1');
      expect(osmatHomeSpies.computeSigSync).toHaveBeenCalledTimes(0);
      expect(osmatHomeSpies.computeSigAsync).toHaveBeenCalledTimes(0);
      expect(osmatHomeSpies.loadSync).toHaveBeenCalledTimes(0);
      expect(osmatHomeSpies.loadAsync).toHaveBeenCalledTimes(0);

      // After TTL with unchanged files -> signature check only, zero file body reloads
      fakeNow += 2_500;
      const unchangedAfterTtl = await resolveWorkspaceSkillsAsync(store, wsDir);
      expect(unchangedAfterTtl.skills.find((s) => s.id === 'proj-one')?.content).toContain('PROJ_V1');
      expect(osmatHomeSpies.computeSigAsync).toHaveBeenCalledTimes(2); // global + project
      expect(osmatHomeSpies.loadAsync).toHaveBeenCalledTimes(0);
      expect(osmatHomeSpies.computeSigSync).toHaveBeenCalledTimes(0);
      expect(osmatHomeSpies.loadSync).toHaveBeenCalledTimes(0);

      // After TTL with edited project skill -> reloads project skill
      resetSpies();
      writeSkillFile(projSkillsDir, 'proj-one', 'PROJ_V2_EDITED', fakeNow + 10_000);
      fakeNow += 2_500;
      const edited = await resolveWorkspaceSkillsAsync(store, wsDir);
      expect(edited.skills.find((s) => s.id === 'proj-one')?.content).toContain('PROJ_V2_EDITED');
      expect(osmatHomeSpies.loadAsync).toHaveBeenCalledTimes(1);

      // After TTL with deleted project skill -> removes from projectSkillIds without file reads
      resetSpies();
      rmSync(projFile, { force: true });
      fakeNow += 2_500;
      const deleted = await resolveWorkspaceSkillsAsync(store, wsDir);
      expect(deleted.projectSkillIds).toEqual([]);
      expect(deleted.skills.some((s) => s.id === 'proj-one')).toBe(false);
      expect(osmatHomeSpies.loadAsync).toHaveBeenCalledTimes(0);
    } finally {
      store.close();
    }
  });

  it('bounds the project skill cache to 32 entries with LRU eviction', async () => {
    const homeDir = makeTempDir('osmat-ws-lru-home-');
    const rootDir = makeTempDir('osmat-ws-lru-projects-');
    const workspaces: string[] = [];
    for (let i = 0; i < 34; i += 1) {
      const ws = join(rootDir, `ws-${i}`);
      writeSkillFile(join(ws, '.Osmat', 'skills'), `skill-${i}`, `BODY_${i}`);
      workspaces.push(ws);
    }

    let fakeNow = 1_700_000_000_000;
    vi.spyOn(Date, 'now').mockImplementation(() => fakeNow);

    const store = new ProductStore({ dataDir: homeDir, workspaceRoot: workspaces[0] });
    try {
      for (const ws of workspaces) {
        await resolveWorkspaceSkillsAsync(store, ws);
      }

      // ws-33 (most recent) should still be cached within TTL -> 0 async sig/load calls
      resetSpies();
      await resolveWorkspaceSkillsAsync(store, workspaces[33]);
      expect(osmatHomeSpies.computeSigAsync).toHaveBeenCalledTimes(0);
      expect(osmatHomeSpies.loadAsync).toHaveBeenCalledTimes(0);

      // ws-0 (evicted once cache exceeded 32 entries) must re-scan even within TTL
      resetSpies();
      await resolveWorkspaceSkillsAsync(store, workspaces[0]);
      expect(osmatHomeSpies.computeSigAsync).toHaveBeenCalledTimes(1);
      expect(osmatHomeSpies.loadAsync).toHaveBeenCalledTimes(1);
    } finally {
      store.close();
    }
  });

  it('evicts warm projectSkillCache when project and global skill directories share a real path', async () => {
    const homeDir = makeTempDir('osmat-ws-symlink-home-');
    const wsDir = makeTempDir('osmat-ws-symlink-proj-');
    const projSkillsDir = join(wsDir, '.Osmat', 'skills');
    const projFile = writeSkillFile(projSkillsDir, 'proj-only', 'PROJ_ONLY_V1');

    let fakeNow = 1_700_000_000_000;
    vi.spyOn(Date, 'now').mockImplementation(() => fakeNow);

    const store = new ProductStore({ dataDir: homeDir, workspaceRoot: wsDir });
    try {
      // Warm projectSkillCache while project and global skill dirs are distinct
      const warm = await resolveWorkspaceSkillsAsync(store, wsDir);
      expect(warm.projectSkillIds).toEqual(['proj-only']);

      // Point global skillsDir to the same real path as projectSkillsDir within TTL
      const globalSkillsDir = store.osmatHome!.skillsDir;
      rmSync(globalSkillsDir, { recursive: true, force: true });
      symlinkSync(projSkillsDir, globalSkillsDir, process.platform === 'win32' ? 'junction' : 'dir');

      fakeNow += 500;
      const deduped = await resolveWorkspaceSkillsAsync(store, wsDir);
      expect(deduped.projectSkillIds).toEqual([]);

      // Unlink global skillsDir and remove proj-only within original TTL -> stale entry must have been evicted
      rmSync(globalSkillsDir, { recursive: true, force: true });
      mkdirSync(globalSkillsDir, { recursive: true });
      rmSync(projFile, { force: true });

      fakeNow += 100;
      const afterUnlink = await resolveWorkspaceSkillsAsync(store, wsDir);
      expect(afterUnlink.projectSkillIds).toEqual([]);
    } finally {
      store.close();
    }
  });
});
