/**
 * Osmat v2.5.2 — Built-in Dovet Relay v2 React Store (`useDovetPluginStore.ts`).
 * - Completely dormant (ZERO polling, ZERO SSE, ZERO UI residue) when `config.enabled === false`.
 * - Bridges real-time `/v1/plugins/dovet/stream` SSE events into per-room caches and live unread counters.
 * Author: Tanner
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type {
  DovetChannelRecord,
  DovetChannelUpsertInput,
  DovetMessageItem,
  DovetPluginConfigPatch,
  DovetProbeResult,
  DovetPullWorkspaceResult,
  PublicDovetPluginConfig,
} from '@osmat/protocol';
import {
  DEFAULT_DOVET_PUBLIC_CONFIG,
  deliverWorkspaceFileRemote,
  fetchDovetChannels,
  fetchDovetMessages,
  fetchDovetPluginConfig,
  probeDovetPlugin,
  pullDovetFileToWorkspaceRemote,
  removeDovetChannelRemote,
  revokeDovetMessageRemote,
  sendDovetTextRemote,
  subscribeDovetLiveStream,
  updateDovetPluginConfig,
  uploadDovetFileRemote,
  upsertDovetChannelRemote,
  type DovetProbeDraft,
  type DovetRequestOptions,
} from '../lib/dovetPluginClient';
import { clearScrollPositions, readMessageAnchor, readScrollPosition } from '../utils/experienceContinuity';
import {
  BUILTIN_CHANNELS_FALLBACK,
  canProbeDovet,
  canRunDovetAction,
  createBlockedDovetProbeResult,
  createDovetClientMessageId,
  createEmptyFailedUploadBatchResult,
  deleteMapKey,
  deleteSetItem,
  fileIntentFingerprint,
  formatDovetRoomError,
  isDovetModeBlocked,
  roomKey,
  shouldResetDovetStateOnConfigChange,
  upsertDovetChannelRecord,
  type DovetPageRequestResult,
  type DovetPluginStore,
  type DovetUploadBatchResult,
} from './dovetPluginLifecycle';
import {
  applyReceivedMessage,
  filterRevokedMessages,
  mergeOlderRoomPage,
  PAGE_SIZE,
  refreshRoomPage,
  removeMessageFromPage,
  type RoomPage,
} from './dovetRoomPageModel';
import { createDovetLiveResyncController } from './dovetReconcile';

export {
  createDovetClientMessageId,
  isDovetModeBlocked,
  refreshRoomPage,
  type DovetPluginStore,
  type DovetUploadBatchResult,
  type RoomPage,
};

type PendingPage = { room: string; revoked: Set<number> };

export function useDovetPluginStore(params: {
  connectionMode: string;
  isDovetStageActive: boolean;
  onToast: (message: string) => void;
  onIncomingOsmatItem?: (item: DovetMessageItem) => void;
  onToolsChanged?: () => void;
}): DovetPluginStore {
  const { connectionMode, isDovetStageActive, onToast, onIncomingOsmatItem, onToolsChanged } = params;
  const [config, setConfig] = useState<PublicDovetPluginConfig>(DEFAULT_DOVET_PUBLIC_CONFIG);
  const [configLoaded, setConfigLoaded] = useState<boolean>(() => connectionMode === 'platform-gateway');
  const [channels, setChannels] = useState<DovetChannelRecord[]>([...BUILTIN_CHANNELS_FALLBACK]);
  const [activeRoom, setActiveRoom] = useState<string>('osmat');
  const [roomPages, setRoomPages] = useState(() => new Map<string, RoomPage>());
  const [roomErrors, setRoomErrors] = useState(() => new Map<string, string>());
  const pendingPages = useRef(new Set<PendingPage>());
  const configGenRef = useRef<number>(0);
  const configAbortRef = useRef<AbortController | null>(null);
  const saveSeqRef = useRef<number>(0);
  const serviceRevision = useRef(0);
  const revision = serviceRevision.current;
  const pagesRef = useRef(roomPages);
  pagesRef.current = roomPages;
  const [unreadByRoom, setUnreadByRoom] = useState(() => new Map<string, number>());
  const [loadingOlderRooms, setLoadingOlderRooms] = useState(() => new Set<string>());
  const [streamState, setStreamState] = useState<'idle' | 'live' | 'poll' | 'reconnecting' | 'error'>('idle');
  const [streamNonce, setStreamNonce] = useState<number>(0);
  const [loadingRoom, setLoadingRoom] = useState<boolean>(false);
  const [textSendingCount, setTextSendingCount] = useState<number>(0);
  const [fileSendingCount, setFileSendingCount] = useState<number>(0);
  const [savingConfig, setSavingConfig] = useState<boolean>(false);
  const loadingOlderRoomsRef = useRef(new Set<string>());
  const refreshSeqByRoomRef = useRef(new Map<string, number>());
  const loadingRoomSeqRef = useRef<number>(0);
  const revokedIdsByRoomRef = useRef(new Map<string, Set<number>>());
  const historyLoadedRoomsRef = useRef(new Set<string>());
  const unreadIdsByRoomRef = useRef(new Map<string, Set<number>>());
  const seenIdsByRoomRef = useRef(new Map<string, Set<number>>());
  const textIntentKeysRef = useRef(new Map<string, { text: string; key: string }>());
  const fileIntentKeysRef = useRef(new Map<string, string>());
  const deliverIntentKeysRef = useRef(new Map<string, string>());
  const onToolsChangedRef = useRef(onToolsChanged);
  onToolsChangedRef.current = onToolsChanged;
  const sendingText = textSendingCount > 0;
  const uploadingFiles = fileSendingCount > 0;
  const sending = sendingText || uploadingFiles;

  const onToastRef = useRef(onToast);
  onToastRef.current = onToast;
  const onIncomingOsmatRef = useRef(onIncomingOsmatItem);
  onIncomingOsmatRef.current = onIncomingOsmatItem;
  const activeRoomRef = useRef(activeRoom);
  activeRoomRef.current = activeRoom;
  const stageActiveRef = useRef(isDovetStageActive);
  stageActiveRef.current = isDovetStageActive;
  const connectionModeRef = useRef<string>(connectionMode);
  connectionModeRef.current = connectionMode;
  const configRef = useRef(config);

  const abortPendingConfigLoad = useCallback(() => {
    configGenRef.current += 1;
    configAbortRef.current?.abort();
    configAbortRef.current = null;
  }, []);

  const applyConfig = useCallback((next: PublicDovetPluginConfig, authChanged = false) => {
    const prev = configRef.current;
    if (shouldResetDovetStateOnConfigChange(prev, next, authChanged)) {
      serviceRevision.current++;
      pendingPages.current.clear();
      loadingOlderRoomsRef.current.clear();
      refreshSeqByRoomRef.current.clear();
      loadingRoomSeqRef.current += 1;
      revokedIdsByRoomRef.current.clear();
      historyLoadedRoomsRef.current.clear();
      unreadIdsByRoomRef.current.clear();
      seenIdsByRoomRef.current.clear();
      setRoomPages(new Map());
      setRoomErrors(new Map());
      setUnreadByRoom(new Map());
      setLoadingOlderRooms(new Set());
      setChannels([...BUILTIN_CHANNELS_FALLBACK]);
      setActiveRoom(next.defaultRoom);
      setLoadingRoom(false);
      setTextSendingCount(0);
      setFileSendingCount(0);
      textIntentKeysRef.current.clear();
      fileIntentKeysRef.current.clear();
      deliverIntentKeysRef.current.clear();
      clearScrollPositions('dovet:');
    }
    configRef.current = next;
    setConfig(next);
  }, []);

  const reloadConfig = useCallback(async () => {
    abortPendingConfigLoad();
    if (isDovetModeBlocked(connectionMode)) {
      saveSeqRef.current += 1;
      setSavingConfig(false);
      applyConfig(DEFAULT_DOVET_PUBLIC_CONFIG);
      if (connectionMode === 'platform-gateway') setConfigLoaded(true);
      return;
    }
    const gen = configGenRef.current;
    const controller = new AbortController();
    configAbortRef.current = controller;
    const previous = configRef.current;
    const cfg = await fetchDovetPluginConfig({ signal: controller.signal });
    if (gen !== configGenRef.current || controller.signal.aborted) return;
    if (cfg && previous === configRef.current) {
      applyConfig(cfg);
      setConfigLoaded(true);
      setActiveRoom((prev) => (prev === 'osmat' && cfg.defaultRoom !== undefined ? cfg.defaultRoom : prev));
    }
  }, [connectionMode, abortPendingConfigLoad, applyConfig]);

  useEffect(() => {
    void reloadConfig();
  }, [connectionMode, reloadConfig]);

  useEffect(() => () => {
    configGenRef.current += 1;
    saveSeqRef.current += 1;
    configAbortRef.current?.abort();
    configAbortRef.current = null;
    setSavingConfig(false);
  }, []);

  const refreshChannels = useCallback(async () => {
    if (!configRef.current.enabled || isDovetModeBlocked(connectionMode)) return;
    const startedAt = serviceRevision.current;
    const res = await fetchDovetChannels();
    if (startedAt === serviceRevision.current && res.ok && res.data?.channels) {
      setChannels(res.data.channels);
    }
  }, [connectionMode]);

  const recordSeenIds = useCallback((room: string, items: DovetMessageItem[]) => {
    if (items.length === 0) return;
    let seen = seenIdsByRoomRef.current.get(room);
    if (!seen) {
      seen = new Set<number>();
      seenIdsByRoomRef.current.set(room, seen);
    }
    for (const item of items) seen.add(item.id);
  }, []);

  const clearRoomTracking = useCallback((room: string) => {
    for (const req of [...pendingPages.current]) if (req.room === room) pendingPages.current.delete(req);
    loadingOlderRoomsRef.current.delete(room);
    refreshSeqByRoomRef.current.delete(room);
    revokedIdsByRoomRef.current.delete(room);
    historyLoadedRoomsRef.current.delete(room);
    unreadIdsByRoomRef.current.delete(room);
    seenIdsByRoomRef.current.delete(room);
    setLoadingOlderRooms((prev) => deleteSetItem(prev, room));
    setRoomErrors((prev) => deleteMapKey(prev, room));
  }, []);

  // A revoke can arrive before this request's messages have ever entered the cache.
  const requestPage = useCallback(async (
    room: string,
    { beforeId, silent }: { beforeId?: number; silent?: boolean } = {},
  ): Promise<DovetPageRequestResult | undefined> => {
    const request: PendingPage = { room, revoked: new Set() };
    pendingPages.current.add(request);
    try {
      const anchor = beforeId === undefined && !historyLoadedRoomsRef.current.has(room)
        ? readMessageAnchor(roomKey(configRef.current, room)) : undefined;
      let cursor = beforeId;
      const items: DovetMessageItem[] = [];
      for (let pageIdx = 0; pageIdx < 20; pageIdx += 1) {
        const res = await fetchDovetMessages({ room, beforeId: cursor, limit: cursor === undefined ? PAGE_SIZE : 30 });
        if (!pendingPages.current.has(request)) return undefined;
        if (!res.ok || !res.data) {
          const aborted = res.code === 'ABORTED';
          const error = formatDovetRoomError(res);
          if (!silent && !aborted && error) onToastRef.current(error);
          return { ok: false, aborted, error };
        }
        const page = res.data;
        items.push(...page.items);
        const first = Math.min(...page.items.map(item => item.id));
        if (!anchor || !page.hasMore || !page.items.length || first <= Number(anchor.id) ||
          pageIdx === 19 || (cursor !== undefined && first >= cursor)) {
          const roomRevoked = revokedIdsByRoomRef.current.get(room);
          const filtered = filterRevokedMessages(
            items.filter((item) => !request.revoked.has(item.id)),
            roomRevoked,
          );
          return { ok: true, page: { items: filtered, hasMore: page.hasMore } };
        }
        cursor = first;
      }
      return undefined;
    } finally {
      pendingPages.current.delete(request);
    }
  }, []);

  const refreshRoom = useCallback(async (roomOverride?: string, opts?: { silent?: boolean }) => {
    if (!configRef.current.enabled || isDovetModeBlocked(connectionMode)) return;
    const room = roomOverride ?? activeRoomRef.current;
    const startedAt = serviceRevision.current;
    const seq = (refreshSeqByRoomRef.current.get(room) ?? 0) + 1;
    refreshSeqByRoomRef.current.set(room, seq);
    let loadingSeq = 0;
    if (!opts?.silent && activeRoomRef.current === room) {
      loadingSeq = loadingRoomSeqRef.current + 1;
      loadingRoomSeqRef.current = loadingSeq;
      setLoadingRoom(true);
    }
    try {
      const before = pagesRef.current.get(room);
      const result = await requestPage(room, opts);
      if (result && startedAt === serviceRevision.current && refreshSeqByRoomRef.current.get(room) === seq) {
        if (result.ok) {
          setRoomErrors((prev) => deleteMapKey(prev, room));
          historyLoadedRoomsRef.current.add(room);
          recordSeenIds(room, result.page.items);
          const reading = readScrollPosition(roomKey(configRef.current, room)) !== null;
          const roomRevoked = revokedIdsByRoomRef.current.get(room);
          setRoomPages(prev => {
            const current = prev.get(room);
            const next = refreshRoomPage(current, result.page, before, reading, roomRevoked);
            return next === current ? prev : new Map(prev).set(room, next);
          });
        } else if (!result.aborted) {
          setRoomErrors((prev) => (prev.get(room) === result.error ? prev : new Map(prev).set(room, result.error)));
        }
      }
    } finally {
      if (
        loadingSeq > 0 &&
        startedAt === serviceRevision.current &&
        activeRoomRef.current === room &&
        loadingRoomSeqRef.current === loadingSeq
      ) {
        setLoadingRoom(false);
      }
    }
  }, [connectionMode, recordSeenIds, requestPage]);

  const markRoomRead = useCallback((room: string) => {
    unreadIdsByRoomRef.current.delete(room);
    setUnreadByRoom((prev) => deleteMapKey(prev, room));
  }, []);

  const selectRoom = useCallback((room: string) => {
    setActiveRoom(room);
    activeRoomRef.current = room;
    markRoomRead(room);
    void refreshRoom(room);
  }, [markRoomRead, refreshRoom]);

  // Clear unread when user enters Dovet stage
  useEffect(() => {
    if (isDovetStageActive) {
      markRoomRead(activeRoomRef.current);
      if (configRef.current.enabled && !isDovetModeBlocked(connectionMode)) {
        void refreshChannels();
        void refreshRoom(activeRoomRef.current, { silent: Boolean(pagesRef.current.get(activeRoomRef.current)?.items.length) });
      }
    }
  }, [connectionMode, isDovetStageActive, markRoomRead, refreshChannels, refreshRoom]);

  const removeMessage = useCallback((room: string, id: number) => {
    let revoked = revokedIdsByRoomRef.current.get(room);
    if (!revoked) {
      revoked = new Set<number>();
      revokedIdsByRoomRef.current.set(room, revoked);
    }
    revoked.add(id);
    for (const request of pendingPages.current) {
      if (request.room === room) request.revoked.add(id);
    }
    const unreadIds = unreadIdsByRoomRef.current.get(room);
    if (unreadIds?.delete(id)) {
      const nextCount = unreadIds.size;
      if (nextCount === 0) unreadIdsByRoomRef.current.delete(room);
      setUnreadByRoom((prev) => {
        if (!prev.has(room)) return prev;
        const next = new Map(prev);
        if (nextCount <= 0) next.delete(room);
        else next.set(room, nextCount);
        return next;
      });
    }
    setRoomPages((prev) => {
      const page = prev.get(room);
      const next = removeMessageFromPage(page, id);
      if (!next || next === page) return prev;
      return new Map(prev).set(room, next);
    });
  }, []);

  // Real-time SSE live stream ONLY when plugin is explicitly enabled
  useEffect(() => {
    if (!config.enabled || isDovetModeBlocked(connectionMode)) {
      setStreamState('idle');
      return;
    }
    if (streamNonce > 0) setStreamState('reconnecting');
    const liveResync = createDovetLiveResyncController(() => activeRoomRef.current, refreshChannels, refreshRoom);
    liveResync.resyncNow();

    let pollTimer: number | null = null;
    let streamStopped = false;
    let unsubscribe = () => {};

    const startLightPolling = () => {
      if (pollTimer !== null || streamStopped) return;
      pollTimer = window.setInterval(() => {
        if (typeof document !== 'undefined' && document.hidden) return;
        if (!stageActiveRef.current) return;
        void refreshRoom(activeRoomRef.current, { silent: true });
      }, 12_000);
    };

    unsubscribe = subscribeDovetLiveStream({
      onEvent: (ev) => {
        if (streamStopped || revision !== serviceRevision.current) return;
        if (ev.type === 'connected') {
          const { streamState: nextState, shouldResync } = liveResync.onConnected(ev.mode);
          setStreamState(nextState);
          if (shouldResync) liveResync.resyncNow();
          else if (nextState === 'poll') {
            unsubscribe();
            startLightPolling();
          }
          return;
        }
        if (ev.type === 'status') {
          liveResync.markDisconnected();
          setStreamState(ev.state === 'reconnecting' ? 'reconnecting' : 'error');
          return;
        }
        if (ev.type === 'receive') {
          const msg = ev.message;
          if (revokedIdsByRoomRef.current.get(msg.room)?.has(msg.id)) return;
          const seen = seenIdsByRoomRef.current.get(msg.room);
          const inPage = pagesRef.current.get(msg.room)?.items.some((item) => item.id === msg.id) ?? false;
          const alreadySeen = Boolean(seen?.has(msg.id) || inPage);
          recordSeenIds(msg.room, [msg]);
          const reading = readScrollPosition(roomKey(configRef.current, msg.room)) !== null;
          setRoomPages((prev) => new Map(prev).set(msg.room, applyReceivedMessage(prev.get(msg.room), msg, reading)));
          const viewingThisRoom = stageActiveRef.current && activeRoomRef.current === msg.room;
          const isSelf = msg.sender === configRef.current.senderId;
          if (!viewingThisRoom && !isSelf && !alreadySeen) {
            let unreadIds = unreadIdsByRoomRef.current.get(msg.room);
            if (!unreadIds) {
              unreadIds = new Set<number>();
              unreadIdsByRoomRef.current.set(msg.room, unreadIds);
            }
            unreadIds.add(msg.id);
            const nextCount = unreadIds.size;
            setUnreadByRoom((prev) => new Map(prev).set(msg.room, nextCount));
          }
          if (msg.room === 'osmat' && !isSelf && !viewingThisRoom && !alreadySeen) {
            onIncomingOsmatRef.current?.(msg);
          }
          return;
        }
        if (ev.type === 'revoke') {
          removeMessage(ev.room, ev.id);
          return;
        }
        if (ev.type === 'channelUpserted') {
          setChannels((prev) => upsertDovetChannelRecord(prev, ev.channel));
          return;
        }
        if (ev.type === 'channelRemoved') {
          clearRoomTracking(ev.room);
          setChannels((prev) => prev.filter((c) => c.room !== ev.room));
          setRoomPages((prev) => deleteMapKey(prev, ev.room));
          setUnreadByRoom((prev) => deleteMapKey(prev, ev.room));
          if (activeRoomRef.current === ev.room) {
            loadingRoomSeqRef.current += 1;
            setLoadingRoom(false);
            setActiveRoom('osmat');
            activeRoomRef.current = 'osmat';
            markRoomRead('osmat');
            void refreshRoom('osmat', { silent: true });
          }
        }
      },
      onError: ({ closed }) => {
        if (streamStopped || revision !== serviceRevision.current) return;
        liveResync.markDisconnected();
        setStreamState(closed ? 'error' : 'reconnecting');
      },
    });

    return () => {
      streamStopped = true;
      if (pollTimer !== null) {
        window.clearInterval(pollTimer);
        pollTimer = null;
      }
      unsubscribe();
      setStreamState('idle');
    };
  }, [config.enabled, revision, streamNonce, connectionMode, clearRoomTracking, markRoomRead, recordSeenIds, refreshChannels, refreshRoom, removeMessage]);

  useEffect(() => {
    if (isDovetModeBlocked(connectionMode)) return;
    if (typeof window === 'undefined' || typeof window.addEventListener !== 'function') return;
    const onHubTokenReady = () => {
      if (configRef.current.enabled) setStreamNonce((n) => n + 1);
      else void reloadConfig();
    };
    window.addEventListener('osmat:hub-token-ready', onHubTokenReady);
    return () => window.removeEventListener('osmat:hub-token-ready', onHubTokenReady);
  }, [connectionMode, reloadConfig]);

  const reconnectStream = useCallback(() => {
    if (!configRef.current.enabled || isDovetModeBlocked(connectionMode)) return;
    setStreamNonce((n) => n + 1);
  }, [connectionMode]);

  const loadOlderMessages = useCallback(async (roomOverride?: string) => {
    if (!canRunDovetAction(configRef.current.enabled, connectionModeRef.current)) return;
    const room = roomOverride ?? activeRoomRef.current;
    const oldestId = pagesRef.current.get(room)?.items[0]?.id;
    if (oldestId === undefined || loadingOlderRoomsRef.current.has(room)) return;
    const startedAt = serviceRevision.current;
    loadingOlderRoomsRef.current.add(room);
    setLoadingOlderRooms((prev) => (prev.has(room) ? prev : new Set(prev).add(room)));
    try {
      const result = await requestPage(room, { beforeId: oldestId });
      if (result?.ok && startedAt === serviceRevision.current) {
        recordSeenIds(room, result.page.items);
        const roomRevoked = revokedIdsByRoomRef.current.get(room);
        setRoomPages((prev) => {
          const next = mergeOlderRoomPage(prev.get(room), result.page, roomRevoked);
          if (!next) return prev;
          return new Map(prev).set(room, next);
        });
      }
    } finally {
      if (startedAt === serviceRevision.current) {
        loadingOlderRoomsRef.current.delete(room);
        setLoadingOlderRooms((prev) => deleteSetItem(prev, room));
      }
    }
  }, [recordSeenIds, requestPage]);

  const saveConfig = useCallback(async (patch: DovetPluginConfigPatch): Promise<boolean> => {
    if (isDovetModeBlocked(connectionModeRef.current)) return false;
    const seq = ++saveSeqRef.current;
    setSavingConfig(true);
    abortPendingConfigLoad();
    try {
      const res = await updateDovetPluginConfig(patch);
      if (seq !== saveSeqRef.current || isDovetModeBlocked(connectionModeRef.current)) {
        return false;
      }
      if (!res.ok || !res.data?.config) {
        onToastRef.current(res.message ?? '保存 Dovet 插件配置失败');
        return false;
      }
      abortPendingConfigLoad();
      applyConfig(res.data.config, Boolean(patch.authCode || patch.clearAuthCode));
      setConfigLoaded(true);
      if (patch.enabled !== undefined || patch.enableAgentTools !== undefined || patch.serverUrl !== undefined) {
        onToolsChangedRef.current?.();
      }
      return true;
    } finally {
      if (seq === saveSeqRef.current) {
        setSavingConfig(false);
      }
    }
  }, [abortPendingConfigLoad, applyConfig]);

  const probeConnection = useCallback(async (
    draft?: DovetProbeDraft,
    options?: DovetRequestOptions,
  ): Promise<DovetProbeResult> => {
    if (!canProbeDovet(configRef.current.enabled, connectionModeRef.current, draft)) {
      return createBlockedDovetProbeResult(connectionModeRef.current, draft);
    }
    return probeDovetPlugin(draft, options);
  }, []);

  const sendText = useCallback(async (
    text: string,
    opts?: { room?: string; summary?: string; sessionId?: string; clientMessageId?: string },
  ): Promise<boolean> => {
    if (!canRunDovetAction(configRef.current.enabled, connectionModeRef.current)) return false;
    const room = opts?.room ?? activeRoomRef.current;
    let clientMessageId = opts?.clientMessageId?.trim();
    if (!clientMessageId) {
      const existing = textIntentKeysRef.current.get(room);
      if (existing && existing.text === text) {
        clientMessageId = existing.key;
      } else {
        clientMessageId = createDovetClientMessageId();
        textIntentKeysRef.current.set(room, { text, key: clientMessageId });
      }
    }
    setTextSendingCount((c) => c + 1);
    try {
      const res = await sendDovetTextRemote({
        text,
        room,
        summary: opts?.summary,
        sessionId: opts?.sessionId,
        clientMessageId,
      });
      if (revision !== serviceRevision.current) return false;
      if (!res.ok) {
        onToastRef.current(res.message ?? '发送文本到 Dovet 失败');
        return false;
      }
      if (textIntentKeysRef.current.get(room)?.key === clientMessageId) {
        textIntentKeysRef.current.delete(room);
      }
      void refreshRoom(room, { silent: true });
      return true;
    } finally {
      if (revision === serviceRevision.current) setTextSendingCount((c) => Math.max(0, c - 1));
    }
  }, [refreshRoom, revision]);

  const deliverFile = useCallback(async (
    path: string,
    opts?: { workspacePath?: string; room?: string; summary?: string; clientMessageId?: string },
  ): Promise<boolean> => {
    if (!canRunDovetAction(configRef.current.enabled, connectionModeRef.current)) return false;
    const room = opts?.room ?? configRef.current.defaultRoom ?? 'osmat';
    const intentKey = `${room}\0${opts?.workspacePath ?? ''}\0${path}`;
    const clientMessageId = opts?.clientMessageId?.trim() || deliverIntentKeysRef.current.get(intentKey) || createDovetClientMessageId();
    if (!opts?.clientMessageId?.trim()) deliverIntentKeysRef.current.set(intentKey, clientMessageId);
    setFileSendingCount((c) => c + 1);
    try {
      const res = await deliverWorkspaceFileRemote({
        path,
        room,
        workspacePath: opts?.workspacePath,
        summary: opts?.summary,
        clientMessageId,
      });
      if (revision !== serviceRevision.current) return false;
      if (!res.ok) {
        onToastRef.current(res.message ?? '交付文件到 Dovet 失败');
        return false;
      }
      deliverIntentKeysRef.current.delete(intentKey);
      onToastRef.current(`已发送到 Dovet（${room || '设备互传'}）`);
      void refreshRoom(room, { silent: true });
      return true;
    } finally {
      if (revision === serviceRevision.current) setFileSendingCount((c) => Math.max(0, c - 1));
    }
  }, [refreshRoom, revision]);

  const uploadFiles = useCallback(async (
    files: File[],
    opts?: { room?: string; summary?: string; allowSidecar?: boolean },
  ): Promise<DovetUploadBatchResult> => {
    if (!canRunDovetAction(configRef.current.enabled, connectionModeRef.current) || files.length === 0) {
      return createEmptyFailedUploadBatchResult();
    }
    const room = opts?.room ?? activeRoomRef.current;
    setFileSendingCount((c) => c + 1);
    const succeeded: DovetUploadBatchResult['succeeded'] = [];
    const failed: DovetUploadBatchResult['failed'] = [];
    try {
      for (const file of files) {
        const fileName = file.name || `paste-${Date.now()}.png`;
        const fp = fileIntentFingerprint(room, file);
        const clientMessageId = fileIntentKeysRef.current.get(fp) ?? createDovetClientMessageId();
        fileIntentKeysRef.current.set(fp, clientMessageId);
        const res = await uploadDovetFileRemote({
          file,
          fileName,
          room,
          summary: opts?.summary,
          allowSidecar: opts?.allowSidecar,
          clientMessageId,
        });
        if (revision !== serviceRevision.current) {
          return {
            ok: false,
            deliveredCount: succeeded.length,
            failedCount: files.length - succeeded.length,
            totalCount: files.length,
            succeeded,
            failed,
          };
        }
        if (res.ok) {
          fileIntentKeysRef.current.delete(fp);
          succeeded.push({ file, fileName, clientMessageId });
        } else {
          failed.push({ file, fileName, clientMessageId, message: res.message ?? `上传 ${fileName} 失败` });
        }
      }
      if (succeeded.length > 0) void refreshRoom(room, { silent: true });
      return {
        ok: failed.length === 0 && succeeded.length > 0,
        deliveredCount: succeeded.length,
        failedCount: failed.length,
        totalCount: files.length,
        succeeded,
        failed,
      };
    } finally {
      if (revision === serviceRevision.current) setFileSendingCount((c) => Math.max(0, c - 1));
    }
  }, [refreshRoom, revision]);

  const pullMessageToWorkspace = useCallback(async (p: {
    messageId: number;
    room: string;
    workspacePath?: string;
  }): Promise<DovetPullWorkspaceResult | null> => {
    if (!canRunDovetAction(configRef.current.enabled, connectionModeRef.current)) return null;
    const res = await pullDovetFileToWorkspaceRemote(p);
    if (revision !== serviceRevision.current) return null;
    if (!res.ok || !res.data) {
      onToastRef.current(res.message ?? '拉取 Dovet 文件到工作区失败');
      return null;
    }
    return res.data;
  }, [revision]);

  const createChannel = useCallback(async (room: string, input: DovetChannelUpsertInput): Promise<boolean> => {
    if (!canRunDovetAction(configRef.current.enabled, connectionModeRef.current)) return false;
    const res = await upsertDovetChannelRemote(room, input);
    if (revision !== serviceRevision.current) return false;
    if (!res.ok || !res.data?.channel) {
      onToastRef.current(res.message ?? '创建 Dovet 频道失败');
      return false;
    }
    const created = res.data.channel;
    setChannels((prev) => upsertDovetChannelRecord(prev, created));
    selectRoom(created.room);
    return true;
  }, [selectRoom, revision]);

  const deleteChannel = useCallback(async (room: string): Promise<boolean> => {
    if (!canRunDovetAction(configRef.current.enabled, connectionModeRef.current)) return false;
    const res = await removeDovetChannelRemote(room);
    if (revision !== serviceRevision.current) return false;
    if (!res.ok) {
      onToastRef.current(res.message ?? '删除频道失败');
      return false;
    }
    clearRoomTracking(room);
    setChannels((prev) => prev.filter((c) => c.room !== room));
    setRoomPages((prev) => deleteMapKey(prev, room));
    setUnreadByRoom((prev) => deleteMapKey(prev, room));
    if (activeRoomRef.current === room) selectRoom('osmat');
    return true;
  }, [clearRoomTracking, selectRoom, revision]);

  const revokeMessage = useCallback(async (id: number, room: string): Promise<boolean> => {
    if (!canRunDovetAction(configRef.current.enabled, connectionModeRef.current)) return false;
    const res = await revokeDovetMessageRemote(id, room);
    if (revision !== serviceRevision.current) return false;
    if (!res.ok) {
      onToastRef.current(res.message ?? '撤回消息失败');
      return false;
    }
    removeMessage(room, id);
    return true;
  }, [removeMessage, revision]);

  const totalUnread = useMemo(
    () => Array.from(unreadByRoom.values()).reduce((sum, n) => sum + n, 0),
    [unreadByRoom],
  );
  const osmatUnread = unreadByRoom.get('osmat') ?? 0;

  const roomScopeKey = roomKey(config, activeRoom);

  return useMemo(() => ({
    config,
    configLoaded,
    serviceRevision: revision,
    roomScopeKey,
    channels,
    activeRoom,
    roomPages,
    roomErrors,
    unreadByRoom,
    totalUnread,
    osmatUnread,
    streamState,
    streamNonce,
    loadingRoom,
    loadingOlderRooms,
    sending,
    sendingText,
    uploadingFiles,
    savingConfig,
    selectRoom,
    reloadConfig,
    saveConfig,
    probeConnection,
    refreshRoom,
    refreshChannels,
    reconnectStream,
    loadOlderMessages,
    sendText,
    deliverFile,
    uploadFiles,
    pullMessageToWorkspace,
    createChannel,
    deleteChannel,
    revokeMessage,
    markRoomRead,
  }), [
    config, configLoaded, revision, roomScopeKey, channels, activeRoom, roomPages, roomErrors, unreadByRoom,
    totalUnread, osmatUnread, streamState, streamNonce, loadingRoom, loadingOlderRooms, sending, sendingText, uploadingFiles, savingConfig,
    selectRoom, reloadConfig, saveConfig, probeConnection, refreshRoom, refreshChannels, reconnectStream,
    loadOlderMessages, sendText, deliverFile, uploadFiles, pullMessageToWorkspace,
    createChannel, deleteChannel, revokeMessage, markRoomRead,
  ]);
}
