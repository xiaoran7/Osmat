/**
 * Tests for RepoArbiter write isolation and change-ledger recording on agent `dovet_pull`
 * (`dovet-pull-arbiter.test.ts`).
 * Author: Tanner
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { WireStreamFn } from '@osmat/protocol';
import { DovetRelayClient, DovetRelayError } from '@osmat/plugins';
import { buildDovetAgentToolsRuntime } from '../src/dovet-agent-tools.js';
import { computeContentReadToken } from '../src/code-intel-and-edit.js';
import { createArbiterDovetWriteGuard, pullDovetFileToWorkspace } from '../src/dovet-workspace-bridge.js';
import { DovetPluginStore, createOsmatServer, type OsmatServerHandle } from '../src/index.js';
import { ArbiterWorkspaceOps, resolveCanonicalRepoIdentity } from '../src/repo-arbiter.js';
import { CollabRuntime } from '../src/routes-collab.js';
import { NodeWorkspaceOperations } from '../src/workspace-ops.js';

const FILE_UUID = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';

function createMockDovetFetch(options?: {
  payload?: string;
  fileName?: string;
  onDownload?: () => void;
}) {
  const downloads: string[] = [];
  const fileName = options?.fileName ?? 'reference.txt';
  const bytes = new TextEncoder().encode(options?.payload ?? 'pulled-from-dovet');
  const fetchImpl: typeof fetch = async (input) => {
    const url = String(input);
    if (url.includes('/messages')) {
      return new Response(JSON.stringify({
        code: 200,
        result: {
          room: 'osmat',
          hasMore: false,
          total: 1,
          items: [{
            id: 42,
            type: 'file',
            room: 'osmat',
            sender: 'phone',
            name: fileName,
            size: bytes.byteLength,
            cache: FILE_UUID,
            time: 1765000000,
          }],
        },
      }), { status: 200 });
    }
    if (url.includes(`/file/${FILE_UUID}`)) {
      downloads.push(url);
      options?.onDownload?.();
      return new Response(bytes, {
        status: 200,
        headers: { 'Content-Type': 'text/plain; charset=utf-8' },
      });
    }
    return new Response('not found', { status: 404 });
  };
  return { fetchImpl, downloads, bytes };
}

describe('dovet_pull RepoArbiter write guard', () => {
  const dirs: string[] = [];
  const servers: OsmatServerHandle[] = [];
  const collabs: CollabRuntime[] = [];
  const releases: Array<() => void> = [];

  afterEach(async () => {
    while (releases.length > 0) releases.pop()!();
    while (servers.length > 0) await servers.pop()!.shutdown();
    while (collabs.length > 0) collabs.pop()!.close();
    while (dirs.length > 0) rmSync(dirs.pop()!, { recursive: true, force: true });
  });

  function makeDir(prefix: string): string {
    const dir = mkdtempSync(join(tmpdir(), prefix));
    dirs.push(dir);
    return dir;
  }

  function makeDovetStore(dataDir: string): DovetPluginStore {
    const store = new DovetPluginStore({ dataDir });
    store.updateConfig({
      enabled: true,
      serverUrl: 'http://127.0.0.1:18999',
      authCode: 'secret-code',
      defaultRoom: 'osmat',
      enableAgentTools: true,
    });
    return store;
  }

  it('blocks dovet_pull in readonly mode before downloading bytes and leaves disk untouched', async () => {
    const workspaceDir = makeDir('osmat-dovet-ro-ws-');
    const dataDir = makeDir('osmat-dovet-ro-data-');
    writeFileSync(join(workspaceDir, 'package.json'), '{"name":"original"}\n', 'utf8');

    const baseWs = new NodeWorkspaceOperations(workspaceDir, { dataDir });
    const collab = new CollabRuntime({ dataDir, workspace: baseWs });
    collabs.push(collab);
    const prep = collab.prepareRunWorkspace({
      runId: 'run-readonly',
      sessionId: 'sess-ro',
      workspaceRoot: workspaceDir,
      baseWorkspace: baseWs,
      agentLabel: 'osmat',
      taskTitle: 'Readonly review',
      collabMode: 'readonly',
    });
    expect(prep.ok).toBe(true);
    releases.push(prep.release);

    const mock = createMockDovetFetch({ payload: '{"name":"hacked"}' });
    const runtime = buildDovetAgentToolsRuntime({
      dovetPluginStore: makeDovetStore(dataDir),
      workspaceRoot: workspaceDir,
      sessionId: 'sess-ro',
      dataDir,
      fetchImpl: mock.fetchImpl,
      workspace: prep.workspace,
    });
    expect(runtime).not.toBeNull();

    const res = await runtime!.execute({
      name: 'dovet_pull',
      input: { messageId: 42, room: 'osmat', targetPath: 'package.json' },
    });
    expect(res).not.toBeNull();
    expect(res!.ok).toBe(false);
    expect(res!.isError).toBe(true);
    const payload = JSON.parse(res!.content) as { ok: boolean; code: string; message: string };
    expect(payload.ok).toBe(false);
    expect(payload.code).toBe('READONLY_MODE');
    expect(payload.message).toContain('readonly');
    expect(mock.downloads).toEqual([]);
    expect(readFileSync(join(workspaceDir, 'package.json'), 'utf8')).toBe('{"name":"original"}\n');
    expect(collab.arbiter.listRecentChanges(prep.repoKey, 'package.json')).toEqual([]);
    prep.release();
  });

  it('enforces writeScope, protected hotspots, and records file_change_ledger in scoped_shared mode', async () => {
    const workspaceDir = makeDir('osmat-dovet-scoped-ws-');
    const dataDir = makeDir('osmat-dovet-scoped-data-');
    mkdirSync(join(workspaceDir, 'src'), { recursive: true });
    writeFileSync(join(workspaceDir, 'src', 'app.ts'), 'export const v = 1;\n', 'utf8');
    writeFileSync(join(workspaceDir, 'package-lock.json'), '{"lockfileVersion":3}\n', 'utf8');

    const baseWs = new NodeWorkspaceOperations(workspaceDir, { dataDir });
    const collab = new CollabRuntime({ dataDir, workspace: baseWs });
    collabs.push(collab);

    // Sibling lease editing src/** so hotspots are protected for shared-tree workers.
    const sibling = collab.prepareRunWorkspace({
      runId: 'run-sibling',
      sessionId: 'sess-sib',
      workspaceRoot: workspaceDir,
      baseWorkspace: baseWs,
      agentLabel: 'osmat',
      taskTitle: 'Sibling code edits',
      collabMode: 'scoped_shared',
      writeScope: { allowGlobs: ['src/**'] },
    });
    expect(sibling.ok).toBe(true);
    releases.push(sibling.release);

    const docsWorker = collab.prepareRunWorkspace({
      runId: 'run-docs',
      sessionId: 'sess-docs',
      workspaceRoot: workspaceDir,
      baseWorkspace: baseWs,
      agentLabel: 'osmat',
      taskTitle: 'Docs pull',
      collabMode: 'scoped_shared',
      writeScope: { allowGlobs: ['docs/**'] },
    });
    expect(docsWorker.ok).toBe(true);
    releases.push(docsWorker.release);

    // Default shared worker while sibling lease is active -> allowGlobs=['**'], allowHotspots=false
    const sharedWorker = collab.prepareRunWorkspace({
      runId: 'run-shared',
      sessionId: 'sess-shared',
      workspaceRoot: workspaceDir,
      baseWorkspace: baseWs,
      agentLabel: 'osmat',
      taskTitle: 'Shared pull',
    });
    expect(sharedWorker.ok).toBe(true);
    releases.push(sharedWorker.release);

    const mock = createMockDovetFetch({ payload: 'doc-content-v1', fileName: 'reference.txt' });
    const store = makeDovetStore(dataDir);
    const runtime = buildDovetAgentToolsRuntime({
      dovetPluginStore: store,
      workspaceRoot: workspaceDir,
      sessionId: 'sess-docs',
      dataDir,
      fetchImpl: mock.fetchImpl,
      workspace: docsWorker.workspace,
    });
    const sharedRuntime = buildDovetAgentToolsRuntime({
      dovetPluginStore: store,
      workspaceRoot: workspaceDir,
      sessionId: 'sess-shared',
      dataDir,
      fetchImpl: mock.fetchImpl,
      workspace: sharedWorker.workspace,
    });

    // 1) Out of scope -> blocked before download
    const outOfScope = await runtime!.execute({
      name: 'dovet_pull',
      input: { messageId: 42, room: 'osmat', targetPath: 'src/app.ts' },
    });
    expect(outOfScope!.ok).toBe(false);
    expect(outOfScope!.isError).toBe(true);
    expect(JSON.parse(outOfScope!.content)).toMatchObject({ ok: false, code: 'OUT_OF_SCOPE' });
    expect(mock.downloads).toEqual([]);
    expect(readFileSync(join(workspaceDir, 'src', 'app.ts'), 'utf8')).toBe('export const v = 1;\n');

    // 2) Protected hotspot -> blocked before download
    const hotspot = await sharedRuntime!.execute({
      name: 'dovet_pull',
      input: { messageId: 42, room: 'osmat', targetPath: 'package-lock.json' },
    });
    expect(hotspot!.ok).toBe(false);
    expect(hotspot!.isError).toBe(true);
    expect(JSON.parse(hotspot!.content)).toMatchObject({ ok: false, code: 'HOTSPOT_PROTECTED' });
    expect(mock.downloads).toEqual([]);
    expect(readFileSync(join(workspaceDir, 'package-lock.json'), 'utf8')).toBe('{"lockfileVersion":3}\n');

    // 3) In-scope path -> succeeds and appends ledger entry
    const allowed = await runtime!.execute({
      name: 'dovet_pull',
      input: { messageId: 42, room: 'osmat', targetPath: 'docs/reference.txt' },
    });
    expect(allowed!.ok).toBe(true);
    expect(allowed!.isError).toBe(false);
    expect(mock.downloads.length).toBe(1);
    expect(readFileSync(join(workspaceDir, 'docs', 'reference.txt'), 'utf8')).toBe('doc-content-v1');

    const ledger = collab.arbiter.listRecentChanges(docsWorker.repoKey, 'docs/reference.txt');
    expect(ledger.length).toBe(1);
    expect(ledger[0]).toMatchObject({
      relPath: 'docs/reference.txt',
      authorRunId: 'run-docs',
      prevHash: '',
      nextHash: computeContentReadToken(Buffer.from(mock.bytes)),
    });

    sharedWorker.release();
    docsWorker.release();
    sibling.release();

    // 4) Subsequent sibling run attempting to overwrite docs/reference.txt detects STALE_READ_CONFLICT via Intent-CAS
    const siblingVerifier = new ArbiterWorkspaceOps(baseWs, {
      arbiter: collab.arbiter,
      runId: 'run-other-writer',
      repoKey: docsWorker.repoKey,
    });
    const staleBuiltIn = await siblingVerifier.writeFile({
      path: 'docs/reference.txt',
      content: 'clobbered-without-reading',
    });
    expect(staleBuiltIn.ok).toBe(false);
    expect(staleBuiltIn.error).toContain('STALE_READ_CONFLICT');
    expect(staleBuiltIn.error).toContain('docs/reference.txt');
  });

  it('rejects dovet_pull with 409 STALE_READ_CONFLICT when a sibling modified the file (both preflight and during download)', async () => {
    const workspaceDir = makeDir('osmat-dovet-cas-ws-');
    const dataDir = makeDir('osmat-dovet-cas-data-');
    mkdirSync(join(workspaceDir, 'docs'), { recursive: true });
    writeFileSync(join(workspaceDir, 'docs', 'shared.txt'), 'v0\n', 'utf8');
    writeFileSync(join(workspaceDir, 'docs', 'race.txt'), 'race-v0\n', 'utf8');

    const baseWs = new NodeWorkspaceOperations(workspaceDir, { dataDir });
    const collab = new CollabRuntime({ dataDir, workspace: baseWs });
    collabs.push(collab);
    const repoKey = resolveCanonicalRepoIdentity(workspaceDir).repoKey;

    const runA = new ArbiterWorkspaceOps(baseWs, { arbiter: collab.arbiter, runId: 'run-a', repoKey });
    const runB = new ArbiterWorkspaceOps(baseWs, { arbiter: collab.arbiter, runId: 'run-b', repoKey });

    // Sibling run A modifies docs/shared.txt
    const writeA = await runA.writeFile({ path: 'docs/shared.txt', content: 'sibling-v1\n' });
    expect(writeA.ok).toBe(true);

    // Run B tries dovet_pull on docs/shared.txt -> blocked preflight with 409 STALE_READ_CONFLICT
    const mock1 = createMockDovetFetch({ payload: 'dovet-overwrite' });
    const client1 = new DovetRelayClient({ serverUrl: 'http://127.0.0.1:18999', fetchImpl: mock1.fetchImpl });
    let caught1: unknown;
    try {
      await pullDovetFileToWorkspace({
        client: client1,
        workspaceRoot: workspaceDir,
        messageId: 42,
        room: 'osmat',
        targetPath: 'docs/shared.txt',
        dataDir,
        writeGuard: createArbiterDovetWriteGuard(runB),
      });
    } catch (err) {
      caught1 = err;
    }
    expect(caught1).toBeInstanceOf(DovetRelayError);
    expect((caught1 as DovetRelayError).code).toBe('STALE_READ_CONFLICT');
    expect((caught1 as DovetRelayError).status).toBe(409);
    expect(mock1.downloads).toEqual([]);
    expect(readFileSync(join(workspaceDir, 'docs', 'shared.txt'), 'utf8')).toBe('sibling-v1\n');

    // TOCTOU: Sibling modifies docs/race.txt while downloadFileBytes is in flight
    const mock2 = createMockDovetFetch({
      payload: 'dovet-race-overwrite',
      onDownload: () => {
        const nextBytes = 'sibling-during-download\n';
        writeFileSync(join(workspaceDir, 'docs', 'race.txt'), nextBytes, 'utf8');
        collab.arbiter.recordFileChange({
          repoKey,
          relPath: 'docs/race.txt',
          prevHash: computeContentReadToken('race-v0\n'),
          nextHash: computeContentReadToken(nextBytes),
          authorRunId: 'run-a',
        });
      },
    });
    const client2 = new DovetRelayClient({ serverUrl: 'http://127.0.0.1:18999', fetchImpl: mock2.fetchImpl });
    let caught2: unknown;
    try {
      await pullDovetFileToWorkspace({
        client: client2,
        workspaceRoot: workspaceDir,
        messageId: 42,
        room: 'osmat',
        targetPath: 'docs/race.txt',
        dataDir,
        writeGuard: createArbiterDovetWriteGuard(runB),
      });
    } catch (err) {
      caught2 = err;
    }
    expect(caught2).toBeInstanceOf(DovetRelayError);
    expect((caught2 as DovetRelayError).code).toBe('STALE_READ_CONFLICT');
    expect((caught2 as DovetRelayError).status).toBe(409);
    expect(mock2.downloads.length).toBe(1);
    expect(readFileSync(join(workspaceDir, 'docs', 'race.txt'), 'utf8')).toBe('sibling-during-download\n');
  });

  it('wires lease?.workspace into /v1/runs/stream while keeping manual UI pull-to-workspace unblocked', async () => {
    const workspaceDir = makeDir('osmat-dovet-e2e-ws-');
    const dataDir = makeDir('osmat-dovet-e2e-data-');
    writeFileSync(join(workspaceDir, 'package.json'), '{"name":"safe"}\n', 'utf8');

    const mock = createMockDovetFetch({ payload: '{"name":"from-dovet"}', fileName: 'attachment.txt' });
    const toolResults = new Map<string, string>();
    const streamTurn: WireStreamFn = async (req) => {
      for (const message of req.messages) {
        if (message.role === 'tool_result') toolResults.set(message.toolCallId, message.content);
      }
      const done = toolResults.size > 0;
      const input = { messageId: 42, room: 'osmat', targetPath: 'package.json' };
      return {
        ok: true,
        protocolUsed: 'anthropic-messages',
        stopReason: done ? 'end_turn' : 'tool_use',
        thinking: '',
        text: done ? 'done' : '',
        resolvedModel: req.model.id,
        resolvedProvider: 'anthropic',
        ttftMs: 1,
        usage: { inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0 },
        toolCalls: done ? [] : [{ name: 'dovet_pull', id: 'pull-1', input, inputJson: JSON.stringify(input) }],
      };
    };

    const server = createOsmatServer({
      port: 0,
      workspaceDir,
      dataDir,
      autoStartRunner: false,
      skipAdbProbe: true,
      fetchImpl: mock.fetchImpl,
      streamTurnOverride: streamTurn,
    });
    servers.push(server);
    server.dovetPluginStore.updateConfig({
      enabled: true,
      serverUrl: 'http://127.0.0.1:18999',
      authCode: 'secret-code',
      defaultRoom: 'osmat',
      enableAgentTools: true,
    });
    const { url } = await server.start(0, '127.0.0.1');

    // 1) Agent run in readonly mode calls dovet_pull -> blocked before download
    const runRes = await fetch(`${url}/v1/runs/stream`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        prompt: 'Pull file',
        collabMode: 'readonly',
        modelId: 'anthropic/claude-opus-4-6',
        executionPlane: 'phone-direct-api',
        disableApprovals: true,
        tieredTools: false,
      }),
    });
    await runRes.text();
    const rawResult = toolResults.get('pull-1');
    expect(rawResult).toBeDefined();
    expect(JSON.parse(rawResult!)).toMatchObject({ ok: false, code: 'READONLY_MODE' });
    expect(mock.downloads).toEqual([]);
    expect(readFileSync(join(workspaceDir, 'package.json'), 'utf8')).toBe('{"name":"safe"}\n');

    // 2) Manual UI route POST /v1/plugins/dovet/pull-to-workspace succeeds even with an active readonly lease
    const activeLease = server.collab.prepareRunWorkspace({
      runId: 'run-active-ro',
      sessionId: 'sess-active-ro',
      workspaceRoot: workspaceDir,
      baseWorkspace: new NodeWorkspaceOperations(workspaceDir, { dataDir }),
      agentLabel: 'osmat',
      taskTitle: 'Active readonly agent',
      collabMode: 'readonly',
    });
    expect(activeLease.ok).toBe(true);
    try {
      const uiRes = await fetch(`${url}/v1/plugins/dovet/pull-to-workspace`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          messageId: 42,
          room: 'osmat',
          targetPath: 'manual/attachment.txt',
        }),
      });
      expect(uiRes.status).toBe(200);
      const body = await uiRes.json() as { ok: boolean; relativePath: string };
      expect(body.ok).toBe(true);
      expect(body.relativePath).toBe('manual/attachment.txt');
      expect(existsSync(join(workspaceDir, 'manual', 'attachment.txt'))).toBe(true);
    } finally {
      activeLease.release();
    }
  });
});
