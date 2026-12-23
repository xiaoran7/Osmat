/**
 * Regression suite for:
 * 1) Missing workspace directory auto-creation + security fences (`/v1/workspaces/select`)
 * 2) Local-first direct `osmat-runner` command dispatch & live running status merge
 * 3) Osmat ACP plugin auto-registration preserving sibling plugins & disabled flag
 * Author: Tanner
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { execFile } from 'node:child_process';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createOsmatServer, type OsmatServerHandle } from '../src/index.js';
import { ensureOsmatAcpPluginInstalled } from '../src/osmat-acp-plugin-bridge.js';
import { buildLiveOsmatCandidates, mergeDiscoveryCandidates, withLocalClaudeEfforts } from '../src/local-runner-merge.js';

const JSON_HEADERS = { 'Content-Type': 'application/json' };

describe('Osmat v2.7.1 — Workspace Auto-Create, Local-First Runner Direct & ACP Plugin', () => {
  it('retains the shared title when local discovery only contains an attachment', () => {
    const shared = { provider_session_id: 'one', title: '检查会话历史' };
    const local = { ...shared, title: '[附件 image.png: image/png', execution_state: 'running' };
    expect(mergeDiscoveryCandidates([shared], [local], [])[0]).toMatchObject({ ...shared, execution_state: 'running' });
  });

  it('matches Claude Code capabilities to the same upstream and preserves explicit Runner levels', () => {
    const base = 'https://models.example';
    const settings = { model: 'main', env: {
      ANTHROPIC_BASE_URL: `${base}/`, CLAUDE_CODE_MODEL_CAPABILITIES: 'main=effort,xhigh_effort,max_effort;basic=effort;fixed=effort',
    } };
    const entries = [{ id: 'main' }, { id: 'basic' }, { id: 'fixed', supportedReasoningEfforts: [] }, { id: 'other' }];
    const response = { hello: { models: { agents: { claude_code: entries, codex: [{ id: 'main' }] } } } };
    const live = entries.map(({ id }) => ({ id, supported_reasoning_levels: ['low', 'high', 'xhigh'] }));
    expect(withLocalClaudeEfforts(response, settings, 'https://other.example', live)).toBe(response);
    const enriched = withLocalClaudeEfforts(response, settings, base, live);
    expect(enriched).toEqual({ hello: { models: { agents: { codex: [{ id: 'main' }], claude_code: [
      { id: 'main', is_default: true, supported_reasoning_levels: ['low', 'high', 'xhigh', 'max'] },
      { id: 'basic', supported_reasoning_levels: ['low', 'high'] },
      entries[2], entries[3],
    ] } } } });
    expect(entries[0]).toEqual({ id: 'main' });
  });

  const tempDirs: string[] = [];
  const servers: OsmatServerHandle[] = [];
  const rawServers: Array<ReturnType<typeof createServer>> = [];

  afterEach(async () => {
    while (servers.length > 0) {
      await servers.pop()!.shutdown();
    }
    while (rawServers.length > 0) {
      const s = rawServers.pop()!;
      await new Promise<void>((r) => s.close(() => r()));
    }
    while (tempDirs.length > 0) {
      rmSync(tempDirs.pop()!, { recursive: true, force: true });
    }
  });

  function makeTempDir(prefix: string): string {
    const dir = mkdtempSync(join(tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
  }

  it('auto-creates missing workspace directories safely while rejecting files and forbidden/protected paths', async () => {
    const root = makeTempDir('osmat-ws-create-');
    const dataDir = join(root, 'data');
    const defaultWs = join(root, 'default-ws');
    mkdirSync(defaultWs, { recursive: true });

    const srv = createOsmatServer({ dataDir, workspaceDir: defaultWs, port: 0, skipAdbProbe: true });
    servers.push(srv);
    const { url } = await srv.start(0);

    // 1. Nested non-existent directory -> auto-created & returned with created: true
    const newNestedDir = join(root, 'projects', 'brand-new-app');
    expect(existsSync(newNestedDir)).toBe(false);
    const createRes = await fetch(`${url}/v1/workspaces/select`, {
      method: 'POST',
      headers: JSON_HEADERS,
      body: JSON.stringify({ path: newNestedDir }),
    });
    expect(createRes.status).toBe(200);
    const createBody = (await createRes.json()) as {
      ok: boolean;
      created: boolean;
      workspace: { path: string; label: string; exists: boolean };
    };
    expect(createBody.ok).toBe(true);
    expect(createBody.created).toBe(true);
    expect(createBody.workspace.exists).toBe(true);
    expect(createBody.workspace.label).toBe('brand-new-app');
    expect(existsSync(newNestedDir)).toBe(true);

    // 2. Selecting the same directory again reports created: false
    const secondRes = await fetch(`${url}/v1/workspaces/select`, {
      method: 'POST',
      headers: JSON_HEADERS,
      body: JSON.stringify({ path: newNestedDir }),
    });
    expect(secondRes.status).toBe(200);
    expect(((await secondRes.json()) as { created: boolean }).created).toBe(false);

    // 3. Regular file is rejected cleanly
    const plainFile = join(root, 'not-a-dir.txt');
    writeFileSync(plainFile, 'hello', 'utf8');
    const fileRes = await fetch(`${url}/v1/workspaces/select`, {
      method: 'POST',
      headers: JSON_HEADERS,
      body: JSON.stringify({ path: plainFile }),
    });
    expect(fileRes.status).toBe(400);
    expect(((await fileRes.json()) as { error: string }).error).toBe('workspace_path_is_file');

    // 4. Descendant under a regular file is rejected cleanly
    const underFile = join(plainFile, 'child-dir');
    const underFileRes = await fetch(`${url}/v1/workspaces/select`, {
      method: 'POST',
      headers: JSON_HEADERS,
      body: JSON.stringify({ path: underFile }),
    });
    expect(underFileRes.status).toBe(400);
    expect(((await underFileRes.json()) as { error: string }).error).toBe('workspace_ancestor_is_file');

    // 5. Forbidden segment (.git / .ssh / .osmat) & protected dataDir are rejected WITHOUT creating directories
    const forbiddenGit = join(root, 'projects', '.git', 'hooks-escape');
    const forbiddenRes = await fetch(`${url}/v1/workspaces/select`, {
      method: 'POST',
      headers: JSON_HEADERS,
      body: JSON.stringify({ path: forbiddenGit }),
    });
    expect(forbiddenRes.status).toBe(400);
    expect(((await forbiddenRes.json()) as { error: string }).error).toBe('forbidden_workspace_path');
    expect(existsSync(forbiddenGit)).toBe(false);

    const insideData = join(dataDir, 'nested-escape');
    const insideDataRes = await fetch(`${url}/v1/workspaces/select`, {
      method: 'POST',
      headers: JSON_HEADERS,
      body: JSON.stringify({ path: insideData }),
    });
    expect(insideDataRes.status).toBe(400);
    expect(((await insideDataRes.json()) as { error: string }).error).toBe('forbidden_workspace_path');
    expect(existsSync(insideData)).toBe(false);
  });

  it('dispatches local osmat-runner commands directly without Cloud round-trip and merges live running discovery', async () => {
    const root = makeTempDir('osmat-local-direct-');
    const dataDir = join(root, 'data');
    const runnerDir = join(dataDir, 'runner');
    const defaultWs = join(root, 'ws');
    mkdirSync(runnerDir, { recursive: true });
    mkdirSync(defaultWs, { recursive: true });

    const localToken = 'tok_local_runner_secret_123';
    const localCsrf = 'csrf_local_runner_456';
    const localDeviceId = 'dev_local_pc_001';
    const liveHostGen = 'gen-live-9999';
    writeFileSync(join(runnerDir, 'local-web.token'), `${localToken}\n`, 'utf8');
    writeFileSync(join(runnerDir, 'identity.json'), JSON.stringify({ device_id: localDeviceId }), 'utf8');
    writeFileSync(join(runnerDir, 'device.json'), JSON.stringify({ device_name: 'demo-pc' }), 'utf8');

    const executedLocally: Array<{ auth: string; csrf: string; origin: string; body: Record<string, unknown> }> = [];
    const stubRunner = createServer(async (req, res) => {
      const urlObj = new URL(req.url ?? '/', 'http://127.0.0.1');
      if (req.method === 'GET' && urlObj.pathname === '/') {
        res.writeHead(200, { 'Content-Type': 'text/html' });
        res.end(`<script id="app-layout-data" type="application/json">{"contentMax":1100,"csrfToken":"${localCsrf}"}</script>`);
        return;
      }
      if (req.headers.authorization !== `Bearer ${localToken}`) {
        res.writeHead(401, JSON_HEADERS);
        res.end(JSON.stringify({ error: 'unauthorized' }));
        return;
      }
      if (req.method === 'GET' && urlObj.pathname === '/api/status') {
        res.writeHead(200, JSON_HEADERS);
        res.end(JSON.stringify({
          type: 'status',
          result: {
            host_generation: liveHostGen,
            workspaces: [defaultWs],
            remote_enabled: true,
            remote_connected: true,
          },
        }));
        return;
      }
      if (req.method === 'GET' && urlObj.pathname === '/api/snapshot') {
        res.writeHead(200, JSON_HEADERS);
        res.end(JSON.stringify({
          type: 'snapshot',
          result: {
            sessions: [
              {
                hub_session_id: 'hub_local_1',
                provider_session_id: 'ag_live_running_1',
                workspace_path: defaultWs,
                execution_state: 'running',
                control_connected: true,
                host_generation: liveHostGen,
              },
            ],
            pending_approvals: [],
            pending_questions: [],
            cursor: 42,
          },
        }));
        return;
      }
      if (req.method === 'GET' && urlObj.pathname === '/api/discover') {
        res.writeHead(200, JSON_HEADERS);
        res.end(JSON.stringify({
          type: 'discovery',
          result: {
            codex_turn_steer: true,
            available_agents: [
              { id: 'antigravity', label: 'Antigravity', available: true, launchable: true },
              { id: 'codex', label: 'Codex', available: false, launchable: false, reason: 'binary_not_found' },
            ],
            candidates: [
              {
                provider: 'antigravity',
                provider_session_id: 'ag_live_running_1',
                workspace_path: defaultWs,
                title: 'Active Antigravity Run',
                model: 'gemini-4-pro',
                execution_state: 'running',
                last_activity_at_ms: Date.now(),
                resumable: true,
              },
            ],
            has_more: false,
          },
        }));
        return;
      }
      if (req.method === 'GET' && urlObj.pathname === '/api/models') {
        res.writeHead(200, JSON_HEADERS);
        res.end(JSON.stringify({
          agents: {
            codex: [{ id: 'gpt-5.4', display_name: 'GPT-5.4' }],
            claude_code: [{ id: 'claude-opus-4-6', display_name: 'Claude Opus 4.6' }],
          },
          data: [{ id: 'gpt-5.4', display_name: 'GPT-5.4' }],
        }));
        return;
      }
      if (req.method === 'POST' && urlObj.pathname === '/api/authorize-workspace') {
        const chunks: Buffer[] = [];
        for await (const chunk of req) chunks.push(Buffer.from(chunk));
        const { workspace } = JSON.parse(Buffer.concat(chunks).toString());
        res.writeHead(200, JSON_HEADERS);
        res.end(JSON.stringify(req.headers['x-agenthub-csrf'] === localCsrf && workspace.endsWith('new-folder')
          ? { type: 'workspace', result: workspace }
          : { type: 'error', result: { code: 'workspace_limit_exceeded' } }));
        return;
      }
      if (req.method === 'POST' && urlObj.pathname === '/api/execute') {
        const chunks: Buffer[] = [];
        for await (const chunk of req) chunks.push(Buffer.from(chunk));
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>;
        if (req.headers['x-agenthub-csrf'] !== localCsrf) {
          res.writeHead(403, JSON_HEADERS);
          res.end(JSON.stringify({ error: 'csrf_mismatch' }));
          return;
        }
        executedLocally.push({
          auth: String(req.headers.authorization ?? ''),
          csrf: String(req.headers['x-agenthub-csrf'] ?? ''),
          origin: String(req.headers.origin ?? ''),
          body,
        });
        res.writeHead(200, JSON_HEADERS);
        res.end(JSON.stringify({
          type: 'receipt',
          result: {
            client_cmd_id: body.client_cmd_id,
            hub_session_id: body.hub_session_id,
            status: 'accepted',
          },
        }));
        return;
      }
      res.writeHead(404, JSON_HEADERS);
      res.end(JSON.stringify({ error: 'not_found' }));
    });
    rawServers.push(stubRunner);
    await new Promise<void>((r) => stubRunner.listen(0, '127.0.0.1', () => r()));
    const runnerPort = (stubRunner.address() as AddressInfo).port;

    // Intentionally leave Cloud AgentHub unconfigured — Desktop must still work 100% locally!
    const srv = createOsmatServer({
      dataDir,
      workspaceDir: defaultWs,
      agentHubRunnerPort: runnerPort,
      port: 0,
      skipAdbProbe: true,
    });
    servers.push(srv);
    const { url } = await srv.start(0);

    // 1. /v3/remote/sessions works offline/unconfigured by surfacing local osmat-runner
    const sessRes = await fetch(`${url}/v3/remote/sessions`);
    expect(sessRes.status).toBe(200);
    const sessBody = (await sessRes.json()) as {
      ok: boolean;
      local_direct: boolean;
      runners: Array<{ runner_id: string; online: boolean; host_generation: string }>;
      sessions: Array<{ hub_session_id: string; execution_state: string }>;
    };
    expect(sessBody.ok).toBe(true);
    expect(sessBody.local_direct).toBe(true);
    expect(sessBody.runners[0]?.runner_id).toBe(localDeviceId);
    expect(sessBody.runners[0]?.online).toBe(true);
    expect(sessBody.runners[0]?.host_generation).toBe(liveHostGen);
    expect(sessBody.runners[0]).toMatchObject({ codex_turn_steer: true });
    expect(sessBody.sessions[0]?.execution_state).toBe('running');

    // 2. /v3/remote/runners/:id/hello returns LIVE running candidate + live models + Osmat agent
    const helloRes = await fetch(`${url}/v3/remote/runners/${encodeURIComponent(localDeviceId)}/hello`);
    expect(helloRes.status).toBe(200);
    const helloBody = (await helloRes.json()) as {
      local_direct: boolean;
      hello: {
        available_agents: Array<{ id: string }>;
        models: { agents: Record<string, Array<{ id: string }>> };
        discovery: { candidates: Array<{ provider_session_id: string; execution_state: string }> };
      };
    };
    expect(helloBody.local_direct).toBe(true);
    expect(helloBody).toMatchObject({ codex_turn_steer: true });
    expect(helloBody.hello.discovery.candidates.some((c) => c.provider_session_id === 'ag_live_running_1' && c.execution_state === 'running')).toBe(true);
    expect(helloBody.hello.models.agents.codex?.[0]?.id).toBe('gpt-5.4');
    expect(helloBody.hello.available_agents.some((a) => a.id === 'osmat')).toBe(true);
    expect(helloBody.hello.available_agents).toContainEqual(expect.objectContaining({ id: 'antigravity', launchable: true }));
    expect(helloBody.hello.available_agents).toContainEqual(expect.objectContaining({ id: 'codex', launchable: false }));

    // 3. POST /v3/remote/runners/:id/commands dispatches DIRECTLY to local osmat-runner (/api/execute)
    const cmdRes = await fetch(`${url}/v3/remote/runners/${encodeURIComponent(localDeviceId)}/commands`, {
      method: 'POST',
      headers: JSON_HEADERS,
      body: JSON.stringify({
        client_cmd_id: 'cmd-local-1',
        hub_session_id: 'hub_new_1',
        host_generation: liveHostGen,
        command: {
          action: 'connect',
          mode: 'create',
          workspace_path: defaultWs,
          agent_type: 'codex',
          model: 'gpt-5.4',
          initial_prompt: { text: 'hello local runner', model: 'gpt-5.4', effort: 'high' },
        },
      }),
    });
    expect(cmdRes.status).toBe(200);
    const cmdBody = (await cmdRes.json()) as { ok: boolean; local_direct: boolean; receipt: { status: string } };
    expect(cmdBody.ok).toBe(true);
    expect(cmdBody.local_direct).toBe(true);
    expect(cmdBody.receipt.status).toBe('accepted');
    expect(executedLocally).toHaveLength(1);
    expect(executedLocally[0]?.csrf).toBe(localCsrf);
    expect(executedLocally[0]?.origin).toBe(`http://127.0.0.1:${runnerPort}`);
    expect((executedLocally[0]?.body.command as { model?: string })?.model).toBe('gpt-5.4');

    const post = (path: string, body: object) => fetch(url + path, {
      method: 'POST', headers: JSON_HEADERS, body: JSON.stringify(body),
    });
    const peers = await (await fetch(url + '/v1/cross-device/peers')).json();
    const ws = peers.pcs.find((pc: { id: string }) => pc.id === localDeviceId).workspaces[0];
    expect(ws).toMatch(/^ws-ws-[0-9a-f]{16}$/);
    const input = { action: 'dispatch_session', runnerId: localDeviceId, workspacePath: defaultWs, prompt: 'test' };
    const result = await post('/v1/cross-device/invoke', { tool: 'pc_control', input });
    expect(await result.json()).toMatchObject({ ok: true, data: { workspaceId: ws, local: true } });
    expect(executedLocally).toHaveLength(2);
    expect(executedLocally[1]?.body.command).toMatchObject({ workspace_path: ws });

    const fs = '/v3/remote/runners/' + localDeviceId + '/fs/';
    const list = await fetch(url + fs + 'dirs?path=' + encodeURIComponent(root));
    expect(await list.json()).toMatchObject({ local_direct: true, entries: [{ name: 'ws' }] });
    const folder = { path: defaultWs, name: 'new-folder' };
    expect((await post(fs + 'mkdir', { ...folder, name: '..' })).status).toBe(400);
    expect((await post(fs + 'mkdir', { ...folder, name: 'NUL.txt' })).status).toBe(400);
    expect((await post(fs + 'mkdir', { ...folder, path: dataDir })).status).toBe(403);
    expect((await post(fs + 'mkdir', folder)).status).toBe(200);
    expect((await post(fs + 'mkdir', folder)).status).toBe(409);
    const path = join(defaultWs, folder.name);
    const selected = await post(fs + 'select', { path });
    expect(await selected.json()).toMatchObject({ workspace_id: expect.stringMatching(/^ws-new-folder-[0-9a-f]{16}$/) });
    expect((await post(fs + 'select', { path: root })).status).toBe(400);
    expect(srv.workspaceBrowser.resolveRegisteredWorkspacePath(root)).toBeNull();
  });

  it('discovers an archived mirror and reads only the active branch through the installed ACP bridge', async () => {
    const root = makeTempDir('osmat-acp-archive-');
    const plugin = ensureOsmatAcpPluginInstalled({ version: 'test', dataDir: root, pluginRoot: join(root, 'plugins') });
    const srv = createOsmatServer({
      dataDir: root, workspaceDir: join(root, 'ws'), port: 0, skipAdbProbe: true, apiToken: 'test',
      streamTurnOverride: async () => { throw new Error('manual checkpoints are local'); },
    });
    servers.push(srv);
    const { url } = await srv.start(0, '127.0.0.1');
    const sessionId = 'sess_direct';
    const store = srv.productStore;
    store.createSession({ sessionId, title: 'pending review' });
    const meta = { timestamp: new Date().toISOString(), harnessMode: 'pi-sovereign' as const };
    store.appendSessionEntries(sessionId, [
      { ...meta, id: 'u', parentId: null, kind: 'user', content: 'report status' },
      { ...meta, id: 'old', parentId: 'u', kind: 'assistant', content: 'other branch' },
      { ...meta, id: 'a', parentId: 'u', kind: 'assistant', content: 'verified', thinking: 'private thought' },
    ]);
    store.updateSession(sessionId, { archived: true });
    const providerId = 'osmat_' + sessionId;
    expect(buildLiveOsmatCandidates(store)).toContainEqual(expect.objectContaining({ provider_session_id: providerId }));
    const requests = [
      { method: 'agenthub/discover', params: {} },
      { method: 'agenthub/history', params: { sessionId: providerId } },
      { method: 'session/prompt', params: { sessionId: providerId, prompt: '/compact preserve status' } },
    ];
    const output = await new Promise<string>((resolve, reject) => {
      const child = execFile(process.execPath, [join(plugin.pluginDir, 'index.mjs')], {
        env: { ...process.env, OSMAT_LOCAL_HUB_URL: url, OSMAT_LOCAL_HUB_TOKEN: 'test' }, timeout: 7000, windowsHide: true,
      }, (error, stdout) => error ? reject(error) : resolve(stdout));
      child.stdin!.end(requests.map((request, id) => JSON.stringify({ jsonrpc: '2.0', id, ...request })).join('\n'));
    });
    const frames = output.trim().split('\n').map(line => JSON.parse(line));
    expect(frames[0].result.sessions[0].sessionId).toBe(providerId);
    expect(frames[1].result.items).toMatchObject([
      { role: 'user', kind: 'message', text: 'report status' },
      { role: 'assistant', kind: 'thinking', text: 'private thought' },
      { role: 'assistant', kind: 'message', text: 'verified' },
    ]);
    expect(output).not.toContain('other branch');
    expect(frames.some(f => f.params?.update?.content?.text?.includes('已跳过上下文压缩'))).toBe(true);
    expect(frames.at(-1)?.result?.stopReason).toBe('end_turn');
  });

  it('forwards Runner ACP model and effort metadata to the Hub without overriding the default', async () => {
    const root = makeTempDir('osmat-acp-effort-');
    const plugin = ensureOsmatAcpPluginInstalled({ version: 'test', dataDir: root, pluginRoot: join(root, 'plugins') });
    const received: Record<string, unknown>[] = [];
    const hub = createServer(async (req, res) => {
      let body = '';
      for await (const chunk of req) body += chunk;
      received.push(JSON.parse(body));
      res.end(req.url === '/v1/sessions' ? JSON.stringify({ session: { sessionId: 'test' } }) : '');
    });
    rawServers.push(hub);
    await new Promise<void>(resolve => hub.listen(0, '127.0.0.1', resolve));
    const url = `http://127.0.0.1:${(hub.address() as AddressInfo).port}`;
    const requests = [
      { method: 'session/new', params: { _meta: { model: 'initial' } } },
      ...['none', 'xhigh', undefined].map(effort => ({
        method: 'session/prompt', params: {
          sessionId: 'test', prompt: [{ type: 'text', text: 'Check' }], _meta: { model: 'chosen', effort },
          collabMode: 'scoped_shared', writeScope: { allowGlobs: ['src/**'] },
        },
      })),
    ];
    await new Promise<void>((resolve, reject) => {
      const child = execFile(process.execPath, [join(plugin.pluginDir, 'index.mjs')], {
        env: { ...process.env, OSMAT_LOCAL_HUB_URL: url, OSMAT_LOCAL_HUB_TOKEN: 'test' }, timeout: 5000, windowsHide: true,
      }, error => error ? reject(error) : resolve());
      child.stdin!.end(requests.map((request, id) => JSON.stringify({ jsonrpc: '2.0', id, ...request })).join('\n'));
    });
    expect(received).toHaveLength(4);
    expect(received[0]?.modelId).toBe('initial');
    expect(received[1]).toMatchObject({
      modelId: 'chosen', effort: 'none', collabMode: 'scoped_shared', writeScope: { allowGlobs: ['src/**'] },
    });
    expect(received[2]).toMatchObject({ modelId: 'chosen', effort: 'xhigh' });
    expect(received[3]).not.toHaveProperty('effort');
  });

  it('registers built-in Osmat ACP plugin cleanly without clobbering sibling plugins or explicit disable', () => {
    const root = makeTempDir('osmat-acp-plugin-');
    const pluginRoot = join(root, 'plugins');
    mkdirSync(pluginRoot, { recursive: true });
    writeFileSync(
      join(pluginRoot, 'state.json'),
      JSON.stringify({
        schema_version: 1,
        installed: {
          other_agent: { id: 'other_agent', version: '1.0.0', enabled: true },
        },
      }),
      'utf8',
    );

    const first = ensureOsmatAcpPluginInstalled({ version: '2.7.0', dataDir: join(root, 'osmat-home'), pluginRoot });
    expect(first.installed).toBe(true);
    expect(first.updated).toBe(true);
    expect(existsSync(join(first.pluginDir, 'manifest.json'))).toBe(true);
    expect(existsSync(join(first.pluginDir, 'index.mjs'))).toBe(true);

    const manifest = JSON.parse(readFileSync(join(first.pluginDir, 'manifest.json'), 'utf8')) as {
      id: string;
      runtime: { protocol: string; command: string; args: string[] };
    };
    expect(manifest.id).toBe('osmat');
    expect(manifest.runtime.protocol).toBe('acp');
    expect(manifest.runtime.command).toBe('node');
    expect(manifest.runtime.args).toEqual(['index.mjs']);

    const state1 = JSON.parse(readFileSync(first.stateFile, 'utf8')) as {
      installed: Record<string, { enabled: boolean }>;
    };
    expect(state1.installed.other_agent?.enabled).toBe(true);
    expect(state1.installed.osmat?.enabled).toBe(true);

    // Idempotent second run should not rewrite disk
    const second = ensureOsmatAcpPluginInstalled({ version: '2.7.0', dataDir: join(root, 'osmat-home'), pluginRoot });
    expect(second.installed).toBe(true);
    expect(second.updated).toBe(false);

    // Explicit user disable must be preserved across upgrades
    state1.installed.osmat!.enabled = false;
    writeFileSync(first.stateFile, JSON.stringify(state1, null, 2), 'utf8');
    const third = ensureOsmatAcpPluginInstalled({ version: '2.7.1', dataDir: join(root, 'osmat-home'), pluginRoot });
    expect(third.updated).toBe(true);
    const state3 = JSON.parse(readFileSync(first.stateFile, 'utf8')) as {
      installed: Record<string, { enabled: boolean; version: string }>;
    };
    expect(state3.installed.osmat?.enabled).toBe(false);
    expect(state3.installed.osmat?.version).toBe('2.7.1');
    expect(state3.installed.other_agent?.enabled).toBe(true);
  });

  it('preserves Cloud ws-* workspace_path across local discovery/session merges and filters local events fallback by runner & hub', async () => {
    const root = makeTempDir('osmat-ws-preserve-');
    const dataDir = join(root, 'data');
    const runnerDir = join(dataDir, 'runner');
    const defaultWs = join(root, 'Demospace');
    mkdirSync(runnerDir, { recursive: true });
    mkdirSync(defaultWs, { recursive: true });

    const localToken = 'tok_ws_preserve_123';
    const localCsrf = 'abcdef0123456789abcdef0123456789';
    const localDeviceId = 'dev_local_pc_ws_001';
    const liveHostGen = 'gen-ws-preserve-1';
    const validWsId = 'ws-Demospace-0123456789abcdef';
    let cloudCommands = 0;
    writeFileSync(join(runnerDir, 'local-web.token'), `${localToken}\n`, 'utf8');
    writeFileSync(join(runnerDir, 'identity.json'), JSON.stringify({ device_id: localDeviceId }), 'utf8');
    writeFileSync(join(runnerDir, 'device.json'), JSON.stringify({ device_name: 'demo-pc' }), 'utf8');

    const stubRunner = createServer((req, res) => {
      const urlObj = new URL(req.url ?? '/', 'http://127.0.0.1');
      if (req.method === 'GET' && urlObj.pathname === '/') {
        res.writeHead(200, { 'Content-Type': 'text/html' });
        res.end(`<script id="app-layout-data" type="application/json">{"csrfToken":"${localCsrf}"}</script>`);
        return;
      }
      if (req.method === 'GET' && urlObj.pathname === '/api/status') {
        res.writeHead(200, JSON_HEADERS);
        res.end(JSON.stringify({
          type: 'status',
          result: { host_generation: liveHostGen, workspaces: [defaultWs], remote_enabled: true, remote_connected: true },
        }));
        return;
      }
      if (req.method === 'GET' && urlObj.pathname === '/api/snapshot') {
        res.writeHead(200, JSON_HEADERS);
        res.end(JSON.stringify({
          type: 'snapshot',
          result: {
            sessions: [
              {
                hub_session_id: 'hub_bound_1',
                provider_session_id: 'ag_1',
                workspace_path: defaultWs,
                execution_state: 'running',
                control_connected: false,
                host_generation: liveHostGen,
              },
            ],
            pending_approvals: [],
            pending_questions: [],
            cursor: 10,
          },
        }));
        return;
      }
      if (req.method === 'GET' && urlObj.pathname === '/api/discover') {
        res.writeHead(200, JSON_HEADERS);
        res.end(JSON.stringify({
          type: 'discovery',
          result: {
            candidates: [
              {
                provider: 'antigravity',
                provider_session_id: 'ag_1',
                workspace_path: defaultWs,
                title: 'Fresh Local Title',
                execution_state: 'running',
                last_activity_at_ms: Date.now(),
                resumable: true,
              },
              {
                provider: 'codex',
                provider_session_id: 'codex_local_only',
                workspace_path: defaultWs,
                title: 'Local Only Session Mapped Back To ws-*',
                execution_state: 'idle',
                last_activity_at_ms: Date.now() - 1000,
                resumable: true,
              },
            ],
          },
        }));
        return;
      }
      if (req.method === 'GET' && urlObj.pathname === '/api/models') {
        res.writeHead(200, JSON_HEADERS);
        res.end(JSON.stringify({ agents: {}, data: [] }));
        return;
      }
      if (req.method === 'POST' && urlObj.pathname === '/api/execute') {
        res.writeHead(200, JSON_HEADERS);
        res.end(JSON.stringify({ type: 'error', result: { code: 'workspace_not_authorized' } }));
        return;
      }
      if (req.method === 'GET' && urlObj.pathname === '/api/events') {
        res.writeHead(200, JSON_HEADERS);
        res.end(JSON.stringify({
          type: 'events',
          result: {
            cursor: 12,
            events: [
              { cursor: 9, payload: { type: 'receipt', receipt: { status: 'accepted' } } },
              { cursor: 10, payload: { type: 'event', event: { kind: 'item/completed' } } },
              { cursor: 11, payload: { type: 'event', event: {
                hub_session_id: 'hub_bound_1', kind: 'turn/completed', raw: { params: { turn: { id: 'second', durationMs: 3553 } } },
              } } },
              { cursor: 12, payload: { type: 'event', event: { binding: { hub_session_id: 'hub_other_2' }, kind: 'message/created' } } },
            ],
          },
        }));
        return;
      }
      res.writeHead(404, JSON_HEADERS);
      res.end(JSON.stringify({ error: 'not_found' }));
    });
    rawServers.push(stubRunner);
    await new Promise<void>((r) => stubRunner.listen(0, '127.0.0.1', () => r()));
    const runnerPort = (stubRunner.address() as AddressInfo).port;

    const stubCloud = createServer((req, res) => {
      const urlObj = new URL(req.url ?? '/', 'http://127.0.0.1');
      if (req.method === 'POST' && urlObj.pathname === '/v1/auth/login') {
        res.writeHead(200, {
          ...JSON_HEADERS,
          'Set-Cookie': 'agent_pulse_session=sess-ws-preserve; Path=/; HttpOnly',
        });
        res.end(JSON.stringify({ ok: true }));
        return;
      }
      if (req.method === 'GET' && urlObj.pathname === '/v3/remote/sessions') {
        res.writeHead(200, JSON_HEADERS);
        res.end(JSON.stringify({
          ok: true,
          cursor: 5,
          runners: [
            {
              runner_id: localDeviceId,
              online: true,
              host_generation: liveHostGen,
              device_name: 'demo-pc',
              hello: {
                host_generation: liveHostGen,
                workspaces: [validWsId],
                workspace_labels: { [validWsId]: defaultWs.replace(/\\/g, '/') },
              },
            },
          ],
          sessions: [
            {
              runner_id: localDeviceId,
              hub_session_id: 'hub_bound_1',
              provider: 'antigravity',
              workspace_path: validWsId,
              binding: {
                hub_session_id: 'hub_bound_1',
                provider_session_id: 'ag_1',
                workspace_path: validWsId,
                execution_state: 'idle',
                control_connected: false,
              },
            },
          ],
        }));
        return;
      }
      if (req.method === 'GET' && urlObj.pathname === `/v3/remote/runners/${localDeviceId}/hello`) {
        res.writeHead(200, JSON_HEADERS);
        res.end(JSON.stringify({
          ok: true,
          runner_id: localDeviceId,
          online: true,
          hello: {
            host_generation: liveHostGen,
            workspaces: [validWsId],
            workspace_labels: { [validWsId]: defaultWs.replace(/\\/g, '/') },
            discovery: {
              candidates: [
                {
                  provider: 'antigravity',
                  provider_session_id: 'ag_1',
                  workspace_path: validWsId,
                  title: 'Cloud Title',
                  execution_state: 'idle',
                  last_activity_at_ms: Date.now() - 5000,
                },
              ],
            },
          },
        }));
        return;
      }
      if (urlObj.pathname.endsWith('/commands')) cloudCommands++;
      if (urlObj.pathname === '/v3/remote/events' || urlObj.pathname === `/v3/remote/sessions/${localDeviceId}/hub_bound_1`) {
        res.writeHead(200, JSON_HEADERS);
        res.end(JSON.stringify({ ok: true, source: 'gateway', query: Object.fromEntries(urlObj.searchParams) }));
        return;
      }
      res.writeHead(502, JSON_HEADERS);
      res.end(JSON.stringify({ error: 'cloud_offline' }));
    });
    rawServers.push(stubCloud);
    await new Promise<void>((r) => stubCloud.listen(0, '127.0.0.1', () => r()));
    const cloudPort = (stubCloud.address() as AddressInfo).port;

    const srv = createOsmatServer({
      dataDir,
      workspaceDir: defaultWs,
      agentHubRunnerPort: runnerPort,
      port: 0,
      skipAdbProbe: true,
    });
    servers.push(srv);
    const { url } = await srv.start(0);
    const loginRes = await fetch(`${url}/v1/agenthub/login`, {
      method: 'POST',
      headers: JSON_HEADERS,
      body: JSON.stringify({ baseUrl: `http://127.0.0.1:${cloudPort}`, email: 't@e.test', password: 'pw' }),
    });
    expect(loginRes.ok).toBe(true);

    const sessBody = (await (await fetch(`${url}/v3/remote/sessions`)).json()) as {
      sessions: Array<{ hub_session_id: string; workspace_path: string; execution_state: string; binding: { workspace_path: string } }>;
    };
    expect(sessBody.sessions[0]?.workspace_path).toBe(validWsId);
    expect(sessBody.sessions[0]?.binding.workspace_path).toBe(validWsId);
    expect(sessBody.sessions[0]?.execution_state).toBe('running');
    expect(sessBody).toMatchObject({ cursor: 5 });
    expect(sessBody.sessions[0]).toMatchObject({ gateway_history: true });
    const gateway = `${url}/v3/remote`;
    const denied = await fetch(`${gateway}/runners/${localDeviceId}/commands`, {
      method: 'POST', headers: JSON_HEADERS,
      body: JSON.stringify({ command: { action: 'connect', workspace_path: validWsId } }),
    });
    expect(await denied.json()).toMatchObject({ error: 'workspace_not_authorized', local_direct: true });
    expect(cloudCommands).toBe(0);
    const missing = await fetch(`${gateway}/events?runner=${localDeviceId}&hub=hub_bound_1&osmat_snapshot=1`);
    expect(missing.status).toBe(404);
    expect(await missing.json()).toMatchObject({ error: 'local_snapshot_unavailable' });
    const remoteDetail = await fetch(`${gateway}/sessions/${localDeviceId}/hub_bound_1?osmat_gateway=1`);
    expect(await remoteDetail.json()).toEqual({ ok: true, source: 'gateway', query: {} });
    const remoteEvents = await fetch(`${gateway}/events?runner=${localDeviceId}&hub=hub_bound_1&osmat_gateway=1&native_id=ag_1&after=4`);
    expect(await remoteEvents.json()).toEqual({ ok: true, source: 'gateway',
      query: { runner: localDeviceId, hub: 'hub_bound_1', after: '4' } });

    const helloBody = (await (await fetch(`${url}/v3/remote/runners/${localDeviceId}/hello`)).json()) as {
      hello: { discovery: { candidates: Array<{ provider_session_id: string; workspace_path: string; execution_state: string }> } };
    };
    const agCand = helloBody.hello.discovery.candidates.find((c) => c.provider_session_id === 'ag_1');
    const localOnlyCand = helloBody.hello.discovery.candidates.find((c) => c.provider_session_id === 'codex_local_only');
    expect(agCand?.workspace_path).toBe(validWsId);
    expect(agCand?.execution_state).toBe('running');
    expect(localOnlyCand?.workspace_path).toBe(validWsId);

    // /v3/remote/events fallback must accept `runner` + `hub` query params (matching Web client)
    const evBody = (await (await fetch(`${url}/v3/remote/events?runner=${localDeviceId}&hub=hub_bound_1&after=0`)).json()) as {
      ok: boolean;
      local_direct: boolean;
      events: Array<{ payload: { event: { hub_session_id: string } } }>;
    };
    expect(evBody.ok).toBe(true);
    expect(evBody.local_direct).toBe(true);
    expect(evBody.events).toHaveLength(1);
    expect(evBody.events[0]?.payload.event.hub_session_id).toBe('hub_bound_1');
    expect(evBody.events[0]?.payload.event).toMatchObject({ kind: 'turn/completed', raw: { params: { turn: { durationMs: 3553 } } } });
  });
});
