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
