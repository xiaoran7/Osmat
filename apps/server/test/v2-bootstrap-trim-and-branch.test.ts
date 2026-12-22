/**
 * Regression & integration tests for summary bootstrap blob trimming
 * and active-branch session fetching with compact siblingBranches metadata.
 * Author: Tanner
 */
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type {
  DeclarativeMemoryState,
  FileCheckpointRecord,
  PersistentChatSession,
  SkillDocument,
} from '@osmat/protocol';
import { createOsmatServer, type OsmatServerHandle } from '../src/index.js';
import { estimateTextTokens } from '../src/product-store-helpers.js';

const jsonHeaders = { 'Content-Type': 'application/json' };

describe('@osmat/server summary bootstrap trimming & active session branch sibling metadata', () => {
  const activeServers: OsmatServerHandle[] = [];
  const tempDirs: string[] = [];

  afterEach(async () => {
    while (activeServers.length > 0) await activeServers.pop()!.shutdown();
    while (tempDirs.length > 0) await rm(tempDirs.pop()!, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
  });

  async function makeDir(prefix: string): Promise<string> {
    const dir = await mkdtemp(join(tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
  }

  it('trims checkpoint diffPatch, skill content, and memory arrays in summary bootstrap while keeping full non-summary & lazy endpoints', async () => {
    const dataDir = await makeDir('osmat-trim-data-');
    const workspaceDir = await makeDir('osmat-trim-ws-');
    const targetFile = join(workspaceDir, 'demo.ts');
    await writeFile(targetFile, 'export const v = 1;\n', 'utf8');

    const srv = createOsmatServer({ port: 0, dataDir, workspaceDir, skipAdbProbe: true });
    activeServers.push(srv);
    const { url } = await srv.start(0, '127.0.0.1');

    // Seed memory entries
    srv.productStore.mutateMemory({ action: 'add', target: 'MEMORY.md', content: 'Repo uses strict TypeScript ESM modules and Vitest.' });
    srv.productStore.mutateMemory({ action: 'add', target: 'USER.md', content: 'Prefers concise Chinese engineering summaries.' });

    // Seed custom auto-load skill with large markdown body
    const longBody = 'Follow clean modular architecture.\n'.repeat(80) + '中文步骤说明与代码规范检查。'.repeat(20);
    const createdSkill = srv.productStore.createSkill({
      id: 'custom-large-skill',
      name: 'Large Custom Skill',
      category: 'custom',
      summary: 'Large custom skill for payload test',
      content: longBody,
      autoLoad: true,
      enabled: true,
    });
    expect(createdSkill.ok).toBe(true);

    // Seed session & checkpoint with large unified diffPatch
    const { session } = (await (await fetch(`${url}/v1/sessions`, {
      method: 'POST',
      headers: jsonHeaders,
      body: JSON.stringify({ title: 'Checkpoint Trim Test' }),
    })).json()) as { session: PersistentChatSession };

    const largePatch = '--- a/demo.ts\n+++ b/demo.ts\n@@ -1,1 +1,1 @@\n-export const v = 1;\n+export const v = 2;\n' + '+// line\n'.repeat(200);
    await writeFile(targetFile, 'export const v = 2;\n', 'utf8');
    srv.productStore.addCheckpoint({
      checkpointId: 'cp_large_1',
      sessionId: session.sessionId,
      workspacePath: workspaceDir,
      filePath: 'demo.ts',
      existedBefore: true,
      beforeContent: 'export const v = 1;\n',
      afterContent: 'export const v = 2;\n',
      additions: 201,
      deletions: 1,
      diffPatch: largePatch,
      createdAt: '2026-12-21T00:00:00.000Z',
      rolledBack: false,
    });

    const summaryRes = await fetch(`${url}/v1/product/bootstrap?includeArchived=1&summary=1&fast=1`);
    expect(summaryRes.status).toBe(200);
    const summaryText = await summaryRes.text();
    const summary = JSON.parse(summaryText) as {
      ok: boolean;
      memory: DeclarativeMemoryState;
      skills: SkillDocument[];
      checkpoints: FileCheckpointRecord[];
    };

    const fullRes = await fetch(`${url}/v1/product/bootstrap?includeArchived=1&fast=1`);
    expect(fullRes.status).toBe(200);
    const fullText = await fullRes.text();
    const full = JSON.parse(fullText) as {
      ok: boolean;
      memory: DeclarativeMemoryState;
      skills: SkillDocument[];
      checkpoints: FileCheckpointRecord[];
    };

    // Summary payload must be strictly smaller than full payload
    expect(summaryText.length).toBeLessThan(fullText.length);

    // Summary checkpoints omit diffPatch while retaining metadata
    expect(summary.checkpoints).toHaveLength(1);
    expect(summary.checkpoints[0]!.diffPatch).toBe('');
    expect(summary.checkpoints[0]!.additions).toBe(201);
    expect(summary.checkpoints[0]!.deletions).toBe(1);
    expect(full.checkpoints[0]!.diffPatch).toBe(largePatch);

    // Summary skills omit content and provide accurate precomputed contentTokenEstimate
    const summarySkill = summary.skills.find((s) => s.id === 'custom-large-skill')!;
    const fullSkill = full.skills.find((s) => s.id === 'custom-large-skill')!;
    expect(summarySkill.content).toBe('');
    expect(summarySkill.contentTokenEstimate).toBe(estimateTextTokens(longBody));
    expect(summary.skills.every((s) => s.content === '' && typeof s.contentTokenEstimate === 'number')).toBe(true);
    expect(fullSkill.content).toBe(longBody);

    // Summary memory omits private arrays while preserving counters
    expect(summary.memory.memoryEntries).toEqual([]);
    expect(summary.memory.userEntries).toEqual([]);
    expect(summary.memory.memoryChars).toBe(full.memory.memoryChars);
    expect(summary.memory.userChars).toBe(full.memory.userChars);
    expect(summary.memory.memoryLimit).toBe(full.memory.memoryLimit);
    expect(summary.memory.userLimit).toBe(full.memory.userLimit);
    expect(summary.memory.updatedAt).toBe(full.memory.updatedAt);
    expect(full.memory.memoryEntries.length).toBeGreaterThan(0);
    expect(full.memory.userEntries.length).toBeGreaterThan(0);

    // Lazy endpoints return full diffPatch and full skill.content, and rollback still succeeds
    const cpList = (await (await fetch(`${url}/v1/checkpoints?sessionId=${encodeURIComponent(session.sessionId)}`)).json()) as {
      ok: boolean;
      checkpoints: FileCheckpointRecord[];
    };
    expect(cpList.ok).toBe(true);
    expect(cpList.checkpoints[0]!.diffPatch).toBe(largePatch);

    const skillList = (await (await fetch(`${url}/v1/skills`)).json()) as {
      ok: boolean;
      skills: SkillDocument[];
    };
    expect(skillList.ok).toBe(true);
    expect(skillList.skills.find((s) => s.id === 'custom-large-skill')?.content).toBe(longBody);

    const rollbackRes = await fetch(`${url}/v1/checkpoints/cp_large_1/rollback`, { method: 'POST' });
    expect(rollbackRes.status).toBe(200);
    expect(await readFile(targetFile, 'utf8')).toBe('export const v = 1;\n');
  });

  it('returns only active-branch entries plus compact siblingBranches on ?branch=active and supports branch switching', async () => {
    const dataDir = await makeDir('osmat-branch-data-');
    const workspaceDir = await makeDir('osmat-branch-ws-');

    const srv = createOsmatServer({ port: 0, dataDir, workspaceDir, skipAdbProbe: true });
    activeServers.push(srv);
    const { url } = await srv.start(0, '127.0.0.1');

    const { session } = (await (await fetch(`${url}/v1/sessions`, {
      method: 'POST',
      headers: jsonHeaders,
      body: JSON.stringify({ title: 'Branched Session' }),
    })).json()) as { session: PersistentChatSession };

    srv.productStore.appendSessionEntries(session.sessionId, [
      { id: 'u1', parentId: null, timestamp: '2026-12-21T00:00:00Z', kind: 'user', harnessMode: 'pi-sovereign', content: 'First' },
      { id: 'a1', parentId: 'u1', timestamp: '2026-12-21T00:00:01Z', kind: 'assistant', harnessMode: 'pi-sovereign', content: 'Reply 1' },
      { id: 'u2a', parentId: 'a1', timestamp: '2026-12-21T00:00:02Z', kind: 'user', harnessMode: 'pi-sovereign', content: 'Branch A' },
      { id: 'a2a', parentId: 'u2a', timestamp: '2026-12-21T00:00:03Z', kind: 'assistant', harnessMode: 'pi-sovereign', content: 'Answer A' },
      { id: 'u2b', parentId: 'a1', timestamp: '2026-12-21T00:00:04Z', kind: 'user', harnessMode: 'pi-sovereign', content: 'Branch B' },
      { id: 'a2b', parentId: 'u2b', timestamp: '2026-12-21T00:00:05Z', kind: 'assistant', harnessMode: 'pi-sovereign', content: 'Answer B' },
    ]);

    // Active branch (defaults to latest leaf a2b)
    const active1 = (await (await fetch(`${url}/v1/sessions/${session.sessionId}?branch=active`)).json()) as {
      ok: boolean;
      session: PersistentChatSession;
    };
    expect(active1.ok).toBe(true);
    expect(active1.session.entries.map((e) => e.id)).toEqual(['u1', 'a1', 'u2b', 'a2b']);
    expect(active1.session.siblingBranches?.['u2b']).toEqual({
      index: 1,
      total: 2,
      prevLeafId: 'a2a',
      nextLeafId: null,
      siblings: [
        { entryId: 'u2a', leafId: 'a2a' },
        { entryId: 'u2b', leafId: 'a2b' },
      ],
    });
    expect(active1.session.siblingBranches?.['u2a']).toBeUndefined();

    // Switch activeLeafId to branch A via PATCH, then re-fetch ?branch=active
    const patchRes = await fetch(`${url}/v1/sessions/${session.sessionId}`, {
      method: 'PATCH',
      headers: jsonHeaders,
      body: JSON.stringify({ activeLeafId: 'a2a' }),
    });
    expect(patchRes.status).toBe(200);

    const active2 = (await (await fetch(`${url}/v1/sessions/${session.sessionId}?branch=active`)).json()) as {
      ok: boolean;
      session: PersistentChatSession;
    };
    expect(active2.session.entries.map((e) => e.id)).toEqual(['u1', 'a1', 'u2a', 'a2a']);
    expect(active2.session.siblingBranches?.['u2a']).toEqual({
      index: 0,
      total: 2,
      prevLeafId: null,
      nextLeafId: 'a2b',
      siblings: [
        { entryId: 'u2a', leafId: 'a2a' },
        { entryId: 'u2b', leafId: 'a2b' },
      ],
    });

    // Unfiltered GET /v1/sessions/:id still returns all entries across all branches
    const full = (await (await fetch(`${url}/v1/sessions/${session.sessionId}`)).json()) as {
      ok: boolean;
      session: PersistentChatSession;
    };
    expect(full.session.entries.map((e) => e.id)).toEqual(['u1', 'a1', 'u2a', 'a2a', 'u2b', 'a2b']);
    expect(full.session.siblingBranches).toBeUndefined();

    // Flat legacy session (all parentId: null, no activeLeafId) preserves all entries on ?branch=active
    const { session: legacy } = (await (await fetch(`${url}/v1/sessions`, {
      method: 'POST',
      headers: jsonHeaders,
      body: JSON.stringify({ title: 'Flat Legacy Session' }),
    })).json()) as { session: PersistentChatSession };
    srv.productStore.appendSessionEntries(legacy.sessionId, [
      { id: 'f1', parentId: null, timestamp: '2026-12-21T00:00:00Z', kind: 'user', harnessMode: 'pi-sovereign', content: 'Hi' },
      { id: 'f2', parentId: null, timestamp: '2026-12-21T00:00:01Z', kind: 'assistant', harnessMode: 'pi-sovereign', content: 'Hello' },
    ]);
    const legacyActive = (await (await fetch(`${url}/v1/sessions/${legacy.sessionId}?branch=active`)).json()) as {
      ok: boolean;
      session: PersistentChatSession;
    };
    expect(legacyActive.session.entries.map((e) => e.id)).toEqual(['f1', 'f2']);
    expect(legacyActive.session.siblingBranches).toEqual({});
  });
});
