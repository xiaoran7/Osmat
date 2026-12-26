import { describe, expect, it } from 'vitest';
import type { ModelDescriptor, WireImageAttachment, WireTurnRequest } from '@osmat/protocol';
import { buildAnthropicMessagesBody } from '../src/wire-client.js';
import { WIRE_IMAGE_OMITTED_PLACEHOLDER } from '../src/wire-protocol-helpers.js';

const SAMPLE_IMAGE: WireImageAttachment = {
  mediaType: 'image/png',
  dataBase64: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
};

const TEXT_ONLY_CLAUDE: ModelDescriptor = {
  id: 'claude-text-only-proxy',
  label: 'Claude Text Only',
  provider: 'anthropic',
  contextWindow: 200_000,
  maxOutputTokens: 8192,
  reasoning: true,
  modalities: { input: ['text'], output: ['text'] },
  modalitiesUnknown: false,
  preferredWireApi: 'anthropic-messages',
};

const VISION_CLAUDE: ModelDescriptor = {
  ...TEXT_ONLY_CLAUDE,
  id: 'claude-sonnet-4-6',
  label: 'Claude Sonnet 4.6',
  modalities: { input: ['text', 'image'], output: ['text'] },
};

describe('Anthropic wire builder: text-only image placeholder + whitespace filtering + thinking order', () => {
  it('preserves omitted placeholder for image-only turns on text-only models while filtering whitespace and hoisting thinking blocks', () => {
    const req: WireTurnRequest = {
      endpointBase: 'https://api.anthropic.com',
      apiKey: 'sk-ant-test',
      sessionId: 'sess_anth_combo',
      model: TEXT_ONLY_CLAUDE,
      systemBlocks: ['   ', 'Core system prompt', '\n\t'],
      tools: [],
      messages: [
        // Leading whitespace-only user turn (no images) merged with image-only user turn
        { role: 'user', content: '   ' },
        { role: 'user', content: '  \n', images: [SAMPLE_IMAGE] },
        // Consecutive assistant turns where the second carries thinking + redacted_thinking
        {
          role: 'assistant',
          content: 'Inspecting screen',
          toolCalls: [{ id: 'tc_1', name: 'phone_screen_observe', input: {} }],
        },
        {
          role: 'assistant',
          content: 'Additional note',
          thinking: 'reasoning trace',
          thinkingSignature: 'sig_abc',
          redactedThinking: 'redacted_xyz',
        },
        // Visual tool_result followed by whitespace-only user turn and an image-only user follow-up
        {
          role: 'tool_result',
          toolCallId: 'tc_1',
          toolName: 'phone_screen_observe',
          content: 'Screen observed',
          images: [SAMPLE_IMAGE],
        },
        { role: 'user', content: '  \t\n ' },
        { role: 'user', content: '', images: [SAMPLE_IMAGE] },
      ],
    };

    const body = buildAnthropicMessagesBody(req);

    // Zero image payloads leak to explicit text-only model
    expect(JSON.stringify(body)).not.toContain('"type":"image"');

    // Whitespace-only system blocks are filtered out
    expect(body.system).toEqual([
      { type: 'text', text: 'Core system prompt', cache_control: { type: 'ephemeral' } },
    ]);

    const messages = body.messages as Array<{ role: string; content: string | Array<Record<string, unknown>> }>;
    expect(messages).toHaveLength(3);

    // 1. Merged leading user turn drops whitespace-only text block and keeps omitted placeholder
    expect(messages[0]).toEqual({
      role: 'user',
      content: [{ type: 'text', text: WIRE_IMAGE_OMITTED_PLACEHOLDER }],
    });

    // 2. Merged consecutive assistant turns hoist thinking + redacted_thinking ahead of text/tool_use
    const assistantBlocks = messages[1]!.content as Array<Record<string, unknown>>;
    expect(assistantBlocks.map((b) => b.type)).toEqual([
      'thinking',
      'redacted_thinking',
      'text',
      'tool_use',
      'text',
    ]);
    expect(assistantBlocks[0]).toEqual({ type: 'thinking', thinking: 'reasoning trace', signature: 'sig_abc' });
    expect(assistantBlocks[1]).toEqual({ type: 'redacted_thinking', data: 'redacted_xyz' });

    // 3. Final user turn keeps stripped tool_result + omitted placeholder, skips whitespace-only turn,
    //    and attaches ephemeral cache_control to the placeholder block
    expect(messages[2]).toEqual({
      role: 'user',
      content: [
        {
          type: 'tool_result',
          tool_use_id: 'tc_1',
          content: 'Screen observed',
          is_error: false,
        },
        {
          type: 'text',
          text: WIRE_IMAGE_OMITTED_PLACEHOLDER,
          cache_control: { type: 'ephemeral' },
        },
      ],
    });
  });

  it('skips attaching cache_control to whitespace-only leading user turns with no images', () => {
    const body = buildAnthropicMessagesBody({
      endpointBase: 'https://api.anthropic.com',
      apiKey: 'sk-ant-test',
      sessionId: 'sess_anth_ws_only',
      model: TEXT_ONLY_CLAUDE,
      systemBlocks: [],
      tools: [],
      messages: [{ role: 'user', content: '   \n' }],
    });

    const messages = body.messages as Array<{ role: string; content: unknown }>;
    expect(messages).toEqual([{ role: 'user', content: '   \n' }]);
    expect(JSON.stringify(body)).not.toContain('cache_control');
  });

  it('preserves image blocks on vision models while still filtering whitespace and hoisting thinking', () => {
    const body = buildAnthropicMessagesBody({
      endpointBase: 'https://api.anthropic.com',
      apiKey: 'sk-ant-test',
      sessionId: 'sess_anth_vision_combo',
      model: VISION_CLAUDE,
      systemBlocks: ['\t', 'Vision prompt'],
      tools: [],
      messages: [
        { role: 'user', content: '   ', images: [SAMPLE_IMAGE] },
        { role: 'assistant', content: 'First' },
        { role: 'assistant', content: 'Second', thinking: 't1', thinkingSignature: 's1' },
        { role: 'user', content: '   ' },
        { role: 'user', content: '', images: [SAMPLE_IMAGE] },
      ],
    });

    expect(body.system).toEqual([
      { type: 'text', text: 'Vision prompt', cache_control: { type: 'ephemeral' } },
    ]);
    const messages = body.messages as Array<{ role: string; content: Array<Record<string, unknown>> }>;
    expect(messages[0]!.content).toEqual([
      {
        type: 'image',
        source: { type: 'base64', media_type: 'image/png', data: SAMPLE_IMAGE.dataBase64 },
      },
    ]);
    expect(messages[1]!.content.map((b) => b.type)).toEqual(['thinking', 'text', 'text']);
    expect(messages[2]!.content).toEqual([
      {
        type: 'image',
        source: { type: 'base64', media_type: 'image/png', data: SAMPLE_IMAGE.dataBase64 },
        cache_control: { type: 'ephemeral' },
      },
    ]);
  });
});
