import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { CompiledSystemPrompt, ModelDescriptor, OsmatDiyProfile, WireTurnRequest, WireTurnResult } from '@osmat/protocol';
import { analyzeTaskPrompt, routeTaskAndModel } from '@osmat/harness';
import { OsmatAcpServer } from '../src/acp-server.js';
import { createOsmatServer, type OsmatServerHandle } from '../src/index.js';
import { ProductStore } from '../src/product-store.js';
import { resolvePreviewPrompt } from '../src/prompt-preview.js';

/**
 * Behavioral regressions ensuring skill mutations skip no-op prompt cache invalidations
 * and in-run `skill_manage` calls never wipe active prompt caches or leak mutated `MEMORY.md`
 * across concurrent sessions, sibling branches, or ACP sessions.
 * Author: Tanner
 */

const JSON_HEADERS = { 'Content-Type': 'application/json' };

const CLAUDE_MODEL: ModelDescriptor = {
  id: 'anthropic/claude-opus-4-6',
  displayName: 'Claude Opus 4.6',
  provider: 'anthropic',
  tier: 'frontier',
  tierScore: 98,
  tierReasons: ['frontier'],
  contextWindow: 200_000,
  maxOutputTokens: 16_384,
  reasoning: true,
  supportedEfforts: ['low', 'medium', 'high'],
  preferredWireApi: 'anthropic-messages',
  modalities: { input: ['text', 'image'], output: ['text'] },
};

const DIY: OsmatDiyProfile = {
  profileName: 'SkillCacheTest',
  selfHostedSiteUrl: 'https://osmat.example.test',
  defaultExecutionPlane: 'hybrid-auto',
  defaultHarnessMode: 'auto',
  liveApiEndpoint: 'https://api.example.test',
  liveApiKey: 'test-key',
  compactionThresholdPct: 78,
  enableModelSelfCompaction: true,
  enableHashlineOnWeakModels: true,
  customSystemPreamble: '',
  tierOverrides: {},
  forcedGuards: [],
  enabledPlugins: [],
};

function parseSseData(body: string): Array<Record<string, unknown>> {
  return body
    .split('\n\n')
    .map((block) => block.split('\n').find((line) => line.startsWith('data:')))
    .filter((line): line is string => Boolean(line))
    .map((line) => JSON.parse(line.slice(5).trim()) as Record<string, unknown>);
}

function okTurn(req: WireTurnRequest, text: string, toolCalls: WireTurnResult['toolCalls'] = []): WireTurnResult {
  return {
    ok: true,
    protocolUsed: req.model.preferredWireApi,
    resolvedModel: req.model.id,
    resolvedProvider: req.model.provider,
    ttftMs: 2,
    thinking: '',
    text,
    toolCalls,
    usage: { inputTokens: 140, outputTokens: 25, cacheReadTokens: 90, cacheWriteTokens: 0, reported: true },
  };
}

describe('Skill mutation prompt cache preservation & enabled-metadata digest', () => {
  const tempDirs: string[] = [];
  let server: OsmatServerHandle | null = null;
  let acpServer: OsmatAcpServer | null = null;

  function makeTempDir(prefix: string): string {
    const dir = mkdtempSync(join(tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
  }

  afterEach(async () => {
    if (acpServer) {
      await acpServer.dispose();
      acpServer = null;
    }
    if (server) {
      await server.shutdown();
      server = null;
    }
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop()!;
      try { rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
    }
  });

  it('skips promptCache invalidation when disabled draft skills or non-metadata fields change, and invalidates only when enabled metadata changes', () => {
    const dataDir = makeTempDir('osmat-skill-digest-data-');
    const store = new ProductStore({ dataDir });
    try {
      store.memoryStore.add('MEMORY.md', 'EPOCH_1_MEMORY_FACT');
      const decision = routeTaskAndModel(CLAUDE_MODEL, analyzeTaskPrompt('Inspect repository'), DIY, 'pi-sovereign');
      const compileParams = () => ({
        model: CLAUDE_MODEL,
        decision,
        diy: DIY,
        conversationDate: '2026-12-29',
        capabilities: { platform: 'linux' as const, workspaceRoot: '/repo' },
        skills: store.listSkills({ skipSync: true }),
        memory: store.memoryStore.getState(),
      });

      const liveInitial = store.promptCache.getOrCompile('sess-live', compileParams());
      expect(liveInitial.fromCache).toBe(false);
      expect(liveInitial.prompt.systemBlocks[2]).toContain('EPOCH_1_MEMORY_FACT');

      const coldInitial = resolvePreviewPrompt({
        liveCache: store.promptCache,
        sessionId: 'sess-cold',
        compileParams: compileParams(),
      });
      expect(coldInitial.fromCache).toBe(false);

      // Mutate MEMORY.md mid-epoch
      store.memoryStore.add('MEMORY.md', 'MUTATED_MID_EPOCH_LEAK');

      // 1. Creating, patching, no-op toggling, and deleting a disabled draft skill must NOT evict any cache
      const createdDraft = store.createSkill({
        id: 'disabled-draft',
        name: 'Disabled Draft',
        summary: 'Draft summary',
        content: 'Draft body v1',
        enabled: false,
      });
      expect(createdDraft.ok).toBe(true);
      expect(store.patchSkill('disabled-draft', { name: 'Disabled Draft v2', summary: 'Updated draft', content: 'Draft body v2', autoLoad: true }).ok).toBe(true);
      expect(store.toggleSkill('disabled-draft', false).ok).toBe(true);
      expect(store.deleteSkill('disabled-draft').ok).toBe(true);

      const liveAfterDraft = store.promptCache.getOrCompile('sess-live', compileParams());
      expect(liveAfterDraft.fromCache).toBe(true);
      expect(liveAfterDraft.prompt.stablePrefixHash).toBe(liveInitial.prompt.stablePrefixHash);
      expect(liveAfterDraft.prompt.systemBlocks[2]).toContain('EPOCH_1_MEMORY_FACT');
      expect(liveAfterDraft.prompt.systemBlocks[2]).not.toContain('MUTATED_MID_EPOCH_LEAK');

      const coldAfterDraft = resolvePreviewPrompt({
        liveCache: store.promptCache,
        sessionId: 'sess-cold',
        compileParams: compileParams(),
      });
      expect(coldAfterDraft.fromCache).toBe(true);
      expect(coldAfterDraft.prompt.combinedText).not.toContain('MUTATED_MID_EPOCH_LEAK');

      // 2. Enabling a skill via settings invalidates because enabled metadata changed
      expect(store.createSkill({
        id: 'active-skill',
        name: 'Active Skill',
        summary: 'Initial summary',
        content: 'Body v1',
        enabled: true,
        autoLoad: false,
      }).ok).toBe(true);
      expect(store.promptCache.has('sess-live')).toBe(false);

      // Re-warm cache and verify no-op toggle on enabled skill does NOT evict promptCache or leak mutated memory
      const liveRewarmed = store.promptCache.getOrCompile('sess-live', compileParams());
      expect(liveRewarmed.fromCache).toBe(false);
      store.memoryStore.add('MEMORY.md', 'NOOP_TOGGLE_LEAK_SENTINEL');
      expect(store.toggleSkill('active-skill', true).ok).toBe(true);
      expect(store.promptCache.has('sess-live')).toBe(true);
      const liveAfterNoopToggle = store.promptCache.getOrCompile('sess-live', compileParams());
      expect(liveAfterNoopToggle.prompt.stablePrefixHash).toBe(liveRewarmed.prompt.stablePrefixHash);
      expect(liveAfterNoopToggle.prompt.systemBlocks[2]).not.toContain('NOOP_TOGGLE_LEAK_SENTINEL');

      // 3. Changing enabled skill summary invalidates cache
      expect(store.patchSkill('active-skill', { summary: 'Changed summary' }).ok).toBe(true);
      expect(store.promptCache.has('sess-live')).toBe(false);
    } finally {
      store.close();
    }
  });

  it('keeps Session B and sibling branch B cached with frozen MEMORY.md when Session A creates a disabled draft skill via in-run skill_manage', async () => {
    const dataDir = makeTempDir('osmat-inrun-draft-data-');
    const workspaceDir = makeTempDir('osmat-inrun-draft-ws-');

    let sessionASkillCreated = false;
    server = createOsmatServer({
      port: 0,
      dataDir,
      workspaceDir,
      skipAdbProbe: true,
      streamTurnOverride: async (req) => {
        if (req.sessionId === 'sess-a' && !sessionASkillCreated) {
          sessionASkillCreated = true;
          return okTurn(req, '', [{
            id: 'call_draft_skill',
            name: 'skill_manage',
            input: {
              action: 'create',
              id: 'session-a-draft',
              name: 'Session A Draft',
              summary: 'Disabled draft skill',
              content: '# Draft\nNot enabled yet.',
              enabled: false,
            },
          }]);
        }
        return okTurn(req, `Reply for ${req.sessionId}`);
      },
    });
    const { url } = await server.start(0, '127.0.0.1');

    server.productStore.mutateMemory({ action: 'add', target: 'MEMORY.md', content: 'EPOCH_1_FROZEN_FACT' });

    const runStream = async (payload: Record<string, unknown>) => {
      const res = await fetch(`${url}/v1/runs/stream`, {
        method: 'POST',
        headers: JSON_HEADERS,
        body: JSON.stringify({
          modelId: 'anthropic/claude-opus-4-6',
          strengthProfile: 'strong-pi',
          harnessMode: 'pi-sovereign',
          executionPlane: 'hybrid-auto',
          disableApprovals: true,
          ...payload,
        }),
      });
      expect(res.status).toBe(200);
      const events = parseSseData(await res.text());
      return events.find((e) => e.type === 'prompt_compiled') as { fromCache: boolean; prompt: CompiledSystemPrompt };
    };

    // Warm Session B Turn 1 and fork sibling branch B
    const b1 = await runStream({ sessionId: 'sess-b', prompt: 'Session B initial turn' });
    expect(b1.fromCache).toBe(false);
    expect(b1.prompt.systemBlocks[2]).toContain('EPOCH_1_FROZEN_FACT');
    const b1PrefixHash = b1.prompt.stablePrefixHash;
    const b1LeafId = server.productStore.getSession('sess-b')!.activeLeafId!;

    const branchB1 = await runStream({
      sessionId: 'sess-b',
      branchParentId: b1LeafId,
      modelId: 'openai/gpt-5.4',
      persistModel: false,
      prompt: 'Sibling branch B turn',
    });
    expect(branchB1.fromCache).toBe(false);
    const branchBPrefixHash = branchB1.prompt.stablePrefixHash;
    const branchBLeafId = server.productStore.getSession('sess-b')!.activeLeafId!;

    // Mutate MEMORY.md mid-epoch
    server.productStore.mutateMemory({ action: 'add', target: 'MEMORY.md', content: 'MID_EPOCH_LEAK_SENTINEL' });

    // Session A runs in-run skill_manage to create a disabled draft skill
    await runStream({ sessionId: 'sess-a', prompt: 'Create a disabled draft skill' });
    expect(server.productStore.getSkill('session-a-draft')?.enabled).toBe(false);

    // Session B follow-up on main branch must hit cache with identical prefixHash and zero MEMORY.md leakage
    const b2 = await runStream({ sessionId: 'sess-b', branchParentId: b1LeafId, prompt: 'Session B follow-up' });
    expect(b2.fromCache).toBe(true);
    expect(b2.prompt.stablePrefixHash).toBe(b1PrefixHash);
    expect(b2.prompt.systemBlocks[2]).toContain('EPOCH_1_FROZEN_FACT');
    expect(b2.prompt.systemBlocks[2]).not.toContain('MID_EPOCH_LEAK_SENTINEL');

    // Sibling branch B follow-up must also hit cache with identical prefixHash and zero MEMORY.md leakage
    const branchB2 = await runStream({
      sessionId: 'sess-b',
      branchParentId: branchBLeafId,
      modelId: 'openai/gpt-5.4',
      persistModel: false,
      prompt: 'Sibling branch B follow-up',
    });
    expect(branchB2.fromCache).toBe(true);
    expect(branchB2.prompt.stablePrefixHash).toBe(branchBPrefixHash);
    expect(branchB2.prompt.systemBlocks[2]).toContain('EPOCH_1_FROZEN_FACT');
    expect(branchB2.prompt.systemBlocks[2]).not.toContain('MID_EPOCH_LEAK_SENTINEL');
  });

  it('preserves Session B active epoch without MEMORY.md leakage during in-run enabled skill_manage, while new sessions and post-compaction epochs pick up the new skill', async () => {
    const dataDir = makeTempDir('osmat-inrun-enabled-data-');
    const workspaceDir = makeTempDir('osmat-inrun-enabled-ws-');

    let sessionASkillCreated = false;
    server = createOsmatServer({
      port: 0,
      dataDir,
      workspaceDir,
      skipAdbProbe: true,
      streamTurnOverride: async (req) => {
        if (req.sessionId === 'sess-a' && !sessionASkillCreated) {
          sessionASkillCreated = true;
          return okTurn(req, '', [{
            id: 'call_enabled_skill',
            name: 'skill_manage',
            input: {
              action: 'create',
              id: 'session-a-live-skill',
              name: 'Session A Live Skill',
              summary: 'Newly enabled skill from Session A',
              content: '# Live Skill\nFollow new steps.',
              enabled: true,
            },
          }]);
        }
        return okTurn(req, `Reply for ${req.sessionId}`);
      },
    });
    const { url } = await server.start(0, '127.0.0.1');

    server.productStore.mutateMemory({ action: 'add', target: 'MEMORY.md', content: 'EPOCH_1_B_MEMORY' });

    const runStream = async (sessionId: string, prompt: string) => {
      const res = await fetch(`${url}/v1/runs/stream`, {
        method: 'POST',
        headers: JSON_HEADERS,
        body: JSON.stringify({
          sessionId,
          modelId: 'anthropic/claude-opus-4-6',
          strengthProfile: 'strong-pi',
          harnessMode: 'pi-sovereign',
          executionPlane: 'hybrid-auto',
          disableApprovals: true,
          prompt,
        }),
      });
      expect(res.status).toBe(200);
      const events = parseSseData(await res.text());
      return events.find((e) => e.type === 'prompt_compiled') as { fromCache: boolean; prompt: CompiledSystemPrompt };
    };

    const b1 = await runStream('sess-b', 'Start Session B');
    expect(b1.fromCache).toBe(false);
    expect(b1.prompt.systemBlocks[2]).toContain('EPOCH_1_B_MEMORY');
    const b1PrefixHash = b1.prompt.stablePrefixHash;

    // Mutate MEMORY.md mid-epoch
    server.productStore.mutateMemory({ action: 'add', target: 'MEMORY.md', content: 'MID_EPOCH_B_LEAK' });

    // Session A creates an ENABLED skill via in-run skill_manage
    await runStream('sess-a', 'Create an enabled skill');
    expect(server.productStore.getSkill('session-a-live-skill')?.enabled).toBe(true);

    // Session B's cache entry must NOT have been evicted by invalidateAll()
    expect(server.productStore.promptCache.has('sess-b')).toBe(true);

    // Session B Turn 2 keeps stablePrefixHash and frozen MEMORY.md (zero mid-epoch leakage)
    const b2 = await runStream('sess-b', 'Continue Session B');
    expect(b2.prompt.stablePrefixHash).toBe(b1PrefixHash);
    expect(b2.prompt.cachePrefixPreserved).toBe(true);
    expect(b2.prompt.systemBlocks[2]).toContain('EPOCH_1_B_MEMORY');
    expect(b2.prompt.systemBlocks[2]).not.toContain('MID_EPOCH_B_LEAK');

    // New Session C picks up the newly enabled skill and latest MEMORY.md cleanly
    const c1 = await runStream('sess-c', 'Start Session C');
    expect(c1.fromCache).toBe(false);
    expect(c1.prompt.systemBlocks[2]).toContain('session-a-live-skill');
    expect(c1.prompt.systemBlocks[2]).toContain('MID_EPOCH_B_LEAK');

    // Post-compaction / explicit cache reset on Session B starts a fresh epoch with both
    expect(server.productStore.promptCache.invalidate('sess-b')).toBe(true);
    const b3 = await runStream('sess-b', 'Post-compaction Session B');
    expect(b3.fromCache).toBe(false);
    expect(b3.prompt.systemBlocks[2]).toContain('session-a-live-skill');
    expect(b3.prompt.systemBlocks[2]).toContain('MID_EPOCH_B_LEAK');
  });

  it('keeps ACP Session B active epoch frozen and prevents MEMORY.md leakage across in-run skill_manage in Session A', async () => {
    const dataDir = makeTempDir('osmat-acp-skill-cache-data-');
    const workspaceDir = makeTempDir('osmat-acp-skill-cache-ws-');

    const capturedBlocks = new Map<string, string[][]>();
    let createdDraft = false;
    let createdEnabled = false;

    acpServer = new OsmatAcpServer(DIY, {
      dataDir,
      streamTurn: async (req) => {
        const list = capturedBlocks.get(req.sessionId) ?? [];
        list.push([...req.systemBlocks]);
        capturedBlocks.set(req.sessionId, list);

        if (req.messages.some((m) => typeof m.content === 'string' && m.content.includes('CREATE_ACP_DRAFT')) && !createdDraft) {
          createdDraft = true;
          return okTurn(req, '', [{
            id: 'acp_call_draft',
            name: 'skill_manage',
            input: {
              action: 'create',
              id: 'acp-draft-skill',
              name: 'ACP Draft Skill',
              summary: 'Disabled ACP draft',
              content: '# ACP Draft\nDraft content.',
              enabled: false,
            },
          }]);
        }
        if (req.messages.some((m) => typeof m.content === 'string' && m.content.includes('CREATE_ACP_ENABLED')) && !createdEnabled) {
          createdEnabled = true;
          return okTurn(req, '', [{
            id: 'acp_call_enabled',
            name: 'skill_manage',
            input: {
              action: 'create',
              id: 'acp-live-skill',
              name: 'ACP Live Skill',
              summary: 'Enabled ACP skill',
              content: '# ACP Live\nLive content.',
              enabled: true,
            },
          }]);
        }
        return okTurn(req, 'ACP ok');
      },
    });

    const rpc = async (id: number, method: string, params: Record<string, unknown>) => {
      const lines = await acpServer!.handleRpcLine(JSON.stringify({ jsonrpc: '2.0', id, method, params }));
      const responseLine = lines.map((l) => JSON.parse(l) as { id?: number; result?: Record<string, unknown>; error?: unknown }).find((m) => m.id === id);
      expect(responseLine?.error).toBeUndefined();
      return responseLine!.result!;
    };

    const sessA = (await rpc(1, 'session/new', { cwd: workspaceDir, harnessMode: 'pi-sovereign' })).sessionId as string;
    const sessB = (await rpc(2, 'session/new', { cwd: workspaceDir, harnessMode: 'pi-sovereign' })).sessionId as string;

    // Seed MEMORY.md on disk before Session B Turn 1
    const memoryFile = acpServer.getSession(sessB)!.context.layout.memoryFile;
    mkdirSync(dirname(memoryFile), { recursive: true });
    writeFileSync(memoryFile, 'ACP_EPOCH_1_MEMORY\n', 'utf8');

    await rpc(3, 'session/prompt', { sessionId: sessB, prompt: 'Session B turn 1' });
    const bTurn1Blocks = capturedBlocks.get(sessB)![0]!;
    expect(bTurn1Blocks[2]).toContain('ACP_EPOCH_1_MEMORY');

    // Mutate MEMORY.md on disk mid-epoch
    writeFileSync(memoryFile, 'ACP_EPOCH_1_MEMORY\n§\nACP_MUTATED_LEAK\n', 'utf8');

    // Session A creates a disabled draft skill, then an enabled skill via skill_manage
    await rpc(4, 'session/prompt', { sessionId: sessA, prompt: 'CREATE_ACP_DRAFT' });
    await rpc(5, 'session/prompt', { sessionId: sessA, prompt: 'CREATE_ACP_ENABLED' });

    // Session B Turn 2 must keep its frozen MEMORY.md snapshot and identical stable+context prefix
    await rpc(6, 'session/prompt', { sessionId: sessB, prompt: 'Session B turn 2' });
    const bTurn2Blocks = capturedBlocks.get(sessB)![1]!;
    expect(bTurn2Blocks.slice(0, 2)).toEqual(bTurn1Blocks.slice(0, 2));
    expect(bTurn2Blocks[2]).toContain('ACP_EPOCH_1_MEMORY');
    expect(bTurn2Blocks[2]).not.toContain('ACP_MUTATED_LEAK');

    // New Session C picks up both the newly enabled ACP skill and latest MEMORY.md
    const sessC = (await rpc(7, 'session/new', { cwd: workspaceDir, harnessMode: 'pi-sovereign' })).sessionId as string;
    await rpc(8, 'session/prompt', { sessionId: sessC, prompt: 'Session C turn 1' });
    const cTurn1Blocks = capturedBlocks.get(sessC)![0]!;
    expect(cTurn1Blocks[2]).toContain('acp-live-skill');
    expect(cTurn1Blocks[2]).toContain('ACP_MUTATED_LEAK');
  });
});
