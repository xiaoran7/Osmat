import { describe, expect, it } from 'vitest';
import { classifyMagpieModel, resolveModelListUrl, streamWireModelTurn } from '../src/index.js';

function sseResponse(payload: string): Response {
  const bytes = new TextEncoder().encode(payload);
  return new Response(
    new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(bytes);
        controller.close();
      },
    }),
    { status: 200, headers: { 'Content-Type': 'text/event-stream' } },
  );
}

describe('Wire client direct native vs OpenAI-compatible endpoint routing', () => {
  it('routes bare anthropic/* models on direct api.anthropic.com to /v1/messages and on OpenAI-compat proxies to /v1/chat/completions', async () => {
    const bareClaude = classifyMagpieModel({ id: 'anthropic/claude-sonnet-4-6', owned_by: 'anthropic' });
    expect(bareClaude.preferredWireApi).toBe('openai-completions');

    const seenUrls: string[] = [];
    const directRes = await streamWireModelTurn({
      endpointBase: 'https://api.anthropic.com',
      apiKey: 'sk-ant-test',
      sessionId: 'sess_direct_anth',
      model: bareClaude,
      systemBlocks: [],
      messages: [{ role: 'user', content: 'hi' }],
      tools: [],
      fetchImpl: async (url) => {
        seenUrls.push(String(url));
        return sseResponse(
          'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"ok"}}\n\n' +
            'event: message_stop\ndata: {"type":"message_stop"}\n\n',
        );
      },
    });
    expect(directRes.ok).toBe(true);
    expect(directRes.protocolUsed).toBe('anthropic-messages');
    expect(seenUrls[0]).toBe('https://api.anthropic.com/v1/messages');

    const proxyRes = await streamWireModelTurn({
      endpointBase: 'https://openrouter.ai/api/v1',
      apiKey: 'sk-or-test',
      sessionId: 'sess_proxy_anth',
      model: bareClaude,
      systemBlocks: [],
      messages: [{ role: 'user', content: 'hi' }],
      tools: [],
      fetchImpl: async (url) => {
        seenUrls.push(String(url));
        return sseResponse(
          'data: {"choices":[{"delta":{"content":"ok"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
        );
      },
    });
    expect(proxyRes.ok).toBe(true);
    expect(proxyRes.protocolUsed).toBe('openai-completions');
    expect(seenUrls[1]).toBe('https://openrouter.ai/api/v1/chat/completions');
  });

  it('routes bare google/* models on direct generativelanguage.googleapis.com to /v1beta and keeps /openai compat on completions', async () => {
    const bareGemini = classifyMagpieModel({ id: 'google/gemini-2.5-pro', owned_by: 'google' });
    expect(bareGemini.preferredWireApi).toBe('openai-completions');

    const seenUrls: string[] = [];
    const geminiRes = await streamWireModelTurn({
      endpointBase: 'https://generativelanguage.googleapis.com/v1beta',
      apiKey: 'AIza-test',
      sessionId: 'sess_direct_gem',
      model: bareGemini,
      systemBlocks: [],
      messages: [{ role: 'user', content: 'hi' }],
      tools: [],
      fetchImpl: async (url) => {
        seenUrls.push(String(url));
        return sseResponse(
          'data: {"candidates":[{"content":{"parts":[{"text":"gem-ok"}]},"finishReason":"STOP"}]}\n\n',
        );
      },
    });
    expect(geminiRes.ok).toBe(true);
    expect(geminiRes.protocolUsed).toBe('gemini-generate-content');
    expect(seenUrls[0]).toContain('generativelanguage.googleapis.com/v1beta/models/gemini-2.5-pro:streamGenerateContent');

    const compatRes = await streamWireModelTurn({
      endpointBase: 'https://generativelanguage.googleapis.com/v1beta/openai',
      apiKey: 'AIza-test',
      sessionId: 'sess_compat_gem',
      model: bareGemini,
      systemBlocks: [],
      messages: [{ role: 'user', content: 'hi' }],
      tools: [],
      fetchImpl: async (url) => {
        seenUrls.push(String(url));
        return sseResponse(
          'data: {"choices":[{"delta":{"content":"compat-ok"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
        );
      },
    });
    expect(compatRes.ok).toBe(true);
    expect(compatRes.protocolUsed).toBe('openai-completions');
    expect(seenUrls[1]).toBe('https://generativelanguage.googleapis.com/v1beta/openai/chat/completions');
  });

  it('lists models from the versioned Google OpenAI-compat base without inserting /v1', () => {
    expect(resolveModelListUrl('https://generativelanguage.googleapis.com/v1beta/openai/')).toBe(
      'https://generativelanguage.googleapis.com/v1beta/openai/models',
    );
    expect(resolveModelListUrl('https://gateway.example/openai')).toBe('https://gateway.example/openai/models');
    expect(resolveModelListUrl('https://openai')).toBe('https://openai/v1/models');
    expect(resolveModelListUrl('https://gateway.example/openai/v1/')).toBe('https://gateway.example/openai/v1/models');
    expect(resolveModelListUrl('https://api.openai.com')).toBe('https://api.openai.com/v1/models');
  });
});
