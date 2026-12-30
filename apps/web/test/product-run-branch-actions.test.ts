/**
 * Regressions for `useProductRunBranchActions` on legacy flat sessions in `server-hub` mode.
 * Verifies `editUserEntryAndRerun`, `regenerateFromEntry`, and `retryLastTurn` derive the
 * effective `branchParentId` via `resolveBranchParentIdForEntry` instead of sending `null`.
 * Author: Tanner
 */
import { describe, expect, it, vi } from 'vitest';

vi.mock('react', async (importOriginal) => {
  const actual = await importOriginal<typeof import('react')>();
  return {
    ...actual,
    useCallback: <T extends (...args: never[]) => unknown>(fn: T) => fn,
  };
});

import type {
  PersistentChatSession,
  SessionTreeEntry,
  WireDocumentAttachment,
  WireImageAttachment,
} from '@osmat/protocol';
import {
  useProductRunBranchActions,
  type SendPromptFn,
  type SendPromptOptions,
} from '../src/state/productRunBranchActions';

const NOW = '2026-12-26T00:00:00.000Z';

function mkEntry(
  id: string,
  parentId: string | null,
  kind: SessionTreeEntry['kind'],
  content: string,
): SessionTreeEntry {
  return { id, parentId, timestamp: NOW, kind, harnessMode: 'pi-sovereign', content };
}

function makeLegacyFlatSession(): PersistentChatSession {
  return {
    sessionId: 'sess_legacy_web',
    title: 'Legacy Flat Web',
    createdAt: NOW,
    updatedAt: NOW,
    pinned: false,
    archived: false,
    workspaceLabel: 'ws',
    modelId: 'anthropic/claude-opus-4-6',
    agentId: 'osmat',
    strengthProfile: 'strong-pi',
    harnessMode: 'pi-sovereign',
    executionPlane: 'desktop-hub',
    entries: [
      mkEntry('u1', null, 'user', 'Remember secret ALPHA-42'),
      mkEntry('a1', null, 'assistant', 'Saved ALPHA-42'),
      mkEntry('u2', null, 'user', 'Turn 2 prompt'),
      mkEntry('a2', null, 'assistant', 'Turn 2 reply'),
    ],
    todos: [],
  };
}

function createActions(session: PersistentChatSession, connectionMode: 'server-hub' | 'phone-direct-api' = 'server-hub') {
  const calls: Array<{ text?: string; sid?: string; opts?: SendPromptOptions }> = [];
  const sendPrompt: SendPromptFn = async (text, sid, opts) => {
    calls.push({ text, sid, opts });
    opts?.onAccepted?.();
    return true;
  };
  const actions = useProductRunBranchActions({
    connectionMode,
    activeSessionIdRef: { current: session.sessionId },
    sessionsRef: { current: [session] },
    streamingRunRef: { current: null },
    startingRunRef: { current: false },
    sendPromptRef: { current: sendPrompt },
    pushToast: vi.fn(),
  });
  return { actions, calls };
}

describe('useProductRunBranchActions on legacy flat sessions', () => {
  it('editUserEntryAndRerun resolves a1 for Turn 2 and null for Turn 1 in server-hub mode', async () => {
    const { actions, calls } = createActions(makeLegacyFlatSession(), 'server-hub');

    const okTurn2 = await actions.editUserEntryAndRerun('u2', 'Edited Turn 2 prompt');
    expect(okTurn2).toBe(true);
    expect(calls[0]?.text).toBe('Edited Turn 2 prompt');
    expect(calls[0]?.sid).toBe('sess_legacy_web');
    expect(calls[0]?.opts?.branchParentId).toBe('a1');

    const okTurn1 = await actions.editUserEntryAndRerun('u1', 'Edited Turn 1 prompt');
    expect(okTurn1).toBe(true);
    expect(calls[1]?.opts?.branchParentId).toBeNull();
  });

  it('regenerateFromEntry resolves a1 for Turn 2 assistant and null for Turn 1 assistant in server-hub mode', async () => {
    const { actions, calls } = createActions(makeLegacyFlatSession(), 'server-hub');

    const okTurn2 = await actions.regenerateFromEntry('a2', { modelId: 'openai/gpt-5' });
    expect(okTurn2).toBe(true);
    expect(calls[0]?.text).toBe('Turn 2 prompt');
    expect(calls[0]?.opts?.branchParentId).toBe('a1');
    expect(calls[0]?.opts?.modelId).toBe('openai/gpt-5');
    expect(calls[0]?.opts?.persistModel).toBe(false);

    const okTurn1 = await actions.regenerateFromEntry('a1');
    expect(okTurn1).toBe(true);
    expect(calls[1]?.text).toBe('Remember secret ALPHA-42');
    expect(calls[1]?.opts?.branchParentId).toBeNull();
  });

  it('retryLastTurn resolves a1 for Turn 2 in server-hub mode and uses truncateBeforeEntryId in direct mode', async () => {
    const serverHub = createActions(makeLegacyFlatSession(), 'server-hub');
    expect(await serverHub.actions.retryLastTurn()).toBe(true);
    expect(serverHub.calls[0]?.text).toBe('Turn 2 prompt');
    expect(serverHub.calls[0]?.opts?.branchParentId).toBe('a1');

    const direct = createActions(makeLegacyFlatSession(), 'phone-direct-api');
    expect(await direct.actions.retryLastTurn()).toBe(true);
    expect(direct.calls[0]?.opts?.truncateBeforeEntryId).toBe('u2');
    expect(direct.calls[0]?.opts?.branchParentId).toBeUndefined();
  });
});

describe('useProductRunBranchActions document forwarding', () => {
  const sampleImage: WireImageAttachment = {
    mediaType: 'image/png',
    dataBase64: 'aW1hZ2U=',
    name: 'diagram.png',
  };
  const sampleDocs: WireDocumentAttachment[] = [
    {
      mediaType: 'application/pdf',
      dataBase64: 'JVBERi0xLjQK',
      name: 'spec.pdf',
      extractedText: 'Spec summary',
    },
  ];

  function makeDocumentSession(documents?: WireDocumentAttachment[]): PersistentChatSession {
    const base = makeLegacyFlatSession();
    return {
      ...base,
      entries: [
        { ...mkEntry('u1', null, 'user', 'Turn 1 prompt'), images: [sampleImage], ...(documents !== undefined ? { documents } : {}) },
        mkEntry('a1', 'u1', 'assistant', 'Turn 1 reply'),
        { ...mkEntry('u2', 'a1', 'user', 'Turn 2 prompt'), images: [sampleImage], ...(documents !== undefined ? { documents } : {}) },
        mkEntry('a2', 'u2', 'assistant', 'Turn 2 reply'),
      ],
      activeLeafId: 'a2',
    };
  }

  for (const mode of ['server-hub', 'phone-direct-api'] as const) {
    it(`forwards exact documents alongside images in ${mode} mode`, async () => {
      const { actions, calls } = createActions(makeDocumentSession(sampleDocs), mode);

      expect(await actions.regenerateFromEntry('a2')).toBe(true);
      expect(calls[0]?.opts?.documents).toBe(sampleDocs);
      expect(calls[0]?.opts?.images).toEqual([sampleImage]);

      expect(await actions.editUserEntryAndRerun('u2', 'Edited Turn 2')).toBe(true);
      expect(calls[1]?.opts?.documents).toBe(sampleDocs);
      expect(calls[1]?.opts?.images).toEqual([sampleImage]);

      expect(await actions.retryLastTurn()).toBe(true);
      expect(calls[2]?.opts?.documents).toBe(sampleDocs);
      expect(calls[2]?.opts?.images).toEqual([sampleImage]);
    });

    it(`omits documents key when absent or empty in ${mode} mode`, async () => {
      for (const docs of [undefined, []] as Array<WireDocumentAttachment[] | undefined>) {
        const { actions, calls } = createActions(makeDocumentSession(docs), mode);

        expect(await actions.regenerateFromEntry('a2')).toBe(true);
        expect(Object.prototype.hasOwnProperty.call(calls[0]?.opts ?? {}, 'documents')).toBe(false);

        expect(await actions.editUserEntryAndRerun('u2', 'Edited Turn 2')).toBe(true);
        expect(Object.prototype.hasOwnProperty.call(calls[1]?.opts ?? {}, 'documents')).toBe(false);

        expect(await actions.retryLastTurn()).toBe(true);
        expect(Object.prototype.hasOwnProperty.call(calls[2]?.opts ?? {}, 'documents')).toBe(false);
      }
    });
  }
});
