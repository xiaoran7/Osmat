/**
 * Osmat Versioned JSON Config Backup & Previewed Restore (`config-backup.ts`).
 * - Exports & restores 4 domains: product settings + model provider profiles,
 *   global `~/.Osmat/mcp.json`, global `~/.Osmat/commands/*.md`, and optional client `uiPreferences`.
 * - Redacts all secrets by default (`REDACTED_SECRET_PLACEHOLDER`); only exports raw secrets on explicit opt-in.
 * - Strictly excludes `memory/MEMORY.md`, `memory/USER.md`, and IndexedDB wallpaper blobs.
 * - Validates entire bundle before any disk/store write and persists files atomically via `writeAtomicUtf8Sync`.
 * Author: Tanner
 */
import { existsSync, lstatSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import {
  normalizeAutoApproveSettings,
  normalizePromptSnippets,
  normalizeSessionGroups,
  type AutoApproveCategory,
} from '@osmat/protocol';
import { loadDiskSlashCommandsAsync } from './command-sync.js';
import {
  readLocalMcpConfigFile,
  resolveGlobalMcpConfigPath,
  validateLocalMcpJsonText,
} from './local-mcp-management.js';
import { resolveDefaultOsmatHomeDir } from './osmat-home.js';
import { writeAtomicUtf8Sync } from './product-store-io.js';
import type { ProductStore } from './product-store.js';
import {
  buildSettingsRestorePlan,
  buildSettingsRollbackPatch,
  isSameMcpHttpTarget,
  isSameMcpStdioTarget,
  mergeMcpSecretMap,
  restoreCommandSnapshots,
  snapshotCommandsForRestore,
  writeGlobalCommandsAtomic,
  type SettingsRestorePatch,
} from './config-backup-restore-helpers.js';
import {
  isPlainRecord,
  OSMAT_BACKUP_SCHEMA,
  OSMAT_BACKUP_SCHEMA_VERSION,
  REDACTED_SECRET_PLACEHOLDER,
  redactSecretValue,
  redactUrlSecrets,
  resolveRedactedCliArgs,
  resolveRedactedUrl,
  sanitizeMcpServerEntryForBackup,
  validateConfigBackupBundle,
  type ConfigBackupCommandEntry,
  type ConfigBackupMcpServerEntry,
  type ConfigBackupSettingsPayload,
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
    ...(Array.isArray(p.apiKeys) && p.apiKeys.length > 0
      ? {
          apiKeys: p.apiKeys.map((entry) => ({
            id: entry.id,
            label: entry.label,
            key: redactSecretValue(entry.key, includeSecrets),
            enabled: entry.enabled,
          })),
        }
      : {}),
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
      notifyReplies: current.notifyReplies,
      notifyErrors: current.notifyErrors,
      notifyApprovals: current.notifyApprovals,
      autoApprove: normalizeAutoApproveSettings(current.autoApprove),
      sessionGroups: normalizeSessionGroups(current.sessionGroups),
      promptSnippets: normalizePromptSnippets(current.promptSnippets),
    },
    mcpServers,
    commands,
  };
}

interface ComputedRestorePlan {
  preview: ConfigRestorePreview;
  settingsPatch: SettingsRestorePatch;
  nextMcpServers: Record<string, ConfigBackupMcpServerEntry>;
  commandsToWrite: ConfigBackupCommandEntry[];
  commandIdsToRemove: string[];
}

async function computeRestorePlan(
  ctx: ConfigBackupContext,
  bundle: OsmatConfigBackupBundle,
  providedSettingsKeys: ReadonlySet<keyof ConfigBackupSettingsPayload>,
  providedAutoApproveKeys: ReadonlySet<AutoApproveCategory>,
  mode: ConfigRestoreMode,
  dryRun: boolean,
): Promise<{ ok: true; plan: ComputedRestorePlan } | { ok: false; issues: ConfigBackupValidationIssue[] }> {
  const current = ctx.productStore.getSettings();
  const redactedFields: string[] = [];
  const warnings: ConfigRestorePreview['warnings'] = [];
  const reconfigureIssues: ConfigBackupValidationIssue[] = [];

  const settingsPlan = buildSettingsRestorePlan({
    current,
    bundle,
    providedSettingsKeys,
    providedAutoApproveKeys,
    mode,
    redactedFields,
    warnings,
    reconfigureIssues,
  });
  if (!settingsPlan.ok) return settingsPlan;
  const { settingsPatch, settingsChangedFields, modelProfilesSummary } = settingsPlan.result;

  const uiNotif = isPlainRecord(bundle.uiPreferences?.notifications) ? bundle.uiPreferences.notifications : null;
  if (uiNotif && uiNotif.ntfyToken === REDACTED_SECRET_PLACEHOLDER) {
    redactedFields.push('uiPreferences.notifications.ntfyToken');
  }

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
    let urlTargetOk = true;
    let argsTargetOk = true;
    if (typeof incomingEntry.url === 'string') {
      const resolvedUrl = resolveRedactedUrl(incomingEntry.url, prevEntry?.url, mode);
      if (resolvedUrl.hadRedacted) redactedFields.push(`mcpServers.${name}.url`);
      if (resolvedUrl.ok) {
        resolvedEntry.url = resolvedUrl.value;
      } else {
        urlTargetOk = false;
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
        argsTargetOk = false;
        reconfigureIssues.push({
          code: 'REDACTED_MCP_ARGS_REQUIRES_RECONFIGURE',
          path: `mcpServers.${name}.args`,
          message: `MCP server "${name}" args contain redacted credential(s) that cannot be safely matched to the local target; reconfigure this server or import a backup with credentials.`,
          messageZh: `MCP 服务 "${name}" 的启动参数包含已脱敏凭据且无法安全匹配本机目标，请重新配置该服务或导入含凭据的备份。`,
        });
      }
    }
    const sameHttpTarget = urlTargetOk && isSameMcpHttpTarget(resolvedEntry.url, prevEntry?.url);
    const sameStdioTarget = argsTargetOk && isSameMcpStdioTarget(resolvedEntry, prevEntry);
    if (incomingEntry.env) {
      resolvedEntry.env = mergeMcpSecretMap({
        incoming: incomingEntry.env,
        existing: prevEntry?.env,
        mode,
        serverName: name,
        kind: 'env',
        hasPrevEntry: Boolean(prevEntry),
        sameTarget: sameStdioTarget,
        redactedFields,
        warnings,
        reconfigureIssues,
      });
    }
    if (incomingEntry.headers) {
      resolvedEntry.headers = mergeMcpSecretMap({
        incoming: incomingEntry.headers,
        existing: prevEntry?.headers,
        mode,
        serverName: name,
        kind: 'headers',
        hasPrevEntry: Boolean(prevEntry),
        sameTarget: sameHttpTarget,
        redactedFields,
        warnings,
        reconfigureIssues,
      });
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
          modelProfiles: modelProfilesSummary,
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

  const planned = await computeRestorePlan(
    ctx,
    validated.bundle,
    validated.providedSettingsKeys,
    validated.providedAutoApproveKeys,
    options.mode,
    options.dryRun,
  );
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
