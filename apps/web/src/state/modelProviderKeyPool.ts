/**
 * Web Model Provider API Key Pool Helpers (`modelProviderKeyPool.ts`).
 * Normalizes masked server key-pool entries, strips raw secrets before localStorage writes,
 * and maps UI draft rows to server patch payloads.
 * Author: Tanner
 */
import {
  MAX_PROVIDER_API_KEYS,
  MIGRATED_API_KEY_ID,
  type ProviderApiKeyEntryPatch,
  type PublicProviderApiKeyEntry,
} from '@osmat/protocol';

export { MAX_PROVIDER_API_KEYS, MIGRATED_API_KEY_ID };

export interface ModelProviderApiKeyEntry extends PublicProviderApiKeyEntry {
  /** In-memory raw key only (e.g. Android standalone or unsaved local state); always stripped before localStorage writes. */
  key?: string;
}

export interface DraftApiKeyEntry {
  id: string;
  label: string;
  key: string;
  enabled: boolean;
  hasKey: boolean;
  apiKeyMasked: string;
  clearKey?: boolean;
}

export function createApiKeyEntryId(): string {
  const rand = Math.random().toString(36).slice(2, 7);
  return `key_${Date.now().toString(36)}_${rand}`;
}

export function createEmptyDraftApiKeyEntry(): DraftApiKeyEntry {
  return {
    id: createApiKeyEntryId(),
    label: '',
    key: '',
    enabled: true,
    hasKey: false,
    apiKeyMasked: '',
  };
}

export function normalizeWebApiKeyEntries(
  rawApiKeys: unknown,
  fallback: { apiKey: string; hasApiKey: boolean; apiKeyMasked: string },
  hasValidOrigin: boolean,
  maskKey: (raw: string) => string,
): ModelProviderApiKeyEntry[] {
  if (!hasValidOrigin) return [];
  if (Array.isArray(rawApiKeys)) {
    const out: ModelProviderApiKeyEntry[] = [];
    const seen = new Set<string>();
    for (const item of rawApiKeys) {
      if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
      const rec = item as Record<string, unknown>;
      const id = typeof rec.id === 'string' ? rec.id.trim() : '';
      if (!id || seen.has(id)) continue;
      seen.add(id);
      const rawKey = typeof rec.key === 'string' ? rec.key.trim() : '';
      const hasKey = typeof rec.hasKey === 'boolean' ? rec.hasKey : rawKey.length > 0;
      const apiKeyMasked =
        typeof rec.apiKeyMasked === 'string' && rec.apiKeyMasked
          ? rec.apiKeyMasked
          : rawKey
            ? maskKey(rawKey)
            : '';
      out.push({
        id,
        label: typeof rec.label === 'string' ? rec.label.trim() : '',
        enabled: rec.enabled !== false,
        hasKey,
        apiKeyMasked,
        ...(rawKey ? { key: rawKey } : {}),
      });
      if (out.length >= MAX_PROVIDER_API_KEYS) break;
    }
    return out;
  }
  const cleanFallbackKey = fallback.apiKey.trim();
  if (fallback.hasApiKey || cleanFallbackKey) {
    return [{
      id: MIGRATED_API_KEY_ID,
      label: '',
      enabled: true,
      hasKey: true,
      apiKeyMasked: fallback.apiKeyMasked || (cleanFallbackKey ? maskKey(cleanFallbackKey) : ''),
      ...(cleanFallbackKey ? { key: cleanFallbackKey } : {}),
    }];
  }
  return [];
}

export function sanitizeApiKeyEntriesForStorage(
  entries: ReadonlyArray<ModelProviderApiKeyEntry> | undefined,
): ModelProviderApiKeyEntry[] {
  if (!Array.isArray(entries)) return [];
  return entries.map((entry) => ({
    id: entry.id,
    label: entry.label,
    enabled: entry.enabled,
    hasKey: entry.hasKey,
    apiKeyMasked: entry.apiKeyMasked,
  }));
}

export function toDraftApiKeyEntries(
  profile: {
    apiKey?: string;
    hasApiKey?: boolean;
    apiKeyMasked?: string;
    apiKeys?: ReadonlyArray<ModelProviderApiKeyEntry>;
  } | null,
): DraftApiKeyEntry[] {
  if (!profile) return [createEmptyDraftApiKeyEntry()];
  if (Array.isArray(profile.apiKeys) && profile.apiKeys.length > 0) {
    return profile.apiKeys.map((entry) => ({
      id: entry.id,
      label: entry.label,
      key: entry.key ?? '',
      enabled: entry.enabled,
      hasKey: entry.hasKey,
      apiKeyMasked: entry.apiKeyMasked,
    }));
  }
  if (profile.hasApiKey || profile.apiKey?.trim()) {
    return [{
      id: MIGRATED_API_KEY_ID,
      label: '',
      key: profile.apiKey ?? '',
      enabled: true,
      hasKey: Boolean(profile.hasApiKey || profile.apiKey?.trim()),
      apiKeyMasked: profile.apiKeyMasked ?? '',
    }];
  }
  return [createEmptyDraftApiKeyEntry()];
}

export function buildApiKeyEntryPatches(
  drafts: ReadonlyArray<DraftApiKeyEntry>,
  isMasked: (raw: string, savedMasked?: string) => boolean,
): ProviderApiKeyEntryPatch[] {
  const out: ProviderApiKeyEntryPatch[] = [];
  for (const row of drafts) {
    const trimmedKey = row.key.trim();
    const hasExplicitNewKey = trimmedKey.length > 0 && !isMasked(trimmedKey, row.apiKeyMasked);
    const keepStored = row.hasKey && !row.clearKey;
    if (!hasExplicitNewKey && !keepStored && !row.label.trim()) {
      continue;
    }
    if (!hasExplicitNewKey && !keepStored) {
      continue;
    }
    out.push({
      id: row.id,
      label: row.label.trim(),
      enabled: row.enabled,
      ...(row.clearKey
        ? { clearKey: true }
        : hasExplicitNewKey
          ? { key: trimmedKey }
          : {}),
    });
    if (out.length >= MAX_PROVIDER_API_KEYS) break;
  }
  return out;
}

export function countEnabledDraftKeys(drafts: ReadonlyArray<DraftApiKeyEntry>): {
  enabled: number;
  total: number;
} {
  let enabled = 0;
  let total = 0;
  for (const row of drafts) {
    const present = Boolean(row.key.trim() || (row.hasKey && !row.clearKey));
    if (!present) continue;
    total += 1;
    if (row.enabled) enabled += 1;
  }
  return { enabled, total };
}

export function resolveFirstEnabledDraftKey(drafts: ReadonlyArray<DraftApiKeyEntry>): string {
  for (const row of drafts) {
    if (row.enabled && row.key.trim()) return row.key.trim();
  }
  return '';
}

export function inspectDraftKeyPoolPresence(
  drafts: ReadonlyArray<DraftApiKeyEntry>,
  isMasked: (raw: string, savedMasked?: string) => boolean,
): { hasExplicitNewKey: boolean; hasStoredKey: boolean; allCleared: boolean } {
  let hasExplicitNewKey = false;
  let hasStoredKey = false;
  for (const row of drafts) {
    const trimmed = row.key.trim();
    if (trimmed.length > 0 && !isMasked(trimmed, row.apiKeyMasked)) {
      hasExplicitNewKey = true;
    } else if (row.hasKey && !row.clearKey) {
      hasStoredKey = true;
    }
  }
  return {
    hasExplicitNewKey,
    hasStoredKey,
    allCleared: !hasExplicitNewKey && !hasStoredKey,
  };
}
