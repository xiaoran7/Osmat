/**
 * Regression tests for checkpoint rollback metadata lookup & missing/corrupt blob fail-fast behavior.
 * Author: Tanner
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { analyzeTaskPrompt, dispatchWorkspaceOrCodemodeTool, routeTaskAndModel } from '@osmat/harness';
import { DEFAULT_DIY_PROFILE, getBuiltinModelCatalog } from '@osmat/plugins';
import type { FileCheckpointRecord } from '@osmat/protocol';
import { createOsmatServer, type OsmatServerHandle } from '../src/index.js';
import { tryLoadNodeSqlite } from '../src/product-sqlite.js';
import { ProductStore } from '../src/product-store.js';
import {
  ProductStoreAsyncWriter,
  loadPersistedCheckpoints,
  safeFileSlug,
  type PersistedCheckpointRecord,
} from '../src/product-store-io.js';
import { NodeWorkspaceOperations } from '../src/workspace-ops.js';

const tempDirs: string[] = [];
const activeServers: OsmatServerHandle[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (activeServers.length > 0) {
    const srv = activeServers.pop()!;
    try {
      await srv.shutdown();
    } catch { /* ignore */ }
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('Checkpoint rollback metadata lookup & missing/corrupt blob safety', () => {
  it('returns 409 without reverting or deleting a file changed after its checkpoint', async () => {
    const workspaceDir = makeTempDir('osmat-rb-conflict-');
    const srv = createOsmatServer({ port: 0, workspaceDir, dataDir: makeTempDir('osmat-rb-data-'), skipAdbProbe: true });
    activeServers.push(srv);
    const { url } = await srv.start(0, '127.0.0.1');
    for (const existedBefore of [false, true]) {
      const filePath = existedBefore ? 'edited.txt' : 'created.txt';
      const disk = join(workspaceDir, filePath);
      srv.productStore.addCheckpoint({
        checkpointId: filePath, sessionId: 'session', filePath, existedBefore,
        beforeContent: existedBefore ? 'original\n' : '', afterContent: 'agent\n',
        additions: 1, deletions: 0, diffPatch: '', createdAt: new Date().toISOString(), rolledBack: false,
      });
      const rollback = () => fetch(url + '/v1/checkpoints/' + filePath + '/rollback', { method: 'POST' });
      writeFileSync(disk, 'manual\r\n');
      const conflict = await rollback();
      expect(conflict.status).toBe(409);
      expect(await conflict.json()).toMatchObject({ error: 'rollback_failed', message: expect.stringContaining('changed') });
      expect(readFileSync(disk, 'utf8')).toBe('manual\r\n');
      expect(srv.productStore.getCheckpointMeta(filePath)?.rolledBack).toBe(false);

      rmSync(disk);
      expect((await rollback()).status).toBe(409);
      expect(existsSync(disk)).toBe(false);

      writeFileSync(disk, 'agent\r\n');
      expect((await rollback()).status).toBe(200);
      expect(srv.productStore.getCheckpointMeta(filePath)?.rolledBack).toBe(true);
      if (existedBefore) expect(readFileSync(disk, 'utf8')).toBe('original\r\n');
      else expect(existsSync(disk)).toBe(false);
    }
  });

  it('checks rollback inside the same file lock as a queued workspace write', async () => {
    const workspaceRoot = makeTempDir('osmat-rb-race-');
    const ws = new NodeWorkspaceOperations(workspaceRoot);
    const store = new ProductStore({ workspaceRoot });
    try {
      const path = 'race.txt';
      writeFileSync(join(workspaceRoot, path), 'agent');
      store.addCheckpoint({
        checkpointId: 'race', sessionId: 'session', filePath: path, existedBefore: true,
        beforeContent: 'original', afterContent: 'agent', additions: 1, deletions: 1,
        diffPatch: '', createdAt: new Date().toISOString(), rolledBack: false,
      });
      const [write, rollback] = await Promise.all([
        ws.writeFile({ path, content: 'later' }),
        store.rollbackCheckpoint('race', ws),
      ]);
      expect(write.ok).toBe(true);
      expect(rollback.ok).toBe(false);
      expect(readFileSync(join(workspaceRoot, path), 'utf8')).toBe('later');
    } finally { store.close(); }
  });

  it('distinguishes deletion from writing an empty file across restarts', async () => {
    const dataDir = makeTempDir('osmat-rb-empty-data-');
    const workspaceRoot = makeTempDir('osmat-rb-empty-ws-');
    const workspace = new NodeWorkspaceOperations(workspaceRoot);
    const decision = routeTaskAndModel(getBuiltinModelCatalog()[0]!, analyzeTaskPrompt('Update files'), DEFAULT_DIY_PROFILE, 'pi-sovereign');
    const store = new ProductStore({ dataDir, workspaceRoot });
    try {
      for (const name of ['write_file', 'delete_file']) {
        const path = name + '.txt';
        writeFileSync(join(workspaceRoot, path), 'old');
        const result = await dispatchWorkspaceOrCodemodeTool({
          call: { id: name, name, input: { path, content: '' }, inputJson: '{}' },
          workspace, decision, readTokensByPath: new Map(), nextCheckpointId: () => name,
        });
        expect(result.checkpoint).toBeDefined();
        store.addCheckpoint(result.checkpoint!);
      }
      await store.flush();
    } finally { store.close(); }

    const reopened = new ProductStore({ dataDir, workspaceRoot });
    try {
      for (const name of ['write_file', 'delete_file']) {
        const disk = join(workspaceRoot, name + '.txt');
        const expected = name === 'write_file';
        if (expected) rmSync(disk);
        else writeFileSync(disk, '');
        expect((await reopened.rollbackCheckpoint(name, workspace)).ok).toBe(false);
        expect(existsSync(disk)).toBe(!expected);

        if (expected) writeFileSync(disk, '');
        else rmSync(disk);
        expect((await reopened.rollbackCheckpoint(name, workspace)).ok).toBe(true);
        expect(readFileSync(disk, 'utf8')).toBe('old');
      }
    } finally { reopened.close(); }
  });

  it('migrates v8 checkpoints and only accepts missing or empty files for ambiguous legacy deletions', async () => {
    const sqlite = tryLoadNodeSqlite();
    if (!sqlite) return;
    const dataDir = makeTempDir('osmat-rb-v8-');
    const workspaceRoot = makeTempDir('osmat-rb-legacy-');
    const ws = new NodeWorkspaceOperations(workspaceRoot);
    const store = new ProductStore({ dataDir, workspaceRoot });
    try {
      for (const filePath of ['empty.txt', 'missing.txt']) {
        store.addCheckpoint({
          checkpointId: filePath, sessionId: 'session', filePath, existedBefore: true,
          beforeContent: 'old', afterContent: '', additions: 0, deletions: 1,
          diffPatch: '', createdAt: new Date().toISOString(), rolledBack: false,
        });
      }
      await store.flush();
    } finally { store.close(); }
    const db = new sqlite.DatabaseSync(join(dataDir, 'osmat-product.db'));
    try {
      db.exec('ALTER TABLE checkpoints DROP COLUMN exists_after; PRAGMA user_version = 8;');
    } finally { db.close(); }

    const reopened = new ProductStore({ dataDir, workspaceRoot });
    try {
      const path = join(workspaceRoot, 'empty.txt');
      expect(reopened.getCheckpoint('empty.txt')?.existsAfter).toBeUndefined();
      writeFileSync(path, 'later');
      expect((await reopened.rollbackCheckpoint('empty.txt', ws)).ok).toBe(false);
      expect(readFileSync(path, 'utf8')).toBe('later');
      writeFileSync(path, '');
      expect((await reopened.rollbackCheckpoint('empty.txt', ws)).ok).toBe(true);
      expect(readFileSync(path, 'utf8')).toBe('old');
      expect((await reopened.rollbackCheckpoint('missing.txt', ws)).ok).toBe(true);
      expect(readFileSync(join(workspaceRoot, 'missing.txt'), 'utf8')).toBe('old');
    } finally { reopened.close(); }
  });

  it('returns HTTP 409 rollback_failed on corrupt compressed SQLite blobs, missing blob rows, and preserves valid/truncated/auth edge cases', async () => {
    const sqliteMod = tryLoadNodeSqlite();
    if (!sqliteMod) return;

    const dataDir = makeTempDir('osmat-rb-http-data-');
    const workspaceDir = makeTempDir('osmat-rb-http-ws-');
    mkdirSync(join(workspaceDir, 'src'), { recursive: true });

    const protectedPath = join(workspaceDir, 'src/protected.ts');
    const createdPath = join(workspaceDir, 'src/created.ts');
    const emptyPath = join(workspaceDir, 'src/empty.ts');
    const safeContent = 'export const safe = "DO_NOT_OVERWRITE";\n';
    const createdContent = 'export const created = "DO_NOT_DELETE";\n';
    writeFileSync(protectedPath, safeContent, 'utf8');
    writeFileSync(createdPath, createdContent, 'utf8');
    writeFileSync(emptyPath, 'non-empty-after-edit\n', 'utf8');

    const srv = createOsmatServer({
      port: 0,
      workspaceDir,
      dataDir,
      skipAdbProbe: true,
    });
    activeServers.push(srv);
    const { url } = await srv.start(0, '127.0.0.1');

    const now = '2026-12-23T00:00:00.000Z';
    srv.productStore.addCheckpoint({
      checkpointId: 'cp_corrupt_compressed',
      sessionId: 'sess_rb_01',
      filePath: 'src/protected.ts',
      existedBefore: true,
      beforeContent: 'export const before = "COMPRESSED_PAYLOAD";\n'.repeat(200),
      afterContent: safeContent.repeat(200),
      additions: 1,
      deletions: 1,
      diffPatch: '',
      createdAt: now,
      rolledBack: false,
    });
    srv.productStore.addCheckpoint({
      checkpointId: 'cp_missing_blob_existing',
      sessionId: 'sess_rb_01',
      filePath: 'src/protected.ts',
      existedBefore: true,
      beforeContent: 'original content',
      afterContent: safeContent,
      additions: 1,
      deletions: 1,
      diffPatch: '',
      createdAt: now,
      rolledBack: false,
    });
    srv.productStore.addCheckpoint({
      checkpointId: 'cp_missing_blob_created',
      sessionId: 'sess_rb_01',
      filePath: 'src/created.ts',
      existedBefore: false,
      beforeContent: '',
      afterContent: createdContent,
      additions: 1,
      deletions: 0,
      diffPatch: '',
      createdAt: now,
      rolledBack: false,
    });
    srv.productStore.addCheckpoint({
      checkpointId: 'cp_valid_empty_before',
      sessionId: 'sess_rb_01',
      filePath: 'src/empty.ts',
      existedBefore: true,
      beforeContent: '',
      afterContent: 'non-empty-after-edit\n',
      additions: 1,
      deletions: 0,
      diffPatch: '',
      createdAt: now,
      rolledBack: false,
    });
    srv.productStore.addCheckpoint({
      checkpointId: 'cp_truncated_over_limit',
      sessionId: 'sess_rb_01',
      filePath: 'src/protected.ts',
      existedBefore: true,
      beforeContent: '',
      afterContent: '',
      additions: 1,
      deletions: 1,
      diffPatch: '',
      createdAt: now,
      rolledBack: false,
      truncated: true,
    } as FileCheckpointRecord);
    srv.productStore.addCheckpoint({
      checkpointId: 'cp_unregistered_corrupt',
      sessionId: 'sess_rb_01',
      workspacePath: join(workspaceDir, '..', 'unregistered-workspace-outside'),
      filePath: 'src/protected.ts',
      existedBefore: true,
      beforeContent: 'x'.repeat(5000),
      afterContent: safeContent,
      additions: 1,
      deletions: 1,
      diffPatch: '',
      createdAt: now,
      rolledBack: false,
    });
    await srv.productStore.flush();

    // Mutate SQLite directly to simulate corrupt compressed blob & missing checkpoint_blobs rows
    const rawDb = new sqliteMod.DatabaseSync(join(dataDir, 'osmat-product.db'));
    try {
      rawDb
        .prepare('UPDATE checkpoint_blobs SET before_content = ?, before_compressed = 1 WHERE checkpoint_id = ?')
        .run(Buffer.from([0xff, 0xfe, 0x00, 0x01, 0xde, 0xad, 0xbe, 0xef]), 'cp_corrupt_compressed');
      rawDb
        .prepare('DELETE FROM checkpoint_blobs WHERE checkpoint_id IN (?, ?, ?, ?)')
        .run('cp_missing_blob_existing', 'cp_missing_blob_created', 'cp_truncated_over_limit', 'cp_unregistered_corrupt');
    } finally {
      rawDb.close();
    }

    // Metadata lookup never inflates or throws even when blob is corrupt/missing
    expect(srv.productStore.getCheckpointMeta('cp_corrupt_compressed')?.filePath).toBe('src/protected.ts');
    expect(srv.productStore.getCheckpointMeta('cp_missing_blob_existing')?.filePath).toBe('src/protected.ts');

    // 1) Corrupt compressed blob -> HTTP 409 rollback_failed (not 500) & file intact
    const corruptRes = await fetch(`${url}/v1/checkpoints/cp_corrupt_compressed/rollback`, { method: 'POST' });
    expect(corruptRes.status).toBe(409);
    const corruptJson = (await corruptRes.json()) as { ok: boolean; error: string; message: string };
    expect(corruptJson.ok).toBe(false);
    expect(corruptJson.error).toBe('rollback_failed');
    expect(corruptJson.message).toContain('Corrupt compressed checkpoint blob');
    expect(readFileSync(protectedPath, 'utf8')).toBe(safeContent);

    // 2) Missing SQLite blob row (existedBefore: true) -> HTTP 409 rollback_failed & file NOT truncated to 0 bytes
    const missingExistingRes = await fetch(`${url}/v1/checkpoints/cp_missing_blob_existing/rollback`, { method: 'POST' });
    expect(missingExistingRes.status).toBe(409);
    const missingExistingJson = (await missingExistingRes.json()) as { ok: boolean; error: string; message: string };
    expect(missingExistingJson.ok).toBe(false);
    expect(missingExistingJson.error).toBe('rollback_failed');
    expect(missingExistingJson.message).toContain('Missing checkpoint blob row');
    expect(readFileSync(protectedPath, 'utf8')).toBe(safeContent);

    // 3) Missing SQLite blob row (existedBefore: false) -> HTTP 409 rollback_failed & newly created file NOT deleted
    const missingCreatedRes = await fetch(`${url}/v1/checkpoints/cp_missing_blob_created/rollback`, { method: 'POST' });
    expect(missingCreatedRes.status).toBe(409);
    expect(((await missingCreatedRes.json()) as { error: string }).error).toBe('rollback_failed');
    expect(existsSync(createdPath)).toBe(true);
    expect(readFileSync(createdPath, 'utf8')).toBe(createdContent);

    // 4) Unregistered workspace -> HTTP 403 workspace_not_registered from metadata even when blob is missing
    const unregRes = await fetch(`${url}/v1/checkpoints/cp_unregistered_corrupt/rollback`, { method: 'POST' });
    expect(unregRes.status).toBe(403);
    expect(((await unregRes.json()) as { error: string }).error).toBe('workspace_not_registered');

    // 5) Truncated >8 MiB checkpoint without blob row -> HTTP 409 with capture-limit error (not corruption error)
    const truncRes = await fetch(`${url}/v1/checkpoints/cp_truncated_over_limit/rollback`, { method: 'POST' });
    expect(truncRes.status).toBe(409);
    const truncJson = (await truncRes.json()) as { error: string; message: string };
    expect(truncJson.error).toBe('rollback_failed');
    expect(truncJson.message).toContain('8 MiB capture limit');
    expect(readFileSync(protectedPath, 'utf8')).toBe(safeContent);

    // 6) Legitimate empty file (beforeContent === '' with valid blob row) still rolls back cleanly to ''
    const emptyRes = await fetch(`${url}/v1/checkpoints/cp_valid_empty_before/rollback`, { method: 'POST' });
    expect(emptyRes.status).toBe(200);
    expect(readFileSync(emptyPath, 'utf8')).toBe('');
  });

  it('flags missing or malformed externalized JSON blobs, blocks empty-blob SQLite migration, and keeps workspace files intact', async () => {
    const dataDir = makeTempDir('osmat-rb-json-data-');
    const workspaceDir = makeTempDir('osmat-rb-json-ws-');
    mkdirSync(join(dataDir, 'checkpoints'), { recursive: true });
    mkdirSync(join(workspaceDir, 'src'), { recursive: true });

    const protectedPath = join(workspaceDir, 'src/keep.ts');
    const emptyPath = join(workspaceDir, 'src/was-empty.ts');
    const safeContent = 'export const intact = true;\n';
    writeFileSync(protectedPath, safeContent, 'utf8');
    writeFileSync(emptyPath, 'edited-from-empty\n', 'utf8');

    const now = '2026-12-23T00:00:00.000Z';
    const baseMeta = {
      sessionId: 'sess_legacy_json',
      existedBefore: true,
      beforeContent: '',
      afterContent: '',
      additions: 1,
      deletions: 1,
      diffPatch: '',
      createdAt: now,
      rolledBack: false,
      blobExternalized: true,
    };

    writeFileSync(
      join(dataDir, 'product-checkpoints.json'),
      JSON.stringify([
        { ...baseMeta, checkpointId: 'cp_json_missing', filePath: 'src/keep.ts' },
        { ...baseMeta, checkpointId: 'cp_json_malformed', filePath: 'src/keep.ts' },
        { ...baseMeta, checkpointId: 'cp_json_valid_empty', filePath: 'src/was-empty.ts' },
      ]),
      'utf8',
    );
    writeFileSync(join(dataDir, 'checkpoints', `${safeFileSlug('cp_json_malformed')}.json`), '{not-valid-json', 'utf8');
    writeFileSync(
      join(dataDir, 'checkpoints', `${safeFileSlug('cp_json_valid_empty')}.json`),
      JSON.stringify({ beforeContent: '', afterContent: 'edited-from-empty\n' }),
      'utf8',
    );

    // 1) loadPersistedCheckpoints marks missing/malformed externalized blobs as blobCorrupt without defaulting to valid ''
    const loaded = loadPersistedCheckpoints(dataDir, 100);
    const missingRec = loaded.find((c) => c.checkpointId === 'cp_json_missing');
    const malformedRec = loaded.find((c) => c.checkpointId === 'cp_json_malformed');
    const validEmptyRec = loaded.find((c) => c.checkpointId === 'cp_json_valid_empty');
    expect(missingRec?.blobCorrupt).toBe(true);
    expect(malformedRec?.blobCorrupt).toBe(true);
    expect(validEmptyRec?.blobCorrupt).toBeUndefined();
    expect(validEmptyRec?.beforeContent).toBe('');

    // 2) ProductStoreAsyncWriter never fabricates an empty blob file for a blobCorrupt checkpoint
    const writerDir = makeTempDir('osmat-rb-writer-');
    const corruptOnly: PersistedCheckpointRecord = { ...missingRec! };
    const writer = new ProductStoreAsyncWriter(writerDir, {
      getSession: () => undefined,
      getCheckpoint: () => undefined,
      getAllCheckpoints: () => [corruptOnly],
      getSettings: () => ({}),
      getSkills: () => [],
    }, 5);
    writer.markCheckpointDirty();
    await writer.flush();
    expect(existsSync(join(writerDir, 'checkpoints', `${safeFileSlug('cp_json_missing')}.json`))).toBe(false);

    // 3) Opening ProductStore (migrating JSON -> SQLite when available, or JSON fallback) rejects corrupt records on rollback
    const store = new ProductStore({ dataDir, workspaceRoot: workspaceDir });
    const ws = new NodeWorkspaceOperations(workspaceDir);
    try {
      const rbMissing = await store.rollbackCheckpoint('cp_json_missing', ws);
      expect(rbMissing.ok).toBe(false);
      expect(readFileSync(protectedPath, 'utf8')).toBe(safeContent);

      const rbMalformed = await store.rollbackCheckpoint('cp_json_malformed', ws);
      expect(rbMalformed.ok).toBe(false);
      expect(readFileSync(protectedPath, 'utf8')).toBe(safeContent);

      const rbValidEmpty = await store.rollbackCheckpoint('cp_json_valid_empty', ws);
      expect(rbValidEmpty.ok).toBe(true);
      expect(readFileSync(emptyPath, 'utf8')).toBe('');
    } finally {
      store.close();
    }
  });
});
