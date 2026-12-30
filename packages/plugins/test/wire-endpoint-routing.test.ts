import { describe, expect, it } from 'vitest';
import {
  classifyModel,
  normalizeWireEndpointBase,
  resolveModelListUrl,
  resolveWireEndpointUrl,
  streamWireModelTurn,
} from '../src/index.js';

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
    const bareClaude = classifyModel({ id: 'anthropic/claude-sonnet-4-6', owned_by: 'anthropic' });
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
    const bareGemini = classifyModel({ id: 'google/gemini-2.5-pro', owned_by: 'google' });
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

  it('lists models from native Gemini /v1beta and versioned OpenAI-compat bases accurately', () => {
    expect(resolveModelListUrl('https://generativelanguage.googleapis.com/v1beta')).toBe(
      'https://generativelanguage.googleapis.com/v1beta/models',
    );
    expect(resolveModelListUrl('https://generativelanguage.googleapis.com/v1beta/')).toBe(
      'https://generativelanguage.googleapis.com/v1beta/models',
    );
    expect(resolveModelListUrl('https://generativelanguage.googleapis.com')).toBe(
      'https://generativelanguage.googleapis.com/v1beta/models',
    );
    expect(resolveModelListUrl('https://generativelanguage.googleapis.com/v1beta/models')).toBe(
      'https://generativelanguage.googleapis.com/v1beta/models',
    );
    expect(resolveModelListUrl('https://gemini-proxy.example/v1beta')).toBe(
      'https://gemini-proxy.example/v1beta/models',
    );
    expect(resolveModelListUrl('https://generativelanguage.googleapis.com/v1beta/openai/')).toBe(
      'https://generativelanguage.googleapis.com/v1beta/openai/models',
    );
    expect(resolveModelListUrl('https://gateway.example/openai')).toBe('https://gateway.example/openai/models');
    expect(resolveModelListUrl('https://openai')).toBe('https://openai/v1/models');
    expect(resolveModelListUrl('https://gateway.example/openai/v1/')).toBe('https://gateway.example/openai/v1/models');
    expect(resolveModelListUrl('https://api.openai.com')).toBe('https://api.openai.com/v1/models');
  });

  it('maps Gemini inputTokenLimit, outputTokenLimit, thinking, and native wire protocol metadata', () => {
    const geminiPro = classifyModel({
      id: 'gemini-2.5-pro',
      display_name: 'Gemini 2.5 Pro',
      inputTokenLimit: 1_048_576,
      outputTokenLimit: 65_536,
      thinking: true,
      supportedGenerationMethods: ['generateContent', 'countTokens'],
    });
    expect(geminiPro.contextWindow).toBe(1_048_576);
    expect(geminiPro.maxOutputTokens).toBe(65_536);
    expect(geminiPro.reasoning).toBe(true);
    expect(geminiPro.contextWindowUnknown).toBeUndefined();
    expect(geminiPro.maxOutputTokensUnknown).toBeUndefined();
    expect(geminiPro.reasoningUnknown).toBeUndefined();
    expect(geminiPro.preferredWireApi).toBe('gemini-generate-content');

    const geminiNonThinking = classifyModel({
      id: 'gemini-2.0-flash',
      inputTokenLimit: 1_048_576,
      outputTokenLimit: 8_192,
      thinking: false,
    });
    expect(geminiNonThinking.reasoning).toBe(false);
    expect(geminiNonThinking.reasoningUnknown).toBeUndefined();
    expect(geminiNonThinking.supportedEffortsUnknown).toBeUndefined();
    expect(geminiNonThinking.preferredWireApi).toBe('gemini-generate-content');
  });

  it('preserves versioned non-/v1 provider prefixes (/v2, /v3, /v4) across normalization, turn routing, and model discovery', async () => {
    const providerCases = [
      {
        base: 'https://ark.cn-beijing.volces.com/api/v3',
        chat: 'https://ark.cn-beijing.volces.com/api/v3/chat/completions',
        responses: 'https://ark.cn-beijing.volces.com/api/v3/responses',
        messages: 'https://ark.cn-beijing.volces.com/api/v3/messages',
        models: 'https://ark.cn-beijing.volces.com/api/v3/models',
      },
      {
        base: 'https://open.bigmodel.cn/api/paas/v4',
        chat: 'https://open.bigmodel.cn/api/paas/v4/chat/completions',
        responses: 'https://open.bigmodel.cn/api/paas/v4/responses',
        messages: 'https://open.bigmodel.cn/api/paas/v4/messages',
        models: 'https://open.bigmodel.cn/api/paas/v4/models',
      },
      {
        base: 'https://qianfan.baidubce.com/v2',
        chat: 'https://qianfan.baidubce.com/v2/chat/completions',
        responses: 'https://qianfan.baidubce.com/v2/responses',
        messages: 'https://qianfan.baidubce.com/v2/messages',
        models: 'https://qianfan.baidubce.com/v2/models',
      },
    ];

    for (const c of providerCases) {
      expect(normalizeWireEndpointBase(`${c.base}/`)).toBe(c.base);
      expect(normalizeWireEndpointBase(`${c.chat}?foo=1#frag`)).toBe(c.base);
      expect(normalizeWireEndpointBase(`${c.responses}/?trace=1`)).toBe(c.base);
      expect(normalizeWireEndpointBase(`${c.messages}#top`)).toBe(c.base);
      expect(normalizeWireEndpointBase(`${c.models}?page=1`)).toBe(c.base);

      expect(resolveWireEndpointUrl(c.base, 'openai-completions')).toBe(c.chat);
      expect(resolveWireEndpointUrl(`${c.chat}?foo=1#frag`, 'openai-completions')).toBe(c.chat);
      expect(resolveWireEndpointUrl(c.base, 'openai-responses')).toBe(c.responses);
      expect(resolveWireEndpointUrl(`${c.responses}/?trace=1`, 'openai-responses')).toBe(c.responses);
      expect(resolveWireEndpointUrl(c.base, 'anthropic-messages')).toBe(c.messages);
      expect(resolveWireEndpointUrl(`${c.messages}?beta=true`, 'anthropic-messages')).toBe(c.messages);

      expect(resolveModelListUrl(c.base)).toBe(c.models);
      expect(resolveModelListUrl(`${c.chat}?foo=1#frag`)).toBe(c.models);
      expect(resolveModelListUrl(`${c.models}#list`)).toBe(c.models);
    }

    // Host-only URL like https://v2 must not be treated as a path-level version prefix
    expect(normalizeWireEndpointBase('https://v2/')).toBe('https://v2');
    expect(resolveWireEndpointUrl('https://v2', 'openai-completions')).toBe('https://v2/v1/chat/completions');
    expect(resolveWireEndpointUrl('https://v2', 'openai-responses')).toBe('https://v2/v1/responses');
    expect(resolveWireEndpointUrl('https://v2', 'anthropic-messages')).toBe('https://v2/v1/messages');
    expect(resolveModelListUrl('https://v2')).toBe('https://v2/v1/models');

    // Existing /v1, /v1beta, and /openai behavior stays unchanged
    expect(resolveWireEndpointUrl('https://api.openai.com/v1', 'openai-completions')).toBe(
      'https://api.openai.com/v1/chat/completions',
    );
    expect(resolveWireEndpointUrl('https://gemini-proxy.example/v1beta', 'openai-completions')).toBe(
      'https://gemini-proxy.example/v1/chat/completions',
    );
    expect(
      resolveWireEndpointUrl('https://gemini-proxy.example/v1beta', 'gemini-generate-content', 'gemini-2.5-pro'),
    ).toBe('https://gemini-proxy.example/v1beta/models/gemini-2.5-pro:streamGenerateContent?alt=sse');
    expect(resolveWireEndpointUrl('https://gateway.example/openai', 'openai-completions')).toBe(
      'https://gateway.example/openai/chat/completions',
    );

    // End-to-end streamWireModelTurn sends requests to the preserved versioned URL
    const model = classifyModel({ id: 'doubao-seed-1-6', owned_by: 'volcengine' });
    const seenUrls: string[] = [];
    const res = await streamWireModelTurn({
      endpointBase: 'https://ark.cn-beijing.volces.com/api/v3/chat/completions?foo=1',
      apiKey: 'sk-synthetic-ark-test',
      sessionId: 'sess_ark_v3',
      model,
      systemBlocks: [],
      messages: [{ role: 'user', content: 'ping' }],
      tools: [],
      fetchImpl: async (url) => {
        seenUrls.push(String(url));
        return sseResponse(
          'data: {"choices":[{"delta":{"content":"pong"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
        );
      },
    });
    expect(res.ok).toBe(true);
    expect(seenUrls).toEqual(['https://ark.cn-beijing.volces.com/api/v3/chat/completions']);
  });
});
