/**
 * Regression tests for background process session ownership, lease guards (`shellError`
 * on `write_stdin`/`stop`), and session-scoped `@terminal:` prompt mention resolution
 * across both HTTP and ACP runtimes.
 *
 * Author: Tanner
 */
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { WireStreamFn } from '@osmat/protocol';
import { DEFAULT_DIY_PROFILE } from '@osmat/plugins';
import { OsmatAcpServer } from '../src/acp-server.js';
import {
  BackgroundProcessManager,
  buildBgProcessToolsRuntime,
  sharedBgProcessManager,
  stopAllBackgroundProcesses,
} from '../src/bg-process-manager.js';
import { createOsmatServer } from '../src/index.js';
import { resolvePromptMentions } from '../src/prompt-mention-resolver.js';

const tempDirs: string[] = [];
const acpServers: OsmatAcpServer[] = [];

function makeTempDir(prefix = 'osmat-bg-iso-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function echoStdinCommand(readyToken: string): string {
  const script = `console.log(process.argv[1]); process.stdin.on('data', d => console.log('stdin:' + d.toString().trim())); setTimeout(() => process.exit(), 30000)`;
  return process.platform === 'win32'
    ? `& '${process.execPath.replaceAll("'", "''")}' -e '${script.replaceAll("'", "''")}' '${readyToken.replaceAll("'", "''")}'`
    : `${JSON.stringify(process.execPath)} -e ${JSON.stringify(script)} ${JSON.stringify(readyToken)}`;
}

afterEach(async () => {
  for (const acp of acpServers.splice(0)) await acp.dispose();
  await stopAllBackgroundProcesses();
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('Background process session ownership and lease guards', () => {
  it('enforces shellError on write_stdin (command, cwd, and stdin payload) and stop (command and cwd)', async () => {
    const ws = makeTempDir();
    const srcDir = join(ws, 'src');
    const docsDir = join(ws, 'docs');
    mkdirSync(srcDir, { recursive: true });
    mkdirSync(docsDir, { recursive: true });

    const mgr = new BackgroundProcessManager();
    let allowDocs = true;
    let blockCommandToken: string | null = null;
    const rt = buildBgProcessToolsRuntime({
      workspaceRoot: ws,
      manager: mgr,
      sessionId: 'sess-owner',
      scopeKey: 'scoped_shared',
      shellError: (command, cwd) => {
        if (blockCommandToken && command.includes(blockCommandToken)) return 'BLOCKED (POLICY_CMD): command rejected';
        if (!allowDocs && cwd && cwd.toLowerCase().endsWith('docs')) return 'BLOCKED (OUT_OF_SCOPE): cwd outside lease';
        if (command.includes('rm -rf') || command.includes('> docs/out.txt')) return 'BLOCKED (OUT_OF_SCOPE): stdin rejected';
        return undefined;
      },
    });

    const exec = async (input: Record<string, unknown>) =>
      JSON.parse((await rt.execute({ name: 'bg_process', input }))!.content) as Record<string, unknown>;

    try {
      const started = await exec({
        action: 'start',
        command: echoStdinCommand('READY_DOCS'),
        cwd: 'docs',
        label: 'docs-task',
      });
      expect(started.ok).toBe(true);
      const taskId = (started.task as { taskId: string }).taskId;
      await expect.poll(() => mgr.getLogs(taskId), { timeout: 8000 })
        .toMatchObject({ ok: true, logs: expect.stringContaining('READY_DOCS') });

      // 1. Stdin payload violating shellError is blocked
      const badStdin = await exec({ action: 'write_stdin', taskId, input: 'echo leak > docs/out.txt' });
      expect(badStdin.ok).toBe(false);
      expect(String(badStdin.error)).toContain('BLOCKED (OUT_OF_SCOPE)');

      // 2. Safe stdin payload succeeds
      const okStdin = await exec({ action: 'write_stdin', taskId, input: 'hello-safe' });
      expect(okStdin.ok).toBe(true);

      // 3. Narrowing lease cwd blocks both write_stdin and stop
      allowDocs = false;
      const narrowedStdin = await exec({ action: 'write_stdin', taskId, input: 'hello-again' });
      expect(narrowedStdin.ok).toBe(false);
      expect(String(narrowedStdin.error)).toContain('BLOCKED (OUT_OF_SCOPE)');

      const narrowedStop = await exec({ action: 'stop', taskId });
      expect(narrowedStop.ok).toBe(false);
      expect(String(narrowedStop.error)).toContain('BLOCKED (OUT_OF_SCOPE)');

      // 4. Policy rejecting task command blocks both write_stdin and stop
      allowDocs = true;
      blockCommandToken = 'READY_DOCS';
      const cmdBlockedStdin = await exec({ action: 'write_stdin', taskId, input: 'ping' });
      expect(cmdBlockedStdin.ok).toBe(false);
      expect(String(cmdBlockedStdin.error)).toContain('BLOCKED (POLICY_CMD)');

      const cmdBlockedStop = await exec({ action: 'stop', taskId });
      expect(cmdBlockedStop.ok).toBe(false);
      expect(String(cmdBlockedStop.error)).toContain('BLOCKED (POLICY_CMD)');

      // 5. Restoring policy lets owner stop cleanly
      blockCommandToken = null;
      const stopped = await exec({ action: 'stop', taskId });
      expect(stopped.ok).toBe(true);
    } finally {
      await mgr.stopAll();
    }
  });

  it('isolates concurrent scoped_shared and readonly sessions over HTTP and preserves workspace teardown', async () => {
    const workspaceDir = makeTempDir();
    const dataDir = makeTempDir();
    mkdirSync(join(workspaceDir, 'src'), { recursive: true });
    mkdirSync(join(workspaceDir, 'docs'), { recursive: true });

    let nextToolCalls: Array<{ id: string; name: string; input: Record<string, unknown> }> = [];
    const results = new Map<string, Record<string, unknown>>();
    const streamTurn: WireStreamFn = async (req) => {
      for (const msg of req.messages) {
        if (msg.role === 'tool_result') {
          results.set(msg.toolCallId, JSON.parse(msg.content) as Record<string, unknown>);
        }
      }
      const done = nextToolCalls.every((c) => results.has(c.id));
      const calls = done ? [] : nextToolCalls.map((c) => ({ ...c, inputJson: JSON.stringify(c.input) }));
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
        toolCalls: calls,
      };
    };

    const server = createOsmatServer({
      port: 0,
      workspaceDir,
      dataDir,
      autoStartRunner: false,
      skipAdbProbe: true,
      streamTurnOverride: streamTurn,
    });
    const { url } = await server.start(0, '127.0.0.1');

    const runHttp = async (
      body: Record<string, unknown>,
      toolCalls: Array<{ id: string; name: string; input: Record<string, unknown> }>,
    ) => {
      results.clear();
      nextToolCalls = toolCalls;
      const res = await fetch(`${url}/v1/runs/stream`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          prompt: 'Run bg_process checks',
          modelId: 'anthropic/claude-opus-4-6',
          executionPlane: 'phone-direct-api',
          disableApprovals: true,
          tieredTools: false,
          ...body,
        }),
      });
      await res.text();
      return new Map(results);
    };

    try {
      // Session A (scoped_shared on src/**) starts a background task
      const resA = await runHttp(
        { sessionId: 'sess-http-a', collabMode: 'scoped_shared', writeScope: { allowGlobs: ['src/**'] } },
        [{ id: 'start_a', name: 'bg_process', input: { action: 'start', command: echoStdinCommand('SECRET_A') } }],
      );
      const taskAId = (resA.get('start_a')?.task as { taskId: string }).taskId;
      expect(taskAId).toBeTruthy();

      await expect
        .poll(() => {
          const logs = sharedBgProcessManager.getLogs(taskAId, 2000, workspaceDir, 'sess-http-a', 'scoped_shared');
          return logs.ok ? logs.logs : '';
        }, { timeout: 8000 })
        .toContain('SECRET_A');

      // Session B (scoped_shared on docs/**) cannot list, read logs, write stdin, or stop Session A's task
      const resB = await runHttp(
        { sessionId: 'sess-http-b', collabMode: 'scoped_shared', writeScope: { allowGlobs: ['docs/**'] } },
        [
          { id: 'list_b', name: 'bg_process', input: { action: 'list' } },
          { id: 'logs_b', name: 'bg_process', input: { action: 'logs', taskId: taskAId } },
          { id: 'stdin_b', name: 'bg_process', input: { action: 'write_stdin', taskId: taskAId, input: 'hijack' } },
          { id: 'stop_b', name: 'bg_process', input: { action: 'stop', taskId: taskAId } },
        ],
      );
      expect(resB.get('list_b')).toMatchObject({ ok: true, count: 0, tasks: [] });
      for (const key of ['logs_b', 'stdin_b', 'stop_b']) {
        expect(resB.get(key)?.ok).toBe(false);
        expect(String(resB.get(key)?.error)).toContain(`Unknown background taskId "${taskAId}"`);
      }

      // Session C (readonly) gets READONLY_MODE on start/write_stdin/stop, empty list, and unknown-task on logs
      const resRO = await runHttp(
        { sessionId: 'sess-http-ro', collabMode: 'readonly' },
        [
          { id: 'start_ro', name: 'bg_process', input: { action: 'start', command: echoStdinCommand('NOPE') } },
          { id: 'list_ro', name: 'bg_process', input: { action: 'list' } },
          { id: 'logs_ro', name: 'bg_process', input: { action: 'logs', taskId: taskAId } },
          { id: 'stdin_ro', name: 'bg_process', input: { action: 'write_stdin', taskId: taskAId, input: 'hi' } },
          { id: 'stop_ro', name: 'bg_process', input: { action: 'stop', taskId: taskAId } },
        ],
      );
      expect(resRO.get('list_ro')).toMatchObject({ ok: true, count: 0, tasks: [] });
      expect(String(resRO.get('logs_ro')?.error)).toContain(`Unknown background taskId "${taskAId}"`);
      for (const key of ['start_ro', 'stdin_ro', 'stop_ro']) {
        expect(String(resRO.get(key)?.error)).toContain('READONLY_MODE');
      }

      // Same session A switching to a different lease (readonly or unrestricted) cannot see scoped_shared task
      const resASwitched = await runHttp(
        { sessionId: 'sess-http-a', collabMode: 'readonly' },
        [
          { id: 'list_a_ro', name: 'bg_process', input: { action: 'list' } },
          { id: 'logs_a_ro', name: 'bg_process', input: { action: 'logs', taskId: taskAId } },
        ],
      );
      expect(resASwitched.get('list_a_ro')).toMatchObject({ ok: true, count: 0, tasks: [] });
      expect(String(resASwitched.get('logs_a_ro')?.error)).toContain(`Unknown background taskId "${taskAId}"`);

      // Session A's task is still running and untouched
      const logsA = sharedBgProcessManager.getLogs(taskAId, 2000, workspaceDir, 'sess-http-a', 'scoped_shared');
      expect(logsA.ok).toBe(true);
      if (logsA.ok) {
        expect(logsA.task.status).toBe('running');
        expect(logsA.logs).not.toContain('hijack');
      }

      // Workspace-level teardown stops tasks across all sessions regardless of ownerId/scopeKey
      await sharedBgProcessManager.stopTasksForWorkspace(workspaceDir);
      const afterStop = sharedBgProcessManager.getLogs(taskAId, 2000, workspaceDir, 'sess-http-a', 'scoped_shared');
      expect(afterStop).toMatchObject({ ok: true, task: { status: 'stopped' } });
    } finally {
      await server.shutdown();
    }
  });

  it('isolates concurrent scoped_shared and readonly sessions over ACP', async () => {
    const workspaceDir = makeTempDir();
    const dataDir = makeTempDir();

    let nextToolCalls: Array<{ id: string; name: string; input: Record<string, unknown> }> = [];
    const results = new Map<string, Record<string, unknown>>();
    const streamTurn: WireStreamFn = async (req) => {
      for (const msg of req.messages) {
        if (msg.role === 'tool_result') {
          results.set(msg.toolCallId, JSON.parse(msg.content) as Record<string, unknown>);
        }
      }
      const done = nextToolCalls.every((c) => results.has(c.id));
      const calls = done ? [] : nextToolCalls.map((c) => ({ ...c, inputJson: JSON.stringify(c.input) }));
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
        toolCalls: calls,
      };
    };

    const acp = new OsmatAcpServer(
      { ...DEFAULT_DIY_PROFILE, defaultExecutionPlane: 'phone-direct-api' },
      { dataDir, streamTurn },
    );
    acpServers.push(acp);

    const newSession = async (id: number) => {
      const res = await acp.handleRpcLine(
        JSON.stringify({ id, method: 'session/new', params: { cwd: workspaceDir, harnessMode: 'pi-sovereign' } }),
      );
      return (JSON.parse(res[0]!) as { result: { sessionId: string } }).result.sessionId;
    };

    const runPrompt = async (
      id: number,
      params: Record<string, unknown>,
      toolCalls: Array<{ id: string; name: string; input: Record<string, unknown> }>,
    ) => {
      results.clear();
      nextToolCalls = toolCalls;
      await acp.handleRpcLine(JSON.stringify({ id, method: 'session/prompt', params }));
      return new Map(results);
    };

    const sessA = await newSession(1);
    const sessB = await newSession(2);
    const sessRO = await newSession(3);

    const startRes = await runPrompt(
      4,
      { sessionId: sessA, prompt: 'start', collabMode: 'scoped_shared', writeScope: { allowGlobs: ['src/**'] } },
      [{ id: 'start_a', name: 'bg_process', input: { action: 'start', command: echoStdinCommand('ACP_SECRET_A') } }],
    );
    const taskAId = (startRes.get('start_a')?.task as { taskId: string }).taskId;
    expect(taskAId).toBeTruthy();
    let probeId = 8;
    await expect.poll(async () => {
      const id = probeId++;
      const callId = `logs_a_${id}`;
      const reply = await runPrompt(
        id,
        { sessionId: sessA, prompt: 'check logs', collabMode: 'scoped_shared', writeScope: { allowGlobs: ['src/**'] } },
        [{ id: callId, name: 'bg_process', input: { action: 'logs', taskId: taskAId } }],
      );
      return reply.get(callId)?.logs;
    }, { timeout: 8000 }).toContain('ACP_SECRET_A');

    const resB = await runPrompt(
      5,
      { sessionId: sessB, prompt: 'inspect', collabMode: 'scoped_shared', writeScope: { allowGlobs: ['docs/**'] } },
      [
        { id: 'list_b', name: 'bg_process', input: { action: 'list' } },
        { id: 'logs_b', name: 'bg_process', input: { action: 'logs', taskId: taskAId } },
        { id: 'stdin_b', name: 'bg_process', input: { action: 'write_stdin', taskId: taskAId, input: 'hijack' } },
        { id: 'stop_b', name: 'bg_process', input: { action: 'stop', taskId: taskAId } },
      ],
    );
    expect(resB.get('list_b')).toMatchObject({ ok: true, count: 0, tasks: [] });
    for (const key of ['logs_b', 'stdin_b', 'stop_b']) {
      expect(resB.get(key)?.ok).toBe(false);
      expect(String(resB.get(key)?.error)).toContain(`Unknown background taskId "${taskAId}"`);
    }

    const resRO = await runPrompt(
      6,
      { sessionId: sessRO, prompt: 'readonly', collabMode: 'readonly' },
      [
        { id: 'start_ro', name: 'bg_process', input: { action: 'start', command: echoStdinCommand('NOPE') } },
        { id: 'list_ro', name: 'bg_process', input: { action: 'list' } },
        { id: 'logs_ro', name: 'bg_process', input: { action: 'logs', taskId: taskAId } },
        { id: 'stdin_ro', name: 'bg_process', input: { action: 'write_stdin', taskId: taskAId, input: 'hi' } },
        { id: 'stop_ro', name: 'bg_process', input: { action: 'stop', taskId: taskAId } },
      ],
    );
    expect(resRO.get('list_ro')).toMatchObject({ ok: true, count: 0, tasks: [] });
    expect(String(resRO.get('logs_ro')?.error)).toContain(`Unknown background taskId "${taskAId}"`);
    for (const key of ['start_ro', 'stdin_ro', 'stop_ro']) {
      expect(String(resRO.get(key)?.error)).toContain('READONLY_MODE');
    }

    // Owner session A can still read logs and stop its own task
    const resAOwner = await runPrompt(
      7,
      { sessionId: sessA, prompt: 'finish', collabMode: 'scoped_shared', writeScope: { allowGlobs: ['src/**'] } },
      [
        { id: 'list_a', name: 'bg_process', input: { action: 'list' } },
        { id: 'stop_a', name: 'bg_process', input: { action: 'stop', taskId: taskAId } },
      ],
    );
    expect(resAOwner.get('list_a')).toMatchObject({ ok: true, count: 1 });
    expect(resAOwner.get('stop_a')).toMatchObject({ ok: true, task: { taskId: taskAId, status: 'stopped' } });
  });

  it('scopes @terminal:latest and @terminal:<taskId> prompt mentions to the requesting session', async () => {
    const ws = makeTempDir();
    const mgr = new BackgroundProcessManager();
    try {
      const taskA = mgr.startTask({
        workspaceRoot: ws,
        command: echoStdinCommand('MENTION_TOKEN_A'),
        ownerId: 'sess-mention-a',
      });
      const taskB = mgr.startTask({
        workspaceRoot: ws,
        command: echoStdinCommand('MENTION_TOKEN_B'),
        ownerId: 'sess-mention-b',
      });
      expect(taskA.ok).toBe(true);
      expect(taskB.ok).toBe(true);
      if (!taskA.ok || !taskB.ok) return;

      await expect
        .poll(() => {
          const logsA = mgr.getLogs(taskA.task.taskId, 2000, ws, 'sess-mention-a');
          const logsB = mgr.getLogs(taskB.task.taskId, 2000, ws, 'sess-mention-b');
          return logsA.ok && logsB.ok && logsA.logs.includes('MENTION_TOKEN_A') && logsB.logs.includes('MENTION_TOKEN_B');
        }, { timeout: 8000 })
        .toBe(true);

      // Session A gets only its own task for @terminal:latest and cannot access Session B's taskId
      const resA = await resolvePromptMentions({
        prompt: `Check @terminal and @terminal:${taskB.task.taskId}`,
        workspaceRoot: ws,
        hasWorkspace: true,
        sessionId: 'sess-mention-a',
        bgProcessManager: mgr,
      });
      expect(resA.mentions[0]?.ok).toBe(true);
      expect(resA.mentions[0]?.target).toBe(taskA.task.taskId);
      expect(resA.contextBlock).toContain('MENTION_TOKEN_A');
      expect(resA.contextBlock).not.toContain('MENTION_TOKEN_B');
      expect(resA.mentions[1]?.ok).toBe(false);
      expect(resA.mentions[1]?.error).toContain(`Unknown background taskId "${taskB.task.taskId}"`);

      // Session C with no tasks sees no tasks for @terminal:latest and cannot read Session A's taskId
      const resC = await resolvePromptMentions({
        prompt: `Check @terminal and @terminal:${taskA.task.taskId}`,
        workspaceRoot: ws,
        hasWorkspace: true,
        sessionId: 'sess-mention-c',
        bgProcessManager: mgr,
      });
      expect(resC.mentions[0]?.ok).toBe(false);
      expect(resC.mentions[0]?.error).toContain('No background terminal tasks');
      expect(resC.mentions[1]?.ok).toBe(false);
      expect(resC.mentions[1]?.error).toContain(`Unknown background taskId "${taskA.task.taskId}"`);
    } finally {
      await mgr.stopAll();
    }
  });

  it('isolates same sessionId across scopeKey lease switches for list, logs, write_stdin, stop, and @terminal mentions', async () => {
    const ws = makeTempDir();
    const mgr = new BackgroundProcessManager();
    const rtLeaseA = buildBgProcessToolsRuntime({
      workspaceRoot: ws,
      manager: mgr,
      sessionId: 'sess-lease',
      scopeKey: 'scoped_shared:slot-a',
    });
    const rtLeaseATrimmed = buildBgProcessToolsRuntime({
      workspaceRoot: ws,
      manager: mgr,
      sessionId: '  sess-lease  ',
      scopeKey: '  scoped_shared:slot-a  ',
    });
    const rtLeaseB = buildBgProcessToolsRuntime({
      workspaceRoot: ws,
      manager: mgr,
      sessionId: 'sess-lease',
      scopeKey: 'scoped_shared:slot-b',
    });
    const rtUnrestricted = buildBgProcessToolsRuntime({
      workspaceRoot: ws,
      manager: mgr,
      sessionId: 'sess-lease',
    });
    const rtBlankScope = buildBgProcessToolsRuntime({
      workspaceRoot: ws,
      manager: mgr,
      sessionId: 'sess-lease',
      scopeKey: '   ',
    });

    const exec = async (rt: typeof rtLeaseA, input: Record<string, unknown>) =>
      JSON.parse((await rt.execute({ name: 'bg_process', input }))!.content) as Record<string, unknown>;

    try {
      const started = await exec(rtLeaseA, {
        action: 'start',
        command: echoStdinCommand('LEASE_A_TOKEN'),
        label: 'lease-a-task',
      });
      expect(started.ok).toBe(true);
      const taskId = (started.task as { taskId: string }).taskId;

      await expect
        .poll(async () => {
          const logs = await exec(rtLeaseATrimmed, { action: 'logs', taskId });
          return logs.ok ? String(logs.logs ?? '') : '';
        }, { timeout: 8000 })
        .toContain('LEASE_A_TOKEN');

      // Matching normalized (sessionId, scopeKey) can list and write stdin
      expect(await exec(rtLeaseATrimmed, { action: 'list' })).toMatchObject({ ok: true, count: 1 });
      expect(await exec(rtLeaseATrimmed, { action: 'write_stdin', taskId, input: 'ok-from-a' })).toMatchObject({ ok: true });

      // Same sessionId with a different scopeKey, unrestricted scope, or blank scope is isolated on all operations
      for (const otherRt of [rtLeaseB, rtUnrestricted, rtBlankScope]) {
        expect(await exec(otherRt, { action: 'list' })).toMatchObject({ ok: true, count: 0, tasks: [] });
        for (const req of [
          { action: 'logs', taskId },
          { action: 'write_stdin', taskId, input: 'hijack' },
          { action: 'stop', taskId },
        ]) {
          const res = await exec(otherRt, req);
          expect(res.ok).toBe(false);
          expect(String(res.error)).toContain(`Unknown background taskId "${taskId}"`);
        }
      }

      // @terminal:latest and @terminal:<taskId> enforce normalized (sessionId, scopeKey)
      const sameLeaseMention = await resolvePromptMentions({
        prompt: `Check @terminal and @terminal:${taskId}`,
        workspaceRoot: ws,
        hasWorkspace: true,
        sessionId: '  sess-lease  ',
        scopeKey: '  scoped_shared:slot-a  ',
        bgProcessManager: mgr,
      });
      expect(sameLeaseMention.mentions[0]?.ok).toBe(true);
      expect(sameLeaseMention.mentions[0]?.target).toBe(taskId);
      expect(sameLeaseMention.mentions[1]?.ok).toBe(true);
      expect(sameLeaseMention.contextBlock).toContain('LEASE_A_TOKEN');

      for (const otherScope of ['scoped_shared:slot-b', undefined, '   ']) {
        const switchedMention = await resolvePromptMentions({
          prompt: `Check @terminal and @terminal:${taskId}`,
          workspaceRoot: ws,
          hasWorkspace: true,
          sessionId: 'sess-lease',
          scopeKey: otherScope,
          bgProcessManager: mgr,
        });
        expect(switchedMention.mentions[0]?.ok).toBe(false);
        expect(switchedMention.mentions[0]?.error).toContain('No background terminal tasks');
        expect(switchedMention.mentions[1]?.ok).toBe(false);
        expect(switchedMention.mentions[1]?.error).toContain(`Unknown background taskId "${taskId}"`);
      }

      // Sessionless management inspection and workspace/global teardown remain unaffected
      expect(mgr.listTasks(ws)).toHaveLength(1);
      await mgr.stopTasksForWorkspace(ws);
      expect(mgr.getLogs(taskId, 2000, ws, 'sess-lease', 'scoped_shared:slot-a')).toMatchObject({
        ok: true,
        task: { status: 'stopped' },
      });
    } finally {
      await mgr.stopAll();
    }
  });
});
