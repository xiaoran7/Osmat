/**
 * Config backup key-pool redaction, diffing, and same-origin merge-restore helpers
 * (`config-backup-key-pool-helpers.ts`).
 * Extracted from `config-backup-restore-helpers.ts` to keep every module well below 800 lines.
 * Author: Tanner
 */
import type { ProviderApiKeyEntryPatch, StoredProviderApiKeyEntry } from '@osmat/protocol';
import {
  extractValidProfileOrigin,
  type ModelProviderProfilePatch,
  type StoredModelProviderProfile,
} from './model-provider-profiles.js';
import {
  isRedactedOrEmpty,
  REDACTED_SECRET_PLACEHOLDER,
  type ConfigRestoreMode,
  type ConfigRestorePreview,
} from './config-backup-validation.js';

export interface ProfileApiKeysRestoreOutcome {
  apiKeysPatch?: ProviderApiKeyEntryPatch[];
  unchangedKeys: boolean;
}

export function planProfileApiKeysRestore(params: {
  inc: StoredModelProviderProfile;
  prev: StoredModelProviderProfile | undefined;
  idx: number;
  nextBaseUrl: string;
  mode: ConfigRestoreMode;
  redactedFields: string[];
  warnings: ConfigRestorePreview['warnings'];
}): ProfileApiKeysRestoreOutcome {
  const { inc, prev, idx, nextBaseUrl, mode, redactedFields, warnings } = params;
  if (!Array.isArray(inc.apiKeys) || inc.apiKeys.length === 0) {
    return { unchangedKeys: !prev?.apiKeys || prev.apiKeys.length === 0 };
  }

  const prevPoolById = new Map<string, StoredProviderApiKeyEntry>(
    (prev?.apiKeys ?? []).map((entry) => [entry.id, entry]),
  );
  const sameOrigin = Boolean(
    prev &&
      extractValidProfileOrigin(prev.baseUrl) &&
      extractValidProfileOrigin(prev.baseUrl) === extractValidProfileOrigin(nextBaseUrl),
  );
  const apiKeysPatch: ProviderApiKeyEntryPatch[] = [];
  let unchangedKeys = Boolean(prev && (prev.apiKeys?.length ?? 0) === inc.apiKeys.length);

  inc.apiKeys.forEach((entry, kIdx) => {
    const prevEntry = prevPoolById.get(entry.id);
    const fieldPath = `settings.modelProfiles[${idx}].apiKeys[${kIdx}].key`;
    const redacted = entry.key === REDACTED_SECRET_PLACEHOLDER;
    if (redacted) redactedFields.push(fieldPath);
    const hasExplicitNewKey = !isRedactedOrEmpty(entry.key, prevEntry?.key);

    if (
      !prevEntry ||
      prevEntry.label !== entry.label ||
      prevEntry.enabled !== entry.enabled ||
      (hasExplicitNewKey && prevEntry.key !== entry.key) ||
      (mode === 'replace' && !hasExplicitNewKey && Boolean(prevEntry.key)) ||
      (mode === 'merge' && !hasExplicitNewKey && Boolean(prevEntry.key) && !sameOrigin)
    ) {
      unchangedKeys = false;
    }

    if (mode === 'replace') {
      if (redacted) {
        warnings.push({
          code: 'REDACTED_PROFILE_KEY_CLEARED',
          path: fieldPath,
          message: `Profile "${inc.name || inc.id}" pooled key "${entry.label || entry.id}" is redacted and will be restored without a key in replace mode.`,
          messageZh: `替换模式下，配置 "${inc.name || inc.id}" 的已脱敏密钥 "${entry.label || entry.id}" 将被清空，恢复后需重新填写。`,
        });
      }
      apiKeysPatch.push({
        id: entry.id,
        label: entry.label,
        enabled: entry.enabled,
        ...(hasExplicitNewKey ? { key: entry.key } : { clearKey: true }),
      });
      return;
    }

    if (redacted && !prevEntry?.key) {
      warnings.push({
        code: 'REDACTED_PROFILE_KEY_MISSING',
        path: fieldPath,
        message: `Profile "${inc.name || inc.id}" pooled key "${entry.label || entry.id}" is redacted with no matching local key to preserve.`,
        messageZh: `配置 "${inc.name || inc.id}" 的密钥 "${entry.label || entry.id}" 已脱敏且本地无匹配密钥可保留，恢复后需手动填写。`,
      });
    } else if (redacted && prevEntry?.key && !sameOrigin) {
      warnings.push({
        code: 'PROFILE_ORIGIN_CHANGED_KEY_CLEARED',
        path: fieldPath,
        message: `Profile "${inc.name || inc.id}" changed origin; existing pooled key "${entry.label || entry.id}" will not be reused.`,
        messageZh: `配置 "${inc.name || inc.id}" 的地址源站已变更，既有密钥 "${entry.label || entry.id}" 不会被复用。`,
      });
    }

    apiKeysPatch.push({
      id: entry.id,
      label: entry.label,
      enabled: entry.enabled,
      ...(hasExplicitNewKey ? { key: entry.key } : sameOrigin && prevEntry?.key ? {} : { clearKey: true }),
    });
  });

  return { apiKeysPatch, unchangedKeys };
}

export function buildProfileRestorePatch(params: {
  inc: StoredModelProviderProfile;
  nextBaseUrl: string;
  mode: ConfigRestoreMode;
  hasPoolKeys: boolean;
  hasExplicitNewKey: boolean;
  apiKeysPatch?: ProviderApiKeyEntryPatch[];
}): ModelProviderProfilePatch {
  const { inc, nextBaseUrl, mode, hasPoolKeys, hasExplicitNewKey, apiKeysPatch } = params;
  const secretFields = hasPoolKeys
    ? { apiKeys: apiKeysPatch }
    : hasExplicitNewKey
      ? { apiKey: inc.apiKey }
      : mode === 'replace'
        ? { clearApiKey: true }
        : {};
  return {
    id: inc.id,
    name: inc.name,
    presetId: inc.presetId,
    baseUrl: nextBaseUrl,
    defaultModelId: inc.defaultModelId,
    ...secretFields,
    ...(inc.updatedAt ? { updatedAt: inc.updatedAt } : {}),
  };
}

export function buildProfileRollbackPatch(p: StoredModelProviderProfile): ModelProviderProfilePatch {
  return {
    id: p.id,
    name: p.name,
    presetId: p.presetId,
    baseUrl: p.baseUrl,
    defaultModelId: p.defaultModelId,
    ...(p.apiKeys && p.apiKeys.length > 0
      ? { apiKeys: p.apiKeys.map((e) => ({ id: e.id, label: e.label, key: e.key, enabled: e.enabled })) }
      : p.apiKey
        ? { apiKey: p.apiKey }
        : { clearApiKey: true }),
    ...(p.updatedAt ? { updatedAt: p.updatedAt } : {}),
  };
}
