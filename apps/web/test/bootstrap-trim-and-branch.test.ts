/**
 * Regression tests for trimmed summary bootstrap, ComposerContextRing token parity,
 * active-branch session fetching, and lazy checkpoint/skill hydration.
 * Author: Tanner
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { FileCheckpointRecord, PersistentChatSession, SkillDocument } from '@osmat/protocol';
import { computeContextUsageBreakdown } from '../src/components/ComposerContextRing';
import {
  fetchProductBootstrap,
  fetchProductCheckpoints,
  fetchProductSession,
  fetchProductSkills,
} from '../src/state/productApiClient';
import {
  mergeBootstrapSessionsPreservingEntries,
  mergeCheckpointsPreservingDiffs,
  mergeFetchedCheckpoints,
  mergeSkillsPreservingContent,
} from '../src/state/useProductStoreAux';
import type { OsmatProductStore } from '../src/types/product';

function estimateSkillTokens(text: string): number {
  let cjk = 0;
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (code >= 0x4e00 && code <= 0x9fff) cjk += 1;
  }
  return Math.ceil(cjk * 0.72 + (text.length - cjk) / 3.8);
}

describe('Summary bootstrap trimming & active session branch client regressions', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('ComposerContextRing computes identical memory, skill, and active-branch message tokens before and after trimming', () => {
    const skillBody = 'Always verify changes with targeted unit tests.\n中文上下文预算估算测试。'.repeat(12);
    const fullSkills: SkillDocument[] = [
      {
        id: 'sk_auto',
        name: 'Auto Skill',
        category: 'custom',
        summary: 'Auto-loaded skill',
        enabled: true,
        autoLoad: true,
        builtin: false,
        requiresTools: [],
        content: skillBody,
        scanStatus: 'clean',
        scanFindings: [],
        updatedAt: '2026-12-21T00:00:00Z',
      },
    ];
    const trimmedSkills: SkillDocument[] = [
      {
        ...fullSkills[0]!,
        content: '',
        contentTokenEstimate: estimateSkillTokens(skillBody),
      },
    ];

    const fullEntries: PersistentChatSession['entries'] = [
      { id: 'u1', parentId: null, timestamp: '2026-12-21T00:00:00Z', kind: 'user', harnessMode: 'pi-sovereign', content: 'Question 1' },
      { id: 'a1', parentId: 'u1', timestamp: '2026-12-21T00:00:01Z', kind: 'assistant', harnessMode: 'pi-sovereign', content: 'Answer 1' },
      { id: 'u2a', parentId: 'a1', timestamp: '2026-12-21T00:00:02Z', kind: 'user', harnessMode: 'pi-sovereign', content: 'Inactive branch prompt with lots of text '.repeat(40) },
      { id: 'a2a', parentId: 'u2a', timestamp: '2026-12-21T00:00:03Z', kind: 'assistant', harnessMode: 'pi-sovereign', content: 'Inactive branch reply '.repeat(40) },
      { id: 'u2b', parentId: 'a1', timestamp: '2026-12-21T00:00:04Z', kind: 'user', harnessMode: 'pi-sovereign', content: 'Active branch prompt' },
      { id: 'a2b', parentId: 'u2b', timestamp: '2026-12-21T00:00:05Z', kind: 'assistant', harnessMode: 'pi-sovereign', content: 'Active branch reply' },
    ];
    const activeBranchEntries = fullEntries.filter((e) => ['u1', 'a1', 'u2b', 'a2b'].includes(e.id));

    const baseStore = {
      selectedModelId: 'test-model',
      models: [{ id: 'test-model', displayName: 'Test Model', contextWindow: 128_000 }],
      compiledPrompt: null,
      quotes: [],
      streamingRun: null,
    } as unknown as OsmatProductStore;

    const beforeUsage = computeContextUsageBreakdown({
      ...baseStore,
      memory: {
        memoryEntries: ['Entry A', 'Entry B'],
        userEntries: ['User pref'],
        memoryChars: 420,
        memoryLimit: 2200,
        userChars: 180,
        userLimit: 1375,
        updatedAt: '2026-12-21T00:00:00Z',
      },
      skills: fullSkills,
      activeSession: {
        sessionId: 's1',
        title: 'Test',
        pinned: false,
        archived: false,
        workspaceLabel: 'ws',
        modelId: 'test-model',
        harnessMode: 'pi-sovereign',
        executionPlane: 'cloud-hub',
        createdAt: '2026-12-21T00:00:00Z',
        updatedAt: '2026-12-21T00:00:05Z',
        entries: fullEntries,
        todos: [],
        activeLeafId: 'a2b',
      },
    });

    const afterUsage = computeContextUsageBreakdown({
      ...baseStore,
      memory: {
        memoryEntries: [],
        userEntries: [],
        memoryChars: 420,
        memoryLimit: 2200,
        userChars: 180,
        userLimit: 1375,
        updatedAt: '2026-12-21T00:00:00Z',
      },
      skills: trimmedSkills,
      activeSession: {
        sessionId: 's1',
        title: 'Test',
        pinned: false,
        archived: false,
        workspaceLabel: 'ws',
        modelId: 'test-model',
        harnessMode: 'pi-sovereign',
        executionPlane: 'cloud-hub',
        createdAt: '2026-12-21T00:00:00Z',
        updatedAt: '2026-12-21T00:00:05Z',
        entries: activeBranchEntries,
        todos: [],
        activeLeafId: 'a2b',
      },
    });

    expect(afterUsage.usedTokens).toBe(beforeUsage.usedTokens);
    expect(afterUsage.segments).toEqual(beforeUsage.segments);
  });

  it('requests ?branch=active in fetchProductSession and calls /v1/checkpoints & /v1/skills in server-hub mode', async () => {
    const requestedUrls: string[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        requestedUrls.push(url);
        if (url.includes('/v1/product/bootstrap')) {
          return new Response(
            JSON.stringify({
              ok: true,
              version: '2.10.5',
              sessions: [],
              memory: { memoryEntries: [], userEntries: [], memoryChars: 0, memoryLimit: 2200, userChars: 0, userLimit: 1375, updatedAt: '' },
              skills: [],
              checkpoints: [],
              settings: {},
              hostCapabilities: { platform: 'linux', workspaceRoot: '/tmp' },
              models: [],
              magpieConnected: false,
              agents: [],
              workspaces: [],
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          );
        }
        if (url.includes('/v1/sessions/sess_1?branch=active')) {
          return new Response(
            JSON.stringify({
              ok: true,
              session: {
                sessionId: 'sess_1',
                title: 'Branched',
                pinned: false,
                archived: false,
                workspaceLabel: '',
                modelId: 'm1',
                harnessMode: 'auto',
                executionPlane: 'cloud-hub',
                createdAt: '',
                updatedAt: '',
                entries: [{ id: 'u1', parentId: null, timestamp: '', kind: 'user', harnessMode: 'auto', content: 'hi' }],
                todos: [],
                siblingBranches: {
                  u1: { index: 0, total: 2, prevLeafId: null, nextLeafId: 'u2', siblings: [{ entryId: 'u1', leafId: 'u1' }, { entryId: 'u2', leafId: 'u2' }] },
                },
              },
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          );
        }
        if (url.includes('/v1/checkpoints')) {
          return new Response(
            JSON.stringify({
              ok: true,
              checkpoints: [
                {
                  checkpointId: 'cp1',
                  sessionId: 'sess_1',
                  filePath: 'a.ts',
                  existedBefore: true,
                  beforeContent: '',
                  afterContent: '',
                  additions: 1,
                  deletions: 1,
                  diffPatch: '@@ -1 +1 @@\n-a\n+b',
                  createdAt: '',
                  rolledBack: false,
                },
              ],
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          );
        }
        if (url.includes('/v1/skills')) {
          return new Response(
            JSON.stringify({
              ok: true,
              skills: [
                {
                  id: 'sk1',
                  name: 'Skill 1',
                  category: 'custom',
                  summary: 'S1',
                  enabled: true,
                  autoLoad: false,
                  builtin: false,
                  requiresTools: [],
                  content: 'Full markdown instructions',
                  scanStatus: 'clean',
                  scanFindings: [],
                  updatedAt: '',
                },
              ],
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          );
        }
        return new Response(JSON.stringify({ ok: false }), { status: 404 });
      }),
    );

    const boot = await fetchProductBootstrap();
    expect(boot.connectionMode).toBe('server-hub');

    const session = await fetchProductSession('sess_1');
    expect(session?.siblingBranches?.['u1']?.total).toBe(2);
    expect(requestedUrls.some((u) => u.endsWith('/v1/sessions/sess_1?branch=active'))).toBe(true);

    const cps = await fetchProductCheckpoints('sess_1');
    expect(cps?.[0]?.diffPatch).toContain('+b');
    expect(requestedUrls.some((u) => u.endsWith('/v1/checkpoints?sessionId=sess_1'))).toBe(true);

    const skills = await fetchProductSkills();
    expect(skills?.[0]?.content).toBe('Full markdown instructions');
    expect(requestedUrls.some((u) => u.endsWith('/v1/skills'))).toBe(true);
  });

  it('preserves siblingBranches, hydrated checkpoint diffs, and hydrated skill content across summary refreshes', () => {
    const hydratedSession: PersistentChatSession = {
      sessionId: 's1',
      title: 'T',
      pinned: false,
      archived: false,
      workspaceLabel: '',
      modelId: 'm',
      harnessMode: 'auto',
      executionPlane: 'cloud-hub',
      createdAt: '',
      updatedAt: '2026-12-21T00:00:01Z',
      entries: [{ id: 'u1', parentId: null, timestamp: '', kind: 'user', harnessMode: 'auto', content: 'hi' }],
      todos: [],
      siblingBranches: {
        u1: { index: 1, total: 2, prevLeafId: 'u0', nextLeafId: null, siblings: [{ entryId: 'u0', leafId: 'u0' }, { entryId: 'u1', leafId: 'u1' }] },
      },
    };
    const summarySession: PersistentChatSession = { ...hydratedSession, entries: [], siblingBranches: undefined };
    const mergedSessions = mergeBootstrapSessionsPreservingEntries([hydratedSession], [summarySession]);
    expect(mergedSessions[0]?.entries).toHaveLength(1);
    expect(mergedSessions[0]?.siblingBranches?.['u1']?.prevLeafId).toBe('u0');

    const cpHydrated: FileCheckpointRecord = {
      checkpointId: 'cp1',
      sessionId: 's1',
      filePath: 'a.ts',
      existedBefore: true,
      beforeContent: '',
      afterContent: '',
      additions: 1,
      deletions: 0,
      diffPatch: '+hello',
      createdAt: '',
      rolledBack: false,
    };
    const cpSummary: FileCheckpointRecord = { ...cpHydrated, diffPatch: '' };
    expect(mergeCheckpointsPreservingDiffs([cpHydrated], [cpSummary])[0]?.diffPatch).toBe('+hello');

    const cpOther: FileCheckpointRecord = { ...cpSummary, checkpointId: 'cp2', sessionId: 's2' };
    const mergedFetched = mergeFetchedCheckpoints([cpSummary, cpOther], [cpHydrated], 's1');
    expect(mergedFetched.find((c) => c.checkpointId === 'cp1')?.diffPatch).toBe('+hello');
    expect(mergedFetched.find((c) => c.checkpointId === 'cp2')?.diffPatch).toBe('');

    const skHydrated: SkillDocument = {
      id: 'sk1',
      name: 'S1',
      category: 'custom',
      summary: 'S1',
      enabled: true,
      autoLoad: false,
      builtin: false,
      requiresTools: [],
      content: 'full body',
      scanStatus: 'clean',
      scanFindings: [],
      updatedAt: '2026-12-21T00:00:00Z',
    };
    const skSummarySame: SkillDocument = { ...skHydrated, content: '', contentTokenEstimate: 3 };
    const skSummaryNewer: SkillDocument = { ...skHydrated, content: '', updatedAt: '2026-12-21T01:00:00Z', contentTokenEstimate: 5 };
    expect(mergeSkillsPreservingContent([skHydrated], [skSummarySame])[0]?.content).toBe('full body');
    expect(mergeSkillsPreservingContent([skHydrated], [skSummaryNewer])[0]?.content).toBe('');
  });
});
