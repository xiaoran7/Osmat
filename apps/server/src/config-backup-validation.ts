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
export const SENSITIVE_KEY_RE = /(?:key|token|secret|pass|pwd|auth|cookie|cred|bearer|private|signature|cert|dsn|connection_string|(?:^|[-_])sig(?:$|[-_]))/i;
const SENSITIVE_VALUE_RE = /^(?:bearer\s+\S+|basic\s+\S+|sk-[a-z0-9_-]{8,}|gh[pousr]_[a-z0-9_-]{8,}|xox[baprs]-[a-z0-9_-]{8,}|AIza[0-9A-Za-z_-]{16,})/i;
const HEADER_FLAG_RE = /^(?:-H|--headers?)$/i;
const URL_SCHEME_RE = /^[a-z][a-z0-9+.-]*:\/\//i;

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

function unencodeRedactedPlaceholder(text: string): string {
  return text.replace(/%5BREDACTED%5D/gi, REDACTED_SECRET_PLACEHOLDER);
}

function redactKeyValueSegment(segment: string): { value: string; changed: boolean } {
  const params = new URLSearchParams(segment);
  const next = new URLSearchParams();
  let changed = false;
  for (const [k, v] of params.entries()) {
    const sensitive = Boolean(v.trim()) && (SENSITIVE_KEY_RE.test(k) || SENSITIVE_VALUE_RE.test(v.trim()));
    if (sensitive) {
      next.append(k, REDACTED_SECRET_PLACEHOLDER);
      changed = true;
    } else {
      next.append(k, v);
    }
  }
  return { value: unencodeRedactedPlaceholder(next.toString()), changed };
}

export function redactUrlSecrets(rawUrl: string, includeSecrets: boolean): string {
  if (includeSecrets) return rawUrl;
  const trimmed = rawUrl.trim();
  if (!trimmed) return rawUrl;
  try {
    const parsed = new URL(trimmed);
    let changed = false;
    if (parsed.username !== '') {
      parsed.username = REDACTED_SECRET_PLACEHOLDER;
      changed = true;
    }
    if (parsed.password !== '') {
      parsed.password = REDACTED_SECRET_PLACEHOLDER;
      changed = true;
    }
    if (parsed.search) {
      const redactedQuery = redactKeyValueSegment(parsed.search.slice(1));
      if (redactedQuery.changed) {
        parsed.search = `?${redactedQuery.value}`;
        changed = true;
      }
    }
    if (parsed.hash.length > 1 && parsed.hash.includes('=')) {
      const redactedHash = redactKeyValueSegment(parsed.hash.slice(1));
      if (redactedHash.changed) {
        parsed.hash = `#${redactedHash.value}`;
        changed = true;
      }
    }
    return changed ? unencodeRedactedPlaceholder(parsed.toString()) : rawUrl;
  } catch {
    if (SENSITIVE_VALUE_RE.test(trimmed)) return REDACTED_SECRET_PLACEHOLDER;
    return rawUrl.replace(/([?&][^=&#]+=)([^&#]+)/g, (full, prefix: string, val: string) => {
      const key = prefix.slice(1, -1);
      if (val.trim() && (SENSITIVE_KEY_RE.test(key) || SENSITIVE_VALUE_RE.test(val.trim()))) {
        return `${prefix}${REDACTED_SECRET_PLACEHOLDER}`;
      }
      return full;
    });
  }
}

function redactHeaderArgValue(rawHeader: string): string {
  const colonIdx = rawHeader.indexOf(':');
  if (colonIdx > 0) {
    const headerName = rawHeader.slice(0, colonIdx).trim();
    const headerVal = rawHeader.slice(colonIdx + 1).trim();
    if (headerVal && (SENSITIVE_KEY_RE.test(headerName) || SENSITIVE_VALUE_RE.test(headerVal))) {
      return `${rawHeader.slice(0, colonIdx)}: ${REDACTED_SECRET_PLACEHOLDER}`;
    }
    return rawHeader;
  }
  return SENSITIVE_VALUE_RE.test(rawHeader.trim()) ? REDACTED_SECRET_PLACEHOLDER : rawHeader;
}

export function redactCliArgs(
  args: readonly string[] | undefined,
  includeSecrets: boolean,
): string[] | undefined {
  if (!args) return undefined;
  if (includeSecrets) return [...args];
  const out: string[] = [];
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]!;
    if (HEADER_FLAG_RE.test(arg) && i + 1 < args.length) {
      out.push(arg, redactHeaderArgValue(args[i + 1]!));
      i += 1;
      continue;
    }
    const eqMatch = /^(--?[a-zA-Z0-9_.-]+|[A-Za-z_][A-Za-z0-9_.-]*)=(.+)$/.exec(arg);
    if (eqMatch) {
      const keyPart = eqMatch[1]!;
      const valPart = eqMatch[2]!;
      if (HEADER_FLAG_RE.test(keyPart)) {
        out.push(`${keyPart}=${redactHeaderArgValue(valPart)}`);
      } else if (valPart.trim() && (SENSITIVE_KEY_RE.test(keyPart) || SENSITIVE_VALUE_RE.test(valPart.trim()))) {
        out.push(`${keyPart}=${REDACTED_SECRET_PLACEHOLDER}`);
      } else if (URL_SCHEME_RE.test(valPart.trim())) {
        out.push(`${keyPart}=${redactUrlSecrets(valPart, false)}`);
      } else {
        out.push(arg);
      }
      continue;
    }
    if (/^--?[a-zA-Z0-9_.-]+$/.test(arg) && SENSITIVE_KEY_RE.test(arg) && i + 1 < args.length) {
      const nextVal = args[i + 1]!;
      if (nextVal.trim() && (!nextVal.startsWith('--') || SENSITIVE_VALUE_RE.test(nextVal.trim()))) {
        out.push(arg, REDACTED_SECRET_PLACEHOLDER);
        i += 1;
        continue;
      }
    }
    if (URL_SCHEME_RE.test(arg.trim())) {
      out.push(redactUrlSecrets(arg, false));
      continue;
    }
    if (SENSITIVE_VALUE_RE.test(arg.trim())) {
      out.push(REDACTED_SECRET_PLACEHOLDER);
      continue;
    }
    out.push(arg);
  }
  return out;
}

export function sanitizeMcpServerEntryForBackup(
  entry: ConfigBackupMcpServerEntry,
  includeSecrets: boolean,
): ConfigBackupMcpServerEntry {
  const out: ConfigBackupMcpServerEntry = {};
  if (typeof entry.command === 'string') out.command = entry.command;
  if (Array.isArray(entry.args)) out.args = redactCliArgs(entry.args, includeSecrets);
  if (typeof entry.cwd === 'string') out.cwd = entry.cwd;
  if (entry.env) out.env = redactStringMap(entry.env, includeSecrets);
  if (typeof entry.url === 'string') out.url = redactUrlSecrets(entry.url, includeSecrets);
  if (entry.headers) out.headers = redactStringMap(entry.headers, includeSecrets);
  if (typeof entry.disabled === 'boolean') out.disabled = entry.disabled;
  if (typeof entry.enabled === 'boolean') out.enabled = entry.enabled;
  if (typeof entry.timeoutMs === 'number') out.timeoutMs = entry.timeoutMs;
  return out;
}

const ENCODED_REDACTED_RE = /%5BREDACTED%5D/i;

export function hasRedactedPlaceholder(value: string): boolean {
  return value.includes(REDACTED_SECRET_PLACEHOLDER) || ENCODED_REDACTED_RE.test(value);
}

function resolveRedactedKeyValueSegment(
  incomingSegment: string,
  existingSegment: string,
): { ok: true; value: string } | { ok: false } {
  const incParams = new URLSearchParams(incomingSegment);
  const prevParams = new URLSearchParams(existingSegment);
  const prevByKey = new Map<string, string[]>();
  for (const [k, v] of prevParams.entries()) {
    const list = prevByKey.get(k);
    if (list) list.push(v);
    else prevByKey.set(k, [v]);
  }
  const seen = new Map<string, number>();
  const next = new URLSearchParams();
  for (const [k, v] of incParams.entries()) {
    const idx = seen.get(k) ?? 0;
    seen.set(k, idx + 1);
    if (v === REDACTED_SECRET_PLACEHOLDER) {
      const prevVal = prevByKey.get(k)?.[idx];
      if (!prevVal || !prevVal.trim() || hasRedactedPlaceholder(prevVal)) return { ok: false };
      next.append(k, prevVal);
    } else if (hasRedactedPlaceholder(v)) {
      return { ok: false };
    } else {
      next.append(k, v);
    }
  }
  return { ok: true, value: next.toString() };
}

export function resolveRedactedUrl(
  incomingUrl: string,
  existingUrl: string | undefined,
  mode: ConfigRestoreMode,
): { ok: true; value: string; hadRedacted: boolean } | { ok: false; hadRedacted: true } {
  if (!hasRedactedPlaceholder(incomingUrl)) return { ok: true, value: incomingUrl, hadRedacted: false };
  if (mode !== 'merge' || !existingUrl?.trim()) return { ok: false, hadRedacted: true };
  let incParsed: URL;
  let prevParsed: URL;
  try {
    incParsed = new URL(incomingUrl.trim());
    prevParsed = new URL(existingUrl.trim());
  } catch {
    return { ok: false, hadRedacted: true };
  }
  if (incParsed.origin !== prevParsed.origin || incParsed.pathname !== prevParsed.pathname) {
    return { ok: false, hadRedacted: true };
  }
  if (hasRedactedPlaceholder(incParsed.username)) {
    const prevUser = prevParsed.username;
    if (decodeURIComponent(incParsed.username) !== REDACTED_SECRET_PLACEHOLDER || !prevUser || hasRedactedPlaceholder(prevUser)) {
      return { ok: false, hadRedacted: true };
    }
    incParsed.username = prevUser;
  }
  if (hasRedactedPlaceholder(incParsed.password)) {
    const prevPass = prevParsed.password;
    if (decodeURIComponent(incParsed.password) !== REDACTED_SECRET_PLACEHOLDER || !prevPass || hasRedactedPlaceholder(prevPass)) {
      return { ok: false, hadRedacted: true };
    }
    incParsed.password = prevPass;
  }
  if (incParsed.search && hasRedactedPlaceholder(incParsed.search)) {
    const resolvedSearch = resolveRedactedKeyValueSegment(incParsed.search.slice(1), prevParsed.search.slice(1));
    if (!resolvedSearch.ok) return { ok: false, hadRedacted: true };
    incParsed.search = resolvedSearch.value ? `?${resolvedSearch.value}` : '';
  }
  if (incParsed.hash.length > 1 && hasRedactedPlaceholder(incParsed.hash)) {
    if (!incParsed.hash.includes('=') || !prevParsed.hash.includes('=')) return { ok: false, hadRedacted: true };
    const resolvedHash = resolveRedactedKeyValueSegment(incParsed.hash.slice(1), prevParsed.hash.slice(1));
    if (!resolvedHash.ok) return { ok: false, hadRedacted: true };
    incParsed.hash = resolvedHash.value ? `#${resolvedHash.value}` : '';
  }
  const resolved = incParsed.toString();
  if (hasRedactedPlaceholder(resolved)) return { ok: false, hadRedacted: true };
  return { ok: true, value: resolved, hadRedacted: true };
}

export function resolveRedactedCliArgs(
  incomingEntry: ConfigBackupMcpServerEntry,
  prevEntry: ConfigBackupMcpServerEntry | undefined,
  mode: ConfigRestoreMode,
): { ok: true; value: string[] | undefined; hadRedacted: boolean } | { ok: false; hadRedacted: true } {
  if (!Array.isArray(incomingEntry.args)) return { ok: true, value: undefined, hadRedacted: false };
  const hadRedacted = incomingEntry.args.some((a) => hasRedactedPlaceholder(a));
  if (!hadRedacted) return { ok: true, value: [...incomingEntry.args], hadRedacted: false };
  if (mode !== 'merge' || !prevEntry || !Array.isArray(prevEntry.args)) return { ok: false, hadRedacted: true };
  const sameCommand =
    typeof incomingEntry.command === 'string' &&
    incomingEntry.command.trim() !== '' &&
    prevEntry.command === incomingEntry.command;
  const sameCwd = (prevEntry.cwd ?? '') === (incomingEntry.cwd ?? '');
  if (!sameCommand || !sameCwd) return { ok: false, hadRedacted: true };

  const prevRedacted = redactCliArgs(prevEntry.args, false) ?? [];
  const incRedacted = redactCliArgs(incomingEntry.args, false) ?? [];
  if (prevRedacted.length !== incRedacted.length || !prevRedacted.every((v, i) => v === incRedacted[i])) {
    return { ok: false, hadRedacted: true };
  }
  const resolved: string[] = [];
  for (let i = 0; i < incomingEntry.args.length; i += 1) {
    const incArg = incomingEntry.args[i]!;
    if (hasRedactedPlaceholder(incArg)) {
      const prevArg = prevEntry.args[i]!;
      if (!prevArg || hasRedactedPlaceholder(prevArg)) return { ok: false, hadRedacted: true };
      resolved.push(prevArg);
    } else {
      resolved.push(incArg);
    }
  }
  return { ok: true, value: resolved, hadRedacted: true };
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
