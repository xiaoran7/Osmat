import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('../src/product-sqlite.js', async () => {
  const actual = await vi.importActual<typeof import('../src/product-sqlite.js')>('../src/product-sqlite.js');
  return {
    ...actual,
    tryLoadNodeSqlite: () => null,
  };
});

import { ProductStore } from '../src/product-store.js';
import { CorruptJsonFileError, loadPersistedSessions } from '../src/product-store-io.js';

describe('ProductStore JSON fallback strict corruption handling', () => {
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

  function expectCorruptBootFailure(dataDir: string, expectedFilePath: string, expectedPayload: string): string {
    let firstErr: unknown;
    try {
      new ProductStore({ dataDir });
    } catch (err) {
      firstErr = err;
    }
    expect(firstErr).toBeInstanceOf(CorruptJsonFileError);
    const err1 = firstErr as CorruptJsonFileError;
    expect(err1.filePath).toBe(expectedFilePath);
    expect(err1.backupPath).toBeTruthy();
    expect(existsSync(expectedFilePath)).toBe(true);
    expect(readFileSync(expectedFilePath, 'utf8')).toBe(expectedPayload);

    const backupFile = err1.backupPath!;
    expect(existsSync(backupFile)).toBe(true);
    expect(readFileSync(backupFile, 'utf8')).toBe(expectedPayload);
    if (process.platform !== 'win32') {
      expect(statSync(backupFile).mode & 0o777).toBe(0o600);
    }

    // Repeated restart must still fail fast and reuse the same backup idempotently
    let secondErr: unknown;
    try {
      new ProductStore({ dataDir });
    } catch (err) {
      secondErr = err;
    }
    expect(secondErr).toBeInstanceOf(CorruptJsonFileError);
    expect((secondErr as CorruptJsonFileError).backupPath).toBe(backupFile);
    expect(readFileSync(expectedFilePath, 'utf8')).toBe(expectedPayload);
    return backupFile;
  }

  it('fails fast with idempotent backup on truncated or invalid-shape sessions/<id>.json in JSON fallback mode', () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    cleanups.push(() => warnSpy.mockRestore());

    const dataDir = makeTempDir('osmat-json-fallback-corrupt-session-');
    const sessionsDir = join(dataDir, 'sessions');
    mkdirSync(sessionsDir, { recursive: true });
    writeFileSync(
      join(sessionsDir, 'sess-good.json'),
      JSON.stringify({ sessionId: 'sess-good', title: '正常中文会话 🚀', entries: [], todos: [] }),
      'utf8',
    );
    const corruptPath = join(sessionsDir, 'sess-corrupt.json');
    const truncatedPayload = '{"sessionId":"sess-corrupt","title":"截断的中文会话';
    writeFileSync(corruptPath, truncatedPayload, 'utf8');

    const backupFile = expectCorruptBootFailure(dataDir, corruptPath, truncatedPayload);
    const backups = readdirSync(sessionsDir).filter((f) => f.startsWith('sess-corrupt.json.corrupt.') && f.endsWith('.bak'));
    expect(backups).toHaveLength(1);
    expect(warnSpy).toHaveBeenCalled();

    // Repair and reboot cleanly in JSON fallback mode without losing backup
    writeFileSync(
      corruptPath,
      JSON.stringify({ sessionId: 'sess-corrupt', title: '恢复的会话 ✅', entries: [], todos: [] }),
      'utf8',
    );
    const store = new ProductStore({ dataDir });
    cleanups.push(() => store.close());
    expect(store.isSqliteEnabled()).toBe(false);
    expect(store.getSession('sess-good')?.title).toBe('正常中文会话 🚀');
    expect(store.getSession('sess-corrupt')?.title).toBe('恢复的会话 ✅');
    expect(existsSync(backupFile)).toBe(true);

    // Invalid shape (blank sessionId) also fails fast
    const badIdDir = makeTempDir('osmat-json-fallback-bad-sid-');
    const badSessionsDir = join(badIdDir, 'sessions');
    mkdirSync(badSessionsDir, { recursive: true });
    const badPath = join(badSessionsDir, 'bad.json');
    const badPayload = '{"sessionId":"  ","title":"No ID"}';
    writeFileSync(badPath, badPayload, 'utf8');
    expectCorruptBootFailure(badIdDir, badPath, badPayload);
    expect(readdirSync(badSessionsDir).filter((f) => f.startsWith('bad.json.corrupt.') && f.endsWith('.bak'))).toHaveLength(1);
  });

  it('fails fast with idempotent backup on corrupt product-checkpoints.json, product-settings.json, and product-skills.json', () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    cleanups.push(() => warnSpy.mockRestore());

    // 1. Corrupt product-checkpoints.json
    const cpDir = makeTempDir('osmat-json-fallback-corrupt-cp-');
    const cpPath = join(cpDir, 'product-checkpoints.json');
    const cpPayload = '[{"checkpointId":"cp_1"';
    writeFileSync(cpPath, cpPayload, 'utf8');
    const cpBackup = expectCorruptBootFailure(cpDir, cpPath, cpPayload);
    expect(readdirSync(cpDir).filter((f) => f.startsWith('product-checkpoints.json.corrupt.') && f.endsWith('.bak'))).toHaveLength(1);

    writeFileSync(cpPath, JSON.stringify([{ checkpointId: 'cp_1', existedBefore: true }]), 'utf8');
    const cpStore = new ProductStore({ dataDir: cpDir });
    cleanups.push(() => cpStore.close());
    expect(cpStore.isSqliteEnabled()).toBe(false);
    expect(cpStore.listCheckpoints().map((c) => c.checkpointId)).toEqual(['cp_1']);
    expect(existsSync(cpBackup)).toBe(true);

    // 2. Corrupt product-settings.json
    const settingsDir = makeTempDir('osmat-json-fallback-corrupt-settings-');
    const settingsPath = join(settingsDir, 'product-settings.json');
    const settingsPayload = '{"theme":"dark",';
    writeFileSync(settingsPath, settingsPayload, 'utf8');
    const settingsBackup = expectCorruptBootFailure(settingsDir, settingsPath, settingsPayload);
    expect(readdirSync(settingsDir).filter((f) => f.startsWith('product-settings.json.corrupt.') && f.endsWith('.bak'))).toHaveLength(1);

    writeFileSync(settingsPath, JSON.stringify({ theme: 'dark' }), 'utf8');
    const settingsStore = new ProductStore({ dataDir: settingsDir });
    cleanups.push(() => settingsStore.close());
    expect(settingsStore.isSqliteEnabled()).toBe(false);
    expect(existsSync(settingsBackup)).toBe(true);

    // 3. Wrong root shape in product-skills.json
    const skillsDir = makeTempDir('osmat-json-fallback-corrupt-skills-');
    const skillsPath = join(skillsDir, 'product-skills.json');
    const skillsPayload = '{"skills":[]}';
    writeFileSync(skillsPath, skillsPayload, 'utf8');
    const skillsBackup = expectCorruptBootFailure(skillsDir, skillsPath, skillsPayload);
    expect(readdirSync(skillsDir).filter((f) => f.startsWith('product-skills.json.corrupt.') && f.endsWith('.bak'))).toHaveLength(1);

    rmSync(skillsPath);
    const skillsStore = new ProductStore({ dataDir: skillsDir });
    cleanups.push(() => skillsStore.close());
    expect(skillsStore.isSqliteEnabled()).toBe(false);
    expect(existsSync(skillsBackup)).toBe(true);

    // 4. Corrupt legacy product-sessions.json
    const legacyDir = makeTempDir('osmat-json-fallback-corrupt-legacy-');
    const legacyPath = join(legacyDir, 'product-sessions.json');
    const legacyPayload = '[{"sessionId":"sess_legacy"';
    writeFileSync(legacyPath, legacyPayload, 'utf8');
    expectCorruptBootFailure(legacyDir, legacyPath, legacyPayload);
    expect(readdirSync(legacyDir).filter((f) => f.startsWith('product-sessions.json.corrupt.') && f.endsWith('.bak'))).toHaveLength(1);
  });

  it('quarantines corrupt sessions/*.json with a warning when loadPersistedSessions is called in non-strict mode', () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    cleanups.push(() => warnSpy.mockRestore());

    const dataDir = makeTempDir('osmat-nonstrict-session-quarantine-');
    const sessionsDir = join(dataDir, 'sessions');
    mkdirSync(sessionsDir, { recursive: true });
    writeFileSync(
      join(sessionsDir, 'good.json'),
      JSON.stringify({ sessionId: 'sess-good', title: 'Valid 中文 🚀', entries: [], todos: [] }),
      'utf8',
    );
    const corruptPath = join(sessionsDir, 'corrupt.json');
    const corruptPayload = '{"sessionId":"sess-bad"';
    writeFileSync(corruptPath, corruptPayload, 'utf8');

    const loaded = loadPersistedSessions(dataDir, { strictSessionFiles: false });
    expect(loaded.map((s) => s.sessionId)).toEqual(['sess-good']);
    expect(existsSync(corruptPath)).toBe(false);
    const backups = readdirSync(sessionsDir).filter((f) => f.startsWith('corrupt.json.corrupt.') && f.endsWith('.bak'));
    expect(backups).toHaveLength(1);
    expect(readFileSync(join(sessionsDir, backups[0]!), 'utf8')).toBe(corruptPayload);
    expect(warnSpy).toHaveBeenCalled();
  });

  it('boots cleanly on empty directory and persists valid UTF-8 CJK/emoji sessions in JSON fallback mode', async () => {
    const dataDir = makeTempDir('osmat-json-fallback-clean-');
    const store1 = new ProductStore({ dataDir });
    cleanups.push(() => store1.close());
    expect(store1.isSqliteEnabled()).toBe(false);
    expect(store1.listSessionSummaries()).toEqual([]);

    const created = store1.createSession({ title: '中文测试会话 🚀✨' });
    store1.appendSessionEntries(created.sessionId, [
      { id: 'e_1', kind: 'user', text: '你好，检查 JSON 持久化 🔍', createdAt: '2026-12-31T00:00:00.000Z' },
    ]);
    await store1.flush();
    store1.close();
    cleanups.pop();

    const store2 = new ProductStore({ dataDir });
    cleanups.push(() => store2.close());
    expect(store2.isSqliteEnabled()).toBe(false);
    const reloaded = store2.getSession(created.sessionId);
    expect(reloaded?.title).toBe('中文测试会话 🚀✨');
    expect(reloaded?.entries[0]?.text).toBe('你好，检查 JSON 持久化 🔍');
    expect(readdirSync(dataDir).filter((f) => f.includes('.corrupt.'))).toEqual([]);
  });
});
