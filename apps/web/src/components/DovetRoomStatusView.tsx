/**
 * Dedicated empty and error status views for `DovetStage.tsx`.
 * Author: Tanner
 */
import type { ReactElement } from 'react';
import { IconDovet, IconRefresh, IconSliders } from './Icons';

export interface DovetRoomErrorBarProps {
  isEn: boolean;
  isStreamError: boolean;
  roomError: string | null;
  onRetry: () => void;
  onReconnect?: () => void;
  onOpenSettings: () => void;
}

export function DovetRoomErrorBar({
  isEn,
  isStreamError,
  roomError,
  onRetry,
  onReconnect,
  onOpenSettings,
}: DovetRoomErrorBarProps): ReactElement | null {
  if (!isStreamError && !roomError) return null;

  if (roomError) {
    return (
      <div className="dovet-stream-error-bar" role="alert">
        <div className="dovet-stream-error-copy">
          <strong>
            {isStreamError
              ? (isEn ? 'Dovet connection & room sync error' : 'Dovet 连接与房间同步异常')
              : (isEn ? 'Failed to refresh room messages' : '房间消息刷新失败')}
          </strong>
          <span>
            {roomError}
            {isEn
              ? ' — Showing loaded messages.'
              : '（当前保留已加载记录）'}
          </span>
        </div>
        <div className="dovet-stream-error-actions">
          <button type="button" className="dovet-act-btn is-primary" onClick={onRetry}>
            <IconRefresh size={13} />
            <span>{isEn ? 'Retry' : '重试'}</span>
          </button>
          {onReconnect ? (
            <button type="button" className="dovet-act-btn" onClick={onReconnect}>
              <IconRefresh size={13} />
              <span>{isEn ? 'Reconnect' : '重新连接'}</span>
            </button>
          ) : null}
          <button type="button" className="dovet-act-btn" onClick={onOpenSettings}>
            <IconSliders size={13} />
            <span>{isEn ? 'Dovet Settings' : 'Dovet 设置'}</span>
          </button>
        </div>
      </div>
    );
  }

  return (
    <div className="dovet-stream-error-bar" role="alert">
      <div className="dovet-stream-error-copy">
        <strong>{isEn ? 'Dovet connection interrupted' : 'Dovet 实时连接已中断'}</strong>
        <span>
          {isEn
            ? 'Showing loaded messages. Reconnect or check Dovet Settings.'
            : '当前保留已加载记录，可重新连接或检查 Dovet 设置。'}
        </span>
      </div>
      <div className="dovet-stream-error-actions">
        <button
          type="button"
          className="dovet-act-btn is-primary"
          onClick={() => onReconnect?.()}
        >
          <IconRefresh size={13} />
          <span>{isEn ? 'Reconnect' : '重新连接'}</span>
        </button>
        <button type="button" className="dovet-act-btn" onClick={onOpenSettings}>
          <IconSliders size={13} />
          <span>{isEn ? 'Dovet Settings' : 'Dovet 设置'}</span>
        </button>
      </div>
    </div>
  );
}

export interface DovetRoomStatusViewProps {
  isEn: boolean;
  activeRoom: string;
  search: string;
  isStreamError: boolean;
  roomError: string | null;
  hasRawMessages: boolean;
  onRetry: () => void;
  onReconnect?: () => void;
  onOpenSettings: () => void;
}

export function DovetRoomStatusView({
  isEn,
  activeRoom,
  search,
  isStreamError,
  roomError,
  hasRawMessages,
  onRetry,
  onReconnect,
  onOpenSettings,
}: DovetRoomStatusViewProps): ReactElement {
  if (!hasRawMessages && roomError) {
    return (
      <div className="dovet-empty dovet-empty-error" role="alert">
        <div className="dovet-empty-mark"><IconDovet size={26} /></div>
        <h3>
          {isStreamError
            ? (isEn ? 'Dovet Connection & Sync Error' : 'Dovet 连接与加载异常')
            : (isEn ? 'Failed to Load Room Messages' : '房间消息加载失败')}
        </h3>
        <p>{roomError}</p>
        <div className="dovet-empty-actions">
          <button type="button" className="dovet-act-btn is-primary" onClick={onRetry}>
            <IconRefresh size={13} />
            <span>{isEn ? 'Retry' : '重试'}</span>
          </button>
          {onReconnect ? (
            <button type="button" className="dovet-act-btn" onClick={onReconnect}>
              <IconRefresh size={13} />
              <span>{isEn ? 'Reconnect' : '重新连接'}</span>
            </button>
          ) : null}
          <button type="button" className="dovet-act-btn" onClick={onOpenSettings}>
            <IconSliders size={13} />
            <span>{isEn ? 'Dovet Settings' : 'Dovet 设置'}</span>
          </button>
        </div>
      </div>
    );
  }

  if (!hasRawMessages && isStreamError) {
    return (
      <div className="dovet-empty dovet-empty-error" role="alert">
        <div className="dovet-empty-mark"><IconDovet size={26} /></div>
        <h3>{isEn ? 'Dovet Connection Error' : 'Dovet 连接异常'}</h3>
        <p>
          {isEn
            ? 'Unable to connect to the Dovet relay or verify your auth code. Reconnect to retry, or open Dovet Settings.'
            : '无法连接 Dovet 中继或鉴权码校验失败。请点击重新连接重试，或打开 Dovet 设置检查地址与鉴权码。'}
        </p>
        <div className="dovet-empty-actions">
          <button
            type="button"
            className="dovet-act-btn is-primary"
            onClick={() => onReconnect?.()}
          >
            <IconRefresh size={13} />
            <span>{isEn ? 'Reconnect' : '重新连接'}</span>
          </button>
          <button type="button" className="dovet-act-btn" onClick={onOpenSettings}>
            <IconSliders size={13} />
            <span>{isEn ? 'Dovet Settings' : 'Dovet 设置'}</span>
          </button>
        </div>
      </div>
    );
  }

  return (
    <div className="dovet-empty">
      <div className="dovet-empty-mark"><IconDovet size={26} /></div>
      <h3>{search ? (isEn ? 'No matching items' : '未找到匹配记录') : (isEn ? 'Ready for Cross-Device Transfer' : '随时开始跨端互传')}</h3>
      <p>
        {activeRoom === 'osmat'
          ? (isEn
              ? 'Share screenshots or docs from your phone via Dovet -> Osmat, then pull them into any Osmat chat in one click.'
              : '在手机微信、相册或文件管理中点「分享 -> Dovet -> Osmat」，这里实时收到并可一键拉入 Osmat 对话分析。')
          : (isEn
              ? 'Drop files here, paste screenshots with Ctrl+V, or send concise text across your devices.'
              : '拖入文件、按 Ctrl+V 粘贴截图，或发送文本到当前频道，手机与电脑桌面端实时同步。')}
      </p>
    </div>
  );
}
