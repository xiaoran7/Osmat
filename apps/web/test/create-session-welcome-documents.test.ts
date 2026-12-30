/**
 * Regression tests for `useProductSessionActions().createNewSession` welcome document migration.
 * Verifies WELCOME_ATTACHMENT_SCOPE documents migrate to the new session when no session is active,
 * and remain untouched when another session is active.
 * Author: Tanner
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { PersistentChatSession } from '@osmat/protocol';
import type { ComposerDocumentAttachment } from '../src/types/product';

const createProductSessionMock = vi.hoisted(() => vi.fn());

vi.mock('react', async (importOriginal) => {
  const actual = await importOriginal<typeof import('react')>();
  return {
    ...actual,
    useCallback: <T extends (...args: never[]) => unknown>(fn: T) => fn,
  };
});

vi.mock('../src/state/productApiClient', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/state/productApiClient')>();
  return {
    ...actual,
    createProductSession: (...args: unknown[]) => createProductSessionMock(...args),
  };
});

import { WELCOME_ATTACHMENT_SCOPE } from '../src/state/productSessionTree';
import { useProductSessionActions } from '../src/state/useProductSessionActions';

function makeSession(sessionId: string): PersistentChatSession {
  return {
    sessionId,
    title: '新建对话',
    pinned: false,
    archived: false,
    workspaceLabel: 'ws',
    modelId: 'm1',
    harnessMode: 'pi-sovereign',
    executionPlane: 'desktop-hub',
    createdAt: '2026-12-30T00:00:00.000Z',
    updatedAt: '2026-12-30T00:00:00.000Z',
    entries: [],
    todos: [],
  };
}

const sampleDoc: ComposerDocumentAttachment = {
  id: 'doc_welcome_1',
  name: 'brief.pdf',
  mediaType: 'application/pdf',
  dataBase64: 'JVBERi0xLjQK',
  sizeBytes: 128,
  extractedText: 'Brief content',
};

function setup(opts: {
  activeSessionId: string;
  initialDocs?: Record<string, ComposerDocumentAttachment[]>;
  omitDocumentParams?: boolean;
}) {
  const sessionsRef = { current: [] as PersistentChatSession[] };
  const activeSessionIdRef = { current: opts.activeSessionId };
  const documentsByScopeRef = { current: opts.initialDocs ?? {} };
  const setDocumentsByScope = vi.fn((updater: Record<string, ComposerDocumentAttachment[]> | ((prev: Record<string, ComposerDocumentAttachment[]>) => Record<string, ComposerDocumentAttachment[]>)) => {
    documentsByScopeRef.current = typeof updater === 'function' ? updater(documentsByScopeRef.current) : updater;
  });

  const actions = useProductSessionActions({
    connectionMode: 'server-hub',
    selectedWorkspacePath: '/repo',
    selectedAgentId: 'osmat',
    strengthProfile: 'balanced',
    selectedModelId: 'm1',
    effortLevel: 'medium',
    harnessMode: 'pi-sovereign',
    executionPlane: 'desktop-hub',
    sessionsRef,
    activeSessionIdRef,
    pendingRestoreSessionIdRef: { current: null },
    selectSessionSeqRef: { current: 0 },
    gatewayScopeSeqRef: { current: 1 },
    deletedSessionIdsRef: { current: new Set<string>() },
    quotesByScopeRef: { current: {} },
    imagesByScopeRef: { current: {} },
    ...(opts.omitDocumentParams ? {} : { documentsByScopeRef, setDocumentsByScope }),
    queuedBySessionRef: { current: {} },
    streamingRunRef: { current: null },
    runAbortRef: { current: null },
    manualAbortedRef: { current: false },
    runEpochRef: { current: 0 },
    activeRunSettledRef: { current: null },
    sendPromptRef: { current: async () => true },
    setSessions: (updater) => {
      sessionsRef.current = typeof updater === 'function' ? updater(sessionsRef.current) : updater;
    },
    setActiveSessionId: (id) => { activeSessionIdRef.current = id; },
    setPendingRestoreSessionId: () => {},
    setActivePageState: () => {},
    setDrawerOpen: () => {},
    setQuotesByScope: () => {},
    setImagesByScope: () => {},
    setQueuedBySession: () => {},
    clearSessionApproval: () => {},
    setLastRunAborted: () => {},
    setStreamingRun: () => {},
    clearQuotes: () => {},
    clearImageAttachments: () => {},
    pushToast: vi.fn(),
  });

  return { actions, documentsByScopeRef, setDocumentsByScope, activeSessionIdRef };
}

afterEach(() => {
  createProductSessionMock.mockReset();
});

describe('useProductSessionActions().createNewSession welcome document migration', () => {
  it('migrates WELCOME_ATTACHMENT_SCOPE documents to the created session when no session is active', async () => {
    createProductSessionMock.mockResolvedValueOnce(makeSession('sess_new_1'));
    const { actions, documentsByScopeRef, setDocumentsByScope } = setup({
      activeSessionId: '',
      initialDocs: {
        [WELCOME_ATTACHMENT_SCOPE]: [sampleDoc],
        sess_other: [{ ...sampleDoc, id: 'doc_other' }],
      },
    });

    const createdId = await actions.createNewSession();

    expect(createdId).toBe('sess_new_1');
    expect(setDocumentsByScope).toHaveBeenCalledTimes(1);
    expect(documentsByScopeRef.current[WELCOME_ATTACHMENT_SCOPE]).toBeUndefined();
    expect(documentsByScopeRef.current.sess_new_1).toEqual([sampleDoc]);
    expect(documentsByScopeRef.current.sess_other).toEqual([{ ...sampleDoc, id: 'doc_other' }]);
  });

  it('leaves WELCOME_ATTACHMENT_SCOPE documents untouched when another session is active', async () => {
    createProductSessionMock.mockResolvedValueOnce(makeSession('sess_new_2'));
    const { actions, documentsByScopeRef, setDocumentsByScope } = setup({
      activeSessionId: 'sess_existing',
      initialDocs: {
        [WELCOME_ATTACHMENT_SCOPE]: [sampleDoc],
      },
    });

    const createdId = await actions.createNewSession();

    expect(createdId).toBe('sess_new_2');
    expect(setDocumentsByScope).not.toHaveBeenCalled();
    expect(documentsByScopeRef.current[WELCOME_ATTACHMENT_SCOPE]).toEqual([sampleDoc]);
    expect(documentsByScopeRef.current.sess_new_2).toBeUndefined();
  });

  it('handles callers that omit optional documentsByScopeRef and setDocumentsByScope', async () => {
    createProductSessionMock.mockResolvedValueOnce(makeSession('sess_new_3'));
    const { actions } = setup({
      activeSessionId: '',
      omitDocumentParams: true,
    });

    expect(await actions.createNewSession()).toBe('sess_new_3');
  });
});
