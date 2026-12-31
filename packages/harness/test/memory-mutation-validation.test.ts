import { describe, expect, it, vi } from 'vitest';
import type { HarnessDecision, WorkspaceOperations } from '@osmat/protocol';
import {
  DeclarativeMemoryStore,
  SkillsRegistry,
  dispatchExtendedProductionTool,
  parseMemoryAction,
  parseMemoryMutationInput,
  parseMemoryTarget,
} from '../src/index.js';

const MOCK_DECISION: HarnessDecision = {
  requestedMode: 'pi-sovereign',
  resolvedMode: 'pi-sovereign',
  modelId: 'openai/gpt-5.4',
  tier: 'flagship',
  effort: 'medium',
  reasoningBudget: 0,
  enabledGuards: [],
  rationale: 'unit test',
};

const STUB_WORKSPACE = {} as WorkspaceOperations;

describe('shared strict memory action and target validation', () => {
  it('accepts only canonical actions and targets and rejects invalid or non-canonical values', () => {
    for (const action of ['read', 'add', 'patch', 'remove'] as const) {
      expect(parseMemoryAction(action)).toEqual({ ok: true, value: action });
    }
    for (const badAction of ['delete', 'update', 'append', 'edit', 'READ', '', '   ', null, undefined, 42]) {
      const res = parseMemoryAction(badAction);
      expect(res.ok).toBe(false);
      if (!res.ok) expect(res.error).toContain('read, add, patch, remove');
    }

    for (const target of ['MEMORY.md', 'USER.md'] as const) {
      expect(parseMemoryTarget(target)).toEqual({ ok: true, value: target });
    }
    for (const badTarget of ['PROJECT.md', 'user-profile.md', 'user.md', 'memory.md', '', '   ', null, undefined, 123]) {
      const res = parseMemoryTarget(badTarget);
      expect(res.ok).toBe(false);
      if (!res.ok) expect(res.error).toContain('MEMORY.md, USER.md');
    }

    expect(parseMemoryMutationInput('add', 'USER.md')).toEqual({ ok: true, action: 'add', target: 'USER.md' });
    expect(parseMemoryMutationInput('delete', 'MEMORY.md').ok).toBe(false);
    expect(parseMemoryMutationInput('add', 'user.md').ok).toBe(false);
  });

  it('DeclarativeMemoryStore.mutate fails closed on invalid action or target without mutating or deleting entries', () => {
    const store = new DeclarativeMemoryStore({
      memoryEntries: ['Deploy uses pnpm'],
      userEntries: ['Prefers concise diffs'],
    });
    const before = store.getState();

    for (const badAction of ['delete', 'update', 'append', '']) {
      const res = store.mutate({
        action: badAction as 'read',
        target: 'MEMORY.md',
        content: 'Deploy uses pnpm',
        oldText: 'Deploy uses pnpm',
      });
      expect(res.ok).toBe(false);
      expect(res.error).toContain('read, add, patch, remove');
      expect(res.entries).toEqual([]);
      expect(store.getState().memoryEntries).toEqual(before.memoryEntries);
      expect(store.getState().userEntries).toEqual(before.userEntries);
    }

    for (const badTarget of ['PROJECT.md', 'user-profile.md', 'user.md', '']) {
      const res = store.mutate({
        action: 'add',
        target: badTarget as 'MEMORY.md',
        content: 'Should never be stored',
      });
      expect(res.ok).toBe(false);
      expect(res.error).toContain('MEMORY.md, USER.md');
      expect(res.entries).toEqual([]);
      expect(store.getState().memoryEntries).toEqual(before.memoryEntries);
      expect(store.getState().userEntries).toEqual(before.userEntries);
    }

    // Valid remove still works explicitly
    const removed = store.mutate({ action: 'remove', target: 'MEMORY.md', oldText: 'Deploy uses pnpm' });
    expect(removed.ok).toBe(true);
    expect(removed.action).toBe('remove');
    expect(store.getState().memoryEntries).toEqual([]);
  });

  it('memory_manage fails closed with toolStatus failed, isError true, no onMemoryMutated call, and no entries leak', async () => {
    const memoryStore = new DeclarativeMemoryStore({
      memoryEntries: ['Confidential architecture note'],
      userEntries: ['User prefers Chinese'],
    });
    const skillsRegistry = new SkillsRegistry();
    const onMemoryMutated = vi.fn();

    const invoke = (input: Record<string, unknown>) =>
      dispatchExtendedProductionTool({
        call: { id: 'tc-mem', name: 'memory_manage', input },
        decision: MOCK_DECISION,
        workspace: STUB_WORKSPACE,
        memoryStore,
        skillsRegistry,
        hostHandlers: { onMemoryMutated },
      });

    for (const badAction of ['delete', 'update', 'append', '']) {
      const out = await invoke({ action: badAction, target: 'MEMORY.md', oldText: 'Confidential architecture note' });
      expect(out).not.toBeNull();
      expect(out!.toolStatus).toBe('failed');
      expect(out!.isError).toBe(true);
      const body = JSON.parse(out!.content) as Record<string, unknown>;
      expect(body.ok).toBe(false);
      expect(typeof body.error).toBe('string');
      expect(body.error).toContain('read, add, patch, remove');
      expect(body.entries).toBeUndefined();
      expect(out!.content).not.toContain('Confidential architecture note');
    }

    for (const badTarget of ['PROJECT.md', 'user-profile.md', 'user.md', '']) {
      const out = await invoke({ action: 'add', target: badTarget, content: 'Should never be written' });
      expect(out).not.toBeNull();
      expect(out!.toolStatus).toBe('failed');
      expect(out!.isError).toBe(true);
      const body = JSON.parse(out!.content) as Record<string, unknown>;
      expect(body.ok).toBe(false);
      expect(body.error).toContain('MEMORY.md, USER.md');
      expect(body.entries).toBeUndefined();
    }

    expect(onMemoryMutated).not.toHaveBeenCalled();
    expect(memoryStore.getState().memoryEntries).toEqual(['Confidential architecture note']);
    expect(memoryStore.getState().userEntries).toEqual(['User prefers Chinese']);

    // Valid read & add still succeed
    const validAdd = await invoke({ action: 'add', target: 'USER.md', content: 'Uses Vitest' });
    expect(validAdd!.toolStatus).toBe('completed');
    expect(validAdd!.isError).toBe(false);
    expect(onMemoryMutated).toHaveBeenCalledTimes(1);
    expect(memoryStore.getState().userEntries).toContain('Uses Vitest');
  });
});
