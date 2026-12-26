import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_DIY_PROFILE } from '@osmat/plugins';
import { bootstrapScopedAgentContext } from '../src/context-bootstrap.js';
import { ensureOsmatHomeLayout, readOsmatMemoryFileSafe, type OsmatConfigDiagnostic } from '../src/osmat-home.js';
import { OsmatDiskPersistence } from '../src/persistence.js';
import { rowToSessionMeta, tryLoadNodeSqlite } from '../src/product-sqlite-schema.js';
import { ProductStore } from '../src/product-store.js';
import { OsmatHubStore } from '../src/store.js';

describe('server startup resilience guards (memory reads, SQLite rows, diyProfile snapshots)', () => {
  const cleanups: Array<() => void> = [];

  afterEach(() => {
    vi.restoreAllMocks();
    while (cleanups.length > 0) {
      cleanups.pop()?.();
    }
  });

  it('guards MEMORY.md and USER.md directories (EISDIR) without crashing or overwriting them', () => {
    const tmpRoot = mkdtempSync(join(tmpdir(), 'osmat-eisdir-guard-'));
    const dataDir = join(tmpRoot, '.Osmat');
    const wsDir = join(tmpRoot, 'ws');
    cleanups.push(() => rmSync(tmpRoot, { recursive: true, force: true }));

    const memoryDir = join(dataDir, 'memory');
    const memFileAsDir = join(memoryDir, 'MEMORY.md');
    const userFileAsDir = join(memoryDir, 'USER.md');
    mkdirSync(memFileAsDir, { recursive: true });
    mkdirSync(userFileAsDir, { recursive: true });
    writeFileSync(join(memFileAsDir, 'keep.txt'), 'do-not-overwrite', 'utf8');

    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined);

    const store = new ProductStore({ dataDir, workspaceRoot: wsDir });
    cleanups.push(() => store.close());
    expect(statSync(memFileAsDir).isDirectory()).toBe(true);
    expect(statSync(userFileAsDir).isDirectory()).toBe(true);
    expect(readFileSync(join(memFileAsDir, 'keep.txt'), 'utf8')).toBe('do-not-overwrite');
    expect(store.osmatHome?.configDiagnostics).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ code: 'MEMORY_PATH_NOT_FILE', field: 'memory/MEMORY.md' }),
        expect.objectContaining({ code: 'MEMORY_PATH_NOT_FILE', field: 'memory/USER.md' }),
      ]),
    );

    const ctx = bootstrapScopedAgentContext({ osmatHomeDir: dataDir, workspaceDir: wsDir });
    expect(ctx.layout.configDiagnostics).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ code: 'MEMORY_PATH_NOT_FILE', field: 'memory/MEMORY.md' }),
        expect.objectContaining({ code: 'MEMORY_PATH_NOT_FILE', field: 'memory/USER.md' }),
      ]),
    );
    expect(warnSpy).toHaveBeenCalled();
  });

  it('preserves legacy root MEMORY.md migration for regular files while isolating directory legacy paths', () => {
    const tmpRoot = mkdtempSync(join(tmpdir(), 'osmat-legacy-mem-'));
    cleanups.push(() => rmSync(tmpRoot, { recursive: true, force: true }));

    // Case 1: readable legacy regular file migrates cleanly
    const goodHome = join(tmpRoot, 'good-home');
    mkdirSync(goodHome, { recursive: true });
    writeFileSync(join(goodHome, 'MEMORY.md'), 'Legacy memory note\n', 'utf8');
    writeFileSync(join(goodHome, 'USER.md'), 'Legacy user note\n', 'utf8');

    const goodLayout = ensureOsmatHomeLayout(goodHome);
    expect(readFileSync(goodLayout.memoryFile, 'utf8')).toBe('Legacy memory note\n');
    expect(readFileSync(goodLayout.userMemoryFile, 'utf8')).toBe('Legacy user note\n');
    expect(goodLayout.configDiagnostics).toEqual([]);

    // Case 2: legacy root MEMORY.md is a directory -> logs warning + diagnostic, still initializes
    const badHome = join(tmpRoot, 'bad-home');
    mkdirSync(join(badHome, 'MEMORY.md'), { recursive: true });
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined);

    const badLayout = ensureOsmatHomeLayout(badHome);
    expect(existsSync(badLayout.memoryFile)).toBe(true);
    expect(readFileSync(badLayout.memoryFile, 'utf8')).toBe('');
    expect(badLayout.configDiagnostics).toEqual([
      expect.objectContaining({ code: 'MEMORY_PATH_NOT_FILE', field: 'MEMORY.md' }),
    ]);
    expect(warnSpy).toHaveBeenCalled();
  });

  it('guards unreadable MEMORY.md files (EACCES) with diagnostics instead of crashing startup', () => {
    const isPosixNonRoot = process.platform !== 'win32' && typeof process.getuid === 'function' && process.getuid() !== 0;
    if (!isPosixNonRoot) return;

    const tmpRoot = mkdtempSync(join(tmpdir(), 'osmat-eacces-guard-'));
    const dataDir = join(tmpRoot, '.Osmat');
    const wsDir = join(tmpRoot, 'ws');
    const memDir = join(dataDir, 'memory');
    const memFile = join(memDir, 'MEMORY.md');
    mkdirSync(memDir, { recursive: true });
    writeFileSync(memFile, 'secret memory\n', 'utf8');
    chmodSync(memFile, 0o000);
    cleanups.push(() => {
      try { chmodSync(memFile, 0o600); } catch { /* ignore */ }
      rmSync(tmpRoot, { recursive: true, force: true });
    });

    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const diags: OsmatConfigDiagnostic[] = [];
    expect(readOsmatMemoryFileSafe(memFile, diags, 'memory/MEMORY.md')).toBeNull();
    expect(diags).toEqual([expect.objectContaining({ code: 'MEMORY_READ_ERROR', field: 'memory/MEMORY.md' })]);

    const store = new ProductStore({ dataDir, workspaceRoot: wsDir });
    cleanups.push(() => store.close());
    expect(store.osmatHome?.configDiagnostics).toEqual(
      expect.arrayContaining([expect.objectContaining({ code: 'MEMORY_READ_ERROR', field: 'memory/MEMORY.md' })]),
    );

    const ctx = bootstrapScopedAgentContext({ osmatHomeDir: dataDir, workspaceDir: wsDir });
    expect(ctx.layout.configDiagnostics).toEqual(
      expect.arrayContaining([expect.objectContaining({ code: 'MEMORY_READ_ERROR', field: 'memory/MEMORY.md' })]),
    );
    expect(warnSpy).toHaveBeenCalled();
  });

  it('isolates malformed allowed_tools_json rows with least-privilege [] fallback and without quarantining SQLite', () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined);

    // Direct rowToSessionMeta checks: malformed JSON and non-array JSON
    const badJsonMeta = rowToSessionMeta({
      session_id: 'sess_bad_json',
      title: 'Broken JSON',
      allowed_tools_json: '{not-valid-json',
    });
    expect(badJsonMeta.allowedTools).toBeUndefined();

    const nonArrayMeta = rowToSessionMeta({
      session_id: 'sess_non_array',
      title: 'Non-array JSON',
      allowed_tools_json: '{"tool":"shell"}',
    });
    expect(nonArrayMeta.allowedTools).toBeUndefined();
    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('sess_bad_json'));
    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('sess_non_array'));

    // End-to-end ProductStore SQLite boot check
    const sqliteMod = tryLoadNodeSqlite();
    if (!sqliteMod) return;

    const tmpRoot = mkdtempSync(join(tmpdir(), 'osmat-sqlite-allowed-tools-'));
    const dataDir = join(tmpRoot, 'data');
    cleanups.push(() => rmSync(tmpRoot, { recursive: true, force: true }));

    const firstStore = new ProductStore({ dataDir });
    const healthy = firstStore.createSession({ title: 'Healthy session' });
    const corrupt = firstStore.createSession({ title: 'Corrupt tools session' });
    firstStore.allowToolInSession(healthy.sessionId, 'read_file');
    firstStore.allowToolInSession(corrupt.sessionId, 'run_shell');
    firstStore.close();

    // Corrupt only the single session row's allowed_tools_json column
    const dbPath = join(dataDir, 'osmat-product.db');
    const rawDb = new sqliteMod.DatabaseSync(dbPath);
    try {
      rawDb.prepare('UPDATE sessions SET allowed_tools_json = ? WHERE session_id = ?').run('{broken', corrupt.sessionId);
    } finally {
      rawDb.close();
    }

    const reopened = new ProductStore({ dataDir });
    cleanups.push(() => reopened.close());

    // Healthy database was NOT quarantined
    expect(readdirSync(dataDir).some((name) => name.includes('.corrupt.'))).toBe(false);
    expect(reopened.getSession(healthy.sessionId)?.allowedTools).toEqual(['read_file']);
    expect(reopened.getSession(corrupt.sessionId)?.allowedTools).toBeUndefined();
    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining(corrupt.sessionId));
  });

  it('validates malformed diyProfile snapshots in OsmatHubStore without crashing and logs leaf warnings', () => {
    const tmpRoot = mkdtempSync(join(tmpdir(), 'osmat-hub-snapshot-'));
    cleanups.push(() => rmSync(tmpRoot, { recursive: true, force: true }));

    const malformedSnapshot = {
      schemaVersion: 1,
      savedAt: '2026-12-25T00:00:00.000Z',
      nextSeq: 5,
      shizukuArmed: false,
      termuxPaired: false,
      diyProfile: {
        profileName: 'Recovered Hub',
        forcedGuards: 'not-an-array',
        enabledPlugins: 123,
        tierOverrides: ['bad-array'],
        liveApiKey: 'sk-bad\r\nX-Injected: 1',
      },
      runs: [],
      parkedRuns: [],
      approvals: [],
      skills: [],
    };
    writeFileSync(join(tmpRoot, 'state.json'), JSON.stringify(malformedSnapshot), 'utf8');

    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const persistence = new OsmatDiskPersistence(tmpRoot);
    const hubStore = new OsmatHubStore(persistence);
    const profile = hubStore.getDiyProfile();

    expect(profile.profileName).toBe('Recovered Hub');
    expect(profile.forcedGuards).toEqual(DEFAULT_DIY_PROFILE.forcedGuards);
    expect(profile.enabledPlugins).toEqual(DEFAULT_DIY_PROFILE.enabledPlugins);
    expect(profile.tierOverrides).toEqual(DEFAULT_DIY_PROFILE.tierOverrides);
    expect(profile.liveApiKey).toBe(DEFAULT_DIY_PROFILE.liveApiKey);
    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('forcedGuards'));
    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('liveApiKey'));
  });
});
