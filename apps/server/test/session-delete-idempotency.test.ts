/**
 * Regression tests for idempotent DELETE /v1/sessions/:id on @osmat/server.
 * Author: Tanner
 */
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { PersistentChatSession } from '@osmat/protocol';
import { createOsmatServer, type OsmatServerHandle } from '../src/index.js';

const jsonHeaders = { 'Content-Type': 'application/json' };

describe('DELETE /v1/sessions/:id idempotency', () => {
  const activeServers: OsmatServerHandle[] = [];
  const tempDirs: string[] = [];

  afterEach(async () => {
    while (activeServers.length > 0) await activeServers.pop()!.shutdown();
    while (tempDirs.length > 0) await rm(tempDirs.pop()!, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
  });

  async function bootServer(): Promise<string> {
    const dataDir = await mkdtemp(join(tmpdir(), 'osmat-del-idem-data-'));
    const workspaceDir = await mkdtemp(join(tmpdir(), 'osmat-del-idem-ws-'));
    tempDirs.push(dataDir, workspaceDir);
    const srv = createOsmatServer({ port: 0, dataDir, workspaceDir, skipAdbProbe: true });
    activeServers.push(srv);
    const { url } = await srv.start(0, '127.0.0.1');
    return url;
  }

  it('returns HTTP 200 deleted: true on first delete, HTTP 200 deleted: false on repeat delete, and HTTP 404 on subsequent GET/PATCH', async () => {
    const url = await bootServer();

    const createRes = await fetch(`${url}/v1/sessions`, {
      method: 'POST',
      headers: jsonHeaders,
      body: JSON.stringify({ title: 'Idempotent Delete Target' }),
    });
    expect(createRes.status).toBe(200);
    const { session } = (await createRes.json()) as { ok: boolean; session: PersistentChatSession };
    const sid = session.sessionId;

    const firstDelRes = await fetch(`${url}/v1/sessions/${encodeURIComponent(sid)}`, { method: 'DELETE' });
    expect(firstDelRes.status).toBe(200);
    expect(await firstDelRes.json()).toEqual({ ok: true, deleted: true, sessionId: sid });

    const secondDelRes = await fetch(`${url}/v1/sessions/${encodeURIComponent(sid)}`, { method: 'DELETE' });
    expect(secondDelRes.status).toBe(200);
    expect(await secondDelRes.json()).toEqual({ ok: true, deleted: false, sessionId: sid });

    const getRes = await fetch(`${url}/v1/sessions/${encodeURIComponent(sid)}`);
    expect(getRes.status).toBe(404);
    expect(await getRes.json()).toMatchObject({ ok: false, error: 'not_found' });

    const patchRes = await fetch(`${url}/v1/sessions/${encodeURIComponent(sid)}`, {
      method: 'PATCH',
      headers: jsonHeaders,
      body: JSON.stringify({ title: 'Should Not Revive' }),
    });
    expect(patchRes.status).toBe(404);
    expect(await patchRes.json()).toMatchObject({ ok: false, error: 'not_found' });
  });

  it('returns HTTP 200 deleted: false when deleting a session ID that never existed', async () => {
    const url = await bootServer();

    const delRes = await fetch(`${url}/v1/sessions/non-existent-session`, { method: 'DELETE' });
    expect(delRes.status).toBe(200);
    expect(await delRes.json()).toEqual({ ok: true, deleted: false, sessionId: 'non-existent-session' });
  });
});
