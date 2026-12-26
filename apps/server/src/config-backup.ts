/**
 * Osmat Versioned JSON Config Backup & Previewed Restore (`config-backup.ts`).
 * - Exports & restores 4 domains: product settings + model provider profiles,
 *   global `~/.Osmat/mcp.json`, global `~/.Osmat/commands/*.md`, and optional client `uiPreferences`.
 * - Redacts all secrets by default (`REDACTED_SECRET_PLACEHOLDER`); only exports raw secrets on explicit opt-in.
 * - Strictly excludes `memory/MEMORY.md`, `memory/USER.md`, and IndexedDB wallpaper blobs.
 * - Validates entire bundle before any disk/store write and persists files atomically via `writeAtomicUtf8Sync`.
 * Author: Tanner
 */
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { normalizeAutoApproveSettings } from '@osmat/protocol';
import { serializeSlashCommandMarkdown } from '@osmat/harness';
import { loadDiskSlashCommandsAsync } from './command-sync.js';
import {
  readLocalMcpConfigFile,
  resolveGlobalMcpConfigPath,
  validateLocalMcpJsonText,
} from './local-mcp-management.js';
import {
  extractValidProfileOrigin,
  MAX_PROFILES,
  type ModelProviderProfilePatch,
} from './model-provider-profiles.js';
import { resolveDefaultOsmatHomeDir } from './osmat-home.js';
import { extractNormalizedOrigin, type ProductSettings } from './product-settings-helpers.js';
import { writeAtomicUtf8Sync } from './product-store-io.js';
import type { ProductStore } from './product-store.js';
import {
  isPlainRecord,
  isRedactedOrEmpty,
  OSMAT_BACKUP_SCHEMA,
  OSMAT_BACKUP_SCHEMA_VERSION,
  REDACTED_SECRET_PLACEHOLDER,
  redactSecretValue,
  redactUrlSecrets,
  resolveRedactedCliArgs,
  resolveRedactedUrl,
  sanitizeMcpServerEntryForBackup,
  SENSITIVE_KEY_RE,
  validateConfigBackupBundle,
  type ConfigBackupCommandEntry,
  type ConfigBackupMcpServerEntry,
  type ConfigBackupValidationIssue,
  type ConfigRestoreMode,
  type ConfigRestorePreview,
  type OsmatConfigBackupBundle,
} from './config-backup-validation.js';

export {
  OSMAT_BACKUP_SCHEMA,
  OSMAT_BACKUP_SCHEMA_VERSION,
  REDACTED_SECRET_PLACEHOLDER,
  validateConfigBackupBundle,
  type ConfigBackupCommandEntry,
  type ConfigBackupMcpServerEntry,
  type ConfigBackupValidationIssue,
  type ConfigRestoreMode,
  type ConfigRestorePreview,
  type OsmatConfigBackupBundle,
};

export interface ConfigBackupContext {
  productStore: ProductStore;
  serverVersion: string;
  osmatHomeDir?: string | null;
  writeFile?: (filePath: string, content: string, restrictMode?: boolean) => void;
}

function resolveHomeDir(ctx: ConfigBackupContext): string {
  return ctx.osmatHomeDir?.trim() || ctx.productStore.osmatHome?.rootDir || resolveDefaultOsmatHomeDir();
}

function resolveCommandsDir(ctx: ConfigBackupContext): string {
  return ctx.productStore.osmatHome?.commandsDir ?? join(resolveHomeDir(ctx), 'commands');
}

function readGlobalMcpServersMap(osmatHomeDir: string): Record<string, ConfigBackupMcpServerEntry> {
  const file = readLocalMcpConfigFile('global', { osmatHomeDir });
  if ('ok' in file || !file.exists || !file.valid) return {};
  try {
    const parsed = JSON.parse(file.content) as Record<string, unknown>;
    if (!isPlainRecord(parsed) || !isPlainRecord(parsed.mcpServers)) return {};
    const out: Record<string, ConfigBackupMcpServerEntry> = {};
    for (const [name, entry] of Object.entries(parsed.mcpServers)) {
      if (name.trim() && isPlainRecord(entry)) {
        out[name.trim()] = entry as ConfigBackupMcpServerEntry;
      }
    }
    return out;
  } catch {
    return {};
  }
}

export async function buildConfigBackupBundle(
  ctx: ConfigBackupContext,
  options: { includeSecrets?: boolean } = {},
): Promise<OsmatConfigBackupBundle> {
  const includeSecrets = options.includeSecrets === true;
  const homeDir = resolveHomeDir(ctx);
  const current = ctx.productStore.getSettings();
  const profiles = (current.modelProfiles ?? []).map((p) => ({
    id: p.id,
    name: p.name,
    presetId: p.presetId,
    baseUrl: redactUrlSecrets(p.baseUrl, includeSecrets),
    apiKey: redactSecretValue(p.apiKey, includeSecrets),
    defaultModelId: p.defaultModelId,
    ...(p.updatedAt ? { updatedAt: p.updatedAt } : {}),
  }));

  const rawMcpServers = readGlobalMcpServersMap(homeDir);
  const mcpServers: Record<string, ConfigBackupMcpServerEntry> = {};
  for (const [name, entry] of Object.entries(rawMcpServers)) {
    mcpServers[name] = sanitizeMcpServerEntryForBackup(entry, includeSecrets);
  }

  const diskCommands = await loadDiskSlashCommandsAsync(resolveCommandsDir(ctx), 'global');
  const commands: ConfigBackupCommandEntry[] = diskCommands.map((cmd) => ({
    id: cmd.id,
    description: cmd.description,
    body: cmd.body,
  }));

  return {
    $schema: OSMAT_BACKUP_SCHEMA,
    schemaVersion: OSMAT_BACKUP_SCHEMA_VERSION,
    exportedAt: new Date().toISOString(),
    serverVersion: ctx.serverVersion,
    secretsIncluded: includeSecrets,
    settings: {
      startInstruction: current.startInstruction,
      defaultModelId: current.defaultModelId,
      defaultHarnessMode: current.defaultHarnessMode,
      defaultExecutionPlane: current.defaultExecutionPlane,
      upstreamBaseUrl: redactUrlSecrets(current.upstreamBaseUrl, includeSecrets),
      upstreamApiKey: redactSecretValue(current.upstreamApiKey, includeSecrets),
      modelProfiles: profiles,
      activeModelProfileId: current.activeModelProfileId ?? '',
      agentHubBaseUrl: redactUrlSecrets(current.agentHubBaseUrl, includeSecrets),
      agentHubToken: redactSecretValue(current.agentHubToken, includeSecrets),
      agentHubCookie: redactSecretValue(current.agentHubCookie, includeSecrets),
      agentHubCfClientId: current.agentHubCfClientId,
      agentHubCfClientSecret: redactSecretValue(current.agentHubCfClientSecret, includeSecrets),
      sidebarPages: [...current.sidebarPages],
      smartPcActiveMute: current.smartPcActiveMute,
      fcmEnabled: current.fcmEnabled,
      notificationsEnabled: current.notificationsEnabled,
      autoApprove: normalizeAutoApproveSettings(current.autoApprove),
    },
    mcpServers,
    commands,
  };
}

interface ComputedRestorePlan {
  preview: ConfigRestorePreview;
  settingsPatch: Partial<ProductSettings> & { modelProfilePatches: ModelProviderProfilePatch[] };
  nextMcpServers: Record<string, ConfigBackupMcpServerEntry>;
  commandsToWrite: ConfigBackupCommandEntry[];
  commandIdsToRemove: string[];
}

function mergeMcpSecretMap(
  incoming: Record<string, string> | undefined,
  existing: Record<string, string> | undefined,
  mode: ConfigRestoreMode,
  basePath: string,
  redactedFields: string[],
  warnings: ConfigRestorePreview['warnings'],
): Record<string, string> | undefined {
  if (!incoming) return undefined;
  const out: Record<string, string> = {};
  for (const [k, rawVal] of Object.entries(incoming)) {
    const fieldPath = `${basePath}.${k}`;
    if (rawVal.trim() === REDACTED_SECRET_PLACEHOLDER) {
      redactedFields.push(fieldPath);
      if (mode === 'merge' && existing && typeof existing[k] === 'string' && existing[k]!.trim()) {
        out[k] = existing[k]!;
      } else {
        out[k] = '';
        warnings.push({
          code: 'REDACTED_CREDENTIAL_EMPTY',
          path: fieldPath,
          message: `Redacted secret "${fieldPath}" has no local value to preserve and will be left empty.`,
          messageZh: `已脱敏凭据 "${fieldPath}" 无本地值可保留，将置为空。`,
        });
      }
    } else if (mode === 'merge' && !rawVal.trim() && existing && typeof existing[k] === 'string' && existing[k]!.trim() && SENSITIVE_KEY_RE.test(k)) {
      out[k] = existing[k]!;
    } else {
      out[k] = rawVal;
    }
  }
  return out;
}

async function computeRestorePlan(
  ctx: ConfigBackupContext,
  bundle: OsmatConfigBackupBundle,
  mode: ConfigRestoreMode,
  dryRun: boolean,
): Promise<{ ok: true; plan: ComputedRestorePlan } | { ok: false; issues: ConfigBackupValidationIssue[] }> {
  const current = ctx.productStore.getSettings();
  const existingProfiles = current.modelProfiles ?? [];
  const existingById = new Map(existingProfiles.map((p) => [p.id, p]));
  const incomingProfiles = bundle.settings.modelProfiles;

  const redactedFields: string[] = [];
  const warnings: ConfigRestorePreview['warnings'] = [];
  const reconfigureIssues: ConfigBackupValidationIssue[] = [];

  const resolvedUpstreamUrl = resolveRedactedUrl(bundle.settings.upstreamBaseUrl, current.upstreamBaseUrl, mode);
  if (resolvedUpstreamUrl.hadRedacted) redactedFields.push('settings.upstreamBaseUrl');
  if (!resolvedUpstreamUrl.ok) {
    reconfigureIssues.push({
      code: 'REDACTED_URL_REQUIRES_RECONFIGURE',
      path: 'settings.upstreamBaseUrl',
      message: 'settings.upstreamBaseUrl contains redacted credential(s) that cannot be safely matched to the local target; reconfigure this URL or import a backup with credentials.',
      messageZh: 'settings.upstreamBaseUrl 包含已脱敏凭据且无法安全匹配本机目标，请重新配置或导入含凭据的备份。',
    });
  }
  const nextUpstreamBaseUrl = resolvedUpstreamUrl.ok ? resolvedUpstreamUrl.value : bundle.settings.upstreamBaseUrl;

  if (bundle.settings.upstreamApiKey === REDACTED_SECRET_PLACEHOLDER) redactedFields.push('settings.upstreamApiKey');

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
  const nextAgentHubBaseUrl = resolvedHubUrl.ok ? resolvedHubUrl.value : bundle.settings.agentHubBaseUrl;

  if (bundle.settings.agentHubToken === REDACTED_SECRET_PLACEHOLDER) redactedFields.push('settings.agentHubToken');
  if (bundle.settings.agentHubCookie === REDACTED_SECRET_PLACEHOLDER) redactedFields.push('settings.agentHubCookie');
  if (bundle.settings.agentHubCfClientSecret === REDACTED_SECRET_PLACEHOLDER) redactedFields.push('settings.agentHubCfClientSecret');

  const uiNotif = isPlainRecord(bundle.uiPreferences?.notifications) ? bundle.uiPreferences.notifications : null;
  if (uiNotif && uiNotif.ntfyToken === REDACTED_SECRET_PLACEHOLDER) {
    redactedFields.push('uiPreferences.notifications.ntfyToken');
  }

  const profilePatches: ModelProviderProfilePatch[] = [];
  let profAdded = 0;
  let profUpdated = 0;
  let profUnchanged = 0;
  let profRemoved = 0;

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

  const sameHubOrigin =
    Boolean(extractNormalizedOrigin(current.agentHubBaseUrl)) &&
    extractNormalizedOrigin(current.agentHubBaseUrl) === extractNormalizedOrigin(nextAgentHubBaseUrl);
  const explicitHubToken = !isRedactedOrEmpty(bundle.settings.agentHubToken, current.agentHubToken) ? bundle.settings.agentHubToken : '';
  const explicitHubCookie = !isRedactedOrEmpty(bundle.settings.agentHubCookie) ? bundle.settings.agentHubCookie : '';
  const explicitHubCfSecret = !isRedactedOrEmpty(bundle.settings.agentHubCfClientSecret, current.agentHubCfClientSecret) ? bundle.settings.agentHubCfClientSecret : '';

  let nextHubToken: string;
  let nextHubCookie: string;
  let nextHubCfSecret: string;
  if (mode === 'replace') {
    nextHubToken = explicitHubToken;
    nextHubCookie = explicitHubToken ? '' : explicitHubCookie;
    nextHubCfSecret = explicitHubCfSecret;
  } else {
    if (explicitHubToken) {
      nextHubToken = explicitHubToken;
      nextHubCookie = '';
    } else if (explicitHubCookie) {
      nextHubToken = '';
      nextHubCookie = explicitHubCookie;
    } else {
      nextHubToken = sameHubOrigin ? current.agentHubToken : '';
      nextHubCookie = sameHubOrigin ? current.agentHubCookie : '';
    }
    nextHubCfSecret = explicitHubCfSecret || (sameHubOrigin ? current.agentHubCfClientSecret : '');
  }

  const nextActiveId =
    bundle.settings.activeModelProfileId && profilePatches.some((p) => p.id === bundle.settings.activeModelProfileId)
      ? bundle.settings.activeModelProfileId
      : (mode === 'merge' && current.activeModelProfileId && profilePatches.some((p) => p.id === current.activeModelProfileId))
        ? current.activeModelProfileId
        : (profilePatches[0]?.id ?? '');

  const settingsPatch: Partial<ProductSettings> & { modelProfilePatches: ModelProviderProfilePatch[] } = {
    startInstruction: bundle.settings.startInstruction,
    defaultModelId: bundle.settings.defaultModelId,
    defaultHarnessMode: bundle.settings.defaultHarnessMode,
    defaultExecutionPlane: bundle.settings.defaultExecutionPlane,
    upstreamBaseUrl: nextUpstreamBaseUrl,
    modelProfilePatches: profilePatches,
    activeModelProfileId: nextActiveId,
    agentHubBaseUrl: nextAgentHubBaseUrl,
    agentHubToken: nextHubToken,
    agentHubCookie: nextHubCookie,
    agentHubCfClientId: bundle.settings.agentHubCfClientId,
    agentHubCfClientSecret: nextHubCfSecret,
    sidebarPages: [...bundle.settings.sidebarPages],
    smartPcActiveMute: bundle.settings.smartPcActiveMute,
    fcmEnabled: bundle.settings.fcmEnabled,
    notificationsEnabled: bundle.settings.notificationsEnabled,
    autoApprove: normalizeAutoApproveSettings(bundle.settings.autoApprove),
  };

  const settingsChangedFields: string[] = [];
  const scalarChecks: Array<[string, unknown, unknown]> = [
    ['startInstruction', current.startInstruction, bundle.settings.startInstruction],
    ['defaultModelId', current.defaultModelId, bundle.settings.defaultModelId],
    ['defaultHarnessMode', current.defaultHarnessMode, bundle.settings.defaultHarnessMode],
    ['defaultExecutionPlane', current.defaultExecutionPlane, bundle.settings.defaultExecutionPlane],
    ['upstreamBaseUrl', current.upstreamBaseUrl, nextUpstreamBaseUrl],
    ['activeModelProfileId', current.activeModelProfileId ?? '', nextActiveId],
    ['agentHubBaseUrl', current.agentHubBaseUrl, nextAgentHubBaseUrl],
    ['agentHubCfClientId', current.agentHubCfClientId, bundle.settings.agentHubCfClientId],
    ['smartPcActiveMute', current.smartPcActiveMute, bundle.settings.smartPcActiveMute],
    ['fcmEnabled', current.fcmEnabled, bundle.settings.fcmEnabled],
    ['notificationsEnabled', current.notificationsEnabled, bundle.settings.notificationsEnabled],
  ];
  for (const [key, prevVal, nextVal] of scalarChecks) {
    if (prevVal !== nextVal) settingsChangedFields.push(key);
  }
  if (JSON.stringify(current.sidebarPages) !== JSON.stringify(bundle.settings.sidebarPages)) settingsChangedFields.push('sidebarPages');
  if (JSON.stringify(normalizeAutoApproveSettings(current.autoApprove)) !== JSON.stringify(bundle.settings.autoApprove)) settingsChangedFields.push('autoApprove');

  const homeDir = resolveHomeDir(ctx);
  const existingMcp = readGlobalMcpServersMap(homeDir);
  const nextMcpServers: Record<string, ConfigBackupMcpServerEntry> = mode === 'merge' ? { ...existingMcp } : {};
  let mcpAdded = 0;
  let mcpUpdated = 0;
  let mcpUnchanged = 0;
  let mcpRemoved = 0;

  for (const name of Object.keys(existingMcp)) {
    if (!Object.prototype.hasOwnProperty.call(bundle.mcpServers, name)) {
      if (mode === 'replace') mcpRemoved += 1;
      else mcpUnchanged += 1;
    }
  }
  for (const [name, incomingEntry] of Object.entries(bundle.mcpServers)) {
    const prevEntry = existingMcp[name];
    const resolvedEntry: ConfigBackupMcpServerEntry = sanitizeMcpServerEntryForBackup(incomingEntry, true);
    if (incomingEntry.env) resolvedEntry.env = mergeMcpSecretMap(incomingEntry.env, prevEntry?.env, mode, `mcpServers.${name}.env`, redactedFields, warnings);
    if (incomingEntry.headers) resolvedEntry.headers = mergeMcpSecretMap(incomingEntry.headers, prevEntry?.headers, mode, `mcpServers.${name}.headers`, redactedFields, warnings);
    if (typeof incomingEntry.url === 'string') {
      const resolvedUrl = resolveRedactedUrl(incomingEntry.url, prevEntry?.url, mode);
      if (resolvedUrl.hadRedacted) redactedFields.push(`mcpServers.${name}.url`);
      if (resolvedUrl.ok) {
        resolvedEntry.url = resolvedUrl.value;
      } else {
        reconfigureIssues.push({
          code: 'REDACTED_MCP_URL_REQUIRES_RECONFIGURE',
          path: `mcpServers.${name}.url`,
          message: `MCP server "${name}" URL contains redacted credential(s) that cannot be safely matched to the local target; reconfigure this server or import a backup with credentials.`,
          messageZh: `MCP 服务 "${name}" 的 URL 包含已脱敏凭据且无法安全匹配本机目标，请重新配置该服务或导入含凭据的备份。`,
        });
      }
    }
    if (Array.isArray(incomingEntry.args)) {
      const resolvedArgs = resolveRedactedCliArgs(incomingEntry, prevEntry, mode);
      if (resolvedArgs.hadRedacted) redactedFields.push(`mcpServers.${name}.args`);
      if (resolvedArgs.ok) {
        resolvedEntry.args = resolvedArgs.value;
      } else {
        reconfigureIssues.push({
          code: 'REDACTED_MCP_ARGS_REQUIRES_RECONFIGURE',
          path: `mcpServers.${name}.args`,
          message: `MCP server "${name}" args contain redacted credential(s) that cannot be safely matched to the local target; reconfigure this server or import a backup with credentials.`,
          messageZh: `MCP 服务 "${name}" 的启动参数包含已脱敏凭据且无法安全匹配本机目标，请重新配置该服务或导入含凭据的备份。`,
        });
      }
    }
    nextMcpServers[name] = resolvedEntry;
    if (!prevEntry) mcpAdded += 1;
    else if (JSON.stringify(prevEntry) === JSON.stringify(resolvedEntry)) mcpUnchanged += 1;
    else mcpUpdated += 1;
  }

  if (reconfigureIssues.length > 0) {
    return { ok: false, issues: reconfigureIssues };
  }

  const existingCommands = await loadDiskSlashCommandsAsync(resolveCommandsDir(ctx), 'global');
  const existingCmdById = new Map(existingCommands.map((c) => [c.id, c]));
  const incomingCmdIds = new Set(bundle.commands.map((c) => c.id));
  const commandsToWrite: ConfigBackupCommandEntry[] = [];
  const commandIdsToRemove: string[] = [];
  let cmdAdded = 0;
  let cmdUpdated = 0;
  let cmdUnchanged = 0;
  let cmdRemoved = 0;

  for (const existing of existingCommands) {
    if (!incomingCmdIds.has(existing.id)) {
      if (mode === 'replace') {
        commandIdsToRemove.push(existing.id);
        cmdRemoved += 1;
      } else {
        cmdUnchanged += 1;
      }
    }
  }
  for (const cmd of bundle.commands) {
    const prev = existingCmdById.get(cmd.id);
    if (!prev) {
      cmdAdded += 1;
      commandsToWrite.push(cmd);
    } else if (prev.description === cmd.description && prev.body === cmd.body) {
      cmdUnchanged += 1;
    } else {
      cmdUpdated += 1;
      commandsToWrite.push(cmd);
    }
  }

  if (!bundle.secretsIncluded && redactedFields.length > 0 && mode === 'merge') {
    warnings.push({
      code: 'SECRETS_REDACTED_PRESERVED',
      message: 'This backup has redacted credentials. Existing local keys and tokens will be preserved in merge mode.',
      messageZh: '此备份不包含明文凭据；合并模式下将保留本机已有的密钥与令牌。',
    });
  }

  return {
    ok: true,
    plan: {
      preview: {
        schemaVersion: bundle.schemaVersion,
        exportedAt: bundle.exportedAt,
        serverVersion: bundle.serverVersion,
        secretsIncluded: bundle.secretsIncluded,
        mode,
        dryRun,
        summary: {
          settingsChangedFields,
          modelProfiles: { added: profAdded, updated: profUpdated, unchanged: profUnchanged, removed: profRemoved },
          mcpServers: { added: mcpAdded, updated: mcpUpdated, unchanged: mcpUnchanged, removed: mcpRemoved },
          commands: { added: cmdAdded, updated: cmdUpdated, unchanged: cmdUnchanged, removed: cmdRemoved },
          uiPreferencesIncluded: Boolean(bundle.uiPreferences),
        },
        redactedFields,
        warnings,
      },
      settingsPatch,
      nextMcpServers,
      commandsToWrite,
      commandIdsToRemove,
    },
  };
}

function isSubpath(rootReal: string, candidate: string): boolean {
  const rel = relative(rootReal, candidate);
  return rel === '' || (rel !== '..' && !rel.startsWith('../') && !rel.startsWith('..\\') && !isAbsolute(rel));
}

interface CommandFileSnapshot {
  filePath: string;
  existed: boolean;
  content?: string;
}

function buildSettingsRollbackPatch(
  prev: ProductSettings,
): Partial<ProductSettings> & { modelProfilePatches?: ModelProviderProfilePatch[] } {
  const prevProfiles = prev.modelProfiles ?? [];
  return {
    startInstruction: prev.startInstruction,
    defaultModelId: prev.defaultModelId,
    defaultHarnessMode: prev.defaultHarnessMode,
    defaultExecutionPlane: prev.defaultExecutionPlane,
    upstreamBaseUrl: prev.upstreamBaseUrl,
    upstreamApiKey: prev.upstreamApiKey,
    ...(prevProfiles.length > 0 || (!prev.upstreamBaseUrl && !prev.upstreamApiKey && !prev.defaultModelId)
      ? {
          modelProfilePatches: prevProfiles.map((p) => ({
            id: p.id,
            name: p.name,
            presetId: p.presetId,
            baseUrl: p.baseUrl,
            defaultModelId: p.defaultModelId,
            ...(p.apiKey ? { apiKey: p.apiKey } : { clearApiKey: true }),
            ...(p.updatedAt ? { updatedAt: p.updatedAt } : {}),
          })),
        }
      : {}),
    activeModelProfileId: prev.activeModelProfileId ?? '',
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
  };
}

function snapshotCommandsForRestore(
  commandsDir: string,
  commandsToWrite: readonly ConfigBackupCommandEntry[],
  commandIdsToRemove: readonly string[],
): CommandFileSnapshot[] {
  const ids = new Set<string>();
  for (const cmd of commandsToWrite) ids.add(cmd.id);
  for (const id of commandIdsToRemove) ids.add(id);
  const snapshots: CommandFileSnapshot[] = [];
  for (const id of ids) {
    const filePath = resolve(commandsDir, `${id}.md`);
    if (existsSync(filePath)) {
      try {
        const stat = lstatSync(filePath);
        if (stat.isFile()) {
          snapshots.push({ filePath, existed: true, content: readFileSync(filePath, 'utf8') });
          continue;
        }
      } catch { /* fall through */ }
    }
    snapshots.push({ filePath, existed: false });
  }
  return snapshots;
}

function restoreCommandSnapshots(snapshots: readonly CommandFileSnapshot[], commandsDir: string, commandsDirExisted: boolean): void {
  for (const snap of snapshots) {
    try {
      if (snap.existed && snap.content !== undefined) {
        mkdirSync(dirname(snap.filePath), { recursive: true });
        writeAtomicUtf8Sync(snap.filePath, snap.content, false);
      } else if (existsSync(snap.filePath) && lstatSync(snap.filePath).isFile()) {
        rmSync(snap.filePath, { force: true });
      }
    } catch { /* best-effort rollback */ }
  }
  if (!commandsDirExisted && existsSync(commandsDir)) {
    try {
      if (readdirSync(commandsDir).length === 0) rmSync(commandsDir, { recursive: true, force: true });
    } catch { /* ignore */ }
  }
}

function writeGlobalCommandsAtomic(
  commandsDir: string,
  commandsToWrite: readonly ConfigBackupCommandEntry[],
  commandIdsToRemove: readonly string[],
  writeFile: (filePath: string, content: string, restrictMode?: boolean) => void = writeAtomicUtf8Sync,
): void {
  if (commandsToWrite.length === 0 && commandIdsToRemove.length === 0) return;
  mkdirSync(commandsDir, { recursive: true });
  const rootReal = realpathSync(commandsDir);
  for (const cmd of commandsToWrite) {
    const filePath = resolve(rootReal, `${cmd.id}.md`);
    if (!isSubpath(rootReal, filePath)) continue;
    writeFile(filePath, serializeSlashCommandMarkdown({ description: cmd.description, body: cmd.body }), false);
  }
  if (commandIdsToRemove.length > 0) {
    const removeSet = new Set(commandIdsToRemove);
    for (const ent of readdirSync(commandsDir, { withFileTypes: true })) {
      if (ent.name.startsWith('.') || ent.isSymbolicLink() || !ent.isFile()) continue;
      if (!ent.name.toLowerCase().endsWith('.md') || ent.name.toLowerCase() === 'readme.md') continue;
      if (!removeSet.has(ent.name.slice(0, -3))) continue;
      const filePath = join(commandsDir, ent.name);
      if (isSubpath(rootReal, realpathSync(filePath))) rmSync(filePath, { force: true });
    }
  }
}

export async function previewOrApplyConfigRestore(
  ctx: ConfigBackupContext,
  rawBundle: unknown,
  options: { dryRun: boolean; mode: ConfigRestoreMode },
): Promise<
  | { ok: true; applied: boolean; preview: ConfigRestorePreview; agentHubAccountChanged: boolean; uiPreferences?: Record<string, unknown> }
  | { ok: false; issues: ConfigBackupValidationIssue[] }
> {
  const validated = validateConfigBackupBundle(rawBundle);
  if (!validated.ok) return validated;

  const planned = await computeRestorePlan(ctx, validated.bundle, options.mode, options.dryRun);
  if (!planned.ok) return planned;

  if (options.dryRun) {
    return {
      ok: true,
      applied: false,
      preview: planned.plan.preview,
      agentHubAccountChanged: false,
      ...(validated.bundle.uiPreferences ? { uiPreferences: validated.bundle.uiPreferences } : {}),
    };
  }

  const mcpText = `${JSON.stringify({ mcpServers: planned.plan.nextMcpServers }, null, 2)}\n`;
  const mcpValidation = validateLocalMcpJsonText(mcpText);
  if (!mcpValidation.ok) {
    return {
      ok: false,
      issues: [{
        code: mcpValidation.code.toUpperCase(),
        path: mcpValidation.path ?? 'mcpServers',
        message: mcpValidation.message,
        messageZh: mcpValidation.messageZh,
      }],
    };
  }

  const writeFile = ctx.writeFile ?? writeAtomicUtf8Sync;
  const prevSettings = ctx.productStore.getSettings();
  const globalMcpPath = resolveGlobalMcpConfigPath(resolveHomeDir(ctx));
  const prevMcpExists = existsSync(globalMcpPath) && lstatSync(globalMcpPath).isFile();
  const prevMcpContent = prevMcpExists ? readFileSync(globalMcpPath, 'utf8') : undefined;
  const commandsDir = resolveCommandsDir(ctx);
  const commandsDirExisted = existsSync(commandsDir);
  const prevCommandSnapshots = snapshotCommandsForRestore(
    commandsDir,
    planned.plan.commandsToWrite,
    planned.plan.commandIdsToRemove,
  );

  let settingsAttempted = false;
  let mcpAttempted = false;
  let commandsAttempted = false;
  let nextSettings = prevSettings;

  try {
    settingsAttempted = true;
    ctx.productStore.updateSettings(planned.plan.settingsPatch);
    await ctx.productStore.flush();
    nextSettings = ctx.productStore.getSettings();

    mcpAttempted = true;
    mkdirSync(dirname(globalMcpPath), { recursive: true });
    writeFile(globalMcpPath, mcpValidation.normalizedJson, false);

    commandsAttempted = true;
    writeGlobalCommandsAtomic(commandsDir, planned.plan.commandsToWrite, planned.plan.commandIdsToRemove, writeFile);
  } catch (err) {
    if (commandsAttempted) {
      restoreCommandSnapshots(prevCommandSnapshots, commandsDir, commandsDirExisted);
    }
    if (mcpAttempted) {
      try {
        if (prevMcpExists && prevMcpContent !== undefined) {
          writeAtomicUtf8Sync(globalMcpPath, prevMcpContent, false);
        } else if (existsSync(globalMcpPath) && lstatSync(globalMcpPath).isFile()) {
          rmSync(globalMcpPath, { force: true });
        }
      } catch { /* best-effort rollback */ }
    }
    if (settingsAttempted) {
      try {
        ctx.productStore.updateSettings(buildSettingsRollbackPatch(prevSettings));
        await ctx.productStore.flush();
      } catch { /* best-effort rollback */ }
    }
    throw err;
  }

  const agentHubAccountChanged =
    nextSettings.agentHubBaseUrl !== prevSettings.agentHubBaseUrl ||
    nextSettings.agentHubToken !== prevSettings.agentHubToken ||
    nextSettings.agentHubCookie !== prevSettings.agentHubCookie;

  return {
    ok: true,
    applied: true,
    preview: planned.plan.preview,
    agentHubAccountChanged,
    ...(validated.bundle.uiPreferences ? { uiPreferences: validated.bundle.uiPreferences } : {}),
  };
}
