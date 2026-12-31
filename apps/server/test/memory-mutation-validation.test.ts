import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createOsmatServer } from '../src/index.js';

const tempDirs: string[] = [];
function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    try { rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
  }
});

describe('POST /v1/memory strict action and target validation', () => {
  it('rejects invalid actions and targets with HTTP 400 without mutating disk state or invalidating prompt cache across isolated homes', async () => {
    const wsA = makeTempDir('osmat-mem-val-ws-a-');
    const dataA = makeTempDir('osmat-mem-val-data-a-');
    const wsB = makeTempDir('osmat-mem-val-ws-b-');
    const dataB = makeTempDir('osmat-mem-val-data-b-');

    const srvA = createOsmatServer({ port: 0, workspaceDir: wsA, dataDir: dataA, skipAdbProbe: true });
    const srvB = createOsmatServer({ port: 0, workspaceDir: wsB, dataDir: dataB, skipAdbProbe: true });
    const { url: urlA } = await srvA.start(0, '127.0.0.1');
    const { url: urlB } = await srvB.start(0, '127.0.0.1');

    const jsonHeaders = { 'content-type': 'application/json' };
    try {
      // Seed valid MEMORY.md entry in home A and warm prompt cache
      const seedRes = await fetch(`${urlA}/v1/memory`, {
        method: 'POST',
        headers: jsonHeaders,
        body: JSON.stringify({ action: 'add', target: 'MEMORY.md', content: 'Home A baseline fact' }),
      });
      expect(seedRes.status).toBe(200);

      const compileA = () =>
        fetch(`${urlA}/v1/prompt/compile`, {
          method: 'POST',
          headers: jsonHeaders,
          body: JSON.stringify({ sessionId: 'sess-mem-val-a', workspacePath: wsA, modelId: 'gpt-5.4', harnessMode: 'pi-sovereign' }),
        }).then((r) => r.json() as Promise<{ ok: boolean; fromCache: boolean }>);
      expect((await compileA()).fromCache).toBe(false);
      expect((await compileA()).fromCache).toBe(true);

      // Invalid actions must return 400 without mutating memory or invalidating cache
      for (const badAction of ['delete', 'update', 'append', '']) {
        const res = await fetch(`${urlA}/v1/memory`, {
          method: 'POST',
          headers: jsonHeaders,
          body: JSON.stringify({ action: badAction, target: 'MEMORY.md', content: 'Home A baseline fact', oldText: 'Home A baseline fact' }),
        });
        expect(res.status).toBe(400);
        const payload = (await res.json()) as Record<string, unknown>;
        expect(payload.ok).toBe(false);
        expect(String(payload.error ?? '')).toContain('read, add, patch, remove');
        expect(payload.entries).toBeUndefined();
        expect(payload.memoryMd).toBeUndefined();
      }

      // Invalid targets (including prefix-colliding user-profile.md and lowercase user.md) must return 400 on both homes
      for (const badTarget of ['PROJECT.md', 'user-profile.md', 'user.md', '']) {
        const resA = await fetch(`${urlA}/v1/memory`, {
          method: 'POST',
          headers: jsonHeaders,
          body: JSON.stringify({ action: 'add', target: badTarget, content: 'Must not persist' }),
        });
        expect(resA.status).toBe(400);
        const payloadA = (await resA.json()) as Record<string, unknown>;
        expect(payloadA.ok).toBe(false);
        expect(String(payloadA.error ?? '')).toContain('MEMORY.md, USER.md');

        const resB = await fetch(`${urlB}/v1/memory`, {
          method: 'POST',
          headers: jsonHeaders,
          body: JSON.stringify({ action: 'add', target: badTarget, content: 'Must not leak to home B' }),
        });
        expect(resB.status).toBe(400);
      }

      // Prompt cache in home A must remain warm (not invalidated by rejected requests)
      expect((await compileA()).fromCache).toBe(true);

      // Verify disk and memory state in both isolated homes are untouched
      expect(readFileSync(join(dataA, 'MEMORY.md'), 'utf8')).toBe('Home A baseline fact');
      expect(existsSync(join(dataA, 'USER.md'))).toBe(false);
      expect(existsSync(join(dataB, 'MEMORY.md'))).toBe(false);
      expect(existsSync(join(dataB, 'USER.md'))).toBe(false);

      // Legacy valid `operation` alias still works when canonical target is supplied
      const opRes = await fetch(`${urlB}/v1/memory`, {
        method: 'POST',
        headers: jsonHeaders,
        body: JSON.stringify({ operation: 'add', target: 'USER.md', content: 'Home B user note' }),
      });
      expect(opRes.status).toBe(200);
      expect(readFileSync(join(dataB, 'USER.md'), 'utf8')).toBe('Home B user note');
      expect(existsSync(join(dataA, 'USER.md'))).toBe(false);
    } finally {
      await Promise.all([srvA.shutdown(), srvB.shutdown()]);
    }
  });
});
