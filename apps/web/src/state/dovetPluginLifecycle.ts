/**
 * Pure lifecycle, mode-isolation, store contract types, and state-update helpers for `useDovetPluginStore.ts`.
 * Author: Tanner
 */
import type {
  DovetChannelRecord,
  DovetChannelUpsertInput,
  DovetPluginConfigPatch,
  DovetProbeResult,
  DovetPullWorkspaceResult,
  PublicDovetPluginConfig,
} from '@osmat/protocol';
import type { DovetProbeDraft, DovetRequestOptions } from '../lib/dovetPluginClient';
import type { RoomPage } from './dovetRoomPageModel';

export const BUILTIN_CHANNELS_FALLBACK: readonly DovetChannelRecord[] = [
  { room: '', title: '设备互传', kind: 'device_pair', subtitle: '手机与电脑实时互传', accent: 'blue', pinned: true, builtin: true },
  { room: 'osmat', title: 'Osmat', kind: 'agent', subtitle: 'Osma 产物交付与素材投喂', accent: 'osmanthus', pinned: true, builtin: true },
];

export interface DovetUploadBatchResult {
  ok: boolean;
  deliveredCount: number;
  failedCount: number;
  totalCount: number;
  succeeded: Array<{ file: File; fileName: string; clientMessageId: string }>;
  failed: Array<{ file: File; fileName: string; clientMessageId: string; message: string }>;
}

export interface DovetPluginStore {
  config: PublicDovetPluginConfig;
  configLoaded?: boolean;
  channels: DovetChannelRecord[];
  activeRoom: string;
  serviceRevision: number;
  roomScopeKey: string;
  roomPages: ReadonlyMap<string, RoomPage>;
  roomErrors?: ReadonlyMap<string, string>;
  unreadByRoom: ReadonlyMap<string, number>;
  totalUnread: number;
  osmatUnread: number;
  streamState: 'idle' | 'live' | 'poll' | 'reconnecting' | 'error';
  streamNonce?: number;
  loadingRoom: boolean;
  loadingOlderRooms?: ReadonlySet<string>;
  sending: boolean;
  sendingText: boolean;
  uploadingFiles: boolean;
  savingConfig: boolean;
  selectRoom: (room: string) => void;
  reloadConfig: () => Promise<void>;
  saveConfig: (patch: DovetPluginConfigPatch) => Promise<boolean>;
  probeConnection: (
    draft?: DovetProbeDraft,
    options?: DovetRequestOptions,
  ) => Promise<DovetProbeResult>;
  refreshRoom: (room?: string, opts?: { silent?: boolean }) => Promise<void>;
  refreshChannels: () => Promise<void>;
  reconnectStream?: () => void;
  loadOlderMessages: (room?: string) => Promise<void>;
  sendText: (text: string, opts?: { room?: string; summary?: string; sessionId?: string; clientMessageId?: string }) => Promise<boolean>;
  deliverFile: (path: string, opts?: { workspacePath?: string; room?: string; summary?: string; clientMessageId?: string }) => Promise<boolean>;
  uploadFiles: (files: File[], opts?: { room?: string; summary?: string; allowSidecar?: boolean }) => Promise<DovetUploadBatchResult>;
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

export type DovetPageRequestResult =
  | { ok: true; page: RoomPage }
  | { ok: false; aborted: boolean; error: string };

export function isDovetModeBlocked(connectionMode: string): boolean {
  return connectionMode === 'browser-local' || connectionMode === 'platform-gateway';
}

export function canRunDovetAction(enabled: boolean, connectionMode: string): boolean {
  return enabled && !isDovetModeBlocked(connectionMode);
}

export function canProbeDovet(
  enabled: boolean,
  connectionMode: string,
  draft?: DovetProbeDraft,
): boolean {
  if (isDovetModeBlocked(connectionMode)) return false;
  return enabled || Boolean(draft?.serverUrl?.trim());
}

export function createBlockedDovetProbeResult(
  connectionMode: string,
  draft?: DovetProbeDraft,
): DovetProbeResult {
  const modeBlocked = isDovetModeBlocked(connectionMode);
  return {
    ok: false,
    serverUrl: draft?.serverUrl?.trim() ?? '',
    latencyMs: 0,
    error: modeBlocked ? 'DOVET_MODE_BLOCKED' : 'DOVET_DISABLED',
    message: modeBlocked ? '当前连接模式不支持 Dovet 插件' : 'Dovet 插件未启用',
  };
}

export function createEmptyFailedUploadBatchResult(): DovetUploadBatchResult {
  return { ok: false, deliveredCount: 0, failedCount: 0, totalCount: 0, succeeded: [], failed: [] };
}

export function shouldResetDovetStateOnConfigChange(
  prev: PublicDovetPluginConfig,
  next: PublicDovetPluginConfig,
  authChanged = false,
): boolean {
  return Boolean(
    prev.enabled && (
      !next.enabled ||
      prev.effectiveServerUrl !== next.effectiveServerUrl ||
      prev.senderId !== next.senderId ||
      prev.hasAuthCode !== next.hasAuthCode ||
      prev.authCodePreview !== next.authCodePreview ||
      authChanged
    ),
  );
}

export function roomKey(config: PublicDovetPluginConfig, room: string): string {
  return `dovet:${JSON.stringify([config.effectiveServerUrl, config.senderId, room])}`;
}

export function createDovetClientMessageId(): string {
  if (typeof globalThis.crypto?.randomUUID === 'function') {
    return `dovet-${globalThis.crypto.randomUUID()}`;
  }
  return `dovet-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 12)}`;
}

export function fileIntentFingerprint(room: string, file: File): string {
  return `${room}\0${file.name}\0${file.size}\0${file.lastModified}`;
}

export function formatDovetRoomError(outcome: {
  status?: number;
  code?: string;
  message?: string;
}): string {
  const message = outcome.message?.trim();
  if (message) return message;
  if (typeof outcome.status === 'number' && outcome.status > 0) {
    return `HTTP ${outcome.status}`;
  }
  const code = outcome.code?.trim();
  if (code) return code;
  return '加载房间消息失败';
}

export function upsertDovetChannelRecord(
  prev: DovetChannelRecord[],
  channel: DovetChannelRecord,
): DovetChannelRecord[] {
  const idx = prev.findIndex((c) => c.room === channel.room);
  if (idx >= 0) {
    const next = [...prev];
    next[idx] = channel;
    return next;
  }
  return [...prev, channel];
}

export function deleteMapKey<K, V>(prev: Map<K, V>, key: K): Map<K, V> {
  if (!prev.has(key)) return prev;
  const next = new Map(prev);
  next.delete(key);
  return next;
}

export function deleteSetItem<T>(prev: Set<T>, item: T): Set<T> {
  if (!prev.has(item)) return prev;
  const next = new Set(prev);
  next.delete(item);
  return next;
}
