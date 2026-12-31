import { describe, expect, it } from 'vitest';
import type { ModelDescriptor, WireToolSchema, WireTurnRequest } from '@osmat/protocol';
import {
  buildGeminiGenerateContentBody,
  buildOpenAiCompletionsBody,
  buildOpenAiResponsesBody,
  isSamplingLockedForModel,
  resolveGeminiGenerationConfig,
} from '../src/index.js';

/**
 * Regression tests for native Gemini MCP tool schema sanitization,
 * Gemini 2.5 Flash thinking budget capping, and Codex Mini sampling locks.
 * @author Tanner
 */

const GEMINI_FLASH_MODEL: ModelDescriptor = {
  id: 'google/gemini-2.5-flash',
  displayName: 'Gemini 2.5 Flash',
  provider: 'google',
  tier: 'fast',
  tierScore: 85,
  tierReasons: ['fast'],
  contextWindow: 1_000_000,
  maxOutputTokens: 65_536,
  reasoning: true,
  supportedEfforts: ['none', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra', 'persistent'],
  modalities: { input: ['text', 'image'], output: ['text'] },
  preferredWireApi: 'gemini-generate-content',
};

const GEMINI_FLASH_LITE_MODEL: ModelDescriptor = {
  ...GEMINI_FLASH_MODEL,
  id: 'gemini-2.5-flash-lite-preview-06-17',
  displayName: 'Gemini 2.5 Flash-Lite',
};

const GEMINI_PRO_MODEL: ModelDescriptor = {
  ...GEMINI_FLASH_MODEL,
  id: 'google/gemini-2.5-pro',
  displayName: 'Gemini 2.5 Pro',
  tier: 'frontier',
  tierScore: 95,
  tierReasons: ['frontier'],
};

const CODEX_MINI_MODEL: ModelDescriptor = {
  id: 'openai/codex-mini-latest',
  displayName: 'Codex Mini Latest',
  provider: 'openai',
  tier: 'frontier',
  tierScore: 90,
  tierReasons: ['reasoning'],
  contextWindow: 200_000,
  maxOutputTokens: 32_768,
  reasoning: true,
  supportedEfforts: ['low', 'medium', 'high'],
  modalities: { input: ['text'], output: ['text'] },
  preferredWireApi: 'openai-responses',
};

function makeRequest(model: ModelDescriptor, overrides: Partial<WireTurnRequest> = {}): WireTurnRequest {
  return {
    endpointBase: 'https://api.example.com',
    apiKey: 'test-key',
    sessionId: 'sess-wire-contracts',
    model,
    effort: 'high',
    systemBlocks: ['You are Osmat.'],
    messages: [{ role: 'user', content: 'Run check' }],
    tools: [],
    ...overrides,
  };
}

function extractFirstGeminiToolParams(tool: WireToolSchema): Record<string, unknown> {
  const body = buildGeminiGenerateContentBody(
    makeRequest(GEMINI_PRO_MODEL, { effort: 'none', tools: [tool] }),
  );
  const tools = body.tools as Array<{
    functionDeclarations: Array<{ name: string; parameters: Record<string, unknown> }>;
  }>;
  return tools[0]!.functionDeclarations[0]!.parameters;
}

describe('Gemini MCP tool schema sanitization', () => {
  it('preserves prototype-named properties and local definitions as ordinary JSON fields', () => {
    const params = extractFirstGeminiToolParams({
      name: 'field_names',
      description: 'Keep schema field names unchanged',
      inputSchema: {
        type: 'object',
        $defs: { ['__proto__']: { type: 'integer' } },
        properties: { ['__proto__']: { $ref: '#/$defs/__proto__' }, constructor: { type: 'string' } },
        required: ['__proto__'],
      },
    });
    expect(JSON.parse(JSON.stringify(params)).properties).toEqual({
      ['__proto__']: { type: 'integer' },
      constructor: { type: 'string' },
    });
  });

  it('inlines local $defs and definitions $ref pointers, handles sibling reuse, and breaks cycles', () => {
    const params = extractFirstGeminiToolParams({
      name: 'mcp_query',
      description: 'Query external MCP resource',
      inputSchema: {
        $schema: 'https://json-schema.org/draft/2020-12/schema',
        type: 'object',
        $defs: {
          Filter: {
            type: 'object',
            additionalProperties: false,
            properties: {
              field: { type: 'string', examples: ['status'] },
              limit: { type: 'integer', exclusiveMinimum: 0 },
            },
            required: ['field'],
          },
          Node: {
            type: 'object',
            properties: {
              label: { type: 'string' },
              next: { $ref: '#/$defs/Node', description: 'Next recursive node' },
            },
          },
        },
        definitions: {
          Tag: {
            type: 'string',
            format: 'date-time',
          },
        },
        properties: {
          primary: { $ref: '#/$defs/Filter', description: 'Primary filter' },
          secondary: { $ref: '#/$defs/Filter' },
          createdAt: { $ref: '#/definitions/Tag' },
          tree: { $ref: '#/$defs/Node' },
        },
      },
    });

    expect(params.$defs).toBeUndefined();
    expect(params.definitions).toBeUndefined();
    expect(params.$schema).toBeUndefined();

    const props = params.properties as Record<string, Record<string, unknown>>;
    // Sibling reuse of the same $ref must resolve both occurrences.
    expect(props.primary).toEqual({
      type: 'object',
      description: 'Primary filter',
      properties: {
        field: { type: 'string' },
        limit: { type: 'integer' },
      },
      required: ['field'],
    });
    expect(props.secondary).toEqual({
      type: 'object',
      properties: {
        field: { type: 'string' },
        limit: { type: 'integer' },
      },
      required: ['field'],
    });
    expect(props.createdAt).toEqual({ type: 'string', format: 'date-time' });

    // Self-referential $ref cycle terminates with fallback _note object instead of recursing forever.
    const treeProps = (props.tree as Record<string, unknown>).properties as Record<string, Record<string, unknown>>;
    expect(treeProps.label).toEqual({ type: 'string' });
    expect(treeProps.next!.$ref).toBeUndefined();
    expect(treeProps.next!.type).toBe('object');
    expect(treeProps.next!.description).toBe('Next recursive node');
    expect((treeProps.next!.properties as Record<string, unknown>)._note).toBeDefined();
  });

  it('normalizes union types, converts const and non-string enums, and strips unsupported keywords/formats', () => {
    const params = extractFirstGeminiToolParams({
      name: 'mcp_mutate',
      description: 'Mutate with rich Zod/MCP schema',
      inputSchema: {
        type: 'object',
        properties: {
          nullableName: { type: ['string', 'null'], description: 'Optional name' },
          multiType: { type: ['integer', 'string'] },
          versionConst: { const: 2, type: 'integer' },
          numericEnum: { type: 'integer', enum: [1, 2, 3] },
          nullableEnum: { enum: ['open', 'closed', null] },
          validDateTime: { type: 'string', format: 'date-time' },
          validEnumFmt: { type: 'string', format: 'enum', enum: ['a', 'b'] },
          unsupportedUri: { type: 'string', format: 'uri', examples: ['https://example.com'] },
          unsupportedUuid: { type: 'string', format: 'uuid' },
          withCombinators: {
            type: 'string',
            oneOf: [{ type: 'string' }],
            anyOf: [{ type: 'string' }, { type: 'null' }],
            exclusiveMinimum: 1,
            exclusiveMaximum: 10,
            examples: ['alpha'],
          },
          emptyObj: { type: 'object', properties: {} },
        },
      },
    });

    const props = params.properties as Record<string, Record<string, unknown>>;
    expect(props.nullableName).toEqual({ type: 'string', nullable: true, description: 'Optional name' });
    expect(props.multiType).toEqual({ type: 'integer' });
    expect(props.versionConst).toEqual({ type: 'string', enum: ['2'] });
    expect(props.versionConst!.const).toBeUndefined();
    expect(props.numericEnum).toEqual({ type: 'string', enum: ['1', '2', '3'] });
    expect(props.nullableEnum).toEqual({ type: 'string', enum: ['open', 'closed'], nullable: true });
    expect(props.validDateTime).toEqual({ type: 'string', format: 'date-time' });
    expect(props.validEnumFmt).toEqual({ type: 'string', format: 'enum', enum: ['a', 'b'] });
    expect(props.unsupportedUri).toEqual({ type: 'string' });
    expect(props.unsupportedUuid).toEqual({ type: 'string' });
    expect(props.withCombinators).toEqual({ type: 'string' });
    expect((props.emptyObj!.properties as Record<string, unknown>)._note).toBeDefined();
  });

  it('normalizes anyOf/oneOf combinators without sibling type, handles all-null fallback, and preserves outer metadata', () => {
    const params = extractFirstGeminiToolParams({
      name: 'mcp_combinators',
      description: 'Normalize Zod and Pydantic combinators',
      inputSchema: {
        type: 'object',
        $defs: {
          NullSentinel: { const: null },
        },
        properties: {
          optionalTag: {
            anyOf: [{ type: 'string', minLength: 1 }, { type: 'null' }],
            description: 'Optional tag',
          },
          constNullUnion: {
            oneOf: [{ $ref: '#/$defs/NullSentinel' }, { type: 'boolean' }],
            description: 'Flag or null',
          },
          idOrSlug: {
            oneOf: [{ type: 'integer', minimum: 1 }, { type: 'string' }],
            description: 'Numeric ID or slug',
          },
          alwaysNullAnyOf: {
            anyOf: [{ type: 'null' }, { const: null }],
            description: 'Null-only anyOf',
          },
          alwaysNullOneOf: {
            oneOf: [{ type: 'null' }],
          },
        },
      },
    });

    const props = params.properties as Record<string, Record<string, unknown>>;
    expect(props.optionalTag).toEqual({
      type: 'string',
      minLength: 1,
      nullable: true,
      description: 'Optional tag',
    });
    expect(props.constNullUnion).toEqual({
      type: 'boolean',
      nullable: true,
      description: 'Flag or null',
    });
    expect(props.idOrSlug).toEqual({
      type: 'integer',
      minimum: 1,
      description: 'Numeric ID or slug',
    });
    expect(props.alwaysNullAnyOf).toEqual({
      type: 'string',
      nullable: true,
      description: 'Null-only anyOf',
    });
    expect(props.alwaysNullOneOf).toEqual({
      type: 'string',
      nullable: true,
    });
  });

  it('unwraps allOf with $ref merging, breaks cyclic allOf+$ref chains, and strips unsupported Draft 2020-12 keywords', () => {
    const params = extractFirstGeminiToolParams({
      name: 'mcp_allof_and_allowlist',
      description: 'Merge allOf and enforce Gemini v1beta Schema allowlist',
      inputSchema: {
        $id: 'https://example.com/schemas/query.json',
        type: 'object',
        $defs: {
          Filter: {
            type: 'object',
            description: 'Base filter',
            properties: {
              field: { type: 'string' },
              cursor: { anyOf: [{ type: 'string' }, { type: 'null' }] },
            },
            required: ['field'],
          },
          CyclicNode: {
            allOf: [
              {
                type: 'object',
                properties: {
                  id: { type: 'string' },
                },
                required: ['id'],
              },
              {
                properties: {
                  parent: {
                    allOf: [{ $ref: '#/$defs/CyclicNode' }],
                    description: 'Parent cyclic node',
                  },
                },
              },
            ],
          },
        },
        properties: {
          filter: {
            allOf: [
              { $ref: '#/$defs/Filter' },
              {
                properties: {
                  limit: { type: 'integer', minimum: 1, multipleOf: 5 },
                },
                required: ['field', 'limit'],
              },
            ],
            description: 'Query filter override',
            properties: {
              tags: {
                type: 'array',
                items: { type: 'string' },
                uniqueItems: true,
              },
            },
            required: ['tags'],
          },
          tree: { $ref: '#/$defs/CyclicNode' },
          strictMap: {
            type: 'object',
            not: { required: ['forbidden'] },
            patternProperties: { '^x-': { type: 'string' } },
            readOnly: true,
            writeOnly: false,
            properties: {
              name: { type: 'string', not: { enum: ['admin'] } },
            },
          },
        },
      },
    });

    expect(params.$id).toBeUndefined();
    const props = params.properties as Record<string, Record<string, unknown>>;

    expect(props.filter).toEqual({
      type: 'object',
      description: 'Query filter override',
      properties: {
        field: { type: 'string' },
        cursor: { type: 'string', nullable: true },
        limit: { type: 'integer', minimum: 1 },
        tags: { type: 'array', items: { type: 'string' } },
      },
      required: ['field', 'limit', 'tags'],
    });
    expect(props.filter!.allOf).toBeUndefined();

    const treeProps = props.tree!.properties as Record<string, Record<string, unknown>>;
    expect(treeProps.id).toEqual({ type: 'string' });
    expect(treeProps.parent!.type).toBe('object');
    expect(treeProps.parent!.description).toBe('Parent cyclic node');
    expect((treeProps.parent!.properties as Record<string, unknown>)._note).toBeDefined();

    expect(props.strictMap).toEqual({
      type: 'object',
      properties: {
        name: { type: 'string' },
      },
    });
    expect(props.strictMap!.not).toBeUndefined();
    expect(props.strictMap!.patternProperties).toBeUndefined();
    expect(props.strictMap!.readOnly).toBeUndefined();
    expect(props.strictMap!.writeOnly).toBeUndefined();
  });
});

describe('Gemini 2.5 Flash thinking budget cap', () => {
  it('caps gemini-2.5-flash and flash-lite thinkingBudget at 24576 for max/ultra/persistent effort', () => {
    for (const effort of ['max', 'ultra', 'persistent'] as const) {
      const flashBody = buildGeminiGenerateContentBody(
        makeRequest(GEMINI_FLASH_MODEL, { effort }),
      ) as { generationConfig?: { maxOutputTokens?: number; thinkingConfig?: { thinkingBudget: number } } };
      expect(flashBody.generationConfig?.thinkingConfig?.thinkingBudget).toBe(24_576);
      expect(flashBody.generationConfig?.maxOutputTokens).toBe(24_576 + 4096);

      const flashLiteBody = buildGeminiGenerateContentBody(
        makeRequest(GEMINI_FLASH_LITE_MODEL, { effort }),
      ) as { generationConfig?: { thinkingConfig?: { thinkingBudget: number } } };
      expect(flashLiteBody.generationConfig?.thinkingConfig?.thinkingBudget).toBe(24_576);
    }

    // Lower efforts remain unchanged on Flash.
    const highFlash = buildGeminiGenerateContentBody(
      makeRequest(GEMINI_FLASH_MODEL, { effort: 'high' }),
    ) as { generationConfig?: { thinkingConfig?: { thinkingBudget: number } } };
    expect(highFlash.generationConfig?.thinkingConfig?.thinkingBudget).toBe(8_192);

    // Pro keeps the full 32768 thinkingBudget ceiling.
    const maxPro = buildGeminiGenerateContentBody(
      makeRequest(GEMINI_PRO_MODEL, { effort: 'max' }),
    ) as { generationConfig?: { maxOutputTokens?: number; thinkingConfig?: { thinkingBudget: number } } };
    expect(maxPro.generationConfig?.thinkingConfig?.thinkingBudget).toBe(32_768);
    expect(maxPro.generationConfig?.maxOutputTokens).toBe(32_768 + 4096);

    // Direct helper preserves maxOutputTokens clamping when model ceiling is smaller than 24576.
    const smallFlashCfg = resolveGeminiGenerationConfig(
      makeRequest({ ...GEMINI_FLASH_MODEL, maxOutputTokens: 8_192 }),
      { thinkingBudget: 32_768 },
    ) as { maxOutputTokens?: number; thinkingConfig?: { thinkingBudget: number } };
    expect(smallFlashCfg.maxOutputTokens).toBe(8_192);
    expect(smallFlashCfg.thinkingConfig?.thinkingBudget).toBe(7_168);
  });
});

describe('Codex Mini reasoning model sampling lock', () => {
  it('locks sampling for openai/codex-mini-latest and strips temperature/top_p across Responses and Completions', () => {
    expect(isSamplingLockedForModel(CODEX_MINI_MODEL, 'medium')).toEqual({
      locked: true,
      reason: 'openai_reasoning',
    });
    expect(isSamplingLockedForModel({ ...CODEX_MINI_MODEL, id: 'codex-mini-latest' }, 'none')).toEqual({
      locked: true,
      reason: 'openai_reasoning',
    });

    const params = { temperature: 0.7, topP: 0.9, maxOutputTokens: 4_096 };

    const responses = buildOpenAiResponsesBody(
      makeRequest(CODEX_MINI_MODEL, { effort: 'medium', generationParams: params }),
    );
    expect(responses).not.toHaveProperty('temperature');
    expect(responses).not.toHaveProperty('top_p');
    expect(responses.max_output_tokens).toBe(4_096);
    expect(responses.prompt_cache_key).toBe('sess-wire-contracts');

    const completions = buildOpenAiCompletionsBody(
      makeRequest(CODEX_MINI_MODEL, { effort: 'medium', generationParams: params }),
    );
    expect(completions).not.toHaveProperty('temperature');
    expect(completions).not.toHaveProperty('top_p');
    expect(completions).not.toHaveProperty('max_tokens');
    expect(completions.max_completion_tokens).toBe(4_096);
  });
});
