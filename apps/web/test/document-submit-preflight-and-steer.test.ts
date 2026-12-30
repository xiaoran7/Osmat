/**
 * Behavioral regression tests for:
 * 1. Submit-time PDF extraction preflight after switching from a native-PDF model to a non-PDF model
 *    across local submit, mid-run steer, and mid-run queue paths.
 * 2. Non-destructive abort on extraction errors and non-server-hub modes (preserving draft/chips + bilingual toast).
 * 3. Concurrent preflight deduplication via `docPreflightRef`.
 * 4. Queued-prompt steer document preservation in `steerActiveRun` and `promoteQueuedPromptToSteer`
 *    (both idle-fallback and active-run steer paths).
 * Author: Tanner
 */
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  MAX_EXTRACT_DOCUMENT_BYTES,
  type ModelDescriptor,
  type PersistentChatSession,
  type WireDocumentAttachment,
} from '@osmat/protocol';
import { formatDocumentFallbackText } from '@osmat/plugins';
import { processDocumentAttachments } from '../src/lib/documentAttachmentIntake';
import {
  needsDocumentSubmitPreflight,
  resolveDocumentsForSubmit,
} from '../src/lib/documentSubmitPreflight';
import { submitMidRunPrompt } from '../src/lib/composerSubmitPreflight';
import { submitLocalOrComparePrompt } from '../src/components/MultiModelTargetPicker';
import { DEFAULT_PRODUCT_SETTINGS } from '../src/state/productApiClient';
import { useProductRunActions, type ProductRunActionsDeps } from '../src/state/productRunActions';
import * as productSseClient from '../src/state/productSseClient';
import { useProductStore } from '../src/state/useProductStore';
import type {
  ComposerDocumentAttachment,
  ComposerImageAttachment,
  OsmatProductStore,
  QueuedFollowUpItem,
  QuotedSnippet,
} from '../src/types/product';
import { readSessionDraft, writeSessionDraft } from '../src/utils/experienceContinuity';

interface HookHarness {
  states: unknown[];
  setters: Array<(next: unknown) => void>;
  refs: Array<{ current: unknown }>;
  memos: Array<{ value: unknown; deps?: unknown[] }>;
  stateIdx: number;
  refIdx: number;
  memoIdx: number;
  effects: Array<{ fn: () => void | (() => void); deps?: unknown[]; cleanup?: () => void }>;
  effectIdx: number;
}

const harnessBox = vi.hoisted(() => ({ current: null as HookHarness | null }));

function sameDeps(a?: unknown[], b?: unknown[]): boolean {
  if (!a || !b || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (!Object.is(a[i], b[i])) return false;
  }
  return true;
}

vi.mock('react', async (importOriginal) => {
  const actual = await importOriginal<typeof import('react')>();
  return {
    ...actual,
    useState(init: unknown) {
      const h = harnessBox.current;
      if (!h) return actual.useState(init);
      const idx = h.stateIdx++;
      if (!(idx in h.states)) {
        h.states[idx] = typeof init === 'function' ? (init as () => unknown)() : init;
        h.setters[idx] = (next: unknown) => {
          h.states[idx] = typeof next === 'function' ? (next as (prev: unknown) => unknown)(h.states[idx]) : next;
        };
      }
      return [h.states[idx], h.setters[idx]];
    },
    useRef(init: unknown) {
      const h = harnessBox.current;
      if (!h) return actual.useRef(init);
      const idx = h.refIdx++;
      if (!(idx in h.refs)) h.refs[idx] = { current: init };
      return h.refs[idx];
    },
    useMemo(fn: () => unknown, deps?: unknown[]) {
      const h = harnessBox.current;
      if (!h) return actual.useMemo(fn, deps);
      const idx = h.memoIdx++;
      const prev = h.memos[idx];
      if (prev && sameDeps(prev.deps, deps)) return prev.value;
      const value = fn();
      h.memos[idx] = { value, deps };
      return value;
    },
    useCallback<T extends (...args: never[]) => unknown>(fn: T, deps?: unknown[]) {
      const h = harnessBox.current;
      if (!h) return actual.useCallback(fn, deps ?? []);
      const idx = h.memoIdx++;
      const prev = h.memos[idx];
      if (prev && sameDeps(prev.deps, deps)) return prev.value as T;
      h.memos[idx] = { value: fn, deps };
      return fn;
    },
    useEffect(fn: () => void | (() => void), deps?: unknown[]) {
      const h = harnessBox.current;
      if (!h) return actual.useEffect(fn, deps);
      const idx = h.effectIdx++;
      const prev = h.effects[idx];
      if (!prev || !sameDeps(prev.deps, deps)) {
        prev?.cleanup?.();
        h.effects[idx] = { fn, deps };
      }
    },
  };
});

class MemoryStorage {
  private map = new Map<string, string>();
  get length() { return this.map.size; }
  clear() { this.map.clear(); }
  getItem(k: string) { return this.map.has(k) ? this.map.get(k)! : null; }
  key(i: number) { return Array.from(this.map.keys())[i] ?? null; }
  removeItem(k: string) { this.map.delete(k); }
  setItem(k: string, v: string) { this.map.set(k, String(v)); }
}

const CLAUDE_NATIVE_PDF_MODEL: ModelDescriptor = {
  id: 'anthropic/claude-sonnet-4-5',
  displayName: 'Claude Sonnet 4.5',
  provider: 'anthropic',
  tier: 'frontier',
  tierScore: 95,
  tierReasons: ['frontier'],
  contextWindow: 200_000,
  maxOutputTokens: 8_192,
  reasoning: true,
  supportedEfforts: ['low', 'medium', 'high'],
  modalities: { input: ['text', 'image', 'pdf'], output: ['text'] },
  preferredWireApi: 'anthropic-messages',
};

const TEXT_ONLY_MODEL: ModelDescriptor = {
  ...CLAUDE_NATIVE_PDF_MODEL,
  id: 'deepseek/deepseek-chat',
  displayName: 'DeepSeek Chat',
  provider: 'deepseek',
  modalities: { input: ['text'], output: ['text'] },
  preferredWireApi: 'openai-completions',
};

function makeSession(sessionId: string): PersistentChatSession {
  const now = '2026-12-28T08:00:00.000Z';
  return {
    sessionId,
    title: sessionId,
    createdAt: now,
    updatedAt: now,
    agentId: 'osmat',
    modelId: TEXT_ONLY_MODEL.id,
    harnessMode: 'auto',
    strengthProfile: 'auto',
    executionPlane: 'cloud-hub',
    entries: [],
    todos: [],
  };
}

async function stageNativePdf(name = 'brief.pdf'): Promise<ComposerDocumentAttachment> {
  const file = new File([new TextEncoder().encode('%PDF-1.4\n1 0 obj <<>> endobj\n%%EOF')], name, {
    type: 'application/pdf',
  });
  const intake = await processDocumentAttachments({
    files: [file],
    isEn: true,
    remote: false,
    connectionMode: 'server-hub',
    activeModel: CLAUDE_NATIVE_PDF_MODEL,
  });
  expect(intake.errors).toEqual([]);
  expect(intake.documents).toHaveLength(1);
  expect(intake.documents[0]!.extractedText).toBeUndefined();
  return intake.documents[0]!;
}

async function flushMicrotasks(ticks = 6): Promise<void> {
  for (let i = 0; i < ticks; i += 1) await Promise.resolve();
  await new Promise((resolve) => setTimeout(resolve, 0));
  for (let i = 0; i < ticks; i += 1) await Promise.resolve();
}

const originalFetch = globalThis.fetch;

beforeEach(() => {
  const local = new MemoryStorage();
  const session = new MemoryStorage();
  vi.stubGlobal('localStorage', local);
  vi.stubGlobal('sessionStorage', session);
  vi.stubGlobal('window', {
    location: {
      origin: 'http://127.0.0.1:4390',
      hostname: '127.0.0.1',
      port: '4390',
      protocol: 'http:',
      pathname: '/',
      search: '',
      href: 'http://127.0.0.1:4390/',
    },
    localStorage: local,
    sessionStorage: session,
    matchMedia: () => ({ matches: false }),
    addEventListener: () => {},
    removeEventListener: () => {},
    dispatchEvent: () => true,
  });
});

afterEach(() => {
  globalThis.fetch = originalFetch;
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('Model-switch PDF preflight extraction fallback', () => {
  it('extracts staged native PDF text on local submit after switching to a non-PDF model with zero omitted placeholders', async () => {
    const stagedDoc = await stageNativePdf('quarterly.pdf');
    expect(needsDocumentSubmitPreflight([stagedDoc], CLAUDE_NATIVE_PDF_MODEL)).toBe(false);
    expect(needsDocumentSubmitPreflight([stagedDoc], TEXT_ONLY_MODEL)).toBe(true);

    const extractFetch = vi.fn(async (_url: string, init: RequestInit) => {
      const parsed = JSON.parse(String(init.body)) as { name: string; mediaType: string; dataBase64: string; maxChars: number };
      expect(parsed.name).toBe('quarterly.pdf');
      expect(parsed.mediaType).toBe('application/pdf');
      expect(parsed.dataBase64).toBe(stagedDoc.dataBase64);
      expect(parsed.maxChars).toBeGreaterThan(0);
      return new Response(
        JSON.stringify({ ok: true, format: 'pdf', text: 'Q4 revenue grew 24% YoY.', originalBytes: stagedDoc.sizeBytes }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    });

    const sendPrompt = vi.fn(async () => true);
    const pushToast = vi.fn();
    const store = {
      connectionMode: 'server-hub',
      attachedDocuments: [stagedDoc],
      setComposerText: vi.fn(),
      pushToast,
      sendPrompt,
    } as unknown as OsmatProductStore;

    submitLocalOrComparePrompt({
      store,
      compareModelIds: [],
      cleanedPrompt: 'Summarize this PDF',
      composerText: 'Summarize this PDF',
      submittedDraft: 'Summarize this PDF',
      submittedScopeKey: 'local:sess_1',
      draftScopeKeyRef: { current: 'local:sess_1' },
      composerTextRef: { current: 'Summarize this PDF' },
      activeModel: TEXT_ONLY_MODEL,
      isEn: true,
      docPreflightRef: { current: false },
      extractFetchImpl: extractFetch,
    });

    await flushMicrotasks();

    expect(extractFetch).toHaveBeenCalledTimes(1);
    expect(pushToast).not.toHaveBeenCalled();
    expect(sendPrompt).toHaveBeenCalledTimes(1);
    const sentDocs = sendPrompt.mock.calls[0]?.[2]?.documents as WireDocumentAttachment[] | undefined;
    expect(sentDocs).toHaveLength(1);
    expect(sentDocs?.[0]?.extractedText).toBe('Q4 revenue grew 24% YoY.');

    const fallbackText = formatDocumentFallbackText(sentDocs!);
    expect(fallbackText).toContain('[Document: quarterly.pdf]');
    expect(fallbackText).toContain('Q4 revenue grew 24% YoY.');
    expect(fallbackText).not.toContain('[Document omitted:');
  });

  it('extracts staged native PDF text on mid-run steer and mid-run queue after switching to a non-PDF model', async () => {
    const stagedDoc = await stageNativePdf('spec.pdf');
    const extractFetch = vi.fn(async () =>
      new Response(
        JSON.stringify({ ok: true, format: 'pdf', text: 'Architecture spec v2.' }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      ),
    );

    const steerActiveRun = vi.fn(async () => true);
    const enqueuePrompt = vi.fn();
    const clearDocumentAttachments = vi.fn();
    const setComposerText = vi.fn();
    const pushToast = vi.fn();
    const baseStore = {
      connectionMode: 'server-hub',
      activeSession: makeSession('sess_1'),
      quotes: [],
      attachedDocuments: [stagedDoc],
      commands: [],
      setComposerText,
      clearQuotes: vi.fn(),
      clearImageAttachments: vi.fn(),
      clearDocumentAttachments,
      enqueuePrompt,
      steerActiveRun,
      pushToast,
    } as unknown as OsmatProductStore;

    // 1. Mid-run steer
    writeSessionDraft('local:sess_1', 'steer with pdf');
    submitMidRunPrompt({
      rawText: 'steer with pdf',
      runningSend: 'steer',
      locale: 'en',
      store: baseStore,
      attachedImages: [],
      composerTextRef: { current: 'steer with pdf' },
      draftScopeKey: 'local:sess_1',
      draftScopeKeyRef: { current: 'local:sess_1' },
      activeModel: TEXT_ONLY_MODEL,
      docPreflightRef: { current: false },
      extractFetchImpl: extractFetch,
    });
    await flushMicrotasks();

    expect(extractFetch).toHaveBeenCalledTimes(1);
    expect(steerActiveRun).toHaveBeenCalledTimes(1);
    const steerOpts = steerActiveRun.mock.calls[0]?.[2] as { documents?: WireDocumentAttachment[]; onAccepted?: () => void };
    expect(steerOpts.documents?.[0]?.extractedText).toBe('Architecture spec v2.');
    expect(formatDocumentFallbackText(steerOpts.documents!)).toContain('[Document: spec.pdf]');
    expect(formatDocumentFallbackText(steerOpts.documents!)).not.toContain('[Document omitted:');
    // Acceptance-gated clear: draft and PDF chips stay intact until onAccepted runs
    expect(clearDocumentAttachments).not.toHaveBeenCalled();
    expect(readSessionDraft('local:sess_1')).toBe('steer with pdf');
    steerOpts.onAccepted?.();
    expect(clearDocumentAttachments).toHaveBeenCalledWith('sess_1', [stagedDoc.id]);
    expect(readSessionDraft('local:sess_1')).toBe('');

    // 2. Mid-run queue
    writeSessionDraft('local:sess_1', 'queue with pdf');
    submitMidRunPrompt({
      rawText: 'queue with pdf',
      runningSend: 'queue',
      locale: 'en',
      store: baseStore,
      attachedImages: [],
      composerTextRef: { current: 'queue with pdf' },
      draftScopeKey: 'local:sess_1',
      draftScopeKeyRef: { current: 'local:sess_1' },
      activeModel: TEXT_ONLY_MODEL,
      docPreflightRef: { current: false },
      extractFetchImpl: extractFetch,
    });
    await flushMicrotasks();

    expect(extractFetch).toHaveBeenCalledTimes(2);
    expect(enqueuePrompt).toHaveBeenCalledTimes(1);
    const queuedDocs = enqueuePrompt.mock.calls[0]?.[3] as WireDocumentAttachment[] | undefined;
    expect(queuedDocs?.[0]?.extractedText).toBe('Architecture spec v2.');
    expect(formatDocumentFallbackText(queuedDocs!)).not.toContain('[Document omitted:');
  });

  it('aborts non-destructively with bilingual toast on extraction failure and preserves draft, quotes, images, and PDF chips', async () => {
    const stagedDoc = await stageNativePdf('scan.pdf');
    const quote: QuotedSnippet = { id: 'q1', label: 'Note', text: 'keep me' };
    const img: ComposerImageAttachment = { id: 'i1', name: 'pic.png', mediaType: 'image/png', dataBase64: 'AAAA', sizeBytes: 4 };

    for (const [isEn, expectedSub] of [[true, 'no extractable text'], [false, '未检测到可提取文本层']] as const) {
      const failFetch = vi.fn(async () =>
        new Response(JSON.stringify({ ok: false, error: 'no_extractable_text' }), {
          status: 400,
          headers: { 'Content-Type': 'application/json' },
        }),
      );
      const sendPrompt = vi.fn(async () => true);
      const clearQuotes = vi.fn();
      const clearImageAttachments = vi.fn();
      const clearDocumentAttachments = vi.fn();
      const setComposerText = vi.fn();
      const pushToast = vi.fn();

      writeSessionDraft('local:sess_1', 'keep draft');
      const store = {
        connectionMode: 'server-hub',
        activeSession: makeSession('sess_1'),
        quotes: [quote],
        attachedImages: [img],
        attachedDocuments: [stagedDoc],
        setComposerText,
        clearQuotes,
        clearImageAttachments,
        clearDocumentAttachments,
        pushToast,
        sendPrompt,
      } as unknown as OsmatProductStore;

      submitLocalOrComparePrompt({
        store,
        compareModelIds: [],
        cleanedPrompt: 'keep draft',
        composerText: 'keep draft',
        submittedDraft: 'keep draft',
        submittedScopeKey: 'local:sess_1',
        draftScopeKeyRef: { current: 'local:sess_1' },
        composerTextRef: { current: 'keep draft' },
        activeModel: TEXT_ONLY_MODEL,
        isEn,
        docPreflightRef: { current: false },
        extractFetchImpl: failFetch,
      });
      await flushMicrotasks();

      expect(sendPrompt).not.toHaveBeenCalled();
      expect(setComposerText).not.toHaveBeenCalled();
      expect(clearQuotes).not.toHaveBeenCalled();
      expect(clearImageAttachments).not.toHaveBeenCalled();
      expect(clearDocumentAttachments).not.toHaveBeenCalled();
      expect(readSessionDraft('local:sess_1')).toBe('keep draft');
      expect(pushToast).toHaveBeenCalledTimes(1);
      expect(String(pushToast.mock.calls[0]?.[0])).toContain(expectedSub);
    }

    // Encrypted, file_too_large, and network failure cases
    const encryptedRes = await resolveDocumentsForSubmit({
      documents: [stagedDoc],
      activeModel: TEXT_ONLY_MODEL,
      connectionMode: 'server-hub',
      isEn: false,
      fetchImpl: vi.fn(async () => new Response(JSON.stringify({ ok: false, error: 'encrypted_document' }), { status: 400 })),
    });
    expect(encryptedRes.ok).toBe(false);
    if (!encryptedRes.ok) expect(encryptedRes.errorMessage).toContain('已加密');

    const oversizedRes = await resolveDocumentsForSubmit({
      documents: [{ ...stagedDoc, sizeBytes: MAX_EXTRACT_DOCUMENT_BYTES + 1 }],
      activeModel: TEXT_ONLY_MODEL,
      connectionMode: 'server-hub',
      isEn: true,
      fetchImpl: vi.fn(),
    });
    expect(oversizedRes.ok).toBe(false);
    if (!oversizedRes.ok) expect(oversizedRes.errorMessage).toContain('extraction limit');

    const networkRes = await resolveDocumentsForSubmit({
      documents: [stagedDoc],
      activeModel: TEXT_ONLY_MODEL,
      connectionMode: 'server-hub',
      isEn: true,
      fetchImpl: vi.fn(async () => { throw new Error('ECONNREFUSED'); }),
    });
    expect(networkRes.ok).toBe(false);
    if (!networkRes.ok) expect(networkRes.errorMessage).toContain('Could not reach server hub');
  });

  it('aborts non-destructively when connectionMode is not server-hub without calling fetch', async () => {
    const stagedDoc = await stageNativePdf('offline.pdf');
    for (const mode of ['browser-local', 'android-standalone'] as const) {
      for (const [isEn, expectedSub] of [[true, 'requires the server hub'], [false, '需要连接本机服务端']] as const) {
        const fetchMock = vi.fn();
        const steerActiveRun = vi.fn(async () => true);
        const enqueuePrompt = vi.fn();
        const pushToast = vi.fn();
        writeSessionDraft('local:sess_1', 'offline draft');

        submitMidRunPrompt({
          rawText: 'offline draft',
          runningSend: 'steer',
          locale: isEn ? 'en' : 'zh',
          store: {
            connectionMode: mode,
            activeSession: makeSession('sess_1'),
            quotes: [],
            attachedDocuments: [stagedDoc],
            commands: [],
            setComposerText: vi.fn(),
            clearQuotes: vi.fn(),
            clearImageAttachments: vi.fn(),
            clearDocumentAttachments: vi.fn(),
            enqueuePrompt,
            steerActiveRun,
            pushToast,
          } as unknown as OsmatProductStore,
          attachedImages: [],
          composerTextRef: { current: 'offline draft' },
          draftScopeKey: 'local:sess_1',
          draftScopeKeyRef: { current: 'local:sess_1' },
          activeModel: TEXT_ONLY_MODEL,
          docPreflightRef: { current: false },
          extractFetchImpl: fetchMock,
        });
        await flushMicrotasks();

        expect(fetchMock).not.toHaveBeenCalled();
        expect(steerActiveRun).not.toHaveBeenCalled();
        expect(enqueuePrompt).not.toHaveBeenCalled();
        expect(readSessionDraft('local:sess_1')).toBe('offline draft');
        expect(pushToast).toHaveBeenCalledTimes(1);
        expect(String(pushToast.mock.calls[0]?.[0])).toContain(expectedSub);
      }
    }
  });

  it('deduplicates concurrent preflight submissions while extraction is in flight', async () => {
    const stagedDoc = await stageNativePdf('dedup.pdf');
    let resolveFetch!: (res: Response) => void;
    const extractFetch = vi.fn(
      () => new Promise<Response>((resolve) => { resolveFetch = resolve; }),
    );
    const sendPrompt = vi.fn(async () => true);
    const docPreflightRef = { current: false };
    const store = {
      connectionMode: 'server-hub',
      attachedDocuments: [stagedDoc],
      setComposerText: vi.fn(),
      pushToast: vi.fn(),
      sendPrompt,
    } as unknown as OsmatProductStore;

    const params = {
      store,
      compareModelIds: [] as string[],
      cleanedPrompt: 'double click',
      composerText: 'double click',
      submittedDraft: 'double click',
      submittedScopeKey: 'local:sess_1',
      draftScopeKeyRef: { current: 'local:sess_1' },
      composerTextRef: { current: 'double click' },
      activeModel: TEXT_ONLY_MODEL,
      isEn: true,
      docPreflightRef,
      extractFetchImpl: extractFetch,
    };

    submitLocalOrComparePrompt(params);
    submitLocalOrComparePrompt(params);
    expect(docPreflightRef.current).toBe(true);
    expect(extractFetch).toHaveBeenCalledTimes(1);
    expect(sendPrompt).not.toHaveBeenCalled();

    resolveFetch(new Response(JSON.stringify({ ok: true, format: 'pdf', text: 'Dedup body' }), { status: 200 }));
    await flushMicrotasks();

    expect(docPreflightRef.current).toBe(false);
    expect(extractFetch).toHaveBeenCalledTimes(1);
    expect(sendPrompt).toHaveBeenCalledTimes(1);
  });
});

describe('Queued-prompt steer document preservation', () => {
  const sampleDoc: WireDocumentAttachment = {
    name: 'contract.pdf',
    mediaType: 'application/pdf',
    dataBase64: 'JVBERi0xLjQ=',
    extractedText: 'Section 1: Payment terms.',
  };

  it('falls back to item.documents when steerActiveRun is called with a string queuedId (including PDF-only items)', async () => {
    const queuedItem: QueuedFollowUpItem = {
      id: 'q_pdf_1',
      sessionId: 'sess_1',
      text: '',
      documents: [sampleDoc],
      createdAt: Date.now(),
    };
    let queuedBySession: Record<string, QueuedFollowUpItem[]> = { sess_1: [queuedItem] };
    const queuedBySessionRef = { current: queuedBySession };
    const steerSpy = vi.spyOn(productSseClient, 'steerActiveProductRun').mockResolvedValueOnce(true);

    const deps: ProductRunActionsDeps = {
      connectionMode: 'server-hub',
      settings: DEFAULT_PRODUCT_SETTINGS,
      hostCapabilities: {
        platform: 'linux', workspaceRoot: '/tmp', localOnly: false,
        canSpawnTerminal: false, supportsNativeNotifications: false, supportsTray: false,
      } as ProductRunActionsDeps['hostCapabilities'],
      models: [TEXT_ONLY_MODEL],
      selectedWorkspacePath: '/tmp',
      selectedAgentId: 'osmat',
      strengthProfile: 'auto',
      selectedModelId: TEXT_ONLY_MODEL.id,
      harnessMode: 'auto',
      executionPlane: 'cloud-hub',
      effortLevel: 'medium',
      quotesByScopeRef: { current: {} },
      imagesByScopeRef: { current: {} },
      clearQuotes: vi.fn(),
      clearImageAttachments: vi.fn(),
      pendingApproval: null,
      setPendingApprovals: vi.fn(),
      setActivePageState: vi.fn(),
      setSessions: vi.fn(),
      setStreamingRun: vi.fn(),
      setLastRunAborted: vi.fn(),
      setQueuedBySession: (updater) => {
        queuedBySession = typeof updater === 'function' ? updater(queuedBySession) : updater;
        queuedBySessionRef.current = queuedBySession;
      },
      setCheckpoints: vi.fn(),
      setCompiledPrompt: vi.fn(),
      setActiveSessionId: vi.fn(),
      enqueuePrompt: vi.fn(),
      removeQueuedPrompt: vi.fn(),
      pushToast: vi.fn(),
      refreshAgentHub: vi.fn(async () => {}),
      refreshBootstrap: vi.fn(async () => {}),
      activeSessionIdRef: { current: 'sess_1' },
      sessionsRef: { current: [makeSession('sess_1')] },
      streamingRunRef: {
        current: {
          runId: 'run_active_1', sessionId: 'sess_1', startedAtMs: Date.now(),
          thinkingText: '', assistantText: '', activeTools: [], todos: [],
        },
      },
      queuedBySessionRef,
      runAbortRef: { current: null },
      manualAbortedRef: { current: false },
      startingRunRef: { current: false },
      runEpochRef: { current: 1 },
      activeRunSettledRef: { current: null },
      deletedSessionIdsRef: { current: new Set() },
      sendPromptRef: { current: vi.fn(async () => true) as ProductRunActionsDeps['sendPromptRef']['current'] },
    };

    let actions!: ReturnType<typeof useProductRunActions>;
    function Harness() {
      actions = useProductRunActions(deps);
      return null;
    }
    renderToStaticMarkup(createElement(Harness));

    const ok = await actions.steerActiveRun('', undefined, 'q_pdf_1');
    expect(ok).toBe(true);
    expect(steerSpy).toHaveBeenCalledTimes(1);
    expect(steerSpy.mock.calls[0]?.[3]).toBe('请分析附带的文档。');
    expect(steerSpy.mock.calls[0]?.[5]).toBe('q_pdf_1');
    expect(steerSpy.mock.calls[0]?.[6]).toEqual([sampleDoc]);
  });

  it('preserves target.documents in promoteQueuedPromptToSteer across both idle-fallback and active-run steer paths', async () => {
    const createHarness = (): HookHarness => ({
      states: [], setters: [], refs: [], memos: [], stateIdx: 0, refIdx: 0, memoIdx: 0, effects: [], effectIdx: 0,
    });
    const renderStore = (h: HookHarness): OsmatProductStore => {
      h.stateIdx = 0; h.refIdx = 0; h.memoIdx = 0; h.effectIdx = 0;
      harnessBox.current = h;
      try {
        return useProductStore({ initialLocalSessionId: 'sess_1' });
      } finally {
        harnessBox.current = null;
      }
    };

    let releaseStream!: () => void;
    const streamSpy = vi.spyOn(productSseClient, 'streamProductRun').mockImplementation(async (params) => {
      if (params.prompt === 'turn 1') {
        await new Promise<void>((resolve) => { releaseStream = resolve; });
      }
      return { ok: true, aborted: false };
    });
    const steerSpy = vi.spyOn(productSseClient, 'steerActiveProductRun').mockResolvedValue(true);
    globalThis.fetch = vi.fn(async () =>
      new Response(JSON.stringify(makeSession('sess_1')), { status: 200, headers: { 'Content-Type': 'application/json' } }),
    ) as unknown as typeof fetch;

    // 1. Idle-fallback path: no active run -> promoteQueuedPromptToSteer dispatches via sendPromptRef with documents
    const hIdle = createHarness();
    let store = renderStore(hIdle);
    store.selectSession('sess_1');
    store = renderStore(hIdle);
    store.enqueuePrompt('idle promote with pdf', 'sess_1', undefined, [sampleDoc]);
    store = renderStore(hIdle);
    const idleItemId = store.queuedPrompts?.[0]?.id;
    expect(idleItemId).toBeTruthy();

    await store.promoteQueuedPromptToSteer!(idleItemId!);
    expect(streamSpy).toHaveBeenCalledTimes(1);
    expect(streamSpy.mock.calls[0]?.[0]?.documents).toEqual([sampleDoc]);

    // 2. Active-run steer path: active streaming run -> promoteQueuedPromptToSteer dispatches via steerActiveRun with documents
    streamSpy.mockClear();
    steerSpy.mockClear();
    const hActive = createHarness();
    let activeStore = renderStore(hActive);
    activeStore.selectSession('sess_1');
    activeStore = renderStore(hActive);
    const activeRunPromise = activeStore.sendPrompt('turn 1', 'sess_1');
    await flushMicrotasks();
    activeStore = renderStore(hActive);
    expect(activeStore.streamingRun?.sessionId).toBe('sess_1');

    activeStore.enqueuePrompt('active steer with pdf', 'sess_1', undefined, [sampleDoc]);
    activeStore = renderStore(hActive);
    const activeItemId = activeStore.queuedPrompts?.[0]?.id;
    expect(activeItemId).toBeTruthy();

    await activeStore.promoteQueuedPromptToSteer!(activeItemId!);
    expect(steerSpy).toHaveBeenCalledTimes(1);
    expect(steerSpy.mock.calls[0]?.[6]).toEqual([sampleDoc]);

    releaseStream();
    await activeRunPromise;
  });
});
