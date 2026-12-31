import { describe, expect, it } from 'vitest';
import type { ModelDescriptor, WireTurnRequest } from '@osmat/protocol';
import {
  buildGeminiGenerateContentBody,
  GEMINI_SKIP_THOUGHT_SIGNATURE_VALIDATOR,
  requiresGeminiThoughtSignature,
} from '../src/index.js';

const BASE_GEMINI_MODEL: ModelDescriptor = {
  id: 'google/gemini-3-pro',
  displayName: 'Gemini 3 Pro',
  provider: 'google',
  tier: 'frontier',
  tierScore: 98,
  tierReasons: ['frontier'],
  contextWindow: 1_000_000,
  maxOutputTokens: 8_192,
  reasoning: true,
  supportedEfforts: ['low', 'medium', 'high'],
  modalities: { input: ['text', 'image'], output: ['text'] },
  preferredWireApi: 'gemini-generate-content',
};

function makeRequest(modelId: string, messages: WireTurnRequest['messages']): WireTurnRequest {
  return {
    endpointBase: 'https://generativelanguage.googleapis.com/v1beta',
    apiKey: 'k',
    sessionId: 's_gem3_sig',
    model: { ...BASE_GEMINI_MODEL, id: modelId },
    effort: 'high',
    systemBlocks: ['System'],
    tools: [],
    messages,
  };
}

function getModelTurns(body: Record<string, unknown>): Array<{ role: string; parts: Array<Record<string, unknown>> }> {
  const contents = body.contents as Array<{ role: string; parts: Array<Record<string, unknown>> }>;
  return contents.filter((c) => c.role === 'model');
}

describe('@osmat/plugins Gemini 3+ thoughtSignature sentinel injection', () => {
  it('matches Gemini 3+ model IDs and excludes Gemini 2.5 and non-Gemini models', () => {
    for (const id of [
      'google/gemini-3-pro',
      'gemini-3-flash',
      'gemini-3.5-pro',
      'models/gemini-3',
      'openrouter/google/gemini-3_exp',
      'google/gemini-4-ultra',
      'google/gemini-10-pro',
      '  GOOGLE/GEMINI-3-PRO-PREVIEW  ',
    ]) {
      expect(requiresGeminiThoughtSignature(id), id).toBe(true);
    }

    for (const id of [
      'google/gemini-2.5-pro',
      'gemini-2.5-flash',
      'gemini-2.0-flash',
      'gemini-1.5-pro',
      'gemini-30b',
      'my-gemini-3-pro',
      'anthropic/claude-opus-4-6',
      'openai/gpt-5.2-codex',
      '',
    ]) {
      expect(requiresGeminiThoughtSignature(id), id).toBe(false);
    }
  });

  it('injects skip_thought_signature_validator onto the first unsigned functionCall only for Gemini 3+ single and parallel turns', () => {
    const messages: WireTurnRequest['messages'] = [
      { role: 'user', content: 'Check two files' },
      {
        role: 'assistant',
        content: '',
        toolCalls: [{ id: 'toolu_single', name: 'read_file', input: { path: 'a.ts' } }],
      },
      { role: 'tool_result', toolCallId: 'toolu_single', toolName: 'read_file', content: 'ok a' },
      {
        role: 'assistant',
        content: 'Inspecting more',
        toolCalls: [
          { id: 'call_p1', name: 'read_file', input: { path: 'b.ts' } },
          { id: 'call_p2', name: 'read_file', input: { path: 'c.ts' }, thoughtSignature: '   ' },
        ],
      },
      { role: 'tool_result', toolCallId: 'call_p1', toolName: 'read_file', content: 'ok b' },
      { role: 'tool_result', toolCallId: 'call_p2', toolName: 'read_file', content: 'ok c' },
    ];

    for (const modelId of ['google/gemini-3-pro', 'gemini-3-flash', 'gemini-3.5-pro']) {
      const modelTurns = getModelTurns(buildGeminiGenerateContentBody(makeRequest(modelId, messages)));
      expect(modelTurns).toHaveLength(2);

      // Turn 1: single unsigned functionCall receives sentinel
      const turn1FnParts = modelTurns[0]!.parts.filter((p) => 'functionCall' in p);
      expect(turn1FnParts).toHaveLength(1);
      expect(turn1FnParts[0]?.thoughtSignature).toBe(GEMINI_SKIP_THOUGHT_SIGNATURE_VALIDATOR);

      // Turn 2: parallel unsigned functionCalls -> first gets sentinel, second stays unsigned
      const turn2FnParts = modelTurns[1]!.parts.filter((p) => 'functionCall' in p);
      expect(turn2FnParts).toHaveLength(2);
      expect(turn2FnParts[0]?.thoughtSignature).toBe(GEMINI_SKIP_THOUGHT_SIGNATURE_VALIDATOR);
      expect(turn2FnParts[1]?.thoughtSignature).toBeUndefined();
    }
  });

  it('preserves real signatures verbatim on Gemini 3 parallel turns without mutating unsigned siblings', () => {
    const body = buildGeminiGenerateContentBody(
      makeRequest('google/gemini-3-pro', [
        { role: 'user', content: 'Run parallel checks' },
        {
          role: 'assistant',
          content: '',
          toolCalls: [
            { id: 'fc_1', name: 'read_file', input: { path: 'a.ts' }, thoughtSignature: 'real_sig_first' },
            { id: 'fc_2', name: 'read_file', input: { path: 'b.ts' } },
          ],
        },
        { role: 'tool_result', toolCallId: 'fc_1', toolName: 'read_file', content: 'ok1' },
        { role: 'tool_result', toolCallId: 'fc_2', toolName: 'read_file', content: 'ok2' },
        {
          role: 'assistant',
          content: '',
          toolCalls: [
            { id: 'fc_3', name: 'read_file', input: { path: 'c.ts' } },
            { id: 'fc_4', name: 'read_file', input: { path: 'd.ts' }, thoughtSignature: 'real_sig_second' },
          ],
        },
        { role: 'tool_result', toolCallId: 'fc_3', toolName: 'read_file', content: 'ok3' },
        { role: 'tool_result', toolCallId: 'fc_4', toolName: 'read_file', content: 'ok4' },
      ]),
    );

    const modelTurns = getModelTurns(body);
    expect(modelTurns).toHaveLength(2);

    // Normal Gemini 3 parallel turn: real signature on first call, second untouched
    const turn1FnParts = modelTurns[0]!.parts.filter((p) => 'functionCall' in p);
    expect(turn1FnParts[0]?.thoughtSignature).toBe('real_sig_first');
    expect(turn1FnParts[1]?.thoughtSignature).toBeUndefined();

    // Malformed history with real signature on non-first call only: do not inject dummy or overwrite real signature
    const turn2FnParts = modelTurns[1]!.parts.filter((p) => 'functionCall' in p);
    expect(turn2FnParts[0]?.thoughtSignature).toBeUndefined();
    expect(turn2FnParts[1]?.thoughtSignature).toBe('real_sig_second');
  });

  it('omits thoughtSignature on unsigned Gemini 2.5 Pro and Flash tool call turns', () => {
    const messages: WireTurnRequest['messages'] = [
      { role: 'user', content: 'Check files' },
      {
        role: 'assistant',
        content: '',
        toolCalls: [
          { id: 'tc_1', name: 'read_file', input: { path: 'a.ts' } },
          { id: 'tc_2', name: 'read_file', input: { path: 'b.ts' } },
        ],
      },
      { role: 'tool_result', toolCallId: 'tc_1', toolName: 'read_file', content: 'ok1' },
      { role: 'tool_result', toolCallId: 'tc_2', toolName: 'read_file', content: 'ok2' },
    ];

    for (const modelId of ['google/gemini-2.5-pro', 'gemini-2.5-flash']) {
      const modelTurns = getModelTurns(buildGeminiGenerateContentBody(makeRequest(modelId, messages)));
      expect(modelTurns).toHaveLength(1);
      const fnParts = modelTurns[0]!.parts.filter((p) => 'functionCall' in p);
      expect(fnParts).toHaveLength(2);
      expect(fnParts[0]?.thoughtSignature).toBeUndefined();
      expect(fnParts[1]?.thoughtSignature).toBeUndefined();
    }
  });
});
