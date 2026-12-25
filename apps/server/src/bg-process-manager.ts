/**
 * Zero-Dependency Background Process Manager (`bg-process-manager.ts`):
 * Lets the desktop Agent start long-running commands (dev servers, watchers, builds),
 * inspect streaming logs, send stdin, and cleanly tree-kill tasks without native `node-pty`.
 * Wired strictly as an isolated `ExtraToolRuntime` (`bg_process`) with zero harness coupling.
 *
 * Author: Tanner
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { realpathSync, statSync } from 'node:fs';
import { isAbsolute, relative, resolve } from 'node:path';
import type { WireToolSchema } from '@osmat/protocol';
import { CATASTROPHIC_SHELL_RE } from '@osmat/harness';
import { killProcessTreeSafe } from './process-tree.js';
import { decodeUtf8Tail } from './utf8-output.js';

const MAX_CONCURRENT_TASKS = 6;
const MAX_RETAINED_TASKS = 24;
const MAX_LOG_BYTES = 256 * 1024;
const FORBIDDEN_CWD_SEGMENTS = new Set(['.git', '.osmat', '.osmat-data', '.ssh']);
// Lightweight POSIX group guardian: owns the detached PGID until the inner shell and all
// descendants holding the inherited sentinel pipe (fd 5) exit, while reporting the inner
// shell's exit code immediately over fd 3.
const POSIX_GROUP_GUARDIAN_SCRIPT = [
  'exec 4>&1',
  '{ exec 5>&1; /bin/sh -c "$1" 1>&4 3>&- 4>&-; printf \'%d\\n\' "$?" >&3; exec 3>&- 4>&- 5>&- 1>&-; } | { exec 3>&- 4>&-; while IFS= read -r _; do :; done; }',
].join('\n');

export interface BackgroundProcessManagerOptions {
  spawnProcess?: typeof spawn;
}

interface PosixProcessGroupHandle {
  readonly pgid: number;
  isActive(): boolean;
  release(): void;
}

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
  groupHandle: PosixProcessGroupHandle | null;
  shellExited: boolean;
  status: 'running' | 'exited' | 'stopped' | 'error';
  exitCode: number | null;
  startedAt: string;
  endedAt?: string;
  chunks: Buffer[];
  totalBytes: number;
  overflow: boolean;
}

function appendLogChunk(task: ManagedBackgroundTask, chunk: Buffer): void {
  if (chunk.length === 0) return;
  if (chunk.length >= MAX_LOG_BYTES) {
    const droppedBytes = task.totalBytes > 0 || chunk.length > MAX_LOG_BYTES;
    task.chunks.length = 0;
    task.chunks.push(chunk.length > MAX_LOG_BYTES ? chunk.subarray(chunk.length - MAX_LOG_BYTES) : chunk);
    task.totalBytes = MAX_LOG_BYTES;
    if (droppedBytes) task.overflow = true;
    return;
  }
  task.chunks.push(chunk);
  task.totalBytes += chunk.length;
  while (task.totalBytes > MAX_LOG_BYTES && task.chunks.length > 1) {
    const dropped = task.chunks.shift()!;
    task.totalBytes -= dropped.length;
    task.overflow = true;
  }
}

function readTaskLogTail(task: ManagedBackgroundTask, maxChars: number): string {
  if (task.chunks.length === 0) return '';
  const buf = task.chunks.length === 1 ? task.chunks[0]! : Buffer.concat(task.chunks, task.totalBytes);
  const text = decodeUtf8Tail(buf, task.overflow);
  if (text.length <= maxChars) return text;
  let start = text.length - maxChars;
  const code = text.charCodeAt(start);
  if (code >= 0xdc00 && code <= 0xdfff) start += 1;
  return text.slice(start);
}

function normalizeWorkspaceRoot(workspaceRoot: string): string | null {
  const trimmed = workspaceRoot.trim();
  if (!trimmed) return null;
  try {
    const canonical = realpathSync.native(trimmed);
    if (!statSync(canonical).isDirectory()) return null;
    return process.platform === 'win32' ? canonical.toLowerCase() : canonical;
  } catch {
    return null;
  }
}

function createPosixProcessGroupHandle(child: ChildProcess, isWin: boolean): PosixProcessGroupHandle | null {
  if (isWin || typeof child.pid !== 'number' || child.pid <= 0) return null;
  let active = true;
  const release = () => {
    active = false;
  };
  child.once('exit', release);
  child.once('close', release);
  child.once('error', release);
  return {
    pgid: child.pid,
    isActive: () => active,
    release,
  };
}

function resolveConfinedCwd(realRoot: string, requestedCwd?: string): { cwd?: string; error?: string } {
  if (!requestedCwd || !requestedCwd.trim()) return { cwd: realRoot };
  const trimmed = requestedCwd.trim();
  const candidate = isAbsolute(trimmed) ? resolve(trimmed) : resolve(realRoot, trimmed);
  let realCand: string;
  try {
    realCand = realpathSync.native(candidate);
    if (!statSync(realCand).isDirectory()) {
      return { error: `Working directory is not a directory: ${requestedCwd}` };
    }
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === 'ENOENT') return { error: `Working directory does not exist: ${requestedCwd}` };
    if (code === 'ENOTDIR') return { error: `Working directory is not a directory: ${requestedCwd}` };
    return {
      error: `Working directory is not accessible: ${requestedCwd} (${err instanceof Error ? err.message : String(err)})`,
    };
  }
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
  private readonly spawnProcess: typeof spawn;
  private seq = 0;

  constructor(options?: BackgroundProcessManagerOptions) {
    this.spawnProcess = options?.spawnProcess ?? spawn;
  }

  private pruneHistory(): void {
    if (this.tasks.size <= MAX_RETAINED_TASKS) return;
    for (const [id, t] of this.tasks) {
      if (this.tasks.size <= MAX_RETAINED_TASKS) break;
      if (t.status === 'running' || t.groupHandle?.isActive()) continue;
      this.tasks.delete(id);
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
    if (CATASTROPHIC_SHELL_RE.test(command)) {
      return { ok: false, error: 'Refused catastrophic command in background task runner.' };
    }
    const activeCount = Array.from(this.tasks.values()).filter((t) => t.status === 'running').length;
    if (activeCount >= MAX_CONCURRENT_TASKS) {
      return { ok: false, error: `Maximum ${MAX_CONCURRENT_TASKS} concurrent background processes reached. Stop an existing task first.` };
    }
    const workspaceRoot = normalizeWorkspaceRoot(params.workspaceRoot);
    if (!workspaceRoot) return { ok: false, error: 'Invalid workspace root.' };
    const cwdCheck = resolveConfinedCwd(workspaceRoot, params.cwd);
    if (!cwdCheck.cwd) return { ok: false, error: cwdCheck.error ?? 'Invalid working directory.' };

    const isWin = process.platform === 'win32';
    const shellBin = isWin ? 'powershell.exe' : '/bin/sh';
    const shellArgs = isWin
      ? ['-NoProfile', '-NonInteractive', '-Command', `[Console]::OutputEncoding = [System.Text.Encoding]::UTF8; ${command}`]
      : ['-c', POSIX_GROUP_GUARDIAN_SCRIPT, 'osmat-bg-guardian', command];
    let child: ChildProcess;
    try {
      child = this.spawnProcess(shellBin, shellArgs, {
        cwd: cwdCheck.cwd,
        windowsHide: true,
        detached: !isWin,
        stdio: isWin ? ['pipe', 'pipe', 'pipe'] : ['pipe', 'pipe', 'pipe', 'pipe'],
        env: { ...process.env, OSMAT_BG_TASK: '1' },
      });
    } catch (err) {
      return { ok: false, error: `Failed to start background process: ${err instanceof Error ? err.message : String(err)}` };
    }

    this.seq += 1;
    const taskId = `bg_${Date.now().toString(36)}_${this.seq}`;
    const managed: ManagedBackgroundTask = {
      taskId,
      label: (params.label?.trim() || command).slice(0, 80),
      command,
      cwd: cwdCheck.cwd,
      workspaceRoot,
      child,
      groupHandle: createPosixProcessGroupHandle(child, isWin),
      shellExited: false,
      status: 'running',
      exitCode: null,
      startedAt: new Date().toISOString(),
      chunks: [],
      totalBytes: 0,
      overflow: false,
    };

    child.stdin?.on('error', (err) => appendLogChunk(managed, Buffer.from(err.message)));
    child.stdout?.on('data', (chunk: Buffer) => appendLogChunk(managed, chunk));
    child.stderr?.on('data', (chunk: Buffer) => appendLogChunk(managed, chunk));
    const statusStream = !isWin ? child.stdio?.[3] : null;
    if (statusStream && 'on' in statusStream && typeof statusStream.on === 'function') {
      let statusBuf = '';
      statusStream.on('error', () => {
        // Ignore pipe errors when the guardian exits or is terminated.
      });
      statusStream.on('data', (chunk: Buffer | string) => {
        if (managed.shellExited) return;
        statusBuf += String(chunk);
        const nl = statusBuf.indexOf('\n');
        if (nl === -1) return;
        const parsed = Number.parseInt(statusBuf.slice(0, nl).trim(), 10);
        managed.shellExited = true;
        managed.exitCode = Number.isFinite(parsed) ? parsed : -1;
        if (managed.status === 'running') managed.status = 'exited';
        managed.endedAt = managed.endedAt ?? new Date().toISOString();
      });
    }
    child.once('error', (err) => {
      appendLogChunk(managed, Buffer.from(`\n[spawn error] ${err.message}\n`, 'utf8'));
      if (managed.status === 'running') {
        managed.status = 'error';
        managed.endedAt = new Date().toISOString();
      }
      managed.groupHandle?.release();
    });
    child.once('close', (code) => {
      if (!managed.shellExited) {
        managed.exitCode = typeof code === 'number' ? code : -1;
        if (managed.status === 'running') managed.status = 'exited';
        managed.endedAt = managed.endedAt ?? new Date().toISOString();
      }
      managed.groupHandle?.release();
    });

    this.tasks.set(taskId, managed);
    this.pruneHistory();
    return { ok: true, task: toSnapshot(managed) };
  }

  private getOwnedTask(taskId: string, workspaceRoot?: string): ManagedBackgroundTask | null {
    const task = this.tasks.get(taskId.trim());
    if (!task || (workspaceRoot !== undefined && task.workspaceRoot !== normalizeWorkspaceRoot(workspaceRoot))) return null;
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
    const shouldKill = task.groupHandle ? task.groupHandle.isActive() : task.status === 'running';
    if (shouldKill) {
      const wasRunning = task.status === 'running';
      try {
        await killProcessTreeSafe(task.groupHandle?.pgid ?? task.child.pid ?? null, task.child);
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : String(err) };
      }
      task.groupHandle?.release();
      if (wasRunning) {
        task.status = 'stopped';
        task.endedAt = new Date().toISOString();
      }
    }
    return { ok: true, task: toSnapshot(task) };
  }

  async stopTasksForWorkspace(workspaceRoot: string): Promise<void> {
    const normTarget = normalizeWorkspaceRoot(workspaceRoot);
    if (!normTarget) return;
    await this.stopRunning(normTarget);
  }

  async stopAll(): Promise<void> {
    await this.stopRunning();
  }

  private async stopRunning(root?: string): Promise<void> {
    const targets = Array.from(this.tasks.values()).filter(
      (task) => (task.status === 'running' || Boolean(task.groupHandle?.isActive())) && (!root || task.workspaceRoot === root),
    );
    const results = await Promise.all(targets.map((task) => this.stopTask(task.taskId)));
    for (const result of results) if (!result.ok) throw new Error(result.error);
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
  shellError?: (command: string, cwd?: string) => string | undefined;
  readonly?: boolean;
}): {
  runtimeId: string;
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
    const command = String(call.input.command ?? '');
    if (action === 'start') {
      const cwd = typeof call.input.cwd === 'string' ? call.input.cwd : undefined;
      const error = options.shellError?.(command, cwd);
      if (error) return { ok: false, isError: true, content: JSON.stringify({ ok: false, error }) };
      if (options.readonly) {
        const readonlyError = 'BLOCKED (READONLY_MODE): Cannot start background processes in readonly mode.';
        return { ok: false, isError: true, content: JSON.stringify({ ok: false, error: readonlyError }) };
      }
      const res = manager.startTask({
        workspaceRoot: options.workspaceRoot,
        command,
        cwd,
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
      if (options.readonly) {
        const error = 'BLOCKED (READONLY_MODE): Cannot write stdin in readonly mode.';
        return { ok: false, isError: true, content: JSON.stringify({ ok: false, error }) };
      }
      const res = manager.writeStdin(
        String(call.input.taskId ?? ''),
        String(call.input.input ?? ''),
        call.input.newline !== false,
        options.workspaceRoot,
      );
      return { ok: res.ok, isError: !res.ok, content: JSON.stringify(res) };
    }
    if (action === 'stop') {
      if (options.readonly) {
        const error = 'BLOCKED (READONLY_MODE): Cannot stop background processes in readonly mode.';
        return { ok: false, isError: true, content: JSON.stringify({ ok: false, error }) };
      }
      const res = await manager.stopTask(String(call.input.taskId ?? ''), options.workspaceRoot);
      return { ok: res.ok, isError: !res.ok, content: JSON.stringify(res) };
    }
    return { ok: false, isError: true, content: JSON.stringify({ ok: false, error: `Unsupported bg_process action "${action}".` }) };
  };

  return { runtimeId: 'bg_process', tools, execute };
}
