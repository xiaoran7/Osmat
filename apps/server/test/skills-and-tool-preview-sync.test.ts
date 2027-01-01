import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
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

describe('workspace skills reload and plugin prompt cache invalidation', () => {
  it('returns workspace-scoped project skills per registered workspace', async () => {
    const dataDir = makeTempDir('osmat-skills-data-');
    const wsA = makeTempDir('osmat-ws-a-');
    const wsB = makeTempDir('osmat-ws-b-');

    mkdirSync(join(wsA, '.Osmat', 'skills', 'alpha-playbook'), { recursive: true });
    writeFileSync(
      join(wsA, '.Osmat', 'skills', 'alpha-playbook', 'SKILL.md'),
      '---\nname: Alpha Playbook\ndescription: Workspace A instructions\n---\nAlways check alpha checks.\n',
      'utf8',
    );
    mkdirSync(join(wsB, '.Osmat', 'skills', 'beta-playbook'), { recursive: true });
    writeFileSync(
      join(wsB, '.Osmat', 'skills', 'beta-playbook', 'SKILL.md'),
      '---\nname: Beta Playbook\ndescription: Workspace B instructions\n---\nAlways check beta checks.\n',
      'utf8',
    );

    const srv = createOsmatServer({ port: 0, workspaceDir: wsA, dataDir, skipAdbProbe: true });
    const { url: base } = await srv.start(0, '127.0.0.1');
    try {
      // Register wsB via workspace select
      const selRes = await fetch(`${base}/v1/workspaces/select`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ path: wsB }),
      });
      expect(selRes.ok).toBe(true);

      const resA = await fetch(`${base}/v1/skills?workspacePath=${encodeURIComponent(wsA)}`);
      const jsonA = (await resA.json()) as { ok: boolean; skills: Array<{ id: string; source?: string }> };
      expect(jsonA.ok).toBe(true);
      expect(jsonA.skills.find((s) => s.id === 'alpha-playbook')?.source).toBe('project');
      expect(jsonA.skills.find((s) => s.id === 'beta-playbook')).toBeUndefined();

      const resB = await fetch(`${base}/v1/skills?workspacePath=${encodeURIComponent(wsB)}`);
      const jsonB = (await resB.json()) as { ok: boolean; skills: Array<{ id: string; source?: string }> };
      expect(jsonB.ok).toBe(true);
      expect(jsonB.skills.find((s) => s.id === 'beta-playbook')?.source).toBe('project');
      expect(jsonB.skills.find((s) => s.id === 'alpha-playbook')).toBeUndefined();
    } finally {
      await srv.close();
    }
  });

  it('rejects unregistered workspacePath on GET /v1/skills with 400 while preserving global and registered scopes', async () => {
    const dataDir = makeTempDir('osmat-skills-get-guard-data-');
    const ws = makeTempDir('osmat-skills-get-guard-ws-');
    const unregisteredWs = makeTempDir('osmat-skills-get-guard-unreg-');

    mkdirSync(join(ws, '.Osmat', 'skills', 'proj-only-skill'), { recursive: true });
    writeFileSync(
      join(ws, '.Osmat', 'skills', 'proj-only-skill', 'SKILL.md'),
      '---\nname: Project Only Skill\ndescription: Project scoped\n---\nProject body.\n',
      'utf8',
    );
    mkdirSync(join(ws, '.Osmat', 'skills', 'layered-skill'), { recursive: true });
    writeFileSync(
      join(ws, '.Osmat', 'skills', 'layered-skill', 'SKILL.md'),
      '---\nname: Project Layered Skill\ndescription: Project override\n---\nProject override body.\n',
      'utf8',
    );

    const srv = createOsmatServer({ port: 0, workspaceDir: ws, dataDir, skipAdbProbe: true });
    const { url: base } = await srv.start(0, '127.0.0.1');
    try {
      const seedRes = await fetch(`${base}/v1/skills`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          id: 'layered-skill',
          name: 'Global Layered Skill',
          summary: 'Global version',
          content: '# Global\nGlobal body.',
          enabled: true,
        }),
      });
      expect(seedRes.status).toBe(200);

      // Unregistered workspacePath fails closed with HTTP 400
      const unregRes = await fetch(`${base}/v1/skills?workspacePath=${encodeURIComponent(unregisteredWs)}`);
      expect(unregRes.status).toBe(400);
      const unregJson = (await unregRes.json()) as { ok: boolean; error?: string; message?: string };
      expect(unregJson).toMatchObject({
        ok: false,
        error: 'workspace_not_registered',
        message: `Workspace path "${unregisteredWs}" is not registered.`,
      });

      // Omitted workspacePath returns HTTP 200 global scope
      const omittedRes = await fetch(`${base}/v1/skills`);
      expect(omittedRes.status).toBe(200);
      const omittedJson = (await omittedRes.json()) as { ok: boolean; skills: Array<{ id: string; source?: string }> };
      expect(omittedJson.ok).toBe(true);
      expect(omittedJson.skills.find((s) => s.id === 'layered-skill')?.source).toBe('global');
      expect(omittedJson.skills.find((s) => s.id === 'proj-only-skill')).toBeUndefined();

      // Whitespace-only workspacePath trims to empty and returns HTTP 200 global scope
      const blankRes = await fetch(`${base}/v1/skills?workspacePath=%20%20%20`);
      expect(blankRes.status).toBe(200);
      const blankJson = (await blankRes.json()) as { ok: boolean; skills: Array<{ id: string; source?: string }> };
      expect(blankJson.ok).toBe(true);
      expect(blankJson.skills.find((s) => s.id === 'layered-skill')?.source).toBe('global');
      expect(blankJson.skills.find((s) => s.id === 'proj-only-skill')).toBeUndefined();

      // Registered workspacePath returns HTTP 200 layered project skills
      const regRes = await fetch(`${base}/v1/skills?workspacePath=${encodeURIComponent(ws)}`);
      expect(regRes.status).toBe(200);
      const regJson = (await regRes.json()) as { ok: boolean; skills: Array<{ id: string; source?: string }> };
      expect(regJson.ok).toBe(true);
      expect(regJson.skills.find((s) => s.id === 'proj-only-skill')?.source).toBe('project');
      expect(regJson.skills.find((s) => s.id === 'layered-skill')?.source).toBe('project');
    } finally {
      await srv.close();
    }
  });

  it('guards /v1/skills write routes with workspacePath, rejects unregistered workspaces (400) and project overrides (409), and returns layered workspace skills', async () => {
    const dataDir = makeTempDir('osmat-skills-write-data-');
    const ws = makeTempDir('osmat-skills-write-ws-');
    const unregisteredWs = makeTempDir('osmat-skills-unregistered-');

    mkdirSync(join(ws, '.Osmat', 'skills', 'shared-override'), { recursive: true });
    writeFileSync(
      join(ws, '.Osmat', 'skills', 'shared-override', 'SKILL.md'),
      '---\nname: Project Shared Override\ndescription: Project version\n---\nProject instructions.\n',
      'utf8',
    );

    const srv = createOsmatServer({ port: 0, workspaceDir: ws, dataDir, skipAdbProbe: true });
    const { url: base } = await srv.start(0, '127.0.0.1');
    try {
      // Seed a global skill with the same ID as the project override (without workspacePath)
      const seedRes = await fetch(`${base}/v1/skills`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          id: 'shared-override',
          name: 'Global Shared Skill',
          summary: 'Global summary',
          content: '# Global Shared Skill\nGlobal instructions.',
          enabled: true,
        }),
      });
      expect(seedRes.status).toBe(200);
      const seedJson = (await seedRes.json()) as { ok: boolean; skills: Array<{ id: string; source?: string }> };
      expect(seedJson.ok).toBe(true);
      // Without workspacePath, response remains global-only (project override not overlaid)
      expect(seedJson.skills.find((s) => s.id === 'shared-override')?.source).toBe('global');

      // 1. Unregistered workspacePath on POST, PATCH, DELETE -> HTTP 400 without mutating global state
      const unregPost = await fetch(`${base}/v1/skills`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          id: 'should-not-create',
          name: 'Should Not Create',
          content: 'Body',
          workspacePath: unregisteredWs,
        }),
      });
      expect(unregPost.status).toBe(400);
      expect(srv.productStore.getSkill('should-not-create')).toBeUndefined();

      const unregPatch = await fetch(`${base}/v1/skills/shared-override?workspacePath=${encodeURIComponent(unregisteredWs)}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ enabled: false }),
      });
      expect(unregPatch.status).toBe(400);
      expect(srv.productStore.getSkill('shared-override')?.enabled).toBe(true);

      const unregDelete = await fetch(`${base}/v1/skills/shared-override?workspacePath=${encodeURIComponent(unregisteredWs)}`, {
        method: 'DELETE',
      });
      expect(unregDelete.status).toBe(400);
      expect(srv.productStore.getSkill('shared-override')).toBeDefined();

      // 2. Explicit scope="project" -> HTTP 409, invalid scope -> HTTP 400
      const projectScopePost = await fetch(`${base}/v1/skills`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          id: 'project-scope-attempt',
          name: 'Project Scope Attempt',
          content: 'Body',
          workspacePath: ws,
          scope: 'project',
        }),
      });
      expect(projectScopePost.status).toBe(409);
      expect(srv.productStore.getSkill('project-scope-attempt')).toBeUndefined();

      const invalidScopePatch = await fetch(`${base}/v1/skills/shared-override`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ enabled: false, scope: 'invalid-scope' }),
      });
      expect(invalidScopePatch.status).toBe(400);

      // 3. Project-overridden ID with registered workspacePath -> HTTP 409 on POST, PATCH (toggle & edit), DELETE
      //    and shadowed global skill remains completely untouched
      const conflictPost = await fetch(`${base}/v1/skills`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          id: 'shared-override',
          name: 'Duplicate Override',
          content: 'Attempted overwrite',
          workspacePath: ws,
        }),
      });
      expect(conflictPost.status).toBe(409);

      const conflictToggle = await fetch(`${base}/v1/skills/shared-override`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ enabled: false, workspacePath: ws }),
      });
      expect(conflictToggle.status).toBe(409);
      expect(srv.productStore.getSkill('shared-override')?.enabled).toBe(true);

      const conflictPatch = await fetch(`${base}/v1/skills/shared-override?workspacePath=${encodeURIComponent(ws)}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ summary: 'Mutated global summary' }),
      });
      expect(conflictPatch.status).toBe(409);
      expect(srv.productStore.getSkill('shared-override')?.summary).toBe('Global summary');

      const conflictDelete = await fetch(`${base}/v1/skills/shared-override?workspacePath=${encodeURIComponent(ws)}`, {
        method: 'DELETE',
      });
      expect(conflictDelete.status).toBe(409);
      expect(srv.productStore.getSkill('shared-override')).toBeDefined();

      // 4. Non-overridden global skill writes with registered workspacePath succeed and return layered workspace list
      const createGlobalRes = await fetch(`${base}/v1/skills`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          id: 'ws-global-helper',
          name: 'Workspace Global Helper',
          summary: 'Helper summary',
          content: '# Helper\nCheck lint.',
          requiresTools: ['read_file'],
          workspacePath: ws,
          scope: 'global',
        }),
      });
      expect(createGlobalRes.status).toBe(200);
      const createGlobalJson = (await createGlobalRes.json()) as {
        ok: boolean;
        skills: Array<{ id: string; source?: string; requiresTools?: string[]; enabled?: boolean }>;
      };
      expect(createGlobalJson.ok).toBe(true);
      expect(createGlobalJson.skills.find((s) => s.id === 'shared-override')?.source).toBe('project');
      expect(createGlobalJson.skills.find((s) => s.id === 'ws-global-helper')?.source).toBe('global');

      const patchGlobalRes = await fetch(`${base}/v1/skills/ws-global-helper`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ enabled: false, workspacePath: ws }),
      });
      expect(patchGlobalRes.status).toBe(200);
      const patchGlobalJson = (await patchGlobalRes.json()) as {
        ok: boolean;
        skills: Array<{ id: string; source?: string; enabled?: boolean }>;
      };
      expect(patchGlobalJson.skills.find((s) => s.id === 'shared-override')?.source).toBe('project');
      expect(patchGlobalJson.skills.find((s) => s.id === 'ws-global-helper')?.enabled).toBe(false);

      const deleteGlobalRes = await fetch(`${base}/v1/skills/ws-global-helper`, {
        method: 'DELETE',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ workspacePath: ws }),
      });
      expect(deleteGlobalRes.status).toBe(200);
      const deleteGlobalJson = (await deleteGlobalRes.json()) as {
        ok: boolean;
        deleted?: boolean;
        skills: Array<{ id: string; source?: string }>;
      };
      expect(deleteGlobalJson.deleted).toBe(true);
      expect(deleteGlobalJson.skills.find((s) => s.id === 'shared-override')?.source).toBe('project');
      expect(deleteGlobalJson.skills.find((s) => s.id === 'ws-global-helper')).toBeUndefined();
    } finally {
      await srv.close();
    }
  });

  it('invalidates promptCache and updates registeredTools when Magpie or Dovet plugin config changes', async () => {
    const dataDir = makeTempDir('osmat-plugin-cache-data-');
    const ws = makeTempDir('osmat-plugin-cache-ws-');
    const srv = createOsmatServer({ port: 0, workspaceDir: ws, dataDir, skipAdbProbe: true });
    const { url: base } = await srv.start(0, '127.0.0.1');
    try {
      const sessionRes = await fetch(`${base}/v1/sessions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ title: 'Tool Sync Test', workspacePath: ws }),
      });
      const { session } = (await sessionRes.json()) as { session: { sessionId: string } };
      const compile = async () => {
        const res = await fetch(`${base}/v1/prompt/compile`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ sessionId: session.sessionId, workspacePath: ws }),
        });
        return (await res.json()) as {
          ok: boolean;
          fromCache: boolean;
          prompt: { registeredTools?: Array<{ name: string }> };
        };
      };

      const first = await compile();
      expect(first.ok).toBe(true);
      expect(first.fromCache).toBe(false);
      expect(first.prompt.registeredTools?.some((t) => t.name === 'magpie_mcp')).toBe(false);
      expect(first.prompt.registeredTools?.some((t) => t.name === 'dovet_deliver')).toBe(false);

      const cached = await compile();
      expect(cached.fromCache).toBe(true);

      // Enable Magpie MCP -> invalidates promptCache and exposes magpie_mcp
      srv.magpieLifecycle.install();
      const magpieRes = await fetch(`${base}/v1/plugins/magpie/config`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          enabled: true,
          reusePrimaryEndpoint: false,
          baseUrl: 'http://127.0.0.1:3425',
          enabledMcpServers: ['docs'],
        }),
      });
      expect(magpieRes.ok).toBe(true);

      const afterMagpie = await compile();
      expect(afterMagpie.fromCache).toBe(false);
      expect(afterMagpie.prompt.registeredTools?.some((t) => t.name === 'magpie_mcp')).toBe(true);

      // Enable Dovet agent tools -> invalidates promptCache and exposes dovet_deliver
      const dovetRes = await fetch(`${base}/v1/plugins/dovet/config`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          enabled: true,
          serverUrl: 'http://127.0.0.1:8787',
          enableAgentTools: true,
        }),
      });
      expect(dovetRes.ok).toBe(true);

      const afterDovet = await compile();
      expect(afterDovet.fromCache).toBe(false);
      expect(afterDovet.prompt.registeredTools?.some((t) => t.name === 'dovet_deliver')).toBe(true);

      // Disable Dovet agent tools -> invalidates promptCache and removes dovet_deliver
      const dovetOffRes = await fetch(`${base}/v1/plugins/dovet/config`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ enableAgentTools: false }),
      });
      expect(dovetOffRes.ok).toBe(true);

      const afterDovetOff = await compile();
      expect(afterDovetOff.fromCache).toBe(false);
      expect(afterDovetOff.prompt.registeredTools?.some((t) => t.name === 'dovet_deliver')).toBe(false);
    } finally {
      await srv.close();
    }
  });
});
