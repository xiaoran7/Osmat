import { describe, expect, it } from 'vitest';
import {
  DEFAULT_DIY_PROFILE,
  classifyMagpieModel,
  cloneDiyProfile,
  getBuiltinModelCatalog,
  getDefaultPluginManifests,
  getUnconnectedAgentHubFleet,
  parseAndPruneDiyJsonc,
  stripJsoncToCleanJson,
  validateAndPruneDiyProfile,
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

  it('strips a leading UTF-8 BOM in JSONC while preserving interior BOMs and empty/malformed fallbacks', () => {
    // 1. BOM-prefixed valid JSONC with no comments or trailing commas (fast-return path)
    const plainBom = '\uFEFF{"profileName": "Win Notepad", "compactionThresholdPct": 82}';
    expect(stripJsoncToCleanJson(plainBom)).toBe('{"profileName": "Win Notepad", "compactionThresholdPct": 82}');
    const plainRes = parseAndPruneDiyJsonc(plainBom);
    expect(plainRes.diagnostics).toEqual([]);
    expect(plainRes.profile.profileName).toBe('Win Notepad');
    expect(plainRes.profile.compactionThresholdPct).toBe(82);

    // 2. BOM-prefixed JSONC with line comments, block comments, and trailing commas
    const commentedBom = `\uFEFF{
      // Windows editor comment
      "profileName": "Win Commented",
      /* block
         comment */
      "selfHostedSiteUrl": "https://hub.example.com",
      "forcedGuards": [
        "truncated-tool-reject",
      ],
    }`;
    const parsedCommented = JSON.parse(stripJsoncToCleanJson(commentedBom)) as {
      profileName: string;
      selfHostedSiteUrl: string;
      forcedGuards: string[];
    };
    expect(parsedCommented.profileName).toBe('Win Commented');
    expect(parsedCommented.selfHostedSiteUrl).toBe('https://hub.example.com');
    expect(parsedCommented.forcedGuards).toEqual(['truncated-tool-reject']);
    const commentedRes = parseAndPruneDiyJsonc(commentedBom);
    expect(commentedRes.diagnostics).toEqual([]);
    expect(commentedRes.profile.profileName).toBe('Win Commented');
    expect(commentedRes.profile.selfHostedSiteUrl).toBe('https://hub.example.com');
    expect(commentedRes.profile.forcedGuards).toEqual(['truncated-tool-reject']);

    // 3. BOM-prefixed JSONC with one invalid leaf preserves valid leaves and prunes only the invalid leaf
    const partialBom = '\uFEFF{"profileName": "Win Partial", "compactionThresholdPct": 999}';
    const partialRes = parseAndPruneDiyJsonc(partialBom);
    expect(partialRes.profile.profileName).toBe('Win Partial');
    expect(partialRes.profile.compactionThresholdPct).toBe(DEFAULT_DIY_PROFILE.compactionThresholdPct);
    expect(partialRes.diagnostics).toEqual([
      expect.objectContaining({
        path: 'compactionThresholdPct',
        action: 'pruned_invalid_leaf',
      }),
    ]);

    // 4. Preserve \uFEFF inside JSON string literals (both with and without leading BOM)
    const innerBomWithLead = '\uFEFF{"customSystemPreamble": "keep-\uFEFF-inside"}';
    const innerLeadRes = parseAndPruneDiyJsonc(innerBomWithLead);
    expect(innerLeadRes.diagnostics).toEqual([]);
    expect(innerLeadRes.profile.customSystemPreamble).toBe('keep-\uFEFF-inside');

    const innerBomOnly = '{"customSystemPreamble": "still-\uFEFF-intact"}';
    expect(stripJsoncToCleanJson(innerBomOnly)).toBe(innerBomOnly);
    expect(parseAndPruneDiyJsonc(innerBomOnly).profile.customSystemPreamble).toBe('still-\uFEFF-intact');

    // 5. BOM-only and BOM+whitespace empty inputs still trigger empty-input applied_fallback
    expect(stripJsoncToCleanJson('\uFEFF')).toBe('');
    for (const emptyBom of ['\uFEFF', '\uFEFF  \n\t']) {
      const emptyRes = parseAndPruneDiyJsonc(emptyBom);
      expect(emptyRes.profile.profileName).toBe(DEFAULT_DIY_PROFILE.profileName);
      expect(emptyRes.diagnostics).toEqual([
        expect.objectContaining({
          path: '$',
          action: 'applied_fallback',
          message: expect.stringContaining('Empty JSONC input'),
        }),
      ]);
    }

    // Malformed JSONC after a leading BOM still falls back cleanly
    const malformedBom = parseAndPruneDiyJsonc('\uFEFF{"profileName": }');
    expect(malformedBom.profile.profileName).toBe(DEFAULT_DIY_PROFILE.profileName);
    expect(malformedBom.diagnostics).toEqual([
      expect.objectContaining({ path: '$', action: 'applied_fallback' }),
    ]);
  });

  it('preserves base profile collections when all incoming leaves are pruned, while honoring explicit empty overrides', () => {
    const baseProfile = {
      ...DEFAULT_DIY_PROFILE,
      tierOverrides: { 'gpt-5.4': 'frontier' as const },
    };

    const badGuards = parseAndPruneDiyJsonc('{"forcedGuards": ["nonexistent-guard"]}', baseProfile);
    expect(badGuards.profile.forcedGuards).toEqual(baseProfile.forcedGuards);
    expect(badGuards.diagnostics).toEqual([
      expect.objectContaining({ path: 'forcedGuards[0]', action: 'pruned_invalid_leaf' }),
    ]);

    const badPlugins = parseAndPruneDiyJsonc('{"enabledPlugins": ["INVALID PLUGIN!"]}', baseProfile);
    expect(badPlugins.profile.enabledPlugins).toEqual(baseProfile.enabledPlugins);
    expect(badPlugins.diagnostics).toEqual([
      expect.objectContaining({ path: 'enabledPlugins[0]', action: 'pruned_invalid_leaf' }),
    ]);

    const badSameKeyTier = parseAndPruneDiyJsonc('{"tierOverrides": {"gpt-5.4": "bogus-tier"}}', baseProfile);
    expect(badSameKeyTier.profile.tierOverrides).toEqual({ 'gpt-5.4': 'frontier' });
    expect(badSameKeyTier.diagnostics).toEqual([
      expect.objectContaining({ path: 'tierOverrides.gpt-5.4', action: 'pruned_invalid_leaf' }),
    ]);

    const badOtherKeyTier = parseAndPruneDiyJsonc('{"tierOverrides": {"other-model": "bogus-tier"}}', baseProfile);
    expect(badOtherKeyTier.profile.tierOverrides).toEqual({ 'gpt-5.4': 'frontier' });
    expect(badOtherKeyTier.diagnostics).toEqual([
      expect.objectContaining({ path: 'tierOverrides.other-model', action: 'pruned_invalid_leaf' }),
    ]);

    const explicitEmpty = parseAndPruneDiyJsonc(
      '{"forcedGuards": [], "enabledPlugins": [], "tierOverrides": {}}',
      baseProfile,
    );
    expect(explicitEmpty.profile.forcedGuards).toEqual([]);
    expect(explicitEmpty.profile.enabledPlugins).toEqual([]);
    expect(explicitEmpty.profile.tierOverrides).toEqual({});
    expect(explicitEmpty.diagnostics).toEqual([]);

    const mixed = parseAndPruneDiyJsonc(
      JSON.stringify({
        forcedGuards: ['read-before-write-lock', 'bad-guard'],
        enabledPlugins: ['magpie', 'BAD!'],
        tierOverrides: {
          'gpt-5.4': 'bogus-tier',
          'local/qwen3-8b-termux': 'workhorse',
        },
      }),
      baseProfile,
    );
    expect(mixed.profile.forcedGuards).toEqual(['read-before-write-lock']);
    expect(mixed.profile.enabledPlugins).toEqual(['magpie']);
    expect(mixed.profile.tierOverrides).toEqual({
      'gpt-5.4': 'frontier',
      'local/qwen3-8b-termux': 'workhorse',
    });
    expect(mixed.diagnostics.map((d) => d.path)).toEqual([
      'tierOverrides.gpt-5.4',
      'forcedGuards[1]',
      'enabledPlugins[1]',
    ]);
  });

  it('rejects URLs with embedded credentials or :3430 control port, omits empty magpie_price, guards capacity, and supports hermes alias', () => {
    const baseProfile = {
      ...DEFAULT_DIY_PROFILE,
      selfHostedSiteUrl: 'https://hub.example.com',
      liveApiEndpoint: 'https://api.example.com/v1',
    };

    const credentialedUrls = [
      'https://user:secret@api.example.com/v1',
      'https://user@api.example.com/v1',
      'https://:secret@api.example.com/v1',
    ];

    for (const badUrl of credentialedUrls) {
      const liveRes = parseAndPruneDiyJsonc(JSON.stringify({ liveApiEndpoint: badUrl }), baseProfile);
      expect(liveRes.profile.liveApiEndpoint).toBe(baseProfile.liveApiEndpoint);
      expect(liveRes.diagnostics).toHaveLength(1);
      expect(liveRes.diagnostics[0]).toMatchObject({
        path: 'liveApiEndpoint',
        action: 'pruned_invalid_leaf',
      });
      expect(liveRes.diagnostics[0]?.message).toContain('embedded credentials');

      const siteRes = parseAndPruneDiyJsonc(JSON.stringify({ selfHostedSiteUrl: badUrl }), baseProfile);
      expect(siteRes.profile.selfHostedSiteUrl).toBe(baseProfile.selfHostedSiteUrl);
      expect(siteRes.diagnostics).toHaveLength(1);
      expect(siteRes.diagnostics[0]).toMatchObject({
        path: 'selfHostedSiteUrl',
        action: 'pruned_invalid_leaf',
      });
      expect(siteRes.diagnostics[0]?.message).toContain('embedded credentials');
    }

    const controlPortPruned = parseAndPruneDiyJsonc('{"liveApiEndpoint": "http://127.0.0.1:3430"}');
    expect(controlPortPruned.profile.liveApiEndpoint).toBe('');
    expect(controlPortPruned.diagnostics.some((d) => d.path === 'liveApiEndpoint')).toBe(true);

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
  });

  it('normalizes capitalized owned_by with native_endpoints and never demotes frontier models via display_name speed labels', () => {
    const anthropicCap = classifyMagpieModel({
      id: 'anthropic/claude-opus-4-6',
      display_name: 'Claude Opus 4.6 Fast',
      owned_by: 'Anthropic',
      reasoning: true,
      supported_reasoning_levels: [{ effort: 'high' }, { effort: 'xhigh' }],
      context_window: 1_000_000,
      max_output_tokens: 64_000,
      native_endpoints: ['/v1/messages'],
      magpie_price: { input: 5, output: 25 },
    });
    expect(anthropicCap.preferredWireApi).toBe('anthropic-messages');
    expect(anthropicCap.tier).toBe('frontier');
    expect(anthropicCap.tierScore).toBeGreaterThanOrEqual(75);

    const edgeDisplay = classifyMagpieModel({
      id: 'openai/gpt-5.4-pro',
      display_name: 'GPT-5.4 Pro Edge',
      owned_by: 'OpenAI',
      reasoning: true,
      supported_reasoning_levels: [{ effort: 'high' }, { effort: 'xhigh' }],
      context_window: 400_000,
      max_output_tokens: 64_000,
      native_endpoints: ['/v1/responses'],
      magpie_price: { input: 10, output: 40 },
    });
    expect(edgeDisplay.tier).toBe('frontier');

    const googleCap = classifyMagpieModel({
      id: 'google/gemini-2.5-pro',
      display_name: 'Gemini 2.5 Pro',
      owned_by: 'Google',
      reasoning: true,
      native_endpoints: ['/v1beta/models/gemini-2.5-pro:streamGenerateContent'],
    });
    expect(googleCap.preferredWireApi).toBe('gemini-generate-content');

    const slugDemoted = classifyMagpieModel({
      id: 'openai/gpt-5-mini',
      display_name: 'GPT-5 Mini',
      owned_by: 'OpenAI',
      reasoning: false,
      context_window: 128_000,
      max_output_tokens: 16_384,
      magpie_price: { input: 0.15, output: 0.6 },
      native_endpoints: ['/v1/responses'],
    });
    expect(slugDemoted.tier).toBe('fast_weak');
    expect(slugDemoted.tierReasons.some((r) => r.includes('fast-weak-tokens(mini)'))).toBe(true);
  });

  it('defaults bare OpenAI-compatible models to openai-completions and parses standard gateway metadata', () => {
    const bareClaude = classifyMagpieModel({ id: 'anthropic/claude-sonnet-4-6', owned_by: 'anthropic' });
    expect(bareClaude.preferredWireApi).toBe('openai-completions');
    expect(bareClaude.modalitiesUnknown).toBe(true);
    expect(bareClaude.contextWindowUnknown).toBe(true);
    expect(bareClaude.maxOutputTokensUnknown).toBe(true);
    expect(bareClaude.reasoningUnknown).toBe(true);
    expect(bareClaude.supportedEffortsUnknown).toBe(true);
    expect(bareClaude.supportedEfforts).toEqual([]);

    const explicitNoReasoning = classifyMagpieModel({
      id: 'anthropic/claude-sonnet-4-6',
      owned_by: 'anthropic',
      reasoning: false,
      supportedEfforts: [],
    });
    expect(explicitNoReasoning.reasoning).toBe(false);
    expect(explicitNoReasoning.supportedEfforts).toEqual([]);
    expect(explicitNoReasoning.reasoningUnknown).toBeUndefined();
    expect(explicitNoReasoning.supportedEffortsUnknown).toBeUndefined();

    const explicitReasoningFalseOnly = classifyMagpieModel({
      id: 'anthropic/claude-sonnet-4-6',
      owned_by: 'anthropic',
      reasoning: false,
    });
    expect(explicitReasoningFalseOnly.reasoning).toBe(false);
    expect(explicitReasoningFalseOnly.supportedEfforts).toEqual([]);
    expect(explicitReasoningFalseOnly.reasoningUnknown).toBeUndefined();
    expect(explicitReasoningFalseOnly.supportedEffortsUnknown).toBeUndefined();

    const explicitEmptyEffortsOnly = classifyMagpieModel({
      id: 'anthropic/claude-sonnet-4-6',
      owned_by: 'anthropic',
      supported_reasoning_levels: [],
    });
    expect(explicitEmptyEffortsOnly.supportedEfforts).toEqual([]);
    expect(explicitEmptyEffortsOnly.supportedEffortsUnknown).toBeUndefined();

    const explicitParamsNoReasoning = classifyMagpieModel({
      id: 'anthropic/claude-sonnet-4-6',
      owned_by: 'anthropic',
      supported_parameters: ['tools', 'max_tokens'],
    });
    expect(explicitParamsNoReasoning.reasoning).toBe(false);
    expect(explicitParamsNoReasoning.supportedEfforts).toEqual([]);
    expect(explicitParamsNoReasoning.reasoningUnknown).toBeUndefined();
    expect(explicitParamsNoReasoning.supportedEffortsUnknown).toBeUndefined();

    const bareGemini = classifyMagpieModel({ id: 'google/gemini-2.5-pro', owned_by: 'google' });
    expect(bareGemini.preferredWireApi).toBe('openai-completions');
    expect(bareGemini.modalitiesUnknown).toBe(true);

    const explicitDefaultLimits = classifyMagpieModel({
      id: 'anthropic/claude-sonnet-4-6',
      owned_by: 'anthropic',
      context_length: 128_000,
      max_completion_tokens: 8_192,
    });
    expect(explicitDefaultLimits.contextWindow).toBe(128_000);
    expect(explicitDefaultLimits.maxOutputTokens).toBe(8_192);
    expect(explicitDefaultLimits.contextWindowUnknown).toBeUndefined();
    expect(explicitDefaultLimits.maxOutputTokensUnknown).toBeUndefined();

    const openRouterModel = classifyMagpieModel({
      id: 'anthropic/claude-sonnet-4-6',
      owned_by: 'anthropic',
      context_length: 200_000,
      top_provider: { max_completion_tokens: 32_768 },
      architecture: {
        input_modalities: ['text', 'image'],
        output_modalities: ['text'],
      },
      supported_parameters: ['tools', 'reasoning', 'max_tokens'],
    });
    expect(openRouterModel.preferredWireApi).toBe('openai-completions');
    expect(openRouterModel.contextWindow).toBe(200_000);
    expect(openRouterModel.maxOutputTokens).toBe(32_768);
    expect(openRouterModel.contextWindowUnknown).toBeUndefined();
    expect(openRouterModel.maxOutputTokensUnknown).toBeUndefined();
    expect(openRouterModel.modalities.input).toEqual(['text', 'image']);
    expect(openRouterModel.modalitiesUnknown).toBeUndefined();
    expect(openRouterModel.reasoning).toBe(true);
    expect(openRouterModel.supportedEfforts).toEqual(['low', 'medium', 'high']);

    const vllmTextOnly = classifyMagpieModel({
      id: 'Qwen/Qwen3-32B',
      max_model_len: 131_072,
      max_completion_tokens: 16_384,
      architecture: { input_modalities: ['text'], output_modalities: ['text'] },
      supported_parameters: ['include_reasoning'],
    });
    expect(vllmTextOnly.preferredWireApi).toBe('openai-completions');
    expect(vllmTextOnly.contextWindow).toBe(131_072);
    expect(vllmTextOnly.maxOutputTokens).toBe(16_384);
    expect(vllmTextOnly.modalities.input).toEqual(['text']);
    expect(vllmTextOnly.modalitiesUnknown).toBeUndefined();
    expect(vllmTextOnly.reasoning).toBe(true);
    expect(vllmTextOnly.supportedEfforts).toEqual([]);
  });

  it('guards cloneDiyProfile against non-array collections and non-object tierOverrides', () => {
    const malformed = {
      ...DEFAULT_DIY_PROFILE,
      forcedGuards: 'not-an-array',
      enabledPlugins: null,
      tierOverrides: ['not-an-object'],
    } as unknown as typeof DEFAULT_DIY_PROFILE;

    const cloned = cloneDiyProfile(malformed);
    expect(cloned.forcedGuards).toEqual(DEFAULT_DIY_PROFILE.forcedGuards);
    expect(cloned.enabledPlugins).toEqual(DEFAULT_DIY_PROFILE.enabledPlugins);
    expect(cloned.tierOverrides).toEqual(DEFAULT_DIY_PROFILE.tierOverrides);

    const validated = validateAndPruneDiyProfile(malformed);
    expect(validated.profile.forcedGuards).toEqual(DEFAULT_DIY_PROFILE.forcedGuards);
    expect(validated.diagnostics.map((d) => d.path)).toEqual(
      expect.arrayContaining(['forcedGuards', 'enabledPlugins', 'tierOverrides']),
    );
  });

  it('terminates // line comments on CR-only line endings while preserving // inside string literals', () => {
    const crOnlyJsonc = [
      '{',
      '  // classic Mac CR-only comment',
      '  "profileName": "CR Safe",',
      '  "selfHostedSiteUrl": "https://hub.example.com//keep-slashes", // inline comment',
      '  "forcedGuards": [',
      '    "truncated-tool-reject", // trailing comma comment',
      '  ],',
      '}',
    ].join('\r');

    const cleaned = stripJsoncToCleanJson(crOnlyJsonc);
    const parsed = JSON.parse(cleaned) as {
      profileName: string;
      selfHostedSiteUrl: string;
      forcedGuards: string[];
    };
    expect(parsed.profileName).toBe('CR Safe');
    expect(parsed.selfHostedSiteUrl).toBe('https://hub.example.com//keep-slashes');
    expect(parsed.forcedGuards).toEqual(['truncated-tool-reject']);

    const { profile, diagnostics } = parseAndPruneDiyJsonc(crOnlyJsonc);
    expect(diagnostics).toEqual([]);
    expect(profile.profileName).toBe('CR Safe');
    expect(profile.selfHostedSiteUrl).toBe('https://hub.example.com//keep-slashes');
    expect(profile.forcedGuards).toEqual(['truncated-tool-reject']);
  });

  it('rejects ASCII control characters in profileName and liveApiKey while allowing multiline customSystemPreamble', () => {
    const raw = JSON.stringify({
      profileName: 'Bad\r\nName',
      liveApiKey: 'sk-test\r\nX-Header: injected',
      customSystemPreamble: 'Line 1\nLine 2\r\n\tIndented',
    });

    const { profile, diagnostics } = parseAndPruneDiyJsonc(raw);
    expect(profile.profileName).toBe(DEFAULT_DIY_PROFILE.profileName);
    expect(profile.liveApiKey).toBe(DEFAULT_DIY_PROFILE.liveApiKey);
    expect(profile.customSystemPreamble).toBe('Line 1\nLine 2\r\n\tIndented');
    expect(diagnostics).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ path: 'profileName', action: 'pruned_invalid_leaf' }),
        expect.objectContaining({ path: 'liveApiKey', action: 'pruned_invalid_leaf' }),
      ]),
    );

    const nulAndDel = parseAndPruneDiyJsonc(JSON.stringify({
      profileName: 'Has\u0000Nul',
      liveApiKey: 'Has\u007FDel',
    }));
    expect(nulAndDel.profile.profileName).toBe(DEFAULT_DIY_PROFILE.profileName);
    expect(nulAndDel.profile.liveApiKey).toBe(DEFAULT_DIY_PROFILE.liveApiKey);
    expect(nulAndDel.diagnostics.map((d) => d.path)).toEqual(['profileName', 'liveApiKey']);
  });
});
