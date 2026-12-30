import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { AGENTS_MD_MAX_CHARS, truncateAgentsMdSmart } from '@osmat/harness';
import type { ProjectRulesSummary } from '@osmat/protocol';
import { bootstrapScopedAgentContext } from '../src/context-bootstrap.js';
import { createOsmatServer } from '../src/index.js';
import {
  createProjectRule,
  deleteProjectRule,
  parseRuleId,
  resolveEnabledProjectRules,
  updateProjectRule,
} from '../src/rules-sync.js';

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

describe('project rules discovery, /v1/rules HTTP API, and prompt assembly', () => {
  it.each(['.Osmat', 'rules'])('rejects linked %s on discovery and all workspace rule mutations', (segment) => {
    const osmatHomeDir = makeTempDir('osmat-rules-home-');
    const workspaceRoot = makeTempDir('osmat-rules-ws-');
    const outside = makeTempDir('osmat-rules-outside-');
    const metadata = join(workspaceRoot, '.Osmat');
    const linked = segment === '.Osmat' ? metadata : join(metadata, 'rules');
    if (segment === 'rules') mkdirSync(metadata);
    symlinkSync(outside, linked, process.platform === 'win32' ? 'junction' : 'dir');
    const params = { osmatHomeDir, workspaceRoot, id: 'workspace:existing.md' };
    expect(createProjectRule({ ...params, scope: 'workspace', name: 'new.md', content: 'new' }).ok).toBe(false);
    expect(existsSync(join(outside, 'rules'))).toBe(false);
    expect(existsSync(join(outside, 'new.md'))).toBe(false);
    const externalDir = segment === '.Osmat' ? join(outside, 'rules') : outside;
    mkdirSync(externalDir, { recursive: true });
    const externalFile = join(externalDir, 'existing.md');
    writeFileSync(externalFile, 'private');
    expect(resolveEnabledProjectRules(osmatHomeDir, workspaceRoot).summary.rules).toEqual([]);
    expect(updateProjectRule({ ...params, content: 'edit' }).ok).toBe(false);
    expect(deleteProjectRule(params).ok).toBe(false);
    expect(readFileSync(externalFile, 'utf8')).toBe('private');
  });

  it('discovers global, root, and modular workspace rules in deterministic order and excludes private memory', () => {
    const homeDir = makeTempDir('osmat-rules-home-');
    const wsDir = makeTempDir('osmat-rules-ws-');

    mkdirSync(join(homeDir, 'rules'), { recursive: true });
    mkdirSync(join(homeDir, 'memory'), { recursive: true });
    mkdirSync(join(wsDir, '.Osmat', 'rules'), { recursive: true });

    writeFileSync(join(homeDir, 'memory', 'MEMORY.md'), 'Private agent memory secret\n', 'utf8');
    writeFileSync(join(homeDir, 'memory', 'USER.md'), 'Private user profile secret\n', 'utf8');
    writeFileSync(join(homeDir, 'rules', 'MEMORY.md'), 'Should be ignored\n', 'utf8');
    writeFileSync(join(homeDir, 'rules', 'b-global.md'), 'Global rule B\n', 'utf8');
    writeFileSync(join(homeDir, 'rules', 'a-global.md'), 'Global rule A\n', 'utf8');
    writeFileSync(join(wsDir, 'AGENTS.md'), 'Root AGENTS guidance\n', 'utf8');
    writeFileSync(join(wsDir, 'CLAUDE.md'), 'Root CLAUDE guidance\n', 'utf8');
    writeFileSync(join(wsDir, '.Osmat', 'rules', 'z-api.md'), 'Workspace API rule\n', 'utf8');
    writeFileSync(join(wsDir, '.Osmat', 'rules', 'a-style.md'), 'Workspace style rule\n', 'utf8');

    const { content, summary } = resolveEnabledProjectRules(homeDir, wsDir);
    expect(summary.rules.map((r) => r.id)).toEqual([
      'global:a-global.md',
      'global:b-global.md',
      'workspace-root:AGENTS.md',
      'workspace-root:CLAUDE.md',
      'workspace:a-style.md',
      'workspace:z-api.md',
    ]);
    expect(summary.enabledCount).toBe(6);
    expect(summary.totalCount).toBe(6);
    expect(summary.truncated).toBe(false);
    expect(content).toBeDefined();
    expect(content).not.toContain('Private agent memory secret');
    expect(content).not.toContain('Private user profile secret');
    expect(content!.indexOf('Global rule A')).toBeLessThan(content!.indexOf('Root AGENTS guidance'));
    expect(content!.indexOf('Root AGENTS guidance')).toBeLessThan(content!.indexOf('Workspace style rule'));
  });

  it('supports GET/POST/PATCH/DELETE on /v1/rules, rejects unregistered paths & traversal with 400, and excludes toggled-off rules from prompt preview and ACP context', async () => {
    const dataDir = makeTempDir('osmat-rules-data-');
    const wsDir = makeTempDir('osmat-rules-ws-');
    const unregisteredWs = makeTempDir('osmat-rules-unreg-');

    writeFileSync(join(wsDir, 'AGENTS.md'), '# Repo Rules\nAlways keep files under 800 lines.\n', 'utf8');

    const srv = createOsmatServer({
      port: 0,
      dataDir,
      workspaceDir: wsDir,
      skipAdbProbe: true,
    });
    const { url: base } = await srv.start(0, '127.0.0.1');

    try {
      // Reject unregistered workspace with HTTP 400
      const unregRes = await fetch(`${base}/v1/rules?workspacePath=${encodeURIComponent(unregisteredWs)}`);
      expect(unregRes.status).toBe(400);

      // GET registered workspace rules
      const getRes = await fetch(`${base}/v1/rules?workspacePath=${encodeURIComponent(wsDir)}`);
      expect(getRes.status).toBe(200);
      const getData = (await getRes.json()) as { ok: boolean } & ProjectRulesSummary;
      expect(getData.ok).toBe(true);
      expect(getData.rules).toHaveLength(1);
      expect(getData.rules[0]?.id).toBe('workspace-root:AGENTS.md');
      expect(getData.rules[0]?.enabled).toBe(true);

      // Reject path traversal & reserved memory file names with HTTP 400
      const travRes = await fetch(`${base}/v1/rules`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ scope: 'workspace', name: '../escape.md', content: 'bad', workspacePath: wsDir }),
      });
      expect(travRes.status).toBe(400);

      const memRes = await fetch(`${base}/v1/rules`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ scope: 'global', name: 'MEMORY.md', content: 'forbidden' }),
      });
      expect(memRes.status).toBe(400);

      // POST modular workspace rule
      const postRes = await fetch(`${base}/v1/rules`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          scope: 'workspace',
          name: 'api-contract',
          content: '# API Contract\nNever break backwards compatibility.\n',
          workspacePath: wsDir,
        }),
      });
      expect(postRes.status).toBe(200);
      const postData = (await postRes.json()) as { ok: boolean; rule?: { id: string } } & ProjectRulesSummary;
      expect(postData.ok).toBe(true);
      expect(postData.rule?.id).toBe('workspace:api-contract.md');
      expect(existsSync(join(wsDir, '.Osmat', 'rules', 'api-contract.md'))).toBe(true);

      // Compile prompt preview (session-scoped to test cache invalidation)
      const previewBefore = await fetch(`${base}/v1/prompt/compile`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ sessionId: 'rules-preview-sess', workspacePath: wsDir }),
      });
      expect(previewBefore.status).toBe(200);
      const beforeJson = (await previewBefore.json()) as {
        combinedText: string;
        fromCache: boolean;
        rulesSummary: ProjectRulesSummary;
      };
      expect(beforeJson.combinedText).toContain('Never break backwards compatibility.');
      expect(beforeJson.rulesSummary.enabledCount).toBe(2);

      // PATCH toggle off the modular rule
      const patchRes = await fetch(`${base}/v1/rules`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          id: 'workspace:api-contract.md',
          enabled: false,
          workspacePath: wsDir,
        }),
      });
      expect(patchRes.status).toBe(200);
      const patchData = (await patchRes.json()) as { ok: boolean } & ProjectRulesSummary;
      expect(patchData.enabledCount).toBe(1);

      // Prompt preview cache must be invalidated and toggled-off rule excluded
      const previewAfter = await fetch(`${base}/v1/prompt/compile`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ sessionId: 'rules-preview-sess', workspacePath: wsDir }),
      });
      expect(previewAfter.status).toBe(200);
      const afterJson = (await previewAfter.json()) as {
        combinedText: string;
        fromCache: boolean;
        rulesSummary: ProjectRulesSummary;
      };
      expect(afterJson.fromCache).toBe(false);
      expect(afterJson.combinedText).not.toContain('Never break backwards compatibility.');
      expect(afterJson.combinedText).toContain('Always keep files under 800 lines.');
      expect(afterJson.rulesSummary.enabledCount).toBe(1);

      // Scoped ACP/live context also excludes toggled-off rule
      const scoped = bootstrapScopedAgentContext({ osmatHomeDir: dataDir, workspaceDir: wsDir });
      const refreshed = scoped.refreshWorkspaceContext(wsDir);
      expect(refreshed.agentsMdContent).toContain('Always keep files under 800 lines.');
      expect(refreshed.agentsMdContent).not.toContain('Never break backwards compatibility.');

      // PATCH content update writes atomically
      const editRes = await fetch(`${base}/v1/rules`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          id: 'workspace:api-contract.md',
          content: '# Updated Contract\nUse strict JSON schemas.\n',
          workspacePath: wsDir,
        }),
      });
      expect(editRes.status).toBe(200);
      expect(readFileSync(join(wsDir, '.Osmat', 'rules', 'api-contract.md'), 'utf8')).toContain('Use strict JSON schemas.');

      // DELETE modular rule
      const delRes = await fetch(`${base}/v1/rules`, {
        method: 'DELETE',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ id: 'workspace:api-contract.md', workspacePath: wsDir }),
      });
      expect(delRes.status).toBe(200);
      expect(existsSync(join(wsDir, '.Osmat', 'rules', 'api-contract.md'))).toBe(false);
    } finally {
      await srv.close();
    }
  });

  it('reports exact character count, truncation flag, and omitted headings over 24,000 chars', () => {
    const homeDir = makeTempDir('osmat-rules-trunc-home-');
    const wsDir = makeTempDir('osmat-rules-trunc-ws-');
    const bigBody = [
      '# Top Guidelines',
      'A'.repeat(18_000),
      '## Middle Security Checklist',
      'B'.repeat(4_000),
      '## Tail Notes',
      'C'.repeat(6_000),
    ].join('\n');
    writeFileSync(join(wsDir, 'AGENTS.md'), bigBody, 'utf8');

    const resolved = resolveEnabledProjectRules(homeDir, wsDir);
    const expected = truncateAgentsMdSmart(bigBody, AGENTS_MD_MAX_CHARS);
    expect(resolved.summary.maxChars).toBe(24_000);
    expect(resolved.summary.totalChars).toBe(bigBody.trim().length);
    expect(resolved.summary.truncated).toBe(true);
    expect(resolved.summary.omittedHeadings).toEqual(expected.omittedHeadings);
    expect(resolved.summary.omittedHeadings).toContain('## Middle Security Checklist');
  });

  it('uses consistent filename validation across scan and mutations for existing double-dot filenames', () => {
    const homeDir = makeTempDir('osmat-rules-ddot-home-');
    const wsDir = makeTempDir('osmat-rules-ddot-ws-');
    const wsRulesDir = join(wsDir, '.Osmat', 'rules');
    mkdirSync(wsRulesDir, { recursive: true });

    writeFileSync(join(wsRulesDir, 'team..daily.md'), '# Daily Team Rules\nRun verify before pushing.\n', 'utf8');
    writeFileSync(join(wsRulesDir, '.hidden.md'), 'Should stay ignored\n', 'utf8');

    const initial = resolveEnabledProjectRules(homeDir, wsDir);
    expect(initial.summary.rules.map((r) => r.id)).toEqual(['workspace:team..daily.md']);
    expect(initial.summary.rules[0]?.enabled).toBe(true);
    expect(initial.content).toContain('Run verify before pushing.');

    // Every discovered rule ID must round-trip parseRuleId cleanly
    for (const rule of initial.summary.rules) {
      const parsed = parseRuleId(rule.id);
      expect(parsed.ok).toBe(true);
      if (parsed.ok) expect(parsed.id).toBe(rule.id);
    }

    // Toggle off -> excluded from assembled content
    const disabled = updateProjectRule({
      osmatHomeDir: homeDir,
      workspaceRoot: wsDir,
      id: 'workspace:team..daily.md',
      enabled: false,
    });
    expect(disabled.ok).toBe(true);
    if (disabled.ok) expect(disabled.rule?.enabled).toBe(false);
    expect(resolveEnabledProjectRules(homeDir, wsDir).content).toBeUndefined();

    // Toggle back on -> re-included
    const reenabled = updateProjectRule({
      osmatHomeDir: homeDir,
      workspaceRoot: wsDir,
      id: 'workspace:team..daily.md',
      enabled: true,
    });
    expect(reenabled.ok).toBe(true);
    if (reenabled.ok) expect(reenabled.rule?.enabled).toBe(true);
    expect(resolveEnabledProjectRules(homeDir, wsDir).content).toContain('Run verify before pushing.');

    // Delete works too, while traversal names remain rejected
    const deleted = deleteProjectRule({ osmatHomeDir: homeDir, workspaceRoot: wsDir, id: 'workspace:team..daily.md' });
    expect(deleted.ok).toBe(true);
    expect(parseRuleId('workspace:../escape.md').ok).toBe(false);
    expect(parseRuleId('workspace:..').ok).toBe(false);
    expect(parseRuleId('workspace:..md').ok).toBe(false);
  });

  it('syncs enabled state when recreating an externally removed disabled rule (explicit true, default, and explicit false)', () => {
    const homeDir = makeTempDir('osmat-rules-recreate-home-');
    const wsDir = makeTempDir('osmat-rules-recreate-ws-');
    const ruleFile = join(wsDir, '.Osmat', 'rules', 'dev.md');

    // 1. Create disabled dev.md
    const first = createProjectRule({
      osmatHomeDir: homeDir,
      workspaceRoot: wsDir,
      scope: 'workspace',
      name: 'dev.md',
      content: 'Old disabled dev rule',
      enabled: false,
    });
    expect(first.ok).toBe(true);
    if (first.ok) expect(first.rule?.enabled).toBe(false);
    expect(resolveEnabledProjectRules(homeDir, wsDir).content).toBeUndefined();

    // 2. Externally remove dev.md and recreate with explicit enabled: true
    rmSync(ruleFile, { force: true });
    const recreatedTrue = createProjectRule({
      osmatHomeDir: homeDir,
      workspaceRoot: wsDir,
      scope: 'workspace',
      name: 'dev.md',
      content: 'Recreated enabled dev rule',
      enabled: true,
    });
    expect(recreatedTrue.ok).toBe(true);
    if (recreatedTrue.ok) expect(recreatedTrue.rule?.enabled).toBe(true);
    expect(resolveEnabledProjectRules(homeDir, wsDir).content).toContain('Recreated enabled dev rule');

    // 3. Disable again, externally remove, and recreate with default (enabled omitted)
    const disabledAgain = updateProjectRule({
      osmatHomeDir: homeDir,
      workspaceRoot: wsDir,
      id: 'workspace:dev.md',
      enabled: false,
    });
    expect(disabledAgain.ok).toBe(true);
    rmSync(ruleFile, { force: true });
    const recreatedDefault = createProjectRule({
      osmatHomeDir: homeDir,
      workspaceRoot: wsDir,
      scope: 'workspace',
      name: 'dev.md',
      content: 'Recreated default dev rule',
    });
    expect(recreatedDefault.ok).toBe(true);
    if (recreatedDefault.ok) expect(recreatedDefault.rule?.enabled).toBe(true);
    expect(resolveEnabledProjectRules(homeDir, wsDir).content).toContain('Recreated default dev rule');

    // 4. Externally remove and recreate with explicit enabled: false
    rmSync(ruleFile, { force: true });
    const recreatedFalse = createProjectRule({
      osmatHomeDir: homeDir,
      workspaceRoot: wsDir,
      scope: 'workspace',
      name: 'dev.md',
      content: 'Recreated disabled dev rule',
      enabled: false,
    });
    expect(recreatedFalse.ok).toBe(true);
    if (recreatedFalse.ok) expect(recreatedFalse.rule?.enabled).toBe(false);
    expect(resolveEnabledProjectRules(homeDir, wsDir).content).toBeUndefined();
  });

  it('keeps disabled workspace rules disabled when opening the workspace through a symlink', () => {
    const homeDir = makeTempDir('osmat-rules-symlink-home-');
    const parentDir = makeTempDir('osmat-rules-symlink-parent-');
    const realWs = join(parentDir, 'real-ws');
    const symlinkWs = join(parentDir, 'link-ws');
    mkdirSync(join(realWs, '.Osmat', 'rules'), { recursive: true });
    writeFileSync(join(realWs, '.Osmat', 'rules', 'strict.md'), 'Always run tests.\n', 'utf8');
    symlinkSync(realWs, symlinkWs, process.platform === 'win32' ? 'junction' : 'dir');

    const disabled = updateProjectRule({
      osmatHomeDir: homeDir,
      workspaceRoot: realWs,
      id: 'workspace:strict.md',
      enabled: false,
    });
    expect(disabled.ok).toBe(true);

    const viaReal = resolveEnabledProjectRules(homeDir, realWs);
    const viaSymlink = resolveEnabledProjectRules(homeDir, symlinkWs);
    expect(viaReal.summary.enabledCount).toBe(0);
    expect(viaSymlink.summary.enabledCount).toBe(0);
    expect(viaSymlink.content).toBeUndefined();

    const reenabled = updateProjectRule({
      osmatHomeDir: homeDir,
      workspaceRoot: symlinkWs,
      id: 'workspace:strict.md',
      enabled: true,
    });
    expect(reenabled.ok).toBe(true);
    expect(resolveEnabledProjectRules(homeDir, realWs).summary.enabledCount).toBe(1);
  });

  it('migrates legacy symlink workspace keys in rules-state.json and merges duplicate entries', () => {
    const homeDir = makeTempDir('osmat-rules-legacy-home-');
    const parentDir = makeTempDir('osmat-rules-legacy-parent-');
    const realWs = join(parentDir, 'real-ws');
    const symlinkWs = join(parentDir, 'link-ws');
    const missingWs = join(parentDir, 'deleted-ws');
    mkdirSync(join(realWs, '.Osmat', 'rules'), { recursive: true });
    writeFileSync(join(realWs, '.Osmat', 'rules', 'a.md'), 'Rule A\n', 'utf8');
    writeFileSync(join(realWs, '.Osmat', 'rules', 'b.md'), 'Rule B\n', 'utf8');
    symlinkSync(realWs, symlinkWs, process.platform === 'win32' ? 'junction' : 'dir');

    writeFileSync(
      join(homeDir, 'rules-state.json'),
      JSON.stringify({
        version: 1,
        disabledGlobal: [],
        disabledWorkspaces: {
          [symlinkWs]: ['workspace:a.md', 'workspace:b.md'],
          [realWs]: ['workspace:b.md'],
          [missingWs]: ['workspace:ghost.md'],
        },
      }),
      'utf8',
    );

    const resolved = resolveEnabledProjectRules(homeDir, realWs);
    expect(resolved.summary.enabledCount).toBe(0);
    expect(resolved.content).toBeUndefined();

    const updated = updateProjectRule({
      osmatHomeDir: homeDir,
      workspaceRoot: realWs,
      id: 'workspace:b.md',
      enabled: true,
    });
    expect(updated.ok).toBe(true);

    const persisted = JSON.parse(readFileSync(join(homeDir, 'rules-state.json'), 'utf8')) as {
      version: number;
      disabledWorkspaces: Record<string, string[]>;
    };
    const canonicalKey = process.platform === 'win32'
      ? realpathSync.native(realWs).toLowerCase()
      : realpathSync.native(realWs);
    const missingKey = process.platform === 'win32' ? missingWs.toLowerCase() : missingWs;
    expect(persisted.version).toBe(1);
    expect(persisted.disabledWorkspaces[canonicalKey]).toEqual(['workspace:a.md']);
    expect(persisted.disabledWorkspaces[symlinkWs]).toBeUndefined();
    expect(persisted.disabledWorkspaces[missingKey]).toEqual(['workspace:ghost.md']);
  });
});
