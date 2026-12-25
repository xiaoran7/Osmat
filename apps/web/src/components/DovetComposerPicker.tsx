/**
 * Osmat v2.5.2 — Inline Composer Dovet Inbox Picker (`DovetComposerPicker.tsx`).
 * Mounted inside Composer `+` menu so users can pull phone screenshots/files or text from Dovet
 * directly into the current chat prompt in 1 click without leaving the conversation.
 * Author: Tanner
 */
import { useEffect, useId, useState, type KeyboardEvent as ReactKeyboardEvent } from 'react';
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

const PICKER_ROOMS: ReadonlyArray<{ id: string; key: string; zh: string; en: string }> = [
  { id: 'osmat', key: 'osmat', zh: 'Osmat', en: 'Osmat' },
  { id: '', key: 'pair', zh: '设备互传', en: 'Device Pair' },
];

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
  const pickerId = useId().replace(/:/g, '');
  const [room, setRoom] = useState<string>('osmat');
  const [pullingId, setPullingId] = useState<string | null>(null);
  const messageKey = (item: DovetMessageItem) => `${dovetPlugin.serviceRevision}:${item.room}:${item.id}`;
  const tabId = (key: string) => `${pickerId}-tab-${key}`;
  const panelId = `${pickerId}-panel`;
  const activeRoomIdx = PICKER_ROOMS.findIndex((item) => item.id === room);
  const rovingRoomIdx = activeRoomIdx >= 0 ? activeRoomIdx : 0;
  const activeTabId = tabId(PICKER_ROOMS[rovingRoomIdx]!.key);

  const handleRoomKeyDown = (idx: number, e: ReactKeyboardEvent<HTMLButtonElement>) => {
    let nextIdx = -1;
    if (e.key === 'ArrowRight') nextIdx = (idx + 1) % PICKER_ROOMS.length;
    else if (e.key === 'ArrowLeft') nextIdx = (idx - 1 + PICKER_ROOMS.length) % PICKER_ROOMS.length;
    else if (e.key === 'Home') nextIdx = 0;
    else if (e.key === 'End') nextIdx = PICKER_ROOMS.length - 1;
    if (nextIdx < 0) return;
    const next = PICKER_ROOMS[nextIdx];
    if (next) {
      e.preventDefault();
      setRoom(next.id);
      document.getElementById(tabId(next.key))?.focus();
    }
  };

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

      <div className="dovet-picker-rooms" role="tablist" aria-label={isEn ? 'Dovet channels' : 'Dovet 频道'}>
        {PICKER_ROOMS.map((item, idx) => {
          const selected = room === item.id;
          return (
            <button
              key={item.key}
              id={tabId(item.key)}
              type="button"
              role="tab"
              aria-selected={selected}
              aria-controls={panelId}
              tabIndex={idx === rovingRoomIdx ? 0 : -1}
              className={`dovet-picker-tab${selected ? ' active' : ''}`}
              onClick={() => setRoom(item.id)}
              onKeyDown={(e) => handleRoomKeyDown(idx, e)}
            >
              <span>{isEn ? item.en : item.zh}</span>
            </button>
          );
        })}
      </div>

      <div id={panelId} role="tabpanel" aria-labelledby={activeTabId} className="composer-ws-list">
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
