import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { SlashCommandDocument } from '@osmat/protocol';
import { createOsmatServer } from '../src/index.js';
import { ensureOsmatHomeLayout } from '../src/osmat-home.js';
import { loadLayeredSlashCommandsAsync } from '../src/command-sync.js';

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

describe('file-backed Markdown slash commands sync and /v1/commands routes', () => {
  it('initializes commandsDir in ensureOsmatHomeLayout and layers project commands over global commands', async () => {
    const homeDir = makeTempDir('osmat-home-cmds-');
    const wsDir = makeTempDir('osmat-ws-cmds-');
    const outsideDir = makeTempDir('osmat-outside-cmds-');

    const layout = ensureOsmatHomeLayout(homeDir);
    expect(existsSync(layout.commandsDir)).toBe(true);

    writeFileSync(
      join(layout.commandsDir, 'summarize.md'),
      '---\ndescription: Global summary\n---\nGlobal summarize: $ARGUMENTS\n',
      'utf8',
    );
    writeFileSync(
      join(layout.commandsDir, 'standup.md'),
      '---\ndescription: Personal standup\n---\nDaily standup.\n',
      'utf8',
    );
    writeFileSync(
      join(layout.commandsDir, 'compact.md'),
      '---\ndescription: Should be ignored\n---\nAttempt to shadow built-in.\n',
      'utf8',
    );
    writeFileSync(join(outsideDir, 'secret.md'), 'Outside secret\n', 'utf8');
    try {
      symlinkSync(join(outsideDir, 'secret.md'), join(layout.commandsDir, 'escape.md'));
    } catch {
      // Symlinks may be restricted on some platforms
    }

    mkdirSync(join(wsDir, '.Osmat', 'commands'), { recursive: true });
    writeFileSync(
      join(wsDir, '.Osmat', 'commands', 'summarize.md'),
      '---\ndescription: Project summary override\n---\nProject summarize: $ARGUMENTS\n',
      'utf8',
    );

    const layered = await loadLayeredSlashCommandsAsync(layout.commandsDir, wsDir);
    expect(layered.commands.map((c) => c.id)).toEqual(['standup', 'summarize']);
    expect(layered.commands.find((c) => c.id === 'summarize')).toMatchObject({
      scope: 'project',
      description: 'Project summary override',
      body: 'Project summarize: $ARGUMENTS',
    });
    expect(layered.commands.find((c) => c.id === 'standup')).toMatchObject({
      scope: 'global',
      description: 'Personal standup',
    });
    expect(layered.commands.find((c) => c.id === 'compact')).toBeUndefined();
    expect(layered.commands.find((c) => c.id === 'escape')).toBeUndefined();
  });

  it('serves live commands without restart, enforces workspace registration & 409 project guards, and supports global CRUD', async () => {
    const dataDir = makeTempDir('osmat-cmd-data-');
    const wsDir = makeTempDir('osmat-cmd-ws-');
    const unregisteredWs = makeTempDir('osmat-cmd-unreg-');

    const srv = createOsmatServer({ port: 0, workspaceDir: wsDir, dataDir, skipAdbProbe: true });
    const { url: base } = await srv.start(0, '127.0.0.1');
    try {
      // 1. Create a project command on disk after server start -> visible without restart
      mkdirSync(join(wsDir, '.Osmat', 'commands'), { recursive: true });
      writeFileSync(
        join(wsDir, '.Osmat', 'commands', 'release.md'),
        '---\ndescription: Team release checklist\n---\nPrepare release for $ARGUMENTS\n',
        'utf8',
      );

      const listRes = await fetch(`${base}/v1/commands?workspacePath=${encodeURIComponent(wsDir)}`);
      expect(listRes.status).toBe(200);
      const listJson = (await listRes.json()) as { ok: boolean; commands: SlashCommandDocument[] };
      expect(listJson.ok).toBe(true);
      expect(listJson.commands.find((c) => c.id === 'release')).toMatchObject({
        scope: 'project',
        description: 'Team release checklist',
      });

      // 2. Reject unregistered workspacePath on write (400)
      const unregRes = await fetch(`${base}/v1/commands`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          id: 'my-cmd',
          description: 'Test',
          body: 'Do $ARGUMENTS',
          workspacePath: unregisteredWs,
        }),
      });
      expect(unregRes.status).toBe(400);

      // 3. Reject explicit project scope (409) and project-shadowed command mutations (409)
      const projectScopeRes = await fetch(`${base}/v1/commands`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ id: 'new-proj', body: 'x', scope: 'project' }),
      });
      expect(projectScopeRes.status).toBe(409);

      const patchProjectRes = await fetch(
        `${base}/v1/commands/release?workspacePath=${encodeURIComponent(wsDir)}`,
        {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ description: 'Overwrite attempt' }),
        },
      );
      expect(patchProjectRes.status).toBe(409);

      const deleteProjectRes = await fetch(
        `${base}/v1/commands/release?workspacePath=${encodeURIComponent(wsDir)}`,
        { method: 'DELETE' },
      );
      expect(deleteProjectRes.status).toBe(409);

      // 4. Reject path traversal and built-in shadow slugs (400)
      const traversalRes = await fetch(`${base}/v1/commands`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ id: '../evil', body: 'nope' }),
      });
      expect(traversalRes.status).toBe(400);

      const builtinRes = await fetch(`${base}/v1/commands`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ id: 'compact', body: 'nope' }),
      });
      expect(builtinRes.status).toBe(400);

      // 5. Create, patch, and delete a global command cleanly
      const createRes = await fetch(`${base}/v1/commands`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          id: 'standup',
          description: 'Daily standup summary',
          body: 'Summarize updates for $ARGUMENTS',
          workspacePath: wsDir,
        }),
      });
      expect(createRes.status).toBe(200);
      const createdJson = (await createRes.json()) as { ok: boolean; command: SlashCommandDocument; commands: SlashCommandDocument[] };
      expect(createdJson.ok).toBe(true);
      expect(createdJson.command).toMatchObject({ id: 'standup', scope: 'global' });
      expect(createdJson.commands.map((c) => c.id)).toEqual(['release', 'standup']);

      const patchRes = await fetch(`${base}/v1/commands/standup`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          description: 'Updated standup summary',
          body: 'Updated body: $ARGUMENTS',
          workspacePath: wsDir,
        }),
      });
      expect(patchRes.status).toBe(200);
      const patchedJson = (await patchRes.json()) as { ok: boolean; command: SlashCommandDocument };
      expect(patchedJson.command).toMatchObject({
        id: 'standup',
        description: 'Updated standup summary',
        body: 'Updated body: $ARGUMENTS',
      });

      const deleteRes = await fetch(
        `${base}/v1/commands/standup?workspacePath=${encodeURIComponent(wsDir)}`,
        { method: 'DELETE' },
      );
      expect(deleteRes.status).toBe(200);
      const deletedJson = (await deleteRes.json()) as { ok: boolean; deleted: boolean; commands: SlashCommandDocument[] };
      expect(deletedJson.deleted).toBe(true);
      expect(deletedJson.commands.map((c) => c.id)).toEqual(['release']);
    } finally {
      await srv.close();
    }
  });

  it('rejects unregistered workspacePath on GET /v1/commands with 400 while preserving global and registered scopes', async () => {
    const dataDir = makeTempDir('osmat-cmd-get-guard-data-');
    const wsDir = makeTempDir('osmat-cmd-get-guard-ws-');
    const unregisteredWs = makeTempDir('osmat-cmd-get-guard-unreg-');

    mkdirSync(join(wsDir, '.Osmat', 'commands'), { recursive: true });
    writeFileSync(
      join(wsDir, '.Osmat', 'commands', 'proj-check.md'),
      '---\ndescription: Project check\n---\nRun project check for $ARGUMENTS\n',
      'utf8',
    );
    writeFileSync(
      join(wsDir, '.Osmat', 'commands', 'shared-cmd.md'),
      '---\ndescription: Project shared override\n---\nProject shared body\n',
      'utf8',
    );

    const srv = createOsmatServer({ port: 0, workspaceDir: wsDir, dataDir, skipAdbProbe: true });
    const { url: base } = await srv.start(0, '127.0.0.1');
    try {
      const seedRes = await fetch(`${base}/v1/commands`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          id: 'shared-cmd',
          description: 'Global shared command',
          body: 'Global shared body',
        }),
      });
      expect(seedRes.status).toBe(200);

      // Unregistered workspacePath fails closed with HTTP 400
      const unregRes = await fetch(`${base}/v1/commands?workspacePath=${encodeURIComponent(unregisteredWs)}`);
      expect(unregRes.status).toBe(400);
      const unregJson = (await unregRes.json()) as { ok: boolean; error?: string; message?: string };
      expect(unregJson).toMatchObject({
        ok: false,
        error: 'workspace_not_registered',
        message: `Workspace path "${unregisteredWs}" is not registered.`,
      });

      // Omitted workspacePath returns HTTP 200 global scope
      const omittedRes = await fetch(`${base}/v1/commands`);
      expect(omittedRes.status).toBe(200);
      const omittedJson = (await omittedRes.json()) as { ok: boolean; commands: SlashCommandDocument[] };
      expect(omittedJson.ok).toBe(true);
      expect(omittedJson.commands.find((c) => c.id === 'shared-cmd')?.scope).toBe('global');
      expect(omittedJson.commands.find((c) => c.id === 'proj-check')).toBeUndefined();

      // Whitespace-only workspacePath trims to empty and returns HTTP 200 global scope
      const blankRes = await fetch(`${base}/v1/commands?workspacePath=%20%20%20`);
      expect(blankRes.status).toBe(200);
      const blankJson = (await blankRes.json()) as { ok: boolean; commands: SlashCommandDocument[] };
      expect(blankJson.ok).toBe(true);
      expect(blankJson.commands.find((c) => c.id === 'shared-cmd')?.scope).toBe('global');
      expect(blankJson.commands.find((c) => c.id === 'proj-check')).toBeUndefined();

      // Registered workspacePath returns HTTP 200 layered project commands
      const regRes = await fetch(`${base}/v1/commands?workspacePath=${encodeURIComponent(wsDir)}`);
      expect(regRes.status).toBe(200);
      const regJson = (await regRes.json()) as { ok: boolean; commands: SlashCommandDocument[] };
      expect(regJson.ok).toBe(true);
      expect(regJson.commands.find((c) => c.id === 'proj-check')?.scope).toBe('project');
      expect(regJson.commands.find((c) => c.id === 'shared-cmd')?.scope).toBe('project');
    } finally {
      await srv.close();
    }
  });
});
