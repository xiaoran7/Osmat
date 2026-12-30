/**
 * Server-side JSON Stdio Lifecycle Hooks Runner (`hooks-runner.ts`).
 * - Discovers enabled hooks for `PreToolUse`, `PostToolUse`, `TaskStart`, and `TaskComplete`.
 * - Enforces SHA-256 trust approval for workspace hooks before execution (skips untrusted/modified
 *   scripts with an actionable warning).
 * - Executes scripts over JSON stdin/stdout with bounded timeout (default 15s) and full process-tree
 *   cleanup on timeout or `AbortSignal` via `killProcessTreeSafe`.
 * - Fail-closed on `PreToolUse` timeouts, non-zero exits, spawn errors, or invalid JSON output.
 * Author: Tanner
 */
import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { extname } from 'node:path';
import type { AgentHookInput, AgentHookOutput, AgentHookRunner } from '@osmat/protocol';
import { discoverHooks, type DiscoveredHookEntry } from './hooks-sync.js';
import { computeHookSha256, getWorkspaceHookTrustStatus, resolveSafeWorkspaceHookFile } from './hooks-trust.js';
import { killProcessTreeSafe } from './process-tree.js';

export const DEFAULT_HOOK_TIMEOUT_MS = 15_000;
const MAX_HOOK_OUTPUT_BYTES = 256 * 1024;

export interface ServerHookRunnerOptions {
  osmatHomeDir?: string | null;
  workspaceRoot?: string | null;
  timeoutMs?: number;
}

interface SingleHookExecResult {
  ok: boolean;
  output?: AgentHookOutput;
  errorMessage?: string;
  timedOut?: boolean;
  aborted?: boolean;
}

function resolveScriptCommand(filePath: string): { command: string; args: string[] } {
  const ext = extname(filePath).toLowerCase();
  if (ext === '.mjs' || ext === '.js' || ext === '.cjs') {
    return { command: process.execPath, args: [filePath] };
  }
  if (ext === '.py') {
    return { command: process.platform === 'win32' ? 'python' : 'python3', args: [filePath] };
  }
  if (ext === '.ps1') {
    return { command: 'powershell', args: ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', filePath] };
  }
  if (ext === '.cmd' || ext === '.bat') {
    return { command: 'cmd.exe', args: ['/c', filePath] };
  }
  if (ext === '.sh' || ext === '.bash' || ext === '.zsh') {
    const shell = ext === '.bash' ? 'bash' : ext === '.zsh' ? 'zsh' : 'sh';
    return { command: shell, args: [filePath] };
  }
  // Extensionless script: inspect shebang if present for cross-platform reliability.
  try {
    const head = readFileSync(filePath, 'utf8').slice(0, 200);
    const firstLine = head.split(/\r?\n/, 1)[0]?.trim() ?? '';
    if (firstLine.startsWith('#!')) {
      const shebang = firstLine.slice(2).trim();
      if (/\bnode\b/.test(shebang)) return { command: process.execPath, args: [filePath] };
      if (/\bpython3?\b/.test(shebang)) return { command: process.platform === 'win32' ? 'python' : 'python3', args: [filePath] };
      if (process.platform === 'win32' && /\b(?:sh|bash)\b/.test(shebang)) {
        return { command: 'sh', args: [filePath] };
      }
    }
  } catch {
    /* fall through to direct execution */
  }
  return { command: filePath, args: [] };
}

function parseHookJsonOutput(stdout: string): { ok: true; output: AgentHookOutput } | { ok: false; error: string } {
  const trimmed = stdout.trim();
  if (!trimmed) return { ok: true, output: {} };
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch (err) {
    return { ok: false, error: `Invalid JSON output: ${err instanceof Error ? err.message : String(err)}` };
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { ok: false, error: 'Hook stdout must be a JSON object.' };
  }
  const obj = parsed as Record<string, unknown>;
  const output: AgentHookOutput = {};
  if (typeof obj.cancel === 'boolean') output.cancel = obj.cancel;
  if (typeof obj.contextModification === 'string' && obj.contextModification.trim()) {
    output.contextModification = obj.contextModification.trim();
  }
  if (typeof obj.errorMessage === 'string' && obj.errorMessage.trim()) {
    output.errorMessage = obj.errorMessage.trim();
  }
  return { ok: true, output };
}

async function executeHookScript(params: {
  entry: DiscoveredHookEntry;
  input: AgentHookInput;
  cwd?: string;
  timeoutMs: number;
  signal?: AbortSignal;
}): Promise<SingleHookExecResult> {
  const { entry, input, cwd, timeoutMs, signal } = params;
  if (signal?.aborted) {
    return { ok: false, aborted: true, errorMessage: 'Hook execution aborted.' };
  }

  const { command, args } = resolveScriptCommand(entry.filePath);
  const payload = `${JSON.stringify(input)}\n`;

  return new Promise<SingleHookExecResult>((resolvePromise) => {
    let settled = false;
    let timedOut = false;
    let aborted = false;
    let stdoutBytes = 0;
    let stderrBytes = 0;
    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];

    const child = spawn(command, args, {
      cwd: cwd || undefined,
      stdio: ['pipe', 'pipe', 'pipe'],
      detached: process.platform !== 'win32',
      windowsHide: true,
      env: {
        ...process.env,
        OSMAT_HOOK_EVENT: input.hookName,
        OSMAT_HOOK_SCOPE: entry.hook.scope,
      },
    });

    const finish = (res: SingleHookExecResult) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      resolvePromise(res);
    };

    const killAndFinish = (reason: { timedOut?: boolean; aborted?: boolean; message: string }) => {
      void killProcessTreeSafe(child.pid ?? null, child)
        .catch(() => undefined)
        .finally(() => {
          finish({
            ok: false,
            timedOut: reason.timedOut,
            aborted: reason.aborted,
            errorMessage: reason.message,
          });
        });
    };

    const onAbort = () => {
      aborted = true;
      killAndFinish({ aborted: true, message: `Hook "${entry.hook.relativePath}" aborted.` });
    };
    signal?.addEventListener('abort', onAbort, { once: true });

    const timer = setTimeout(() => {
      timedOut = true;
      killAndFinish({
        timedOut: true,
        message: `Hook "${entry.hook.relativePath}" timed out after ${timeoutMs}ms.`,
      });
    }, Math.max(100, timeoutMs));
    timer.unref?.();

    child.stdout?.on('data', (chunk: Buffer) => {
      if (stdoutBytes >= MAX_HOOK_OUTPUT_BYTES) return;
      const slice = stdoutBytes + chunk.length > MAX_HOOK_OUTPUT_BYTES
        ? chunk.subarray(0, MAX_HOOK_OUTPUT_BYTES - stdoutBytes)
        : chunk;
      stdoutBytes += slice.length;
      stdoutChunks.push(slice);
    });

    child.stderr?.on('data', (chunk: Buffer) => {
      if (stderrBytes >= MAX_HOOK_OUTPUT_BYTES) return;
      const slice = stderrBytes + chunk.length > MAX_HOOK_OUTPUT_BYTES
        ? chunk.subarray(0, MAX_HOOK_OUTPUT_BYTES - stderrBytes)
        : chunk;
      stderrBytes += slice.length;
      stderrChunks.push(slice);
    });

    child.on('error', (err) => {
      finish({ ok: false, errorMessage: `Failed to execute hook "${entry.hook.relativePath}": ${err.message}` });
    });

    child.on('close', (code, sig) => {
      if (timedOut || aborted) return;
      const stdout = Buffer.concat(stdoutChunks).toString('utf8');
      const stderr = Buffer.concat(stderrChunks).toString('utf8').trim();
      if (code !== 0) {
        const detail = stderr || (sig ? `terminated by signal ${sig}` : `exited with code ${code}`);
        finish({
          ok: false,
          errorMessage: `Hook "${entry.hook.relativePath}" failed (${detail}).`,
        });
        return;
      }
      const parsed = parseHookJsonOutput(stdout);
      if (!parsed.ok) {
        finish({
          ok: false,
          errorMessage: `Hook "${entry.hook.relativePath}" returned invalid output: ${parsed.error}`,
        });
        return;
      }
      finish({ ok: true, output: parsed.output });
    });

    child.stdin?.on('error', () => {
      /* ignore EPIPE if hook exits before reading stdin */
    });
    child.stdin?.end(payload, 'utf8');
  });
}

export function createServerHookRunner(options: ServerHookRunnerOptions): AgentHookRunner | undefined {
  if (options.workspaceRoot?.trim() && !discoverHooks(options.osmatHomeDir, options.workspaceRoot).entries.some(entry => entry.hook.enabled)) {
    return undefined;
  }
  const timeoutMs = options.timeoutMs ?? DEFAULT_HOOK_TIMEOUT_MS;

  return async (input, runOpts) => {
    const signal = runOpts?.signal;
    if (signal?.aborted) return null;

    const workspaceRoot = options.workspaceRoot?.trim() || input.workspaceRoot?.trim() || null;
    const { entries } = discoverHooks(options.osmatHomeDir, workspaceRoot);
    const matching = entries.filter((e) => e.hook.enabled && e.hook.eventName === input.hookName);
    if (matching.length === 0) return null;

    const contextNotes: string[] = [];
    const warnings: string[] = [];

    for (const entry of matching) {
      if (signal?.aborted) break;

      // Re-verify workspace hook safety & SHA-256 trust immediately before execution.
      if (entry.hook.scope === 'workspace') {
        if (!workspaceRoot) continue;
        const safe = resolveSafeWorkspaceHookFile(workspaceRoot, entry.hook.name, false);
        if (!safe.ok || !safe.exists) {
          warnings.push(`Skipped workspace hook "${entry.hook.relativePath}": path is unsafe or missing.`);
          continue;
        }
        const liveSha = computeHookSha256(safe.filePath);
        const trust = getWorkspaceHookTrustStatus(workspaceRoot, entry.hook.name, liveSha, options.osmatHomeDir);
        if (trust.status !== 'trusted') {
          const stateLabel = trust.status === 'modified' ? 'modified since last approval' : 'not yet approved';
          warnings.push(
            `Skipped workspace hook "${entry.hook.relativePath}" (${stateLabel}, sha256=${liveSha.slice(0, 12)}). Approve it in the Hooks tab before execution.`,
          );
          continue;
        }
      }

      const res = await executeHookScript({
        entry,
        input,
        cwd: workspaceRoot ?? undefined,
        timeoutMs,
        signal,
      });

      if (res.aborted) break;

      if (!res.ok) {
        const msg = res.errorMessage || `Hook "${entry.hook.relativePath}" failed.`;
        if (input.hookName === 'PreToolUse') {
          return {
            cancel: true,
            errorMessage: msg,
            ...(contextNotes.length > 0 ? { contextModification: contextNotes.join('\n\n') } : {}),
            ...(warnings.length > 0 ? { warnings } : {}),
          };
        }
        warnings.push(msg);
        continue;
      }

      const out = res.output;
      if (out?.contextModification) contextNotes.push(out.contextModification);
      if (out?.cancel && input.hookName === 'PreToolUse') {
        return {
          cancel: true,
          errorMessage: out.errorMessage || `Blocked by hook "${entry.hook.relativePath}".`,
          ...(contextNotes.length > 0 ? { contextModification: contextNotes.join('\n\n') } : {}),
          ...(warnings.length > 0 ? { warnings } : {}),
        };
      }
      if (out?.errorMessage && input.hookName !== 'PreToolUse') {
        warnings.push(`[${entry.hook.relativePath}] ${out.errorMessage}`);
      }
    }

    if (contextNotes.length === 0 && warnings.length === 0) return null;
    return {
      ...(contextNotes.length > 0 ? { contextModification: contextNotes.join('\n\n') } : {}),
      ...(warnings.length > 0 ? { warnings } : {}),
    };
  };
}
