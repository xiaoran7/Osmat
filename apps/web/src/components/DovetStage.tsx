/**
 * Osmat v2.5.2 — First-Class Built-in Dovet Cross-Device Transfer Stage (`DovetStage.tsx`).
 * - Multi-room channel rail (`设备互传`, `Osmat`, custom / multi-agent meeting rooms) with live unread counts.
 * - Drag-and-drop upload, Ctrl+V image/file paste, inline search, image lightbox, and 1-click "Pull to Chat" bridge.
 * Author: Tanner
 */
import {
  memo,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ClipboardEvent as ReactClipboardEvent,
  type DragEvent as ReactDragEvent,
  type FormEvent,
  type KeyboardEvent as ReactKeyboardEvent,
} from 'react';
import '../styles/dovet-stage.css';
import '../styles/dovet-overlays.css';
import type { DovetMessageItem } from '@osmat/protocol';
import { useI18n } from '../i18n/messages';
import { useOsmatChatViewportStage } from '../utils/useChatViewportStage';
import { buildDovetFileProxyUrl } from '../lib/dovetPluginClient';
import { reconcileDovetDeleteRoomModal, reconcileDovetMessageModal } from '../state/dovetReconcile';
import type { DovetPluginStore } from '../state/useDovetPluginStore';
import type { OsmatProductStore } from '../types/product';
import { copyTextUniversal } from './MarkdownView';
import { DovetRoomErrorBar, DovetRoomStatusView } from './DovetRoomStatusView';
import { DovetConfirmDialog, DovetCreateChannelDialog, DovetLightboxDialog } from './DovetStageModals';
import {
  enqueueDovetUploadBatch,
  MAX_QUEUED_UPLOAD_FILES_PER_ROOM,
  mergeFailedFilesForRoom,
  shiftDovetUploadBatch,
  type DovetQueuedUploadBatch,
} from './dovetStageUploadQueue';
import {
  IconArrowUp,
  IconCheck,
  IconClose,
  IconCopy,
  IconDovet,
  IconDownload,
  IconFolder,
  IconPlus,
  IconRefresh,
  IconSearch,
  IconSliders,
  IconSpark,
  IconTrash,
} from './Icons';

export interface DovetStageProps {
  store: OsmatProductStore;
  dovetPlugin: DovetPluginStore;
  isMobile: boolean;
  onOpenSettings: () => void;
  onBringToChat: (quoteLabel: string, quoteText: string, promptHint?: string) => void;
}

const IMAGE_EXT_RE = /\.(?:png|jpe?g|webp|gif|avif|bmp|ico)$/i;

function formatBytes(bytes = 0): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

function formatUnixTime(sec: number): string {
  const d = new Date(sec * 1000);
  if (Number.isNaN(d.getTime())) return '';
  const now = new Date();
  const sameDay =
    d.getFullYear() === now.getFullYear() &&
    d.getMonth() === now.getMonth() &&
    d.getDate() === now.getDate();
  const hh = String(d.getHours()).padStart(2, '0');
  const mm = String(d.getMinutes()).padStart(2, '0');
  if (sameDay) return `${hh}:${mm}`;
  return `${d.getMonth() + 1}/${d.getDate()} ${hh}:${mm}`;
}

function resolveSenderLabel(item: DovetMessageItem, isEn: boolean): string {
  if (item.senderName?.trim()) return item.senderName.trim();
  const s = item.sender.toLowerCase();
  if (s === 'osmat') return 'Osma';
  if (s === 'phone') return isEn ? 'Phone' : '手机';
  if (s === 'pc') return isEn ? 'PC' : '电脑';
  if (s === 'agy') return 'Antigravity';
  if (s === 'claude') return 'Claude';
  if (s === 'codex') return 'Codex';
  return item.sender;
}

export function formatDovetPulledFileQuote(
  pulled: { fileName: string; relativePath: string; bytesWritten: number; textPreview?: string },
  isEn: boolean,
): { label: string; body: string } {
  const previewBlock = pulled.textPreview
    ? isEn
      ? `\n\nPreview snippet:\n${pulled.textPreview.slice(0, 800)}`
      : `\n\n预览片段:\n${pulled.textPreview.slice(0, 800)}`
    : '';
  const body = isEn
    ? `File pulled from Dovet to workspace: ${pulled.relativePath} (${formatBytes(pulled.bytesWritten)})${previewBlock}`
    : `文件已从 Dovet 拉取到工作区: ${pulled.relativePath} (${formatBytes(pulled.bytesWritten)})${previewBlock}`;
  return {
    label: isEn ? `Dovet File · ${pulled.fileName}` : `Dovet 文件 · ${pulled.fileName}`,
    body,
  };
}

function resolveSenderTone(sender: string): string {
  const s = sender.toLowerCase();
  if (s === 'osmat') return 'osmanthus';
  if (s === 'phone') return 'blue';
  if (s === 'pc') return 'emerald';
  if (s === 'agy' || s === 'claude' || s === 'codex') return 'violet';
  return 'slate';
}

export const DovetStage = memo(function DovetStage({
  store,
  dovetPlugin,
  isMobile,
  onOpenSettings,
  onBringToChat,
}: DovetStageProps) {
  const { locale } = useI18n();
  const isEn = locale === 'en';

  const [drafts, setDrafts] = useState(() => new Map<string, string>());
  const [failedFilesByRoom, setFailedFilesByRoom] = useState(() => new Map<string, File[]>());
  const [submission, setSubmission] = useState(0);
  const [search, setSearch] = useState('');
  const [dragging, setDragging] = useState(false);
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [pullingId, setPullingId] = useState<string | null>(null);
  const messageKey = useCallback(
    (item: DovetMessageItem) => `${dovetPlugin.serviceRevision}:${item.room}:${item.id}`,
    [dovetPlugin.serviceRevision],
  );
  const [createOpen, setCreateOpen] = useState(false);
  const [lightboxItem, setLightboxItem] = useState<DovetMessageItem | null>(null);
  const [confirmDeleteRoom, setConfirmDeleteRoom] = useState<string | null>(null);
  const [confirmRevokeItem, setConfirmRevokeItem] = useState<DovetMessageItem | null>(null);

  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const streamRef = useRef<HTMLDivElement | null>(null);
  const getScrollHost = useCallback(() => streamRef.current, []);
  const lastCompEndRef = useRef<number | null>(null);
  const textSubmittingRef = useRef(false);
  const mountedRef = useRef(true);
  const uploadQueuesRef = useRef(new Map<string, DovetQueuedUploadBatch[]>());
  const activeUploadRoomsRef = useRef(new Set<string>());

  const activeRoom = dovetPlugin.activeRoom;
  const activeRoomRef = useRef(activeRoom);
  activeRoomRef.current = activeRoom;
  const serviceRevisionRef = useRef(dovetPlugin.serviceRevision);
  serviceRevisionRef.current = dovetPlugin.serviceRevision;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      uploadQueuesRef.current.clear();
      activeUploadRoomsRef.current.clear();
    };
  }, []);
  const draft = drafts.get(activeRoom) ?? '';
  const failedFiles = failedFilesByRoom.get(activeRoom) ?? [];
  const activeChannel = useMemo(
    () => dovetPlugin.channels.find((c) => c.room === activeRoom) ?? dovetPlugin.channels[0],
    [dovetPlugin.channels, activeRoom],
  );
  const page = dovetPlugin.roomPages.get(activeRoom);
  const rawMessages = page?.items ?? [];
  const hasMore = page?.hasMore;
  const roomError = dovetPlugin.roomErrors?.get(activeRoom) ?? null;
  const loadingOlder = Boolean(dovetPlugin.loadingOlderRooms?.has(activeRoom));
  const prevModalRevisionRef = useRef(dovetPlugin.serviceRevision);

  useEffect(() => {
    const revisionChanged = prevModalRevisionRef.current !== dovetPlugin.serviceRevision;
    prevModalRevisionRef.current = dovetPlugin.serviceRevision;
    setConfirmRevokeItem((cur) => reconcileDovetMessageModal(cur, rawMessages, activeRoom, revisionChanged));
    setLightboxItem((cur) => reconcileDovetMessageModal(cur, rawMessages, activeRoom, revisionChanged));
    setConfirmDeleteRoom((cur) => reconcileDovetDeleteRoomModal(cur, dovetPlugin.channels, revisionChanged));
  }, [rawMessages, dovetPlugin.channels, activeRoom, dovetPlugin.serviceRevision]);

  const messages = useMemo(() => {
    const q = search.trim().toLowerCase();
    if (!q) return rawMessages;
    return rawMessages.filter((m) => {
      const hay = [
        m.text ?? '',
        m.name ?? '',
        m.sender,
        m.senderName ?? '',
        m.meta?.summary ?? '',
        m.meta?.workspace ?? '',
      ]
        .join(' ')
        .toLowerCase();
      return hay.includes(q);
    });
  }, [rawMessages, search]);

  // At scrollTop 0 the browser doesn't anchor the first card when prepending a page.
  const firstCard = useRef<{ node: HTMLElement; offset: number } | null>(null);
  useLayoutEffect(() => {
    const host = streamRef.current;
    const previous = firstCard.current;
    const node = host?.querySelector<HTMLElement>('.dovet-msg-card');
    if (host && !host.scrollTop && previous?.node.isConnected && previous.node !== node) {
      host.scrollTop = previous.node.offsetTop - previous.offset;
    }
    firstCard.current = node ? { node, offset: node.offsetTop } : null;
  }, [activeRoom, messages[0]?.id, hasMore]);

  const { keepHistoryPosition } = useOsmatChatViewportStage({
    getScrollHost, sessionScopeKey: dovetPlugin.roomScopeKey,
    hasItems: rawMessages.length > 0, isLoading: false, isSearchActive: Boolean(search.trim()),
    contentVersion: rawMessages.length, submission,
  }) ?? {};

  const handleSubmitText = async (e?: FormEvent) => {
    e?.preventDefault();
    const clean = draft.trim();
    if (!clean || textSubmittingRef.current || dovetPlugin.sendingText) return;
    textSubmittingRef.current = true;
    const targetRoom = activeRoom;
    const startRevision = serviceRevisionRef.current;
    const submittedDraft = draft;
    try {
      const ok = await dovetPlugin.sendText(clean, { room: targetRoom });
      if (ok && mountedRef.current && serviceRevisionRef.current === startRevision) {
        setDrafts((current) => (current.get(targetRoom) === submittedDraft ? new Map(current).set(targetRoom, '') : current));
        if (activeRoomRef.current === targetRoom) {
          setSubmission((count) => count + 1);
        }
      }
    } finally {
      textSubmittingRef.current = false;
    }
  };

  const handleComposerKeyDown = (e: ReactKeyboardEvent<HTMLTextAreaElement>) => {
    const native = e.nativeEvent as KeyboardEvent & { keyCode?: number };
    const composing =
      native.isComposing ||
      native.keyCode === 229 ||
      (lastCompEndRef.current !== null && Math.abs(e.timeStamp - lastCompEndRef.current) < 50);
    if (e.key === 'Enter' && !e.shiftKey && !composing) {
      e.preventDefault();
      void handleSubmitText();
    }
  };

  const drainRoomUploadQueue = useCallback(async (targetRoom: string, startRevision: number) => {
    if (activeUploadRoomsRef.current.has(targetRoom)) return;
    activeUploadRoomsRef.current.add(targetRoom);
    try {
      while (mountedRef.current && serviceRevisionRef.current === startRevision) {
        const batch = shiftDovetUploadBatch(uploadQueuesRef.current, targetRoom);
        if (!batch) break;
        const result = await dovetPlugin.uploadFiles(batch.files, { room: batch.room });
        if (!mountedRef.current || serviceRevisionRef.current !== startRevision) {
          uploadQueuesRef.current.delete(targetRoom);
          break;
        }
        if (result.deliveredCount > 0 && activeRoomRef.current === batch.room) {
          setSubmission((count) => count + 1);
        }
        setFailedFilesByRoom((current) => {
          const merged = mergeFailedFilesForRoom(current.get(batch.room) ?? [], batch.room, batch.files, result);
          const next = new Map(current);
          if (merged.length > 0) next.set(batch.room, merged);
          else next.delete(batch.room);
          return next;
        });
        if (result.ok) {
          store.pushToast(
            isEn
              ? `Delivered ${result.deliveredCount} file(s) to ${batch.channelTitle}`
              : `已将 ${result.deliveredCount} 个文件发送到「${batch.channelTitle}」`,
          );
        } else if (result.deliveredCount > 0 && result.failedCount > 0) {
          store.pushToast(
            isEn
              ? `Delivered ${result.deliveredCount}/${result.totalCount} file(s); ${result.failedCount} failed`
              : `已发送 ${result.deliveredCount}/${result.totalCount} 个文件，${result.failedCount} 个失败`,
          );
        } else if (result.failedCount > 0) {
          const firstReason = result.failed[0]?.message;
          store.pushToast(
            isEn
              ? `${result.failedCount} file(s) failed${firstReason ? `: ${firstReason}` : ''}`
              : `${result.failedCount} 个文件发送失败${firstReason ? `：${firstReason}` : ''}`,
          );
        }
      }
    } finally {
      activeUploadRoomsRef.current.delete(targetRoom);
    }
  }, [dovetPlugin, store, isEn]);

  const handleFilesSelected = useCallback(async (list: FileList | File[]) => {
    const files = Array.from(list);
    if (files.length === 0) return;
    const targetRoom = activeRoomRef.current;
    const startRevision = serviceRevisionRef.current;
    const channelTitle = activeChannel?.title || targetRoom || (isEn ? 'Dovet' : '设备互传');
    const isBusy = activeUploadRoomsRef.current.has(targetRoom);
    const { acceptedCount, droppedCount, pendingFilesCount } = enqueueDovetUploadBatch(
      uploadQueuesRef.current,
      { room: targetRoom, channelTitle, files },
    );
    if (droppedCount > 0) {
      store.pushToast(
        isEn
          ? `Upload queue limit (${MAX_QUEUED_UPLOAD_FILES_PER_ROOM}) reached for ${channelTitle}; ${droppedCount} file(s) not queued`
          : `「${channelTitle}」上传队列已达上限（${MAX_QUEUED_UPLOAD_FILES_PER_ROOM}），${droppedCount} 个文件未入队`,
      );
    } else if (isBusy && acceptedCount > 0) {
      store.pushToast(
        isEn
          ? `Queued ${acceptedCount} file(s) for ${channelTitle} (${pendingFilesCount} pending)`
          : `已将 ${acceptedCount} 个文件加入「${channelTitle}」上传队列（待传 ${pendingFilesCount} 个）`,
      );
    }
    if (acceptedCount > 0 && !isBusy) {
      await drainRoomUploadQueue(targetRoom, startRevision);
    }
  }, [activeChannel?.title, drainRoomUploadQueue, store, isEn]);

  const handlePaste = (e: ReactClipboardEvent<HTMLTextAreaElement>) => {
    const items = Array.from(e.clipboardData?.items ?? []);
    const pastedFiles: File[] = [];
    for (const it of items) {
      if (it.kind === 'file') {
        const f = it.getAsFile();
        if (f) pastedFiles.push(f);
      }
    }
    if (pastedFiles.length > 0) {
      e.preventDefault();
      void handleFilesSelected(pastedFiles);
    }
  };

  const handleDrop = (e: ReactDragEvent<HTMLDivElement>) => {
    e.preventDefault();
    setDragging(false);
    if (e.dataTransfer?.files?.length) {
      void handleFilesSelected(e.dataTransfer.files);
    }
  };

  const handlePullToChat = useCallback(async (item: DovetMessageItem) => {
    if (item.type === 'text') {
      const label = `Dovet · ${resolveSenderLabel(item, isEn)}`;
      onBringToChat(label, (item.text ?? '').slice(0, 1200));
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
      const quote = formatDovetPulledFileQuote(pulled, isEn);
      onBringToChat(quote.label, quote.body);
      store.pushToast(
        isEn
          ? `Pulled ${pulled.fileName} to ${pulled.relativePath}`
          : `已拉取「${pulled.fileName}」到工作区 ${pulled.relativePath}，可直接提问`,
      );
    } finally {
      setPullingId((cur) => (cur === itemKey ? null : cur));
    }
  }, [dovetPlugin, messageKey, onBringToChat, store, isEn]);

  const isStreamError = dovetPlugin.streamState === 'error';
  const statusText =
    dovetPlugin.streamState === 'live'
      ? (isEn ? 'Live WS' : '实时已连')
      : dovetPlugin.streamState === 'poll'
        ? (isEn ? 'Connected' : '已连接')
        : dovetPlugin.streamState === 'reconnecting'
          ? (isEn ? 'Reconnecting…' : '重连中…')
          : dovetPlugin.streamState === 'error'
            ? (isEn ? 'Auth / Link Error' : '连接异常')
            : (isEn ? 'Idle' : '待机');

  return (
    <div
      className={`dovet-stage${dragging ? ' is-dragging' : ''}`}
      onDragOver={(e) => { e.preventDefault(); if (!dragging) setDragging(true); }}
      onDragLeave={(e) => {
        if (e.currentTarget.contains(e.relatedTarget as Node | null)) return;
        setDragging(false);
      }}
      onDrop={handleDrop}
    >
      {/* Left Channel Rail (Desktop) / Scrollable Pill Strip (Mobile) */}
      <aside className="dovet-rail" aria-label={isEn ? 'Dovet channels' : 'Dovet 频道列表'}>
        <div className="dovet-rail-head">
          <div className="dovet-rail-brand">
            <IconDovet size={16} />
            <strong>Dovet</strong>
            <span className={`dovet-live-pill is-${dovetPlugin.streamState}`}>
              <span className="dovet-live-dot" aria-hidden="true" />
              <span>{statusText}</span>
            </span>
          </div>
          <div className="dovet-rail-head-actions">
            <button
              type="button"
              className="remote-icon-btn"
              title={isEn ? 'New channel / meeting room' : '新建频道 / 会议室'}
              aria-label={isEn ? 'New channel' : '新建频道'}
              onClick={() => setCreateOpen(true)}
            >
              <IconPlus size={15} />
            </button>
            <button
              type="button"
              className="remote-icon-btn"
              title={isEn ? 'Dovet Settings' : 'Dovet 连接设置'}
              aria-label={isEn ? 'Dovet Settings' : 'Dovet 设置'}
              onClick={onOpenSettings}
            >
              <IconSliders size={15} />
            </button>
          </div>
        </div>

        <nav className="dovet-channel-list" aria-label={isEn ? 'Channels' : '互传对象'}>
          {dovetPlugin.channels.map((ch) => {
            const active = ch.room === activeRoom;
            const unread = dovetPlugin.unreadByRoom.get(ch.room) ?? 0;
            return (
              <div key={ch.room || '_default'} className={`dovet-channel-item${active ? ' active' : ''}`}>
                <button
                  type="button"
                  className="dovet-channel-btn"
                  aria-current={active ? 'page' : undefined}
                  onClick={() => dovetPlugin.selectRoom(ch.room)}
                >
                  <span className={`dovet-channel-accent is-${ch.accent}`} aria-hidden="true" />
                  <span className="dovet-channel-meta">
                    <span className="dovet-channel-title">{ch.title}</span>
                    {!isMobile && ch.subtitle ? <span className="dovet-channel-sub">{ch.subtitle}</span> : null}
                  </span>
                  {unread > 0 ? <span className="dovet-unread-badge tabular">{unread > 99 ? '99+' : unread}</span> : null}
                </button>
                {!ch.builtin ? (
                  <button
                    type="button"
                    className="dovet-channel-del"
                    title={isEn ? 'Remove channel' : '移除频道'}
                    aria-label={isEn ? `Remove ${ch.title}` : `移除 ${ch.title}`}
                    onClick={() => setConfirmDeleteRoom(ch.room)}
                  >
                    <IconTrash size={13} />
                  </button>
                ) : null}
              </div>
            );
          })}
        </nav>
      </aside>

      {/* Main Message Column */}
      <section className="dovet-column" aria-label={activeChannel?.title || 'Dovet'}>
        <header className="dovet-column-head">
          <div className="dovet-column-title-wrap">
            <h2>{activeChannel?.title || activeRoom || (isEn ? 'Device Transfer' : '设备互传')}</h2>
            {activeChannel?.subtitle ? <p>{activeChannel.subtitle}</p> : null}
          </div>
          <div className="dovet-column-tools">
            <label className="dovet-search-box">
              <IconSearch size={13} />
              <input
                type="search"
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                placeholder={isEn ? 'Search files or text…' : '搜索文本、文件名或标签…'}
                aria-label={isEn ? 'Search Dovet messages' : '搜索 Dovet 消息'}
              />
              {search ? (
                <button type="button" className="remote-search-clear" aria-label={isEn ? 'Clear search' : '清空搜索'} onClick={() => setSearch('')}>
                  <IconClose size={11} />
                </button>
              ) : null}
            </label>
            <button
              type="button"
              className="remote-icon-btn"
              title={isEn ? 'Refresh' : '刷新消息'}
              aria-label={isEn ? 'Refresh' : '刷新'}
              onClick={() => void dovetPlugin.refreshRoom(activeRoom)}
            >
              <IconRefresh size={15} className={dovetPlugin.loadingRoom ? 'is-spinning' : undefined} />
            </button>
          </div>
        </header>

        <div ref={streamRef} className="dovet-stream" role="log" aria-live="polite">
          <div className="dovet-stream-body">
          {rawMessages.length > 0
            ? DovetRoomErrorBar({
                isEn,
                isStreamError,
                roomError,
                onRetry: () => { void dovetPlugin.refreshRoom(activeRoom); },
                onReconnect: dovetPlugin.reconnectStream,
                onOpenSettings,
              })
            : null}
          {hasMore ? (
            <div className="dovet-load-more">
              <button
                type="button"
                className="btn btn-compact btn-subtle"
                disabled={loadingOlder}
                onClick={() => {
                  keepHistoryPosition?.();
                  void dovetPlugin.loadOlderMessages(activeRoom);
                }}
              >
                {loadingOlder
                  ? (isEn ? 'Loading earlier…' : '加载中…')
                  : (isEn ? 'Load earlier messages' : '加载更早记录')}
              </button>
            </div>
          ) : null}

          {dovetPlugin.loadingRoom && rawMessages.length === 0 ? (
            <div className="dovet-skeleton-stack" aria-busy="true">
              <div className="dovet-skeleton-card" />
              <div className="dovet-skeleton-card is-short" />
            </div>
          ) : messages.length === 0 ? (
            DovetRoomStatusView({
              isEn,
              activeRoom,
              search,
              isStreamError,
              roomError,
              hasRawMessages: rawMessages.length > 0,
              onRetry: () => { void dovetPlugin.refreshRoom(activeRoom); },
              onReconnect: dovetPlugin.reconnectStream,
              onOpenSettings,
            })
          ) : (
            messages.map((item) => {
              const isSelf = item.sender === dovetPlugin.config.senderId;
              const isImage = item.type === 'file' && Boolean(item.name && IMAGE_EXT_RE.test(item.name) && item.cache);
              const previewSrc = isImage && item.cache && item.name ? buildDovetFileProxyUrl(item.cache, item.name, false) : '';
              const downloadUrl = item.cache && item.name ? buildDovetFileProxyUrl(item.cache, item.name, true) : '';
              const tone = resolveSenderTone(item.sender);
              const itemKey = messageKey(item);
              const pulling = pullingId === itemKey;

              return (
                <article key={itemKey} data-message-id={item.id} className={`dovet-msg-card${isSelf ? ' is-self' : ''}`}>
                  <header className="dovet-msg-head">
                    <span className={`dovet-sender-pill is-${tone}`}>{resolveSenderLabel(item, isEn)}</span>
                    {item.meta?.summary ? <span className="dovet-meta-chip">{item.meta.summary}</span> : null}
                    {item.meta?.workspace ? <span className="dovet-meta-chip is-muted">{item.meta.workspace}</span> : null}
                    {item.meta?.round !== undefined ? <span className="dovet-meta-chip is-muted tabular">R{item.meta.round}</span> : null}
                    <time className="dovet-msg-time tabular">{formatUnixTime(item.time)}</time>
                  </header>

                  {item.type === 'text' ? (
                    <div className="dovet-msg-text">{item.text}</div>
                  ) : (
                    <div className="dovet-file-body">
                      {isImage && previewSrc ? (
                        <button
                          type="button"
                          className="dovet-thumb-btn"
                          onClick={() => setLightboxItem(item)}
                          title={isEn ? 'Open preview' : '点击查看大图'}
                        >
                          <img src={previewSrc} alt={item.name || 'Image'} loading="lazy" decoding="async" />
                        </button>
                      ) : null}
                      <div className="dovet-file-info">
                        <strong className="dovet-file-name" title={item.name}>{item.name}</strong>
                        <span className="dovet-file-size tabular">{formatBytes(item.size)}</span>
                      </div>
                    </div>
                  )}

                  <footer className="dovet-msg-actions">
                    <button
                      type="button"
                      className="dovet-act-btn is-primary"
                      disabled={pulling}
                      onClick={() => void handlePullToChat(item)}
                    >
                      <IconSpark size={13} />
                      <span>
                        {pulling
                          ? (isEn ? 'Pulling…' : '拉取中…')
                          : item.type === 'file'
                            ? (isEn ? 'Pull to Chat' : '拉入对话分析')
                            : (isEn ? 'Quote in Chat' : '引用到对话')}
                      </span>
                    </button>

                    {item.type === 'text' ? (
                      <button
                        type="button"
                        className="dovet-act-btn"
                        onClick={() =>
                          void copyTextUniversal(item.text ?? '').then((ok) => {
                            if (!ok) return;
                            setCopiedId(itemKey);
                            window.setTimeout(() => setCopiedId((cur) => (cur === itemKey ? null : cur)), 1500);
                          })
                        }
                      >
                        {copiedId === itemKey ? <IconCheck size={13} /> : <IconCopy size={13} />}
                        <span>{copiedId === itemKey ? (isEn ? 'Copied' : '已复制') : (isEn ? 'Copy' : '复制')}</span>
                      </button>
                    ) : downloadUrl ? (
                      <a className="dovet-act-btn" href={downloadUrl} download={item.name}>
                        <IconDownload size={13} />
                        <span>{isEn ? 'Download' : '下载'}</span>
                      </a>
                    ) : null}

                    <button
                      type="button"
                      className="dovet-act-btn is-danger"
                      title={isEn ? 'Revoke' : '撤回此条'}
                      onClick={() => setConfirmRevokeItem(item)}
                    >
                      <IconTrash size={13} />
                      <span>{isEn ? 'Revoke' : '撤回'}</span>
                    </button>
                  </footer>
                </article>
              );
            })
          )}
          </div>
        </div>

        {/* Bottom Composer */}
        {failedFiles.length > 0 ? (
          <div className="dovet-load-more dovet-retry-bar" role="status">
            <button
              type="button"
              className="btn btn-compact btn-subtle"
              disabled={dovetPlugin.uploadingFiles}
              onClick={() => void handleFilesSelected(failedFiles)}
            >
              {isEn ? `Retry ${failedFiles.length} failed file(s)` : `重试 ${failedFiles.length} 个失败文件`}
            </button>
            <button
              type="button"
              className="btn btn-compact btn-subtle"
              disabled={dovetPlugin.uploadingFiles}
              onClick={() =>
                setFailedFilesByRoom((current) => {
                  if (!current.has(activeRoom)) return current;
                  const next = new Map(current);
                  next.delete(activeRoom);
                  return next;
                })
              }
            >
              {isEn ? 'Dismiss' : '忽略'}
            </button>
          </div>
        ) : null}
        <form className="dovet-composer" onSubmit={(e) => void handleSubmitText(e)}>
          <input
            ref={fileInputRef}
            type="file"
            multiple
            hidden
            onChange={(e) => {
              if (e.target.files?.length) void handleFilesSelected(e.target.files);
              e.target.value = '';
            }}
          />
          <button
            type="button"
            className="dovet-attach-btn"
            title={isEn ? 'Upload file(s)' : '选择文件发送'}
            aria-label={isEn ? 'Upload file' : '上传文件'}
            onClick={() => fileInputRef.current?.click()}
          >
            <IconFolder size={16} />
          </button>
          <textarea
            rows={1}
            aria-label={isEn ? `Message to ${activeChannel?.title || 'Dovet'}` : `发送到「${activeChannel?.title || '设备互传'}」的消息`}
            value={draft}
            onChange={(e) => {
              const value = e.target.value;
              setDrafts(current => new Map(current).set(activeRoom, value));
            }}
            onCompositionEnd={(e) => { lastCompEndRef.current = e.timeStamp; }}
            onKeyDown={handleComposerKeyDown}
            onPaste={handlePaste}
            placeholder={
              isEn
                ? `Send text or Ctrl+V screenshot to ${activeChannel?.title || 'Dovet'}…`
                : `发送到「${activeChannel?.title || '设备互传'}」，支持 Ctrl+V 贴图或直接拖入文件…`
            }
          />
          <button
            type="submit"
            className="dovet-send-btn"
            disabled={dovetPlugin.sendingText || !draft.trim()}
            aria-label={isEn ? 'Send' : '发送'}
          >
            <IconArrowUp size={16} />
          </button>
        </form>
      </section>

      {dragging ? (
        <div className="dovet-drop-overlay" aria-hidden="true">
          <div className="dovet-drop-card">
            <IconDovet size={24} />
            <strong>
              {isEn
                ? `Drop to send to "${activeChannel?.title || activeRoom || 'Device Pair'}"`
                : `松手发送到「${activeChannel?.title || activeRoom || '设备互传'}」`}
            </strong>
            <span>{isEn ? 'Protected by security & final-artifact guardrails' : '已启用安全围栏与杂项拦截护栏'}</span>
          </div>
        </div>
      ) : null}

      <DovetCreateChannelDialog
        open={createOpen}
        onClose={() => setCreateOpen(false)}
        onCreate={dovetPlugin.createChannel}
      />
      <DovetConfirmDialog
        open={confirmDeleteRoom !== null}
        title={isEn ? 'Remove Channel?' : '移除自定义频道？'}
        description={
          isEn
            ? `Remove channel "${confirmDeleteRoom}" from the Dovet channel list?`
            : `确认从 Dovet 频道列表移除「${confirmDeleteRoom}」？内置频道不受影响。`
        }
        confirmLabel={isEn ? 'Remove' : '确认移除'}
        onCancel={() => setConfirmDeleteRoom(null)}
        onConfirm={() => {
          if (confirmDeleteRoom) return dovetPlugin.deleteChannel(confirmDeleteRoom);
        }}
      />
      <DovetConfirmDialog
        open={confirmRevokeItem !== null}
        title={isEn ? 'Revoke Message?' : '撤回该条记录？'}
        description={
          confirmRevokeItem?.type === 'file'
            ? (isEn ? `Revoke file "${confirmRevokeItem.name}" from all connected devices?` : `撤回文件「${confirmRevokeItem.name}」后，手机与电脑端将同步移除。`)
            : (isEn ? 'Revoke this text message from all connected devices?' : '撤回该条文本后，手机与电脑端将同步移除。')
        }
        confirmLabel={isEn ? 'Revoke' : '确认撤回'}
        onCancel={() => setConfirmRevokeItem(null)}
        onConfirm={() => {
          if (confirmRevokeItem) return dovetPlugin.revokeMessage(confirmRevokeItem.id, confirmRevokeItem.room);
        }}
      />
      <DovetLightboxDialog
        item={lightboxItem}
        onClose={() => setLightboxItem(null)}
        onPullToChat={(item) => void handlePullToChat(item)}
      />
    </div>
  );
});
