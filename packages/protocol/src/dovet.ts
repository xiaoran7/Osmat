/**
 * Osmat v2.5.2 — Built-in Dovet Relay Protocol v2 Contracts (`dovet.ts`).
 * Pure zero-dependency isomorphic types shared across `@osmat/plugins`, `@osmat/server`, and `@osmat/web`.
 * Author: Tanner
 */

export type DovetChannelKind = 'device_pair' | 'agent' | 'meeting' | 'custom';
export type DovetChannelAccent = 'blue' | 'osmanthus' | 'emerald' | 'violet' | 'amber';
export type DovetConfigSource = 'saved' | 'env' | 'local-file' | 'default';

export interface DovetPluginConfig {
  enabled: boolean;
  serverUrl: string;
  authCode: string;
  defaultRoom: string;
  senderId: string;
  senderName: string;
  autoDiscoverLocalConfig: boolean;
  enableAgentTools: boolean;
}

export interface DovetPluginConfigPatch {
  enabled?: boolean;
  serverUrl?: string;
  authCode?: string;
  clearAuthCode?: boolean;
  defaultRoom?: string;
  senderId?: string;
  senderName?: string;
  autoDiscoverLocalConfig?: boolean;
  enableAgentTools?: boolean;
}

export interface PublicDovetPluginConfig {
  enabled: boolean;
  serverUrl: string;
  effectiveServerUrl: string;
  hasAuthCode: boolean;
  authCodePreview: string;
  defaultRoom: string;
  senderId: string;
  senderName: string;
  autoDiscoverLocalConfig: boolean;
  enableAgentTools: boolean;
  configSource: DovetConfigSource;
  discoveredLocalPath?: string;
}

export interface DovetChannelRecord {
  room: string;
  title: string;
  kind: DovetChannelKind;
  subtitle: string;
  accent: DovetChannelAccent;
  pinned: boolean;
  builtin: boolean;
  updatedAt?: number;
}

export interface DovetChannelUpsertInput {
  title?: string;
  kind?: DovetChannelKind;
  subtitle?: string;
  accent?: DovetChannelAccent;
  pinned?: boolean;
}

export interface DovetRoomSummary {
  room: string;
  count: number;
  latestId?: number;
  latestTime?: number;
  title?: string;
  kind?: DovetChannelKind;
  subtitle?: string;
  accent?: DovetChannelAccent;
  pinned?: boolean;
  builtin?: boolean;
}

export interface DovetMessageMeta {
  kind?: string;
  source?: string;
  workspace?: string;
  summary?: string;
  sessionId?: string;
  clientMessageId?: string;
  role?: string;
  round?: number;
  replyTo?: number;
  [key: string]: unknown;
}

export interface DovetMessageItem {
  id: number;
  type: 'text' | 'file';
  room: string;
  sender: string;
  senderName?: string;
  time: number;
  text?: string;
  name?: string;
  size?: number;
  cache?: string;
  expire?: number;
  thumbnail?: string;
  meta?: DovetMessageMeta;
}

export interface DovetMessagesPage {
  room: string;
  items: DovetMessageItem[];
  hasMore: boolean;
  total: number;
}

export interface DovetProbeResult {
  ok: boolean;
  serverUrl: string;
  latencyMs: number;
  protocolVersion?: number;
  capabilities?: string[];
  authRequired?: boolean;
  authValid?: boolean;
  roomsCount?: number;
  configSource?: DovetConfigSource;
  error?: string;
  message?: string;
}

export interface DovetDeliverResult {
  ok: boolean;
  room: string;
  sender: string;
  senderName: string;
  textMessageId?: number;
  fileMessageId?: number;
  fileName?: string;
  fileSize?: number;
  cache?: string;
  fileUrl?: string;
  textUrl?: string;
}

export interface DovetPullWorkspaceResult {
  ok: boolean;
  room: string;
  messageId: number;
  fileName: string;
  relativePath: string;
  bytesWritten: number;
  mimeHint?: string;
  textPreview?: string;
  textTruncated?: boolean;
}

export type DovetLiveStreamEvent =
  | { type: 'connected'; mode: 'ws' | 'poll'; protocolVersion?: number; capabilities?: string[] }
  | { type: 'receive'; message: DovetMessageItem }
  | { type: 'revoke'; id: number; room: string }
  | { type: 'channelUpserted'; channel: DovetChannelRecord }
  | { type: 'channelRemoved'; room: string }
  | { type: 'status'; state: 'reconnecting' | 'error'; message?: string };
