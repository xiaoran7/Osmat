/**
 * Pure restore-planning, rollback, MCP secret-merge, and command-file helpers
 * extracted from `config-backup.ts` and `config-backup-validation.ts` to keep
 * every module focused and comfortably under the 800-line guardrail.
 * Author: Tanner
 */
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import {
  normalizeAutoApproveSettings,
  normalizePromptSnippets,
  normalizeSessionGroups,
  type AutoApproveCategory,
} from '@osmat/protocol';
import { serializeSlashCommandMarkdown, validateSlashCommandSlug } from '@osmat/harness';
import { applyAutoApproveAndCollectionPlan } from './config-backup-settings-merge.js';
import {
  extractValidProfileOrigin,
  MAX_PROFILES,
  resolveUnifiedEndpointAndProfiles,
  syncLegacySingleEndpointIntoProfiles,
  type ModelProviderProfilePatch,
} from './model-provider-profiles.js';
import { extractNormalizedOrigin, type ProductSettings } from './product-settings-helpers.js';
import { writeAtomicUtf8Sync } from './product-store-io.js';
import {
  hasRedactedPlaceholder,
  isRedactedOrEmpty,
  REDACTED_SECRET_PLACEHOLDER,
  resolveRedactedUrl,
  SENSITIVE_KEY_RE,
  type ConfigBackupCommandEntry,
  type ConfigBackupMcpServerEntry,
  type ConfigBackupSettingsPayload,
  type ConfigBackupValidationIssue,
  type ConfigRestoreMode,
  type ConfigRestorePreview,
  type DomainDiffSummary,
  type OsmatConfigBackupBundle,
} from './config-backup-validation.js';

export type SettingsRestorePatch = Partial<ProductSettings> & {
  modelProfilePatches?: ModelProviderProfilePatch[];
};

export interface CommandFileSnapshot {
  filePath: string;
  existed: boolean;
  content?: string;
}

export function isSameMcpHttpTarget(
  incomingUrl: string | undefined,
  prevUrl: string | undefined,
): boolean {
  if (!incomingUrl?.trim() || !prevUrl?.trim()) return false;
  try {
    const incParsed = new URL(incomingUrl.trim());
    const prevParsed = new URL(prevUrl.trim());
    return (
      incParsed.origin === prevParsed.origin &&
      incParsed.pathname === prevParsed.pathname &&
      incParsed.search === prevParsed.search &&
      incParsed.hash === prevParsed.hash
    );
  } catch {
    return false;
  }
}

export function isSameMcpStdioTarget(
  incomingEntry: ConfigBackupMcpServerEntry,
  prevEntry: ConfigBackupMcpServerEntry | undefined,
): boolean {
  if (!prevEntry) return false;
  const sameCommand =
    typeof incomingEntry.command === 'string' &&
    incomingEntry.command.trim() !== '' &&
    prevEntry.command === incomingEntry.command;
  if (!sameCommand) return false;
  if ((prevEntry.cwd ?? '') !== (incomingEntry.cwd ?? '')) return false;
  const incArgs = incomingEntry.args ?? [];
  const prevArgs = prevEntry.args ?? [];
  return incArgs.length === prevArgs.length && incArgs.every((v, i) => v === prevArgs[i]);
}

export function mergeMcpSecretMap(options: {
  incoming: Record<string, string> | undefined;
  existing: Record<string, string> | undefined;
  mode: ConfigRestoreMode;
  serverName: string;
  kind: 'env' | 'headers';
  hasPrevEntry: boolean;
  sameTarget: boolean;
  redactedFields: string[];
  warnings: ConfigRestorePreview['warnings'];
  reconfigureIssues: ConfigBackupValidationIssue[];
}): Record<string, string> | undefined {
  const {
    incoming,
    existing,
    mode,
    serverName,
    kind,
    hasPrevEntry,
    sameTarget,
    redactedFields,
    warnings,
    reconfigureIssues,
  } = options;
  if (!incoming) return undefined;
  const basePath = `mcpServers.${serverName}.${kind}`;
  const out: Record<string, string> = {};
  for (const [k, rawVal] of Object.entries(incoming)) {
    const fieldPath = `${basePath}.${k}`;
    const isRedacted = rawVal.trim() === REDACTED_SECRET_PLACEHOLDER || hasRedactedPlaceholder(rawVal);
    if (isRedacted) {
      redactedFields.push(fieldPath);
      const canInherit =
        mode === 'merge' &&
        sameTarget &&
        rawVal.trim() === REDACTED_SECRET_PLACEHOLDER &&
        existing &&
        typeof existing[k] === 'string' &&
        existing[k]!.trim() !== '';
      if (canInherit) {
        out[k] = existing[k]!;
      } else if (mode === 'merge' && hasPrevEntry && !sameTarget) {
        out[k] = '';
        const code = kind === 'headers' ? 'REDACTED_MCP_HEADER_REQUIRES_RECONFIGURE' : 'REDACTED_MCP_ENV_REQUIRES_RECONFIGURE';
        const targetDesc = kind === 'headers' ? 'URL target' : 'command/cwd/args target';
        const targetDescZh = kind === 'headers' ? 'URL 目标' : '命令、目录或启动参数目标';
        reconfigureIssues.push({
          code,
          path: fieldPath,
          message: `MCP server "${serverName}" changed its ${targetDesc}; redacted credential "${fieldPath}" cannot inherit the local value and must be reconfigured.`,
          messageZh: `MCP 服务 "${serverName}" 的${targetDescZh}已变更，已脱敏凭据 "${fieldPath}" 不能继承本机旧值，请重新配置或导入含凭据的备份。`,
        });
      } else {
        out[k] = '';
        warnings.push({
          code: 'REDACTED_CREDENTIAL_EMPTY',
          path: fieldPath,
          message: `Redacted secret "${fieldPath}" has no local value to preserve and will be left empty.`,
          messageZh: `已脱敏凭据 "${fieldPath}" 无本地值可保留，将置为空。`,
        });
      }
    } else if (
      mode === 'merge' &&
      sameTarget &&
      !rawVal.trim() &&
      existing &&
      typeof existing[k] === 'string' &&
      existing[k]!.trim() !== '' &&
      SENSITIVE_KEY_RE.test(k)
    ) {
      out[k] = existing[k]!;
    } else {
      out[k] = rawVal;
    }
  }
  return out;
}

export interface SettingsPlanResult {
  settingsPatch: SettingsRestorePatch;
  settingsChangedFields: string[];
  modelProfilesSummary: DomainDiffSummary;
}

export function buildSettingsRestorePlan(params: {
  current: ProductSettings;
  bundle: OsmatConfigBackupBundle;
  providedSettingsKeys: ReadonlySet<keyof ConfigBackupSettingsPayload>;
  providedAutoApproveKeys: ReadonlySet<AutoApproveCategory>;
  mode: ConfigRestoreMode;
  redactedFields: string[];
  warnings: ConfigRestorePreview['warnings'];
  reconfigureIssues: ConfigBackupValidationIssue[];
}): { ok: true; result: SettingsPlanResult } | { ok: false; issues: ConfigBackupValidationIssue[] } {
  const { current, bundle, providedSettingsKeys, providedAutoApproveKeys, mode, redactedFields, warnings, reconfigureIssues } = params;
  const hasKey = (k: keyof ConfigBackupSettingsPayload): boolean =>
    mode === 'replace' || providedSettingsKeys.has(k);

  const currentUnified = resolveUnifiedEndpointAndProfiles(current.modelProfiles, current.activeModelProfileId, {
    upstreamBaseUrl: current.upstreamBaseUrl,
    upstreamApiKey: current.upstreamApiKey,
    defaultModelId: current.defaultModelId,
  });
  const existingProfiles = currentUnified.modelProfiles;
  const existingById = new Map(existingProfiles.map((p) => [p.id, p]));
  const incomingProfiles = hasKey('modelProfiles') ? bundle.settings.modelProfiles : [];

  let nextUpstreamBaseUrl = currentUnified.upstreamBaseUrl;
  if (hasKey('upstreamBaseUrl')) {
    const resolvedUpstreamUrl = resolveRedactedUrl(bundle.settings.upstreamBaseUrl, currentUnified.upstreamBaseUrl, mode);
    if (resolvedUpstreamUrl.hadRedacted) redactedFields.push('settings.upstreamBaseUrl');
    if (!resolvedUpstreamUrl.ok) {
      reconfigureIssues.push({
        code: 'REDACTED_URL_REQUIRES_RECONFIGURE',
        path: 'settings.upstreamBaseUrl',
        message: 'settings.upstreamBaseUrl contains redacted credential(s) that cannot be safely matched to the local target; reconfigure this URL or import a backup with credentials.',
        messageZh: 'settings.upstreamBaseUrl 包含已脱敏凭据且无法安全匹配本机目标，请重新配置或导入含凭据的备份。',
      });
    }
    nextUpstreamBaseUrl = resolvedUpstreamUrl.ok ? resolvedUpstreamUrl.value : bundle.settings.upstreamBaseUrl;
  }

  if (hasKey('upstreamApiKey') && bundle.settings.upstreamApiKey === REDACTED_SECRET_PLACEHOLDER) {
    redactedFields.push('settings.upstreamApiKey');
  }

  let nextAgentHubBaseUrl = current.agentHubBaseUrl;
  if (hasKey('agentHubBaseUrl')) {
    const resolvedHubUrl = resolveRedactedUrl(bundle.settings.agentHubBaseUrl, current.agentHubBaseUrl, mode);
    if (resolvedHubUrl.hadRedacted) redactedFields.push('settings.agentHubBaseUrl');
    if (!resolvedHubUrl.ok) {
      reconfigureIssues.push({
        code: 'REDACTED_URL_REQUIRES_RECONFIGURE',
        path: 'settings.agentHubBaseUrl',
        message: 'settings.agentHubBaseUrl contains redacted credential(s) that cannot be safely matched to the local target; reconfigure this URL or import a backup with credentials.',
        messageZh: 'settings.agentHubBaseUrl 包含已脱敏凭据且无法安全匹配本机目标，请重新配置或导入含凭据的备份。',
      });
    }
    nextAgentHubBaseUrl = resolvedHubUrl.ok ? resolvedHubUrl.value : bundle.settings.agentHubBaseUrl;
  }

  if (hasKey('agentHubToken') && bundle.settings.agentHubToken === REDACTED_SECRET_PLACEHOLDER) {
    redactedFields.push('settings.agentHubToken');
  }
  if (hasKey('agentHubCookie') && bundle.settings.agentHubCookie === REDACTED_SECRET_PLACEHOLDER) {
    redactedFields.push('settings.agentHubCookie');
  }
  if (hasKey('agentHubCfClientSecret') && bundle.settings.agentHubCfClientSecret === REDACTED_SECRET_PLACEHOLDER) {
    redactedFields.push('settings.agentHubCfClientSecret');
  }

  const settingsPatch: SettingsRestorePatch = {};
  const scalarChecks: Array<[string, unknown, unknown]> = [];

  let profAdded = 0;
  let profUpdated = 0;
  let profUnchanged = 0;
  let profRemoved = 0;

  let expectedUpstreamBaseUrl = currentUnified.upstreamBaseUrl;
  let expectedDefaultModelId = currentUnified.defaultModelId;
  let expectedActiveId = currentUnified.activeModelProfileId;

  const hasLegacyScalarEndpoint = Boolean(
    (hasKey('upstreamBaseUrl') && nextUpstreamBaseUrl.trim()) ||
    (hasKey('upstreamApiKey') && bundle.settings.upstreamApiKey.trim()) ||
    (hasKey('defaultModelId') && bundle.settings.defaultModelId.trim()),
  );

  if (incomingProfiles.length > 0) {
    const profilePatches: ModelProviderProfilePatch[] = [];
    if (mode === 'merge') {
      for (const prev of existingProfiles) {
        if (!incomingProfiles.some((p) => p.id === prev.id)) {
          profilePatches.push({
            id: prev.id,
            name: prev.name,
            presetId: prev.presetId,
            baseUrl: prev.baseUrl,
            defaultModelId: prev.defaultModelId,
            ...(prev.updatedAt ? { updatedAt: prev.updatedAt } : {}),
          });
          profUnchanged += 1;
        }
      }
    } else {
      for (const prev of existingProfiles) {
        if (!incomingProfiles.some((p) => p.id === prev.id)) profRemoved += 1;
      }
    }

    incomingProfiles.forEach((inc, idx) => {
      const prev = existingById.get(inc.id);
      const resolvedBaseUrl = resolveRedactedUrl(inc.baseUrl, prev?.baseUrl, mode);
      if (resolvedBaseUrl.hadRedacted) redactedFields.push(`settings.modelProfiles[${idx}].baseUrl`);
      if (!resolvedBaseUrl.ok) {
        reconfigureIssues.push({
          code: 'REDACTED_URL_REQUIRES_RECONFIGURE',
          path: `settings.modelProfiles[${idx}].baseUrl`,
          message: `Model profile "${inc.name || inc.id}" baseUrl contains redacted credential(s) that cannot be safely matched to the local target; reconfigure it or import a backup with credentials.`,
          messageZh: `模型配置 "${inc.name || inc.id}" 的 baseUrl 包含已脱敏凭据且无法安全匹配本机目标，请重新配置或导入含凭据的备份。`,
        });
      }
      const nextBaseUrl = resolvedBaseUrl.ok ? resolvedBaseUrl.value : inc.baseUrl;
      const redacted = inc.apiKey === REDACTED_SECRET_PLACEHOLDER;
      if (redacted) redactedFields.push(`settings.modelProfiles[${idx}].apiKey`);

      const hasExplicitNewKey = !isRedactedOrEmpty(inc.apiKey, prev?.apiKey);
      if (prev) {
        const sameNonSecret =
          prev.name === inc.name &&
          prev.presetId === inc.presetId &&
          prev.baseUrl === nextBaseUrl &&
          prev.defaultModelId === inc.defaultModelId &&
          (!hasExplicitNewKey || prev.apiKey === inc.apiKey);
        if (sameNonSecret && (mode === 'merge' || hasExplicitNewKey || !prev.apiKey)) profUnchanged += 1;
        else profUpdated += 1;
      } else {
        profAdded += 1;
      }

      if (mode === 'replace') {
        if (redacted) {
          warnings.push({
            code: 'REDACTED_PROFILE_KEY_CLEARED',
            path: `settings.modelProfiles[${idx}].apiKey`,
            message: `Profile "${inc.name || inc.id}" has a redacted API key and will be restored without a key in replace mode.`,
            messageZh: `替换模式下，配置 "${inc.name || inc.id}" 的已脱敏 API Key 将被清空，恢复后需重新填写。`,
          });
        }
        profilePatches.push({
          id: inc.id,
          name: inc.name,
          presetId: inc.presetId,
          baseUrl: nextBaseUrl,
          defaultModelId: inc.defaultModelId,
          ...(hasExplicitNewKey ? { apiKey: inc.apiKey } : { clearApiKey: true }),
          ...(inc.updatedAt ? { updatedAt: inc.updatedAt } : {}),
        });
      } else {
        if (redacted && !prev?.apiKey) {
          warnings.push({
            code: 'REDACTED_PROFILE_KEY_MISSING',
            path: `settings.modelProfiles[${idx}].apiKey`,
            message: `Profile "${inc.name || inc.id}" has a redacted API key with no local key to preserve.`,
            messageZh: `配置 "${inc.name || inc.id}" 的 API Key 已脱敏且本地无既有密钥，恢复后需手动填写。`,
          });
        } else if (redacted && prev?.apiKey && extractValidProfileOrigin(prev.baseUrl) !== extractValidProfileOrigin(nextBaseUrl)) {
          warnings.push({
            code: 'PROFILE_ORIGIN_CHANGED_KEY_CLEARED',
            path: `settings.modelProfiles[${idx}].apiKey`,
            message: `Profile "${inc.name || inc.id}" changed origin; existing API key will not be reused.`,
            messageZh: `配置 "${inc.name || inc.id}" 的地址源站已变更，既有 API Key 不会被复用。`,
          });
        }
        profilePatches.push({
          id: inc.id,
          name: inc.name,
          presetId: inc.presetId,
          baseUrl: nextBaseUrl,
          defaultModelId: inc.defaultModelId,
          ...(hasExplicitNewKey ? { apiKey: inc.apiKey } : {}),
          ...(inc.updatedAt ? { updatedAt: inc.updatedAt } : {}),
        });
      }
    });

    if (profilePatches.length > MAX_PROFILES) {
      return {
        ok: false,
        issues: [{
          code: 'TOO_MANY_MODEL_PROFILES',
          path: 'settings.modelProfiles',
          message: `Merging results in ${profilePatches.length} model profiles, exceeding the limit of ${MAX_PROFILES}.`,
          messageZh: `合并后模型服务商配置数量将达到 ${profilePatches.length} 个，超出上限 ${MAX_PROFILES} 个。`,
        }],
      };
    }

    const nextActiveId =
      bundle.settings.activeModelProfileId && profilePatches.some((p) => p.id === bundle.settings.activeModelProfileId)
        ? bundle.settings.activeModelProfileId
        : (mode === 'merge' && currentUnified.activeModelProfileId && profilePatches.some((p) => p.id === currentUnified.activeModelProfileId))
          ? currentUnified.activeModelProfileId
          : (profilePatches[0]?.id ?? '');

    const activePatch = profilePatches.find((p) => p.id === nextActiveId) ?? profilePatches[0];
    settingsPatch.modelProfilePatches = profilePatches;
    settingsPatch.activeModelProfileId = nextActiveId;
    expectedActiveId = nextActiveId;
    expectedUpstreamBaseUrl = activePatch?.baseUrl ?? '';
    expectedDefaultModelId = activePatch?.defaultModelId ?? '';
  } else if (hasLegacyScalarEndpoint) {
    const incomingDefaultModelId = hasKey('defaultModelId')
      ? bundle.settings.defaultModelId
      : currentUnified.defaultModelId;
    const incomingApiKey = hasKey('upstreamApiKey') ? bundle.settings.upstreamApiKey : '';
    const redactedKey = incomingApiKey === REDACTED_SECRET_PLACEHOLDER;
    const hasExplicitNewKey = !isRedactedOrEmpty(incomingApiKey, currentUnified.upstreamApiKey);
    const prevOrigin = extractValidProfileOrigin(currentUnified.upstreamBaseUrl);
    const nextOrigin = extractValidProfileOrigin(nextUpstreamBaseUrl);
    const sameOrigin = Boolean(prevOrigin && nextOrigin && prevOrigin === nextOrigin);

    if (mode === 'replace') {
      if (redactedKey) {
        warnings.push({
          code: 'REDACTED_PROFILE_KEY_CLEARED',
          path: 'settings.upstreamApiKey',
          message: 'Single-endpoint upstreamApiKey is redacted and will be cleared in replace mode.',
          messageZh: '替换模式下，已脱敏的 upstreamApiKey 将被清空，恢复后需重新填写。',
        });
      }
      const resolvedKey = hasExplicitNewKey ? incomingApiKey : '';
      const unified = resolveUnifiedEndpointAndProfiles([], '', {
        upstreamBaseUrl: nextUpstreamBaseUrl,
        upstreamApiKey: resolvedKey,
        defaultModelId: incomingDefaultModelId,
      });
      const patches: ModelProviderProfilePatch[] = unified.modelProfiles.map((p) => ({
        id: p.id,
        name: p.name,
        presetId: p.presetId,
        baseUrl: p.baseUrl,
        defaultModelId: p.defaultModelId,
        ...(p.apiKey ? { apiKey: p.apiKey } : { clearApiKey: true }),
      }));
      for (const prev of existingProfiles) {
        if (!patches.some((p) => p.id === prev.id)) profRemoved += 1;
      }
      for (const p of patches) {
        const prev = existingById.get(p.id);
        if (!prev) {
          profAdded += 1;
        } else if (
          prev.baseUrl === (p.baseUrl ?? '') &&
          prev.defaultModelId === (p.defaultModelId ?? '') &&
          prev.apiKey === (p.apiKey ?? '')
        ) {
          profUnchanged += 1;
        } else {
          profUpdated += 1;
        }
      }
      settingsPatch.modelProfilePatches = patches;
      settingsPatch.activeModelProfileId = unified.activeModelProfileId;
      expectedActiveId = unified.activeModelProfileId;
      expectedUpstreamBaseUrl = unified.upstreamBaseUrl;
      expectedDefaultModelId = unified.defaultModelId;
    } else {
      if (redactedKey && !currentUnified.upstreamApiKey) {
        warnings.push({
          code: 'REDACTED_PROFILE_KEY_MISSING',
          path: 'settings.upstreamApiKey',
          message: 'Single-endpoint upstreamApiKey is redacted with no local key to preserve.',
          messageZh: '单端点 upstreamApiKey 已脱敏且本地无既有密钥，恢复后需手动填写。',
        });
      } else if (redactedKey && currentUnified.upstreamApiKey && !sameOrigin) {
        warnings.push({
          code: 'PROFILE_ORIGIN_CHANGED_KEY_CLEARED',
          path: 'settings.upstreamApiKey',
          message: 'Single-endpoint upstreamBaseUrl changed origin; existing API key will not be reused.',
          messageZh: '单端点地址源站已变更，既有 API Key 不会被复用。',
        });
      }
      const resolvedKey = hasExplicitNewKey
        ? incomingApiKey
        : (sameOrigin ? currentUnified.upstreamApiKey : '');
      const simulated = syncLegacySingleEndpointIntoProfiles(
        existingProfiles,
        currentUnified.activeModelProfileId,
        {
          upstreamBaseUrl: nextUpstreamBaseUrl,
          upstreamApiKey: resolvedKey,
          defaultModelId: incomingDefaultModelId,
        },
      );
      if (existingProfiles.length === 0) {
        if (simulated.modelProfiles.length > 0) profAdded += 1;
      } else {
        const activePrev = existingById.get(simulated.activeModelProfileId);
        const activeNext = simulated.modelProfiles.find((p) => p.id === simulated.activeModelProfileId);
        const activeSame = Boolean(
          activePrev &&
          activeNext &&
          activePrev.baseUrl === activeNext.baseUrl &&
          activePrev.defaultModelId === activeNext.defaultModelId &&
          activePrev.apiKey === activeNext.apiKey,
        );
        profUnchanged += existingProfiles.length - (activeSame ? 0 : 1);
        if (!activeSame) profUpdated += 1;
      }
      settingsPatch.upstreamBaseUrl = simulated.upstreamBaseUrl;
      settingsPatch.upstreamApiKey = simulated.upstreamApiKey;
      settingsPatch.defaultModelId = simulated.defaultModelId;
      expectedActiveId = simulated.activeModelProfileId;
      expectedUpstreamBaseUrl = simulated.upstreamBaseUrl;
      expectedDefaultModelId = simulated.defaultModelId;
    }
  } else if (mode === 'replace') {
    profRemoved = existingProfiles.length;
    settingsPatch.modelProfilePatches = [];
    settingsPatch.activeModelProfileId = '';
    expectedActiveId = '';
    expectedUpstreamBaseUrl = '';
    expectedDefaultModelId = '';
  } else {
    profUnchanged = existingProfiles.length;
  }

  scalarChecks.push(
    ['upstreamBaseUrl', currentUnified.upstreamBaseUrl, expectedUpstreamBaseUrl],
    ['defaultModelId', currentUnified.defaultModelId, expectedDefaultModelId],
    ['activeModelProfileId', currentUnified.activeModelProfileId, expectedActiveId],
  );

  const hubFieldProvided =
    hasKey('agentHubBaseUrl') ||
    hasKey('agentHubToken') ||
    hasKey('agentHubCookie') ||
    hasKey('agentHubCfClientId') ||
    hasKey('agentHubCfClientSecret');

  if (hubFieldProvided) {
    const sameHubOrigin =
      Boolean(extractNormalizedOrigin(current.agentHubBaseUrl)) &&
      extractNormalizedOrigin(current.agentHubBaseUrl) === extractNormalizedOrigin(nextAgentHubBaseUrl);
    const explicitHubToken =
      hasKey('agentHubToken') && !isRedactedOrEmpty(bundle.settings.agentHubToken, current.agentHubToken)
        ? bundle.settings.agentHubToken
        : '';
    const explicitHubCookie =
      hasKey('agentHubCookie') && !isRedactedOrEmpty(bundle.settings.agentHubCookie)
        ? bundle.settings.agentHubCookie
        : '';
    const explicitHubCfSecret =
      hasKey('agentHubCfClientSecret') && !isRedactedOrEmpty(bundle.settings.agentHubCfClientSecret, current.agentHubCfClientSecret)
        ? bundle.settings.agentHubCfClientSecret
        : '';

    let nextHubToken: string;
    let nextHubCookie: string;
    let nextHubCfSecret: string;
    let nextHubCfClientId: string;

    if (mode === 'replace') {
      nextHubToken = explicitHubToken;
      nextHubCookie = explicitHubToken ? '' : explicitHubCookie;
      nextHubCfSecret = explicitHubCfSecret;
      nextHubCfClientId = bundle.settings.agentHubCfClientId;
    } else {
      const originChanged = hasKey('agentHubBaseUrl') && !sameHubOrigin;
      if (explicitHubToken) {
        nextHubToken = explicitHubToken;
        nextHubCookie = '';
      } else if (explicitHubCookie) {
        nextHubToken = '';
        nextHubCookie = explicitHubCookie;
      } else {
        nextHubToken = originChanged ? '' : current.agentHubToken;
        nextHubCookie = originChanged ? '' : current.agentHubCookie;
      }
      nextHubCfSecret = explicitHubCfSecret || (originChanged ? '' : current.agentHubCfClientSecret);
      nextHubCfClientId = hasKey('agentHubCfClientId')
        ? bundle.settings.agentHubCfClientId
        : (originChanged ? '' : current.agentHubCfClientId);
    }

    if (hasKey('agentHubBaseUrl')) {
      settingsPatch.agentHubBaseUrl = nextAgentHubBaseUrl;
      scalarChecks.push(['agentHubBaseUrl', current.agentHubBaseUrl, nextAgentHubBaseUrl]);
    }
    if (mode === 'replace' || hasKey('agentHubBaseUrl') || hasKey('agentHubToken') || hasKey('agentHubCookie')) {
      settingsPatch.agentHubToken = nextHubToken;
      settingsPatch.agentHubCookie = nextHubCookie;
    }
    if (mode === 'replace' || hasKey('agentHubBaseUrl') || hasKey('agentHubCfClientSecret')) {
      settingsPatch.agentHubCfClientSecret = nextHubCfSecret;
    }
    if (mode === 'replace' || hasKey('agentHubBaseUrl') || hasKey('agentHubCfClientId')) {
      settingsPatch.agentHubCfClientId = nextHubCfClientId;
      scalarChecks.push(['agentHubCfClientId', current.agentHubCfClientId, nextHubCfClientId]);
    }
  }

  if (hasKey('startInstruction')) {
    settingsPatch.startInstruction = bundle.settings.startInstruction;
    scalarChecks.push(['startInstruction', current.startInstruction, bundle.settings.startInstruction]);
  }
  if (hasKey('defaultHarnessMode')) {
    settingsPatch.defaultHarnessMode = bundle.settings.defaultHarnessMode;
    scalarChecks.push(['defaultHarnessMode', current.defaultHarnessMode, bundle.settings.defaultHarnessMode]);
  }
  if (hasKey('defaultExecutionPlane')) {
    settingsPatch.defaultExecutionPlane = bundle.settings.defaultExecutionPlane;
    scalarChecks.push(['defaultExecutionPlane', current.defaultExecutionPlane, bundle.settings.defaultExecutionPlane]);
  }
  if (hasKey('smartPcActiveMute')) {
    settingsPatch.smartPcActiveMute = bundle.settings.smartPcActiveMute;
    scalarChecks.push(['smartPcActiveMute', current.smartPcActiveMute, bundle.settings.smartPcActiveMute]);
  }
  if (hasKey('fcmEnabled')) {
    settingsPatch.fcmEnabled = bundle.settings.fcmEnabled;
    scalarChecks.push(['fcmEnabled', current.fcmEnabled, bundle.settings.fcmEnabled]);
  }
  if (hasKey('notificationsEnabled')) {
    settingsPatch.notificationsEnabled = bundle.settings.notificationsEnabled;
    scalarChecks.push(['notificationsEnabled', current.notificationsEnabled, bundle.settings.notificationsEnabled]);
  }

  const settingsChangedFields: string[] = [];
  for (const [key, prevVal, nextVal] of scalarChecks) {
    if (prevVal !== nextVal) settingsChangedFields.push(key);
  }
  if (hasKey('sidebarPages')) {
    settingsPatch.sidebarPages = [...bundle.settings.sidebarPages];
    if (JSON.stringify(current.sidebarPages) !== JSON.stringify(bundle.settings.sidebarPages)) {
      settingsChangedFields.push('sidebarPages');
    }
  }
  const collectionPlan = applyAutoApproveAndCollectionPlan({
    current,
    incomingAutoApprove: bundle.settings.autoApprove,
    incomingSessionGroups: bundle.settings.sessionGroups,
    incomingPromptSnippets: bundle.settings.promptSnippets,
    hasKey,
    providedAutoApproveKeys,
    mode,
    settingsPatch,
    settingsChangedFields,
  });
  if (!collectionPlan.ok) return collectionPlan;

  return {
    ok: true,
    result: {
      settingsPatch,
      settingsChangedFields,
      modelProfilesSummary: {
        added: profAdded,
        updated: profUpdated,
        unchanged: profUnchanged,
        removed: profRemoved,
      },
    },
  };
}

export function buildSettingsRollbackPatch(prev: ProductSettings): SettingsRestorePatch {
  const unified = resolveUnifiedEndpointAndProfiles(prev.modelProfiles, prev.activeModelProfileId, {
    upstreamBaseUrl: prev.upstreamBaseUrl,
    upstreamApiKey: prev.upstreamApiKey,
    defaultModelId: prev.defaultModelId,
  });
  return {
    startInstruction: prev.startInstruction,
    defaultModelId: unified.defaultModelId,
    defaultHarnessMode: prev.defaultHarnessMode,
    defaultExecutionPlane: prev.defaultExecutionPlane,
    upstreamBaseUrl: unified.upstreamBaseUrl,
    upstreamApiKey: unified.upstreamApiKey,
    modelProfilePatches: unified.modelProfiles.map((p) => ({
      id: p.id,
      name: p.name,
      presetId: p.presetId,
      baseUrl: p.baseUrl,
      defaultModelId: p.defaultModelId,
      ...(p.apiKey ? { apiKey: p.apiKey } : { clearApiKey: true }),
      ...(p.updatedAt ? { updatedAt: p.updatedAt } : {}),
    })),
    activeModelProfileId: unified.activeModelProfileId,
    agentHubBaseUrl: prev.agentHubBaseUrl,
    agentHubToken: prev.agentHubToken,
    agentHubCookie: prev.agentHubCookie,
    agentHubCfClientId: prev.agentHubCfClientId,
    agentHubCfClientSecret: prev.agentHubCfClientSecret,
    sidebarPages: [...prev.sidebarPages],
    smartPcActiveMute: prev.smartPcActiveMute,
    fcmEnabled: prev.fcmEnabled,
    notificationsEnabled: prev.notificationsEnabled,
    autoApprove: normalizeAutoApproveSettings(prev.autoApprove),
    sessionGroups: normalizeSessionGroups(prev.sessionGroups),
    promptSnippets: normalizePromptSnippets(prev.promptSnippets),
  };
}

function isSubpath(rootReal: string, candidate: string): boolean {
  const rel = relative(rootReal, candidate);
  return rel === '' || (rel !== '..' && !rel.startsWith('../') && !rel.startsWith('..\\') && !isAbsolute(rel));
}

function listCommandVariantEntries(
  commandsDir: string,
  targetIds: ReadonlySet<string>,
): Array<{ fileName: string; filePath: string; id: string }> {
  if (!existsSync(commandsDir)) return [];
  const matches: Array<{ fileName: string; filePath: string; id: string }> = [];
  for (const ent of readdirSync(commandsDir, { withFileTypes: true })) {
    if (ent.name.startsWith('.') || ent.isSymbolicLink() || !ent.isFile()) continue;
    if (!ent.name.toLowerCase().endsWith('.md') || ent.name.toLowerCase() === 'readme.md') continue;
    const slugCheck = validateSlashCommandSlug(ent.name.slice(0, -3));
    if (!slugCheck.ok || !targetIds.has(slugCheck.id)) continue;
    matches.push({ fileName: ent.name, filePath: resolve(commandsDir, ent.name), id: slugCheck.id });
  }
  return matches;
}

export function snapshotCommandsForRestore(
  commandsDir: string,
  commandsToWrite: readonly ConfigBackupCommandEntry[],
  commandIdsToRemove: readonly string[],
): CommandFileSnapshot[] {
  const targetIds = new Set<string>();
  for (const cmd of commandsToWrite) targetIds.add(cmd.id);
  for (const id of commandIdsToRemove) targetIds.add(id);

  const snapshots: CommandFileSnapshot[] = [];
  const snapshottedPaths = new Set<string>();

  for (const match of listCommandVariantEntries(commandsDir, targetIds)) {
    try {
      const stat = lstatSync(match.filePath);
      if (stat.isFile()) {
        snapshots.push({ filePath: match.filePath, existed: true, content: readFileSync(match.filePath, 'utf8') });
        snapshottedPaths.add(match.filePath);
      }
    } catch { /* ignore unreadable file */ }
  }

  for (const cmd of commandsToWrite) {
    const canonicalPath = resolve(commandsDir, `${cmd.id}.md`);
    if (!snapshottedPaths.has(canonicalPath)) {
      snapshots.push({ filePath: canonicalPath, existed: false });
      snapshottedPaths.add(canonicalPath);
    }
  }
  return snapshots;
}

export function restoreCommandSnapshots(
  snapshots: readonly CommandFileSnapshot[],
  commandsDir: string,
  commandsDirExisted: boolean,
): void {
  // Remove newly created files before restoring original files (safe on case-insensitive FS)
  for (const snap of snapshots) {
    if (snap.existed) continue;
    try {
      if (existsSync(snap.filePath) && lstatSync(snap.filePath).isFile()) {
        rmSync(snap.filePath, { force: true });
      }
    } catch { /* best-effort rollback */ }
  }
  for (const snap of snapshots) {
    if (!snap.existed || snap.content === undefined) continue;
    try {
      mkdirSync(dirname(snap.filePath), { recursive: true });
      writeAtomicUtf8Sync(snap.filePath, snap.content, false);
    } catch { /* best-effort rollback */ }
  }
  if (!commandsDirExisted && existsSync(commandsDir)) {
    try {
      if (readdirSync(commandsDir).length === 0) rmSync(commandsDir, { recursive: true, force: true });
    } catch { /* ignore */ }
  }
}

export function writeGlobalCommandsAtomic(
  commandsDir: string,
  commandsToWrite: readonly ConfigBackupCommandEntry[],
  commandIdsToRemove: readonly string[],
  writeFile: (filePath: string, content: string, restrictMode?: boolean) => void = writeAtomicUtf8Sync,
): void {
  if (commandsToWrite.length === 0 && commandIdsToRemove.length === 0) return;
  mkdirSync(commandsDir, { recursive: true });
  const rootReal = realpathSync(commandsDir);
  const writtenIds = new Set<string>();
  for (const cmd of commandsToWrite) {
    const filePath = resolve(rootReal, `${cmd.id}.md`);
    if (!isSubpath(rootReal, filePath)) continue;
    writeFile(filePath, serializeSlashCommandMarkdown({ description: cmd.description, body: cmd.body }), false);
    writtenIds.add(cmd.id);
  }

  const removeSet = new Set(commandIdsToRemove);
  const entries = readdirSync(commandsDir, { withFileTypes: true });
  const existingExactNames = new Set(entries.map((e) => e.name));

  for (const ent of entries) {
    if (ent.name.startsWith('.') || ent.isSymbolicLink() || !ent.isFile()) continue;
    if (!ent.name.toLowerCase().endsWith('.md') || ent.name.toLowerCase() === 'readme.md') continue;
    const slugCheck = validateSlashCommandSlug(ent.name.slice(0, -3));
    if (!slugCheck.ok) continue;

    const canonicalName = `${slugCheck.id}.md`;
    const isStaleVariant =
      writtenIds.has(slugCheck.id) &&
      ent.name !== canonicalName &&
      existingExactNames.has(canonicalName);
    if (!removeSet.has(slugCheck.id) && !isStaleVariant) continue;

    const filePath = join(commandsDir, ent.name);
    if (isSubpath(rootReal, realpathSync(filePath))) rmSync(filePath, { force: true });
  }
}
