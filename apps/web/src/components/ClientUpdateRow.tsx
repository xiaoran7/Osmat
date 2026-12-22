import { useEffect, useRef, useState } from 'react';
import {
  checkClientRelease,
  ClientReleaseError,
  type ClientReleaseErrorCode,
  type ClientReleaseInfo,
  clientVersion,
  RELEASE_TARGET_LABELS,
} from '../lib/clientRelease';

const ERROR_MESSAGES: Record<ClientReleaseErrorCode, { en: string; zh: string }> = {
  network_offline: {
    en: 'Offline. Reconnect to the network and retry.',
    zh: '当前离线，请检查网络连接后重试',
  },
  request_timeout: {
    en: 'Update check timed out (12s). Check network and retry.',
    zh: '检查更新超时（12秒），请检查网络后重试',
  },
  request_aborted: {
    en: 'Update check canceled.',
    zh: '已取消检查更新',
  },
  unsupported_target: {
    en: 'No official installer for this platform or ABI.',
    zh: '当前平台或 ABI 暂无官方安装包',
  },
  invalid_release_base: {
    en: 'Invalid update URL configuration. Contact maintainer.',
    zh: '更新源地址配置无效，请联系维护者',
  },
  release_unavailable: {
    en: 'Update server unavailable. Try again later.',
    zh: '更新服务暂不可用，请稍后重试',
  },
  invalid_manifest: {
    en: 'Corrupted update manifest. Try again later.',
    zh: '更新清单损坏，请稍后重试',
  },
  invalid_version: {
    en: 'Invalid release version in manifest. Try again later.',
    zh: '更新清单版本号无效，请稍后重试',
  },
  invalid_installed_version: {
    en: 'Current app version is invalid. Reinstall official build.',
    zh: '当前版本格式异常，请重新安装官方包',
  },
  invalid_asset: {
    en: 'Installer package missing or checksum invalid.',
    zh: '当前平台安装包缺失或校验信息无效',
  },
};

export function formatClientReleaseError(error: unknown, isEn: boolean): string {
  if (error instanceof ClientReleaseError) {
    const copy = ERROR_MESSAGES[error.code];
    return isEn ? copy.en : copy.zh;
  }
  return isEn ? 'Check failed. Try again later.' : '暂时无法检查，请稍后重试';
}

export function ClientUpdateRow({ isEn }: { isEn: boolean }) {
  const [status, setStatus] = useState<'idle' | 'checking' | 'failed' | 'current'>('idle');
  const [release, setRelease] = useState<ClientReleaseInfo>();
  const [errorCode, setErrorCode] = useState<ClientReleaseErrorCode | 'unknown' | null>(null);
  const controllerRef = useRef<AbortController | null>(null);

  useEffect(() => () => {
    controllerRef.current?.abort();
    controllerRef.current = null;
  }, []);

  const check = async () => {
    controllerRef.current?.abort();
    const controller = new AbortController();
    controllerRef.current = controller;
    setStatus('checking');
    setErrorCode(null);
    try {
      const result = await checkClientRelease({ signal: controller.signal });
      if (controllerRef.current !== controller) return;
      setRelease(result.newer ? result : undefined);
      setStatus(result.newer ? 'idle' : 'current');
    } catch (err) {
      if (controllerRef.current !== controller) return;
      if (err instanceof ClientReleaseError && err.code === 'request_aborted') return;
      setRelease(undefined);
      setErrorCode(err instanceof ClientReleaseError ? err.code : 'unknown');
      setStatus('failed');
    } finally {
      if (controllerRef.current === controller) {
        controllerRef.current = null;
      }
    }
  };

  const detail = status === 'failed'
    ? (errorCode && errorCode !== 'unknown'
      ? (isEn ? ERROR_MESSAGES[errorCode].en : ERROR_MESSAGES[errorCode].zh)
      : (isEn ? 'Check failed. Try again later.' : '暂时无法检查，请稍后重试'))
    : release
      ? `${release.tag} · ${(release.size / 1048576).toFixed(1)} MB · ${RELEASE_TARGET_LABELS[release.target]}`
      : status === 'current'
        ? (isEn ? 'Up to date' : '已是最新版本')
        : isEn
          ? 'Download updates from the official site'
          : '从官网下载更新包，手动安装';

  return (
    <div className="ht-row ht-row-wrap">
      <span className="ht-row-main">
        <span className="ht-row-title">Osmat v{clientVersion}</span>
        <span className="ht-row-detail" aria-live="polite" title={detail}>{detail}</span>
      </span>
      <span className="ht-row-end">
        {release ? (
          <>
            <a className="btn btn-primary btn-compact" target="_blank" rel="noreferrer" href={release.url}>
              {isEn ? 'Download update' : '下载更新'}
            </a>
            <button type="button" className="btn btn-compact" disabled={status === 'checking'} onClick={check}>
              {status === 'checking' ? (isEn ? 'Checking…' : '检查中…') : (isEn ? 'Recheck' : '重新检查')}
            </button>
          </>
        ) : (
          <button type="button" className="btn btn-compact" disabled={status === 'checking'} onClick={check}>
            {status === 'checking' ? (isEn ? 'Checking…' : '检查中…') : (isEn ? 'Check for updates' : '检查更新')}
          </button>
        )}
      </span>
    </div>
  );
}
