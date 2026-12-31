import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, assert, describe, expect, it } from 'vitest';
import type { HooksSummary } from '@osmat/protocol';
import { createServerHookRunner } from '../src/hooks-runner.js';
import { createHook, deleteHook, discoverHooks, setHookTrust, updateHook } from '../src/hooks-sync.js';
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

describe('server lifecycle hooks discovery, SHA-256 trust, JSON stdio runner, and /v1/hooks API', () => {
  it('leaves the read-only prefetch path enabled in a workspace without hooks', () => {
    const osmatHomeDir = makeTempDir('osmat-hooks-home-');
    const workspaceRoot = makeTempDir('osmat-hooks-ws-');
    expect(createServerHookRunner({ osmatHomeDir, workspaceRoot })).toBeUndefined();
  });

  it.each(['.Osmat', 'hooks'])('rejects symlinked %s on discovery and mutations', (segment) => {
    const osmatHomeDir = makeTempDir('osmat-hooks-home-');
    const workspaceRoot = makeTempDir('osmat-hooks-ws-');
    const outside = makeTempDir('osmat-hooks-outside-');
    const metaDir = join(workspaceRoot, '.Osmat');
    const linked = segment === '.Osmat' ? metaDir : join(metaDir, 'hooks');
    if (segment === 'hooks') mkdirSync(metaDir);
    symlinkSync(outside, linked, process.platform === 'win32' ? 'junction' : 'dir');

    const created = createHook({
      osmatHomeDir,
      workspaceRoot,
      scope: 'workspace',
      eventName: 'PreToolUse',
      name: 'PreToolUse.mjs',
      content: 'process.stdout.write("{}");\n',
    });
    expect(created.ok).toBe(false);
    expect(existsSync(join(outside, 'PreToolUse.mjs'))).toBe(false);

    const extDir = segment === '.Osmat' ? join(outside, 'hooks') : outside;
    mkdirSync(extDir, { recursive: true });
    writeFileSync(join(extDir, 'PreToolUse.mjs'), 'process.stdout.write("{}");\n', 'utf8');
    expect(discoverHooks(osmatHomeDir, workspaceRoot).summary.hooks).toEqual([]);
  });

  it('enforces SHA-256 trust approval for workspace hooks and forces re-approval after edits', async () => {
    const osmatHomeDir = makeTempDir('osmat-hooks-home-');
    const workspaceRoot = makeTempDir('osmat-hooks-ws-');

    const created = createHook({
      osmatHomeDir,
      workspaceRoot,
      scope: 'workspace',
      eventName: 'PreToolUse',
      name: 'PreToolUse.mjs',
      content: 'process.stdout.write(JSON.stringify({ cancel: true, errorMessage: "Blocked v1" }));\n',
    });
    expect(created.ok).toBe(true);
    if (!created.ok) return;
    expect(created.hook?.trustStatus).toBe('untrusted');

    const runner = createServerHookRunner({ osmatHomeDir, workspaceRoot, timeoutMs: 3_000 });
    assert(runner);
    const baseInput = {
      hookName: 'PreToolUse' as const,
      timestamp: new Date().toISOString(),
      sessionId: 's1',
      toolName: 'exec_shell',
      toolCallId: 'c1',
      toolInput: { command: 'ls' },
    };

    // Unapproved workspace hook is skipped with an actionable warning.
    const unapprovedOut = await runner(baseInput);
    expect(unapprovedOut?.cancel).toBeUndefined();
    expect(unapprovedOut?.warnings?.some((w) => w.includes('not yet approved'))).toBe(true);

    // Approve SHA-256 -> now executes and blocks the tool call.
    const trusted = setHookTrust({ osmatHomeDir, workspaceRoot, id: 'workspace:PreToolUse.mjs', approved: true });
    expect(trusted.ok).toBe(true);
    if (trusted.ok) expect(trusted.hook?.trustStatus).toBe('trusted');

    const approvedOut = await runner(baseInput);
    expect(approvedOut?.cancel).toBe(true);
    expect(approvedOut?.errorMessage).toBe('Blocked v1');

    // Edit script content -> SHA-256 changes -> status becomes 'modified' and execution is skipped again.
    const edited = updateHook({
      osmatHomeDir,
      workspaceRoot,
      id: 'workspace:PreToolUse.mjs',
      content: 'process.stdout.write(JSON.stringify({ cancel: true, errorMessage: "Blocked v2" }));\n',
    });
    expect(edited.ok).toBe(true);
    if (edited.ok) expect(edited.hook?.trustStatus).toBe('modified');

    const modifiedOut = await runner(baseInput);
    expect(modifiedOut?.cancel).toBeUndefined();
    expect(modifiedOut?.warnings?.some((w) => w.includes('modified since last approval'))).toBe(true);

    // Re-approve -> runs updated v2 script.
    const reTrusted = setHookTrust({ osmatHomeDir, workspaceRoot, id: 'workspace:PreToolUse.mjs', approved: true });
    expect(reTrusted.ok).toBe(true);
    const v2Out = await runner(baseInput);
    expect(v2Out?.cancel).toBe(true);
    expect(v2Out?.errorMessage).toBe('Blocked v2');
  });

  it('executes global hooks over JSON stdio and fails closed on PreToolUse timeout, non-zero exit, or invalid JSON', async () => {
    const osmatHomeDir = makeTempDir('osmat-hooks-home-');
    const workspaceRoot = makeTempDir('osmat-hooks-ws-');

    // PostToolUse returns contextModification using stdin payload.
    createHook({
      osmatHomeDir,
      workspaceRoot,
      scope: 'global',
      eventName: 'PostToolUse',
      name: 'PostToolUse.mjs',
      content: [
        "import { readFileSync } from 'node:fs';",
        "const input = JSON.parse(readFileSync(0, 'utf8'));",
        'process.stdout.write(JSON.stringify({ contextModification: `post:${input.toolName}:${input.toolStatus}` }));',
        '',
      ].join('\n'),
    });

    const runner = createServerHookRunner({ osmatHomeDir, workspaceRoot, timeoutMs: 400 });
    assert(runner);
    const postOut = await runner({
      hookName: 'PostToolUse',
      timestamp: new Date().toISOString(),
      sessionId: 's1',
      toolName: 'write_file',
      toolCallId: 'c1',
      toolStatus: 'completed',
      toolResult: 'ok',
    });
    expect(postOut?.contextModification).toBe('post:write_file:completed');

    // PreToolUse timeout -> terminates process tree and blocks fail-closed.
    createHook({
      osmatHomeDir,
      workspaceRoot,
      scope: 'global',
      eventName: 'PreToolUse',
      name: 'PreToolUse.mjs',
      content: 'setTimeout(() => process.stdout.write("{}"), 10_000);\n',
    });
    const timeoutOut = await runner({
      hookName: 'PreToolUse',
      timestamp: new Date().toISOString(),
      sessionId: 's1',
      toolName: 'exec_shell',
    });
    expect(timeoutOut?.cancel).toBe(true);
    expect(timeoutOut?.errorMessage).toContain('timed out');

    // PreToolUse non-zero exit -> fail-closed.
    updateHook({
      osmatHomeDir,
      workspaceRoot,
      id: 'global:PreToolUse.mjs',
      content: 'process.stderr.write("policy crash"); process.exit(2);\n',
    });
    const exitOut = await runner({
      hookName: 'PreToolUse',
      timestamp: new Date().toISOString(),
      sessionId: 's1',
      toolName: 'exec_shell',
    });
    expect(exitOut?.cancel).toBe(true);
    expect(exitOut?.errorMessage).toContain('policy crash');

    // PreToolUse invalid JSON -> fail-closed.
    updateHook({
      osmatHomeDir,
      workspaceRoot,
      id: 'global:PreToolUse.mjs',
      content: 'process.stdout.write("not-json");\n',
    });
    const invalidOut = await runner({
      hookName: 'PreToolUse',
      timestamp: new Date().toISOString(),
      sessionId: 's1',
      toolName: 'exec_shell',
    });
    expect(invalidOut?.cancel).toBe(true);
    expect(invalidOut?.errorMessage).toContain('Invalid JSON');

    // Disabling hook skips execution.
    updateHook({ osmatHomeDir, workspaceRoot, id: 'global:PreToolUse.mjs', enabled: false });
    const disabledOut = await runner({
      hookName: 'PreToolUse',
      timestamp: new Date().toISOString(),
      sessionId: 's1',
      toolName: 'exec_shell',
    });
    expect(disabledOut).toBeNull();
  });

  it('exposes /v1/hooks CRUD and trust endpoints guarded by resolveStrictRegisteredWorkspace', async () => {
    const osmatHomeDir = makeTempDir('osmat-hooks-api-home-');
    const workspaceRoot = makeTempDir('osmat-hooks-api-ws-');
    const unregisteredWs = makeTempDir('osmat-hooks-api-unreg-');

    const app = createOsmatServer({
      dataDir: osmatHomeDir,
      workspaceDir: workspaceRoot,
      port: 0,
      skipAdbProbe: true,
    });
    const { url } = await app.start(0, '127.0.0.1');
    try {
      // Unregistered workspace must be rejected with 400.
      const badRes = await fetch(`${url}/v1/hooks?workspacePath=${encodeURIComponent(unregisteredWs)}`);
      expect(badRes.status).toBe(400);

      // Create workspace hook via POST /v1/hooks.
      const createRes = await fetch(`${url}/v1/hooks`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          workspacePath: workspaceRoot,
          scope: 'workspace',
          eventName: 'TaskStart',
          name: 'TaskStart.mjs',
          content: 'process.stdout.write("{}");\n',
        }),
      });
      expect(createRes.status).toBe(200);
      const createdJson = (await createRes.json()) as HooksSummary & { ok: boolean };
      expect(createdJson.ok).toBe(true);
      expect(createdJson.totalCount).toBe(1);
      expect(createdJson.untrustedCount).toBe(1);

      // Approve trust via POST /v1/hooks/trust.
      const trustRes = await fetch(`${url}/v1/hooks/trust`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          workspacePath: workspaceRoot,
          id: 'workspace:TaskStart.mjs',
          approved: true,
        }),
      });
      expect(trustRes.status).toBe(200);
      const trustJson = (await trustRes.json()) as HooksSummary & { ok: boolean };
      expect(trustJson.untrustedCount).toBe(0);
      expect(trustJson.hooks[0]?.trustStatus).toBe('trusted');

      // Toggle disabled via PATCH /v1/hooks.
      const patchRes = await fetch(`${url}/v1/hooks`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          workspacePath: workspaceRoot,
          id: 'workspace:TaskStart.mjs',
          enabled: false,
        }),
      });
      expect(patchRes.status).toBe(200);
      const patchJson = (await patchRes.json()) as HooksSummary & { ok: boolean };
      expect(patchJson.enabledCount).toBe(0);

      // Delete via DELETE /v1/hooks.
      const delRes = await fetch(`${url}/v1/hooks`, {
        method: 'DELETE',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          workspacePath: workspaceRoot,
          id: 'workspace:TaskStart.mjs',
        }),
      });
      expect(delRes.status).toBe(200);
      const delJson = (await delRes.json()) as HooksSummary & { ok: boolean };
      expect(delJson.totalCount).toBe(0);
      expect(deleteHook({ osmatHomeDir, workspaceRoot, id: 'workspace:TaskStart.mjs' }).ok).toBe(false);
    } finally {
      await app.close();
    }
  });
});
