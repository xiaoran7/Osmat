/**
 * Osmat v2.5.2 — Isomorphic Dovet Relay v2 HTTP/WS Client (`dovet-client.ts`).
 * - Pure fetch + Uint8Array ESM client with ZERO Node-only dependencies.
 * - Uses `redirect: 'manual'` so `Authorization: Bearer` auth codes never leak across redirects.
 * Author: Tanner
 */
import type {
  DovetChannelRecord,
  DovetChannelUpsertInput,
  DovetDeliverResult,
  DovetMessageMeta,
  DovetMessagesPage,
  DovetProbeResult,
  DovetRoomSummary,
} from '@osmat/protocol';
import {
  DOVET_BUILTIN_CHANNELS,
  DOVET_CACHE_UUID_RE,
  DOVET_CHUNK_BYTES,
  DOVET_DEFAULT_ROOM,
  DOVET_DEFAULT_SENDER,
  DOVET_DEFAULT_SENDER_NAME,
  DOVET_MAX_FILE_BYTES,
  DovetRelayError,
  checkDovetSecurityFence,
  checkDovetSidecarNoise,
  normalizeDovetChannel,
  normalizeDovetMessage,
  normalizeDovetRoom,
  normalizeDovetSender,
  normalizeDovetServerUrl,
  sanitizeDovetFileName,
} from './dovet-guards.js';
import { describeFetchError, fetchWithIdempotentRetry, redactSecretsInErrorText } from './http-resilience.js';

export * from './dovet-guards.js';

export interface DovetOpenFileStreamOptions {
  headerTimeoutMs?: number;
  idleTimeoutMs?: number;
}

export interface DovetFileStreamResult {
  stream: ReadableStream<Uint8Array>;
  contentType: string;
  fileName: string;
  contentLength: number | null;
}

const DEFAULT_STREAM_IDLE_TIMEOUT_MS = 60_000;

function describeCallerAbort(reason: unknown): string {
  if (typeof reason === 'string') {
    const trimmed = reason.trim();
    return trimmed ? trimmed.slice(0, 180) : 'request aborted';
  }
  if (reason && typeof reason === 'object' && 'message' in reason && typeof (reason as { message?: unknown }).message === 'string') {
    const trimmed = (reason as { message: string }).message.trim();
    return trimmed ? trimmed.slice(0, 180) : 'request aborted';
  }
  return 'request aborted';
}

function createCallerAbortError(action: string, reason: unknown): DovetRelayError {
  const detail = describeCallerAbort(reason);
  return new DovetRelayError('DOVET_ABORTED', `${action}已取消: ${detail}`, 499, detail, 'ABORT_ERR');
}

export interface DovetRelayClientOptions {
  serverUrl: string;
  authCode?: string;
  defaultSender?: string;
  defaultSenderName?: string;
  timeoutMs?: number;
  maxRetries?: number;
  retryBaseDelayMs?: number;
  fetchImpl?: typeof fetch;
}

export class DovetRelayClient {
  public readonly serverUrl: string;
  private readonly authCode: string;
  private readonly defaultSender: string;
  private readonly defaultSenderName: string;
  private readonly timeoutMs: number;
  private readonly maxRetries: number;
  private readonly retryBaseDelayMs: number;
  private readonly fetchImpl: typeof fetch;

  constructor(options: DovetRelayClientOptions) {
    this.serverUrl = normalizeDovetServerUrl(options.serverUrl);
    this.authCode = String(options.authCode ?? '').replace(/[\r\n]/g, '').trim();
    this.defaultSender = normalizeDovetSender(options.defaultSender, DOVET_DEFAULT_SENDER);
    this.defaultSenderName = String(options.defaultSenderName ?? DOVET_DEFAULT_SENDER_NAME).trim() || DOVET_DEFAULT_SENDER_NAME;
    this.timeoutMs = Math.max(2_000, Math.min(120_000, options.timeoutMs ?? 20_000));
    this.maxRetries = options.maxRetries ?? 1;
    this.retryBaseDelayMs = options.retryBaseDelayMs ?? 200;
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch;
  }

  private redactErrorText(text: string): string {
    return redactSecretsInErrorText(text, this.authCode ? [this.authCode] : undefined);
  }

  private ensureServerUrl(): string {
    if (!this.serverUrl) {
      throw new DovetRelayError('DOVET_NOT_CONFIGURED', '尚未配置 Dovet 中转服务地址。', 400);
    }
    return this.serverUrl;
  }

  private buildHeaders(opts?: {
    contentType?: string;
    sender?: string;
    senderName?: string;
    meta?: DovetMessageMeta;
  }): Record<string, string> {
    const h: Record<string, string> = {
      'X-Sender-Device': normalizeDovetSender(opts?.sender, this.defaultSender),
      'Cache-Control': 'no-store',
    };
    const display = String(opts?.senderName ?? this.defaultSenderName).trim();
    if (display) h['X-Sender-Name'] = encodeURIComponent(Array.from(display).slice(0, 48).join(''));
    if (opts?.meta && Object.keys(opts.meta).length > 0) {
      h['X-Dovet-Meta'] = encodeURIComponent(JSON.stringify(opts.meta));
    }
    if (this.authCode) h.Authorization = `Bearer ${this.authCode}`;
    if (opts?.contentType) h['Content-Type'] = opts.contentType;
    return h;
  }

  private withRoom(path: string, room: string): string {
    const base = this.ensureServerUrl();
    return room ? `${base}${path}?room=${encodeURIComponent(room)}` : `${base}${path}`;
  }

  private async request(
    url: string,
    init: RequestInit,
    action: string,
    timeoutOverrideMs?: number,
    externalSignal?: AbortSignal,
    clearTimeoutOnHeaders = false,
  ): Promise<Response> {
    const timeout = timeoutOverrideMs ?? this.timeoutMs;
    const callerSignal = externalSignal ?? init.signal ?? undefined;
    const baseInit: RequestInit = { ...init };
    delete baseInit.signal;
    let resp: Response;
    try {
      resp = await fetchWithIdempotentRetry({
        fetchImpl: this.fetchImpl,
        url,
        init: baseInit,
        timeoutMs: timeout,
        externalSignal: callerSignal,
        maxRetries: this.maxRetries,
        retryBaseDelayMs: this.retryBaseDelayMs,
        clearTimeoutOnHeaders,
      });
    } catch (err) {
      if (callerSignal?.aborted) {
        throw createCallerAbortError(action, callerSignal.reason);
      }
      const info = describeFetchError(err, timeout, this.authCode);
      const detail = this.redactErrorText(info.detail);
      throw new DovetRelayError('DOVET_UNREACHABLE', `${action} 网络连接失败: ${detail}`, 502, detail, info.code);
    }
    if (resp.type === 'opaqueredirect' || (resp.status >= 300 && resp.status < 400)) {
      await resp.body?.cancel().catch(() => undefined);
      throw new DovetRelayError(
        'DOVET_REDIRECT_BLOCKED',
        `${action} 收到 HTTP ${resp.status} 重定向；为防止凭据泄漏，请直接填写最终 HTTPS 地址。`,
        502,
      );
    }
    if (resp.status === 401 || resp.status === 403) {
      await resp.body?.cancel().catch(() => undefined);
      throw new DovetRelayError('DOVET_AUTH_FAILED', 'Dovet 访问密码错误或未配置。', 401);
    }
    if (!resp.ok) {
      const text = await resp.text().catch(() => '');
      const safeDetail = this.redactErrorText(text.slice(0, 2048)).slice(0, 240);
      throw new DovetRelayError('DOVET_UPSTREAM_ERROR', `${action} 失败 (HTTP ${resp.status})`, resp.status, safeDetail);
    }
    return resp;
  }

  private async readJsonEnvelope(
    resp: Response,
    action: string,
    signal?: AbortSignal,
  ): Promise<Record<string, unknown>> {
    if (signal?.aborted) {
      await resp.body?.cancel().catch(() => undefined);
      throw createCallerAbortError(action, signal.reason);
    }
    let parsed: Record<string, unknown>;
    let onAbort: (() => void) | undefined;
    try {
      const jsonPromise = resp.json() as Promise<unknown>;
      const raw = signal
        ? await new Promise<unknown>((resolve, reject) => {
            onAbort = () => reject(createCallerAbortError(action, signal.reason));
            signal.addEventListener('abort', onAbort, { once: true });
            jsonPromise.then(resolve, reject);
          })
        : await jsonPromise;
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
        throw new Error('non-object JSON');
      }
      parsed = raw as Record<string, unknown>;
    } catch (err) {
      if (signal?.aborted) {
        throw err instanceof DovetRelayError && err.code === 'DOVET_ABORTED'
          ? err
          : createCallerAbortError(action, signal.reason);
      }
      throw new DovetRelayError('DOVET_INVALID_JSON', `${action} 返回了非 JSON 响应。`, 502);
    } finally {
      if (signal && onAbort) {
        signal.removeEventListener('abort', onAbort);
      }
    }
    if (typeof parsed.code === 'number' && parsed.code >= 400) {
      const rawMsg = typeof parsed.msg === 'string' && parsed.msg.trim() ? parsed.msg.trim() : `${action} 被中转拒绝`;
      throw new DovetRelayError('DOVET_RELAY_REJECTED', this.redactErrorText(rawMsg), parsed.code);
    }
    return parsed;
  }

  public buildWsPushUrl(rooms = '*'): string {
    const base = this.ensureServerUrl();
    const wsBase = base.replace(/^https:\/\//i, 'wss://').replace(/^http:\/\//i, 'ws://');
    const qs = new URLSearchParams({ rooms });
    if (this.authCode) qs.set('auth', this.authCode);
    return `${wsBase}/push?${qs.toString()}`;
  }

  public async probe(): Promise<DovetProbeResult> {
    const base = this.ensureServerUrl();
    const t0 = Date.now();
    try {
      const infoResp = await this.request(`${base}/server`, {
        method: 'GET',
        headers: { 'Cache-Control': 'no-store' },
      }, '探测 Dovet 服务', 10_000);
      const latencyMs = Math.max(1, Date.now() - t0);
      let info: Record<string, unknown>;
      try {
        const rawInfo = (await infoResp.json()) as unknown;
        if (!rawInfo || typeof rawInfo !== 'object' || Array.isArray(rawInfo)) {
          throw new Error('non-object JSON');
        }
        info = rawInfo as Record<string, unknown>;
      } catch {
        throw new DovetRelayError('DOVET_INVALID_JSON', '探测 Dovet 服务返回了非 JSON 响应。', 502);
      }
      const authRequired = Boolean(info.auth);
      let authValid = !authRequired;
      let roomsCount: number | undefined;

      if (!authRequired || this.authCode) {
        try {
          const roomsResp = await this.request(`${base}/rooms`, {
            method: 'GET',
            headers: this.buildHeaders(),
          }, '校验 Dovet 权限', 10_000);
          const rJson = await this.readJsonEnvelope(roomsResp, '读取房间摘要');
          const resObj = (rJson.result && typeof rJson.result === 'object' ? rJson.result : {}) as Record<string, unknown>;
          authValid = true;
          roomsCount = Array.isArray(resObj.rooms) ? resObj.rooms.length : 0;
        } catch (err) {
          if (err instanceof DovetRelayError && err.code === 'DOVET_AUTH_FAILED') authValid = false;
          else throw err;
        }
      }

      return {
        ok: authValid,
        serverUrl: base,
        latencyMs,
        protocolVersion: typeof info.protocolVersion === 'number' ? info.protocolVersion : 1,
        capabilities: Array.isArray(info.capabilities) ? info.capabilities.map(String) : [],
        authRequired,
        authValid,
        ...(roomsCount !== undefined ? { roomsCount } : {}),
        ...(!authValid ? { error: 'DOVET_AUTH_FAILED', message: '服务可达，但访问密码无效或未填写。' } : {}),
      };
    } catch (err) {
      const rawMsg = err instanceof Error ? err.message : String(err);
      return {
        ok: false,
        serverUrl: base,
        latencyMs: Math.max(1, Date.now() - t0),
        error: err instanceof DovetRelayError ? err.code : 'DOVET_PROBE_FAILED',
        message: this.redactErrorText(rawMsg),
      };
    }
  }

  public async listRooms(): Promise<DovetRoomSummary[]> {
    const base = this.ensureServerUrl();
    const resp = await this.request(`${base}/rooms`, { method: 'GET', headers: this.buildHeaders() }, '读取房间摘要');
    const json = await this.readJsonEnvelope(resp, '读取房间摘要');
    const resObj = (json.result && typeof json.result === 'object' ? json.result : {}) as Record<string, unknown>;
    const rawRooms = Array.isArray(resObj.rooms) ? resObj.rooms : [];
    return rawRooms.map((item) => {
      const r = (item && typeof item === 'object' ? item : {}) as Record<string, unknown>;
      const norm = normalizeDovetChannel(r);
      return {
        room: norm.room,
        count: typeof r.count === 'number' ? r.count : Number(r.count) || 0,
        ...(typeof r.latestId === 'number' ? { latestId: r.latestId } : {}),
        ...(typeof r.latestTime === 'number' ? { latestTime: r.latestTime } : {}),
        title: norm.title,
        kind: norm.kind,
        subtitle: norm.subtitle,
        accent: norm.accent,
        pinned: norm.pinned,
        builtin: norm.builtin,
      };
    });
  }

  public async listChannels(): Promise<DovetChannelRecord[]> {
    const base = this.ensureServerUrl();
    const resp = await this.request(`${base}/channels`, { method: 'GET', headers: this.buildHeaders() }, '读取频道列表');
    const json = await this.readJsonEnvelope(resp, '读取频道列表');
    const resObj = (json.result && typeof json.result === 'object' ? json.result : {}) as Record<string, unknown>;
    const rawList = Array.isArray(resObj.channels) ? resObj.channels : [];
    return rawList.length === 0 ? [...DOVET_BUILTIN_CHANNELS] : rawList.map(normalizeDovetChannel);
  }

  public async upsertChannel(roomRaw: string, input: DovetChannelUpsertInput): Promise<DovetChannelRecord> {
    const base = this.ensureServerUrl();
    const room = normalizeDovetRoom(roomRaw, '');
    const slug = room || '_default';
    const resp = await this.request(
      `${base}/channels/${encodeURIComponent(slug)}`,
      {
        method: 'PUT',
        headers: this.buildHeaders({ contentType: 'application/json; charset=utf-8' }),
        body: JSON.stringify({
          ...(input.title !== undefined ? { title: input.title.trim() } : {}),
          ...(input.kind !== undefined ? { kind: input.kind } : {}),
          ...(input.subtitle !== undefined ? { subtitle: input.subtitle.trim() } : {}),
          ...(input.accent !== undefined ? { accent: input.accent } : {}),
          ...(typeof input.pinned === 'boolean' ? { pinned: input.pinned } : {}),
        }),
      },
      '创建或更新 Dovet 频道',
    );
    const json = await this.readJsonEnvelope(resp, '创建或更新 Dovet 频道');
    const resObj = (json.result && typeof json.result === 'object' ? json.result : {}) as Record<string, unknown>;
    return normalizeDovetChannel(resObj.channel ?? { room, ...input });
  }

  public async removeChannel(roomRaw: string): Promise<{ room: string; existed: boolean }> {
    const base = this.ensureServerUrl();
    const room = normalizeDovetRoom(roomRaw, '');
    if (!room || room === 'osmat') {
      throw new DovetRelayError('DOVET_BUILTIN_PROTECTED', '内置频道「设备互传」与「Osmat」不可删除。', 400);
    }
    const resp = await this.request(
      `${base}/channels/${encodeURIComponent(room)}`,
      { method: 'DELETE', headers: this.buildHeaders() },
      '删除 Dovet 频道',
    );
    const json = await this.readJsonEnvelope(resp, '删除 Dovet 频道');
    const resObj = (json.result && typeof json.result === 'object' ? json.result : {}) as Record<string, unknown>;
    return { room, existed: Boolean(resObj.existed) };
  }

  public async listMessages(params?: {
    room?: string;
    limit?: number;
    beforeId?: number;
    afterId?: number;
  }): Promise<DovetMessagesPage> {
    const base = this.ensureServerUrl();
    const room = params?.room === '*' ? '*' : normalizeDovetRoom(params?.room, DOVET_DEFAULT_ROOM);
    const limit = Math.max(1, Math.min(100, Math.floor(params?.limit ?? 30)));
    const qs = new URLSearchParams({ room, limit: String(limit) });
    if (params?.beforeId !== undefined && Number.isFinite(params.beforeId)) qs.set('beforeId', String(Math.floor(params.beforeId)));
    if (params?.afterId !== undefined && Number.isFinite(params.afterId)) qs.set('afterId', String(Math.floor(params.afterId)));
    const resp = await this.request(`${base}/messages?${qs.toString()}`, { method: 'GET', headers: this.buildHeaders() }, '读取 Dovet 消息');
    const json = await this.readJsonEnvelope(resp, '读取 Dovet 消息');
    const resObj = (json.result && typeof json.result === 'object' ? json.result : {}) as Record<string, unknown>;
    const items = (Array.isArray(resObj.items) ? resObj.items : []).map(normalizeDovetMessage);
    return { room, items, hasMore: Boolean(resObj.hasMore), total: typeof resObj.total === 'number' ? resObj.total : items.length };
  }

  public async sendText(params: {
    text: string;
    room?: string;
    sender?: string;
    senderName?: string;
    meta?: DovetMessageMeta;
    signal?: AbortSignal;
  }): Promise<DovetDeliverResult> {
    const text = String(params.text ?? '').trim();
    if (!text) throw new DovetRelayError('DOVET_EMPTY_TEXT', '发送文本不能为空。', 400);
    const room = normalizeDovetRoom(params.room, DOVET_DEFAULT_ROOM);
    const sender = normalizeDovetSender(params.sender, this.defaultSender);
    const senderName = String(params.senderName ?? this.defaultSenderName).trim() || sender;
    const resp = await this.request(
      this.withRoom('/text', room),
      {
        method: 'POST',
        headers: this.buildHeaders({ contentType: 'text/plain; charset=utf-8', sender, senderName, meta: params.meta }),
        body: text,
      },
      '发送文本到 Dovet',
      undefined,
      params.signal,
    );
    const json = await this.readJsonEnvelope(resp, '发送文本到 Dovet', params.signal);
    const resObj = (json.result && typeof json.result === 'object' ? json.result : {}) as Record<string, unknown>;
    return {
      ok: true,
      room,
      sender,
      senderName,
      ...(typeof resObj.id === 'number' ? { textMessageId: resObj.id } : {}),
      ...(typeof resObj.url === 'string' ? { textUrl: resObj.url } : {}),
    };
  }

  public async uploadFileBytes(params: {
    fileName: string;
    bytes: Uint8Array;
    room?: string;
    sender?: string;
    senderName?: string;
    meta?: DovetMessageMeta;
    allowSidecar?: boolean;
    sourcePathForFence?: string;
    signal?: AbortSignal;
  }): Promise<DovetDeliverResult> {
    const base = this.ensureServerUrl();
    if (params.sourcePathForFence) {
      const srcErr = checkDovetSecurityFence(params.sourcePathForFence);
      if (srcErr) throw new DovetRelayError('DOVET_SENSITIVE_FILE_BLOCKED', srcErr, 403);
    }
    const nameErr = checkDovetSecurityFence(params.fileName);
    if (nameErr) throw new DovetRelayError('DOVET_SENSITIVE_FILE_BLOCKED', nameErr, 403);
    const safeName = sanitizeDovetFileName(params.fileName, 'artifact.bin');
    const sanitizedErr = checkDovetSecurityFence(safeName);
    if (sanitizedErr) throw new DovetRelayError('DOVET_SENSITIVE_FILE_BLOCKED', sanitizedErr, 403);
    if (!params.allowSidecar) {
      const noiseErr = checkDovetSidecarNoise(safeName);
      if (noiseErr) throw new DovetRelayError('DOVET_SIDECAR_BLOCKED', noiseErr, 400);
    }
    if (params.bytes.byteLength === 0) throw new DovetRelayError('DOVET_EMPTY_FILE', `"${safeName}" 为空文件，无法发送。`, 400);
    if (params.bytes.byteLength > DOVET_MAX_FILE_BYTES) {
      throw new DovetRelayError('DOVET_FILE_TOO_LARGE', `"${safeName}" 超过 256 MB 限制，请改用 LocalSend 局域网直传。`, 413);
    }

    const room = normalizeDovetRoom(params.room, DOVET_DEFAULT_ROOM);
    const sender = normalizeDovetSender(params.sender, this.defaultSender);
    const senderName = String(params.senderName ?? this.defaultSenderName).trim() || sender;

    const initResp = await this.request(
      `${base}/upload/chunk`,
      {
        method: 'POST',
        headers: this.buildHeaders({ contentType: 'text/plain; charset=utf-8', sender, senderName, meta: params.meta }),
        body: safeName,
      },
      '初始化分片上传',
      undefined,
      params.signal,
    );
    const initJson = await this.readJsonEnvelope(initResp, '初始化分片上传', params.signal);
    const initRes = (initJson.result && typeof initJson.result === 'object' ? initJson.result : {}) as Record<string, unknown>;
    const uuid = typeof initRes.uuid === 'string' ? initRes.uuid.trim() : '';
    if (!DOVET_CACHE_UUID_RE.test(uuid)) {
      throw new DovetRelayError('DOVET_UPLOAD_INIT_FAILED', '中转服务未返回有效的分片上传 UUID。', 502);
    }

    for (let offset = 0; offset < params.bytes.byteLength; offset += DOVET_CHUNK_BYTES) {
      const slice = params.bytes.subarray(offset, Math.min(params.bytes.byteLength, offset + DOVET_CHUNK_BYTES));
      const chunkBuf = new Uint8Array(slice.byteLength);
      chunkBuf.set(slice);
      const chunkResp = await this.request(
        `${base}/upload/chunk/${uuid}`,
        {
          method: 'POST',
          headers: this.buildHeaders({ contentType: 'application/octet-stream', sender, senderName, meta: params.meta }),
          body: chunkBuf,
        },
        '上传文件分片',
        60_000,
        params.signal,
      );
      await this.readJsonEnvelope(chunkResp, '上传文件分片', params.signal);
    }

    const finResp = await this.request(
      this.withRoom(`/upload/finish/${uuid}`, room),
      { method: 'POST', headers: this.buildHeaders({ sender, senderName, meta: params.meta }) },
      '完成文件上传',
      30_000,
      params.signal,
    );
    const finJson = await this.readJsonEnvelope(finResp, '完成文件上传', params.signal);
    const finRes = (finJson.result && typeof finJson.result === 'object' ? finJson.result : {}) as Record<string, unknown>;
    const finalName = typeof finRes.name === 'string' && finRes.name.trim() ? finRes.name.trim() : safeName;
    const cache = typeof finRes.cache === 'string' && finRes.cache.trim() ? finRes.cache.trim() : uuid;

    return {
      ok: true,
      room,
      sender,
      senderName,
      ...(typeof finRes.id === 'number' ? { fileMessageId: finRes.id } : {}),
      fileName: finalName,
      fileSize: params.bytes.byteLength,
      cache,
      fileUrl: `${base}/file/${encodeURIComponent(cache)}/${encodeURIComponent(finalName)}`,
    };
  }

  public async openFileStream(
    cache: string,
    fileName?: string,
    signal?: AbortSignal,
    options?: DovetOpenFileStreamOptions,
  ): Promise<DovetFileStreamResult> {
    const base = this.ensureServerUrl();
    const cleanCache = String(cache ?? '').trim().toLowerCase();
    if (!DOVET_CACHE_UUID_RE.test(cleanCache)) {
      throw new DovetRelayError('DOVET_INVALID_CACHE_ID', '无效的文件缓存标识。', 400);
    }
    const safeName = sanitizeDovetFileName(fileName, `${cleanCache}.bin`);
    const headerTimeoutMs = typeof options?.headerTimeoutMs === 'number' && Number.isFinite(options.headerTimeoutMs)
      ? Math.max(10, Math.floor(options.headerTimeoutMs))
      : this.timeoutMs;
    const idleTimeoutMs = typeof options?.idleTimeoutMs === 'number' && Number.isFinite(options.idleTimeoutMs)
      ? Math.max(10, Math.floor(options.idleTimeoutMs))
      : DEFAULT_STREAM_IDLE_TIMEOUT_MS;

    const streamAbort = new AbortController();
    const upstreamSignal = signal ? AbortSignal.any([signal, streamAbort.signal]) : streamAbort.signal;
    const resp = await this.request(
      `${base}/file/${encodeURIComponent(cleanCache)}/${encodeURIComponent(safeName)}`,
      { method: 'GET', headers: this.buildHeaders() },
      '下载 Dovet 文件',
      headerTimeoutMs,
      upstreamSignal,
      true,
    );

    const rawContentEncoding = resp.headers.get('content-encoding');
    const hasNonIdentityEncoding = rawContentEncoding !== null
      && rawContentEncoding.split(',').some((enc) => {
        const norm = enc.trim().toLowerCase();
        return norm !== '' && norm !== 'identity';
      });
    const rawContentLength = resp.headers.get('content-length');
    let parsedContentLength: number | null = null;
    if (rawContentLength !== null && rawContentLength.trim() !== '') {
      const parsedLen = Number(rawContentLength.trim());
      if (Number.isInteger(parsedLen) && parsedLen >= 0) {
        parsedContentLength = parsedLen;
      }
    }
    const contentLength = hasNonIdentityEncoding ? null : parsedContentLength;
    const expectedMinBytes = contentLength;
    if (parsedContentLength !== null && parsedContentLength > DOVET_MAX_FILE_BYTES) {
      await resp.body?.cancel().catch(() => undefined);
      streamAbort.abort();
      throw new DovetRelayError('DOVET_FILE_TOO_LARGE', `"${safeName}" 超过 256 MB 安全下载上限。`, 413);
    }

    const contentType = resp.headers.get('content-type') ?? 'application/octet-stream';
    if (!resp.body || typeof resp.body.getReader !== 'function') {
      const arr = await resp.arrayBuffer();
      if (arr.byteLength > DOVET_MAX_FILE_BYTES) {
        throw new DovetRelayError('DOVET_FILE_TOO_LARGE', `"${safeName}" 超过 256 MB 安全下载上限。`, 413);
      }
      if (expectedMinBytes !== null && arr.byteLength < expectedMinBytes) {
        streamAbort.abort();
        throw new DovetRelayError(
          'DOVET_STREAM_TRUNCATED',
          `下载 Dovet 文件流提前结束 (${arr.byteLength}/${expectedMinBytes} 字节)。`,
          502,
          `Premature EOF (${arr.byteLength}/${expectedMinBytes})`,
        );
      }
      const bytes = new Uint8Array(arr);
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          if (bytes.byteLength > 0) controller.enqueue(bytes);
          controller.close();
        },
      });
      return { stream, contentType, fileName: safeName, contentLength: contentLength ?? bytes.byteLength };
    }

    const authCode = this.authCode;
    const redactStreamError = (text: string): string => this.redactErrorText(text);
    const reader = resp.body.getReader();
    let totalBytes = 0;
    let closed = false;
    let idleTimer: ReturnType<typeof setTimeout> | undefined;
    let controllerRef: ReadableStreamDefaultController<Uint8Array> | null = null;

    const clearIdleTimer = (): void => {
      if (idleTimer !== undefined) {
        clearTimeout(idleTimer);
        idleTimer = undefined;
      }
    };

    const cleanup = (): void => {
      clearIdleTimer();
      if (signal) signal.removeEventListener('abort', onCallerAbort);
    };

    const failStream = (err: unknown): void => {
      if (closed) return;
      closed = true;
      cleanup();
      streamAbort.abort(err);
      void reader.cancel(err).catch(() => undefined);
      try {
        controllerRef?.error(err);
      } catch {
        // Controller already closed or errored.
      }
    };

    const onCallerAbort = (): void => {
      failStream(createCallerAbortError('下载 Dovet 文件', signal?.reason));
    };

    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controllerRef = controller;
        if (signal) {
          if (signal.aborted) {
            onCallerAbort();
            return;
          }
          signal.addEventListener('abort', onCallerAbort, { once: true });
        }
      },
      async pull(controller) {
        while (!closed) {
          if (signal?.aborted) {
            onCallerAbort();
            return;
          }
          clearIdleTimer();
          idleTimer = setTimeout(() => {
            failStream(
              new DovetRelayError(
                'DOVET_STREAM_IDLE_TIMEOUT',
                `下载 Dovet 文件流空闲超时 (${Math.max(1, Math.round(idleTimeoutMs / 1000))}s)`,
                504,
                `idle read timeout after ${idleTimeoutMs}ms`,
                'ETIMEDOUT',
              ),
            );
          }, idleTimeoutMs);
          if (typeof (idleTimer as { unref?: () => void }).unref === 'function') {
            (idleTimer as { unref: () => void }).unref();
          }

          let readResult: Awaited<ReturnType<typeof reader.read>>;
          try {
            readResult = await reader.read();
          } catch (err) {
            clearIdleTimer();
            if (closed) return;
            if (signal?.aborted) {
              onCallerAbort();
              return;
            }
            const info = describeFetchError(err, idleTimeoutMs, authCode);
            const detail = redactStreamError(info.detail);
            failStream(new DovetRelayError('DOVET_UNREACHABLE', `下载 Dovet 文件流中断: ${detail}`, 502, detail, info.code));
            return;
          }
          clearIdleTimer();
          if (closed) return;

          if (readResult.done) {
            if (expectedMinBytes !== null && totalBytes < expectedMinBytes) {
              failStream(
                new DovetRelayError(
                  'DOVET_STREAM_TRUNCATED',
                  `下载 Dovet 文件流提前结束 (${totalBytes}/${expectedMinBytes} 字节)。`,
                  502,
                  `Premature EOF (${totalBytes}/${expectedMinBytes})`,
                ),
              );
              return;
            }
            closed = true;
            cleanup();
            reader.releaseLock();
            controller.close();
            return;
          }

          const chunk = readResult.value;
          if (!chunk || chunk.byteLength === 0) continue;
          totalBytes += chunk.byteLength;
          if (totalBytes > DOVET_MAX_FILE_BYTES) {
            failStream(new DovetRelayError('DOVET_FILE_TOO_LARGE', `"${safeName}" 超过 256 MB 安全下载上限。`, 413));
            return;
          }
          controller.enqueue(chunk);
          return;
        }
      },
      async cancel(reason) {
        if (closed) return;
        closed = true;
        cleanup();
        streamAbort.abort(reason);
        await reader.cancel(reason).catch(() => undefined);
      },
    });

    return { stream, contentType, fileName: safeName, contentLength };
  }

  public async downloadFileBytes(
    cache: string,
    fileName?: string,
    signal?: AbortSignal,
  ): Promise<{ bytes: Uint8Array; contentType: string; fileName: string }> {
    const opened = await this.openFileStream(cache, fileName, signal);
    const reader = opened.stream.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!value || value.byteLength === 0) continue;
        total += value.byteLength;
        chunks.push(value);
      }
    } finally {
      reader.releaseLock();
    }
    let bytes: Uint8Array;
    if (chunks.length === 0) {
      bytes = new Uint8Array(0);
    } else if (chunks.length === 1) {
      bytes = chunks[0]!;
    } else {
      bytes = new Uint8Array(total);
      let offset = 0;
      for (const c of chunks) {
        bytes.set(c, offset);
        offset += c.byteLength;
      }
    }
    return {
      bytes,
      contentType: opened.contentType,
      fileName: opened.fileName,
    };
  }

  public async revokeMessage(id: number, roomRaw?: string): Promise<{ revoked: true; id: number; room: string }> {
    if (!Number.isFinite(id) || id < 0) {
      throw new DovetRelayError('DOVET_INVALID_MESSAGE_ID', '无效的消息 ID。', 400);
    }
    const room = normalizeDovetRoom(roomRaw, DOVET_DEFAULT_ROOM);
    const cleanId = Math.floor(id);
    const resp = await this.request(
      this.withRoom(`/revoke/${cleanId}`, room),
      { method: 'DELETE', headers: this.buildHeaders() },
      '撤回 Dovet 消息',
    );
    await this.readJsonEnvelope(resp, '撤回 Dovet 消息');
    return { revoked: true, id: cleanId, room };
  }
}
