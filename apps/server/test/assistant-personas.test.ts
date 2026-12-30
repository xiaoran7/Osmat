/**
 * Server-side tests for Assistant Personas:
 * - Settings persistence across SQLite reload + HTTP 400 validation on invalid generationParams
 * - POST /v1/sessions persona defaults without overriding explicit per-session overrides
 * - PATCH /v1/sessions/:id updating session assistantInstruction without mutating saved persona
 * - /v1/prompt/compile, /v1/runs/stream, and /v1/runs/compare effective instruction composition
 * - Standing Bot session authority preserved over lightweight persona prepending
 * - Deleted persona graceful fallback
 * Author: Tanner
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createOsmatServer } from '../src/index.js';
import { tryLoadNodeSqlite } from '../src/product-sqlite.js';
import { initProductSqliteSchema } from '../src/product-sqlite-schema.js';

describe('Server assistantPersonas persistence, session defaults & runtime composition', () => {
  const dirs: string[] = [];

  afterEach(() => {
    while (dirs.length > 0) {
      rmSync(dirs.pop()!, { recursive: true, force: true });
    }
  });

  function makeTempDir(prefix: string): string {
    const dir = mkdtempSync(join(tmpdir(), prefix));
    dirs.push(dir);
    return dir;
  }

  it('persists assistantPersonas across restart, applies session defaults without overriding explicit overrides, and preserves Bot authority', async () => {
    const dataDir = makeTempDir('osmat-persona-data-');
    const wsDir = makeTempDir('osmat-persona-ws-');
    const capturedSystemPrompts: string[] = [];

    const fakeFetch: typeof fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes('/models')) {
        return new Response(JSON.stringify({ data: [{ id: 'gpt-4o', owned_by: 'openai' }, { id: 'gpt-4o-mini', owned_by: 'openai' }] }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (init?.body && typeof init.body === 'string') {
        try {
          const parsed = JSON.parse(init.body) as { messages?: Array<{ role?: string; content?: unknown }>; instructions?: string };
          if (typeof parsed.instructions === 'string') capturedSystemPrompts.push(parsed.instructions);
          const sys = parsed.messages?.find((m) => m.role === 'system');
          if (sys && typeof sys.content === 'string') capturedSystemPrompts.push(sys.content);
        } catch { /* ignore */ }
      }
      const sse = [
        'data: {"id":"chatcmpl-1","object":"chat.completion.chunk","choices":[{"index":0,"delta":{"role":"assistant","content":"ok"},"finish_reason":null}]}\n\n',
        'data: {"id":"chatcmpl-1","object":"chat.completion.chunk","choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}\n\n',
        'data: [DONE]\n\n',
      ].join('');
      return new Response(sse, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
    };

    const srv1 = createOsmatServer({
      workspaceRoot: wsDir,
      dataDir,
      autoStartRunner: false,
      skipAdbProbe: true,
      fetchImpl: fakeFetch,
    });
    let sessionDefaultedId = '';
    let sessionOverriddenId = '';
    try {
      const { url: base } = await srv1.start(0, '127.0.0.1');

      // 1. Invalid generationParams inside assistantPersonas -> HTTP 400
      const badRes = await fetch(`${base}/v1/product/settings`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          assistantPersonas: [
            { id: 'p_bad', name: 'Bad', systemInstruction: 'Nope', generationParams: { temperature: 4.2 } },
          ],
        }),
      });
      expect(badRes.status).toBe(400);

      // 2. Save valid assistantPersonas + global startInstruction
      const saveRes = await fetch(`${base}/v1/product/settings`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          startInstruction: 'GLOBAL_START_INSTRUCTION',
          upstreamBaseUrl: 'https://api.example.test/v1',
          upstreamApiKey: 'sk-test-key',
          assistantPersonas: [
            {
              id: 'p_reviewer',
              name: 'Code Reviewer',
              description: 'Finds bugs first',
              systemInstruction: 'PERSONA_REVIEWER_INSTRUCTION',
              modelId: 'gpt-4o',
              effort: 'high',
              generationParams: { temperature: 0.15, topP: 0.85, maxOutputTokens: 2048 },
            },
          ],
        }),
      });
      expect(saveRes.status).toBe(200);
      const savedSettings = (await saveRes.json()) as { settings: { assistantPersonas?: Array<{ id: string }> } };
      expect(savedSettings.settings.assistantPersonas).toHaveLength(1);
      expect(savedSettings.settings.assistantPersonas![0]!.id).toBe('p_reviewer');

      // 3. POST /v1/sessions with assistantId inherits persona defaults
      const createDefaultRes = await fetch(`${base}/v1/sessions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ title: 'Reviewer Session', assistantId: 'p_reviewer' }),
      });
      expect(createDefaultRes.status).toBe(200);
      const createdDefault = (await createDefaultRes.json()) as {
        session: { sessionId: string; assistantId?: string; assistantInstruction?: string; modelId?: string; effort?: string; generationParams?: { temperature?: number } };
      };
      sessionDefaultedId = createdDefault.session.sessionId;
      expect(createdDefault.session.assistantId).toBe('p_reviewer');
      expect(createdDefault.session.assistantInstruction).toBe('PERSONA_REVIEWER_INSTRUCTION');
      expect(createdDefault.session.modelId).toBe('gpt-4o');
      expect(createdDefault.session.effort).toBe('high');
      expect(createdDefault.session.generationParams).toEqual({ temperature: 0.15, topP: 0.85, maxOutputTokens: 2048 });

      // 4. POST /v1/sessions with explicit overrides does NOT get clobbered by persona defaults
      const createOverrideRes = await fetch(`${base}/v1/sessions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          title: 'Overridden Session',
          assistantId: 'p_reviewer',
          modelId: 'gpt-4o-mini',
          effort: 'low',
          generationParams: { temperature: 0.9 },
        }),
      });
      expect(createOverrideRes.status).toBe(200);
      const createdOverride = (await createOverrideRes.json()) as {
        session: { sessionId: string; modelId?: string; effort?: string; generationParams?: { temperature?: number } };
      };
      sessionOverriddenId = createdOverride.session.sessionId;
      expect(createdOverride.session.modelId).toBe('gpt-4o-mini');
      expect(createdOverride.session.effort).toBe('low');
      expect(createdOverride.session.generationParams).toEqual({ temperature: 0.9 });

      // 5. /v1/prompt/compile prepends persona instruction before global startInstruction
      const compileRes = await fetch(`${base}/v1/prompt/compile`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ sessionId: sessionDefaultedId }),
      });
      expect(compileRes.status).toBe(200);
      const compiled = (await compileRes.json()) as { combinedText: string };
      const pIdx = compiled.combinedText.indexOf('PERSONA_REVIEWER_INSTRUCTION');
      const gIdx = compiled.combinedText.indexOf('GLOBAL_START_INSTRUCTION');
      expect(pIdx).toBeGreaterThanOrEqual(0);
      expect(gIdx).toBeGreaterThan(pIdx);
      const clearedPreview = await fetch(`${base}/v1/prompt/compile`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ sessionId: sessionDefaultedId, assistantId: '' }),
      });
      expect(clearedPreview.status).toBe(200);
      const preview = (await clearedPreview.json()) as { combinedText: string };
      expect(preview.combinedText).not.toContain('PERSONA_REVIEWER_INSTRUCTION');
      expect(preview.combinedText).toContain('GLOBAL_START_INSTRUCTION');

      // 6. PATCH /v1/sessions/:id updates session instruction without mutating saved persona
      const patchRes = await fetch(`${base}/v1/sessions/${encodeURIComponent(sessionOverriddenId)}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ assistantInstruction: 'CUSTOM_SESSION_OVERRIDE_ONLY' }),
      });
      expect(patchRes.status).toBe(200);
      const patched = (await patchRes.json()) as { session: { assistantInstruction?: string } };
      expect(patched.session.assistantInstruction).toBe('CUSTOM_SESSION_OVERRIDE_ONLY');
      const bootAfterPatch = (await (await fetch(`${base}/v1/product/bootstrap`)).json()) as {
        settings: { assistantPersonas?: Array<{ id: string; systemInstruction: string }> };
      };
      expect(bootAfterPatch.settings.assistantPersonas![0]!.systemInstruction).toBe('PERSONA_REVIEWER_INSTRUCTION');

      // 7. /v1/runs/stream and /v1/runs/compare receive composed system prompt
      const streamRes = await fetch(`${base}/v1/runs/stream`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ sessionId: sessionDefaultedId, prompt: 'Hello' }),
      });
      expect(streamRes.status).toBe(200);
      await streamRes.text();
      expect(capturedSystemPrompts.some((p) => p.includes('PERSONA_REVIEWER_INSTRUCTION') && p.includes('GLOBAL_START_INSTRUCTION'))).toBe(true);

      const compareBeforeCount = capturedSystemPrompts.length;
      const compareRes = await fetch(`${base}/v1/runs/compare`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ sessionId: sessionDefaultedId, prompt: 'Compare me', modelIds: ['gpt-4o', 'gpt-4o-mini'] }),
      });
      expect(compareRes.status).toBe(200);
      await compareRes.text();
      expect(capturedSystemPrompts.slice(compareBeforeCount).some((p) => p.includes('PERSONA_REVIEWER_INSTRUCTION') && p.includes('GLOBAL_START_INSTRUCTION'))).toBe(true);

      // 8. Standing Bot session keeps Bot authority over lightweight persona prepending
      const botRes = await fetch(`${base}/v1/bots`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'Watchdog Bot', persona: 'STANDING_BOT_AUTHORITATIVE_PERSONA' }),
      });
      expect([200, 201]).toContain(botRes.status);
      const botCreated = (await botRes.json()) as { bot: { sessionId: string } };
      await fetch(`${base}/v1/sessions/${encodeURIComponent(botCreated.bot.sessionId)}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ assistantId: 'p_reviewer', assistantInstruction: 'PERSONA_SHOULD_NOT_OVERRIDE_BOT' }),
      });
      const botCompileRes = await fetch(`${base}/v1/prompt/compile`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ sessionId: botCreated.bot.sessionId }),
      });
      expect(botCompileRes.status).toBe(200);
      const botCompiled = (await botCompileRes.json()) as { combinedText: string };
      expect(botCompiled.combinedText).not.toContain('PERSONA_SHOULD_NOT_OVERRIDE_BOT');
    } finally {
      await srv1.close();
    }

    // 9. Restart server -> settings & session persona fields persist; deleting persona gracefully preserves snapshot or falls back
    const srv2 = createOsmatServer({
      workspaceRoot: wsDir,
      dataDir,
      autoStartRunner: false,
      skipAdbProbe: true,
      fetchImpl: fakeFetch,
    });
    try {
      const { url: base } = await srv2.start(0, '127.0.0.1');
      const boot = (await (await fetch(`${base}/v1/product/bootstrap`)).json()) as {
        settings: { assistantPersonas?: Array<{ id: string }> };
      };
      expect(boot.settings.assistantPersonas).toHaveLength(1);
      expect(boot.settings.assistantPersonas![0]!.id).toBe('p_reviewer');

      // Delete all personas from settings
      const delRes = await fetch(`${base}/v1/product/settings`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ assistantPersonas: [] }),
      });
      expect(delRes.status).toBe(200);

      // Existing session with snapshot still works cleanly
      const compileSnap = await fetch(`${base}/v1/prompt/compile`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ sessionId: sessionDefaultedId }),
      });
      expect(compileSnap.status).toBe(200);
      const snapCompiled = (await compileSnap.json()) as { combinedText: string };
      expect(snapCompiled.combinedText).toContain('PERSONA_REVIEWER_INSTRUCTION');

      // Clearing snapshot falls back cleanly to GLOBAL_START_INSTRUCTION
      await fetch(`${base}/v1/sessions/${encodeURIComponent(sessionDefaultedId)}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ assistantInstruction: '' }),
      });
      const compileFallback = await fetch(`${base}/v1/prompt/compile`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ sessionId: sessionDefaultedId }),
      });
      expect(compileFallback.status).toBe(200);
      const fbCompiled = (await compileFallback.json()) as { combinedText: string };
      expect(fbCompiled.combinedText).not.toContain('PERSONA_REVIEWER_INSTRUCTION');
      expect(fbCompiled.combinedText).toContain('GLOBAL_START_INSTRUCTION');
    } finally {
      await srv2.close();
    }
  });

  it('repairs a v14 database missing assistant columns without losing its sessions or policy', () => {
    const sqlite = tryLoadNodeSqlite();
    if (!sqlite) return;
    const db = new sqlite.DatabaseSync(':memory:');
    try {
      initProductSqliteSchema(db);
      db.exec(`ALTER TABLE sessions DROP COLUMN assistant_id;
        ALTER TABLE sessions DROP COLUMN assistant_instruction;
        INSERT INTO sessions (session_id, title, created_at, updated_at, permission_policy)
          VALUES ('existing', 'kept', '2026-12-29', '2026-12-29', 'plan');`);
      expect(db.prepare('PRAGMA user_version').get()?.user_version).toBe(14);
      initProductSqliteSchema(db);
      initProductSqliteSchema(db);
      expect(db.prepare('SELECT title, permission_policy, assistant_id, assistant_instruction FROM sessions').get())
        .toEqual({ title: 'kept', permission_policy: 'plan', assistant_id: null, assistant_instruction: null });
    } finally {
      db.close();
    }
  });
});
