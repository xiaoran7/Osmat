import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { OsmatDiskPersistence } from '../src/persistence.js';
import { OsmatHubStore } from '../src/store.js';
import { ProductSqliteEngine, tryLoadNodeSqlite } from '../src/product-sqlite.js';
import { ProductStore } from '../src/product-store.js';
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

describe('Corrupt JSON backup preservation & fail-fast boot / legacy migration protection', () => {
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

  it('preserves corrupt state.json + single 0o600 backup across consecutive restarts until repaired or removed', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    cleanups.push(() => warnSpy.mockRestore());

    const dataDir = makeTempDir('osmat-corrupt-state-');
    const statePath = join(dataDir, 'state.json');
    const truncatedPayload = '{"schemaVersion":1,"nextSeq":42,"runs":[{"runId":"run_keep"';
    writeFileSync(statePath, truncatedPayload, 'utf8');

    // Boot #1: fails fast, creates one 0o600 backup, leaves original intact, does not bind snapshotProvider
    const persistence1 = new OsmatDiskPersistence(dataDir, { debounceMs: 0 });
    let firstErr: unknown;
    try {
      new OsmatHubStore(persistence1);
    } catch (err) {
      firstErr = err;
    }

    expect(firstErr).toBeInstanceOf(CorruptJsonFileError);
    const corruptErr1 = firstErr as CorruptJsonFileError;
    expect(corruptErr1.filePath).toBe(statePath);
    expect(corruptErr1.backupPath).toBeTruthy();
    expect(corruptErr1.message).toContain(statePath);
    expect(corruptErr1.message).toContain(corruptErr1.backupPath!);
    expect(existsSync(statePath)).toBe(true);
    expect(readFileSync(statePath, 'utf8')).toBe(truncatedPayload);

    const backupsAfterFirst = readdirSync(dataDir).filter((f) => f.startsWith('state.json.corrupt.') && f.endsWith('.bak'));
    expect(backupsAfterFirst).toHaveLength(1);
    const backupFile = join(dataDir, backupsAfterFirst[0]!);
    expect(corruptErr1.backupPath).toBe(backupFile);
    expect(readFileSync(backupFile, 'utf8')).toBe(truncatedPayload);
    if (process.platform !== 'win32') {
      expect(statSync(backupFile).mode & 0o777).toBe(0o600);
    }

    // Even if scheduleSave + flush is invoked on the failed persistence handle, state.json is never overwritten.
    persistence1.scheduleSave();
    await persistence1.flush();
    expect(readFileSync(statePath, 'utf8')).toBe(truncatedPayload);

    // Boot #2 (automatic restart): must STILL fail fast instead of booting empty, and must NOT duplicate .bak files.
    const persistence2 = new OsmatDiskPersistence(dataDir, { debounceMs: 0 });
    let secondErr: unknown;
    try {
      new OsmatHubStore(persistence2);
    } catch (err) {
      secondErr = err;
    }
    expect(secondErr).toBeInstanceOf(CorruptJsonFileError);
    expect((secondErr as CorruptJsonFileError).backupPath).toBe(backupFile);
    await expect(persistence2.loadSnapshotAsync()).rejects.toBeInstanceOf(CorruptJsonFileError);

    const backupsAfterSecond = readdirSync(dataDir).filter((f) => f.startsWith('state.json.corrupt.') && f.endsWith('.bak'));
    expect(backupsAfterSecond).toHaveLength(1);
    expect(readFileSync(statePath, 'utf8')).toBe(truncatedPayload);

    // Boot #3a (user repairs state.json): boots cleanly with recovered snapshot while keeping backup intact.
    writeFileSync(
      statePath,
      JSON.stringify({
        schemaVersion: 1,
        savedAt: '2026-12-25T00:00:00.000Z',
        nextSeq: 43,
        shizukuArmed: true,
        termuxPaired: false,
        runs: [],
        parkedRuns: [],
        approvals: [],
        skills: [],
      }),
      'utf8',
    );
    const repairedStore = new OsmatHubStore(new OsmatDiskPersistence(dataDir, { debounceMs: 0 }));
    expect(repairedStore.toSnapshot().shizukuArmed).toBe(true);
    expect(existsSync(backupFile)).toBe(true);

    // Boot #3b (user explicitly removes corrupt state.json to confirm reset): boots cleanly with empty defaults while backup stays preserved.
    const resetDir = makeTempDir('osmat-reset-state-');
    const resetStatePath = join(resetDir, 'state.json');
    writeFileSync(resetStatePath, truncatedPayload, 'utf8');
    expect(() => new OsmatHubStore(new OsmatDiskPersistence(resetDir, { debounceMs: 0 }))).toThrow(CorruptJsonFileError);
    expect(() => new OsmatHubStore(new OsmatDiskPersistence(resetDir, { debounceMs: 0 }))).toThrow(CorruptJsonFileError);
    rmSync(resetStatePath);
    const resetStore = new OsmatHubStore(new OsmatDiskPersistence(resetDir, { debounceMs: 0 }));
    expect(resetStore.toSnapshot().runs).toEqual([]);
    const resetBackups = readdirSync(resetDir).filter((f) => f.startsWith('state.json.corrupt.') && f.endsWith('.bak'));
    expect(resetBackups).toHaveLength(1);
  });

  it('handles missing, empty, non-object, and unreadable state.json consistently across sync/async and repeated boots', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    cleanups.push(() => warnSpy.mockRestore());

    // 1. Missing state.json -> returns null without creating backups
    const missingDir = makeTempDir('osmat-missing-state-');
    const missingPersistence = new OsmatDiskPersistence(missingDir, { debounceMs: 0 });
    expect(missingPersistence.loadSnapshot()).toBeNull();
    expect(await missingPersistence.loadSnapshotAsync()).toBeNull();
    expect(readdirSync(missingDir)).toHaveLength(0);

    // 2. Empty state.json in loadSnapshotAsync -> preserved backup + throws CorruptJsonFileError on repeated calls
    const emptyDir = makeTempDir('osmat-empty-state-');
    const emptyStatePath = join(emptyDir, 'state.json');
    writeFileSync(emptyStatePath, '   \n', 'utf8');
    const emptyPersistence = new OsmatDiskPersistence(emptyDir, { debounceMs: 0 });
    await expect(emptyPersistence.loadSnapshotAsync()).rejects.toBeInstanceOf(CorruptJsonFileError);
    await expect(emptyPersistence.loadSnapshotAsync()).rejects.toBeInstanceOf(CorruptJsonFileError);
    expect(existsSync(emptyStatePath)).toBe(true);
    const emptyBackups = readdirSync(emptyDir).filter((f) => f.startsWith('state.json.corrupt.') && f.endsWith('.bak'));
    expect(emptyBackups).toHaveLength(1);
    if (process.platform !== 'win32') {
      expect(statSync(join(emptyDir, emptyBackups[0]!)).mode & 0o777).toBe(0o600);
    }

    // 3. Non-object JSON array in state.json -> preserved backup + throws CorruptJsonFileError on repeated calls
    const arrayDir = makeTempDir('osmat-array-state-');
    const arrayStatePath = join(arrayDir, 'state.json');
    const arrayPayload = '[1,2,3]';
    writeFileSync(arrayStatePath, arrayPayload, 'utf8');
    const arrayPersistence = new OsmatDiskPersistence(arrayDir, { debounceMs: 0 });
    expect(() => arrayPersistence.loadSnapshot()).toThrow(CorruptJsonFileError);
    expect(() => arrayPersistence.loadSnapshot()).toThrow(CorruptJsonFileError);
    expect(existsSync(arrayStatePath)).toBe(true);
    const arrayBackups = readdirSync(arrayDir).filter((f) => f.startsWith('state.json.corrupt.') && f.endsWith('.bak'));
    expect(arrayBackups).toHaveLength(1);
    expect(readFileSync(join(arrayDir, arrayBackups[0]!), 'utf8')).toBe(arrayPayload);

    // 4. Unreadable state.json (directory at state.json -> EISDIR) -> throws CorruptJsonFileError on repeated calls
    const unreadableDir = makeTempDir('osmat-eisdir-state-');
    mkdirSync(join(unreadableDir, 'state.json'));
    const unreadablePersistence = new OsmatDiskPersistence(unreadableDir, { debounceMs: 0 });
    expect(() => unreadablePersistence.loadSnapshot()).toThrow(CorruptJsonFileError);
    expect(() => unreadablePersistence.loadSnapshot()).toThrow(CorruptJsonFileError);
  });

  it('keeps corrupt legacy product-settings.json pending across consecutive restarts, leaves legacy_json_migrated unset, and retries after repair', () => {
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

    // Boot #1
    let caught: unknown;
    try {
      new ProductSqliteEngine(dataDir, { debounceMs: 0 });
    } catch (err) {
      caught = err;
    }

    expect(caught).toBeInstanceOf(CorruptJsonFileError);
    const corruptErr = caught as CorruptJsonFileError;
    expect(corruptErr.filePath).toBe(settingsPath);
    expect(existsSync(settingsPath)).toBe(true);
    expect(readLegacyMigratedFlag(dataDir)).toBeNull();

    // Boot #2 (automatic restart): must STILL fail fast, keep legacy_json_migrated unset, and reuse existing backup.
    let secondCaught: unknown;
    try {
      new ProductSqliteEngine(dataDir, { debounceMs: 0 });
    } catch (err) {
      secondCaught = err;
    }
    expect(secondCaught).toBeInstanceOf(CorruptJsonFileError);
    expect((secondCaught as CorruptJsonFileError).backupPath).toBe(corruptErr.backupPath);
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

  it('keeps corrupt legacy product-checkpoints.json and product-skills.json pending across restarts until repaired or removed', () => {
    if (!tryLoadNodeSqlite()) return;
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    cleanups.push(() => warnSpy.mockRestore());

    // 1. Corrupt product-checkpoints.json -> fails on both Boot #1 and Boot #2, recovers after repair
    const cpDir = makeTempDir('osmat-corrupt-cp-');
    const cpPath = join(cpDir, 'product-checkpoints.json');
    const corruptCpPayload = '[{"checkpointId":"cp_1"';
    writeFileSync(cpPath, corruptCpPayload, 'utf8');

    expect(() => new ProductSqliteEngine(cpDir, { debounceMs: 0 })).toThrow(CorruptJsonFileError);
    expect(() => new ProductSqliteEngine(cpDir, { debounceMs: 0 })).toThrow(CorruptJsonFileError);
    expect(existsSync(cpPath)).toBe(true);
    expect(readLegacyMigratedFlag(cpDir)).toBeNull();
    const cpBackups = readdirSync(cpDir).filter((f) => f.startsWith('product-checkpoints.json.corrupt.') && f.endsWith('.bak'));
    expect(cpBackups).toHaveLength(1);
    const cpBackupFile = join(cpDir, cpBackups[0]!);
    expect(readFileSync(cpBackupFile, 'utf8')).toBe(corruptCpPayload);
    if (process.platform !== 'win32') {
      expect(statSync(cpBackupFile).mode & 0o777).toBe(0o600);
    }

    writeFileSync(cpPath, JSON.stringify([{ checkpointId: 'cp_1', existedBefore: true }]), 'utf8');
    const cpEngine = new ProductSqliteEngine(cpDir, { debounceMs: 0 });
    cleanups.push(() => cpEngine.close());
    expect(readLegacyMigratedFlag(cpDir)).toBe('1');
    expect(cpEngine.checkpointExists('cp_1')).toBe(true);

    // 2. Wrong root shape in product-skills.json -> fails on Boot #1 and Boot #2; removing file confirms reset
    const skillsDir = makeTempDir('osmat-corrupt-skills-');
    const skillsPath = join(skillsDir, 'product-skills.json');
    const wrongSkillsPayload = '{"skills":[]}';
    writeFileSync(skillsPath, wrongSkillsPayload, 'utf8');

    expect(() => new ProductSqliteEngine(skillsDir, { debounceMs: 0 })).toThrow(CorruptJsonFileError);
    expect(() => new ProductSqliteEngine(skillsDir, { debounceMs: 0 })).toThrow(CorruptJsonFileError);
    expect(existsSync(skillsPath)).toBe(true);
    expect(readLegacyMigratedFlag(skillsDir)).toBeNull();
    const skillBackups = readdirSync(skillsDir).filter((f) => f.startsWith('product-skills.json.corrupt.') && f.endsWith('.bak'));
    expect(skillBackups).toHaveLength(1);
    expect(readFileSync(join(skillsDir, skillBackups[0]!), 'utf8')).toBe(wrongSkillsPayload);

    rmSync(skillsPath);
    const resetSkillsEngine = new ProductSqliteEngine(skillsDir, { debounceMs: 0 });
    cleanups.push(() => resetSkillsEngine.close());
    expect(readLegacyMigratedFlag(skillsDir)).toBe('1');
    expect(existsSync(join(skillsDir, skillBackups[0]!))).toBe(true);
  });

  it('keeps corrupt or invalid-shape legacy sessions/*.json pending across restarts and retries cleanly after repair', () => {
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
    expect(() => new ProductSqliteEngine(dataDir, { debounceMs: 0 })).toThrow(CorruptJsonFileError);
    expect(existsSync(s1Path)).toBe(true);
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
    expect(() => new ProductSqliteEngine(badIdDir, { debounceMs: 0 })).toThrow(CorruptJsonFileError);
    expect(existsSync(badPath)).toBe(true);
    expect(readLegacyMigratedFlag(badIdDir)).toBeNull();
    const badBackups = readdirSync(badSessionsDir).filter((f) => f.startsWith('bad.json.corrupt.') && f.endsWith('.bak'));
    expect(badBackups).toHaveLength(1);
    expect(readFileSync(join(badSessionsDir, badBackups[0]!), 'utf8')).toBe(badPayload);
  });

  it('keeps corrupt, empty, or non-array legacy product-sessions.json pending across restarts and migrates cleanly after repair or removal', () => {
    if (!tryLoadNodeSqlite()) return;
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    cleanups.push(() => warnSpy.mockRestore());

    // 1. Malformed JSON in product-sessions.json -> repeated boots fail fast with one 0o600 backup,
    //    never set legacy_json_migrated, never quarantine SQLite DB, and migrate cleanly once repaired.
    const malformedDir = makeTempDir('osmat-corrupt-legacy-sessions-');
    const malformedPath = join(malformedDir, 'product-sessions.json');
    const malformedPayload = '[{"sessionId":"sess_cn_01","title":"受损会话"';
    writeFileSync(malformedPath, malformedPayload, 'utf8');

    let firstErr: unknown;
    try {
      new ProductStore({ dataDir: malformedDir });
    } catch (err) {
      firstErr = err;
    }
    expect(firstErr).toBeInstanceOf(CorruptJsonFileError);
    const corruptErr1 = firstErr as CorruptJsonFileError;
    expect(corruptErr1.filePath).toBe(malformedPath);
    expect(existsSync(malformedPath)).toBe(true);
    expect(readFileSync(malformedPath, 'utf8')).toBe(malformedPayload);
    expect(readLegacyMigratedFlag(malformedDir)).toBeNull();
    expect(readdirSync(malformedDir).filter((f) => f.includes('osmat-product.db.corrupt') || f.includes('recovery-pending'))).toEqual([]);

    let secondErr: unknown;
    try {
      new ProductSqliteEngine(malformedDir, { debounceMs: 0 });
    } catch (err) {
      secondErr = err;
    }
    expect(secondErr).toBeInstanceOf(CorruptJsonFileError);
    expect((secondErr as CorruptJsonFileError).backupPath).toBe(corruptErr1.backupPath);
    expect(readLegacyMigratedFlag(malformedDir)).toBeNull();

    const malformedBackups = readdirSync(malformedDir).filter((f) => f.startsWith('product-sessions.json.corrupt.') && f.endsWith('.bak'));
    expect(malformedBackups).toHaveLength(1);
    const backupFile = join(malformedDir, malformedBackups[0]!);
    expect(readFileSync(backupFile, 'utf8')).toBe(malformedPayload);
    if (process.platform !== 'win32') {
      expect(statSync(backupFile).mode & 0o777).toBe(0o600);
    }

    // Repair product-sessions.json with Chinese text, emoji, and long tool output -> migrates cleanly
    const longToolOutput = `日志开始：${'中文输出_🚀_'.repeat(600)}结束`;
    writeFileSync(
      malformedPath,
      JSON.stringify([
        {
          sessionId: 'sess_cn_01',
          title: '中文会话恢复 🚀',
          pinned: true,
          archived: false,
          workspaceLabel: 'ws',
          modelId: 'openai/gpt-5.4',
          harnessMode: 'pi-sovereign',
          executionPlane: 'hybrid-auto',
          createdAt: '2026-12-20T00:00:00.000Z',
          updatedAt: '2026-12-20T00:01:00.000Z',
          entries: [
            { id: 'e_1', kind: 'user', text: '请检查构建日志 🔍', createdAt: '2026-12-20T00:00:10.000Z' },
            { id: 'e_2', kind: 'tool_result', toolName: 'shell', text: longToolOutput, createdAt: '2026-12-20T00:00:20.000Z' },
          ],
          todos: [],
        },
      ]),
      'utf8',
    );
    const repairedStore = new ProductStore({ dataDir: malformedDir });
    cleanups.push(() => repairedStore.close());
    expect(readLegacyMigratedFlag(malformedDir)).toBe('1');
    expect(existsSync(malformedPath)).toBe(false);
    expect(existsSync(backupFile)).toBe(true);
    const recovered = repairedStore.getSession('sess_cn_01');
    expect(recovered?.title).toBe('中文会话恢复 🚀');
    expect(recovered?.entries).toHaveLength(2);
    expect(recovered?.entries[1]?.text).toBe(longToolOutput);

    // 2. Empty product-sessions.json -> repeated boots fail fast with one 0o600 backup, no migration committed
    const emptyDir = makeTempDir('osmat-empty-legacy-sessions-');
    const emptyPath = join(emptyDir, 'product-sessions.json');
    writeFileSync(emptyPath, '   \n', 'utf8');

    expect(() => new ProductSqliteEngine(emptyDir, { debounceMs: 0 })).toThrow(CorruptJsonFileError);
    expect(() => new ProductSqliteEngine(emptyDir, { debounceMs: 0 })).toThrow(CorruptJsonFileError);
    expect(existsSync(emptyPath)).toBe(true);
    expect(readLegacyMigratedFlag(emptyDir)).toBeNull();
    const emptyBackups = readdirSync(emptyDir).filter((f) => f.startsWith('product-sessions.json.corrupt.') && f.endsWith('.bak'));
    expect(emptyBackups).toHaveLength(1);
    if (process.platform !== 'win32') {
      expect(statSync(join(emptyDir, emptyBackups[0]!)).mode & 0o777).toBe(0o600);
    }

    // 3. Non-array JSON in product-sessions.json -> repeated boots fail fast; explicit removal allows clean empty start
    const nonArrayDir = makeTempDir('osmat-nonarray-legacy-sessions-');
    const nonArrayPath = join(nonArrayDir, 'product-sessions.json');
    const nonArrayPayload = '{"sessions":[]}';
    writeFileSync(nonArrayPath, nonArrayPayload, 'utf8');

    expect(() => new ProductSqliteEngine(nonArrayDir, { debounceMs: 0 })).toThrow(CorruptJsonFileError);
    expect(() => new ProductSqliteEngine(nonArrayDir, { debounceMs: 0 })).toThrow(CorruptJsonFileError);
    expect(existsSync(nonArrayPath)).toBe(true);
    expect(readLegacyMigratedFlag(nonArrayDir)).toBeNull();
    const nonArrayBackups = readdirSync(nonArrayDir).filter((f) => f.startsWith('product-sessions.json.corrupt.') && f.endsWith('.bak'));
    expect(nonArrayBackups).toHaveLength(1);
    expect(readFileSync(join(nonArrayDir, nonArrayBackups[0]!), 'utf8')).toBe(nonArrayPayload);

    rmSync(nonArrayPath);
    const resetEngine = new ProductSqliteEngine(nonArrayDir, { debounceMs: 0 });
    cleanups.push(() => resetEngine.close());
    expect(readLegacyMigratedFlag(nonArrayDir)).toBe('1');
    expect(resetEngine.listSessionMeta(true)).toEqual([]);
    expect(existsSync(join(nonArrayDir, nonArrayBackups[0]!))).toBe(true);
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
