/**
 * Osmat Versioned Config Backup Types, Secret Redaction & Pre-Apply Schema Validation (`config-backup-validation.ts`).
 * Extracted from `config-backup.ts` so every module stays focused and well under the 800-line guardrail.
 * Author: Tanner
 */
import {
  normalizeAutoApproveSettings,
  type AutoApproveSettings,
  type ExecutionPlane,
  type HarnessMode,
} from '@osmat/protocol';
import { validateSlashCommandSlug } from '@osmat/harness';
import { validateLocalMcpJsonText } from './local-mcp-management.js';
import { isMaskedApiKeyPlaceholder } from './magpie-model-discovery.js';
import { MAX_PROFILES, type StoredModelProviderProfile } from './model-provider-profiles.js';
import { validateConfigBaseUrl, type OsmatConfigDiagnostic } from './osmat-home.js';
import {
  buildDefaultProductSettings,
  maskSecretKey,
  stripCredentialCrLf,
  VALID_MODES,
  VALID_PLANES,
} from './product-settings-helpers.js';

export const OSMAT_BACKUP_SCHEMA = 'osmat.backup.v1' as const;
export const OSMAT_BACKUP_SCHEMA_VERSION = 1 as const;
export const REDACTED_SECRET_PLACEHOLDER = '[REDACTED]' as const;

export type ConfigRestoreMode = 'merge' | 'replace';

export interface ConfigBackupCommandEntry {
  id: string;
  description: string;
  body: string;
}

export interface ConfigBackupMcpServerEntry {
  command?: string;
  args?: string[];
  cwd?: string;
  env?: Record<string, string>;
  url?: string;
  headers?: Record<string, string>;
  disabled?: boolean;
  enabled?: boolean;
  timeoutMs?: number;
}

export interface ConfigBackupSettingsPayload {
  startInstruction: string;
  defaultModelId: string;
  defaultHarnessMode: HarnessMode;
  defaultExecutionPlane: ExecutionPlane;
  upstreamBaseUrl: string;
  upstreamApiKey: string;
  modelProfiles: StoredModelProviderProfile[];
  activeModelProfileId: string;
  agentHubBaseUrl: string;
  agentHubToken: string;
  agentHubCookie: string;
  agentHubCfClientId: string;
  agentHubCfClientSecret: string;
  sidebarPages: string[];
  smartPcActiveMute: boolean;
  fcmEnabled: boolean;
  notificationsEnabled: boolean;
  autoApprove: AutoApproveSettings;
}

export interface OsmatConfigBackupBundle {
  $schema: typeof OSMAT_BACKUP_SCHEMA;
  schemaVersion: typeof OSMAT_BACKUP_SCHEMA_VERSION;
  exportedAt: string;
  serverVersion: string;
  secretsIncluded: boolean;
  settings: ConfigBackupSettingsPayload;
  mcpServers: Record<string, ConfigBackupMcpServerEntry>;
  commands: ConfigBackupCommandEntry[];
  uiPreferences?: Record<string, unknown>;
}

export interface ConfigBackupValidationIssue {
  code: string;
  path: string;
  message: string;
  messageZh: string;
}

export interface DomainDiffSummary {
  added: number;
  updated: number;
  unchanged: number;
  removed: number;
}

export interface ConfigRestorePreview {
  schemaVersion: number;
  exportedAt: string;
  serverVersion: string;
  secretsIncluded: boolean;
  mode: ConfigRestoreMode;
  dryRun: boolean;
  summary: {
    settingsChangedFields: string[];
    modelProfiles: DomainDiffSummary;
    mcpServers: DomainDiffSummary;
    commands: DomainDiffSummary;
    uiPreferencesIncluded: boolean;
  };
  redactedFields: string[];
  warnings: Array<{ code: string; path?: string; message: string; messageZh: string }>;
}

const ASCII_CONTROL_CHAR_RE = /[\u0000-\u001F\u007F]/;
export const SENSITIVE_KEY_RE = /(?:key|token|secret|pass|pwd|auth|cookie|cred|bearer|private|signature|cert|dsn|connection_string)/i;
const SENSITIVE_VALUE_RE = /^(?:bearer\s+\S+|basic\s+\S+|sk-[a-z0-9_-]{8,}|gh[pousr]_[a-z0-9_-]{8,}|xox[baprs]-[a-z0-9_-]{8,}|AIza[0-9A-Za-z_-]{16,})/i;

export function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value));
}

export function isRedactedOrEmpty(value: string | undefined, existingSecret?: string): boolean {
  const trimmed = (value ?? '').trim();
  if (!trimmed || trimmed === REDACTED_SECRET_PLACEHOLDER) return true;
  return isMaskedApiKeyPlaceholder(trimmed, existingSecret ? maskSecretKey(existingSecret) : undefined);
}

export function redactSecretValue(value: string, includeSecrets: boolean): string {
  const clean = stripCredentialCrLf(value);
  if (!clean) return '';
  return includeSecrets ? clean : REDACTED_SECRET_PLACEHOLDER;
}

export function redactStringMap(
  record: Record<string, string> | undefined,
  includeSecrets: boolean,
): Record<string, string> | undefined {
  if (!record) return undefined;
  const out: Record<string, string> = {};
  for (const [key, val] of Object.entries(record)) {
    const sensitive = Boolean(val.trim()) && (SENSITIVE_KEY_RE.test(key) || SENSITIVE_VALUE_RE.test(val.trim()));
    out[key] = !includeSecrets && sensitive ? REDACTED_SECRET_PLACEHOLDER : val;
  }
  return out;
}

function pushUrlDiagnostics(path: string, value: unknown, issues: ConfigBackupValidationIssue[]): void {
  const diags: OsmatConfigDiagnostic[] = [];
  validateConfigBaseUrl(path, value, diags);
  for (const d of diags) {
    issues.push({
      code: d.code,
      path,
      message: `${path}: ${d.message}`,
      messageZh:
        d.code === 'FORBIDDEN_CONTROL_PLANE_PORT'
          ? `${path}：端口 3430 为 Magpie 控制面保留端口，禁止配置`
          : `${path}：URL 校验失败（${d.message}）`,
    });
  }
}

export function validateConfigBackupBundle(
  raw: unknown,
): { ok: true; bundle: OsmatConfigBackupBundle } | { ok: false; issues: ConfigBackupValidationIssue[] } {
  const issues: ConfigBackupValidationIssue[] = [];
  if (!isPlainRecord(raw)) {
    return {
      ok: false,
      issues: [{
        code: 'INVALID_BUNDLE_ROOT',
        path: '$',
        message: 'Backup bundle must be a JSON object.',
        messageZh: '备份文件根节点必须是 JSON 对象。',
      }],
    };
  }

  if (raw.$schema !== OSMAT_BACKUP_SCHEMA) {
    issues.push({
      code: 'UNSUPPORTED_SCHEMA',
      path: '$schema',
      message: `Unsupported "$schema"; expected "${OSMAT_BACKUP_SCHEMA}".`,
      messageZh: `不支持的 "$schema"，期望为 "${OSMAT_BACKUP_SCHEMA}"。`,
    });
  }
  if (raw.schemaVersion !== OSMAT_BACKUP_SCHEMA_VERSION) {
    issues.push({
      code: 'UNSUPPORTED_SCHEMA_VERSION',
      path: 'schemaVersion',
      message: `Unsupported "schemaVersion"; expected ${OSMAT_BACKUP_SCHEMA_VERSION}.`,
      messageZh: `不支持的 "schemaVersion"，当前仅支持版本 ${OSMAT_BACKUP_SCHEMA_VERSION}。`,
    });
  }
  if (issues.length > 0) return { ok: false, issues };

  const rawSettings = raw.settings;
  if (!isPlainRecord(rawSettings)) {
    issues.push({
      code: 'INVALID_SETTINGS',
      path: 'settings',
      message: '"settings" must be a JSON object.',
      messageZh: '"settings" 必须是 JSON 对象。',
    });
  } else {
    if (
      rawSettings.defaultHarnessMode !== undefined &&
      (typeof rawSettings.defaultHarnessMode !== 'string' || !VALID_MODES.has(rawSettings.defaultHarnessMode as HarnessMode))
    ) {
      issues.push({
        code: 'INVALID_HARNESS_MODE',
        path: 'settings.defaultHarnessMode',
        message: `settings.defaultHarnessMode must be one of ${Array.from(VALID_MODES).join(', ')}.`,
        messageZh: 'settings.defaultHarnessMode 不是有效的执行模式。',
      });
    }
    if (
      rawSettings.defaultExecutionPlane !== undefined &&
      (typeof rawSettings.defaultExecutionPlane !== 'string' || !VALID_PLANES.has(rawSettings.defaultExecutionPlane as ExecutionPlane))
    ) {
      issues.push({
        code: 'INVALID_EXECUTION_PLANE',
        path: 'settings.defaultExecutionPlane',
        message: `settings.defaultExecutionPlane must be one of ${Array.from(VALID_PLANES).join(', ')}.`,
        messageZh: 'settings.defaultExecutionPlane 不是有效的执行平面。',
      });
    }
    if (rawSettings.defaultModelId !== undefined && (typeof rawSettings.defaultModelId !== 'string' || ASCII_CONTROL_CHAR_RE.test(rawSettings.defaultModelId))) {
      issues.push({
        code: 'INVALID_MODEL_ID',
        path: 'settings.defaultModelId',
        message: 'settings.defaultModelId must be a string without control characters.',
        messageZh: 'settings.defaultModelId 不能包含控制字符。',
      });
    }
    if (rawSettings.upstreamBaseUrl !== undefined) pushUrlDiagnostics('settings.upstreamBaseUrl', rawSettings.upstreamBaseUrl, issues);
    if (rawSettings.agentHubBaseUrl !== undefined) pushUrlDiagnostics('settings.agentHubBaseUrl', rawSettings.agentHubBaseUrl, issues);
    if (rawSettings.sidebarPages !== undefined && (!Array.isArray(rawSettings.sidebarPages) || !rawSettings.sidebarPages.every((p) => typeof p === 'string'))) {
      issues.push({
        code: 'INVALID_SIDEBAR_PAGES',
        path: 'settings.sidebarPages',
        message: 'settings.sidebarPages must be an array of strings.',
        messageZh: 'settings.sidebarPages 必须是字符串数组。',
      });
    }
    for (const boolField of ['smartPcActiveMute', 'fcmEnabled', 'notificationsEnabled'] as const) {
      if (rawSettings[boolField] !== undefined && typeof rawSettings[boolField] !== 'boolean') {
        issues.push({
          code: 'INVALID_BOOLEAN',
          path: `settings.${boolField}`,
          message: `settings.${boolField} must be a boolean.`,
          messageZh: `settings.${boolField} 必须是布尔值。`,
        });
      }
    }
    if (rawSettings.autoApprove !== undefined && !isPlainRecord(rawSettings.autoApprove)) {
      issues.push({
        code: 'INVALID_AUTO_APPROVE',
        path: 'settings.autoApprove',
        message: 'settings.autoApprove must be an object.',
        messageZh: 'settings.autoApprove 必须是对象。',
      });
    }
    if (rawSettings.modelProfiles !== undefined) {
      if (!Array.isArray(rawSettings.modelProfiles)) {
        issues.push({
          code: 'INVALID_MODEL_PROFILES',
          path: 'settings.modelProfiles',
          message: 'settings.modelProfiles must be an array.',
          messageZh: 'settings.modelProfiles 必须是数组。',
        });
      } else {
        if (rawSettings.modelProfiles.length > MAX_PROFILES) {
          issues.push({
            code: 'TOO_MANY_MODEL_PROFILES',
            path: 'settings.modelProfiles',
            message: `At most ${MAX_PROFILES} model provider profiles are allowed.`,
            messageZh: `最多允许 ${MAX_PROFILES} 个模型服务商配置。`,
          });
        }
        const seenIds = new Set<string>();
        rawSettings.modelProfiles.forEach((item, idx) => {
          const basePath = `settings.modelProfiles[${idx}]`;
          if (!isPlainRecord(item)) {
            issues.push({ code: 'INVALID_PROFILE_ENTRY', path: basePath, message: `${basePath} must be an object.`, messageZh: `${basePath} 必须是对象。` });
            return;
          }
          const id = typeof item.id === 'string' ? stripCredentialCrLf(item.id) : '';
          if (!id) {
            issues.push({ code: 'INVALID_PROFILE_ID', path: `${basePath}.id`, message: `${basePath}.id must be a non-empty string.`, messageZh: `${basePath}.id 必须是非空字符串。` });
          } else if (seenIds.has(id)) {
            issues.push({ code: 'DUPLICATE_PROFILE_ID', path: `${basePath}.id`, message: `Duplicate model profile id "${id}".`, messageZh: `存在重复的模型服务商配置 ID "${id}"。` });
          } else {
            seenIds.add(id);
          }
          if (item.baseUrl !== undefined) pushUrlDiagnostics(`${basePath}.baseUrl`, item.baseUrl, issues);
        });
      }
    }
  }

  if (raw.mcpServers !== undefined) {
    if (!isPlainRecord(raw.mcpServers)) {
      issues.push({ code: 'INVALID_MCP_SERVERS', path: 'mcpServers', message: '"mcpServers" must be a JSON object.', messageZh: '"mcpServers" 必须是 JSON 对象。' });
    } else {
      const mcpCheck = validateLocalMcpJsonText(JSON.stringify({ mcpServers: raw.mcpServers }));
      if (!mcpCheck.ok) {
        issues.push({ code: mcpCheck.code.toUpperCase(), path: mcpCheck.path ?? 'mcpServers', message: mcpCheck.message, messageZh: mcpCheck.messageZh });
      } else {
        for (const [name, entry] of Object.entries(raw.mcpServers)) {
          if (isPlainRecord(entry) && typeof entry.url === 'string') {
            pushUrlDiagnostics(`mcpServers.${name}.url`, entry.url, issues);
          }
        }
      }
    }
  }

  const validatedCommands: ConfigBackupCommandEntry[] = [];
  if (raw.commands !== undefined) {
    if (!Array.isArray(raw.commands)) {
      issues.push({ code: 'INVALID_COMMANDS', path: 'commands', message: '"commands" must be an array.', messageZh: '"commands" 必须是数组。' });
    } else {
      const seenSlugs = new Set<string>();
      raw.commands.forEach((item, idx) => {
        const basePath = `commands[${idx}]`;
        if (!isPlainRecord(item)) {
          issues.push({ code: 'INVALID_COMMAND_ENTRY', path: basePath, message: `${basePath} must be an object.`, messageZh: `${basePath} 必须是对象。` });
          return;
        }
        const slugCheck = validateSlashCommandSlug(typeof item.id === 'string' ? item.id : '');
        if (!slugCheck.ok) {
          issues.push({ code: slugCheck.code.toUpperCase(), path: `${basePath}.id`, message: `${basePath}.id: ${slugCheck.error}`, messageZh: `${basePath}.id 不是合法的斜杠命令标识：${slugCheck.error}` });
          return;
        }
        if (seenSlugs.has(slugCheck.id)) {
          issues.push({ code: 'DUPLICATE_COMMAND_ID', path: `${basePath}.id`, message: `Duplicate command id "${slugCheck.id}".`, messageZh: `存在重复的自定义命令 "${slugCheck.id}"。` });
          return;
        }
        seenSlugs.add(slugCheck.id);
        const body = typeof item.body === 'string' ? item.body.trim() : '';
        if (!body) {
          issues.push({ code: 'EMPTY_COMMAND_BODY', path: `${basePath}.body`, message: `${basePath}.body must be a non-empty string.`, messageZh: `${basePath}.body 不能为空。` });
          return;
        }
        validatedCommands.push({
          id: slugCheck.id,
          description: typeof item.description === 'string' ? item.description.trim() : '',
          body,
        });
      });
    }
  }

  let uiPreferences: Record<string, unknown> | undefined;
  if (raw.uiPreferences !== undefined) {
    if (!isPlainRecord(raw.uiPreferences)) {
      issues.push({ code: 'INVALID_UI_PREFERENCES', path: 'uiPreferences', message: '"uiPreferences" must be a JSON object when provided.', messageZh: '"uiPreferences" 必须是 JSON 对象。' });
    } else {
      const notif = raw.uiPreferences.notifications;
      if (isPlainRecord(notif) && typeof notif.ntfyServer === 'string' && notif.ntfyServer.trim()) {
        pushUrlDiagnostics('uiPreferences.notifications.ntfyServer', notif.ntfyServer, issues);
      }
      uiPreferences = raw.uiPreferences;
    }
  }

  if (issues.length > 0) return { ok: false, issues };

  const defaults = buildDefaultProductSettings().defaultSettings;
  const s = rawSettings as Record<string, unknown>;
  const normalizedProfiles: StoredModelProviderProfile[] = Array.isArray(s.modelProfiles)
    ? (s.modelProfiles as Array<Record<string, unknown>>).map((p) => ({
        id: stripCredentialCrLf(String(p.id ?? '')),
        name: typeof p.name === 'string' ? stripCredentialCrLf(p.name) : '',
        presetId: typeof p.presetId === 'string' ? stripCredentialCrLf(p.presetId) : 'custom',
        baseUrl: typeof p.baseUrl === 'string' ? stripCredentialCrLf(p.baseUrl) : '',
        apiKey: typeof p.apiKey === 'string' ? stripCredentialCrLf(p.apiKey) : '',
        defaultModelId: typeof p.defaultModelId === 'string' ? stripCredentialCrLf(p.defaultModelId) : '',
        ...(typeof p.updatedAt === 'string' && p.updatedAt.trim() ? { updatedAt: p.updatedAt.trim() } : {}),
      }))
    : [];

  return {
    ok: true,
    bundle: {
      $schema: OSMAT_BACKUP_SCHEMA,
      schemaVersion: OSMAT_BACKUP_SCHEMA_VERSION,
      exportedAt: typeof raw.exportedAt === 'string' ? raw.exportedAt : '',
      serverVersion: typeof raw.serverVersion === 'string' ? raw.serverVersion : '',
      secretsIncluded: raw.secretsIncluded === true,
      settings: {
        startInstruction: typeof s.startInstruction === 'string' ? s.startInstruction : defaults.startInstruction,
        defaultModelId: typeof s.defaultModelId === 'string' ? stripCredentialCrLf(s.defaultModelId) : defaults.defaultModelId,
        defaultHarnessMode: (s.defaultHarnessMode as HarnessMode | undefined) ?? defaults.defaultHarnessMode,
        defaultExecutionPlane: (s.defaultExecutionPlane as ExecutionPlane | undefined) ?? defaults.defaultExecutionPlane,
        upstreamBaseUrl: typeof s.upstreamBaseUrl === 'string' ? stripCredentialCrLf(s.upstreamBaseUrl) : defaults.upstreamBaseUrl,
        upstreamApiKey: typeof s.upstreamApiKey === 'string' ? stripCredentialCrLf(s.upstreamApiKey) : '',
        modelProfiles: normalizedProfiles,
        activeModelProfileId: typeof s.activeModelProfileId === 'string' ? stripCredentialCrLf(s.activeModelProfileId) : '',
        agentHubBaseUrl: typeof s.agentHubBaseUrl === 'string' ? stripCredentialCrLf(s.agentHubBaseUrl) : defaults.agentHubBaseUrl,
        agentHubToken: typeof s.agentHubToken === 'string' ? stripCredentialCrLf(s.agentHubToken) : '',
        agentHubCookie: typeof s.agentHubCookie === 'string' ? stripCredentialCrLf(s.agentHubCookie) : '',
        agentHubCfClientId: typeof s.agentHubCfClientId === 'string' ? stripCredentialCrLf(s.agentHubCfClientId) : '',
        agentHubCfClientSecret: typeof s.agentHubCfClientSecret === 'string' ? stripCredentialCrLf(s.agentHubCfClientSecret) : '',
        sidebarPages: Array.isArray(s.sidebarPages) && s.sidebarPages.length > 0
          ? (s.sidebarPages as string[]).map((p) => p.trim()).filter(Boolean)
          : [...defaults.sidebarPages],
        smartPcActiveMute: typeof s.smartPcActiveMute === 'boolean' ? s.smartPcActiveMute : defaults.smartPcActiveMute,
        fcmEnabled: typeof s.fcmEnabled === 'boolean' ? s.fcmEnabled : defaults.fcmEnabled,
        notificationsEnabled: typeof s.notificationsEnabled === 'boolean' ? s.notificationsEnabled : defaults.notificationsEnabled,
        autoApprove: normalizeAutoApproveSettings(s.autoApprove as Partial<AutoApproveSettings> | undefined),
      },
      mcpServers: isPlainRecord(raw.mcpServers) ? (raw.mcpServers as Record<string, ConfigBackupMcpServerEntry>) : {},
      commands: validatedCommands,
      ...(uiPreferences ? { uiPreferences } : {}),
    },
  };
}
