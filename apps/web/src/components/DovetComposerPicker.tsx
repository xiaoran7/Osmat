/**
 * Osmat v2.5.2 — Inline Composer Dovet Inbox Picker (`DovetComposerPicker.tsx`).
 * Mounted inside Composer `+` menu so users can pull phone screenshots/files or text from Dovet
 * directly into the current chat prompt in 1 click without leaving the conversation.
 * Author: Tanner
 */
import { useEffect, useState } from 'react';
import type { DovetMessageItem } from '@osmat/protocol';
import { useI18n } from '../i18n/messages';
import type { DovetPluginStore } from '../state/useDovetPluginStore';
import type { OsmatProductStore } from '../types/product';
import { IconChevronRight, IconDovet, IconRefresh } from './Icons';

export interface DovetComposerPickerProps {
  store: OsmatProductStore;
  dovetPlugin: DovetPluginStore;
  onBack: () => void;
  onClose: () => void;
  onOpenDovetStage?: () => void;
}

function fmtSize(bytes = 0): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export function DovetComposerPicker({
  store,
  dovetPlugin,
  onBack,
  onClose,
  onOpenDovetStage,
}: DovetComposerPickerProps) {
  const { locale, t } = useI18n();
  const isEn = locale === 'en';
  const [room, setRoom] = useState<string>('osmat');
  const [pullingId, setPullingId] = useState<string | null>(null);
  const messageKey = (item: DovetMessageItem) => `${dovetPlugin.serviceRevision}:${item.room}:${item.id}`;

  useEffect(() => {
    void dovetPlugin.refreshRoom(room, { silent: true });
  }, [room, dovetPlugin.refreshRoom]);

  const items = (dovetPlugin.roomPages.get(room)?.items ?? []).slice(-8).reverse();

  const handlePick = async (item: DovetMessageItem) => {
    if (item.type === 'text') {
      store.addQuote(`Dovet · ${item.senderName || item.sender}`, (item.text ?? '').slice(0, 800));
      onClose();
      return;
    }
    const itemKey = messageKey(item);
    setPullingId(itemKey);
    try {
      const pulled = await dovetPlugin.pullMessageToWorkspace({
        messageId: item.id,
        room: item.room,
        workspacePath: store.selectedWorkspacePath || undefined,
      });
      if (!pulled) return;
      const preview = pulled.textPreview ? `\n\n预览:\n${pulled.textPreview.slice(0, 600)}` : '';
      store.addQuote(
        `Dovet 文件 · ${pulled.fileName}`,
        `已从 Dovet 拉取到工作区: ${pulled.relativePath} (${fmtSize(pulled.bytesWritten)})${preview}`,
      );
      store.pushToast(
        isEn
          ? `Pulled ${pulled.fileName} into ${pulled.relativePath}`
          : `已将「${pulled.fileName}」拉入工作区 ${pulled.relativePath}`,
      );
      onClose();
    } finally {
      setPullingId((cur) => (cur === itemKey ? null : cur));
    }
  };

  return (
    <div className="composer-ws-browser dovet-picker">
      <div className="composer-ws-head">
        <strong>{isEn ? 'Pick from Dovet Inbox' : '从 Dovet 收件箱选取'}</strong>
        <div style={{ display: 'flex', alignItems: 'center', gap: 4 }}>
          <button
            type="button"
            className="remote-card-mini-copy"
            title={isEn ? 'Refresh' : '刷新'}
            onClick={() => void dovetPlugin.refreshRoom(room)}
          >
            <IconRefresh size={12} />
          </button>
          <button type="button" className="remote-card-mini-copy" onClick={onBack}>
            <span>{t.backToList}</span>
          </button>
        </div>
      </div>

      <div className="dovet-picker-rooms">
        <button
          type="button"
          className={`dovet-picker-tab${room === 'osmat' ? ' active' : ''}`}
          onClick={() => setRoom('osmat')}
        >
          <span>Osmat</span>
        </button>
        <button
          type="button"
          className={`dovet-picker-tab${room === '' ? ' active' : ''}`}
          onClick={() => setRoom('')}
        >
          <span>{isEn ? 'Device Pair' : '设备互传'}</span>
        </button>
      </div>

      <div className="composer-ws-list">
        {items.length === 0 ? (
          <div className="dovet-picker-empty">
            {isEn ? 'No recent items in this channel yet.' : '该频道暂无最近文件或文本。'}
          </div>
        ) : (
          items.map((item) => {
            const itemKey = messageKey(item);
            const busy = pullingId === itemKey;
            return (
              <button
                key={itemKey}
                type="button"
                className="composer-ws-item"
                disabled={busy}
                onClick={() => void handlePick(item)}
              >
                <span className="composer-ws-item-main">
                  <strong>
                    {busy
                      ? (isEn ? 'Pulling into workspace…' : '正在拉入工作区…')
                      : item.type === 'file'
                        ? (item.name || `file-${item.id}`)
                        : (item.text || '').slice(0, 48)}
                  </strong>
                  <small>
                    {item.senderName || item.sender}
                    {item.type === 'file' ? ` · ${fmtSize(item.size)}` : ` · ${isEn ? 'Text' : '文本'}`}
                    {item.meta?.summary ? ` · ${item.meta.summary}` : ''}
                  </small>
                </span>
                <IconChevronRight size={14} />
              </button>
            );
          })
        )}
      </div>

      {onOpenDovetStage ? (
        <button
          type="button"
          className="dovet-picker-footer-btn"
          onClick={() => {
            onClose();
            onOpenDovetStage();
          }}
        >
          <IconDovet size={14} />
          <span>{isEn ? 'Open Full Dovet Workspace' : '打开完整 Dovet 互传工作台'}</span>
        </button>
      ) : null}
    </div>
  );
}
