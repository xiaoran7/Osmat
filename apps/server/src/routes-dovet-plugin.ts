/**
 * Osmat v2.5.2 — Built-in Dovet Relay v2 HTTP Proxy, Workspace Bridge & SSE Live Stream (`routes-dovet-plugin.ts`).
 * - Proxies Dovet Relay v2 (`/v1/plugins/dovet/*`) so browser UI never touches plaintext auth codes.
 * - Workspace delivery & pull strictly enforce workspace jail + hard security fence + sidecar noise guard.
 * - Proxied file serving applies `X-Content-Type-Options: nosniff` and forces `attachment` + sandbox CSP on active HTML/SVG.
 * - Real-time SSE bridge (`/v1/plugins/dovet/stream`) fans out upstream Relay v2 WS `/push?rooms=*` events with clean teardown.
 * Author: Tanner
 */
import type { IncomingMessage, ServerResponse } from 'node:http';
import { extname, resolve } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { ReadableStream as WebReadableStream } from 'node:stream/web';
import type { DovetChannelUpsertInput, DovetLiveStreamEvent, DovetMessageMeta } from '@osmat/protocol';
import {
  DOVET_CACHE_UUID_RE,
  DovetRelayClient,
  DovetRelayError,
  describeFetchError,
  normalizeDovetChannel,
  normalizeDovetMessage,
  normalizeDovetRoom,
  normalizeDovetServerUrl,
  redactUrlSecretsInMessage,
} from '@osmat/plugins';
import type { DovetPluginStore } from './dovet-plugin-store.js';
import {
  getDovetSendDeduplicator,
  normalizeClientMessageId,
  reconcileDovetMessageByClientId,
} from './dovet-send-dedup.js';
import {
  deliverWorkspaceFileViaDovet,
  pullDovetFileToWorkspace,
  resolveJailedWorkspaceFile,
} from './dovet-workspace-bridge.js';
import { createProxyAwareServerFetch } from './outbound-http.js';
import { maskSecretKey } from './product-store.js';
import {
  HttpPayloadError,
  hasSameUrlOrigin,
  isMaskedApiKeyPlaceholder,
  readJsonBody,
  sendJson,
} from './routes-v2.js';
import type { RegisteredWorkspaceBrowser } from './workspace-browser.js';
import type { NodeWorkspaceOperations } from './workspace-ops.js';

export { deliverWorkspaceFileViaDovet, pullDovetFileToWorkspace, resolveJailedWorkspaceFile };

const MAX_PROXY_UPLOAD_BYTES = 64 * 1024 * 1024;
const WS_CONNECT_TIMEOUT_MS = 15_000;
const SAFE_INLINE_EXTS = new Set(['.png', '.jpg', '.jpeg', '.webp', '.gif', '.avif', '.bmp', '.ico', '.pdf', '.txt', '.md', '.json', '.mp4', '.webm', '.mp3', '.wav', '.ogg']);
const activeSseCleanupsByStore = new WeakMap<DovetPluginStore, Set<() => void>>();

function getStoreSseCleanups(store: DovetPluginStore): Set<() => void> {
  let set = activeSseCleanupsByStore.get(store);
  if (!set) {
    set = new Set();
    activeSseCleanupsByStore.set(store, set);
  }
  return set;
}

function closeStoreSseBridges(store: DovetPluginStore): void {
  const set = activeSseCleanupsByStore.get(store);
  if (!set || set.size === 0) return;
  for (const close of Array.from(set)) {
    try { close(); } catch { /* ignore */ }
  }
}

export interface DovetPluginRouteContext {
  dovetPluginStore: DovetPluginStore;
  workspace: NodeWorkspaceOperations;
  workspaceBrowser?: RegisteredWorkspaceBrowser;
  dataDir?: string | null;
  sseCleanups?: Set<() => void>;
  fetchImpl?: typeof fetch;
  onConfigChanged?: () => void;
}

function sendDovetError(res: ServerResponse, err: unknown): void {
  if (err instanceof HttpPayloadError) {
    sendJson(res, err.statusCode, { ok: false, code: err.errorCode, error: err.errorCode, message: err.message });
    return;
  }
  if (err instanceof DovetRelayError) {
    const status = err.status >= 400 && err.status <= 599 ? err.status : 400;
    sendJson(res, status, {
      ok: false,
      code: err.code,
      error: err.code,
      ...(err.causeCode ? { causeCode: err.causeCode } : {}),
      message: err.message,
      ...(err.detail ? { detail: err.detail } : {}),
    });
    return;
  }
  const info = describeFetchError(err);
  sendJson(res, 500, {
    ok: false,
    code: 'DOVET_INTERNAL_ERROR',
    error: 'DOVET_INTERNAL_ERROR',
    causeCode: info.code,
    message: info.detail,
  });
}

function createConfiguredClient(ctx: DovetPluginRouteContext): DovetRelayClient {
  const raw = ctx.dovetPluginStore.getRawConfig();
  if (!raw.enabled) {
    throw new DovetRelayError('DOVET_PLUGIN_DISABLED', 'Dovet 跨端互传插件尚未启用，请先在「设置 -> Dovet 跨端互传」开启。', 400);
  }
  const eff = ctx.dovetPluginStore.resolveEffectiveConnection();
  return new DovetRelayClient({
    serverUrl: eff.serverUrl,
    authCode: eff.authCode,
    defaultSender: eff.senderId,
    defaultSenderName: eff.senderName,
    fetchImpl: createProxyAwareServerFetch(ctx.fetchImpl),
  });
}

function resolveWorkspaceRoot(ctx: DovetPluginRouteContext, requestedWs?: unknown): string {
  if (typeof requestedWs === 'string' && requestedWs.trim()) {
    const reg = ctx.workspaceBrowser?.resolveRegisteredWorkspacePath(requestedWs.trim());
    if (reg) return reg;
    const abs = resolve(requestedWs.trim());
    const def = ctx.workspace.rootDir;
    if ((process.platform === 'win32' ? abs.toLowerCase() : abs) === (process.platform === 'win32' ? def.toLowerCase() : def)) {
      return def;
    }
    throw new DovetRelayError('DOVET_WORKSPACE_FORBIDDEN', '目标工作区未登记，拒绝越界访问。', 403);
  }
  return ctx.workspace.rootDir;
}

async function readRawBinaryBody(req: IncomingMessage, maxBytes: number, timeoutMs = 120_000): Promise<Uint8Array> {
  return new Promise((resolveBuf, rejectBuf) => {
    const chunks: Buffer[] = [];
    let total = 0;
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      rejectBuf(new HttpPayloadError(408, 'DOVET_UPLOAD_BODY_TIMEOUT', '上传请求体读取超时。'));
      req.destroy?.();
    }, timeoutMs);
    timer.unref?.();

    const finishErr = (err: unknown): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      rejectBuf(err);
    };

    req.on('data', (chunk: Buffer) => {
      if (settled) return;
      total += chunk.length;
      if (total > maxBytes) {
        req.resume();
        finishErr(new HttpPayloadError(413, 'DOVET_PROXY_UPLOAD_TOO_LARGE', `浏览器代理上传超过 ${Math.round(maxBytes / 1024 / 1024)} MB 上限。`));
        return;
      }
      chunks.push(chunk);
    });
    req.on('error', finishErr);
    req.on('aborted', () => finishErr(new HttpPayloadError(400, 'DOVET_UPLOAD_ABORTED', '上传连接已中断。')));
    req.on('end', () => {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        resolveBuf(new Uint8Array(Buffer.concat(chunks, total)));
      }
    });
  });
}

function decodeHeaderValue(raw: string | string[] | undefined): string {
  const s = (Array.isArray(raw) ? (raw[0] ?? '') : (raw ?? '')).trim();
  if (!s) return '';
  if (s.includes('%')) {
    try { return decodeURIComponent(s); } catch { return s; }
  }
  return s;
}

function writeSseEvent(res: ServerResponse, ev: DovetLiveStreamEvent): void {
  if (res.writableEnded) return;
  res.write(`event: ${ev.type}\ndata: ${JSON.stringify(ev)}\n\n`);
}

function attachDovetLiveSseBridge(
  req: IncomingMessage,
  res: ServerResponse,
  client: DovetRelayClient,
  ctx: DovetPluginRouteContext,
): void {
  res.socket?.setNoDelay(true);
  res.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no',
  });
  res.flushHeaders?.();

  let closed = false;
  let authFailed = false;
  let activeWs: WebSocket | null = null;
  let connectTimer: ReturnType<typeof setTimeout> | null = null;
  let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  let attempt = 0;

  const clearConnectTimer = (): void => {
    if (connectTimer !== null) {
      clearTimeout(connectTimer);
      connectTimer = null;
    }
  };

  const heartbeat = setInterval(() => {
    if (!closed && !res.writableEnded) res.write(': ping\n\n');
  }, 25_000);
  heartbeat.unref?.();

  const onResClose = (): void => {
    if (!res.writableEnded) cleanup();
  };
  const onReqClose = (): void => {
    if (req.destroyed && !req.complete && !res.writableEnded) cleanup();
  };

  const storeCleanups = getStoreSseCleanups(ctx.dovetPluginStore);

  const cleanup = (): void => {
    if (closed) return;
    closed = true;
    clearInterval(heartbeat);
    clearConnectTimer();
    if (reconnectTimer !== null) {
      clearTimeout(reconnectTimer);
      reconnectTimer = null;
    }
    if (activeWs) {
      try { activeWs.close(); } catch { /* ignore */ }
      activeWs = null;
    }
    res.off('close', onResClose);
    req.off('aborted', cleanup);
    req.off('close', onReqClose);
    ctx.sseCleanups?.delete(cleanup);
    storeCleanups.delete(cleanup);
    if (!res.writableEnded) res.end();
  };

  ctx.sseCleanups?.add(cleanup);
  storeCleanups.add(cleanup);
  res.on('close', onResClose);
  req.on('aborted', cleanup);
  req.on('close', onReqClose);

  const WsCtor = globalThis.WebSocket;
  // When running with custom mocked fetchImpl in tests or without global WebSocket, emit poll-mode status cleanly.
  if (typeof WsCtor !== 'function' || ctx.fetchImpl !== undefined) {
    writeSseEvent(res, { type: 'connected', mode: 'poll' });
    return;
  }

  const connectUpstream = (): void => {
    if (closed || authFailed) return;
    try {
      const ws = new WsCtor(client.buildWsPushUrl('*'));
      activeWs = ws;
      const scheduleReconnect = () => {
        if (closed || authFailed || activeWs !== ws) return;
        clearConnectTimer();
        activeWs = null;
        attempt += 1;
        const delayMs = Math.min(30_000, 1_500 * Math.min(16, 2 ** Math.min(attempt - 1, 4)));
        writeSseEvent(res, { type: 'status', state: 'reconnecting', message: `Dovet 实时流重连中 (${Math.round(delayMs / 1000)}s)...` });
        reconnectTimer = setTimeout(() => {
          reconnectTimer = null;
          connectUpstream();
        }, delayMs);
        reconnectTimer.unref?.();
      };
      clearConnectTimer();
      connectTimer = setTimeout(() => {
        connectTimer = null;
        if (closed || authFailed || activeWs !== ws) return;
        try { ws.close(); } catch { /* ignore */ }
        scheduleReconnect();
      }, WS_CONNECT_TIMEOUT_MS);
      connectTimer.unref?.();
      ws.addEventListener('open', () => {
        if (closed || authFailed || activeWs !== ws) {
          try { ws.close(); } catch { /* ignore */ }
          return;
        }
        clearConnectTimer();
        attempt = 0;
        writeSseEvent(res, { type: 'connected', mode: 'ws' });
      });
      ws.addEventListener('message', (evt) => {
        if (closed || authFailed || activeWs !== ws || typeof evt.data !== 'string') return;
        let parsed: Record<string, unknown>;
        try { parsed = JSON.parse(evt.data) as Record<string, unknown>; } catch { return; }
        const evName = parsed.event;
        if (evName === 'receive' && parsed.data) {
          writeSseEvent(res, { type: 'receive', message: normalizeDovetMessage(parsed.data) });
        } else if (evName === 'revoke' && parsed.data && typeof parsed.data === 'object') {
          const d = parsed.data as Record<string, unknown>;
          writeSseEvent(res, { type: 'revoke', id: Number(d.id) || 0, room: typeof d.room === 'string' ? d.room : '' });
        } else if (evName === 'channelUpserted' && parsed.data) {
          writeSseEvent(res, { type: 'channelUpserted', channel: normalizeDovetChannel(parsed.data) });
        } else if (evName === 'channelRemoved' && parsed.data && typeof parsed.data === 'object') {
          const d = parsed.data as Record<string, unknown>;
          writeSseEvent(res, { type: 'channelRemoved', room: typeof d.room === 'string' ? d.room : '' });
        } else if (evName === 'forbidden') {
          authFailed = true;
          clearConnectTimer();
          if (activeWs === ws) activeWs = null;
          writeSseEvent(res, { type: 'status', state: 'error', message: 'Dovet 实时通道鉴权失败，请检查访问密码。' });
          try { ws.close(); } catch { /* ignore */ }
        }
      });
      ws.addEventListener('close', scheduleReconnect);
      ws.addEventListener('error', () => { /* close event handles reconnect */ });
    } catch (err) {
      const raw = err instanceof Error ? err.message : String(err);
      writeSseEvent(res, { type: 'status', state: 'error', message: redactUrlSecretsInMessage(raw) });
    }
  };

  connectUpstream();
}

export async function handleDovetPluginRoute(
  req: IncomingMessage,
  res: ServerResponse,
  reqUrl: URL,
  ctx: DovetPluginRouteContext,
): Promise<boolean> {
  const { pathname, searchParams } = reqUrl;
  if (!pathname.startsWith('/v1/plugins/dovet')) return false;
  const method = (req.method ?? 'GET').toUpperCase();

  try {
    if (method === 'GET' && pathname === '/v1/plugins/dovet/config') {
      sendJson(res, 200, { ok: true, config: ctx.dovetPluginStore.getPublicConfig() });
      return true;
    }

    if (method === 'PATCH' && pathname === '/v1/plugins/dovet/config') {
      const body = await readJsonBody(req);
      const prevRaw = ctx.dovetPluginStore.getRawConfig();
      const prevEff = ctx.dovetPluginStore.resolveEffectiveConnection();
      const rawAuthCode = typeof body.authCode === 'string' ? body.authCode : '';
      const isMaskedAuth =
        Boolean(rawAuthCode) &&
        (isMaskedApiKeyPlaceholder(rawAuthCode, maskSecretKey(prevRaw.authCode)) ||
          isMaskedApiKeyPlaceholder(rawAuthCode, maskSecretKey(prevEff.authCode)));
      const updated = ctx.dovetPluginStore.updateConfig({
        ...(typeof body.enabled === 'boolean' ? { enabled: body.enabled } : {}),
        ...(typeof body.serverUrl === 'string' ? { serverUrl: body.serverUrl } : {}),
        ...(rawAuthCode && !isMaskedAuth ? { authCode: rawAuthCode } : {}),
        ...(body.clearAuthCode === true ? { clearAuthCode: true } : {}),
        ...(typeof body.defaultRoom === 'string' ? { defaultRoom: body.defaultRoom } : {}),
        ...(typeof body.senderId === 'string' ? { senderId: body.senderId } : {}),
        ...(typeof body.senderName === 'string' ? { senderName: body.senderName } : {}),
        ...(typeof body.autoDiscoverLocalConfig === 'boolean' ? { autoDiscoverLocalConfig: body.autoDiscoverLocalConfig } : {}),
        ...(typeof body.enableAgentTools === 'boolean' ? { enableAgentTools: body.enableAgentTools } : {}),
      });
      const nextRaw = ctx.dovetPluginStore.getRawConfig();
      const nextEff = ctx.dovetPluginStore.resolveEffectiveConnection();
      if (
        !nextRaw.enabled ||
        prevRaw.enabled !== nextRaw.enabled ||
        prevEff.serverUrl !== nextEff.serverUrl ||
        prevEff.authCode !== nextEff.authCode
      ) {
        closeStoreSseBridges(ctx.dovetPluginStore);
      }
      ctx.onConfigChanged?.();
      sendJson(res, 200, { ok: true, config: updated });
      return true;
    }

    if (method === 'POST' && pathname === '/v1/plugins/dovet/probe') {
      const body = await readJsonBody(req);
      const storedRaw = ctx.dovetPluginStore.getRawConfig();
      const eff = ctx.dovetPluginStore.resolveEffectiveConnection();
      const hasOverrideUrl = typeof body.serverUrl === 'string' && body.serverUrl.trim().length > 0;
      const serverUrl = hasOverrideUrl ? normalizeDovetServerUrl(body.serverUrl as string) : eff.serverUrl;
      const canReuseStoredAuth = !hasOverrideUrl || (Boolean(eff.serverUrl) && hasSameUrlOrigin(serverUrl, eff.serverUrl));
      const rawAuthCode = typeof body.authCode === 'string' ? body.authCode.replace(/[\r\n]/g, '').trim() : '';
      const isMaskedAuth =
        Boolean(rawAuthCode) &&
        (isMaskedApiKeyPlaceholder(rawAuthCode, maskSecretKey(storedRaw.authCode)) ||
          isMaskedApiKeyPlaceholder(rawAuthCode, maskSecretKey(eff.authCode)));
      const authCode =
        body.clearAuthCode === true
          ? ''
          : rawAuthCode && !isMaskedAuth
            ? rawAuthCode
            : (canReuseStoredAuth ? eff.authCode : '');
      const client = new DovetRelayClient({
        serverUrl,
        authCode,
        fetchImpl: createProxyAwareServerFetch(ctx.fetchImpl),
      });
      const probe = await client.probe();
      sendJson(res, 200, { ...probe, configSource: eff.configSource });
      return true;
    }

    const client = createConfiguredClient(ctx);

    if (method === 'GET' && pathname === '/v1/plugins/dovet/stream') {
      attachDovetLiveSseBridge(req, res, client, ctx);
      return true;
    }

    if (method === 'GET' && pathname === '/v1/plugins/dovet/rooms') {
      const rooms = await client.listRooms();
      sendJson(res, 200, { ok: true, rooms });
      return true;
    }

    if (method === 'GET' && pathname === '/v1/plugins/dovet/channels') {
      const channels = await client.listChannels();
      sendJson(res, 200, { ok: true, channels });
      return true;
    }

    const channelMatch = pathname.match(/^\/v1\/plugins\/dovet\/channels\/([^/]+)$/);
    if (channelMatch) {
      const slug = decodeURIComponent(channelMatch[1]!);
      if (method === 'POST' || method === 'PUT') {
        const body = await readJsonBody(req);
        const input: DovetChannelUpsertInput = {
          ...(typeof body.title === 'string' ? { title: body.title } : {}),
          ...(typeof body.kind === 'string' ? { kind: body.kind as DovetChannelUpsertInput['kind'] } : {}),
          ...(typeof body.subtitle === 'string' ? { subtitle: body.subtitle } : {}),
          ...(typeof body.accent === 'string' ? { accent: body.accent as DovetChannelUpsertInput['accent'] } : {}),
          ...(typeof body.pinned === 'boolean' ? { pinned: body.pinned } : {}),
        };
        const channel = await client.upsertChannel(slug, input);
        sendJson(res, 200, { ok: true, channel });
        return true;
      }
      if (method === 'DELETE') {
        const result = await client.removeChannel(slug);
        sendJson(res, 200, { ok: true, ...result });
        return true;
      }
    }

    if (method === 'GET' && pathname === '/v1/plugins/dovet/messages') {
      const roomParam = searchParams.get('room');
      const limit = Number(searchParams.get('limit') ?? 30) || 30;
      const beforeRaw = searchParams.get('beforeId');
      const afterRaw = searchParams.get('afterId');
      const page = await client.listMessages({
        room: roomParam === null ? ctx.dovetPluginStore.getRawConfig().defaultRoom : roomParam,
        limit,
        ...(beforeRaw !== null && beforeRaw.trim() !== '' ? { beforeId: Number(beforeRaw) } : {}),
        ...(afterRaw !== null && afterRaw.trim() !== '' ? { afterId: Number(afterRaw) } : {}),
      });
      sendJson(res, 200, { ok: true, ...page });
      return true;
    }

    if (method === 'POST' && pathname === '/v1/plugins/dovet/text') {
      const body = await readJsonBody(req);
      const eff = ctx.dovetPluginStore.resolveEffectiveConnection();
      const summary = typeof body.summary === 'string' ? body.summary.trim().slice(0, 64) : '';
      const rawMeta = body.meta && typeof body.meta === 'object' && !Array.isArray(body.meta)
        ? (body.meta as DovetMessageMeta)
        : undefined;
      const clientMessageId = normalizeClientMessageId(
        body.clientMessageId ?? rawMeta?.clientMessageId ?? decodeHeaderValue(req.headers['x-dovet-idempotency-key']),
      );
      const room = normalizeDovetRoom(typeof body.room === 'string' ? body.room : eff.defaultRoom, eff.defaultRoom);
      const sender = typeof body.sender === 'string' ? body.sender : eff.senderId;
      const senderName = typeof body.senderName === 'string' ? body.senderName : eff.senderName;
      const meta: DovetMessageMeta = {
        kind: 'delivery',
        source: 'osmat',
        ...(summary ? { summary } : {}),
        ...rawMeta,
        ...(clientMessageId ? { clientMessageId } : {}),
      };
      const sendTask = () => client.sendText({
        text: typeof body.text === 'string' ? body.text : '',
        room,
        sender,
        senderName,
        meta,
      });
      const dedup = getDovetSendDeduplicator(ctx.dovetPluginStore);
      const delivered = clientMessageId
        ? await dedup.run(
          { serverUrl: client.serverUrl, room, operation: 'text', clientMessageId },
          () => sendTask(),
          () => reconcileDovetMessageByClientId({
            client,
            room,
            expectedType: 'text',
            clientMessageId,
            fallbackSender: sender,
            fallbackSenderName: senderName,
          }),
        )
        : await sendTask();
      sendJson(res, 200, delivered);
      return true;
    }

    if (method === 'POST' && pathname === '/v1/plugins/dovet/upload') {
      const eff = ctx.dovetPluginStore.resolveEffectiveConnection();
      const fileName = decodeHeaderValue(req.headers['x-dovet-filename']) || searchParams.get('filename') || 'upload.bin';
      const roomHeader = req.headers['x-dovet-room'];
      const roomRaw = roomHeader !== undefined ? decodeHeaderValue(roomHeader) : (searchParams.get('room') ?? eff.defaultRoom);
      const room = normalizeDovetRoom(roomRaw, eff.defaultRoom);
      const summary = decodeHeaderValue(req.headers['x-dovet-summary']).slice(0, 64);
      const sender = decodeHeaderValue(req.headers['x-dovet-sender']) || eff.senderId;
      const senderName = decodeHeaderValue(req.headers['x-dovet-sender-name']) || eff.senderName;
      const allowSidecar = decodeHeaderValue(req.headers['x-dovet-allow-sidecar']) === 'true';
      const clientMessageId = normalizeClientMessageId(
        decodeHeaderValue(req.headers['x-dovet-idempotency-key']) || searchParams.get('clientMessageId'),
      );
      const bytes = await readRawBinaryBody(req, MAX_PROXY_UPLOAD_BYTES);
      let reqAborted = false;
      const reqAbort = new AbortController();
      const onDisconnect = (): void => {
        if (!res.writableEnded) {
          reqAborted = true;
          reqAbort.abort(new Error('client_disconnected'));
        }
      };
      res.on('close', onDisconnect);
      req.on('aborted', onDisconnect);
      if (res.destroyed || res.writableEnded) {
        res.off('close', onDisconnect);
        req.off('aborted', onDisconnect);
        return true;
      }
      const uploadTask = (signal: AbortSignal) => client.uploadFileBytes({
        fileName,
        bytes,
        room,
        sender,
        senderName,
        allowSidecar,
        signal,
        meta: {
          kind: 'delivery',
          source: 'osmat-web',
          ...(summary ? { summary } : {}),
          ...(clientMessageId ? { clientMessageId } : {}),
        },
      });
      const dedup = getDovetSendDeduplicator(ctx.dovetPluginStore);
      let delivered;
      try {
        delivered = clientMessageId
          ? await dedup.run(
            { serverUrl: client.serverUrl, room, operation: 'upload', clientMessageId },
            uploadTask,
            () => reconcileDovetMessageByClientId({
              client,
              room,
              expectedType: 'file',
              clientMessageId,
              fallbackSender: sender,
              fallbackSenderName: senderName,
            }),
            { signal: reqAbort.signal },
          )
          : await uploadTask(reqAbort.signal);
      } catch (err) {
        if (reqAborted || res.writableEnded || res.destroyed) return true;
        throw err;
      } finally {
        res.off('close', onDisconnect);
        req.off('aborted', onDisconnect);
      }
      if (reqAborted || res.writableEnded || res.destroyed) return true;
      sendJson(res, 200, delivered);
      return true;
    }

    if (method === 'POST' && pathname === '/v1/plugins/dovet/deliver-workspace-file') {
      const body = await readJsonBody(req);
      const wsRoot = resolveWorkspaceRoot(ctx, body.workspacePath);
      const eff = ctx.dovetPluginStore.resolveEffectiveConnection();
      const room = normalizeDovetRoom(typeof body.room === 'string' ? body.room : eff.defaultRoom, eff.defaultRoom);
      const sender = typeof body.sender === 'string' ? body.sender : eff.senderId;
      const senderName = typeof body.senderName === 'string' ? body.senderName : eff.senderName;
      const clientMessageId = normalizeClientMessageId(
        body.clientMessageId ?? decodeHeaderValue(req.headers['x-dovet-idempotency-key']),
      );
      const deliverTask = () => deliverWorkspaceFileViaDovet({
        client,
        workspaceRoot: wsRoot,
        filePath: typeof body.path === 'string' ? body.path : '',
        room,
        summary: typeof body.summary === 'string' ? body.summary : undefined,
        sessionId: typeof body.sessionId === 'string' ? body.sessionId : undefined,
        clientMessageId,
        allowSidecar: body.allowSidecar === true,
        sender,
        senderName,
      });
      const dedup = getDovetSendDeduplicator(ctx.dovetPluginStore);
      const delivered = clientMessageId
        ? await dedup.run(
          { serverUrl: client.serverUrl, room, operation: 'deliver-workspace-file', clientMessageId },
          () => deliverTask(),
          () => reconcileDovetMessageByClientId({
            client,
            room,
            expectedType: 'file',
            clientMessageId,
            fallbackSender: sender,
            fallbackSenderName: senderName,
          }),
        )
        : await deliverTask();
      sendJson(res, 200, delivered);
      return true;
    }

    if (method === 'POST' && pathname === '/v1/plugins/dovet/pull-to-workspace') {
      const body = await readJsonBody(req);
      const wsRoot = resolveWorkspaceRoot(ctx, body.workspacePath);
      const eff = ctx.dovetPluginStore.resolveEffectiveConnection();
      const pulled = await pullDovetFileToWorkspace({
        client,
        workspaceRoot: wsRoot,
        messageId: Number(body.messageId),
        room: typeof body.room === 'string' ? body.room : eff.defaultRoom,
        targetPath: typeof body.targetPath === 'string' ? body.targetPath : undefined,
        dataDir: ctx.dataDir,
      });
      sendJson(res, 200, pulled);
      return true;
    }

    const revokeMatch = pathname.match(/^\/v1\/plugins\/dovet\/revoke\/(\d+)$/);
    if (method === 'DELETE' && revokeMatch) {
      const id = Number(revokeMatch[1]);
      const roomParam = searchParams.get('room');
      const result = await client.revokeMessage(id, roomParam === null ? ctx.dovetPluginStore.getRawConfig().defaultRoom : roomParam);
      sendJson(res, 200, { ok: true, ...result });
      return true;
    }

    const fileMatch = pathname.match(/^\/v1\/plugins\/dovet\/file\/([0-9a-f]{32})(?:\/(.+))?$/i);
    if (method === 'GET' && fileMatch) {
      const cache = fileMatch[1]!.toLowerCase();
      if (!DOVET_CACHE_UUID_RE.test(cache)) {
        throw new DovetRelayError('DOVET_INVALID_CACHE_ID', '无效的文件缓存标识。', 400);
      }
      const rawName = fileMatch[2] ? decodeURIComponent(fileMatch[2]) : `${cache}.bin`;
      const abort = new AbortController();
      const onResClose = (): void => {
        if (!res.writableEnded) abort.abort();
      };
      res.on('close', onResClose);
      let opened: Awaited<ReturnType<typeof client.openFileStream>>;
      try {
        opened = await client.openFileStream(cache, rawName, abort.signal);
      } catch (err) {
        res.off('close', onResClose);
        throw err;
      }
      if (abort.signal.aborted || res.writableEnded || res.destroyed) {
        res.off('close', onResClose);
        await opened.stream.cancel().catch(() => undefined);
        return true;
      }
      const ext = extname(opened.fileName).toLowerCase();
      const forceDownload = searchParams.get('download') === '1' || !SAFE_INLINE_EXTS.has(ext);
      const dispType = forceDownload ? 'attachment' : 'inline';
      const headers: Record<string, string> = {
        'Content-Type': forceDownload ? 'application/octet-stream' : opened.contentType,
        'Content-Disposition': `${dispType}; filename*=UTF-8''${encodeURIComponent(opened.fileName)}`,
        'X-Content-Type-Options': 'nosniff',
        'Content-Security-Policy': "default-src 'none'; sandbox",
        'Referrer-Policy': 'no-referrer',
        'Cache-Control': 'private, no-store',
      };
      if (opened.contentLength !== null) {
        headers['Content-Length'] = String(opened.contentLength);
      }
      res.writeHead(200, headers);
      res.flushHeaders();
      const nodeStream = Readable.fromWeb(opened.stream as unknown as WebReadableStream);
      try {
        await pipeline(nodeStream, res);
      } catch (err) {
        if (!res.destroyed && !res.writableEnded) {
          res.destroy(err instanceof Error ? err : undefined);
        }
      } finally {
        res.off('close', onResClose);
      }
      return true;
    }
  } catch (err) {
    if (res.writableEnded || res.destroyed || res.headersSent) return true;
    sendDovetError(res, err);
    return true;
  }

  return false;
}
