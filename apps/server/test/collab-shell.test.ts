import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import type { WireStreamFn } from '@osmat/protocol';
import { DEFAULT_DIY_PROFILE } from '@osmat/plugins';
import { resolveCanonicalRepoIdentity } from '../src/repo-arbiter.js';
import { OsmatAcpServer } from '../src/acp-server.js';
import { buildBgProcessToolsRuntime, sharedBgProcessManager as manager } from '../src/bg-process-manager.js';
import { createOsmatServer } from '../src/index.js';

const dirs: string[] = [];
const acpServers: OsmatAcpServer[] = [];
function tempDir() {
  const dir = mkdtempSync(join(tmpdir(), 'osmat-shell-'));
  dirs.push(dir);
  return dir;
}

afterEach(async () => {
  for (const acp of acpServers.splice(0)) await acp.dispose();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

it.each([
  ['readonly', 'git commit -m blocked', { allowGlobs: ['src/**'] }, 'DESTRUCTIVE_GIT_BLOCKED'],
  ['readonly', 'echo leak > src/ui.ts', { allowGlobs: ['src/**'] }, 'READONLY_MODE'],
  ['scoped_shared', 'git reset --hard HEAD', { allowGlobs: ['src/**'] }, 'DESTRUCTIVE_GIT_BLOCKED'],
  ['scoped_shared', 'git mv docs/a.md docs/b.md', { allowGlobs: ['src/**'] }, 'OUT_OF_SCOPE'],
  ['scoped_shared', 'echo "{}" > package.json', { allowGlobs: ['**'] }, 'HOTSPOT_PROTECTED'],
  ['isolated_worktree', 'git checkout main', { allowGlobs: ['src/**'] }, 'DESTRUCTIVE_GIT_BLOCKED'],
] as const)('enforces %s shell guard (%s -> %s) for shell, background and Termux commands over HTTP and ACP', async (collabMode, command, writeScope, expectedCode) => {
  const workspaceDir = tempDir();
  if (collabMode === 'isolated_worktree') {
    const git = (args: string[]) => execFileSync('git', args, { cwd: workspaceDir, windowsHide: true, stdio: 'pipe' });
    git(['init']);
    git(['config', 'user.email', 'test@osmat.dev']);
    git(['config', 'user.name', 'Osmat Test']);
    writeFileSync(join(workspaceDir, 'README.md'), 'init\n');
    git(['add', '.']);
    git(['commit', '-m', 'init']);
  }
  const dataDir = tempDir();
  const results = new Map<string, string>();
  const tools = ['exec_shell', 'bg_process', 'termux_exec'];
  const streamTurn: WireStreamFn = async (req) => {
    for (const message of req.messages) {
      if (message.role === 'tool_result') results.set(message.toolCallId, message.content);
    }
    const done = results.size > 0;
    const input = { command, action: 'start', engine: 'builtin-shell' };
    return {
      ok: true, protocolUsed: 'anthropic-messages', stopReason: done ? 'end_turn' : 'tool_use',
      thinking: '', text: done ? 'done' : '', resolvedModel: req.model.id, resolvedProvider: 'anthropic',
      ttftMs: 1, usage: { inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0 },
      toolCalls: done ? [] : tools.map((name) => ({
        name, id: name, input, inputJson: JSON.stringify(input),
      })),
    };
  };
  const server = createOsmatServer({
    port: 0, workspaceDir, dataDir, autoStartRunner: false, skipAdbProbe: true, streamTurnOverride: streamTurn,
  });
  const { url } = await server.start(0, '127.0.0.1');
  const slotId = collabMode === 'isolated_worktree'
    ? (await server.collab.slots.createSlot({ repoPath: workspaceDir, taskTitle: 'Shell guard slot' })).slot?.slotId
    : undefined;
  const params = {
    prompt: 'Inspect workspace',
    collabMode,
    writeScope,
    ...(slotId ? { slotId } : {}),
  };
  try {
    const response = await fetch(`${url}/v1/runs/stream`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ...params, modelId: 'anthropic/claude-opus-4-6', executionPlane: 'phone-direct-api',
        disableApprovals: true, tieredTools: false }),
    });
    await response.text();
    for (const name of tools) expect(results.get(name), `HTTP ${name}`).toContain(expectedCode);
    results.clear();

    const acp = new OsmatAcpServer({ ...DEFAULT_DIY_PROFILE, defaultExecutionPlane: 'phone-direct-api' }, { dataDir, streamTurn });
    acpServers.push(acp);
    const created = await acp.handleRpcLine(JSON.stringify({
      id: 1,
      method: 'session/new',
      params: { cwd: workspaceDir, harnessMode: 'pi-sovereign' },
    }));
    const sessionId = JSON.parse(created[0]!).result.sessionId;
    await acp.handleRpcLine(JSON.stringify({ id: 2, method: 'session/prompt', params: { ...params, sessionId } }));
    for (const name of tools) expect(results.get(name), `ACP ${name}`).toContain(expectedCode);
    expect(server.collab.arbiter.listActiveLeases(resolveCanonicalRepoIdentity(workspaceDir).repoKey)).toEqual([]);
  } finally {
    await server.shutdown();
  }
});

it('isolates two workers by real root, including stdin, deleted directories and global shutdown', async () => {
  const wsA = tempDir();
  const wsB = tempDir();
  const alias = join(tempDir(), 'alias');
  symlinkSync(wsA, alias, 'junction');
  const server = createOsmatServer({ workspaceDir: wsA, dataDir: tempDir(), autoStartRunner: false, skipAdbProbe: true });
  const a = buildBgProcessToolsRuntime({
    workspaceRoot: wsA, manager, shellError: (command) => command.includes('git reset') ? 'blocked' : undefined,
  });
  const b = buildBgProcessToolsRuntime({ workspaceRoot: wsB, manager });
  const command = `node -e "process.stdin.on('data', d => console.log('echo:' + d.toString().trim())); setTimeout(() => process.exit(), 30000)"`;
  const call = async (runtime: typeof a, action: string, taskId?: string, stdinText = 'safe stdin payload') => {
    const result = await runtime.execute({
      name: 'bg_process', input: { action, taskId, command, input: stdinText },
    });
    return JSON.parse(result!.content);
  };
  try {
    const first = (await call(a, 'start')).task;
    const second = (await call(b, 'start')).task;
    expect((await call(b, 'list')).tasks.map((t: { taskId: string }) => t.taskId)).toEqual([second.taskId]);
    for (const action of ['logs', 'write_stdin', 'stop']) {
      expect((await call(b, action, first.taskId)).error).toContain('Unknown background taskId');
    }
    const reader = buildBgProcessToolsRuntime({ workspaceRoot: alias, manager, readonly: true });
    expect((await call(reader, 'start')).error).toContain('READONLY_MODE');
    expect((await call(a, 'list')).tasks.map((t: { taskId: string }) => t.taskId)).toEqual([first.taskId]);
    expect((await call(reader, 'write_stdin', first.taskId)).error).toContain('READONLY_MODE');
    expect((await call(reader, 'stop', first.taskId)).error).toContain('READONLY_MODE');
    expect((await call(reader, 'stop', 'bg_nonexistent')).error).toContain('READONLY_MODE');
    expect((await call(a, 'logs', first.taskId)).task.status).toBe('running');
    expect((await call(a, 'write_stdin', first.taskId, 'text about git reset --hard HEAD')).error).toBe('blocked');
    expect((await call(a, 'write_stdin', first.taskId, 'safe stdin payload')).ok).toBe(true);
    await expect.poll(async () => (await call(reader, 'logs', first.taskId)).logs, { timeout: 10000 })
      .toContain('echo:safe stdin payload');

    await manager.stopTasksForWorkspace(alias);
    expect((await call(a, 'logs', first.taskId)).task.status).toBe('stopped');
    expect((await call(b, 'logs', second.taskId)).task.status).toBe('running');
    rmSync(wsA, { recursive: true });
    expect((await call(a, 'list')).tasks).toEqual([]);
    expect((await call(a, 'logs', first.taskId)).ok).toBe(false);
    expect((await call(a, 'start')).ok).toBe(false);
  } finally {
    await server.shutdown();
  }
  expect(manager.listTasks(wsB)).toMatchObject([{ status: 'stopped' }]);
});

it('propagates subdirectory cwd through RepoArbiter, /v1/arbiter/shell, exec_shell, bg_process, and termux_exec', async () => {
  const workspaceDir = tempDir();
  mkdirSync(join(workspaceDir, 'packages', 'harness'), { recursive: true });
  const dataDir = tempDir();
  const server = createOsmatServer({ port: 0, workspaceDir, dataDir, autoStartRunner: false, skipAdbProbe: true });
  const { url } = await server.start(0, '127.0.0.1');
  try {
    const repoKey = resolveCanonicalRepoIdentity(workspaceDir).repoKey;
    server.collab.arbiter.acquireLease({
      runId: 'run-cwd-harness',
      repoKey,
      workspacePath: workspaceDir,
      mode: 'scoped_shared',
      agentLabel: 'worker',
      taskTitle: 'Harness work',
      intentSummary: 'Edit packages/harness',
      writeScope: { allowGlobs: ['packages/harness/**'] },
    });
    server.collab.arbiter.acquireLease({
      runId: 'run-cwd-root-only',
      repoKey,
      workspacePath: workspaceDir,
      mode: 'scoped_shared',
      agentLabel: 'worker',
      taskTitle: 'Root index only',
      intentSummary: 'Edit root index.ts only',
      writeScope: { allowGlobs: ['index.ts'] },
    });

    // Direct RepoArbiter.checkShellCommand with cwd
    expect(
      server.collab.arbiter.checkShellCommand({
        runId: 'run-cwd-harness',
        repoKey,
        command: 'echo x > index.ts',
        cwd: 'packages/harness',
      }).allowed,
    ).toBe(true);

    const blockedDirect = server.collab.arbiter.checkShellCommand({
      runId: 'run-cwd-root-only',
      repoKey,
      command: 'echo x > index.ts',
      cwd: 'packages/harness',
    });
    expect(blockedDirect.allowed).toBe(false);
    expect(blockedDirect.code).toBe('OUT_OF_SCOPE');

    // HTTP POST /v1/arbiter/shell with cwd
    const okRes = await fetch(`${url}/v1/arbiter/shell`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        workspacePath: workspaceDir,
        runId: 'run-cwd-harness',
        command: 'powershell -Command "Set-Content index.ts ok"',
        cwd: 'packages/harness',
      }),
    });
    expect(okRes.status).toBe(200);

    const failRes = await fetch(`${url}/v1/arbiter/shell`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        workspacePath: workspaceDir,
        runId: 'run-cwd-root-only',
        command: 'powershell -Command "Set-Content index.ts bad"',
        cwd: 'packages/harness',
      }),
    });
    expect(failRes.status).toBe(409);
    expect((await failRes.json()).code).toBe('OUT_OF_SCOPE');
  } finally {
    await server.shutdown();
  }

  // Exercise exec_shell, bg_process, and termux_exec with cwd: 'packages/harness' under writeScope: ['index.ts']
  const results = new Map<string, string>();
  const tools = ['exec_shell', 'bg_process', 'termux_exec'];
  const streamTurn: WireStreamFn = async (req) => {
    for (const message of req.messages) {
      if (message.role === 'tool_result') results.set(message.toolCallId, message.content);
    }
    const done = results.size > 0;
    const input = { command: 'echo x > index.ts', cwd: 'packages/harness', action: 'start', engine: 'builtin-shell' };
    return {
      ok: true, protocolUsed: 'anthropic-messages', stopReason: done ? 'end_turn' : 'tool_use',
      thinking: '', text: done ? 'done' : '', resolvedModel: req.model.id, resolvedProvider: 'anthropic',
      ttftMs: 1, usage: { inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0 },
      toolCalls: done ? [] : tools.map((name) => ({ name, id: name, input, inputJson: JSON.stringify(input) })),
    };
  };
  const runServer = createOsmatServer({
    port: 0, workspaceDir, dataDir: tempDir(), autoStartRunner: false, skipAdbProbe: true, streamTurnOverride: streamTurn,
  });
  const started = await runServer.start(0, '127.0.0.1');
  try {
    const response = await fetch(`${started.url}/v1/runs/stream`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        prompt: 'Write in subdir',
        collabMode: 'scoped_shared',
        writeScope: { allowGlobs: ['index.ts'] },
        modelId: 'anthropic/claude-opus-4-6',
        executionPlane: 'phone-direct-api',
        disableApprovals: true,
        tieredTools: false,
      }),
    });
    await response.text();
    for (const name of tools) expect(results.get(name), `HTTP ${name} with cwd`).toContain('OUT_OF_SCOPE');
  } finally {
    await runServer.shutdown();
  }
});

it('blocks bg_process start and stop in readonly mode over HTTP and ACP without spawning or terminating tasks', async () => {
  const workspaceDir = tempDir();
  const dataDir = tempDir();
  const started = manager.startTask({
    workspaceRoot: workspaceDir,
    command: `node -e "setTimeout(() => process.exit(), 30000)"`,
    label: 'writer-live-task',
  });
  expect(started.ok).toBe(true);
  if (!started.ok) return;
  const { taskId } = started.task;

  const results = new Map<string, string>();
  const streamTurn: WireStreamFn = async (req) => {
    for (const message of req.messages) {
      if (message.role === 'tool_result') results.set(message.toolCallId, message.content);
    }
    const done = results.size > 0;
    const startInput = { action: 'start', command: `node -e "setTimeout(() => process.exit(), 30000)"` };
    const stopInput = { action: 'stop', taskId };
    return {
      ok: true, protocolUsed: 'anthropic-messages', stopReason: done ? 'end_turn' : 'tool_use',
      thinking: '', text: done ? 'done' : '', resolvedModel: req.model.id, resolvedProvider: 'anthropic',
      ttftMs: 1, usage: { inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0 },
      toolCalls: done ? [] : [
        { name: 'bg_process', id: 'start_readonly', input: startInput, inputJson: JSON.stringify(startInput) },
        { name: 'bg_process', id: 'stop_live', input: stopInput, inputJson: JSON.stringify(stopInput) },
      ],
    };
  };

  const server = createOsmatServer({
    port: 0, workspaceDir, dataDir, autoStartRunner: false, skipAdbProbe: true, streamTurnOverride: streamTurn,
  });
  const { url } = await server.start(0, '127.0.0.1');
  try {
    const response = await fetch(`${url}/v1/runs/stream`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        prompt: 'Start and stop background processes',
        collabMode: 'readonly',
        modelId: 'anthropic/claude-opus-4-6',
        executionPlane: 'phone-direct-api',
        disableApprovals: true,
        tieredTools: false,
      }),
    });
    await response.text();
    expect(results.get('start_readonly'), 'HTTP readonly bg_process start').toContain('READONLY_MODE');
    expect(results.get('stop_live'), 'HTTP readonly bg_process stop').toContain('READONLY_MODE');
    expect(manager.listTasks(workspaceDir).map((t) => t.taskId)).toEqual([taskId]);
    expect(manager.getLogs(taskId, 200, workspaceDir)).toMatchObject({ ok: true, task: { status: 'running' } });
    results.clear();

    const acp = new OsmatAcpServer({ ...DEFAULT_DIY_PROFILE, defaultExecutionPlane: 'phone-direct-api' }, { dataDir, streamTurn });
    acpServers.push(acp);
    const created = await acp.handleRpcLine(JSON.stringify({ id: 1, method: 'session/new', params: { cwd: workspaceDir } }));
    const sessionId = JSON.parse(created[0]!).result.sessionId;
    await acp.handleRpcLine(JSON.stringify({
      id: 2,
      method: 'session/prompt',
      params: { prompt: 'Start and stop background processes', collabMode: 'readonly', sessionId },
    }));
    expect(results.get('start_readonly'), 'ACP readonly bg_process start').toContain('READONLY_MODE');
    expect(results.get('stop_live'), 'ACP readonly bg_process stop').toContain('READONLY_MODE');
    expect(manager.listTasks(workspaceDir).map((t) => t.taskId)).toEqual([taskId]);
    expect(manager.getLogs(taskId, 200, workspaceDir)).toMatchObject({ ok: true, task: { status: 'running' } });
  } finally {
    await server.shutdown();
  }
  expect(manager.getLogs(taskId, 200, workspaceDir)).toMatchObject({ ok: true, task: { status: 'stopped' } });
});

it('acquires RepoArbiter path lock and records change ledger for mutating termux_exec on POST /v1/runs/stream', async () => {
  const workspaceDir = tempDir();
  mkdirSync(join(workspaceDir, 'src'), { recursive: true });
  writeFileSync(join(workspaceDir, 'src', 'shared.ts'), 'export const v = 1;\n', 'utf8');

  const results = new Map<string, string>();
  const streamTurn: WireStreamFn = async (req) => {
    for (const message of req.messages) {
      if (message.role === 'tool_result') results.set(message.toolCallId, message.content);
    }
    const done = results.size > 0;
    const input = { command: 'echo updated > src/shared.ts', engine: 'builtin-shell' };
    return {
      ok: true, protocolUsed: 'anthropic-messages', stopReason: done ? 'end_turn' : 'tool_use',
      thinking: '', text: done ? 'done' : '', resolvedModel: req.model.id, resolvedProvider: 'anthropic',
      ttftMs: 1, usage: { inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0 },
      toolCalls: done ? [] : [{ name: 'termux_exec', id: 'termux_write', input, inputJson: JSON.stringify(input) }],
    };
  };

  const server = createOsmatServer({
    port: 0, workspaceDir, dataDir: tempDir(), autoStartRunner: false, skipAdbProbe: true, streamTurnOverride: streamTurn,
  });
  const { url } = await server.start(0, '127.0.0.1');
  const repoKey = resolveCanonicalRepoIdentity(workspaceDir).repoKey;
  const lockSpy = vi.spyOn(server.collab.arbiter, 'withRepoPathLock');
  try {
    const response = await fetch(`${url}/v1/runs/stream`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        prompt: 'Update src/shared.ts via termux_exec',
        collabMode: 'scoped_shared',
        writeScope: { allowGlobs: ['src/**'] },
        modelId: 'anthropic/claude-opus-4-6',
        executionPlane: 'phone-direct-api',
        disableApprovals: true,
        tieredTools: false,
      }),
    });
    expect(response.ok).toBe(true);
    await response.text();

    const parsed = JSON.parse(results.get('termux_write') ?? '{}');
    expect(parsed).toMatchObject({ ok: true, engine: 'builtin-shell', exitCode: 0 });
    expect(readFileSync(join(workspaceDir, 'src', 'shared.ts'), 'utf8')).toContain('updated');
    expect(lockSpy).toHaveBeenCalledWith(repoKey, 'src/shared.ts', expect.any(Function), expect.any(String));
    const changes = server.collab.arbiter.listRecentChanges(repoKey, 'src/shared.ts', 5, workspaceDir);
    expect(changes).toHaveLength(1);
    expect(changes[0]).toMatchObject({ relPath: 'src/shared.ts' });
    expect(server.collab.arbiter.listActiveLeases(repoKey)).toEqual([]);
  } finally {
    lockSpy.mockRestore();
    await server.shutdown();
  }
});
