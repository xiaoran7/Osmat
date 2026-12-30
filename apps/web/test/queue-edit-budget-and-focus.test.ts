import { createElement, type ReactElement, type ReactNode } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  MAX_DOCUMENT_FILE_BYTES,
  MAX_DOCUMENT_TOTAL_BYTES,
  MAX_IMAGE_FILE_BYTES,
  MAX_IMAGE_TOTAL_BYTES,
  MAX_REMOTE_ATTACHMENT_BYTES,
} from '@osmat/protocol';
import {
  REMOTE_ATTACHMENT_TOO_LARGE_EN,
  REMOTE_PAYLOAD_TOO_LARGE_EN,
  REMOTE_PAYLOAD_TOO_LARGE_ZH,
} from '../src/lib/composerSubmitPreflight';
import {
  focusAfterQueueEdit,
  focusComposerTextarea,
  isWithinLocalDocumentBudget,
  validateLocalAttachmentBudget,
  validateRemoteQueuedEditBudget,
} from '../src/lib/composerQueueEdit';
import type { RemoteSessionInfo } from '../src/lib/agenthubRemoteClient';
import type { AgentHubComposerDockProps } from '../src/components/AgentHubComposerDock';
import type { AgentHubComposerProps } from '../src/components/AgentHubComposer';
import type { RemoteQueueEntry } from '../src/state/useRemotePromptQueue';
import { MESSAGES } from '../src/i18n/messages';
import type { OsmatProductStore } from '../src/types/product';

const MiB = 1024 * 1024;

function fakeBase64ForBytes(bytes: number): string {
  return 'A'.repeat(Math.ceil(bytes / 3) * 4);
}

function findElement(
  node: ReactNode,
  predicate: (el: ReactElement<Record<string, unknown>>) => boolean,
): ReactElement<Record<string, unknown>> | null {
  if (!node || typeof node !== 'object') return null;
  if (Array.isArray(node)) {
    for (const child of node) {
      const hit = findElement(child, predicate);
      if (hit) return hit;
    }
    return null;
  }
  const el = node as ReactElement<Record<string, unknown>>;
  if (predicate(el)) return el;
  return findElement(el.props?.children as ReactNode, predicate);
}

const baseRemoteSession: RemoteSessionInfo = {
  hubSessionId: 'hub-budget-1',
  runnerId: 'pc-budget-1',
  title: 'Budget Session',
  agent: 'codex',
  workspacePath: '/repo',
  executionState: 'idle',
  controlConnected: true,
  hostGeneration: 'gen-1',
  online: true,
  currentTurnId: null,
  bindingStateAtMs: 1000,
};

function createDockProps(overrides: Partial<AgentHubComposerDockProps> = {}): AgentHubComposerDockProps {
  return {
    startingTurn: false,
    controlPhase: 'controlling',
    queue: {
      items: [] as RemoteQueueEntry[],
      busy: false,
      attachments: [],
      setAttachments: vi.fn(),
      migrateAttachments: vi.fn(),
      enqueue: vi.fn(async () => true),
      remove: vi.fn(async () => true),
      steer: vi.fn(async () => true),
    },
    sendSessionCommand: vi.fn(async () => true),
    pushToast: vi.fn(),
    session: baseRemoteSession,
    sessionScopeKey: 'ah:pc-budget-1::hub-budget-1',
    runnerLabel: 'pc-budget-1',
    modelOptions: [],
    codexGoal: false,
    canSendGoalNow: false,
    isMobile: false,
    isEn: true,
    isRemoteRunning: false,
    cmdBusy: false,
    controlPending: false,
    browserOnline: true,
    canDeliverNow: true,
    canEnqueuePrompt: true,
    canSteer: false,
    syncDrafts: false,
    onDispatchPayload: vi.fn(async () => true),
    ...overrides,
  };
}

afterEach(() => {
  vi.doUnmock('react');
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.resetModules();
});

describe('Local & remote attachment budget pre-check helpers', () => {
  it('enforces per-file (10 MiB) and total (20 MiB) PDF limits in isWithinLocalDocumentBudget', () => {
    expect(isWithinLocalDocumentBudget([])).toBe(true);
    expect(isWithinLocalDocumentBudget([{ sizeBytes: MAX_DOCUMENT_FILE_BYTES }])).toBe(true);
    expect(
      isWithinLocalDocumentBudget([
        { sizeBytes: MAX_DOCUMENT_FILE_BYTES },
        { sizeBytes: MAX_DOCUMENT_FILE_BYTES },
      ]),
    ).toBe(true);
    expect(isWithinLocalDocumentBudget([{ sizeBytes: MAX_DOCUMENT_FILE_BYTES + 1 }])).toBe(false);
    expect(
      isWithinLocalDocumentBudget([
        { sizeBytes: 10 * MiB },
        { sizeBytes: 10 * MiB },
        { sizeBytes: 1 },
      ]),
    ).toBe(false);
  });

  it('returns localized error messages from validateLocalAttachmentBudget', () => {
    expect(validateLocalAttachmentBudget([{ sizeBytes: 2 * MiB }], [{ sizeBytes: 5 * MiB }], true)).toBeNull();
    expect(validateLocalAttachmentBudget([{ sizeBytes: MAX_IMAGE_FILE_BYTES + 1 }], [], true)).toContain('5 MiB');
    expect(validateLocalAttachmentBudget([{ sizeBytes: MAX_IMAGE_TOTAL_BYTES + 1 }], [], false)).toContain('20 MiB');
    expect(validateLocalAttachmentBudget([], [{ sizeBytes: 11 * MiB }], true)).toContain('10 MiB');
    expect(
      validateLocalAttachmentBudget([], [{ sizeBytes: 10 * MiB }, { sizeBytes: 10 * MiB + 1 }], false),
    ).toContain('PDF');
  });

  it('blocks per-file > 6 MiB and merged envelope > 10 MiB in validateRemoteQueuedEditBudget', () => {
    const validFourMiB = {
      name: 'a.png',
      media_type: 'image/png',
      encoding: 'base64' as const,
      data: fakeBase64ForBytes(4 * MiB),
    };
    const oversizedSingle = {
      name: 'huge.png',
      media_type: 'image/png',
      encoding: 'base64' as const,
      data: fakeBase64ForBytes(MAX_REMOTE_ATTACHMENT_BYTES + 1024),
    };

    expect(
      validateRemoteQueuedEditBudget({
        hubSessionId: 'hub-1',
        currentDraft: 'hello',
        queuedText: 'world',
        existingAttachments: [validFourMiB],
        queuedAttachments: [],
        isEn: true,
      }),
    ).toBeNull();

    expect(
      validateRemoteQueuedEditBudget({
        hubSessionId: 'hub-1',
        currentDraft: '',
        queuedText: 'queued',
        existingAttachments: [],
        queuedAttachments: [oversizedSingle],
        isEn: true,
      }),
    ).toBe(REMOTE_ATTACHMENT_TOO_LARGE_EN);

    // Two 4 MiB raw images expand to ~10.67 MiB in base64 JSON envelope (> 10 MiB limit)
    expect(
      validateRemoteQueuedEditBudget({
        hubSessionId: 'hub-1',
        currentDraft: 'draft',
        queuedText: 'queued',
        existingAttachments: [validFourMiB],
        queuedAttachments: [{ ...validFourMiB, name: 'b.png' }],
        isEn: true,
      }),
    ).toBe(REMOTE_PAYLOAD_TOO_LARGE_EN);

    expect(
      validateRemoteQueuedEditBudget({
        hubSessionId: 'hub-1',
        currentDraft: 'draft',
        queuedText: 'queued',
        existingAttachments: [validFourMiB],
        queuedAttachments: [{ ...validFourMiB, name: 'b.png' }],
        isEn: false,
      }),
    ).toBe(REMOTE_PAYLOAD_TOO_LARGE_ZH);
  });
});

describe('useProductStore.editQueuedPrompt preserves queued items on budget overflow', () => {
  async function mountLocalStore() {
    vi.resetModules();
    const states: unknown[] = [];
    const refs: Array<{ current: unknown }> = [];
    let stateIdx = 0;
    let refIdx = 0;

    const storage = new Map<string, string>();
    vi.stubGlobal('window', {
      location: { origin: 'http://127.0.0.1:4390', href: 'http://127.0.0.1:4390/', search: '', hash: '' },
      matchMedia: () => ({ matches: false }),
      localStorage: {
        getItem: (k: string) => storage.get(k) ?? null,
        setItem: (k: string, v: string) => { storage.set(k, v); },
        removeItem: (k: string) => { storage.delete(k); },
      },
      setTimeout: () => 0,
      clearTimeout: () => {},
      addEventListener: () => {},
      removeEventListener: () => {},
    });
    vi.stubGlobal('document', {
      documentElement: { lang: 'en' },
      addEventListener: () => {},
      removeEventListener: () => {},
    });
    vi.stubGlobal('fetch', async () =>
      Response.json({
        session: {
          sessionId: 'sess-budget',
          title: 'Budget',
          workspacePath: '',
          agentId: 'osmat',
          strengthProfile: 'auto',
          harnessMode: 'standard',
          executionPlane: 'local',
          createdAt: 1,
          updatedAt: 1,
          entries: [],
        },
      }),
    );

    vi.doMock('react', async () => {
      const actual = await vi.importActual<typeof import('react')>('react');
      return {
        ...actual,
        useState: (initial: unknown) => {
          const i = stateIdx++;
          if (!(i in states)) states[i] = typeof initial === 'function' ? (initial as () => unknown)() : initial;
          const setState = (next: unknown) => {
            states[i] = typeof next === 'function' ? (next as (prev: unknown) => unknown)(states[i]) : next;
          };
          return [states[i], setState];
        },
        useRef: (initial: unknown) => {
          const i = refIdx++;
          if (!(i in refs)) refs[i] = { current: initial };
          return refs[i];
        },
        useCallback: <T,>(fn: T) => fn,
        useMemo: <T,>(fn: () => T) => fn(),
        useEffect: () => {},
        useLayoutEffect: () => {},
      };
    });

    const storeMod = await import('../src/state/useProductStore');
    const renderStore = (): OsmatProductStore => {
      stateIdx = 0;
      refIdx = 0;
      return storeMod.useProductStore();
    };
    return { renderStore };
  }

  it('rejects editQueuedPrompt when merged PDFs exceed 20 MiB without deleting the queued item', async () => {
    const { renderStore } = await mountLocalStore();
    renderStore().selectSession('sess-budget');
    let store = renderStore();

    store.setComposerText('Current draft');
    store.addDocumentAttachments!([
      {
        id: 'existing-doc-1',
        name: 'existing-10m.pdf',
        mediaType: 'application/pdf',
        dataBase64: 'YQ==',
        sizeBytes: 10 * MiB,
      },
      {
        id: 'existing-doc-2',
        name: 'existing-2m.pdf',
        mediaType: 'application/pdf',
        dataBase64: 'YQ==',
        sizeBytes: 2 * MiB,
      },
    ]);
    store.enqueuePrompt('Queued with 9 MiB PDF', 'sess-budget', undefined, [
      {
        name: 'queued-9m.pdf',
        mediaType: 'application/pdf',
        dataBase64: fakeBase64ForBytes(9 * MiB),
      },
    ]);
    store = renderStore();

    const target = store.queuedPrompts![0]!;
    const accepted = store.editQueuedPrompt!(target.id);
    store = renderStore();

    expect(accepted).toBe(false);
    expect(store.queuedPrompts).toHaveLength(1);
    expect(store.queuedPrompts![0]!.id).toBe(target.id);
    expect(store.composerText).toBe('Current draft');
    expect(store.attachedDocuments).toHaveLength(2);
    expect(store.toasts.some((t) => t.message.includes('20 MiB'))).toBe(true);
  });

  it('rejects editQueuedPrompt when merged images exceed 20 MiB and succeeds when within budget', async () => {
    const { renderStore } = await mountLocalStore();
    renderStore().selectSession('sess-budget');
    let store = renderStore();

    store.setComposerText('Image draft');
    store.addImageAttachments!([
      { id: 'img-1', name: 'a.png', mediaType: 'image/png', dataBase64: 'YQ==', sizeBytes: 4.5 * MiB },
      { id: 'img-2', name: 'b.png', mediaType: 'image/png', dataBase64: 'YQ==', sizeBytes: 4.5 * MiB },
      { id: 'img-3', name: 'c.png', mediaType: 'image/png', dataBase64: 'YQ==', sizeBytes: 4.5 * MiB },
      { id: 'img-4', name: 'd.png', mediaType: 'image/png', dataBase64: 'YQ==', sizeBytes: 4.5 * MiB },
    ]);
    store.enqueuePrompt('Too large image', 'sess-budget', [
      { name: 'overflow.png', mediaType: 'image/png', dataBase64: fakeBase64ForBytes(3 * MiB) },
    ]);
    store.enqueuePrompt('Small image', 'sess-budget', [
      { name: 'ok.png', mediaType: 'image/png', dataBase64: fakeBase64ForBytes(1 * MiB) },
    ]);
    store = renderStore();

    const [overflowItem, okItem] = store.queuedPrompts!;
    expect(store.editQueuedPrompt!(overflowItem!.id)).toBe(false);
    store = renderStore();
    expect(store.queuedPrompts).toHaveLength(2);
    expect(store.attachedImages).toHaveLength(4);
    expect(store.toasts.some((t) => t.message.includes('5 MiB') && t.message.includes('20 MiB'))).toBe(true);

    expect(store.editQueuedPrompt!(okItem!.id)).toBe(true);
    store = renderStore();
    expect(store.queuedPrompts).toHaveLength(1);
    expect(store.queuedPrompts![0]!.id).toBe(overflowItem!.id);
    expect(store.composerText).toBe('Image draft\n\nSmall image');
    expect(store.attachedImages).toHaveLength(5);
  });
});

describe('AgentHubComposerDock.handleEditQueued blocks over-budget merges before queue.remove', () => {
  async function mountDock(props: AgentHubComposerDockProps) {
    vi.resetModules();
    const states: unknown[] = [];
    const refs: Array<{ current: unknown }> = [];
    let stateIdx = 0;
    let refIdx = 0;
    const effects: Array<() => void> = [];
    vi.stubGlobal('window', {
      setTimeout: () => 0,
      clearTimeout: () => {},
      addEventListener: () => {},
      removeEventListener: () => {},
      requestAnimationFrame: (cb: () => void) => { cb(); return 0; },
    });
    vi.stubGlobal('document', {
      hidden: false,
      addEventListener: () => {},
      removeEventListener: () => {},
    });

    vi.doMock('react', async () => {
      const actual = await vi.importActual<typeof import('react')>('react');
      return {
        ...actual,
        useState: (initial: unknown) => {
          const i = stateIdx++;
          if (!(i in states)) states[i] = typeof initial === 'function' ? (initial as () => unknown)() : initial;
          const setState = (next: unknown) => {
            states[i] = typeof next === 'function' ? (next as (prev: unknown) => unknown)(states[i]) : next;
          };
          return [states[i], setState];
        },
        useRef: (initial: unknown) => {
          const i = refIdx++;
          if (!(i in refs)) refs[i] = { current: initial };
          return refs[i];
        },
        useEffect: (fn: () => void) => { effects.push(fn); },
        useLayoutEffect: (fn: () => void) => { effects.push(fn); },
        useCallback: <T,>(fn: T) => fn,
        useMemo: <T,>(fn: () => T) => fn(),
        useSyncExternalStore: <T,>(_subscribe: unknown, getSnapshot: () => T) => getSnapshot(),
        useId: () => 'test-id',
      };
    });

    const dockMod = await import('../src/components/AgentHubComposerDock');
    const composerMod = await import('../src/components/AgentHubComposer');
    const DockFn = (dockMod.AgentHubComposerDock as unknown as { type: (p: AgentHubComposerDockProps) => ReactElement }).type;
    const renderDock = (overrideProps = props) => {
      stateIdx = 0;
      refIdx = 0;
      effects.length = 0;
      const tree = DockFn(overrideProps);
      for (const fn of effects) fn();
      const composerEl = findElement(tree, (el) => el.type === composerMod.AgentHubComposer);
      return { composerProps: composerEl!.props as unknown as AgentHubComposerProps };
    };
    return { renderDock, states };
  }

  it('skips queue.remove and preserves draft when merged remote attachments exceed 10 MiB envelope', async () => {
    const fourMiB = {
      name: 'shot-1.png',
      media_type: 'image/png',
      encoding: 'base64' as const,
      data: fakeBase64ForBytes(4 * MiB),
    };
    const props = createDockProps();
    props.queue.attachments = [fourMiB];
    props.queue.items = [
      {
        id: 'q-over-10m',
        state: 'waiting',
        command: { text: 'Second image', attachments: [{ ...fourMiB, name: 'shot-2.png' }] },
      },
    ];

    const { renderDock, states } = await mountDock(props);
    states[0] = 'Existing remote draft';
    const { composerProps } = renderDock(props);

    const accepted = await composerProps.onEditQueued();

    expect(accepted).toBe(false);
    expect(props.queue.remove).not.toHaveBeenCalled();
    expect(props.queue.setAttachments).not.toHaveBeenCalled();
    expect(states[0]).toBe('Existing remote draft');
    expect(props.pushToast).toHaveBeenCalledWith(REMOTE_PAYLOAD_TOO_LARGE_EN);
  });

  it('skips queue.remove when a queued attachment exceeds 6 MiB per-file limit', async () => {
    const props = createDockProps();
    props.queue.items = [
      {
        id: 'q-over-6m',
        state: 'failed',
        error: 'payload_too_large',
        command: {
          text: 'Oversized file',
          attachments: [
            {
              name: 'big.png',
              media_type: 'image/png',
              encoding: 'base64',
              data: fakeBase64ForBytes(MAX_REMOTE_ATTACHMENT_BYTES + 2048),
            },
          ],
        },
      },
    ];

    const { renderDock } = await mountDock(props);
    const { composerProps } = renderDock(props);

    const accepted = await composerProps.onEditQueued();
    expect(accepted).toBe(false);
    expect(props.queue.remove).not.toHaveBeenCalled();
    expect(props.pushToast).toHaveBeenCalledWith(REMOTE_ATTACHMENT_TOO_LARGE_EN);
  });
});

describe('OsmatRemoteComposer blocks oversized PDF drafts in submit preflight', () => {
  async function renderLocalComposer(storeOverrides: Partial<OsmatProductStore>) {
    vi.resetModules();
    const states: unknown[] = [];
    const refs: Array<{ current: unknown }> = [];
    let stateIdx = 0;
    let refIdx = 0;
    vi.stubGlobal('window', {
      matchMedia: () => ({ matches: false }),
      setTimeout: () => 0,
      clearTimeout: () => {},
      addEventListener: () => {},
      removeEventListener: () => {},
      requestAnimationFrame: (cb: () => void) => { cb(); return 0; },
    });
    vi.stubGlobal('document', {
      documentElement: { lang: 'en' },
      addEventListener: () => {},
      removeEventListener: () => {},
    });

    vi.doMock('react', async () => {
      const actual = await vi.importActual<typeof import('react')>('react');
      return {
        ...actual,
        useState: (initial: unknown) => {
          const i = stateIdx++;
          if (!(i in states)) states[i] = typeof initial === 'function' ? (initial as () => unknown)() : initial;
          const setState = (next: unknown) => {
            states[i] = typeof next === 'function' ? (next as (prev: unknown) => unknown)(states[i]) : next;
          };
          return [states[i], setState];
        },
        useRef: (initial: unknown) => {
          const i = refIdx++;
          if (!(i in refs)) refs[i] = { current: initial };
          return refs[i];
        },
        useContext: () => ({ locale: 'en', setLocale: () => {}, t: MESSAGES.en }),
        useEffect: () => {},
        useLayoutEffect: () => {},
        useCallback: <T,>(fn: T) => fn,
        useMemo: <T,>(fn: () => T) => fn(),
        useSyncExternalStore: <T,>(_subscribe: unknown, getSnapshot: () => T) => getSnapshot(),
        useId: () => 'local-composer-id',
      };
    });

    const composerMod = await import('../src/components/OsmatRemoteComposer');
    const ComposerFn = (
      composerMod.OsmatRemoteComposer as unknown as { type: (p: Record<string, unknown>) => ReactElement }
    ).type;
    const baseStore = {
      connectionMode: 'server-hub',
      activeSession: {
        sessionId: 'sess-pdf-1',
        title: 'PDF Session',
        workspacePath: '/repo',
        agentId: 'osmat',
        strengthProfile: 'auto',
        harnessMode: 'standard',
        executionPlane: 'local',
        createdAt: 1,
        updatedAt: 1,
        entries: [],
      },
      activeSessionId: 'sess-pdf-1',
      selectedAgentId: 'osmat',
      selectedWorkspacePath: '/repo',
      selectedModelId: 'gpt-5',
      effortLevel: 'medium',
      harnessMode: 'standard',
      permissionPolicy: 'auto',
      strengthProfile: 'auto',
      models: [{ id: 'gpt-5', name: 'GPT-5', provider: 'openai', supportsImages: true, supportsDocuments: true }],
      agents: [{ id: 'osmat', label: 'Osmat', available: true }],
      workspaces: [],
      hostCapabilities: { workspaceRoot: '/repo' },
      settings: { defaultModelId: 'gpt-5', promptSnippets: [] },
      commands: [],
      quotes: [],
      attachedImages: [],
      attachedDocuments: [
        { id: 'd1', name: 'p1.pdf', mediaType: 'application/pdf', dataBase64: 'YQ==', sizeBytes: 7 * MiB },
        { id: 'd2', name: 'p2.pdf', mediaType: 'application/pdf', dataBase64: 'YQ==', sizeBytes: 7 * MiB },
        { id: 'd3', name: 'p3.pdf', mediaType: 'application/pdf', dataBase64: 'YQ==', sizeBytes: 7 * MiB },
      ],
      queuedPrompt: null,
      queuedPrompts: [],
      streamingRun: null,
      pendingApproval: null,
      pendingApprovals: [],
      composerText: 'Summarize these PDFs',
      setComposerText: vi.fn(),
      sendPrompt: vi.fn(async () => true),
      steerActiveRun: vi.fn(async () => true),
      enqueuePrompt: vi.fn(),
      pushToast: vi.fn(),
      clearQuotes: vi.fn(),
      clearImageAttachments: vi.fn(),
      clearDocumentAttachments: vi.fn(),
      ...storeOverrides,
    } as unknown as OsmatProductStore;

    const tree = ComposerFn({ store: baseStore, isMobile: false });
    return { tree, store: baseStore };
  }

  it('blocks idle submit when attached PDFs exceed 20 MiB total before sendPrompt', async () => {
    const { tree, store } = await renderLocalComposer({});
    const form = findElement(tree, (el) => el.type === 'form');
    expect(form).not.toBeNull();
    const preventDefault = vi.fn();
    (form!.props.onSubmit as (ev: { preventDefault: () => void }) => void)({ preventDefault });

    expect(preventDefault).toHaveBeenCalledTimes(1);
    expect(store.sendPrompt).not.toHaveBeenCalled();
    expect(store.pushToast).toHaveBeenCalledWith(expect.stringContaining('20 MiB'));
  });

  it('blocks mid-run submit when attached PDFs exceed 20 MiB total before steerActiveRun/enqueuePrompt', async () => {
    const { tree, store } = await renderLocalComposer({
      streamingRun: {
        runId: 'run-1',
        sessionId: 'sess-pdf-1',
        startedAt: 1,
        status: 'running',
        phase: 'streaming',
        text: '',
      } as unknown as OsmatProductStore['streamingRun'],
    });
    const form = findElement(tree, (el) => el.type === 'form');
    expect(form).not.toBeNull();
    (form!.props.onSubmit as (ev: { preventDefault: () => void }) => void)({ preventDefault: vi.fn() });

    expect(store.steerActiveRun).not.toHaveBeenCalled();
    expect(store.enqueuePrompt).not.toHaveBeenCalled();
    expect(store.pushToast).toHaveBeenCalledWith(expect.stringContaining('20 MiB'));
  });
});

describe('ComposerQueueStrip and focusComposerTextarea keyboard focus handoff', () => {
  async function mountQueueStrip(onEdit: () => boolean | Promise<boolean | void> | void) {
    vi.resetModules();
    const states: unknown[] = [];
    const refs: Array<{ current: unknown }> = [];
    let stateIdx = 0;
    let refIdx = 0;
    vi.stubGlobal('window', {
      addEventListener: () => {},
      removeEventListener: () => {},
      requestAnimationFrame: (cb: () => void) => { cb(); return 0; },
    });
    vi.stubGlobal('document', {
      addEventListener: () => {},
      removeEventListener: () => {},
    });

    vi.doMock('react', async () => {
      const actual = await vi.importActual<typeof import('react')>('react');
      return {
        ...actual,
        useState: (initial: unknown) => {
          const i = stateIdx++;
          if (!(i in states)) states[i] = typeof initial === 'function' ? (initial as () => unknown)() : initial;
          const setState = (next: unknown) => {
            states[i] = typeof next === 'function' ? (next as (prev: unknown) => unknown)(states[i]) : next;
          };
          return [states[i], setState];
        },
        useRef: (initial: unknown) => {
          const i = refIdx++;
          if (!(i in refs)) refs[i] = { current: initial };
          return refs[i];
        },
        useEffect: () => {},
        useLayoutEffect: () => {},
        useCallback: <T,>(fn: T) => fn,
        useMemo: <T,>(fn: () => T) => fn(),
      };
    });

    const { ComposerQueueStrip } = await import('../src/components/ComposerQueueStrip');
    const render = () => {
      stateIdx = 0;
      refIdx = 0;
      return ComposerQueueStrip({
        isEn: true,
        text: 'Queued follow-up',
        attachments: 1,
        index: 0,
        count: 1,
        busy: false,
        onRemove: vi.fn(),
        onEdit,
      });
    };

    const triggerFocus = vi.fn();
    // Initial render to allocate hooks and open the menu
    states[0] = true;
    const tree = render();
    // refs[1] is triggerRef in ComposerQueueStrip (wrap=0, triggerRef=1, menuRef=2)
    refs[1]!.current = { isConnected: true, focus: triggerFocus };
    const editBtn = findElement(
      tree,
      (el) => el.type === 'button' && el.props.role === 'menuitem' && el.props.title === 'Append to current draft',
    );
    return { editBtn, triggerFocus, states };
  }

  it('does not focus the unmounting trigger when onEdit succeeds', async () => {
    const onEdit = vi.fn(() => true);
    const { editBtn, triggerFocus, states } = await mountQueueStrip(onEdit);
    expect(editBtn).not.toBeNull();

    (editBtn!.props.onClick as () => void)();
    await Promise.resolve();

    expect(states[0]).toBe(false);
    expect(onEdit).toHaveBeenCalledTimes(1);
    expect(triggerFocus).not.toHaveBeenCalled();
  });

  it('restores trigger focus when onEdit returns false synchronously or resolves to false asynchronously', async () => {
    const syncReject = await mountQueueStrip(() => false);
    (syncReject.editBtn!.props.onClick as () => void)();
    expect(syncReject.triggerFocus).toHaveBeenCalledWith({ preventScroll: true });

    const asyncReject = await mountQueueStrip(async () => false);
    (asyncReject.editBtn!.props.onClick as () => void)();
    await Promise.resolve();
    await Promise.resolve();
    expect(asyncReject.triggerFocus).toHaveBeenCalledWith({ preventScroll: true });
  });

  it('focuses composer textarea at end of merged text on desktop and skips auto-focus on mobile or rejected edit', () => {
    const focus = vi.fn();
    const setSelectionRange = vi.fn();
    const textareaRef = {
      current: {
        isConnected: true,
        value: 'Draft\n\nQueued follow-up',
        focus,
        setSelectionRange,
      } as unknown as HTMLTextAreaElement,
    };

    vi.stubGlobal('window', {
      matchMedia: () => ({ matches: false }),
      requestAnimationFrame: (cb: () => void) => { cb(); return 0; },
    });

    expect(focusAfterQueueEdit(false, textareaRef)).toBe(false);
    expect(focus).not.toHaveBeenCalled();

    expect(focusAfterQueueEdit(true, textareaRef)).toBe(true);
    expect(focus).toHaveBeenCalledWith({ preventScroll: true });
    expect(setSelectionRange).toHaveBeenCalledWith(23, 23);

    focus.mockClear();
    setSelectionRange.mockClear();
    vi.stubGlobal('window', {
      matchMedia: () => ({ matches: true }),
      requestAnimationFrame: (cb: () => void) => { cb(); return 0; },
    });
    focusComposerTextarea(textareaRef);
    expect(focus).not.toHaveBeenCalled();
  });
});
