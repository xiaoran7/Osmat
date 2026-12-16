import { useState } from 'react';
import { checkClientRelease, clientVersion } from '../lib/clientRelease';

export function ClientUpdateRow({ isEn }: { isEn: boolean }) {
  const [status, setStatus] = useState<'idle' | 'checking' | 'failed' | 'current'>('idle');
  const [release, setRelease] = useState<Awaited<ReturnType<typeof checkClientRelease>>>();
  const check = async () => {
    setStatus('checking');
    try {
      const result = await checkClientRelease();
      setRelease(result.newer ? result : undefined);
      setStatus(result.newer ? 'idle' : 'current');
    } catch {
      setStatus('failed');
    }
  };
  const detail = release ? `${release.tag} · ${(release.size / 1048576).toFixed(1)} MB · ${release.url.endsWith('.zip') ? 'Windows x64' : 'Android'}`
    : status === 'current' ? (isEn ? 'Up to date' : '已是最新版本')
    : status === 'failed' ? (isEn ? 'Check failed. Try again later.' : '暂时无法检查，请稍后重试')
    : isEn ? 'Download updates from the official site' : '从官网下载更新包，手动安装';
  return (
    <div className="ht-row">
      <span className="ht-row-main">
        <span className="ht-row-title">Osmat v{clientVersion}</span>
        <span className="ht-row-detail" aria-live="polite">{detail}</span>
      </span>
      {release ? (
        <a className="btn btn-primary btn-compact" target="_blank" rel="noreferrer" href={release.url}>
          {isEn ? 'Download update' : '下载更新'}
        </a>
      ) : (
        <button type="button" className="btn btn-compact" disabled={status === 'checking'} onClick={check}>
          {status === 'checking' ? (isEn ? 'Checking…' : '检查中…') : (isEn ? 'Check for updates' : '检查更新')}
        </button>
      )}
    </div>
  );
}
