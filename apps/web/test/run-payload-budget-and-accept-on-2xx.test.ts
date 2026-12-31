/**
 * Behavioral regression tests for:
 * 1. Combined 32 MiB native JSON/base64 run-body budget in image/PDF intake and submit preflight.
 * 2. Accept-on-2xx draft clearing in streamProductRun / sendPrompt (preserving draft & attachments on HTTP 413).
 * 3. Non-requeueable HTTP 413 steer handling and payload_too_large error classification/diagnosis.
 * Author: Tanner
 */
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ModelDescriptor, PersistentChatSession } from '@osmat/protocol';
import { classifyRunError, MAX_DOCUMENT_FILE_BYTES, MAX_IMAGE_FILE_BYTES } from '@osmat/protocol';
import { attachFilesToComposerQuotes, readImageFilesAsAttachments } from '../src/components/ComposerAuxiliaryBars';
import { validateNativeRunPayload, NATIVE_PAYLOAD_TOO_LARGE_EN, NATIVE_PAYLOAD_TOO_LARGE_ZH } from '../src/lib/composerAttachmentIntake';
import { processDocumentAttachments } from '../src/lib/documentAttachmentIntake';
import { MESSAGES } from '../src/i18n/messages';
import { STORE_TOAST_MESSAGES_ZH } from '../src/i18n/storeToastMessagesZh';
import { useProductRunActions, type ProductRunActionsDeps } from '../src/state/productRunActions';
import { getComposerText, setComposerTextValue } from '../src/state/ephemeralStores';
import { settleSessionQueue, type QueuedFollowUpItem } from '../src/state/productSessionTree';
import * as productSseClient from '../src/state/productSseClient';
import { DEFAULT_PRODUCT_SETTINGS } from '../src/state/productApiClient';
import type { ComposerDocumentAttachment, ComposerImageAttachment, QuotedSnippet } from '../src/types/product';

const MIB = 1024 * 1024;
const PDF_MODEL: ModelDescriptor = {
  id: 'anthropic/claude-sonnet-4-6',
  displayName: 'Claude Sonnet 4.6',
  provider: 'anthropic',
  preferredWireApi: 'anthropic-messages',
  modalities: { input: ['text', 'image', 'pdf'], output: ['text'] },
};

function makeFakeFile(name: string, type: string, size: number, header = ''): File {
  const headerBytes = new TextEncoder().encode(header);
  const sample = new Uint8Array(Math.max(headerBytes.length, 16));
  sample.set(headerBytes, 0);
  return {
    name,
    type,
    size,
    arrayBuffer: async () => sample.buffer.slice(0),
    slice: () => new Blob([sample]),
    text: async () => header,
  } as unknown as File;
}

function makeExistingImage(id: string, sizeBytes: number): ComposerImageAttachment {
  return {
    id,
    name: `${id}.png`,
    mediaType: 'image/png',
    dataBase64: 'A'.repeat(4 * Math.ceil(sizeBytes / 3)),
    sizeBytes,
  };
}

function makeExistingDocument(id: string, sizeBytes: number): ComposerDocumentAttachment {
  return {
    id,
    name: `${id}.pdf`,
    mediaType: 'application/pdf',
    dataBase64: 'A'.repeat(4 * Math.ceil(sizeBytes / 3)),
    sizeBytes,
  };
}

function makeSession(sessionId: string): PersistentChatSession {
  const now = '2026-12-29T12:00:00.000Z';
  return {
    sessionId,
    title: sessionId,
    createdAt: now,
    updatedAt: now,
    agentId: 'osmat',
    modelId: PDF_MODEL.id,
    harnessMode: 'auto',
    strengthProfile: 'auto',
    executionPlane: 'cloud-hub',
    entries: [],
    todos: [],
  };
}

const originalFetch = globalThis.fetch;

beforeEach(() => {
  setComposerTextValue('');
});

afterEach(() => {
  globalThis.fetch = originalFetch;
  vi.restoreAllMocks();
  setComposerTextValue('');
});

describe('Combined 32 MiB native attachment intake and submit preflight', () => {
  it('blocks attaching a 10 MiB PDF when 3 x 5 MiB PNGs are already attached, preserving existing items', async () => {
    const existingImages = [1, 2, 3].map((i) => makeExistingImage(`img_${i}`, MAX_IMAGE_FILE_BYTES));
    const pdfFile = makeFakeFile('report.pdf', 'application/pdf', MAX_DOCUMENT_FILE_BYTES, '%PDF-1.7\n');

    const outcome = await processDocumentAttachments({
      files: [pdfFile],
      isEn: true,
      remote: false,
      activeModel: PDF_MODEL,
      existingImages,
      promptText: 'Summarize this report with screenshots',
    });

    expect(outcome.documents).toHaveLength(0);
    expect(outcome.errors).toHaveLength(1);
    expect(outcome.errors[0]).toContain('32 MiB');
  });

  it('blocks attaching a 3rd 5 MiB PNG when a 10 MiB PDF and 2 x 5 MiB PNGs are already attached', async () => {
    const existingImages = [1, 2].map((i) => makeExistingImage(`img_${i}`, MAX_IMAGE_FILE_BYTES));
    const existingDocuments = [makeExistingDocument('doc_1', MAX_DOCUMENT_FILE_BYTES)];
    const thirdImage = makeFakeFile('shot3.png', 'image/png', MAX_IMAGE_FILE_BYTES, 'PNG');

    const readRes = await readImageFilesAsAttachments(
      [thirdImage],
      existingImages.reduce((sum, img) => sum + img.sizeBytes, 0),
      false,
      undefined,
      { prompt: 'Compare screenshots with PDF', images: existingImages, documents: existingDocuments },
    );
    expect(readRes.images).toHaveLength(0);
    expect(readRes.rejected).toEqual([{ name: 'shot3.png', reason: 'payload_too_large' }]);

    const toasts: string[] = [];
    const addedImages: ComposerImageAttachment[] = [];
    await attachFilesToComposerQuotes(
      [thirdImage],
      {
        addQuote: vi.fn(),
        pushToast: (msg) => toasts.push(msg),
        attachedImages: existingImages,
        attachedDocuments: existingDocuments,
        addImageAttachments: (imgs) => addedImages.push(...imgs),
      },
      false,
      false,
    );
    expect(addedImages).toHaveLength(0);
    expect(toasts.some((msg) => msg.includes('32 MiB'))).toBe(true);
  });

  it('blocks oversized combined native payload in submit preflight before any POST', () => {
    const threeImages = [1, 2, 3].map((i) => makeExistingImage(`img_${i}`, MAX_IMAGE_FILE_BYTES));
    const onePdf = [makeExistingDocument('doc_1', MAX_DOCUMENT_FILE_BYTES)];

    const zhCheck = validateNativeRunPayload({
      prompt: 'Analyze all attachments',
      quotes: [{ label: 'note.txt', text: 'context' }],
      images: threeImages,
      documents: onePdf,
      isEn: false,
    });
    expect(zhCheck).toEqual({
      ok: false,
      errorCode: 'payload_too_large',
      errorMessage: NATIVE_PAYLOAD_TOO_LARGE_ZH,
    });

    const enCheck = validateNativeRunPayload({
      prompt: 'Analyze all attachments',
      images: threeImages,
      documents: onePdf,
      isEn: true,
    });
    expect(enCheck).toEqual({
      ok: false,
      errorCode: 'payload_too_large',
      errorMessage: NATIVE_PAYLOAD_TOO_LARGE_EN,
    });

    const okCheck = validateNativeRunPayload({
      prompt: 'Analyze two images and one PDF',
      images: threeImages.slice(0, 2),
      documents: onePdf,
      isEn: true,
    });
    expect(okCheck).toEqual({ ok: true });
  });
});

describe('Accept-on-2xx draft clearing and HTTP 413 handling', () => {
  function createRunActionsHarness(overrides: Partial<ProductRunActionsDeps> = {}) {
    let sessionsState: PersistentChatSession[] = [makeSession('sess_1')];
    let queuedBySession: Record<string, QueuedFollowUpItem[]> = {};
    const queuedBySessionRef = { current: queuedBySession };
    const pushToast = vi.fn();
    const clearQuotes = vi.fn();
    const clearImageAttachments = vi.fn();
    const clearDocumentAttachments = vi.fn();
    const deps: ProductRunActionsDeps = {
      connectionMode: 'server-hub',
      settings: DEFAULT_PRODUCT_SETTINGS,
      hostCapabilities: {
        platform: 'linux', workspaceRoot: '/tmp', localOnly: false,
        canSpawnTerminal: false, supportsNativeNotifications: false, supportsTray: false,
      } as ProductRunActionsDeps['hostCapabilities'],
      models: [PDF_MODEL],
      selectedWorkspacePath: '/tmp',
      selectedAgentId: 'osmat',
      strengthProfile: 'auto',
      selectedModelId: PDF_MODEL.id,
      harnessMode: 'auto',
      executionPlane: 'cloud-hub',
      effortLevel: 'medium',
      quotesByScopeRef: { current: {} },
      imagesByScopeRef: { current: {} },
      documentsByScopeRef: { current: {} },
      clearQuotes,
      clearImageAttachments,
      clearDocumentAttachments,
      pendingApproval: null,
      setPendingApprovals: vi.fn(),
      setActivePageState: vi.fn(),
      setSessions: (updater) => {
        sessionsState = typeof updater === 'function' ? updater(sessionsState) : updater;
        deps.sessionsRef.current = sessionsState;
      },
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
      pushToast,
      refreshAgentHub: vi.fn(async () => {}),
      refreshBootstrap: vi.fn(async () => {}),
      activeSessionIdRef: { current: 'sess_1' },
      sessionsRef: { current: sessionsState },
      streamingRunRef: { current: null },
      queuedBySessionRef,
      runAbortRef: { current: null },
      manualAbortedRef: { current: false },
      startingRunRef: { current: false },
      runEpochRef: { current: 0 },
      activeRunSettledRef: { current: null },
      deletedSessionIdsRef: { current: new Set() },
      sendPromptRef: { current: vi.fn(async () => false) as ProductRunActionsDeps['sendPromptRef']['current'] },
      ...overrides,
    };

    let actions!: ReturnType<typeof useProductRunActions>;
    function Harness() {
      actions = useProductRunActions(deps);
      return null;
    }
    renderToStaticMarkup(createElement(Harness));
    return {
      actions,
      deps,
      pushToast,
      clearQuotes,
      clearImageAttachments,
      clearDocumentAttachments,
      getSessions: () => sessionsState,
      getQueued: () => queuedBySession,
    };
  }

  it('calls onResponseAccepted immediately on HTTP 200 before SSE stream finishes, and never on HTTP 413', async () => {
    let releaseStream!: () => void;
    const streamHold = new Promise<void>((resolve) => { releaseStream = resolve; });
    const encoder = new TextEncoder();

    globalThis.fetch = vi.fn(async () => new Response(new ReadableStream({
      async start(controller) {
        await streamHold;
        controller.enqueue(encoder.encode(
          `event: run_done\ndata: ${JSON.stringify({ type: 'run_done', sessionId: 'sess_1', turnsExecuted: 1, resolvedModel: PDF_MODEL.id, usage: { inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0 }, text: 'ok' })}\n\n`,
        ));
        controller.close();
      },
    }), { status: 200, headers: { 'Content-Type': 'text/event-stream' } })) as typeof fetch;

    const acceptedOrder: string[] = [];
    const events: productSseClient.NormalizedRunStreamEvent[] = [];
    const runPromise = productSseClient.streamProductRun({
      connectionMode: 'server-hub',
      streamUrl: 'http://127.0.0.1:4390/v1/runs/stream',
      runId: 'run_200',
      sessionId: 'sess_1',
      prompt: 'hello',
      modelId: PDF_MODEL.id,
      harnessMode: 'auto',
      executionPlane: 'cloud-hub',
      effort: 'medium',
      settings: DEFAULT_PRODUCT_SETTINGS,
      hostCapabilities: {
        platform: 'linux', workspaceRoot: '/tmp', localOnly: false,
        canSpawnTerminal: false, supportsNativeNotifications: false, supportsTray: false,
      } as productSseClient.StreamProductRunParams['hostCapabilities'],
      models: [PDF_MODEL],
      signal: new AbortController().signal,
      onResponseAccepted: () => acceptedOrder.push('accepted'),
      onEvent: (ev) => {
        events.push(ev);
        acceptedOrder.push(ev.type);
      },
    });

    await vi.waitFor(() => expect(acceptedOrder).toEqual(['accepted']));
    expect(events).toHaveLength(0);
    releaseStream();
    await runPromise;
    expect(acceptedOrder).toEqual(['accepted', 'run_done']);

    // Now test HTTP 413: onResponseAccepted must not fire, and run_error carries code + statusCode
    globalThis.fetch = vi.fn(async () => new Response(
      JSON.stringify({ ok: false, error: 'payload_too_large', message: 'Request body exceeds 32 MiB limit.' }),
      { status: 413, headers: { 'Content-Type': 'application/json' } },
    )) as typeof fetch;

    const accepted413 = vi.fn();
    const events413: productSseClient.NormalizedRunStreamEvent[] = [];
    await productSseClient.streamProductRun({
      connectionMode: 'server-hub',
      streamUrl: 'http://127.0.0.1:4390/v1/runs/stream',
      runId: 'run_413',
      sessionId: 'sess_1',
      prompt: 'oversized',
      modelId: PDF_MODEL.id,
      harnessMode: 'auto',
      executionPlane: 'cloud-hub',
      effort: 'medium',
      settings: DEFAULT_PRODUCT_SETTINGS,
      hostCapabilities: {
        platform: 'linux', workspaceRoot: '/tmp', localOnly: false,
        canSpawnTerminal: false, supportsNativeNotifications: false, supportsTray: false,
      } as productSseClient.StreamProductRunParams['hostCapabilities'],
      models: [PDF_MODEL],
      signal: new AbortController().signal,
      onResponseAccepted: accepted413,
      onEvent: (ev) => events413.push(ev),
    });

    expect(accepted413).not.toHaveBeenCalled();
    expect(events413).toEqual([
      expect.objectContaining({
        type: 'run_error',
        code: 'payload_too_large',
        statusCode: 413,
        message: 'Request body exceeds 32 MiB limit.',
      }),
    ]);
    expect(classifyRunError({
      code: (events413[0] as { code?: string }).code,
      message: (events413[0] as { message?: string }).message,
      statusCode: (events413[0] as { statusCode?: number }).statusCode,
    })).toBe('payload_too_large');
  });

  it.each(['sess_1', 'sess_2'])('clears only the submitted draft when %s is active at HTTP acceptance', async (activeId) => {
    const harness = createRunActionsHarness();
    const onAccepted = vi.fn();
    setComposerTextValue('Continue');
    globalThis.fetch = vi.fn(async (input) => {
      if (!String(input).includes('/v1/runs/stream')) {
        return Response.json({ ok: true, session: makeSession('sess_1') });
      }
      harness.deps.activeSessionIdRef.current = activeId;
      setComposerTextValue('Continue');
      const done = { type: 'run_done', sessionId: 'sess_1', turnsExecuted: 1, text: 'ok' };
      return new Response(`event: run_done\ndata: ${JSON.stringify(done)}\n\n`, {
        headers: { 'Content-Type': 'text/event-stream' },
      });
    }) as typeof fetch;

    await harness.actions.sendPrompt(undefined, undefined, { onAccepted });

    expect(onAccepted).toHaveBeenCalledTimes(1);
    expect(getComposerText()).toBe(activeId === 'sess_1' ? '' : 'Continue');
  });

  it('preserves composer draft, quotes, images, and PDFs when POST /v1/runs/stream returns HTTP 413', async () => {
    const quote: QuotedSnippet = { id: 'q1', label: 'snippet.txt', text: 'important quote' };
    const image = makeExistingImage('img1', 1 * MIB);
    const doc = makeExistingDocument('doc1', 1 * MIB);
    setComposerTextValue('Keep this unsent draft intact');
    const onAccepted = vi.fn();

    globalThis.fetch = vi.fn(async (input) => {
      const url = String(input);
      if (url.includes('/v1/runs/stream')) {
        return new Response(
          JSON.stringify({ ok: false, error: 'payload_too_large', message: 'Request body exceeds 32 MiB limit.' }),
          { status: 413, headers: { 'Content-Type': 'application/json' } },
        );
      }
      return new Response(JSON.stringify({ ok: true, session: makeSession('sess_1') }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }) as typeof fetch;

    const harness = createRunActionsHarness({
      quotesByScopeRef: { current: { sess_1: [quote] } },
      imagesByScopeRef: { current: { sess_1: [image] } },
      documentsByScopeRef: { current: { sess_1: [doc] } },
    });

    await harness.actions.sendPrompt(undefined, undefined, { onAccepted });

    expect(getComposerText()).toBe('Keep this unsent draft intact');
    expect(onAccepted).not.toHaveBeenCalled();
    expect(harness.clearQuotes).not.toHaveBeenCalled();
    expect(harness.clearImageAttachments).not.toHaveBeenCalled();
    expect(harness.clearDocumentAttachments).not.toHaveBeenCalled();

    const assistantErr = harness.getSessions()[0]?.entries.find((e) => e.kind === 'assistant');
    expect(assistantErr?.errorCode).toBe('payload_too_large');
    expect(MESSAGES.en.runErrorDiagnosis.payload_too_large.label).toBe('Request payload too large');
    expect(MESSAGES.zh.runErrorDiagnosis.payload_too_large.label).toBe('请求体过大');
  });

  it('keeps an existing queued message editable without auto-retrying a rejected promotion', async () => {
    globalThis.fetch = vi.fn(async () => new Response('', { status: 413 })) as typeof fetch;
    const harness = createRunActionsHarness({
      streamingRunRef: {
        current: {
          runId: 'run_live', sessionId: 'sess_1', startedAtMs: Date.now(),
          thinkingText: '', assistantText: '', activeTools: [], todos: [],
        },
      },
    });
    const queued = { id: 'saved', sessionId: 'sess_1', text: 'Continue', createdAt: 1 };
    const later = { ...queued, id: 'later', text: 'Next', createdAt: 2 };
    harness.deps.setQueuedBySession({ sess_1: [queued, later] });
    expect(await harness.actions.steerActiveRun(queued.text, undefined, queued.id)).toBe(false);
    const queues = harness.getQueued();
    expect(settleSessionQueue(queues, 'sess_1', false).next).toBeUndefined();
    expect(queues.sess_1).toEqual([{ ...queued, paused: 'payload_too_large' }, later]);
    expect(harness.pushToast).toHaveBeenCalledWith(STORE_TOAST_MESSAGES_ZH.toastPayloadTooLarge);
  });

  it('does not resubmit a queued HTTP 413 after a later successful run in the same session', async () => {
    globalThis.fetch = vi.fn(async () => new Response('', { status: 413 })) as typeof fetch;
    const harness = createRunActionsHarness();
    const queued = { id: 'saved', sessionId: 'sess_1', text: 'Continue', createdAt: 1, documents: [makeExistingDocument('doc', 64)] };
    harness.deps.setQueuedBySession({ sess_1: [queued] });
    await harness.actions.sendPrompt(queued.text, queued.sessionId, { queuedId: queued.id, documents: queued.documents });
    const queues = harness.getQueued();
    expect(settleSessionQueue(queues, 'sess_1', false).next).toBeUndefined();
    expect(queues.sess_1).toEqual([{ ...queued, paused: 'payload_too_large' }]);
    const other = { ...queued, id: 'other', sessionId: 'sess_2' };
    expect(settleSessionQueue({ ...queues, sess_2: [other] }, 'sess_1', false).next).toBe(other);
  });

  it('drops HTTP 413 steer without re-queuing, preserves composer inputs, and shows payload-too-large toast', async () => {
    globalThis.fetch = vi.fn(async () => new Response(
      JSON.stringify({ ok: false, error: 'payload_too_large' }),
      { status: 413, headers: { 'Content-Type': 'application/json' } },
    )) as typeof fetch;

    expect(await productSseClient.steerActiveProductRun(
      'http://127.0.0.1:4390',
      'server-hub',
      'run_live',
      'oversized steer',
    )).toBe('payload_too_large');

    const onAccepted = vi.fn();
    const harness = createRunActionsHarness({
      streamingRunRef: {
        current: {
          runId: 'run_live',
          sessionId: 'sess_1',
          startedAtMs: Date.now(),
          thinkingText: '',
          assistantText: '',
          activeTools: [],
          todos: [],
        },
      },
    });

    const accepted = await harness.actions.steerActiveRun('oversized steer', undefined, {
      targetSessionId: 'sess_1',
      onAccepted,
    });

    expect(accepted).toBe(false);
    expect(onAccepted).not.toHaveBeenCalled();
    expect(harness.getQueued().sess_1 ?? []).toHaveLength(0);
    expect(harness.pushToast).toHaveBeenCalledWith(STORE_TOAST_MESSAGES_ZH.toastPayloadTooLarge);
  });
});
