import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { OsmatDiskPersistence } from '../src/persistence.js';
import { OsmatHubStore } from '../src/store.js';
import { ProductSqliteEngine, tryLoadNodeSqlite } from '../src/product-sqlite.js';
import { CorruptJsonFileError, readJsonFileSafe } from '../src/product-store-io.js';

function readLegacyMigratedFlag(dataDir: string): string | null {
  const dbPath = join(dataDir, 'osmat-product.db');
  if (!existsSync(dbPath)) return null;
  const db = new DatabaseSync(dbPath);
  try {
    const row = db.prepare("SELECT v FROM kv_store WHERE k = 'legacy_json_migrated'").get() as { v?: string } | undefined;
    return typeof row?.v === 'string' ? row.v : null;
  } finally {
    db.close();
  }
}

describe('Corrupt JSON quarantine & fail-fast boot / legacy migration protection', () => {
  const cleanups: Array<() => void> = [];

  afterEach(() => {
    while (cleanups.length > 0) {
      cleanups.pop()?.();
    }
  });

  function makeTempDir(prefix: string): string {
    const dir = mkdtempSync(join(tmpdir(), prefix));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    return dir;
  }

  it('quarantines truncated state.json with 0o600 backup, throws CorruptJsonFileError, and blocks overwrites', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    cleanups.push(() => warnSpy.mockRestore());

    const dataDir = makeTempDir('osmat-corrupt-state-');
    const statePath = join(dataDir, 'state.json');
    const truncatedPayload = '{"schemaVersion":1,"nextSeq":42,"runs":[{"runId":"run_keep"';
    writeFileSync(statePath, truncatedPayload, 'utf8');

    const persistence = new OsmatDiskPersistence(dataDir, { debounceMs: 0 });
    let caught: unknown;
    try {
      new OsmatHubStore(persistence);
    } catch (err) {
      caught = err;
    }

    expect(caught).toBeInstanceOf(CorruptJsonFileError);
    const corruptErr = caught as CorruptJsonFileError;
    expect(corruptErr.filePath).toBe(statePath);
    expect(corruptErr.backupPath).toBeTruthy();
    expect(corruptErr.message).toContain(statePath);
    expect(corruptErr.message).toContain(corruptErr.backupPath!);
    expect(existsSync(statePath)).toBe(false);

    const backups = readdirSync(dataDir).filter((f) => f.startsWith('state.json.corrupt.') && f.endsWith('.bak'));
    expect(backups).toHaveLength(1);
    const backupFile = join(dataDir, backups[0]!);
    expect(corruptErr.backupPath).toBe(backupFile);
    expect(readFileSync(backupFile, 'utf8')).toBe(truncatedPayload);
    if (process.platform !== 'win32') {
      expect(statSync(backupFile).mode & 0o777).toBe(0o600);
    }

    // Even if scheduleSave + flush is invoked on the persistence handle, no snapshotProvider is bound
    // so state.json is never fabricated or overwritten with empty defaults.
    persistence.scheduleSave();
    await persistence.flush();
    expect(existsSync(statePath)).toBe(false);
    expect(readFileSync(backupFile, 'utf8')).toBe(truncatedPayload);
  });

  it('handles missing, empty, non-object, and unreadable state.json consistently in sync and async loaders', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    cleanups.push(() => warnSpy.mockRestore());

    // 1. Missing state.json -> returns null without creating backups
    const missingDir = makeTempDir('osmat-missing-state-');
    const missingPersistence = new OsmatDiskPersistence(missingDir, { debounceMs: 0 });
    expect(missingPersistence.loadSnapshot()).toBeNull();
    expect(await missingPersistence.loadSnapshotAsync()).toBeNull();
    expect(readdirSync(missingDir)).toHaveLength(0);

    // 2. Empty state.json in loadSnapshotAsync -> quarantined + throws CorruptJsonFileError
    const emptyDir = makeTempDir('osmat-empty-state-');
    writeFileSync(join(emptyDir, 'state.json'), '   \n', 'utf8');
    const emptyPersistence = new OsmatDiskPersistence(emptyDir, { debounceMs: 0 });
    await expect(emptyPersistence.loadSnapshotAsync()).rejects.toBeInstanceOf(CorruptJsonFileError);
    expect(existsSync(join(emptyDir, 'state.json'))).toBe(false);
    const emptyBackups = readdirSync(emptyDir).filter((f) => f.startsWith('state.json.corrupt.') && f.endsWith('.bak'));
    expect(emptyBackups).toHaveLength(1);
    if (process.platform !== 'win32') {
      expect(statSync(join(emptyDir, emptyBackups[0]!)).mode & 0o777).toBe(0o600);
    }

    // 3. Non-object JSON array in state.json -> quarantined + throws CorruptJsonFileError
    const arrayDir = makeTempDir('osmat-array-state-');
    const arrayPayload = '[1,2,3]';
    writeFileSync(join(arrayDir, 'state.json'), arrayPayload, 'utf8');
    const arrayPersistence = new OsmatDiskPersistence(arrayDir, { debounceMs: 0 });
    expect(() => arrayPersistence.loadSnapshot()).toThrow(CorruptJsonFileError);
    const arrayBackups = readdirSync(arrayDir).filter((f) => f.startsWith('state.json.corrupt.') && f.endsWith('.bak'));
    expect(arrayBackups).toHaveLength(1);
    expect(readFileSync(join(arrayDir, arrayBackups[0]!), 'utf8')).toBe(arrayPayload);

    // 4. Unreadable state.json (directory at state.json -> EISDIR) -> throws CorruptJsonFileError
    const unreadableDir = makeTempDir('osmat-eisdir-state-');
    mkdirSync(join(unreadableDir, 'state.json'));
    const unreadablePersistence = new OsmatDiskPersistence(unreadableDir, { debounceMs: 0 });
    expect(() => unreadablePersistence.loadSnapshot()).toThrow(CorruptJsonFileError);
  });

  it('quarantines corrupt legacy product-settings.json, keeps legacy_json_migrated unset, and retries cleanly after repair', () => {
    if (!tryLoadNodeSqlite()) return;
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    cleanups.push(() => warnSpy.mockRestore());

    const dataDir = makeTempDir('osmat-corrupt-settings-');
    const settingsPath = join(dataDir, 'product-settings.json');
    const corruptPayload = '{"theme":"dark",';
    writeFileSync(settingsPath, corruptPayload, 'utf8');
    mkdirSync(join(dataDir, 'sessions'), { recursive: true });
    writeFileSync(
      join(dataDir, 'sessions', 's_good.json'),
      JSON.stringify({ sessionId: 's_good', title: 'Valid Session', entries: [], todos: [] }),
      'utf8',
    );

    let caught: unknown;
    try {
      new ProductSqliteEngine(dataDir, { debounceMs: 0 });
    } catch (err) {
      caught = err;
    }

    expect(caught).toBeInstanceOf(CorruptJsonFileError);
    const corruptErr = caught as CorruptJsonFileError;
    expect(corruptErr.filePath).toBe(settingsPath);
    expect(existsSync(settingsPath)).toBe(false);
    expect(readLegacyMigratedFlag(dataDir)).toBeNull();

    const backups = readdirSync(dataDir).filter((f) => f.startsWith('product-settings.json.corrupt.') && f.endsWith('.bak'));
    expect(backups).toHaveLength(1);
    const backupFile = join(dataDir, backups[0]!);
    expect(readFileSync(backupFile, 'utf8')).toBe(corruptPayload);
    if (process.platform !== 'win32') {
      expect(statSync(backupFile).mode & 0o777).toBe(0o600);
    }

    // Repair product-settings.json and retry boot -> migration succeeds cleanly
    writeFileSync(settingsPath, JSON.stringify({ theme: 'dark' }), 'utf8');
    const engine = new ProductSqliteEngine(dataDir, { debounceMs: 0 });
    cleanups.push(() => engine.close());
    expect(readLegacyMigratedFlag(dataDir)).toBe('1');
    expect(engine.getKvJson<{ theme: string }>('settings')?.theme).toBe('dark');
    expect(engine.getSessionMeta('s_good')?.title).toBe('Valid Session');
  });

  it('quarantines corrupt legacy product-checkpoints.json and product-skills.json without setting legacy_json_migrated', () => {
    if (!tryLoadNodeSqlite()) return;
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    cleanups.push(() => warnSpy.mockRestore());

    // 1. Corrupt product-checkpoints.json
    const cpDir = makeTempDir('osmat-corrupt-cp-');
    const cpPath = join(cpDir, 'product-checkpoints.json');
    const corruptCpPayload = '[{"checkpointId":"cp_1"';
    writeFileSync(cpPath, corruptCpPayload, 'utf8');

    expect(() => new ProductSqliteEngine(cpDir, { debounceMs: 0 })).toThrow(CorruptJsonFileError);
    expect(existsSync(cpPath)).toBe(false);
    expect(readLegacyMigratedFlag(cpDir)).toBeNull();
    const cpBackups = readdirSync(cpDir).filter((f) => f.startsWith('product-checkpoints.json.corrupt.') && f.endsWith('.bak'));
    expect(cpBackups).toHaveLength(1);
    const cpBackupFile = join(cpDir, cpBackups[0]!);
    expect(readFileSync(cpBackupFile, 'utf8')).toBe(corruptCpPayload);
    if (process.platform !== 'win32') {
      expect(statSync(cpBackupFile).mode & 0o777).toBe(0o600);
    }

    // Repair and retry
    writeFileSync(cpPath, JSON.stringify([{ checkpointId: 'cp_1', existedBefore: true }]), 'utf8');
    const cpEngine = new ProductSqliteEngine(cpDir, { debounceMs: 0 });
    cleanups.push(() => cpEngine.close());
    expect(readLegacyMigratedFlag(cpDir)).toBe('1');
    expect(cpEngine.checkpointExists('cp_1')).toBe(true);

    // 2. Wrong root shape in product-skills.json (object instead of array)
    const skillsDir = makeTempDir('osmat-corrupt-skills-');
    const skillsPath = join(skillsDir, 'product-skills.json');
    const wrongSkillsPayload = '{"skills":[]}';
    writeFileSync(skillsPath, wrongSkillsPayload, 'utf8');

    expect(() => new ProductSqliteEngine(skillsDir, { debounceMs: 0 })).toThrow(CorruptJsonFileError);
    expect(existsSync(skillsPath)).toBe(false);
    expect(readLegacyMigratedFlag(skillsDir)).toBeNull();
    const skillBackups = readdirSync(skillsDir).filter((f) => f.startsWith('product-skills.json.corrupt.') && f.endsWith('.bak'));
    expect(skillBackups).toHaveLength(1);
    expect(readFileSync(join(skillsDir, skillBackups[0]!), 'utf8')).toBe(wrongSkillsPayload);
  });

  it('quarantines corrupt or invalid-shape legacy sessions/*.json, aborts migration, and retries after repair', () => {
    if (!tryLoadNodeSqlite()) return;
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    cleanups.push(() => warnSpy.mockRestore());

    // 1. Truncated sessions/s1.json
    const dataDir = makeTempDir('osmat-corrupt-session-file-');
    const sessionsDir = join(dataDir, 'sessions');
    mkdirSync(sessionsDir, { recursive: true });
    const s1Path = join(sessionsDir, 's1.json');
    const truncatedSession = '{"sessionId":"s1","title":"Lost';
    writeFileSync(s1Path, truncatedSession, 'utf8');

    expect(() => new ProductSqliteEngine(dataDir, { debounceMs: 0 })).toThrow(CorruptJsonFileError);
    expect(existsSync(s1Path)).toBe(false);
    expect(readLegacyMigratedFlag(dataDir)).toBeNull();

    const s1Backups = readdirSync(sessionsDir).filter((f) => f.startsWith('s1.json.corrupt.') && f.endsWith('.bak'));
    expect(s1Backups).toHaveLength(1);
    const s1BackupFile = join(sessionsDir, s1Backups[0]!);
    expect(readFileSync(s1BackupFile, 'utf8')).toBe(truncatedSession);
    if (process.platform !== 'win32') {
      expect(statSync(s1BackupFile).mode & 0o777).toBe(0o600);
    }

    // Repair sessions/s1.json and retry -> migrates cleanly and ignores .bak
    writeFileSync(s1Path, JSON.stringify({ sessionId: 's1', title: 'Recovered Session', entries: [], todos: [] }), 'utf8');
    const engine = new ProductSqliteEngine(dataDir, { debounceMs: 0 });
    cleanups.push(() => engine.close());
    expect(readLegacyMigratedFlag(dataDir)).toBe('1');
    expect(engine.getSessionMeta('s1')?.title).toBe('Recovered Session');

    // 2. Session file missing non-empty sessionId
    const badIdDir = makeTempDir('osmat-missing-sid-');
    const badSessionsDir = join(badIdDir, 'sessions');
    mkdirSync(badSessionsDir, { recursive: true });
    const badPath = join(badSessionsDir, 'bad.json');
    const badPayload = '{"sessionId":"   ","title":"No ID"}';
    writeFileSync(badPath, badPayload, 'utf8');

    expect(() => new ProductSqliteEngine(badIdDir, { debounceMs: 0 })).toThrow(CorruptJsonFileError);
    expect(existsSync(badPath)).toBe(false);
    expect(readLegacyMigratedFlag(badIdDir)).toBeNull();
    const badBackups = readdirSync(badSessionsDir).filter((f) => f.startsWith('bad.json.corrupt.') && f.endsWith('.bak'));
    expect(badBackups).toHaveLength(1);
    expect(readFileSync(join(badSessionsDir, badBackups[0]!), 'utf8')).toBe(badPayload);
  });

  it('keeps readJsonFileSafe non-mutating for external JSON files', () => {
    const extDir = makeTempDir('osmat-external-json-');
    const extPath = join(extDir, 'settings.json');
    const malformed = '{"effort":';
    writeFileSync(extPath, malformed, 'utf8');

    expect(readJsonFileSafe(extPath)).toBeNull();
    expect(existsSync(extPath)).toBe(true);
    expect(readFileSync(extPath, 'utf8')).toBe(malformed);
    expect(readdirSync(extDir)).toEqual(['settings.json']);
  });
});
