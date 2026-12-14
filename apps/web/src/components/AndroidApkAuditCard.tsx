/**
 * Osmat v2.1.1 — Android APK Real Build Inspector & Connected ADB Device Coexistence Card (Zero Hardcoded Baseline).
 * Author: Tanner
 */
import { useCallback, useEffect, useState } from 'react';
import type { AndroidEdgeBuildReport, ApkZipBreakdown } from '@osmat/protocol';
import { resolveHubApiUrl, withAndroidLoopbackAuth } from '../state/productApiClient';
import { IconCheck, IconCompress, IconHash, IconPhone, IconRefresh } from './Icons';

function unwrapApkReport(raw: unknown): AndroidEdgeBuildReport | null {
  if (!raw || typeof raw !== 'object') return null;
  const bag = raw as Record<string, unknown>;
  const c = (bag.report ?? bag.apkStatus ?? bag.status ?? bag.data ?? bag) as Partial<AndroidEdgeBuildReport>;
  return typeof c.applicationId === 'string' && Array.isArray(c.purifiedModules) ? (c as AndroidEdgeBuildReport) : null;
}

async function fetchLiveApkAuditReport(): Promise<AndroidEdgeBuildReport | null> {
  const ctrl = new AbortController();
  const timer = window.setTimeout(() => ctrl.abort(), 2_400);
  try {
    const apkUrl = resolveHubApiUrl('/v1/mobile/apk-status');
    const res = await fetch(apkUrl, withAndroidLoopbackAuth(apkUrl, { signal: ctrl.signal }));
    if (res.ok && (res.headers.get('content-type') ?? '').toLowerCase().includes('application/json')) {
      return unwrapApkReport(await res.json());
    }
  } catch {
    // Offline or unreachable
  } finally {
    window.clearTimeout(timer);
  }
  return null;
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

export function AndroidApkAuditCard() {
  const [loading, setLoading] = useState<boolean>(true);
  const [report, setReport] = useState<AndroidEdgeBuildReport | null>(null);

  const refreshAudit = useCallback(async () => {
    setLoading(true);
    try {
      setReport(await fetchLiveApkAuditReport());
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void refreshAudit();
  }, [refreshAudit]);

  return (
    <div className="gate-callout" style={{ backgroundColor: 'var(--bg-card)', gap: 12 }}>
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: 8 }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 7, fontWeight: 600, fontSize: 14.5 }}>
          <IconCompress size={15} />
          <span>Android 安装包与在线设备核验</span>
        </div>
        <button type="button" className="btn btn-compact btn-subtle" disabled={loading} onClick={() => void refreshAudit()}>
          <IconRefresh size={13} />
          <span>{loading ? '读取中…' : '刷新'}</span>
        </button>
      </div>

      {!report ? (
        <div className="muted-text" style={{ fontSize: 12.5 }}>
          未连接本机服务，连接后自动读取已构建 APK 体积、SHA-256 校验和与 USB 连接设备。
        </div>
      ) : (
        <>
          <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>
            <code className="pill pill-indigo">{report.applicationId} ({report.versionName} / {report.versionCode})</code>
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
              {report.connectedDevices.map((dev) => (
                <div key={dev.serial} className="stat-tile" style={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: 8 }}>
                  <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: 13 }}>
                    <IconPhone size={13} />
                    <strong>{dev.model ?? dev.serial}</strong>
                    {dev.androidRelease ? <span className="muted-text">Android {dev.androidRelease}</span> : null}
                  </span>
                  <span className={`pill ${dev.osmatInstalled ? 'pill-ok' : ''}`}>
                    {dev.osmatInstalled ? '已安装 Osmat' : '未安装'}
                  </span>
                </div>
              ))}
            </div>
          ) : (
            <div className="muted-text" style={{ fontSize: 12 }}>当前未检测到已连接的 ADB 设备。</div>
          )}
        </>
      )}
    </div>
  );
}
