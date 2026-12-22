import { describe, expect, it } from 'vitest';
import {
  DEFAULT_DIY_PROFILE,
  classifyMagpieModel,
  getBuiltinModelCatalog,
  getDefaultPluginManifests,
  getUnconnectedAgentHubFleet,
  parseAndPruneDiyJsonc,
  stripJsoncToCleanJson,
} from '../src/index.js';

describe('@osmat/plugins', () => {
  it('only offers declared, locally supported effort levels even for reasoning models', () => {
    const model = { id: 'example', reasoning: true };
    expect(classifyMagpieModel(model).supportedEfforts).toEqual([]);
    expect(classifyMagpieModel({ id: 'example' }).supportedEfforts).toEqual([]);
    expect(classifyMagpieModel({ ...model, supported_reasoning_levels: [], supportedEfforts: ['high'] }).supportedEfforts).toEqual([]);
    expect(classifyMagpieModel({ ...model, supported_reasoning_levels: [
      { effort: 'xhigh' }, 'none', 'low', 'low', 'custom',
    ] }).supportedEfforts).toEqual(['none', 'low', 'xhigh']);
    expect(classifyMagpieModel({ ...model, supportedReasoningEfforts: [{ reasoningEffort: 'medium' }] }).supportedEfforts).toEqual(['medium']);
    expect(classifyMagpieModel({ ...model, supportedEfforts: ['high'] }).supportedEfforts).toEqual(['high']);
  });

  it('classifies all 6 builtin models into their target capability tiers & wire APIs', () => {
    const catalog = getBuiltinModelCatalog();
    expect(catalog).toHaveLength(6);

    const byId = new Map(catalog.map((m) => [m.id, m]));

    const opus = byId.get('anthropic/claude-opus-4-6')!;
    expect(opus.tier).toBe('frontier');
    expect(opus.preferredWireApi).toBe('anthropic-messages');
    expect(opus.contextWindow).toBe(1_000_000);
    expect(opus.modalities.input).toContain('image');

    const gptPro = byId.get('openai/gpt-5.4-pro')!;
    expect(gptPro.tier).toBe('frontier');
    expect(gptPro.preferredWireApi).toBe('openai-responses');
    expect(gptPro.contextWindow).toBe(400_000);
    expect(gptPro.modalities.input).toContain('image');

    const sonnet = byId.get('anthropic/claude-sonnet-4-6')!;
    expect(sonnet.tier).toBe('workhorse');
    expect(sonnet.preferredWireApi).toBe('anthropic-messages');
    expect(sonnet.contextWindow).toBe(200_000);

    const deepseek = byId.get('workbuddy/deepseek-v4.1-flash')!;
    expect(deepseek.tier).toBe('workhorse');
    expect(deepseek.preferredWireApi).toBe('openai-completions');
    expect(deepseek.contextWindow).toBe(128_000);
    expect(deepseek.modalities.input).toEqual(['text']);

    const fastGroup = byId.get('group/fast-flash')!;
    expect(fastGroup.tier).toBe('fast_weak');
    expect(fastGroup.isVirtualGroup).toBe(true);
    expect(fastGroup.contextWindow).toBe(64_000);

    const termuxEdge = byId.get('local/qwen3-8b-termux')!;
    expect(termuxEdge.tier).toBe('fast_weak');
    expect(termuxEdge.contextWindow).toBe(32_000);
  });

  it('supports manual tierOverrides in classifyMagpieModel and getBuiltinModelCatalog', () => {
    const overridden = classifyMagpieModel(
      {
        id: 'openai/gpt-5-mini',
        context_window: 128_000,
        max_output_tokens: 16_384,
        reasoning: false,
        magpie_price: { input: 0.15, output: 0.6 },
        native_endpoints: ['/v1/responses'],
      },
      'workhorse',
    );
    expect(overridden.tier).toBe('workhorse');
    expect(overridden.tierReasons.some((r) => r.startsWith('override:'))).toBe(true);

    const catalog = getBuiltinModelCatalog({ 'local/qwen3-8b-termux': 'workhorse' });
    const termux = catalog.find((m) => m.id === 'local/qwen3-8b-termux')!;
    expect(termux.tier).toBe('workhorse');
  });

  it('returns decoupled plugin manifests with Magpie non-restart redline & zero-mock AgentHub ACP fleet', () => {
    const manifests = getDefaultPluginManifests(['magpie', 'agenthub']);
    expect(manifests).toHaveLength(6);

    const magpie = manifests.find((p) => p.id === 'magpie')!;
    expect(magpie.enabled).toBe(true);
    expect(magpie.redlineNote).toContain('magpie.service');

    const dovet = manifests.find((p) => p.id === 'dovet')!;
    expect(dovet.category).toBe('artifact-bridge');
    expect(dovet.enabled).toBe(false);
    expect(dovet.status).toBe('disabled');

    const hermes = manifests.find((p) => p.id === 'hermes-cloud')!;
    expect(hermes.enabled).toBe(false);
    expect(hermes.status).toBe('disabled');

    const aliasManifests = getDefaultPluginManifests(['agenthub-remote-v3']);
    expect(aliasManifests.find((m) => m.id === 'agenthub-remote-v3')?.enabled).toBe(true);

    const fleet = getUnconnectedAgentHubFleet();
    expect(fleet.connected).toBe(false);
    expect(fleet.workstations).toEqual([]);
    expect(fleet.sessions).toEqual([]);
    expect(fleet.acpManifestJson).toMatchObject({
      schema_version: 1,
      id: 'osmat',
      session_prefix: 'osmat_',
      runtime: {
        protocol: 'acp',
        command: 'node',
        args: ['dist/acp-server.js'],
      },
    });
  });

  it('strips JSONC comments/trailing commas while preserving URLs, rejecting __proto__ pollution, and pruning invalid leaves', () => {
    expect(DEFAULT_DIY_PROFILE.forcedGuards).toEqual(['truncated-tool-reject', 'financial-checkout-fence']);

    const urlJsonc = `{
      // line comment
      "url": "https://example.com//not-a-comment/*nope*/",
      /* block
         comment */
      "arr": [1, 2, ],
    }`;
    const parsedUrl = JSON.parse(stripJsoncToCleanJson(urlJsonc)) as { url: string; arr: number[] };
    expect(parsedUrl.url).toBe('https://example.com//not-a-comment/*nope*/');
    expect(parsedUrl.arr).toEqual([1, 2]);

    const rawJsonc = `
      {
        // Custom DIY workbench config
        "profileName": "Tanner Mobile + PC",
        "selfHostedSiteUrl": "http://127.0.0.1:4390", /* preserve // inside string! */
        "compactionThresholdPct": 999, // invalid leaf -> pruned!
        "tierOverrides": {
          "local/qwen3-8b-termux": "workhorse",
          "bad/model": "god_tier",
        },
        "forcedGuards": [
          "truncated-tool-reject",
          "invalid-guard-name",
        ],
        "unknownExtraKey": true,
      }
    `;

    const { profile, diagnostics } = parseAndPruneDiyJsonc(rawJsonc);
    expect(profile.profileName).toBe('Tanner Mobile + PC');
    expect(profile.selfHostedSiteUrl).toBe('http://127.0.0.1:4390');
    expect(profile.compactionThresholdPct).toBe(78);
    expect(profile.tierOverrides).toEqual({ 'local/qwen3-8b-termux': 'workhorse' });
    expect(profile.forcedGuards).toEqual(['truncated-tool-reject']);

    const diagPaths = diagnostics.map((d) => d.path);
    expect(diagPaths).toContain('compactionThresholdPct');
    expect(diagPaths).toContain('tierOverrides.bad/model');
    expect(diagPaths).toContain('forcedGuards[1]');
    expect(diagPaths).toContain('unknownExtraKey');

    // Token separation, unterminated block comment fallback, and __proto__ pollution block
    expect(() => JSON.parse(stripJsoncToCleanJson('{"a": tr/*c*/ue}'))).toThrow();
    const unclosed = parseAndPruneDiyJsonc('{"profileName": "ok" /* unterminated');
    expect(unclosed.diagnostics[0]?.action).toBe('applied_fallback');

    const protoPruned = parseAndPruneDiyJsonc('{"tierOverrides": {"__proto__": "frontier", " model-a ": "workhorse"}}');
    expect(protoPruned.profile.tierOverrides['model-a']).toBe('workhorse');
    expect(Object.prototype.hasOwnProperty.call(protoPruned.profile.tierOverrides, '__proto__')).toBe(false);
  });

  it('omits empty magpie_price, guards non-positive context/output limits, supports hermes alias, and prunes userinfo/:3430 URLs', () => {
    const emptyPrice = classifyMagpieModel({
      id: 'openai/unknown-meta',
      magpie_price: {},
      context_window: 0,
      max_output_tokens: -1,
    });
    expect(emptyPrice.price).toBeUndefined();
    expect(emptyPrice.contextWindow).toBe(128_000);
    expect(emptyPrice.maxOutputTokens).toBe(8_192);

    const freeModel = classifyMagpieModel({
      id: 'local/free-model',
      magpie_price: { input: 0, output: 0 },
    });
    expect(freeModel.price).toEqual({ input: 0, output: 0 });

    const hermesAlias = getDefaultPluginManifests(['hermes']);
    expect(hermesAlias.find((m) => m.id === 'hermes-cloud')?.enabled).toBe(true);

    const credPruned = parseAndPruneDiyJsonc('{"liveApiEndpoint": "https://user:pass@api.example.com/v1"}');
    expect(credPruned.profile.liveApiEndpoint).toBe('');
    expect(credPruned.diagnostics.some((d) => d.path === 'liveApiEndpoint')).toBe(true);

    const controlPortPruned = parseAndPruneDiyJsonc('{"liveApiEndpoint": "http://127.0.0.1:3430"}');
    expect(controlPortPruned.profile.liveApiEndpoint).toBe('');
    expect(controlPortPruned.diagnostics.some((d) => d.path === 'liveApiEndpoint')).toBe(true);
  });
});
