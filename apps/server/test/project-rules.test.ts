import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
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
import {
  invalidateProjectRulesCache,
  resolveEnabledProjectRulesAsync,
} from '../src/rules-sync-async.js';

const tempDirs: string[] = [];
function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  vi.useRealTimers();
  invalidateProjectRulesCache();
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

  it('matches synchronous resolveEnabledProjectRules byte-for-byte including truncation, reserved exclusions, and sameRealPath dedup', async () => {
    const homeDir = makeTempDir('osmat-rules-async-home-');
    const wsDir = makeTempDir('osmat-rules-async-ws-');
    mkdirSync(join(homeDir, 'rules'), { recursive: true });
    mkdirSync(join(wsDir, '.Osmat', 'rules'), { recursive: true });

    writeFileSync(join(homeDir, 'rules', 'MEMORY.md'), 'Ignored reserved file\n', 'utf8');
    writeFileSync(join(homeDir, 'rules', 'README.md'), 'Ignored readme\n', 'utf8');
    writeFileSync(join(homeDir, 'rules', 'b-global.md'), 'Global B\r\nLine 2\r\n', 'utf8');
    writeFileSync(join(homeDir, 'rules', 'a-global.md'), 'Global A\n', 'utf8');
    writeFileSync(join(wsDir, 'AGENTS.md'), '# Root\n' + 'X'.repeat(25_000) + '\n## Omitted Section\nTail\n', 'utf8');
    writeFileSync(join(wsDir, 'CLAUDE.md'), 'Claude root\n', 'utf8');
    writeFileSync(join(wsDir, '.Osmat', 'rules', 'z-ws.md'), 'Workspace Z\n', 'utf8');
    writeFileSync(join(wsDir, '.Osmat', 'rules', 'a-ws.md'), 'Workspace A\n', 'utf8');

    updateProjectRule({ osmatHomeDir: homeDir, workspaceRoot: wsDir, id: 'global:b-global.md', enabled: false });

    const syncRes = resolveEnabledProjectRules(homeDir, wsDir);
    const asyncRes = await resolveEnabledProjectRulesAsync(homeDir, wsDir);
    expect(asyncRes).toEqual(syncRes);

    // When workspaceRoot/.Osmat/rules points to the same real directory as homeDir/rules, workspace rules are deduplicated
    const sharedParent = makeTempDir('osmat-rules-shared-');
    const sharedHome = join(sharedParent, '.Osmat');
    mkdirSync(join(sharedHome, 'rules'), { recursive: true });
    writeFileSync(join(sharedHome, 'rules', 'only-once.md'), 'Only once\n', 'utf8');
    const syncDedup = resolveEnabledProjectRules(sharedHome, sharedParent);
    const asyncDedup = await resolveEnabledProjectRulesAsync(sharedHome, sharedParent);
    expect(asyncDedup).toEqual(syncDedup);
    expect(asyncDedup.summary.rules.map((r) => r.id)).toEqual(['global:only-once.md']);
  });

  it('enforces symlink guards in resolveEnabledProjectRulesAsync for dirs, modular files, and root files', async () => {
    const homeDir = makeTempDir('osmat-rules-sym-home-');
    const wsDir = makeTempDir('osmat-rules-sym-ws-');
    const outside = makeTempDir('osmat-rules-sym-out-');
    writeFileSync(join(outside, 'secret.md'), 'OUTSIDE_SECRET\n', 'utf8');

    // Linked root AGENTS.md and linked modular rule file must be rejected
    mkdirSync(join(wsDir, '.Osmat', 'rules'), { recursive: true });
    symlinkSync(join(outside, 'secret.md'), join(wsDir, 'AGENTS.md'));
    symlinkSync(join(outside, 'secret.md'), join(wsDir, '.Osmat', 'rules', 'leak.md'));
    writeFileSync(join(wsDir, '.Osmat', 'rules', 'safe.md'), 'SAFE_RULE\n', 'utf8');

    const res = await resolveEnabledProjectRulesAsync(homeDir, wsDir);
    expect(res.summary.rules.map((r) => r.id)).toEqual(['workspace:safe.md']);
    expect(res.content).toContain('SAFE_RULE');
    expect(res.content).not.toContain('OUTSIDE_SECRET');

    // Linked .Osmat directory must also be rejected
    const linkedWs = makeTempDir('osmat-rules-sym-ws2-');
    const outsideRules = join(outside, 'rules');
    mkdirSync(outsideRules, { recursive: true });
    writeFileSync(join(outsideRules, 'escape.md'), 'ESCAPED\n', 'utf8');
    symlinkSync(outside, join(linkedWs, '.Osmat'), process.platform === 'win32' ? 'junction' : 'dir');
    const linkedRes = await resolveEnabledProjectRulesAsync(homeDir, linkedWs);
    expect(linkedRes.summary.rules).toEqual([]);
  });

  it('caches results within the 2s TTL window and refreshes after TTL expiry or explicit invalidation', async () => {
    const homeDir = makeTempDir('osmat-rules-ttl-home-');
    const wsDir = makeTempDir('osmat-rules-ttl-ws-');
    const agentsFile = join(wsDir, 'AGENTS.md');
    writeFileSync(agentsFile, 'INITIAL_TTL_RULE\n', 'utf8');

    const nowSpy = vi.spyOn(Date, 'now');
    let fakeNow = 10_000;
    nowSpy.mockImplementation(() => fakeNow);

    try {
      const first = await resolveEnabledProjectRulesAsync(homeDir, wsDir);
      expect(first.content).toBe('INITIAL_TTL_RULE');

      // External disk edit within 2s TTL returns cached value
      writeFileSync(agentsFile, 'UPDATED_TTL_RULE\n', 'utf8');
      fakeNow += 1_000;
      const cached = await resolveEnabledProjectRulesAsync(homeDir, wsDir);
      expect(cached.content).toBe('INITIAL_TTL_RULE');

      // After 2s TTL expires, resolver re-reads fresh disk state
      fakeNow += 1_500;
      const refreshed = await resolveEnabledProjectRulesAsync(homeDir, wsDir);
      expect(refreshed.content).toBe('UPDATED_TTL_RULE');

      // Explicit invalidation bypasses TTL immediately
      writeFileSync(agentsFile, 'INVALIDATED_RULE\n', 'utf8');
      invalidateProjectRulesCache(homeDir, wsDir);
      const afterInvalidate = await resolveEnabledProjectRulesAsync(homeDir, wsDir);
      expect(afterInvalidate.content).toBe('INVALIDATED_RULE');
    } finally {
      nowSpy.mockRestore();
    }
  });

  it('coalesces concurrent calls onto one in-flight scan and isolates caller disconnects', async () => {
    const homeDir = makeTempDir('osmat-rules-flight-home-');
    const wsDir = makeTempDir('osmat-rules-flight-ws-');
    mkdirSync(join(wsDir, '.Osmat', 'rules'), { recursive: true });
    for (let i = 0; i < 12; i += 1) {
      writeFileSync(join(wsDir, '.Osmat', 'rules', `rule-${String(i).padStart(2, '0')}.md`), `Rule ${i}\n`, 'utf8');
    }

    // Launch concurrent callers; race caller 0 with an immediate abort while callers 1..7 await normally
    const p0 = resolveEnabledProjectRulesAsync(homeDir, wsDir);
    const others = Array.from({ length: 7 }, () => resolveEnabledProjectRulesAsync(homeDir, wsDir));

    const ac = new AbortController();
    const abortedCaller = Promise.race([
      p0,
      new Promise<never>((_resolve, reject) => {
        ac.signal.addEventListener('abort', () => reject(new Error('caller_aborted')), { once: true });
      }),
    ]);
    ac.abort();
    await expect(abortedCaller).rejects.toThrow('caller_aborted');

    const results = await Promise.all(others);
    const firstResult = results[0]!;
    expect(firstResult.summary.totalCount).toBe(12);
    for (const res of results) {
      // Exact same object reference confirms in-flight promise deduplication
      expect(res).toBe(firstResult);
    }
  });

  it('immediately invalidates async cache on createProjectRule, updateProjectRule, and deleteProjectRule (workspace and global)', async () => {
    const homeDir = makeTempDir('osmat-rules-mut-home-');
    const wsA = makeTempDir('osmat-rules-mut-wsa-');
    const wsB = makeTempDir('osmat-rules-mut-wsb-');

    // Warm cache for both workspaces
    expect((await resolveEnabledProjectRulesAsync(homeDir, wsA)).summary.totalCount).toBe(0);
    expect((await resolveEnabledProjectRulesAsync(homeDir, wsB)).summary.totalCount).toBe(0);

    // Create workspace rule in wsA -> immediately visible in wsA without waiting for TTL
    const createdWs = createProjectRule({
      osmatHomeDir: homeDir,
      workspaceRoot: wsA,
      scope: 'workspace',
      name: 'ws-only.md',
      content: 'WS_A_RULE',
    });
    expect(createdWs.ok).toBe(true);
    expect((await resolveEnabledProjectRulesAsync(homeDir, wsA)).content).toContain('WS_A_RULE');

    // Create global rule -> invalidates BOTH wsA and wsB caches immediately
    const createdGlobal = createProjectRule({
      osmatHomeDir: homeDir,
      scope: 'global',
      name: 'shared.md',
      content: 'GLOBAL_V1',
    });
    expect(createdGlobal.ok).toBe(true);
    expect((await resolveEnabledProjectRulesAsync(homeDir, wsA)).content).toContain('GLOBAL_V1');
    expect((await resolveEnabledProjectRulesAsync(homeDir, wsB)).content).toContain('GLOBAL_V1');

    // Update global rule -> immediately visible across workspaces
    const updatedGlobal = updateProjectRule({
      osmatHomeDir: homeDir,
      id: 'global:shared.md',
      content: 'GLOBAL_V2',
    });
    expect(updatedGlobal.ok).toBe(true);
    expect((await resolveEnabledProjectRulesAsync(homeDir, wsB)).content).toContain('GLOBAL_V2');

    // Delete global rule -> immediately removed across workspaces
    const deletedGlobal = deleteProjectRule({ osmatHomeDir: homeDir, id: 'global:shared.md' });
    expect(deletedGlobal.ok).toBe(true);
    expect((await resolveEnabledProjectRulesAsync(homeDir, wsB)).content).toBeUndefined();
  });

  it('refreshes memory, disk skills, and workspace rules asynchronously on ScopedAgentContext', async () => {
    const homeDir = makeTempDir('osmat-ctx-async-home-');
    const wsDir = makeTempDir('osmat-ctx-async-ws-');
    mkdirSync(join(homeDir, 'memory'), { recursive: true });
    mkdirSync(join(wsDir, '.Osmat', 'skills'), { recursive: true });
    writeFileSync(join(homeDir, 'memory', 'MEMORY.md'), 'Initial memory\n', 'utf8');
    writeFileSync(join(wsDir, 'AGENTS.md'), 'INITIAL_ASYNC_RULE\n', 'utf8');

    const ctx = bootstrapScopedAgentContext({ osmatHomeDir: homeDir, workspaceDir: wsDir });
    writeFileSync(join(homeDir, 'memory', 'MEMORY.md'), 'Updated async memory\n', 'utf8');
    writeFileSync(
      join(wsDir, '.Osmat', 'skills', 'async-skill.md'),
      '---\nid: async-skill\nname: Async Skill\nsummary: Loaded async\n---\nBody\n',
      'utf8',
    );
    updateProjectRule({
      osmatHomeDir: homeDir,
      workspaceRoot: wsDir,
      id: 'workspace-root:AGENTS.md',
      content: 'UPDATED_ASYNC_RULE\n',
    });

    const [reloadedMemory, , refreshedWs] = await Promise.all([
      ctx.reloadMemoryFromDiskAsync(),
      ctx.refreshDiskSkillsAsync(wsDir),
      ctx.refreshWorkspaceContextAsync(wsDir),
    ]);
    expect(reloadedMemory.serialize('MEMORY.md')).toContain('Updated async memory');
    expect(ctx.skillsRegistry.view('async-skill')?.source).toBe('project');
    expect(refreshedWs.agentsMdContent).toBe('UPDATED_ASYNC_RULE');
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
