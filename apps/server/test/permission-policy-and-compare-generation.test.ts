/**
 * Server behavioral tests for:
 * 1. Per-session `permissionPolicy` persistence in SQLite (v13 -> v14 migration, legacy NULL fallback,
 *    POST/PATCH/branch round-trip across server restart).
 * 2. `POST /v1/runs/compare` `generationParams` validation (HTTP 400 on out-of-range values) and
 *    precedence resolution (`requestParams > session.generationParams > activeProfile.generationParams`)
 *    forwarded into `runAdaptiveAgentLoop` / upstream wire stream for every compared model.
 * Author: Tanner
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { ModelGenerationParams, WireStreamFn } from '@osmat/protocol';
import { createOsmatServer, type OsmatServerHandle } from '../src/index.js';
import { ProductSqliteEngine } from '../src/product-sqlite.js';
import { initProductSqliteSchema, tryLoadNodeSqlite, type SqliteDatabaseLike } from '../src/product-sqlite-schema.js';

describe('Server per-session permissionPolicy & compare generationParams', () => {
  const dirs: string[] = [];
  const servers: OsmatServerHandle[] = [];

  afterEach(async () => {
    while (servers.length > 0) {
      await servers.pop()!.shutdown();
    }
    while (dirs.length > 0) {
      rmSync(dirs.pop()!, { recursive: true, force: true });
    }
  });

  function makeTempDir(prefix: string): string {
    const dir = mkdtempSync(join(tmpdir(), prefix));
    dirs.push(dir);
    return dir;
  }

  it('repairs a v14 personas database without losing its sessions or assistant', () => {
    const sqlite = tryLoadNodeSqlite();
    if (!sqlite) return;
    const db = new sqlite.DatabaseSync(':memory:');
    try {
      initProductSqliteSchema(db);
      db.exec(`ALTER TABLE sessions DROP COLUMN permission_policy;
        INSERT INTO sessions (session_id, title, created_at, updated_at, assistant_id, assistant_instruction)
          VALUES ('existing', 'kept', '2026-12-29', '2026-12-29', 'editor', 'proofread');`);
      expect(db.prepare('PRAGMA user_version').get()?.user_version).toBe(14);
      initProductSqliteSchema(db);
      initProductSqliteSchema(db);
      expect(db.prepare('SELECT title, assistant_id, assistant_instruction, permission_policy FROM sessions').get())
        .toEqual({ title: 'kept', assistant_id: 'editor', assistant_instruction: 'proofread', permission_policy: null });
    } finally {
      db.close();
    }
  });

  it('migrates legacy v13 sessions missing permission_policy and persists/clears permissionPolicy across restarts', async () => {
    const dataDir = makeTempDir('osmat-perm-data-');
    const wsDir = makeTempDir('osmat-perm-ws-');
    const sqliteMod = tryLoadNodeSqlite();

    // Seed a legacy v13 database missing `permission_policy` column
    if (sqliteMod) {
      const seed = new ProductSqliteEngine(dataDir, { debounceMs: 0 });
      seed.scheduleCreateSession({
        sessionId: 'sess_legacy_v13',
        title: 'Legacy Session',
        pinned: false,
        archived: false,
        workspaceLabel: 'ws',
        modelId: 'gpt-4o',
        harnessMode: 'pi-sovereign',
        executionPlane: 'cloud-hub',
        createdAt: '2026-12-20T00:00:00Z',
        updatedAt: '2026-12-20T00:00:00Z',
        entries: [],
        todos: [],
      });
      seed.flushSync();
      seed.close();

      const rawDb = new sqliteMod.DatabaseSync(join(dataDir, 'osmat-product.db'));
      rawDb.exec('ALTER TABLE sessions DROP COLUMN permission_policy; PRAGMA user_version = 13;');
      rawDb.close();
    }

    const srv1 = createOsmatServer({
      workspaceRoot: wsDir,
      dataDir,
      autoStartRunner: false,
      skipAdbProbe: true,
    });
    servers.push(srv1);
    const { url: base1 } = await srv1.start(0, '127.0.0.1');

    // Legacy row loads cleanly without permissionPolicy (falls back to harnessMode)
    if (sqliteMod) {
      const legacyRes = await fetch(`${base1}/v1/sessions/sess_legacy_v13`);
      expect(legacyRes.status).toBe(200);
      const legacyJson = (await legacyRes.json()) as { session: { permissionPolicy?: string; harnessMode: string } };
      expect(legacyJson.session.harnessMode).toBe('pi-sovereign');
      expect(legacyJson.session.permissionPolicy).toBeUndefined();
    }

    // Create Plan Mode session
    const createRes = await fetch(`${base1}/v1/sessions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        title: 'Plan Session',
        harnessMode: 'pi-sovereign',
        permissionPolicy: 'plan',
      }),
    });
    expect(createRes.status).toBe(200);
    const created = (await createRes.json()) as { session: { sessionId: string; permissionPolicy?: string } };
    expect(created.session.permissionPolicy).toBe('plan');

    // Branch preserves permissionPolicy
    const branchRes = await fetch(`${base1}/v1/sessions/${created.session.sessionId}/branch`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: 'Plan Branch' }),
    });
    expect(branchRes.status).toBe(200);
    const branched = (await branchRes.json()) as { session: { sessionId: string; permissionPolicy?: string } };
    expect(branched.session.permissionPolicy).toBe('plan');

    // Restart server and verify persistence
    await servers.pop()!.shutdown();
    const srv2 = createOsmatServer({
      workspaceRoot: wsDir,
      dataDir,
      autoStartRunner: false,
      skipAdbProbe: true,
    });
    servers.push(srv2);
    const { url: base2 } = await srv2.start(0, '127.0.0.1');

    const reloadedRes = await fetch(`${base2}/v1/sessions/${created.session.sessionId}`);
    expect(reloadedRes.status).toBe(200);
    const reloaded = (await reloadedRes.json()) as { session: { permissionPolicy?: string } };
    expect(reloaded.session.permissionPolicy).toBe('plan');

    // PATCH with null clears permissionPolicy
    const clearRes = await fetch(`${base2}/v1/sessions/${created.session.sessionId}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ permissionPolicy: null }),
    });
    expect(clearRes.status).toBe(200);
    const cleared = (await clearRes.json()) as { session: { permissionPolicy?: string } };
    expect(cleared.session.permissionPolicy).toBeUndefined();

    // Restart again and verify cleared state persists and user_version === 14
    await servers.pop()!.shutdown();
    if (sqliteMod) {
      const checkEngine = new ProductSqliteEngine(dataDir, { debounceMs: 0 });
      try {
        const db = (checkEngine as unknown as { db: SqliteDatabaseLike }).db;
        expect(Number(db.prepare('PRAGMA user_version').get()?.user_version)).toBe(14);
        expect(checkEngine.getSessionMeta(created.session.sessionId)?.permissionPolicy).toBeUndefined();
        expect(checkEngine.getSessionMeta(branched.session.sessionId)?.permissionPolicy).toBe('plan');
      } finally {
        checkEngine.close();
      }
    }
  });

  it('validates and forwards resolved generationParams in POST /v1/runs/compare for every compared model', async () => {
    const dataDir = makeTempDir('osmat-cmp-gp-data-');
    const wsDir = makeTempDir('osmat-cmp-gp-ws-');

    const capturedCalls: Array<{ modelId: string; generationParams?: ModelGenerationParams }> = [];
    const streamTurnOverride: WireStreamFn = async (req) => {
      capturedCalls.push({
        modelId: req.model.id,
        generationParams: req.generationParams ? { ...req.generationParams } : undefined,
      });
      return {
        text: `reply from ${req.model.id}`,
        toolCalls: [],
        stopReason: 'end_turn',
        usage: { inputTokens: 10, outputTokens: 5, cacheReadTokens: 0, cacheWriteTokens: 0, reported: true },
        resolvedModel: req.model.id,
      };
    };

    const fakeFetch: typeof fetch = async () =>
      new Response(JSON.stringify({ data: [{ id: 'model-a', owned_by: 'test' }, { id: 'model-b', owned_by: 'test' }] }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });

    const srv = createOsmatServer({
      workspaceRoot: wsDir,
      dataDir,
      autoStartRunner: false,
      skipAdbProbe: true,
      fetchImpl: fakeFetch,
      streamTurnOverride,
    });
    servers.push(srv);
    const { url: base } = await srv.start(0, '127.0.0.1');

    // Configure active provider profile default generationParams
    const settingsRes = await fetch(`${base}/v1/product/settings`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        modelProfiles: [{
          id: 'prof-1',
          name: 'Test',
          presetId: 'openai',
          baseUrl: 'https://api.example.com',
          defaultModelId: 'model-a',
          generationParams: { temperature: 0.7, topP: 0.9, maxOutputTokens: 2048 },
        }],
        activeModelProfileId: 'prof-1',
      }),
    });
    expect(settingsRes.status).toBe(200);

    // 1. Out-of-range generationParams -> HTTP 400
    const badRes = await fetch(`${base}/v1/runs/compare`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        prompt: 'compare invalid',
        modelIds: ['model-a', 'model-b'],
        generationParams: { temperature: 5.5 },
      }),
    });
    expect(badRes.status).toBe(400);
    const badJson = (await badRes.json()) as { error?: string };
    expect(badJson.error).toBe('invalid_generation_params');

    // 2. Explicit request generationParams override profile defaults and persist on newly created session
    const compareRes1 = await fetch(`${base}/v1/runs/compare`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        prompt: 'compare with explicit params',
        modelIds: ['model-a', 'model-b'],
        generationParams: { temperature: 0.25, maxOutputTokens: 512 },
      }),
    });
    expect(compareRes1.status).toBe(200);
    await compareRes1.text();
    const createdSessionId = compareRes1.headers.get('x-osmat-session-id');
    expect(createdSessionId).toBeTruthy();

    expect(capturedCalls).toHaveLength(2);
    for (const call of capturedCalls) {
      expect(call.generationParams).toEqual({ temperature: 0.25, topP: 0.9, maxOutputTokens: 512 });
    }

    // 3. Subsequent compare on that session without request generationParams inherits session.generationParams
    capturedCalls.length = 0;
    const compareRes2 = await fetch(`${base}/v1/runs/compare`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        sessionId: createdSessionId,
        prompt: 'follow-up compare inheriting session params',
        modelIds: ['model-a', 'model-b'],
      }),
    });
    expect(compareRes2.status).toBe(200);
    await compareRes2.text();

    expect(capturedCalls).toHaveLength(2);
    for (const call of capturedCalls) {
      expect(call.generationParams).toEqual({ temperature: 0.25, topP: 0.9, maxOutputTokens: 512 });
    }
  });
});
