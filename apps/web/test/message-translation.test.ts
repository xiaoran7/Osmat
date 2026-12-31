/**
 * Behavioral tests for inline message translation store, cache, abort isolation, and UI components
 * (`message-translation.test.ts`).
 * Author: Tanner
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { clearPlatformTenantCaches } from '../src/lib/platformCacheReset';
import {
  closeMessageTranslation,
  getMessageTranslationSnapshot,
  getPreferredTranslateLanguage,
  clearMessageTranslations,
  retryMessageTranslation,
  startMessageTranslation,
  stopMessageTranslation,
  toggleMessageTranslationCollapsed,
  TRANSLATE_LANG_STORAGE_KEY,
} from '../src/state/messageTranslationStore';

function makeSseResponse(chunks: string[]): Response {
  const encoder = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(encoder.encode(chunk));
      controller.close();
    },
  });
  return new Response(stream, {
    status: 200,
    headers: { 'Content-Type': 'text/event-stream; charset=utf-8' },
  });
}

afterEach(() => {
  clearMessageTranslations();
  vi.unstubAllGlobals();
});

describe('messageTranslationStore', () => {
  it('clears translated text and aborts pending requests on platform sign-out', async () => {
    const response = () => makeSseResponse([
      'event: text_delta\ndata: {"delta":"old result"}\n\n',
      'event: done\ndata: {"type":"done"}\n\n',
    ]);
    const delayed = Promise.withResolvers<Response>();
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValueOnce(response()).mockReturnValueOnce(delayed.promise);
    await startMessageTranslation('shared', 'same text', 'en', { fetchImpl });
    expect(getMessageTranslationSnapshot('shared')?.text).toBe('old result');
    const pending = startMessageTranslation('pending', 'another text', 'en', { fetchImpl });
    clearPlatformTenantCaches();
    delayed.resolve(response());
    await pending;
    expect(fetchImpl.mock.calls[1]?.[1]?.signal?.aborted).toBe(true);
    expect(getMessageTranslationSnapshot('shared')).toBeNull();
    expect(getMessageTranslationSnapshot('pending')).toBeNull();
  });

  it('replaces same-id translations on source changes and ignores late deltas after retry', async () => {
    const response = (delta: string) => makeSseResponse([
      `event: text_delta\ndata: ${JSON.stringify({ type: 'text_delta', delta })}\n\n`,
      'event: done\ndata: {"type":"done"}\n\n',
    ]);
    let resolveOld!: (value: Response) => void;
    const fetchImpl = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(response('first'))
      .mockResolvedValueOnce(response('second'))
      .mockImplementationOnce(() => new Promise<Response>((resolve) => { resolveOld = resolve; }))
      .mockResolvedValueOnce(response('last'));
    await startMessageTranslation('shared', 'first source', 'en', { fetchImpl });
    await startMessageTranslation('shared', 'second source', 'en', { fetchImpl });
    expect(getMessageTranslationSnapshot('shared')?.text).toBe('second');
    const delayed = retryMessageTranslation('shared', 'second source', { fetchImpl });
    await retryMessageTranslation('shared', 'second source', { fetchImpl });
    resolveOld(response('outdated'));
    await delayed;
    expect(getMessageTranslationSnapshot('shared')).toMatchObject({ status: 'done', text: 'last' });
    const { resetRemoteConnectionCaches } = await import('../src/state/useAgentHubEndpoint');
    resetRemoteConnectionCaches();
    expect(getMessageTranslationSnapshot('shared')).toBeNull();
  });

  it('streams SSE deltas, caches by messageId + targetLanguage, and persists preferred language', async () => {
    const storage = new Map<string, string>();
    vi.stubGlobal('window', {
      location: { hostname: '127.0.0.1', protocol: 'http:', origin: 'http://127.0.0.1:4390', port: '4390', pathname: '/' },
      localStorage: {
        getItem: (k: string) => storage.get(k) ?? null,
        setItem: (k: string, v: string) => { storage.set(k, v); },
        removeItem: (k: string) => { storage.delete(k); },
      },
    });

    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(
      makeSseResponse([
        'event: text_delta\ndata: {"type":"text_delta","delta":"你好，"}\n\n',
        'event: text_delta\ndata: {"type":"text_delta","delta":"世界！"}\n\n',
        'event: done\ndata: {"type":"done","stopReason":"end_turn","ttftMs":4,"usage":{"inputTokens":5,"outputTokens":4,"cacheReadTokens":0,"cacheWriteTokens":0}}\n\n',
      ]),
    );

    await startMessageTranslation('msg-1', 'Hello, world!', 'zh-CN', { fetchImpl: fetchMock });

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(storage.get(TRANSLATE_LANG_STORAGE_KEY)).toBe('zh-CN');
    expect(getPreferredTranslateLanguage()).toBe('zh-CN');

    const doneSnap = getMessageTranslationSnapshot('msg-1');
    expect(doneSnap).toMatchObject({
      messageId: 'msg-1',
      open: true,
      collapsed: false,
      targetLanguage: 'zh-CN',
      status: 'done',
      text: '你好，世界！',
    });

    // Closing and re-opening the same language uses the session-memory cache without a second API call
    closeMessageTranslation('msg-1');
    expect(getMessageTranslationSnapshot('msg-1')).toBeNull();

    await startMessageTranslation('msg-1', 'Hello, world!', 'zh-CN', { fetchImpl: fetchMock });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(getMessageTranslationSnapshot('msg-1')).toMatchObject({
      open: true,
      status: 'done',
      text: '你好，世界！',
    });

    // Collapsing toggles collapsed state without clearing text
    toggleMessageTranslationCollapsed('msg-1');
    expect(getMessageTranslationSnapshot('msg-1')?.collapsed).toBe(true);
  });

  it('isolates AbortController per translation so stopping one message never aborts another', async () => {
    const signals = new Map<string, AbortSignal>();
    const releaseB = Promise.withResolvers<void>();

    const fetchMock = vi.fn<typeof fetch>().mockImplementation(async (_input, init) => {
      const body = JSON.parse(String(init?.body ?? '{}')) as { text: string };
      const signal = init!.signal!;
      signals.set(body.text, signal);

      if (body.text === 'msg-a-text') {
        const encoder = new TextEncoder();
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(encoder.encode('event: text_delta\ndata: {"type":"text_delta","delta":"部分译文"}\n\n'));
            signal.addEventListener('abort', () => {
              controller.error(new DOMException('Aborted', 'AbortError'));
            }, { once: true });
          },
        });
        return new Response(stream, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
      }

      await releaseB.promise;
      return makeSseResponse([
        'event: text_delta\ndata: {"type":"text_delta","delta":"B 完成"}\n\n',
        'event: done\ndata: {"type":"done","stopReason":"end_turn","ttftMs":1,"usage":{"inputTokens":1,"outputTokens":1,"cacheReadTokens":0,"cacheWriteTokens":0}}\n\n',
      ]);
    });

    const pA = startMessageTranslation('msg-a', 'msg-a-text', 'zh-CN', { fetchImpl: fetchMock });
    const pB = startMessageTranslation('msg-b', 'msg-b-text', 'zh-CN', { fetchImpl: fetchMock });

    // Wait a tick for msg-a's first delta to arrive
    await vi.waitFor(() => {
      expect(getMessageTranslationSnapshot('msg-a')?.text).toBe('部分译文');
    });

    stopMessageTranslation('msg-a');
    await pA;

    expect(signals.get('msg-a-text')?.aborted).toBe(true);
    expect(signals.get('msg-b-text')?.aborted).toBe(false);
    expect(getMessageTranslationSnapshot('msg-a')).toMatchObject({
      open: true,
      status: 'stopped',
      text: '部分译文',
    });

    releaseB.resolve();
    await pB;
    expect(getMessageTranslationSnapshot('msg-b')).toMatchObject({
      open: true,
      status: 'done',
      text: 'B 完成',
    });
  });

  it('surfaces HTTP 503 missing_model cleanly and supports retry', async () => {
    const fetchMock = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ ok: false, error: 'missing_model', message: 'No model configured.' }), {
          status: 503,
          headers: { 'Content-Type': 'application/json' },
        }),
      )
      .mockResolvedValueOnce(
        makeSseResponse([
          'event: text_delta\ndata: {"type":"text_delta","delta":"Retry succeeded"}\n\n',
          'event: done\ndata: {"type":"done","stopReason":"end_turn","ttftMs":2,"usage":{"inputTokens":2,"outputTokens":2,"cacheReadTokens":0,"cacheWriteTokens":0}}\n\n',
        ]),
      );

    await startMessageTranslation('msg-err', '你好', 'en', { fetchImpl: fetchMock });
    expect(getMessageTranslationSnapshot('msg-err')).toMatchObject({
      open: true,
      status: 'error',
      errorCode: 'missing_model',
    });

    await retryMessageTranslation('msg-err', '你好', { fetchImpl: fetchMock });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(getMessageTranslationSnapshot('msg-err')).toMatchObject({
      open: true,
      status: 'done',
      text: 'Retry succeeded',
    });
  });

  it.each(['eof', 'length'])('keeps partial translations retryable after %s instead of caching success', async ending => {
    const fetchMock = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(
        makeSseResponse([
          'event: text_delta\ndata: {"type":"text_delta","delta":"hello"}\n\n',
          ...(ending === 'length' ? ['event: done\ndata: {"type":"done","stopReason":"length"}\n\n'] : []),
        ]),
      )
      .mockResolvedValueOnce(
        makeSseResponse([
          'event: text_delta\ndata: {"type":"text_delta","delta":"hello world"}\n\n',
          'event: done\ndata: {"type":"done","stopReason":"end_turn","ttftMs":2,"usage":{"inputTokens":2,"outputTokens":2,"cacheReadTokens":0,"cacheWriteTokens":0}}\n\n',
        ]),
      );

    await startMessageTranslation('msg-eof', '你好，世界', 'en', { fetchImpl: fetchMock });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(getMessageTranslationSnapshot('msg-eof')).toMatchObject({
      open: true,
      targetLanguage: 'en',
      status: 'error',
      errorCode: 'incomplete_stream',
      text: 'hello',
    });

    // Closing and re-opening the same message+language must NOT reuse the incomplete cache entry
    closeMessageTranslation('msg-eof');
    expect(getMessageTranslationSnapshot('msg-eof')).toBeNull();

    await startMessageTranslation('msg-eof', '你好，世界', 'en', { fetchImpl: fetchMock });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(getMessageTranslationSnapshot('msg-eof')).toMatchObject({
      open: true,
      targetLanguage: 'en',
      status: 'done',
      text: 'hello world',
    });
  });
});

describe('MessageTranslationBlock & AgentHubMessageCard rendering', () => {
  it('renders collapsible panel controls for done, error, and remote AgentHub assistant cards', async () => {
    const { createElement } = await import('react');
    const { renderToStaticMarkup } = await import('react-dom/server');
    const { MessageTranslationBlock } = await import('../src/components/MessageTranslationBlock');
    const { AgentHubMessageCard } = await import('../src/components/AgentHubMessageCard');

    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(
      makeSseResponse([
        'event: text_delta\ndata: {"type":"text_delta","delta":"已翻译内容 `keep_id`"}\n\n',
        'event: done\ndata: {"type":"done","stopReason":"end_turn","ttftMs":2,"usage":{"inputTokens":2,"outputTokens":2,"cacheReadTokens":0,"cacheWriteTokens":0}}\n\n',
      ]),
    );
    await startMessageTranslation('ah-msg-1', 'Translated `keep_id`', 'zh-CN', { fetchImpl: fetchMock });

    const blockHtml = renderToStaticMarkup(
      createElement(MessageTranslationBlock, { messageId: 'ah-msg-1', sourceText: 'Translated `keep_id`', isEn: false }),
    );
    expect(blockHtml).toContain('msg-translation-panel');
    expect(blockHtml).toContain('译文 · 简体中文');
    expect(blockHtml).toContain('已翻译内容');
    expect(blockHtml).toContain('keep_id');
    expect(blockHtml).toContain('复制');
    expect(blockHtml).toContain('重试');
    expect(blockHtml).toContain('关闭');

    const differentSource = renderToStaticMarkup(
      createElement(MessageTranslationBlock, { messageId: 'ah-msg-1', sourceText: 'Different remote reply', isEn: false }),
    );
    expect(differentSource).toBe('');
    const cardHtml = renderToStaticMarkup(
      createElement(AgentHubMessageCard, {
        item: { id: 'ah-msg-1', kind: 'assistant', text: 'Translated `keep_id`' },
        agent: 'codex',
        runnerLabel: 'workstation',
        showFooterActions: true,
        isEn: false,
      }),
    );
    expect(cardHtml).toContain('Translated');
    expect(cardHtml).toContain('data-translation-message-id="ah-msg-1"');
    expect(cardHtml).toContain('已翻译内容');

    const errFetch = vi.fn<typeof fetch>().mockResolvedValue(
      new Response(JSON.stringify({ ok: false, error: 'missing_model' }), {
        status: 503,
        headers: { 'Content-Type': 'application/json' },
      }),
    );
    await startMessageTranslation('ah-msg-err', 'Hello', 'en', { fetchImpl: errFetch });
    const errHtml = renderToStaticMarkup(
      createElement(MessageTranslationBlock, { messageId: 'ah-msg-err', sourceText: 'Hello', isEn: true }),
    );
    expect(errHtml).toContain('role="alert"');
    expect(errHtml).toContain('No default model is configured');
    expect(errHtml).toContain('Retry');
  });
});
