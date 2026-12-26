/**
 * Osmat v2.1.1 — Android APK Real Build Inspector & Connected ADB Device Coexistence Card (Zero Hardcoded Baseline).
 * Author: Tanner
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import type { AndroidEdgeBuildReport, ApkZipBreakdown, ConnectedAdbDeviceInfo } from '@osmat/protocol';
import '../i18n/registerDevicesTerminalMessages';
import { getMessages, useI18n, type OsmatLocale, type OsmatMessageBundle } from '../i18n/messages';
import { resolveHubApiUrl, withAndroidLoopbackAuth } from '../state/productApiClient';
import { IconAlertFence, IconCheck, IconCompress, IconHash, IconPhone, IconRefresh } from './Icons';

export interface AndroidApkAuditCardProps {
  open?: boolean;
}

export type ApkAuditFetchResult =
  | { ok: true; report: AndroidEdgeBuildReport }
  | { ok: false; aborted: true }
  | { ok: false; aborted: false; error: string };

const OPAQUE_USB_TAG_RE = /^usb-[0-9a-f]{8}$/i;

function unwrapApkReport(raw: unknown): AndroidEdgeBuildReport | null {
  if (!raw || typeof raw !== 'object') return null;
  const bag = raw as Record<string, unknown>;
  const c = (bag.report ?? bag.apkStatus ?? bag.status ?? bag.data ?? bag) as Partial<AndroidEdgeBuildReport>;
  return typeof c.applicationId === 'string' && Array.isArray(c.purifiedModules) ? (c as AndroidEdgeBuildReport) : null;
}

function formatOpaqueDeviceTag(serial: string): string {
  const trimmed = serial.trim();
  if (OPAQUE_USB_TAG_RE.test(trimmed)) return trimmed.toLowerCase();
  let hash = 0x811c9dc5;
  for (let i = 0; i < trimmed.length; i += 1) {
    hash ^= trimmed.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return `usb-${hash.toString(16).padStart(8, '0')}`;
}

function formatSampledAt(sampledAt?: string): string | null {
  if (!sampledAt) return null;
  const parsed = new Date(sampledAt);
  if (Number.isNaN(parsed.getTime())) return sampledAt;
  const hh = String(parsed.getHours()).padStart(2, '0');
  const mm = String(parsed.getMinutes()).padStart(2, '0');
  const ss = String(parsed.getSeconds()).padStart(2, '0');
  return `${hh}:${mm}:${ss}`;
}

function describeAdbState(state: string, m: OsmatMessageBundle): { label: string; toneClass: string; hint?: string } | null {
  if (state === 'device') return null;
  if (state === 'unauthorized') {
    return { label: m.apkAdbUnauthorized, toneClass: 'pill-warn', hint: m.apkAdbUnauthorizedHint };
  }
  if (state === 'offline') {
    return { label: m.apkAdbOffline, toneClass: 'pill-danger' };
  }
  return { label: `ADB ${state}`, toneClass: 'pill-warn' };
}

function describeInstallStatus(dev: ConnectedAdbDeviceInfo, m: OsmatMessageBundle): { label: string; toneClass: string } {
  if (dev.state !== 'device' || dev.osmatInstalled === undefined) {
    return { label: m.apkInstallUnknown, toneClass: 'pill-muted' };
  }
  return dev.osmatInstalled
    ? { label: m.apkInstalled, toneClass: 'pill-ok' }
    : { label: m.apkNotInstalled, toneClass: '' };
}

export async function fetchLiveApkAuditReport(
  signal?: AbortSignal,
  locale: OsmatLocale = 'zh',
): Promise<ApkAuditFetchResult> {
  const m = getMessages(locale);
  if (signal?.aborted) return { ok: false, aborted: true };
  const ctrl = new AbortController();
  let timedOut = false;
  const onParentAbort = () => ctrl.abort();
  signal?.addEventListener('abort', onParentAbort, { once: true });
  const timer = globalThis.setTimeout(() => {
    timedOut = true;
    ctrl.abort();
  }, 2_400);
  try {
    const apkUrl = resolveHubApiUrl('/v1/mobile/apk-status');
    const res = await fetch(apkUrl, withAndroidLoopbackAuth(apkUrl, { signal: ctrl.signal }));
    if (signal?.aborted) return { ok: false, aborted: true };
    if (!res.ok) {
      return { ok: false, aborted: false, error: m.apkHttpStatusErr(res.status) };
    }
    const ct = (res.headers.get('content-type') ?? '').toLowerCase();
    if (!ct.includes('application/json')) {
      return { ok: false, aborted: false, error: m.apkNonJsonErr };
    }
    const report = unwrapApkReport(await res.json());
    if (!report) {
      return { ok: false, aborted: false, error: m.apkInvalidDataErr };
    }
    return { ok: true, report };
  } catch (err) {
    if (signal?.aborted) return { ok: false, aborted: true };
    if (timedOut || (err instanceof Error && err.name === 'AbortError')) {
      return { ok: false, aborted: false, error: m.apkTimeoutErr };
    }
    return { ok: false, aborted: false, error: m.apkConnectErr };
  } finally {
    globalThis.clearTimeout(timer);
    signal?.removeEventListener('abort', onParentAbort);
  }
}

function AbiBreakdownTile({ label, apk, m }: { label: string; apk?: ApkZipBreakdown; m: OsmatMessageBundle }) {
  if (!apk) {
    return (
      <div className="stat-tile" style={{ gap: 6 }}>
        <strong style={{ fontSize: 13.5 }}>{label}</strong>
        <span className="muted-text" style={{ fontSize: 12.5 }}>{m.apkNoArchArtifact}</span>
      </div>
    );
  }
  return (
    <div className="stat-tile" style={{ gap: 7 }}>
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, flexWrap: 'wrap' }}>
        <strong style={{ fontSize: 13.5 }}>{label}</strong>
        <span className="pill tabular mono pill-ok">
          <IconCheck size={12} />
          <span>{apk.sizeMb.toFixed(2)} MB</span>
        </span>
      </div>
      <code className="single-line-cell muted-text" style={{ fontSize: 12 }}>{apk.fileName}</code>
      <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>
        <span className="pill tabular mono">
          <IconHash size={12} />
          <code className="sha-prefix-text">{apk.sha256.slice(0, 12)}</code>
        </span>
        <span className="pill tabular">{m.apkDexAndWebAssets(apk.dexCount, apk.webAssetCount)}</span>
        <span className={`pill ${apk.hasEmbeddedTermuxBootstrap ? 'pill-ok' : 'pill-muted'}`}>
          {apk.hasEmbeddedTermuxBootstrap ? m.apkTermuxEmbedded : m.apkTermuxNotIncluded}
        </span>
      </div>
    </div>
  );
}

export function AndroidApkAuditCard({ open = true }: AndroidApkAuditCardProps = {}) {
  const { locale, m } = useI18n();
  const [loading, setLoading] = useState<boolean>(open);
  const [report, setReport] = useState<AndroidEdgeBuildReport | null>(null);
  const [refreshError, setRefreshError] = useState<string | null>(null);
  const requestSeqRef = useRef<number>(0);
  const activeControllerRef = useRef<AbortController | null>(null);

  const abortInFlight = useCallback(() => {
    if (activeControllerRef.current) {
      activeControllerRef.current.abort();
      activeControllerRef.current = null;
    }
  }, []);

  const refreshAudit = useCallback(async () => {
    const seq = ++requestSeqRef.current;
    abortInFlight();
    const ctrl = new AbortController();
    activeControllerRef.current = ctrl;
    setLoading(true);
    try {
      const result = await fetchLiveApkAuditReport(ctrl.signal, locale);
      if (seq !== requestSeqRef.current || ctrl.signal.aborted) return;
      if (result.ok) {
        setReport(result.report);
        setRefreshError(null);
      } else if (!result.aborted) {
        setRefreshError(result.error);
      }
    } finally {
      if (activeControllerRef.current === ctrl) {
        activeControllerRef.current = null;
      }
      if (seq === requestSeqRef.current) {
        setLoading(false);
      }
    }
  }, [abortInFlight, locale]);

  useEffect(() => {
    if (!open) {
      requestSeqRef.current += 1;
      abortInFlight();
      setLoading(false);
      return;
    }
    void refreshAudit();
    return () => {
      requestSeqRef.current += 1;
      abortInFlight();
    };
  }, [open, refreshAudit, abortInFlight]);

  const sampledTime = formatSampledAt(report?.sampledAt);
  const modelCounts = new Map<string, number>();
  if (report) {
    for (const dev of report.connectedDevices) {
      const normalized = dev.model?.trim();
      if (normalized) {
        modelCounts.set(normalized, (modelCounts.get(normalized) ?? 0) + 1);
      }
    }
  }

  return (
    <div className="gate-callout" style={{ backgroundColor: 'var(--bg-card)', gap: 12 }}>
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: 8 }}>
        <div style={{ display: 'flex', alignItems: 'center', flexWrap: 'wrap', gap: 8 }}>
          <span style={{ display: 'inline-flex', alignItems: 'center', gap: 7, fontWeight: 600, fontSize: 14.5 }}>
            <IconCompress size={15} />
            <span>{m.apkCardTitle}</span>
          </span>
          {sampledTime ? (
            <span className="muted-text tabular" style={{ fontSize: 12 }}>{m.apkSampledAt(sampledTime)}</span>
          ) : null}
          {report && refreshError ? (
            <span className="pill pill-muted">{m.apkCachedBadge}</span>
          ) : null}
        </div>
        <button type="button" className="btn btn-compact btn-subtle" disabled={loading} onClick={() => void refreshAudit()}>
          <IconRefresh size={13} />
          <span>{loading ? m.devReading : m.apkRefreshBtn}</span>
        </button>
      </div>

      {refreshError ? (
        <div
          role="alert"
          className="gate-callout gate-callout-danger"
          style={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: 10, padding: '10px 12px' }}
        >
          <span style={{ display: 'inline-flex', alignItems: 'center', gap: 7, fontSize: 12.5, color: 'var(--danger-ink)', fontWeight: 500 }}>
            <IconAlertFence size={15} />
            <span>
              {report
                ? m.apkRefreshFailedCached(refreshError)
                : m.apkLoadFailedRetry(refreshError)}
            </span>
          </span>
          <button
            type="button"
            className="btn btn-compact btn-danger"
            disabled={loading}
            onClick={() => void refreshAudit()}
          >
            {m.apkRetryBtn}
          </button>
        </div>
      ) : null}

      {!report ? (
        !refreshError ? (
          <div className="muted-text" style={{ fontSize: 12.5 }}>
            {loading ? m.apkLoadingStatus : m.apkDisconnectedHint}
          </div>
        ) : null
      ) : (
        <>
          <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>
            <code className="pill pill-indigo tabular">{report.applicationId} ({report.versionName} / {report.versionCode})</code>
            <span className={`pill ${report.built ? 'pill-ok' : 'pill-muted'}`}>
              {report.built ? m.apkBuiltBadge : m.apkNotBuiltBadge}
            </span>
            <span className={`pill ${report.embeddedTermuxBundled ? 'pill-ok' : 'pill-muted'}`}>
              {report.embeddedTermuxBundled ? m.apkTermuxDistroBundled : m.apkTermuxBootstrapPending}
            </span>
          </div>

          <div className="grid-2" style={{ gap: 10 }}>
            <AbiBreakdownTile label={m.apkArm64Label} apk={report.arm64Apk} m={m} />
            <AbiBreakdownTile label={m.apkX86Label} apk={report.x86_64Apk} m={m} />
          </div>

          {report.connectedDevices.length > 0 ? (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, padding: '0 2px' }}>
                <span className="muted-text" style={{ fontSize: 12, fontWeight: 500 }}>{m.apkConnectedUsbTitle}</span>
                <span className="muted-text tabular" style={{ fontSize: 12 }}>{m.apkDeviceCount(report.connectedDevices.length)}</span>
              </div>
              {report.connectedDevices.map((dev, index) => {
                const opaqueTag = formatOpaqueDeviceTag(dev.serial);
                const trimmedModel = dev.model?.trim() ?? '';
                const modelLabel = trimmedModel || m.apkUnknownModel;
                const showOpaqueTag = !trimmedModel || (modelCounts.get(trimmedModel) ?? 0) > 1;
                const adbBadge = describeAdbState(dev.state, m);
                const installBadge = describeInstallStatus(dev, m);
                return (
                  <div
                    key={`${opaqueTag}-${index}`}
                    className="stat-tile"
                    style={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: 8 }}
                  >
                    <span style={{ display: 'inline-flex', alignItems: 'center', flexWrap: 'wrap', gap: 6, fontSize: 13 }}>
                      <IconPhone size={13} />
                      <strong style={{ fontWeight: 600 }}>{modelLabel}</strong>
                      {showOpaqueTag ? (
                        <code className="pill tabular mono" style={{ fontWeight: 500 }}>{opaqueTag}</code>
                      ) : null}
                      {dev.androidRelease ? <span className="muted-text">Android {dev.androidRelease}</span> : null}
                      {adbBadge?.hint ? <span className="muted-text" style={{ fontSize: 12 }}>{adbBadge.hint}</span> : null}
                    </span>
                    <span style={{ display: 'inline-flex', alignItems: 'center', flexWrap: 'wrap', gap: 6 }}>
                      {adbBadge ? (
                        <span className={`pill ${adbBadge.toneClass}`}>{adbBadge.label}</span>
                      ) : null}
                      <span className={`pill ${installBadge.toneClass}`}>
                        {installBadge.label}
                      </span>
                    </span>
                  </div>
                );
              })}
            </div>
          ) : (
            <div className="muted-text" style={{ fontSize: 12 }}>{m.apkNoAdbDevices}</div>
          )}
        </>
      )}
    </div>
  );
}
