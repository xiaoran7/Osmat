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
} from '../lib/dovetPluginClient';

const BUILTIN_CHANNELS_FALLBACK: readonly DovetChannelRecord[] = [
  { room: '', title: '设备互传', kind: 'device_pair', subtitle: '手机与电脑实时互传', accent: 'blue', pinned: true, builtin: true },
  { room: 'osmat', title: 'Osmat', kind: 'agent', subtitle: 'Osma 产物交付与素材投喂', accent: 'osmanthus', pinned: true, builtin: true },
];

export interface DovetPluginStore {
  config: PublicDovetPluginConfig;
  channels: DovetChannelRecord[];
  activeRoom: string;
  messagesByRoom: Record<string, DovetMessageItem[]>;
  hasMoreByRoom: Record<string, boolean>;
  unreadByRoom: Record<string, number>;
  totalUnread: number;
  osmatUnread: number;
  streamState: 'idle' | 'live' | 'poll' | 'reconnecting' | 'error';
  loadingRoom: boolean;
  sending: boolean;
  savingConfig: boolean;
  selectRoom: (room: string) => void;
  reloadConfig: () => Promise<void>;
  saveConfig: (patch: DovetPluginConfigPatch) => Promise<boolean>;
  probeConnection: (draft?: { serverUrl?: string; authCode?: string; clearAuthCode?: boolean }) => Promise<DovetProbeResult>;
  refreshRoom: (room?: string, opts?: { silent?: boolean }) => Promise<void>;
  refreshChannels: () => Promise<void>;
  loadOlderMessages: (room?: string) => Promise<void>;
  sendText: (text: string, opts?: { room?: string; summary?: string; sessionId?: string }) => Promise<boolean>;
  deliverFile: (path: string, opts?: { workspacePath?: string; room?: string; summary?: string }) => Promise<boolean>;
  uploadFiles: (files: File[], opts?: { room?: string; summary?: string; allowSidecar?: boolean }) => Promise<boolean>;
  pullMessageToWorkspace: (params: {
    messageId: number;
    room: string;
    workspacePath?: string;
  }) => Promise<DovetPullWorkspaceResult | null>;
  createChannel: (room: string, input: DovetChannelUpsertInput) => Promise<boolean>;
  deleteChannel: (room: string) => Promise<boolean>;
  revokeMessage: (id: number, room: string) => Promise<boolean>;
  markRoomRead: (room: string) => void;
}

function mergeMessageUnique(list: DovetMessageItem[], incoming: DovetMessageItem): DovetMessageItem[] {
  const idx = list.findIndex((m) => m.id === incoming.id);
  if (idx >= 0) {
    const next = [...list];
    next[idx] = incoming;
    return next;
  }
  return [...list, incoming].sort((a, b) => a.id - b.id);
}

export function useDovetPluginStore(params: {
  connectionMode: string;
  isDovetStageActive: boolean;
  onToast: (message: string) => void;
  onIncomingOsmatItem?: (item: DovetMessageItem) => void;
}): DovetPluginStore {
  const { connectionMode, isDovetStageActive, onToast, onIncomingOsmatItem } = params;
  const [config, setConfig] = useState<PublicDovetPluginConfig>(DEFAULT_DOVET_PUBLIC_CONFIG);
  const [channels, setChannels] = useState<DovetChannelRecord[]>([...BUILTIN_CHANNELS_FALLBACK]);
  const [activeRoom, setActiveRoom] = useState<string>('osmat');
  const [messagesByRoom, setMessagesByRoom] = useState<Record<string, DovetMessageItem[]>>({});
  const [hasMoreByRoom, setHasMoreByRoom] = useState<Record<string, boolean>>({});
  const [unreadByRoom, setUnreadByRoom] = useState<Record<string, number>>({});
  const [streamState, setStreamState] = useState<'idle' | 'live' | 'poll' | 'reconnecting' | 'error'>('idle');
  const [loadingRoom, setLoadingRoom] = useState<boolean>(false);
  const [sending, setSending] = useState<boolean>(false);
  const [savingConfig, setSavingConfig] = useState<boolean>(false);

  const onToastRef = useRef(onToast);
  onToastRef.current = onToast;
  const onIncomingOsmatRef = useRef(onIncomingOsmatItem);
  onIncomingOsmatRef.current = onIncomingOsmatItem;
  const activeRoomRef = useRef(activeRoom);
  activeRoomRef.current = activeRoom;
  const stageActiveRef = useRef(isDovetStageActive);
  stageActiveRef.current = isDovetStageActive;
  const configRef = useRef(config);
  configRef.current = config;

  const reloadConfig = useCallback(async () => {
    if (connectionMode === 'browser-local') return;
    const cfg = await fetchDovetPluginConfig();
    if (cfg) {
      setConfig(cfg);
      setActiveRoom((prev) => (prev === 'osmat' && cfg.defaultRoom !== undefined ? cfg.defaultRoom : prev));
    }
  }, [connectionMode]);

  useEffect(() => {
    void reloadConfig();
  }, [connectionMode, reloadConfig]);

  const refreshChannels = useCallback(async () => {
    if (!configRef.current.enabled || connectionMode === 'browser-local') return;
    const res = await fetchDovetChannels();
    if (res.ok && res.data?.channels) {
      setChannels(res.data.channels);
    }
  }, [connectionMode]);

  const refreshRoom = useCallback(async (roomOverride?: string, opts?: { silent?: boolean }) => {
    if (!configRef.current.enabled || connectionMode === 'browser-local') return;
    const room = roomOverride ?? activeRoomRef.current;
    if (!opts?.silent) setLoadingRoom(true);
    try {
      const res = await fetchDovetMessages({ room, limit: 40 });
      if (res.ok && res.data) {
        const ordered = [...res.data.items].sort((a, b) => a.id - b.id);
        setMessagesByRoom((prev) => {
          const cur = prev[room];
          if (
            cur &&
            cur.length === ordered.length &&
            cur.every(
              (m, i) =>
                m.id === ordered[i]!.id &&
                m.time === ordered[i]!.time &&
                m.text === ordered[i]!.text &&
                m.name === ordered[i]!.name &&
                m.size === ordered[i]!.size &&
                m.meta?.summary === ordered[i]!.meta?.summary,
            )
          ) {
            return prev;
          }
          return { ...prev, [room]: ordered };
        });
        const nextHasMore = Boolean(res.data?.hasMore);
        setHasMoreByRoom((prev) => (prev[room] === nextHasMore ? prev : { ...prev, [room]: nextHasMore }));
      } else if (!opts?.silent && res.message) {
        onToastRef.current(res.message);
      }
    } finally {
      if (!opts?.silent) setLoadingRoom(false);
    }
  }, [connectionMode]);

  const markRoomRead = useCallback((room: string) => {
    setUnreadByRoom((prev) => {
      if (!prev[room]) return prev;
      const next = { ...prev };
      delete next[room];
      return next;
    });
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
      if (configRef.current.enabled) {
        void refreshChannels();
        void refreshRoom(activeRoomRef.current, { silent: Boolean(messagesByRoom[activeRoomRef.current]?.length) });
      }
    }
  }, [isDovetStageActive, markRoomRead, refreshChannels, refreshRoom]);

  // Real-time SSE live stream ONLY when plugin is explicitly enabled
  useEffect(() => {
    if (!config.enabled || connectionMode === 'browser-local') {
      setStreamState('idle');
      return;
    }
    void refreshChannels();
    void refreshRoom('osmat', { silent: true });
    if (activeRoomRef.current !== 'osmat') void refreshRoom(activeRoomRef.current, { silent: true });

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
        if (ev.type === 'connected') {
          if (ev.mode === 'ws') {
            setStreamState('live');
          } else {
            setStreamState('poll');
            unsubscribe();
            startLightPolling();
          }
          return;
        }
        if (ev.type === 'status') {
          setStreamState(ev.state === 'reconnecting' ? 'reconnecting' : 'error');
          return;
        }
        if (ev.type === 'receive') {
          const msg = ev.message;
          setMessagesByRoom((prev) => ({
            ...prev,
            [msg.room]: mergeMessageUnique(prev[msg.room] ?? [], msg),
          }));
          const viewingThisRoom = stageActiveRef.current && activeRoomRef.current === msg.room;
          if (!viewingThisRoom) {
            setUnreadByRoom((prev) => ({ ...prev, [msg.room]: (prev[msg.room] ?? 0) + 1 }));
          }
          if (msg.room === 'osmat' && msg.sender !== configRef.current.senderId && !viewingThisRoom) {
            onIncomingOsmatRef.current?.(msg);
          }
          return;
        }
        if (ev.type === 'revoke') {
          setMessagesByRoom((prev) => {
            const list = prev[ev.room];
            if (!list) return prev;
            return { ...prev, [ev.room]: list.filter((m) => m.id !== ev.id) };
          });
          return;
        }
        if (ev.type === 'channelUpserted') {
          setChannels((prev) => {
            const idx = prev.findIndex((c) => c.room === ev.channel.room);
            if (idx >= 0) {
              const next = [...prev];
              next[idx] = ev.channel;
              return next;
            }
            return [...prev, ev.channel];
          });
          return;
        }
        if (ev.type === 'channelRemoved') {
          setChannels((prev) => prev.filter((c) => c.room !== ev.room));
          if (activeRoomRef.current === ev.room) {
            setActiveRoom('osmat');
            activeRoomRef.current = 'osmat';
          }
        }
      },
      onError: () => {
        setStreamState('reconnecting');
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
  }, [config.enabled, config.effectiveServerUrl, connectionMode, refreshChannels, refreshRoom]);

  const loadOlderMessages = useCallback(async (roomOverride?: string) => {
    const room = roomOverride ?? activeRoomRef.current;
    const current = messagesByRoom[room] ?? [];
    const oldestId = current[0]?.id;
    if (oldestId === undefined) return;
    const res = await fetchDovetMessages({ room, limit: 30, beforeId: oldestId });
    if (res.ok && res.data) {
      const merged = new Map<number, DovetMessageItem>();
      for (const m of [...res.data.items, ...current]) merged.set(m.id, m);
      const sorted = Array.from(merged.values()).sort((a, b) => a.id - b.id);
      setMessagesByRoom((prev) => ({ ...prev, [room]: sorted }));
      setHasMoreByRoom((prev) => ({ ...prev, [room]: Boolean(res.data?.hasMore) }));
    }
  }, [messagesByRoom]);

  const saveConfig = useCallback(async (patch: DovetPluginConfigPatch): Promise<boolean> => {
    setSavingConfig(true);
    try {
      const res = await updateDovetPluginConfig(patch);
      if (!res.ok || !res.data?.config) {
        onToastRef.current(res.message ?? '保存 Dovet 插件配置失败');
        return false;
      }
      setConfig(res.data.config);
      return true;
    } finally {
      setSavingConfig(false);
    }
  }, []);

  const probeConnection = useCallback(
    (draft?: { serverUrl?: string; authCode?: string; clearAuthCode?: boolean }) => probeDovetPlugin(draft),
    [],
  );

  const sendText = useCallback(async (text: string, opts?: { room?: string; summary?: string; sessionId?: string }): Promise<boolean> => {
    const room = opts?.room ?? activeRoomRef.current;
    setSending(true);
    try {
      const res = await sendDovetTextRemote({ text, room, summary: opts?.summary, sessionId: opts?.sessionId });
      if (!res.ok) {
        onToastRef.current(res.message ?? '发送文本到 Dovet 失败');
        return false;
      }
      void refreshRoom(room, { silent: true });
      return true;
    } finally {
      setSending(false);
    }
  }, [refreshRoom]);

  const deliverFile = useCallback(async (
    path: string,
    opts?: { workspacePath?: string; room?: string; summary?: string },
  ): Promise<boolean> => {
    const room = opts?.room ?? configRef.current.defaultRoom ?? 'osmat';
    setSending(true);
    try {
      const res = await deliverWorkspaceFileRemote({
        path,
        room,
        workspacePath: opts?.workspacePath,
        summary: opts?.summary,
      });
      if (!res.ok) {
        onToastRef.current(res.message ?? '交付文件到 Dovet 失败');
        return false;
      }
      onToastRef.current(`已发送到 Dovet（${room || '设备互传'}）`);
      void refreshRoom(room, { silent: true });
      return true;
    } finally {
      setSending(false);
    }
  }, [refreshRoom]);

  const uploadFiles = useCallback(async (
    files: File[],
    opts?: { room?: string; summary?: string; allowSidecar?: boolean },
  ): Promise<boolean> => {
    if (files.length === 0) return false;
    const room = opts?.room ?? activeRoomRef.current;
    setSending(true);
    let anyOk = false;
    try {
      for (const file of files) {
        const res = await uploadDovetFileRemote({
          file,
          fileName: file.name || `paste-${Date.now()}.png`,
          room,
          summary: opts?.summary,
          allowSidecar: opts?.allowSidecar,
        });
        if (res.ok) {
          anyOk = true;
        } else {
          onToastRef.current(res.message ?? `上传 ${file.name} 失败`);
        }
      }
      if (anyOk) void refreshRoom(room, { silent: true });
      return anyOk;
    } finally {
      setSending(false);
    }
  }, [refreshRoom]);

  const pullMessageToWorkspace = useCallback(async (p: {
    messageId: number;
    room: string;
    workspacePath?: string;
  }): Promise<DovetPullWorkspaceResult | null> => {
    const res = await pullDovetFileToWorkspaceRemote(p);
    if (!res.ok || !res.data) {
      onToastRef.current(res.message ?? '拉取 Dovet 文件到工作区失败');
      return null;
    }
    return res.data;
  }, []);

  const createChannel = useCallback(async (room: string, input: DovetChannelUpsertInput): Promise<boolean> => {
    const res = await upsertDovetChannelRemote(room, input);
    if (!res.ok || !res.data?.channel) {
      onToastRef.current(res.message ?? '创建 Dovet 频道失败');
      return false;
    }
    const created = res.data.channel;
    setChannels((prev) => {
      const idx = prev.findIndex((c) => c.room === created.room);
      if (idx >= 0) {
        const next = [...prev];
        next[idx] = created;
        return next;
      }
      return [...prev, created];
    });
    selectRoom(created.room);
    return true;
  }, [selectRoom]);

  const deleteChannel = useCallback(async (room: string): Promise<boolean> => {
    const res = await removeDovetChannelRemote(room);
    if (!res.ok) {
      onToastRef.current(res.message ?? '删除频道失败');
      return false;
    }
    setChannels((prev) => prev.filter((c) => c.room !== room));
    if (activeRoomRef.current === room) selectRoom('osmat');
    return true;
  }, [selectRoom]);

  const revokeMessage = useCallback(async (id: number, room: string): Promise<boolean> => {
    const res = await revokeDovetMessageRemote(id, room);
    if (!res.ok) {
      onToastRef.current(res.message ?? '撤回消息失败');
      return false;
    }
    setMessagesByRoom((prev) => ({
      ...prev,
      [room]: (prev[room] ?? []).filter((m) => m.id !== id),
    }));
    return true;
  }, []);

  const totalUnread = useMemo(
    () => Object.values(unreadByRoom).reduce((sum, n) => sum + (n > 0 ? n : 0), 0),
    [unreadByRoom],
  );
  const osmatUnread = unreadByRoom.osmat ?? 0;

  return {
    config,
    channels,
    activeRoom,
    messagesByRoom,
    hasMoreByRoom,
    unreadByRoom,
    totalUnread,
    osmatUnread,
    streamState,
    loadingRoom,
    sending,
    savingConfig,
    selectRoom,
    reloadConfig,
    saveConfig,
    probeConnection,
    refreshRoom,
    refreshChannels,
    loadOlderMessages,
    sendText,
    deliverFile,
    uploadFiles,
    pullMessageToWorkspace,
    createChannel,
    deleteChannel,
    revokeMessage,
    markRoomRead,
  };
}
