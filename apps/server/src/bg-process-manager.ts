/**
 * Zero-Dependency Background Process Manager (`bg-process-manager.ts`):
 * Lets the desktop Agent start long-running commands (dev servers, watchers, builds),
 * inspect streaming logs, send stdin, and cleanly tree-kill tasks without native `node-pty`.
 * Wired strictly as an isolated `ExtraToolRuntime` (`bg_process`) with zero harness coupling.
 *
 * Author: Tanner
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync, realpathSync } from 'node:fs';
import { isAbsolute, relative, resolve } from 'node:path';
import type { WireToolSchema } from '@osmat/protocol';

const MAX_CONCURRENT_TASKS = 6;
const MAX_RETAINED_TASKS = 24;
const MAX_LOG_BYTES = 256 * 1024;
const FORBIDDEN_CWD_SEGMENTS = new Set(['.git', '.osmat', '.osmat-data', '.ssh']);
const CATASTROPHIC_BG_CMD_RE =
  /(?:\brm\s+-[a-z]*(?:r[a-z]*f|f[a-z]*r)\s+(?:\/|\*|[a-z]:\\?)(?:\s|$)|\b(?:format-volume|format\s+[a-z]:|mkfs(?:\.[a-z0-9]+)?|shutdown\s+(?:\/[sr]|-[hr])|reboot|poweroff|reg\s+delete\s+hklm|diskpart)\b)/i;

export interface BackgroundTaskSnapshot {
  taskId: string;
  label: string;
  command: string;
  cwd: string;
  pid: number | null;
  status: 'running' | 'exited' | 'stopped' | 'error';
  exitCode: number | null;
  startedAt: string;
  endedAt?: string;
  logBytes: number;
}

interface ManagedBackgroundTask {
  taskId: string;
  label: string;
  command: string;
  cwd: string;
  workspaceRoot: string;
  child: ChildProcess;
  status: 'running' | 'exited' | 'stopped' | 'error';
  exitCode: number | null;
  startedAt: string;
  endedAt?: string;
  chunks: Buffer[];
  totalBytes: number;
}

function appendLogChunk(task: ManagedBackgroundTask, chunk: Buffer): void {
  if (chunk.length === 0) return;
  if (chunk.length >= MAX_LOG_BYTES) {
    task.chunks.length = 0;
    task.chunks.push(chunk.subarray(chunk.length - MAX_LOG_BYTES));
    task.totalBytes = MAX_LOG_BYTES;
    return;
  }
  task.chunks.push(chunk);
  task.totalBytes += chunk.length;
  while (task.totalBytes > MAX_LOG_BYTES && task.chunks.length > 1) {
    const dropped = task.chunks.shift()!;
    task.totalBytes -= dropped.length;
  }
}

function readTaskLogTail(task: ManagedBackgroundTask, maxChars: number): string {
  if (task.chunks.length === 0) return '';
  const buf = task.chunks.length === 1 ? task.chunks[0]! : Buffer.concat(task.chunks, task.totalBytes);
  const text = buf.toString('utf8');
  return text.length > maxChars ? text.slice(text.length - maxChars) : text;
}

function normalizeWorkspaceRoot(workspaceRoot: string): string | null {
  const trimmed = workspaceRoot.trim();
  if (!trimmed) return null;
  let canonical: string;
  try {
    canonical = existsSync(trimmed) ? realpathSync(trimmed) : resolve(trimmed);
  } catch {
    canonical = resolve(trimmed);
  }
  return process.platform === 'win32' ? canonical.toLowerCase() : canonical;
}

function resolveConfinedCwd(workspaceRoot: string, requestedCwd?: string): { cwd?: string; error?: string } {
  const realRoot = realpathSync(workspaceRoot);
  if (!requestedCwd || !requestedCwd.trim()) return { cwd: realRoot };
  const candidate = isAbsolute(requestedCwd.trim())
    ? resolve(requestedCwd.trim())
    : resolve(realRoot, requestedCwd.trim());
  if (!existsSync(candidate)) return { error: `Working directory does not exist: ${requestedCwd}` };
  const realCand = realpathSync(candidate);
  const rel = relative(realRoot, realCand);
  if (rel === '..' || rel.startsWith('../') || rel.startsWith('..\\') || isAbsolute(rel)) {
    return { error: `Working directory escapes workspace root: ${requestedCwd}` };
  }
  if (rel) {
    for (const seg of rel.split(/[/\\]+/)) {
      const clean = seg.trim().replace(/[. ]+$/, '').toLowerCase();
      if (FORBIDDEN_CWD_SEGMENTS.has(clean)) return { error: `Protected directory cannot be used as cwd: ${seg}` };
    }
  }
  return { cwd: realCand };
}

async function killProcessTree(pid: number | undefined): Promise<void> {
  if (!pid || pid <= 0) return;
  if (process.platform === 'win32') {
    await new Promise<void>((done) => {
      const killer = spawn('taskkill', ['/pid', String(pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
      const guard = setTimeout(() => {
        try { killer.kill(); } catch { /* ignore */ }
        done();
      }, 3_000);
      guard.unref();
      const finish = () => { clearTimeout(guard); done(); };
      killer.once('close', finish);
      killer.once('error', finish);
    });
    return;
  }
  try { process.kill(-pid, 'SIGKILL'); } catch { /* ignore */ }
  try { process.kill(pid, 'SIGKILL'); } catch { /* ignore */ }
}

function toSnapshot(t: ManagedBackgroundTask): BackgroundTaskSnapshot {
  return {
    taskId: t.taskId,
    label: t.label,
    command: t.command,
    cwd: t.cwd,
    pid: t.child.pid ?? null,
    status: t.status,
    exitCode: t.exitCode,
    startedAt: t.startedAt,
    ...(t.endedAt ? { endedAt: t.endedAt } : {}),
    logBytes: t.totalBytes,
  };
}

export class BackgroundProcessManager {
  private readonly tasks = new Map<string, ManagedBackgroundTask>();
  private seq = 0;

  private pruneHistory(): void {
    if (this.tasks.size <= MAX_RETAINED_TASKS) return;
    for (const [id, t] of this.tasks) {
      if (this.tasks.size <= MAX_RETAINED_TASKS) break;
      if (t.status !== 'running') this.tasks.delete(id);
    }
  }

  startTask(params: {
    workspaceRoot: string;
    command: string;
    cwd?: string;
    label?: string;
  }): { ok: true; task: BackgroundTaskSnapshot } | { ok: false; error: string } {
    const command = params.command.trim();
    if (!command) return { ok: false, error: 'Non-empty command is required.' };
    if (CATASTROPHIC_BG_CMD_RE.test(command)) {
      return { ok: false, error: 'Refused catastrophic command in background task runner.' };
    }
    const activeCount = Array.from(this.tasks.values()).filter((t) => t.status === 'running').length;
    if (activeCount >= MAX_CONCURRENT_TASKS) {
      return { ok: false, error: `Maximum ${MAX_CONCURRENT_TASKS} concurrent background processes reached. Stop an existing task first.` };
    }
    const cwdCheck = resolveConfinedCwd(params.workspaceRoot, params.cwd);
    if (!cwdCheck.cwd) return { ok: false, error: cwdCheck.error ?? 'Invalid working directory.' };

    const isWin = process.platform === 'win32';
    const shellBin = isWin ? 'powershell.exe' : '/bin/sh';
    const shellArgs = isWin
      ? ['-NoProfile', '-NonInteractive', '-Command', `[Console]::OutputEncoding = [System.Text.Encoding]::UTF8; ${command}`]
      : ['-c', command];
    const child = spawn(shellBin, shellArgs, {
      cwd: cwdCheck.cwd,
      windowsHide: true,
      detached: !isWin,
      stdio: ['pipe', 'pipe', 'pipe'],
      env: { ...process.env, OSMAT_BG_TASK: '1' },
    });

    this.seq += 1;
    const taskId = `bg_${Date.now().toString(36)}_${this.seq}`;
    const managed: ManagedBackgroundTask = {
      taskId,
      label: (params.label?.trim() || command).slice(0, 80),
      command,
      cwd: cwdCheck.cwd,
      workspaceRoot: normalizeWorkspaceRoot(params.workspaceRoot) ?? realpathSync(params.workspaceRoot),
      child,
      status: 'running',
      exitCode: null,
      startedAt: new Date().toISOString(),
      chunks: [],
      totalBytes: 0,
    };

    child.stdout?.on('data', (chunk: Buffer) => appendLogChunk(managed, chunk));
    child.stderr?.on('data', (chunk: Buffer) => appendLogChunk(managed, chunk));
    child.once('error', (err) => {
      appendLogChunk(managed, Buffer.from(`\n[spawn error] ${err.message}\n`, 'utf8'));
      if (managed.status === 'running') {
        managed.status = 'error';
        managed.endedAt = new Date().toISOString();
      }
    });
    child.once('close', (code) => {
      managed.exitCode = typeof code === 'number' ? code : -1;
      if (managed.status === 'running') managed.status = 'exited';
      managed.endedAt = managed.endedAt ?? new Date().toISOString();
    });

    this.tasks.set(taskId, managed);
    this.pruneHistory();
    return { ok: true, task: toSnapshot(managed) };
  }

  private getOwnedTask(taskId: string, workspaceRoot?: string): ManagedBackgroundTask | null {
    const task = this.tasks.get(taskId.trim());
    if (!task) return null;
    if (workspaceRoot === undefined) return task;
    const callerRoot = normalizeWorkspaceRoot(workspaceRoot);
    if (!callerRoot || task.workspaceRoot !== callerRoot) return null;
    return task;
  }

  listTasks(workspaceRoot?: string): BackgroundTaskSnapshot[] {
    if (workspaceRoot === undefined) {
      return Array.from(this.tasks.values()).map(toSnapshot);
    }
    const filterRoot = normalizeWorkspaceRoot(workspaceRoot);
    if (!filterRoot) return [];
    return Array.from(this.tasks.values())
      .filter((t) => t.workspaceRoot === filterRoot)
      .map(toSnapshot);
  }

  getLogs(
    taskId: string,
    tailChars = 8_000,
    workspaceRoot?: string,
  ): { ok: true; task: BackgroundTaskSnapshot; logs: string } | { ok: false; error: string } {
    const task = this.getOwnedTask(taskId, workspaceRoot);
    if (!task) return { ok: false, error: `Unknown background taskId "${taskId}".` };
    const bounded = Math.max(200, Math.min(32_000, Math.floor(tailChars)));
    return { ok: true, task: toSnapshot(task), logs: readTaskLogTail(task, bounded) };
  }

  writeStdin(taskId: string, text: string, appendNewline = true, workspaceRoot?: string): { ok: boolean; error?: string } {
    const task = this.getOwnedTask(taskId, workspaceRoot);
    if (!task) return { ok: false, error: `Unknown background taskId "${taskId}".` };
    if (task.status !== 'running' || !task.child.stdin || task.child.stdin.destroyed) {
      return { ok: false, error: `Task "${taskId}" is not running or stdin is closed.` };
    }
    task.child.stdin.write(appendNewline ? `${text}\n` : text, 'utf8');
    return { ok: true };
  }

  async stopTask(
    taskId: string,
    workspaceRoot?: string,
  ): Promise<{ ok: true; task: BackgroundTaskSnapshot } | { ok: false; error: string }> {
    const task = this.getOwnedTask(taskId, workspaceRoot);
    if (!task) return { ok: false, error: `Unknown background taskId "${taskId}".` };
    if (task.status === 'running') {
      task.status = 'stopped';
      task.endedAt = new Date().toISOString();
      try { task.child.stdin?.end(); } catch { /* ignore */ }
      await killProcessTree(task.child.pid);
    }
    return { ok: true, task: toSnapshot(task) };
  }

  async stopTasksForWorkspace(workspaceRoot: string): Promise<void> {
    const normTarget = normalizeWorkspaceRoot(workspaceRoot);
    if (!normTarget) return;
    const matching = Array.from(this.tasks.values()).filter(
      (t) => t.status === 'running' && t.workspaceRoot === normTarget,
    );
    await Promise.all(matching.map((t) => this.stopTask(t.taskId, workspaceRoot)));
  }

  async stopAll(): Promise<void> {
    const running = Array.from(this.tasks.values()).filter((t) => t.status === 'running');
    await Promise.all(running.map((t) => this.stopTask(t.taskId)));
  }
}

export const sharedBgProcessManager = new BackgroundProcessManager();

export async function stopBackgroundProcessesForWorkspace(workspaceRoot: string): Promise<void> {
  await sharedBgProcessManager.stopTasksForWorkspace(workspaceRoot);
}

export async function stopAllBackgroundProcesses(): Promise<void> {
  await sharedBgProcessManager.stopAll();
}

export function buildBgProcessToolsRuntime(options: {
  workspaceRoot: string;
  manager?: BackgroundProcessManager;
}): {
  tools: WireToolSchema[];
  execute: (call: { name: string; input: Record<string, unknown> }) => Promise<{ ok: boolean; content: string; isError?: boolean } | null>;
} {
  const manager = options.manager ?? sharedBgProcessManager;
  const tools: WireToolSchema[] = [
    {
      name: 'bg_process',
      description: 'Manage long-running background shell tasks (dev servers, watchers, long builds) inside the workspace: start, list, logs, write_stdin, or stop (tree-kill).',
      inputSchema: {
        type: 'object',
        properties: {
          action: { type: 'string', enum: ['start', 'list', 'logs', 'write_stdin', 'stop'], description: 'Operation to perform.' },
          command: { type: 'string', description: 'Shell command when action=start.' },
          cwd: { type: 'string', description: 'Optional relative working directory inside workspace for action=start.' },
          label: { type: 'string', description: 'Optional short human-readable label for action=start.' },
          taskId: { type: 'string', description: 'Task ID for logs, write_stdin, or stop.' },
          tailChars: { type: 'integer', description: 'Max trailing log characters for action=logs (default 8000, max 32000).' },
          input: { type: 'string', description: 'Text to write to stdin when action=write_stdin.' },
          newline: { type: 'boolean', description: 'Append newline to stdin input (default true).' },
        },
        required: ['action'],
      },
    },
  ];

  const execute = async (call: { name: string; input: Record<string, unknown> }) => {
    if (call.name !== 'bg_process') return null;
    const action = typeof call.input.action === 'string' ? call.input.action.trim() : '';
    if (action === 'start') {
      const res = manager.startTask({
        workspaceRoot: options.workspaceRoot,
        command: String(call.input.command ?? ''),
        cwd: typeof call.input.cwd === 'string' ? call.input.cwd : undefined,
        label: typeof call.input.label === 'string' ? call.input.label : undefined,
      });
      return { ok: res.ok, isError: !res.ok, content: JSON.stringify(res) };
    }
    if (action === 'list') {
      const tasks = manager.listTasks(options.workspaceRoot);
      return { ok: true, isError: false, content: JSON.stringify({ ok: true, count: tasks.length, tasks }) };
    }
    if (action === 'logs') {
      const tailChars = typeof call.input.tailChars === 'number' ? call.input.tailChars : 8_000;
      const res = manager.getLogs(String(call.input.taskId ?? ''), tailChars, options.workspaceRoot);
      return { ok: res.ok, isError: !res.ok, content: JSON.stringify(res) };
    }
    if (action === 'write_stdin') {
      const res = manager.writeStdin(
        String(call.input.taskId ?? ''),
        String(call.input.input ?? ''),
        call.input.newline !== false,
        options.workspaceRoot,
      );
      return { ok: res.ok, isError: !res.ok, content: JSON.stringify(res) };
    }
    if (action === 'stop') {
      const res = await manager.stopTask(String(call.input.taskId ?? ''), options.workspaceRoot);
      return { ok: res.ok, isError: !res.ok, content: JSON.stringify(res) };
    }
    return { ok: false, isError: true, content: JSON.stringify({ ok: false, error: `Unsupported bg_process action "${action}".` }) };
  };

  return { tools, execute };
}
