/**
 * Osmat Redacted Diagnostics Export Card (`SettingsDiagnosticsCard.tsx`).
 * - Fetches `GET /v1/diagnostics/bundle` (`osmat.diagnostics.v1`), merges client runtime metadata,
 *   and downloads a redacted `osmat-diagnostics-<timestamp>.json` snapshot.
 * - Copies a concise redacted plain-text summary for GitHub issues or support chats.
 * - Enforces mandatory redaction with zero opt-in secret export toggle.
 * Author: Tanner
 */
import { useEffect, useRef, useState } from 'react';
import { version as APP_VERSION } from '../../package.json';
import { useI18n, type OsmatLocale } from '../i18n/messages';
import { fetchProductJson, resolveHubApiUrl } from '../state/productApiClient';
import type { OsmatUiPreferences } from '../state/uiPreferences';
import type { OsmatProductStore } from '../types/product';
import { readSafeUserAgent, sanitizeDiagnosticText } from './errorBoundaryDiagnostics';
import { DetailHelpToggletip } from './DetailHelpTip';
import { IconCopy, IconDownload, IconFileText } from './Icons';
import { SettingsSection } from './Primitives';

export const OSMAT_DIAGNOSTICS_SCHEMA = 'osmat.diagnostics.v1' as const;

export interface ClientDiagnosticsMetadata {
  appVersion: string;
  locale: OsmatLocale;
  surfaceStyle: OsmatUiPreferences['surfaceStyle'];
  theme: string | null;
  viewport: { width: number; height: number } | null;
  timezone: string | null;
  online: boolean | null;
  userAgent: string;
}

export interface MergedDiagnosticsBundle extends Record<string, unknown> {
  $schema: typeof OSMAT_DIAGNOSTICS_SCHEMA;
  client: ClientDiagnosticsMetadata;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value));
}

export function formatDiagnosticsFilename(now = new Date()): string {
  const pad = (n: number) => String(n).padStart(2, '0');
  const stamp = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
  return `osmat-diagnostics-${stamp}.json`;
}

export function buildClientDiagnosticsMetadata(
  prefs: Pick<OsmatUiPreferences, 'locale' | 'surfaceStyle'>,
  locale: OsmatLocale,
): ClientDiagnosticsMetadata {
  let theme: string | null = null;
  let viewport: { width: number; height: number } | null = null;
  let timezone: string | null = null;
  let online: boolean | null = null;

  try {
    if (typeof document !== 'undefined') {
      const attr = document.documentElement?.getAttribute('data-theme')?.trim();
      theme = attr || null;
    }
  } catch { /* ignore */ }

  try {
    if (typeof window !== 'undefined' && Number.isFinite(window.innerWidth) && Number.isFinite(window.innerHeight)) {
      viewport = { width: Math.round(window.innerWidth), height: Math.round(window.innerHeight) };
    }
  } catch { /* ignore */ }

  try {
    const tz = Intl.DateTimeFormat().resolvedOptions().timeZone;
    timezone = typeof tz === 'string' && tz.trim() ? sanitizeDiagnosticText(tz, 80) : null;
  } catch { /* ignore */ }

  try {
    if (typeof navigator !== 'undefined' && typeof navigator.onLine === 'boolean') {
      online = navigator.onLine;
    }
  } catch { /* ignore */ }

  return {
    appVersion: sanitizeDiagnosticText(APP_VERSION || 'unknown', 64) || 'unknown',
    locale,
    surfaceStyle: prefs.surfaceStyle,
    theme,
    viewport,
    timezone,
    online,
    userAgent: readSafeUserAgent(),
  };
}

export function mergeClientDiagnosticsBundle(
  serverBundle: Record<string, unknown>,
  client: ClientDiagnosticsMetadata,
): MergedDiagnosticsBundle {
  return {
    ...serverBundle,
    $schema: OSMAT_DIAGNOSTICS_SCHEMA,
    client,
  };
}

function readStr(obj: Record<string, unknown> | null, key: string, fallback = 'unavailable'): string {
  const raw = obj?.[key];
  if (typeof raw === 'string' && raw.trim()) return sanitizeDiagnosticText(raw, 160);
  return fallback;
}

function readNum(obj: Record<string, unknown> | null, key: string): number | null {
  const raw = obj?.[key];
  return typeof raw === 'number' && Number.isFinite(raw) ? raw : null;
}

export function formatDiagnosticsSummary(bundle: Record<string, unknown>): string {
  const runtime = isPlainRecord(bundle.runtime) ? bundle.runtime : null;
  const osInfo = runtime && isPlainRecord(runtime.os) ? runtime.os : null;
  const providers = isPlainRecord(bundle.providers) ? bundle.providers : null;
  const mcp = isPlainRecord(bundle.mcp) ? bundle.mcp : null;
  const runner = isPlainRecord(bundle.runner) ? bundle.runner : null;
  const hostDriver = isPlainRecord(bundle.hostDriver) ? bundle.hostDriver : null;
  const recentErrors = isPlainRecord(bundle.recentErrors) ? bundle.recentErrors : null;
  const client = isPlainRecord(bundle.client) ? bundle.client : null;

  const generatedAt = readStr(bundle, 'generatedAt', new Date().toISOString());
  const serverVersion = readStr(runtime, 'serverVersion');
  const protocolVersion = readStr(runtime, 'protocolVersion');
  const nodeVersion = readStr(runtime, 'nodeVersion');
  const appVersion = readStr(client, 'appVersion', APP_VERSION || 'unknown');
  const uptimeSec = readNum(runtime, 'uptimeSec');
  const osLine = osInfo
    ? `${readStr(osInfo, 'platform')} ${readStr(osInfo, 'arch')} (${readStr(osInfo, 'release')})`
    : 'unavailable';

  const profileCount = readNum(providers, 'profileCount');
  const mcpStatus = readStr(mcp, 'status');
  const mcpConnected = readNum(mcp, 'connectedCount');
  const mcpTotal = readNum(mcp, 'serverCount');
  const mcpErrors = readNum(mcp, 'errorCount');
  const mcpLine = mcpStatus === 'ok' && mcpTotal !== null
    ? `${mcpConnected ?? 0}/${mcpTotal} connected${mcpErrors ? `, ${mcpErrors} error` : ''}`
    : 'unavailable';

  const runnerState = readStr(runner, 'state', readStr(runner, 'status'));
  const runnerLine = runner?.running === true ? `running (${runnerState})` : runnerState;
  const hostLine = hostDriver?.driverAvailable === true
    ? `available (${readStr(hostDriver, 'platform')})`
    : `unavailable (${readStr(hostDriver, 'platform')})`;
  const errorCount = readNum(recentErrors, 'count');

  return [
    'Osmat Diagnostics Summary (Redacted)',
    `Schema: ${OSMAT_DIAGNOSTICS_SCHEMA}`,
    `Generated: ${generatedAt}`,
    `Versions: app=${appVersion} server=${serverVersion} protocol=${protocolVersion} node=${nodeVersion}`,
    `OS: ${osLine}`,
    `Hub Uptime: ${uptimeSec !== null ? `${uptimeSec}s` : 'unavailable'}`,
    `Providers: ${profileCount !== null ? `${profileCount} profile(s)` : 'unavailable'}`,
    `Local MCP: ${mcpLine}`,
    `Desktop Runner: ${runnerLine}`,
    `Host Driver: ${hostLine}`,
    `Recent Errors: ${errorCount !== null ? errorCount : 'unavailable'}`,
  ].join('\n');
}

async function copyTextToClipboard(text: string): Promise<boolean> {
  try {
    if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch { /* fallback below */ }
  try {
    if (typeof document !== 'undefined') {
      const ta = document.createElement('textarea');
      ta.value = text;
      ta.setAttribute('readonly', 'true');
      ta.style.position = 'fixed';
      ta.style.opacity = '0';
      document.body.appendChild(ta);
      ta.select();
      const copied = document.execCommand('copy');
      ta.remove();
      return copied;
    }
  } catch { /* ignore */ }
  return false;
}

export function SettingsDiagnosticsCard({
  store,
  prefs,
}: {
  store: OsmatProductStore;
  prefs: OsmatUiPreferences;
}) {
  const { locale } = useI18n();
  const isEn = locale === 'en';
  const [busyAction, setBusyAction] = useState<'export' | 'copy' | null>(null);
  const mountedRef = useRef(true);
  const activeControllerRef = useRef<AbortController | null>(null);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      activeControllerRef.current?.abort();
      activeControllerRef.current = null;
    };
  }, []);

  const fetchMergedBundle = async (signal: AbortSignal): Promise<MergedDiagnosticsBundle | null> => {
    const res = await fetchProductJson(
      resolveHubApiUrl('/v1/diagnostics/bundle'),
      { method: 'GET', signal },
      15_000,
    );
    if (signal.aborted || !mountedRef.current) return null;
    if (!res.ok || !isPlainRecord(res.data) || res.data.$schema !== OSMAT_DIAGNOSTICS_SCHEMA) {
      const msg = typeof res.data?.message === 'string'
        ? res.data.message
        : (isEn ? 'Unable to collect diagnostics from server.' : '无法从服务端获取诊断快照。');
      store.pushToast(msg);
      return null;
    }
    const client = buildClientDiagnosticsMetadata(prefs, locale);
    return mergeClientDiagnosticsBundle(res.data, client);
  };

  const handleExportJson = async () => {
    if (busyAction) return;
    const controller = new AbortController();
    activeControllerRef.current = controller;
    setBusyAction('export');
    try {
      const bundle = await fetchMergedBundle(controller.signal);
      if (!bundle || controller.signal.aborted || !mountedRef.current) return;
      const blob = new Blob([`${JSON.stringify(bundle, null, 2)}\n`], {
        type: 'application/json;charset=utf-8',
      });
      const url = URL.createObjectURL(blob);
      const anchor = document.createElement('a');
      anchor.href = url;
      anchor.download = formatDiagnosticsFilename();
      document.body.appendChild(anchor);
      anchor.click();
      anchor.remove();
      URL.revokeObjectURL(url);
      store.pushToast(isEn ? 'Exported redacted diagnostics JSON' : '已导出脱敏诊断包 JSON');
    } finally {
      if (activeControllerRef.current === controller) {
        activeControllerRef.current = null;
      }
      if (mountedRef.current) {
        setBusyAction(null);
      }
    }
  };

  const handleCopySummary = async () => {
    if (busyAction) return;
    const controller = new AbortController();
    activeControllerRef.current = controller;
    setBusyAction('copy');
    try {
      const bundle = await fetchMergedBundle(controller.signal);
      if (!bundle || controller.signal.aborted || !mountedRef.current) return;
      const summary = formatDiagnosticsSummary(bundle);
      const copied = await copyTextToClipboard(summary);
      if (controller.signal.aborted || !mountedRef.current) return;
      store.pushToast(
        copied
          ? (isEn ? 'Copied redacted diagnostics summary' : '已复制脱敏诊断摘要')
          : (isEn ? 'Unable to access clipboard; export JSON instead.' : '无法访问剪贴板，请改用导出 JSON。'),
      );
    } finally {
      if (activeControllerRef.current === controller) {
        activeControllerRef.current = null;
      }
      if (mountedRef.current) {
        setBusyAction(null);
      }
    }
  };

  return (
    <SettingsSection title={isEn ? 'Diagnostics' : '故障诊断'}>
      <div className="ht-row ht-row-wrap">
        <span className="ht-icon-tile"><IconFileText size={15} /></span>
        <span className="ht-row-main">
          <span className="ht-row-title" style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
            {isEn ? 'Diagnostics Bundle' : '诊断快照'}
            <DetailHelpToggletip
              title={isEn ? 'Diagnostics Bundle' : '诊断快照'}
              detail={
                isEn
                  ? 'Collects runtime versions, provider/MCP health, runner & host driver status, and recent structured errors. Always strips API keys, tokens, cookies, private/Tailscale IPs, home paths, and chat content.'
                  : '收集运行时版本、服务商与本地 MCP 状态、桌面执行器与宿主驱动健康度及近期结构化错误。始终自动移除 API Key、令牌、Cookie、内网/Tailscale IP、本机用户路径与对话正文。'
              }
              isEn={isEn}
            />
          </span>
          <span className="ht-row-detail">
            {isEn
              ? 'Always redacted for safe bug reports (no keys, private IPs, or chat history)'
              : '始终自动脱敏，适用于提交问题排查（不含密钥、内网 IP 与对话记录）'}
          </span>
        </span>
        <span className="ht-row-end">
          <button
            type="button"
            className="btn btn-compact"
            disabled={busyAction !== null}
            onClick={() => { void handleCopySummary(); }}
          >
            <IconCopy size={14} />
            <span>
              {busyAction === 'copy'
                ? (isEn ? 'Copying…' : '复制中…')
                : (isEn ? 'Copy Summary' : '复制摘要')}
            </span>
          </button>
          <button
            type="button"
            className="btn btn-primary btn-compact"
            disabled={busyAction !== null}
            onClick={() => { void handleExportJson(); }}
          >
            <IconDownload size={14} />
            <span>
              {busyAction === 'export'
                ? (isEn ? 'Exporting…' : '导出中…')
                : (isEn ? 'Export JSON' : '导出 JSON')}
            </span>
          </button>
        </span>
      </div>
    </SettingsSection>
  );
}
