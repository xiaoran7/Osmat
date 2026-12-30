import { describe, expect, it } from 'vitest';
import {
  buildApiKeyEntryPatches,
  countEnabledDraftKeys,
  inspectDraftKeyPoolPresence,
  resolveFirstEnabledDraftKey,
  toDraftApiKeyEntries,
} from '../src/state/modelProviderKeyPool';
import {
  normalizeModelProviderProfiles,
  sanitizeProfilesForStorage,
} from '../src/state/modelProviderProfiles';
import { isMaskedApiKeyPlaceholder } from '../src/state/productConfigActions';

describe('web modelProviderKeyPool & storage sanitization', () => {
  it('carries masked apiKeys entries and strips all raw secrets before localStorage writes', () => {
    const { modelProfiles } = normalizeModelProviderProfiles({
      rawProfiles: [
        {
          id: 'p1',
          name: 'OpenAI',
          presetId: 'openai',
          baseUrl: 'https://api.openai.com/v1',
          apiKey: 'sk-raw-legacy',
          hasApiKey: true,
          apiKeyMasked: 'sk-r••••gacy',
          apiKeys: [
            { id: 'k1', label: 'Primary', key: 'sk-raw-one-1111', enabled: true, hasKey: true, apiKeyMasked: 'sk-r••••1111' },
            { id: 'k2', label: 'Backup', key: 'sk-raw-two-2222', enabled: false, hasKey: true, apiKeyMasked: 'sk-r••••2222' },
          ],
          defaultModelId: 'gpt-4o',
        },
      ],
      rawActiveId: 'p1',
      fallback: { upstreamBaseUrl: '', upstreamApiKey: '', hasUpstreamApiKey: false, upstreamApiKeyMasked: '', defaultModelId: '' },
    });

    const sanitized = sanitizeProfilesForStorage(modelProfiles);
    const serialized = JSON.stringify(sanitized);
    expect(serialized).not.toContain('sk-raw-legacy');
    expect(serialized).not.toContain('sk-raw-one-1111');
    expect(serialized).not.toContain('sk-raw-two-2222');
    expect(sanitized[0]!.apiKeys).toEqual([
      { id: 'k1', label: 'Primary', enabled: true, hasKey: true, apiKeyMasked: 'sk-r••••1111' },
      { id: 'k2', label: 'Backup', enabled: false, hasKey: true, apiKeyMasked: 'sk-r••••2222' },
    ]);
  });

  it('builds key patches, counts enabled keys, and resolves first enabled draft key', () => {
    const drafts = toDraftApiKeyEntries({
      apiKeys: [
        { id: 'k1', label: 'Primary', enabled: false, hasKey: true, apiKeyMasked: 'sk-1••••1111' },
        { id: 'k2', label: 'Backup', enabled: true, hasKey: false, apiKeyMasked: '', key: 'sk-new-2222' },
      ],
    });

    expect(countEnabledDraftKeys(drafts)).toEqual({ enabled: 1, total: 2 });
    expect(resolveFirstEnabledDraftKey(drafts)).toBe('sk-new-2222');
    expect(inspectDraftKeyPoolPresence(drafts, isMaskedApiKeyPlaceholder)).toEqual({
      hasExplicitNewKey: true,
      hasStoredKey: true,
      allCleared: false,
    });

    const patches = buildApiKeyEntryPatches(drafts, isMaskedApiKeyPlaceholder);
    expect(patches).toEqual([
      { id: 'k1', label: 'Primary', enabled: false },
      { id: 'k2', label: 'Backup', enabled: true, key: 'sk-new-2222' },
    ]);
  });
});
