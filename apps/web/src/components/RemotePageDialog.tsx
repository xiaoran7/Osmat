import { useEffect, useRef, useState } from 'react';
import { useI18n } from '../i18n/messages';
import { openRunnerLocalPage, writeRunnerDesktopClipboard } from '../lib/remoteDesktopClient';
import { IconCopy, IconMonitor } from './Icons';
import { copyTextUniversal } from './MarkdownCodeAndBlocks';
import { ModalDialog } from './Primitives';

export function RemotePageDialog({ url, runnerId, deviceName, online, onView, onClose }: {
  url: string;
  runnerId: string;
  deviceName: string;
  online: boolean;
  onView?: () => void;
  onClose: () => void;
}) {
  const isEn = useI18n().locale === 'en';
  const [status, setStatus] = useState('');
  const [busy, setBusy] = useState(false);
  const [useClipboard, setUseClipboard] = useState(false);
  const request = useRef<AbortController | null>(null);
  useEffect(() => () => request.current?.abort(), []);

  const open = async () => {
    const controller = new AbortController();
    request.current = controller;
    setBusy(true);
    const result = useClipboard
      ? await writeRunnerDesktopClipboard(runnerId, url, controller.signal)
      : await openRunnerLocalPage(runnerId, url, controller.signal);
    if (controller.signal.aborted) return;
    setBusy(false);
    if (result.ok && result.data && ('opened' in result.data ? result.data.opened : result.data.written)) {
      onClose();
      onView?.();
    } else if (result.offline) {
      setStatus(isEn ? 'The computer is offline.' : '电脑已离线');
    } else if (result.status === 403) {
      setStatus(isEn ? 'You don’t have permission to control this computer.' : '你没有这台电脑的远控权限');
    } else if (!useClipboard) {
      setUseClipboard(true);
      setStatus(isEn ? 'Copy the address and paste it in the computer’s browser.' : '未能直接打开。复制后，在电脑浏览器中粘贴。');
    } else {
      setStatus(isEn ? 'Couldn’t copy to the computer.' : '未能复制到电脑，请检查连接');
    }
  };

  return (
    <ModalDialog open onClose={onClose} titleId="session-link-heading"
      title={isEn ? 'Local page on another computer' : '电脑上的本地网页'}>
      <div className="session-link-detail">
        <span><IconMonitor size={16} />{deviceName}{!online && (isEn ? ' · Offline' : ' · 离线')}</span>
        <div dir="ltr">{url}</div>
      </div>
      <div className="session-link-actions">
        <button type="button" className="btn btn-subtle" disabled={busy} onClick={async () => {
          const copied = await copyTextUniversal(url);
          setStatus(copied ? (isEn ? 'Copied to this device' : '已复制到本机') : (isEn ? 'Select the address to copy it.' : '请选中地址手动复制'));
        }}><IconCopy size={15} />{isEn ? 'Copy here' : '复制到本机'}</button>
        <button type="button" className="btn btn-primary" disabled={!online || busy} onClick={open}>
          {busy ? (isEn ? 'Connecting…' : '正在连接…') : useClipboard
            ? (isEn ? 'Copy to computer' : '复制到电脑') : (isEn ? 'Open on computer' : '在电脑打开')}
          {!busy && onView && (isEn ? ' & view' : '并查看')}
        </button>
      </div>
      {status && <div role="status" className="muted-text">{status}</div>}
    </ModalDialog>
  );
}
