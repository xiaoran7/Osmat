/**
 * Osmat v2.1.1 — Android APK Real Build Inspector & Connected ADB Device Coexistence Card (Zero Hardcoded Baseline).
 * Author: Tanner
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import type { AndroidEdgeBuildReport, ApkZipBreakdown, ConnectedAdbDeviceInfo } from '@osmat/protocol';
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

function describeAdbState(state: string): { label: string; toneClass: string; hint?: string } | null {
  if (state === 'device') return null;
  if (state === 'unauthorized') {
    return { label: '未授权 USB 调试', toneClass: 'pill-warn', hint: '请在手机上允许 USB 调试' };
  }
  if (state === 'offline') {
    return { label: 'ADB 离线', toneClass: 'pill-danger' };
  }
  return { label: `ADB ${state}`, toneClass: 'pill-warn' };
}

function describeInstallStatus(dev: ConnectedAdbDeviceInfo): { label: string; toneClass: string } {
  if (dev.state !== 'device' || dev.osmatInstalled === undefined) {
    return { label: '安装状态未知', toneClass: 'pill-muted' };
  }
  return dev.osmatInstalled
    ? { label: '已安装 Osmat', toneClass: 'pill-ok' }
    : { label: '未安装', toneClass: '' };
}

export async function fetchLiveApkAuditReport(signal?: AbortSignal): Promise<ApkAuditFetchResult> {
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
      return { ok: false, aborted: false, error: `本机服务返回 ${res.status}` };
    }
    const ct = (res.headers.get('content-type') ?? '').toLowerCase();
    if (!ct.includes('application/json')) {
      return { ok: false, aborted: false, error: '本机服务返回非 JSON 响应' };
    }
    const report = unwrapApkReport(await res.json());
    if (!report) {
      return { ok: false, aborted: false, error: '本机服务返回无效诊断数据' };
    }
    return { ok: true, report };
  } catch (err) {
    if (signal?.aborted) return { ok: false, aborted: true };
    if (timedOut || (err instanceof Error && err.name === 'AbortError')) {
      return { ok: false, aborted: false, error: '请求超时' };
    }
    return { ok: false, aborted: false, error: '无法连接本机服务' };
  } finally {
    globalThis.clearTimeout(timer);
    signal?.removeEventListener('abort', onParentAbort);
  }
}

function AbiBreakdownTile({ label, apk }: { label: string; apk?: ApkZipBreakdown }) {
  if (!apk) {
    return (
      <div className="stat-tile" style={{ gap: 6 }}>
        <strong style={{ fontSize: 13.5 }}>{label}</strong>
        <span className="muted-text" style={{ fontSize: 12.5 }}>尚未读取到该架构构建产物。</span>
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
        <span className="pill tabular">DEX {apk.dexCount} · Web 资源 {apk.webAssetCount} 项</span>
        <span className={`pill ${apk.hasEmbeddedTermuxBootstrap ? 'pill-ok' : 'pill-muted'}`}>
          {apk.hasEmbeddedTermuxBootstrap ? '已内置 Termux' : '未含 Termux 压缩包'}
        </span>
      </div>
    </div>
  );
}

export function AndroidApkAuditCard({ open = true }: AndroidApkAuditCardProps = {}) {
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
      const result = await fetchLiveApkAuditReport(ctrl.signal);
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
  }, [abortInFlight]);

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
            <span>Android 安装包与在线设备核验</span>
          </span>
          {sampledTime ? (
            <span className="muted-text tabular" style={{ fontSize: 12 }}>采样时间 {sampledTime}</span>
          ) : null}
          {report && refreshError ? (
            <span className="pill pill-muted">已缓存</span>
          ) : null}
        </div>
        <button type="button" className="btn btn-compact btn-subtle" disabled={loading} onClick={() => void refreshAudit()}>
          <IconRefresh size={13} />
          <span>{loading ? '读取中…' : '刷新'}</span>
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
                ? `刷新失败（${refreshError}），当前显示上次采样结果`
                : `读取失败（${refreshError}），连接本机服务后可重试读取`}
            </span>
          </span>
          <button
            type="button"
            className="btn btn-compact btn-danger"
            disabled={loading}
            onClick={() => void refreshAudit()}
          >
            重试
          </button>
        </div>
      ) : null}

      {!report ? (
        !refreshError ? (
          <div className="muted-text" style={{ fontSize: 12.5 }}>
            {loading
              ? '正在读取本机安装包与 USB 设备状态…'
              : '未连接本机服务，连接后自动读取已构建 APK 体积、SHA-256 校验和与 USB 连接设备。'}
          </div>
        ) : null
      ) : (
        <>
          <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>
            <code className="pill pill-indigo tabular">{report.applicationId} ({report.versionName} / {report.versionCode})</code>
            <span className={`pill ${report.built ? 'pill-ok' : 'pill-muted'}`}>
              {report.built ? '已检测到构建产物（体积不限）' : '尚未构建 APK'}
            </span>
            <span className={`pill ${report.embeddedTermuxBundled ? 'pill-ok' : 'pill-muted'}`}>
              {report.embeddedTermuxBundled ? '已内置 Termux 发行版' : '待打入 Termux Bootstrap'}
            </span>
          </div>

          <div className="grid-2" style={{ gap: 10 }}>
            <AbiBreakdownTile label="arm64-v8a 真机包" apk={report.arm64Apk} />
            <AbiBreakdownTile label="x86_64 模拟器包" apk={report.x86_64Apk} />
          </div>

          {report.connectedDevices.length > 0 ? (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, padding: '0 2px' }}>
                <span className="muted-text" style={{ fontSize: 12, fontWeight: 500 }}>已连接 USB 设备</span>
                <span className="muted-text tabular" style={{ fontSize: 12 }}>{report.connectedDevices.length} 台设备</span>
              </div>
              {report.connectedDevices.map((dev, index) => {
                const opaqueTag = formatOpaqueDeviceTag(dev.serial);
                const trimmedModel = dev.model?.trim() ?? '';
                const modelLabel = trimmedModel || '未识别型号';
                const showOpaqueTag = !trimmedModel || (modelCounts.get(trimmedModel) ?? 0) > 1;
                const adbBadge = describeAdbState(dev.state);
                const installBadge = describeInstallStatus(dev);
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
            <div className="muted-text" style={{ fontSize: 12 }}>当前未检测到已连接的 ADB 设备。</div>
          )}
        </>
      )}
    </div>
  );
}
