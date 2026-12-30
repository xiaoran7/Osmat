/**
 * Osmat Redacted JSON Diagnostics Bundle (`diagnostics-bundle.ts`).
 * - Produces `osmat.diagnostics.v1` snapshots for local troubleshooting and public bug reports.
 * - Enforces mandatory redaction on every string field (secrets, tokens, cookies, PEM keys,
 *   basic auth URLs, private LAN IPv4 ranges, Tailscale CGNAT `100.64.0.0/10`, and user home paths).
 * - Maintains a bounded in-memory error ring buffer (max 200 entries, 512 chars/message)
 *   without storing chat prompts, message bodies, or raw HTTP payloads.
 * - Reports offline/missing subsystems honestly as `null` or `'unavailable'`.
 * Author: Tanner
 */
import { readFileSync } from 'node:fs';
import { arch, homedir, platform, release } from 'node:os';
import { fileURLToPath } from 'node:url';
import type { DesktopHostDoctorReport, LocalMcpServerStatus } from '@osmat/protocol';
import type { AgentHubRunnerSidecarManager, DesktopRunnerStatus } from './agenthub-runner-sidecar.js';
import {
  REDACTED_SECRET_PLACEHOLDER,
  SENSITIVE_KEY_RE,
  isPlainRecord,
} from './config-backup-validation.js';
import type { DesktopNativeBridge } from './desktop-bridge.js';
import { probeLocalMcpServersStatus } from './local-mcp-management.js';
import { serializeOsmatHomeMetadata } from './osmat-home.js';
import type { ProductStore } from './product-store.js';
import { SERVER_VERSION } from './server-version.js';
import type { OsmatHubStore } from './store.js';

export const OSMAT_DIAGNOSTICS_SCHEMA = 'osmat.diagnostics.v1' as const;
export const OSMAT_DIAGNOSTICS_SCHEMA_VERSION = 1 as const;
export const MAX_DIAGNOSTICS_ERRORS = 200;
export const MAX_DIAGNOSTICS_ERROR_MESSAGE_CHARS = 512;
export const REDACTED_IP_PLACEHOLDER = '[REDACTED_IP]' as const;
export const REDACTED_HOST_PLACEHOLDER = '[REDACTED_HOST]' as const;

export type DiagnosticErrorLevel = 'warn' | 'error';
export type DiagnosticErrorSource = 'hub' | 'runner' | 'mcp' | 'host' | 'system';

export interface DiagnosticErrorEntry {
  timestamp: string;
  level: DiagnosticErrorLevel;
  source: DiagnosticErrorSource;
  code: string | null;
  message: string;
}

export interface DiagnosticsProviderSummary {
  defaultModelId: string;
  defaultHarnessMode: string;
  defaultExecutionPlane: string;
  activeModelProfileId: string;
  profileCount: number;
  upstreamConfigured: boolean;
  upstreamHost: string | null;
  agentHubConfigured: boolean;
  agentHubHost: string | null;
  profiles: Array<{
    id: string;
    name: string;
    presetId: string;
    host: string | null;
    hasApiKey: boolean;
    defaultModelId: string;
  }>;
}

export interface DiagnosticsMcpServerSummary {
  name: string;
  scope: string;
  transport: string;
  status: string;
  toolCount: number | null;
  errorCode: string | null;
  error: string | null;
}

export interface DiagnosticsMcpSummary {
  status: 'ok' | 'unavailable';
  serverCount: number | null;
  connectedCount: number | null;
  errorCount: number | null;
  servers: DiagnosticsMcpServerSummary[] | null;
  configErrorCount: number | null;
  configErrors: Array<{ scope: string; path: string; message: string }> | null;
  error: string | null;
}

export interface DiagnosticsRunnerSummary {
  status: 'running' | 'unavailable';
  state: DesktopRunnerStatus['state'] | null;
  running: boolean;
  managedByOsmat: boolean | null;
  supervisedBy: DesktopRunnerStatus['supervisedBy'] | null;
  binaryFound: boolean | null;
  binaryName: string | null;
  port: number | null;
  portOccupiedByOther: boolean | null;
  hostNotRunning: boolean | null;
  configDir: string | null;
  configSource: DesktopRunnerStatus['configSource'] | null;
  unifiedHomeActive: boolean | null;
  boundGatewayHost: string | null;
  remoteConnected: boolean | null;
  remoteTransport: string | null;
  lastError: string | null;
}

export interface DiagnosticsHostDriverSummary {
  status: 'available' | 'unavailable';
  driverAvailable: boolean;
  platform: string;
  dpiAwareness: string | null;
  integrityLevel: string | null;
  floorJobKernelVerified: boolean | null;
  antiFlashCloakSupported: boolean | null;
  snapLayoutsSupported: boolean | null;
  webviewLoaded: boolean | null;
  error: string | null;
}

export interface OsmatDiagnosticsBundle {
  $schema: typeof OSMAT_DIAGNOSTICS_SCHEMA;
  schemaVersion: typeof OSMAT_DIAGNOSTICS_SCHEMA_VERSION;
  generatedAt: string;
  redacted: true;
  runtime: {
    serverVersion: string;
    protocolVersion: string;
    nodeVersion: string;
    uptimeSec: number;
    os: {
      platform: string;
      arch: string;
      release: string;
    };
    osmatHome: {
      rootDir: string;
      initialized: boolean;
      memoryPrivacy: 'file-only';
      configDiagnosticCount: number;
      configDiagnostics: Array<{ code: string; field: string | null; message: string }>;
    };
  };
  providers: DiagnosticsProviderSummary;
  mcp: DiagnosticsMcpSummary;
  runner: DiagnosticsRunnerSummary;
  hostDriver: DiagnosticsHostDriverSummary;
  recentErrors: {
    maxEntries: number;
    count: number;
    entries: DiagnosticErrorEntry[];
  };
}

export interface DiagnosticsBundleContext {
  store: OsmatHubStore;
  productStore: ProductStore;
  desktopBridge: DesktopNativeBridge;
  runnerSidecar?: AgentHubRunnerSidecarManager;
  workspaceRoot?: string;
  serverVersion?: string;
  protocolVersion?: string;
  fetchImpl?: typeof fetch;
  errorBuffer?: DiagnosticsErrorRingBuffer;
  signal?: AbortSignal;
}

const PEM_PRIVATE_KEY_RE =
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----|$)/g;
const BASIC_AUTH_URL_RE = /((?:https?|wss?):\/\/)(?!\[REDACTED\]@)([^\s/:@]+:[^@\s/]+)@/gi;
const QUERY_SECRET_RE =
  /([?&#](?:osmat_token|loopback_token|access_token|refresh_token|id_token|client_secret|api_key|apikey|token|key|secret|password|passwd|auth|authorization|session|code|sig|signature)=)(?!\[REDACTED\])([^&#\s"'<>]+)/gi;
const AUTH_SCHEME_RE = /\b((?:Bearer|Basic)\s+)(?!\[REDACTED\])[A-Za-z0-9._~+/=-]{6,}/gi;
const COOKIE_HEADER_RE =
  /(\b(?:set[-_])?cookie[ \t]*:[ \t]*)(?!\[REDACTED\](?:[ \t]*(?=\r?\n|$))|(?:null|true|false|undefined)[ \t]*(?=[,}\]\r\n]|$)|["'\\])([^\s\r\n][^\r\n]*)/gi;
const SECRET_KEY_PATTERN =
  '(?:[A-Za-z0-9_-]{0,32}(?:api[-_]?key|apikey|token|secret|password|passwd|passphrase|private[-_]?key)|(?:proxy[-_])?authorization|(?:set[-_])?cookie|pwd)';
const DOUBLE_QUOTED_SECRET_KV_RE = new RegExp(
  `(\\b${SECRET_KEY_PATTERN}\\b["']?\\s*[:=]\\s*")(?!\\[REDACTED\\]|(?:Bearer|Basic)\\s+\\[REDACTED\\])((?:\\\\.|[^"\\\\\\r\\n])+)(")`,
  'gi',
);
const SINGLE_QUOTED_SECRET_KV_RE = new RegExp(
  `(\\b${SECRET_KEY_PATTERN}\\b["']?\\s*[:=]\\s*')(?!\\[REDACTED\\]|(?:Bearer|Basic)\\s+\\[REDACTED\\])((?:\\\\.|[^'\\\\\\r\\n])+)(')`,
  'gi',
);
const ESCAPED_QUOTED_SECRET_KV_RE = new RegExp(
  `(\\b${SECRET_KEY_PATTERN}\\b\\\\"\\s*[:=]\\s*\\\\")(?!\\[REDACTED\\]|(?:Bearer|Basic)\\s+\\[REDACTED\\])([^"'\\\\\\r\\n]+)(\\\\")`,
  'gi',
);
const UNQUOTED_SECRET_KV_RE = new RegExp(
  `(\\b${SECRET_KEY_PATTERN}\\b[ \\t]*[:=][ \\t]*)(?!\\[REDACTED\\]|(?:Bearer|Basic)\\s+|(?:null|true|false|undefined)\\b|["'\\\\])([^\\s"',;}\\]\\)&]{4,})`,
  'gi',
);
const KNOWN_TOKEN_RE =
  /\b(?:eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}|sk-(?:proj-|ant-)?[A-Za-z0-9_-]{8,}|sk_live_[A-Za-z0-9_-]{8,}|AIza[0-9A-Za-z_-]{16,}|gh[pousr]_[A-Za-z0-9_]{12,}|AKIA[0-9A-Z]{16}|xox[baprs]-[A-Za-z0-9-]+|tok_[A-Za-z0-9_-]{6,})\b/g;

// RFC 1918 private IPv4 ranges (10/8, 172.16/12, 192.168/16) and Tailscale CGNAT (100.64/10).
const OCTET = '(?:25[0-5]|2[0-4]\\d|1?\\d?\\d)';
const PRIVATE_OR_TAILSCALE_IPV4_RE = new RegExp(
  `(?<![\\d.])(?:10\\.${OCTET}\\.${OCTET}\\.${OCTET}|172\\.(?:1[6-9]|2\\d|3[01])\\.${OCTET}\\.${OCTET}|192\\.168\\.${OCTET}\\.${OCTET}|100\\.(?:6[4-9]|[7-9]\\d|1[01]\\d|12[0-7])\\.${OCTET}\\.${OCTET})(?![\\d.])`,
  'g',
);

// Private ULA IPv6 (fc00::/7, including Tailscale fd7a:115c:a1e0::/48) and link-local IPv6 (fe80::/10).
const PRIVATE_IPV6_FIRST = '(?:f[cd][0-9a-f]{2}|fe[89ab][0-9a-f])';
const PRIVATE_IPV6_ZONE = '(?:%(?:25)?[A-Za-z0-9_-]+(?:\\.[A-Za-z0-9_-]+)*)?';
const PRIVATE_IPV6_BODY = `${PRIVATE_IPV6_FIRST}(?:(?::[0-9a-f]{1,4}){7}|(?::[0-9a-f]{1,4}){0,6}::(?:[0-9a-f]{1,4}(?::[0-9a-f]{1,4}){0,5})?)${PRIVATE_IPV6_ZONE}`;
const PRIVATE_OR_LINK_LOCAL_IPV6_RE = new RegExp(
  `\\[${PRIVATE_IPV6_BODY}\\]|(?<![A-Za-z0-9:])${PRIVATE_IPV6_BODY}(?![0-9A-Fa-f]|:[0-9A-Fa-f])`,
  'gi',
);

// Tailscale MagicDNS (*.ts.net) and local mDNS (*.local) hostnames.
const PRIVATE_HOST_RE =
  /(?<![A-Za-z0-9._-])(?:[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?\.)+(?:ts\.net|local)(?![A-Za-z0-9_-]|\.[A-Za-z0-9])/gi;

const POSIX_HOME_RE =
  /(?:^|(?<=[\s"'(=,:]|file:\/\/(?:localhost)?))\/(?:Users|home)\/[^/\s"'<>:;]+(?=[/\\]|$|\s|["'),;:])/g;
const WIN_HOME_RE =
  /(?:^|(?<=[\s"'(=,:]|file:\/\/\/?))[A-Za-z]:([/\\])Users\1(?:[^/\\\s"'<>:;]+(?: +[^/\\\s"'<>:;]+){1,3}(?=\1)|[^/\\\s"'<>:;]+(?=[/\\]|$|\s|["'),;:]))/gi;

const PROTOCOL_VERSION: string = (() => {
  try {
    const pkg = JSON.parse(
      readFileSync(fileURLToPath(new URL('../../../packages/protocol/package.json', import.meta.url)), 'utf8'),
    ) as { version?: string };
    return pkg.version?.trim() || SERVER_VERSION;
  } catch {
    return SERVER_VERSION;
  }
})();

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export function normalizeHomePaths(input: string, userHomeDir = homedir()): string {
  let text = input;
  const trimmedHome = userHomeDir.trim().replace(/[\\/]+$/, '');
  if (trimmedHome.length >= 2 && trimmedHome !== '/' && trimmedHome !== '\\') {
    const posixHome = trimmedHome.replace(/\\/g, '/');
    const winHome = trimmedHome.replace(/\//g, '\\');
    const variants = Array.from(new Set([trimmedHome, posixHome, winHome]));
    for (const variant of variants) {
      const re = new RegExp(
        `${escapeRegExp(variant)}(?=[/\\\\]|$|\\s|["'),;:])`,
        process.platform === 'win32' ? 'gi' : 'g',
      );
      text = text.replace(re, '~');
    }
  }
  text = text
    .replace(WIN_HOME_RE, '~')
    .replace(POSIX_HOME_RE, '~')
    .replace(/~\\/g, '~/');
  return text;
}

export function redactDiagnosticsText(raw: string, maxLength?: number): string {
  let text = raw.replace(/\r\n?/g, '\n');
  if (!text) return '';
  text = normalizeHomePaths(text)
    .replace(PEM_PRIVATE_KEY_RE, REDACTED_SECRET_PLACEHOLDER)
    .replace(BASIC_AUTH_URL_RE, `$1${REDACTED_SECRET_PLACEHOLDER}@`)
    .replace(QUERY_SECRET_RE, `$1${REDACTED_SECRET_PLACEHOLDER}`)
    .replace(AUTH_SCHEME_RE, `$1${REDACTED_SECRET_PLACEHOLDER}`)
    .replace(COOKIE_HEADER_RE, `$1${REDACTED_SECRET_PLACEHOLDER}`)
    .replace(ESCAPED_QUOTED_SECRET_KV_RE, `$1${REDACTED_SECRET_PLACEHOLDER}$3`)
    .replace(DOUBLE_QUOTED_SECRET_KV_RE, `$1${REDACTED_SECRET_PLACEHOLDER}$3`)
    .replace(SINGLE_QUOTED_SECRET_KV_RE, `$1${REDACTED_SECRET_PLACEHOLDER}$3`)
    .replace(UNQUOTED_SECRET_KV_RE, `$1${REDACTED_SECRET_PLACEHOLDER}`)
    .replace(KNOWN_TOKEN_RE, REDACTED_SECRET_PLACEHOLDER)
    .replace(PRIVATE_OR_TAILSCALE_IPV4_RE, REDACTED_IP_PLACEHOLDER)
    .replace(PRIVATE_OR_LINK_LOCAL_IPV6_RE, REDACTED_IP_PLACEHOLDER)
    .replace(PRIVATE_HOST_RE, REDACTED_HOST_PLACEHOLDER);

  if (typeof maxLength === 'number' && maxLength > 0 && text.length > maxLength) {
    const suffix = '…';
    const keep = Math.max(0, maxLength - suffix.length);
    text = `${text.slice(0, keep)}${suffix}`;
  }
  return text;
}

export function redactDiagnosticsValue<T>(value: T): T {
  if (typeof value === 'string') {
    return redactDiagnosticsText(value) as T;
  }
  if (Array.isArray(value)) {
    return value.map((item) => redactDiagnosticsValue(item)) as T;
  }
  if (isPlainRecord(value)) {
    const out: Record<string, unknown> = {};
    for (const [key, val] of Object.entries(value)) {
      if (typeof val === 'string' && val.trim() && SENSITIVE_KEY_RE.test(key)) {
        out[key] = REDACTED_SECRET_PLACEHOLDER;
      } else {
        out[key] = redactDiagnosticsValue(val);
      }
    }
    return out as T;
  }
  return value;
}

export class DiagnosticsErrorRingBuffer {
  private readonly maxEntries: number;
  private readonly maxMessageChars: number;
  private readonly entries: DiagnosticErrorEntry[] = [];

  constructor(
    maxEntries = MAX_DIAGNOSTICS_ERRORS,
    maxMessageChars = MAX_DIAGNOSTICS_ERROR_MESSAGE_CHARS,
  ) {
    this.maxEntries = Math.max(1, Math.floor(maxEntries));
    this.maxMessageChars = Math.max(32, Math.floor(maxMessageChars));
  }

  record(input: {
    level?: DiagnosticErrorLevel;
    source: DiagnosticErrorSource;
    code?: string | null;
    message: string;
    timestamp?: string;
  }): DiagnosticErrorEntry {
    const cleanMessage = redactDiagnosticsText(input.message.trim(), this.maxMessageChars) || 'Unknown error';
    const cleanCode =
      typeof input.code === 'string' && input.code.trim()
        ? redactDiagnosticsText(input.code.trim(), 96)
        : null;
    const entry: DiagnosticErrorEntry = {
      timestamp: input.timestamp?.trim() || new Date().toISOString(),
      level: input.level === 'warn' ? 'warn' : 'error',
      source: input.source,
      code: cleanCode,
      message: cleanMessage,
    };
    if (this.entries.length >= this.maxEntries) {
      this.entries.shift();
    }
    this.entries.push(entry);
    return entry;
  }

  snapshot(): DiagnosticErrorEntry[] {
    return this.entries.map((entry) => ({
      ...entry,
      code: entry.code ? redactDiagnosticsText(entry.code, 96) : null,
      message: redactDiagnosticsText(entry.message, this.maxMessageChars),
    }));
  }

  size(): number {
    return this.entries.length;
  }

  clear(): void {
    this.entries.length = 0;
  }
}

function extractSafeHost(rawUrl: string | null | undefined): string | null {
  const trimmed = rawUrl?.trim();
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    const host = parsed.port ? `${parsed.hostname}:${parsed.port}` : parsed.hostname;
    return redactDiagnosticsText(host);
  } catch {
    return null;
  }
}

function extractErrorCode(error: string | null | undefined): string | null {
  if (!error?.trim()) return null;
  const codeMatch = /\b(E[A-Z0-9_]{2,}|ERR_[A-Z0-9_]+|DRIVER_[A-Z0-9_]+|HTTP\s+[45]\d{2})\b/.exec(error);
  if (codeMatch?.[1]) return codeMatch[1].replace(/\s+/g, '_');
  const prefixMatch = /^([A-Z][A-Z0-9_]{2,32}):/.exec(error.trim());
  return prefixMatch?.[1] ?? null;
}

function buildProviderSummary(productStore: ProductStore): DiagnosticsProviderSummary {
  const settings = productStore.getSettings();
  const profiles = (settings.modelProfiles ?? []).map((p) => ({
    id: p.id,
    name: p.name,
    presetId: p.presetId,
    host: extractSafeHost(p.baseUrl),
    hasApiKey: Boolean(p.apiKey?.trim()),
    defaultModelId: p.defaultModelId,
  }));
  return {
    defaultModelId: settings.defaultModelId,
    defaultHarnessMode: settings.defaultHarnessMode,
    defaultExecutionPlane: settings.defaultExecutionPlane,
    activeModelProfileId: settings.activeModelProfileId ?? '',
    profileCount: profiles.length,
    upstreamConfigured: Boolean(settings.upstreamBaseUrl?.trim()),
    upstreamHost: extractSafeHost(settings.upstreamBaseUrl),
    agentHubConfigured: Boolean(settings.agentHubBaseUrl?.trim()),
    agentHubHost: extractSafeHost(settings.agentHubBaseUrl),
    profiles,
  };
}

function summarizeMcpServer(srv: LocalMcpServerStatus): DiagnosticsMcpServerSummary {
  return {
    name: srv.name,
    scope: srv.scope,
    transport: srv.transport,
    status: srv.status,
    toolCount: typeof srv.toolCount === 'number' && Number.isFinite(srv.toolCount) ? srv.toolCount : null,
    errorCode: extractErrorCode(srv.error),
    error: srv.error ? redactDiagnosticsText(srv.error, 256) : null,
  };
}

async function buildMcpSummary(ctx: DiagnosticsBundleContext): Promise<DiagnosticsMcpSummary> {
  try {
    const snapshot = await probeLocalMcpServersStatus({
      osmatHomeDir: ctx.productStore.osmatHome?.rootDir ?? ctx.productStore.dataDir,
      workspaceRoot: ctx.workspaceRoot,
      fetchImpl: ctx.fetchImpl,
      signal: ctx.signal,
      probeTimeoutMs: 4_000,
    });
    const servers = snapshot.servers.map(summarizeMcpServer);
    const connectedCount = servers.filter((s) => s.status === 'connected').length;
    const errorCount = servers.filter((s) => s.status === 'error').length;
    return {
      status: 'ok',
      serverCount: servers.length,
      connectedCount,
      errorCount,
      servers,
      configErrorCount: snapshot.configErrors.length,
      configErrors: snapshot.configErrors.map((err) => ({
        scope: err.scope,
        path: normalizeHomePaths(err.path),
        message: redactDiagnosticsText(err.message, 256),
      })),
      error: null,
    };
  } catch (err) {
    const msg = redactDiagnosticsText(err instanceof Error ? err.message : String(err), 256);
    return {
      status: 'unavailable',
      serverCount: null,
      connectedCount: null,
      errorCount: null,
      servers: null,
      configErrorCount: null,
      configErrors: null,
      error: msg,
    };
  }
}

async function buildRunnerSummary(ctx: DiagnosticsBundleContext): Promise<DiagnosticsRunnerSummary> {
  if (!ctx.runnerSidecar) {
    return {
      status: 'unavailable',
      state: null,
      running: false,
      managedByOsmat: null,
      supervisedBy: null,
      binaryFound: null,
      binaryName: null,
      port: null,
      portOccupiedByOther: null,
      hostNotRunning: null,
      configDir: null,
      configSource: null,
      unifiedHomeActive: null,
      boundGatewayHost: null,
      remoteConnected: null,
      remoteTransport: null,
      lastError: null,
    };
  }
  try {
    const status = await ctx.runnerSidecar.getStatus(false);
    return {
      status: status.running ? 'running' : 'unavailable',
      state: status.state,
      running: status.running,
      managedByOsmat: status.managedByOsmat,
      supervisedBy: status.supervisedBy,
      binaryFound: status.binaryFound,
      binaryName: status.binaryName,
      port: status.port,
      portOccupiedByOther: status.portOccupiedByOther ?? false,
      hostNotRunning: status.hostNotRunning ?? false,
      configDir: normalizeHomePaths(status.configDir),
      configSource: status.configSource,
      unifiedHomeActive: status.unifiedHomeActive,
      boundGatewayHost: extractSafeHost(status.boundGateway),
      remoteConnected: status.remoteConnected ?? null,
      remoteTransport: status.remoteTransport ?? null,
      lastError: status.lastError ? redactDiagnosticsText(status.lastError, 256) : null,
    };
  } catch (err) {
    const msg = redactDiagnosticsText(err instanceof Error ? err.message : String(err), 256);
    return {
      status: 'unavailable',
      state: null,
      running: false,
      managedByOsmat: null,
      supervisedBy: null,
      binaryFound: null,
      binaryName: null,
      port: null,
      portOccupiedByOther: null,
      hostNotRunning: null,
      configDir: null,
      configSource: null,
      unifiedHomeActive: null,
      boundGatewayHost: null,
      remoteConnected: null,
      remoteTransport: null,
      lastError: msg,
    };
  }
}

async function buildHostDriverSummary(ctx: DiagnosticsBundleContext): Promise<DiagnosticsHostDriverSummary> {
  try {
    const report: DesktopHostDoctorReport = await ctx.desktopBridge.doctor();
    if (!report.ok || !report.driverAvailable) {
      return {
        status: 'unavailable',
        driverAvailable: false,
        platform: report.platform,
        dpiAwareness: null,
        integrityLevel: null,
        floorJobKernelVerified: null,
        antiFlashCloakSupported: null,
        snapLayoutsSupported: null,
        webviewLoaded: null,
        error: report.error ? redactDiagnosticsText(report.error, 256) : null,
      };
    }
    return {
      status: 'available',
      driverAvailable: true,
      platform: report.platform,
      dpiAwareness: report.dpiAwareness,
      integrityLevel: report.integrityLevel,
      floorJobKernelVerified: report.floorJobKernelVerified,
      antiFlashCloakSupported: report.antiFlashCloakSupported,
      snapLayoutsSupported: report.snapLayoutsSupported,
      webviewLoaded: typeof report.webviewLoaded === 'boolean' ? report.webviewLoaded : null,
      error: report.error ? redactDiagnosticsText(report.error, 256) : null,
    };
  } catch (err) {
    const msg = redactDiagnosticsText(err instanceof Error ? err.message : String(err), 256);
    return {
      status: 'unavailable',
      driverAvailable: false,
      platform: platform(),
      dpiAwareness: null,
      integrityLevel: null,
      floorJobKernelVerified: null,
      antiFlashCloakSupported: null,
      snapLayoutsSupported: null,
      webviewLoaded: null,
      error: msg,
    };
  }
}

export async function buildDiagnosticsBundle(
  ctx: DiagnosticsBundleContext,
): Promise<OsmatDiagnosticsBundle> {
  const homeMeta = serializeOsmatHomeMetadata(ctx.productStore.osmatHome);
  const [mcp, runner, hostDriver] = await Promise.all([
    buildMcpSummary(ctx),
    buildRunnerSummary(ctx),
    buildHostDriverSummary(ctx),
  ]);
  const entries = ctx.errorBuffer ? ctx.errorBuffer.snapshot() : [];

  const rawBundle: OsmatDiagnosticsBundle = {
    $schema: OSMAT_DIAGNOSTICS_SCHEMA,
    schemaVersion: OSMAT_DIAGNOSTICS_SCHEMA_VERSION,
    generatedAt: new Date().toISOString(),
    redacted: true,
    runtime: {
      serverVersion: ctx.serverVersion ?? SERVER_VERSION,
      protocolVersion: ctx.protocolVersion ?? PROTOCOL_VERSION,
      nodeVersion: process.version,
      uptimeSec: ctx.store.getUptimeSec(),
      os: {
        platform: platform(),
        arch: arch(),
        release: release(),
      },
      osmatHome: {
        rootDir: normalizeHomePaths(homeMeta.rootDir),
        initialized: homeMeta.initialized,
        memoryPrivacy: homeMeta.memoryPrivacy,
        configDiagnosticCount: homeMeta.configDiagnostics.length,
        configDiagnostics: homeMeta.configDiagnostics.map((d) => ({
          code: d.code,
          field: d.field ?? null,
          message: d.message,
        })),
      },
    },
    providers: buildProviderSummary(ctx.productStore),
    mcp,
    runner,
    hostDriver,
    recentErrors: {
      maxEntries: MAX_DIAGNOSTICS_ERRORS,
      count: entries.length,
      entries,
    },
  };

  return redactDiagnosticsValue(rawBundle);
}
