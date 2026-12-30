/**
 * Regression suite for preserving `groupId` and `allowedTools` on session creation and branching.
 * Author: Tanner
 */
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { PersistentChatSession } from '@osmat/protocol';
import { createOsmatServer, ProductStore, type OsmatServerHandle } from '../src/index.js';

const jsonHeaders = { 'Content-Type': 'application/json' };

describe('@osmat/server session groupId and allowedTools preservation', () => {
  const activeServers: OsmatServerHandle[] = [];
  const tempDirs: string[] = [];

  afterEach(async () => {
    while (activeServers.length > 0) await activeServers.pop()!.shutdown();
    while (tempDirs.length > 0) await rm(tempDirs.pop()!, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
  });

  async function makeDir(prefix: string): Promise<string> {
    const dir = await mkdtemp(join(tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
  }

  it('forwards groupId and validated allowedTools in POST /v1/sessions and persists them across SQLite reload', async () => {
    const dataDir = await makeDir('osmat-group-create-data-');
    const workspaceDir = await makeDir('osmat-group-create-ws-');

    const srv1 = createOsmatServer({ port: 0, dataDir, workspaceDir, skipAdbProbe: true });
    activeServers.push(srv1);
    const { url: url1 } = await srv1.start(0, '127.0.0.1');

    const createRes = await fetch(`${url1}/v1/sessions`, {
      method: 'POST',
      headers: jsonHeaders,
      body: JSON.stringify({
        title: 'Grouped Tool Session',
        groupId: '  grp_alpha  ',
        allowedTools: ['  read_file  ', 42, null, '', 'read_file', 'bash', { bad: true }],
      }),
    });
    expect(createRes.status).toBe(200);
    const { session: created } = (await createRes.json()) as { ok: boolean; session: PersistentChatSession };
    expect(created.groupId).toBe('grp_alpha');
    expect(created.allowedTools).toEqual(['read_file', 'bash']);

    const defaultRes = await fetch(`${url1}/v1/sessions`, {
      method: 'POST',
      headers: jsonHeaders,
      body: JSON.stringify({ title: 'Plain Session' }),
    });
    expect(defaultRes.status).toBe(200);
    const { session: plain } = (await defaultRes.json()) as { ok: boolean; session: PersistentChatSession };
    expect(plain.groupId).toBeUndefined();
    expect(plain.allowedTools).toBeUndefined();

    const blankGroupRes = await fetch(`${url1}/v1/sessions`, {
      method: 'POST',
      headers: jsonHeaders,
      body: JSON.stringify({ title: 'Blank Group Session', groupId: '   ', allowedTools: [123, '   '] }),
    });
    expect(blankGroupRes.status).toBe(200);
    const { session: blankGroup } = (await blankGroupRes.json()) as { ok: boolean; session: PersistentChatSession };
    expect(blankGroup.groupId).toBeUndefined();
    expect(blankGroup.allowedTools).toBeUndefined();

    await activeServers.pop()!.shutdown();

    const srv2 = createOsmatServer({ port: 0, dataDir, workspaceDir, skipAdbProbe: true });
    activeServers.push(srv2);
    const { url: url2 } = await srv2.start(0, '127.0.0.1');

    const reloadedCreated = (await (await fetch(`${url2}/v1/sessions/${created.sessionId}`)).json()) as {
      ok: boolean;
      session: PersistentChatSession;
    };
    expect(reloadedCreated.session.groupId).toBe('grp_alpha');
    expect(reloadedCreated.session.allowedTools).toEqual(['read_file', 'bash']);

    const reloadedPlain = (await (await fetch(`${url2}/v1/sessions/${plain.sessionId}`)).json()) as {
      ok: boolean;
      session: PersistentChatSession;
    };
    expect(reloadedPlain.session.groupId).toBeUndefined();
    expect(reloadedPlain.session.allowedTools).toBeUndefined();

    const listRes = (await (await fetch(`${url2}/v1/sessions`)).json()) as {
      ok: boolean;
      sessions: PersistentChatSession[];
    };
    const listedCreated = listRes.sessions.find((s) => s.sessionId === created.sessionId);
    const listedBlank = listRes.sessions.find((s) => s.sessionId === blankGroup.sessionId);
    expect(listedCreated?.groupId).toBe('grp_alpha');
    expect(listedCreated?.allowedTools).toEqual(['read_file', 'bash']);
    expect(listedBlank?.groupId).toBeUndefined();
  });

  it('inherits source.groupId in ProductStore.branchSession across SQLite reload and supports explicit override or clearing', async () => {
    const dataDir = await makeDir('osmat-group-store-branch-data-');
    const workspaceDir = await makeDir('osmat-group-store-branch-ws-');

    const store1 = new ProductStore({ dataDir, workspaceDir });
    const source = store1.createSession({
      sessionId: 'sess_src_grp',
      title: 'Parent Grouped Session',
      groupId: 'grp_alpha',
      allowedTools: ['read_file', 'grep'],
    });
    store1.appendSessionEntries(source.sessionId, [
      { id: 'e1', parentId: null, timestamp: '2026-12-28T00:00:01.000Z', kind: 'user', harnessMode: 'omo-guarded', content: 'Step 1' },
      { id: 'e2', parentId: 'e1', timestamp: '2026-12-28T00:00:02.000Z', kind: 'assistant', harnessMode: 'omo-guarded', content: 'Done 1' },
    ]);

    const inherited = store1.branchSession(source.sessionId, 'e2', 'Inherited Branch')!;
    const overridden = store1.branchSession(source.sessionId, 'e2', 'Overridden Branch', { groupId: '  grp_beta  ' })!;
    const clearedNull = store1.branchSession(source.sessionId, 'e2', 'Detached Null Branch', { groupId: null })!;
    const clearedBlank = store1.branchSession(source.sessionId, 'e2', 'Detached Blank Branch', { groupId: '   ' })!;

    expect(inherited.groupId).toBe('grp_alpha');
    expect(inherited.allowedTools).toEqual(['read_file', 'grep']);
    expect(overridden.groupId).toBe('grp_beta');
    expect(clearedNull.groupId).toBeUndefined();
    expect(clearedBlank.groupId).toBeUndefined();

    await store1.flush();
    store1.close();

    const store2 = new ProductStore({ dataDir, workspaceDir });
    try {
      expect(store2.getSession(source.sessionId)?.groupId).toBe('grp_alpha');
      expect(store2.getSession(inherited.sessionId)?.groupId).toBe('grp_alpha');
      expect(store2.getSession(overridden.sessionId)?.groupId).toBe('grp_beta');
      expect(store2.getSession(clearedNull.sessionId)?.groupId).toBeUndefined();
      expect(store2.getSession(clearedBlank.sessionId)?.groupId).toBeUndefined();
    } finally {
      await store2.flush();
      store2.close();
    }
  });

  it('inherits, overrides, and clears groupId via POST /v1/sessions/:id/branch across server reload', async () => {
    const dataDir = await makeDir('osmat-group-http-branch-data-');
    const workspaceDir = await makeDir('osmat-group-http-branch-ws-');

    const srv1 = createOsmatServer({ port: 0, dataDir, workspaceDir, skipAdbProbe: true });
    activeServers.push(srv1);
    const { url: url1 } = await srv1.start(0, '127.0.0.1');

    const { session: parent } = (await (await fetch(`${url1}/v1/sessions`, {
      method: 'POST',
      headers: jsonHeaders,
      body: JSON.stringify({ title: 'HTTP Grouped Parent', groupId: 'grp_alpha', allowedTools: ['read_file'] }),
    })).json()) as { session: PersistentChatSession };

    srv1.productStore.appendSessionEntries(parent.sessionId, [
      { id: 'u1', parentId: null, timestamp: '2026-12-28T00:00:01.000Z', kind: 'user', harnessMode: 'omo-guarded', content: 'First prompt' },
      { id: 'u2', parentId: 'u1', timestamp: '2026-12-28T00:00:02.000Z', kind: 'user', harnessMode: 'omo-guarded', content: 'Second prompt' },
    ]);

    const inheritRes = await fetch(`${url1}/v1/sessions/${parent.sessionId}/branch`, {
      method: 'POST',
      headers: jsonHeaders,
      body: JSON.stringify({ newTitle: 'HTTP Inherited Branch' }),
    });
    expect(inheritRes.status).toBe(200);
    const { session: inherited } = (await inheritRes.json()) as { session: PersistentChatSession };
    expect(inherited.groupId).toBe('grp_alpha');
    expect(inherited.allowedTools).toEqual(['read_file']);

    const overrideRes = await fetch(`${url1}/v1/sessions/${parent.sessionId}/branch`, {
      method: 'POST',
      headers: jsonHeaders,
      body: JSON.stringify({ beforeEntryId: 'u2', newTitle: 'HTTP Overridden Branch', groupId: '  grp_gamma  ' }),
    });
    expect(overrideRes.status).toBe(200);
    const { session: overridden } = (await overrideRes.json()) as { session: PersistentChatSession };
    expect(overridden.groupId).toBe('grp_gamma');
    expect(overridden.entries.map((e) => e.id)).toEqual(['u1']);

    const detachRes = await fetch(`${url1}/v1/sessions/${parent.sessionId}/branch`, {
      method: 'POST',
      headers: jsonHeaders,
      body: JSON.stringify({ newTitle: 'HTTP Detached Branch', groupId: null }),
    });
    expect(detachRes.status).toBe(200);
    const { session: detached } = (await detachRes.json()) as { session: PersistentChatSession };
    expect(detached.groupId).toBeUndefined();

    await activeServers.pop()!.shutdown();

    const srv2 = createOsmatServer({ port: 0, dataDir, workspaceDir, skipAdbProbe: true });
    activeServers.push(srv2);
    const { url: url2 } = await srv2.start(0, '127.0.0.1');

    const getInherited = (await (await fetch(`${url2}/v1/sessions/${inherited.sessionId}`)).json()) as { session: PersistentChatSession };
    const getOverridden = (await (await fetch(`${url2}/v1/sessions/${overridden.sessionId}`)).json()) as { session: PersistentChatSession };
    const getDetached = (await (await fetch(`${url2}/v1/sessions/${detached.sessionId}`)).json()) as { session: PersistentChatSession };

    expect(getInherited.session.groupId).toBe('grp_alpha');
    expect(getOverridden.session.groupId).toBe('grp_gamma');
    expect(getDetached.session.groupId).toBeUndefined();
  });
});
