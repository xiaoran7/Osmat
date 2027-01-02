/**
 * Osmat v2.6.0 — Zero-Dependency Firebase Cloud Messaging (FCM HTTP v1) Push Engine (`fcm-push.ts`).
 * - Signs Google OAuth2 RS256 service-account JWTs via native `node:crypto` (no heavyweight admin SDK).
 * - Auto-discovers private Service Account JSON strictly outside Git repositories:
 *     1. explicit option / `OSMAT_FCM_SERVICE_ACCOUNT_PATH` / `GOOGLE_APPLICATION_CREDENTIALS`
 *     2. `~/.Osmat/secrets/firebase/fcm-service-account.json`
 *     3. `~/.agenthub/secrets/firebase/fcm-service-account.json`
 * - Never leaks private keys or full device tokens in status responses.
 * - Routes Android data-only HIGH-priority pushes to heads-up channel `osmat_alerts_v3`.
 * Author: Tanner
 */
import { createHash, createSign } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import type {
  FcmPushSendResult,
  FcmPushStatusResponse,
  FcmRegisteredDeviceSummary,
} from '@osmat/protocol';
import { OSMAT_FRESH_SOCKET_SYMBOL, describeFetchError } from '@osmat/plugins';
import { resolveDefaultOsmatHomeDir } from './osmat-home.js';
import { createProxyAwareServerFetch } from './outbound-http.js';
import { readJsonFileSafe, writeAtomicUtf8Sync } from './product-store-io.js';

export const OSMAT_FCM_CHANNEL_ID = 'osmat_alerts_v3';
const FCM_OAUTH_SCOPE = 'https://www.googleapis.com/auth/firebase.messaging';
const DEFAULT_TOKEN_URI = 'https://oauth2.googleapis.com/token';
const FCM_REQUEST_TIMEOUT_MS = 12_000;
const MAX_REGISTERED_DEVICES = 16;

interface FcmServiceAccount {
  projectId: string;
  clientEmail: string;
  privateKey: string;
  tokenUri: string;
  source: 'explicit' | 'env' | 'osmat-home' | 'agenthub-home';
}

interface StoredFcmDevice {
  id: string;
  token: string;
  deviceName: string;
  platform: string;
  appVersion?: string;
  updatedAt: string;
}

export interface FcmPushServiceOptions {
  dataDir?: string | null;
  serviceAccountPath?: string;
  homeDir?: string;
  env?: NodeJS.ProcessEnv;
  fetchImpl?: typeof fetch;
  pcActivityProvider?: () => Promise<'active' | 'idle' | 'unknown'>;
}

function base64UrlEncode(input: Buffer | string): string {
  const buf = typeof input === 'string' ? Buffer.from(input, 'utf8') : input;
  return buf.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

function maskFcmToken(token: string): string {
  const clean = token.trim();
  if (clean.length <= 16) return clean;
  return `${clean.slice(0, 10)}…${clean.slice(-6)}`;
}

function makeDeviceId(token: string): string {
  return `fcm_${createHash('sha256').update(token).digest('hex').slice(0, 12)}`;
}

function isInvalidFcmRegistration(status: number, body: string): boolean {
  if (status === 400) return /(?:not a valid|invalid) (?:FCM )?registration token|registration token is invalid/i.test(body);
  if (status !== 404) return false;
  // A 404 can also refer to the project or an upstream route.
  try {
    const details = JSON.parse(body)?.error?.details;
    return Array.isArray(details) && details.some((detail) => detail?.errorCode === 'UNREGISTERED');
  } catch {
    return false;
  }
}

function isAllowedGoogleOAuthTokenUri(rawUri: string): boolean {
  try {
    const u = new URL(rawUri);
    if (u.protocol !== 'https:') return false;
    const host = u.hostname.toLowerCase();
    return host === 'oauth2.googleapis.com' || host.endsWith('.googleapis.com');
  } catch {
    return false;
  }
}

function loadServiceAccountFromFile(
  filePath: string,
  source: FcmServiceAccount['source'],
): FcmServiceAccount | null {
  if (!filePath || !existsSync(filePath)) return null;
  try {
    const raw = JSON.parse(readFileSync(filePath, 'utf8')) as Record<string, unknown>;
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
    if (raw.type !== 'service_account') return null;
    const projectId = typeof raw.project_id === 'string' ? raw.project_id.trim() : '';
    const clientEmail = typeof raw.client_email === 'string' ? raw.client_email.trim() : '';
    const privateKey = typeof raw.private_key === 'string' ? raw.private_key.trim() : '';
    const rawTokenUri = typeof raw.token_uri === 'string' && raw.token_uri.trim() ? raw.token_uri.trim() : DEFAULT_TOKEN_URI;
    if (!projectId || !clientEmail || !privateKey.includes('BEGIN PRIVATE KEY')) return null;
    if (!/^[a-z0-9-]+$/i.test(projectId)) return null;
    const tokenUri = isAllowedGoogleOAuthTokenUri(rawTokenUri) ? rawTokenUri : DEFAULT_TOKEN_URI;
    return { projectId, clientEmail, privateKey, tokenUri, source };
  } catch {
    return null;
  }
}

export function buildSignedGoogleJwtAssertion(sa: {
  clientEmail: string;
  privateKey: string;
  tokenUri: string;
}, nowSec = Math.floor(Date.now() / 1000)): string {
  const header = base64UrlEncode(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
  const payload = base64UrlEncode(JSON.stringify({
    iss: sa.clientEmail,
    scope: FCM_OAUTH_SCOPE,
    aud: sa.tokenUri,
    iat: nowSec,
    exp: nowSec + 3600,
  }));
  const signingInput = `${header}.${payload}`;
  const signer = createSign('RSA-SHA256');
  signer.update(signingInput);
  signer.end();
  const signature = base64UrlEncode(signer.sign(sa.privateKey));
  return `${signingInput}.${signature}`;
}

type FcmPushType =
  | 'reply'
  | 'approval'
  | 'cancel_approval'
  | 'question'
  | 'cancel_question'
  | 'error'
  | 'test'
  | 'alert';

function buildDeterministicEventId(params: {
  type: Exclude<FcmPushType, 'test'>;
  approvalId: string;
  questionId: string;
  runId: string;
  sessionId: string;
  title: string;
  body: string;
}): string {
  if (params.approvalId) {
    return `osmat:${params.type}:${params.approvalId}`;
  }
  if (params.questionId) {
    return `osmat:${params.type}:${params.questionId}`;
  }
  if (params.runId) {
    const scope = params.sessionId ? `${params.sessionId}:${params.runId}` : params.runId;
    return `osmat:${params.type}:${scope}`;
  }
  const digest = createHash('sha256')
    .update(`${params.type}|${params.sessionId}|${params.title}|${params.body}`)
    .digest('hex')
    .slice(0, 16);
  return params.sessionId
    ? `osmat:${params.type}:${params.sessionId}:${digest}`
    : `osmat:${params.type}:${digest}`;
}

export class FcmPushService {
  private readonly devicesFile: string | null;
  private readonly explicitPath?: string;
  private readonly homeDir: string;
  private readonly env: NodeJS.ProcessEnv;
  private readonly fetchImpl: typeof fetch;
  private readonly pcActivityProvider?: () => Promise<'active' | 'idle' | 'unknown'>;
  private readonly devices = new Map<string, StoredFcmDevice>();
  private readonly recentDispatches = new Map<string, number>();
  private readonly inFlightDispatches = new Map<string, Promise<FcmPushSendResult>>();
  private cachedAccessToken: { token: string; expiresAtMs: number; clientEmail: string } | null = null;
  private inFlightToken: Promise<string> | null = null;

  constructor(options: FcmPushServiceOptions = {}) {
    this.explicitPath = options.serviceAccountPath?.trim() || undefined;
    this.homeDir = options.homeDir ?? homedir();
    this.env = options.env ?? process.env;
    this.fetchImpl = createProxyAwareServerFetch(options.fetchImpl);
    this.pcActivityProvider = options.pcActivityProvider;
    this.devicesFile = options.dataDir?.trim() ? join(resolve(options.dataDir.trim()), 'fcm-devices.json') : null;
    this.loadDevices();
  }

  private resolveServiceAccount(): FcmServiceAccount | null {
    const candidates: Array<{ path: string; source: FcmServiceAccount['source'] }> = [];
    if (this.explicitPath) {
      candidates.push({ path: resolve(this.explicitPath), source: 'explicit' });
    }
    const envPath = (this.env.OSMAT_FCM_SERVICE_ACCOUNT_PATH ?? this.env.GOOGLE_APPLICATION_CREDENTIALS ?? '').trim();
    if (envPath) {
      candidates.push({ path: resolve(envPath), source: 'env' });
    }
    const osmatHome = this.env.OSMAT_HOME?.trim()
      ? resolve(this.env.OSMAT_HOME.trim())
      : this.homeDir === homedir()
        ? resolveDefaultOsmatHomeDir()
        : join(this.homeDir, '.Osmat');
    candidates.push({
      path: join(osmatHome, 'secrets', 'firebase', 'fcm-service-account.json'),
      source: 'osmat-home',
    });
    candidates.push({
      path: join(this.homeDir, '.agenthub', 'secrets', 'firebase', 'fcm-service-account.json'),
      source: 'agenthub-home',
    });

    for (const c of candidates) {
      const loaded = loadServiceAccountFromFile(c.path, c.source);
      if (loaded) return loaded;
    }
    return null;
  }

  private loadDevices(): void {
    if (!this.devicesFile || !existsSync(this.devicesFile)) return;
    const raw = readJsonFileSafe<StoredFcmDevice[]>(this.devicesFile);
    if (!Array.isArray(raw)) return;
    for (const item of raw.slice(0, MAX_REGISTERED_DEVICES)) {
      if (!item || typeof item.token !== 'string' || item.token.trim().length < 20) continue;
      const cleanToken = item.token.trim();
      const id = makeDeviceId(cleanToken);
      this.devices.set(id, {
        id,
        token: cleanToken,
        deviceName: typeof item.deviceName === 'string' && item.deviceName.trim() ? item.deviceName.trim().slice(0, 80) : 'Android',
        platform: typeof item.platform === 'string' && item.platform.trim() ? item.platform.trim().slice(0, 24) : 'android',
        ...(typeof item.appVersion === 'string' && item.appVersion.trim() ? { appVersion: item.appVersion.trim().slice(0, 32) } : {}),
        updatedAt: typeof item.updatedAt === 'string' && item.updatedAt ? item.updatedAt : new Date().toISOString(),
      });
    }
  }

  private persistDevices(): void {
    if (!this.devicesFile) return;
    try {
      mkdirSync(dirname(this.devicesFile), { recursive: true, mode: 0o700 });
      const list = Array.from(this.devices.values());
      writeAtomicUtf8Sync(this.devicesFile, `${JSON.stringify(list, null, 2)}\n`, false);
    } catch { /* ignore */ }
  }

  private toSummary(dev: StoredFcmDevice): FcmRegisteredDeviceSummary {
    return {
      id: dev.id,
      deviceName: dev.deviceName,
      platform: dev.platform,
      ...(dev.appVersion ? { appVersion: dev.appVersion } : {}),
      tokenPreview: maskFcmToken(dev.token),
      updatedAt: dev.updatedAt,
    };
  }

  public getPublicStatus(): FcmPushStatusResponse {
    const sa = this.resolveServiceAccount();
    const list = Array.from(this.devices.values())
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
      .map((d) => this.toSummary(d));
    return {
      ok: true,
      configured: Boolean(sa),
      ...(sa ? { projectId: sa.projectId, clientEmail: sa.clientEmail, serviceAccountSource: sa.source } : { serviceAccountSource: 'none' }),
      deviceCount: list.length,
      devices: list,
      channelId: OSMAT_FCM_CHANNEL_ID,
    };
  }

  public registerDevice(input: {
    token: string;
    deviceName?: string;
    platform?: string;
    appVersion?: string;
  }): { ok: boolean; device?: FcmRegisteredDeviceSummary; error?: string } {
    const cleanToken = input.token.trim();
    if (cleanToken.length < 20 || cleanToken.length > 4096 || /[\r\n\s]/.test(cleanToken)) {
      return { ok: false, error: 'invalid_fcm_token' };
    }
    const id = makeDeviceId(cleanToken);
    const entry: StoredFcmDevice = {
      id,
      token: cleanToken,
      deviceName: (input.deviceName ?? '').trim().slice(0, 80) || 'Android',
      platform: (input.platform ?? 'android').trim().slice(0, 24) || 'android',
      ...(input.appVersion?.trim() ? { appVersion: input.appVersion.trim().slice(0, 32) } : {}),
      updatedAt: new Date().toISOString(),
    };
    this.devices.delete(id);
    this.devices.set(id, entry);
    while (this.devices.size > MAX_REGISTERED_DEVICES) {
      const oldest = this.devices.keys().next().value;
      if (oldest === undefined) break;
      this.devices.delete(oldest);
    }
    this.persistDevices();
    return { ok: true, device: this.toSummary(entry) };
  }

  public removeDevice(deviceId: string): boolean {
    const removed = this.devices.delete(deviceId.trim());
    if (removed) this.persistDevices();
    return removed;
  }

  private async getAccessToken(sa: FcmServiceAccount): Promise<string> {
    const now = Date.now();
    if (
      this.cachedAccessToken &&
      this.cachedAccessToken.clientEmail === sa.clientEmail &&
      now < this.cachedAccessToken.expiresAtMs - 300_000
    ) {
      return this.cachedAccessToken.token;
    }
    if (this.inFlightToken) return this.inFlightToken;

    const exchange = (async () => {
      const assertion = buildSignedGoogleJwtAssertion(sa);
      const body = new URLSearchParams({
        grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
        assertion,
      });
      let res: Response | null = null;
      let lastNetErr: unknown;
      for (let attempt = 0; attempt <= 1; attempt += 1) {
        const init: RequestInit & Record<symbol, unknown> = {
          method: 'POST',
          headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
          body: body.toString(),
          redirect: 'manual',
          signal: AbortSignal.timeout(FCM_REQUEST_TIMEOUT_MS),
        };
        if (attempt > 0) init[OSMAT_FRESH_SOCKET_SYMBOL] = true;
        try {
          res = await this.fetchImpl(sa.tokenUri, init);
          break;
        } catch (err) {
          lastNetErr = err;
          const info = describeFetchError(err, FCM_REQUEST_TIMEOUT_MS);
          if (!info.retryable || info.timedOut || attempt >= 1) {
            throw new Error(`FCM OAuth2 token exchange failed: ${info.detail}`);
          }
        }
      }
      if (!res) {
        throw new Error(`FCM OAuth2 token exchange failed: ${describeFetchError(lastNetErr, FCM_REQUEST_TIMEOUT_MS).detail}`);
      }
      if (res.status >= 300 && res.status < 400) {
        await res.body?.cancel().catch(() => undefined);
        throw new Error(`FCM OAuth2 token exchange blocked redirect (HTTP ${res.status})`);
      }
      const data = (await res.json().catch(() => null)) as Record<string, unknown> | null;
      if (!res.ok || typeof data?.access_token !== 'string' || !data.access_token.trim()) {
        const errHint = typeof data?.error_description === 'string'
          ? data.error_description
          : typeof data?.error === 'string'
            ? data.error
            : `HTTP ${res.status}`;
        throw new Error(`FCM OAuth2 token exchange failed: ${errHint}`);
      }
      const expiresInSec = typeof data.expires_in === 'number' && data.expires_in > 60 ? data.expires_in : 3600;
      const accessToken = data.access_token.trim();
      this.cachedAccessToken = {
        token: accessToken,
        expiresAtMs: Date.now() + expiresInSec * 1000,
        clientEmail: sa.clientEmail,
      };
      return accessToken;
    })();

    this.inFlightToken = exchange;
    try {
      return await exchange;
    } finally {
      this.inFlightToken = null;
    }
  }

  private hasRecentDispatch(key: string, ttlMs = 15_000): boolean {
    const now = Date.now();
    for (const [k, ts] of this.recentDispatches.entries()) {
      if (now - ts > ttlMs) this.recentDispatches.delete(k);
    }
    const prev = this.recentDispatches.get(key);
    return prev !== undefined && now - prev <= ttlMs;
  }

  private recordRecentDispatch(key: string, ttlMs = 15_000): void {
    const now = Date.now();
    for (const [k, ts] of this.recentDispatches.entries()) {
      if (now - ts > ttlMs) this.recentDispatches.delete(k);
    }
    this.recentDispatches.set(key, now);
    if (this.recentDispatches.size > 128) {
      const oldest = this.recentDispatches.keys().next().value;
      if (oldest !== undefined) this.recentDispatches.delete(oldest);
    }
  }

  public async sendNotification(input: {
    title?: string;
    body?: string;
    type?: FcmPushType;
    sessionId?: string;
    runId?: string;
    turnId?: string;
    approvalId?: string;
    questionId?: string;
    deviceId?: string;
    suppressWhenPcActive?: boolean;
  }): Promise<FcmPushSendResult> {
    const pushType: FcmPushType = input.type ?? 'alert';
    const isCancelApproval = pushType === 'cancel_approval';
    const isCancelQuestion = pushType === 'cancel_question';
    const isCancel = isCancelApproval || isCancelQuestion;
    const cleanSessionId = input.sessionId?.trim() || '';
    const cleanTurnId = input.turnId?.trim() || input.runId?.trim() || '';
    const cleanApprovalId = input.approvalId?.trim() || '';
    const cleanQuestionId = input.questionId?.trim() || '';
    const cleanDeviceId = input.deviceId?.trim() || '';

    if (input.suppressWhenPcActive && pushType !== 'test' && !isCancel && this.pcActivityProvider) {
      try {
        const state = await this.pcActivityProvider();
        if (state === 'active') {
          return {
            ok: true,
            sent: 0,
            failed: 0,
            pruned: 0,
            suppressedByPcActive: true,
            skippedReason: 'pc_active',
            message: '电脑正在活跃使用中，已智能静默手机推送免打扰。',
          };
        }
      } catch {
        /* ignore telemetry errors and proceed with push delivery */
      }
    }
    const cleanTitle = (input.title ?? '').trim().slice(0, 120) || 'Osmat';
    const cleanBody = (input.body ?? '').trim().slice(0, 480);
    if (isCancelApproval && !cleanApprovalId) {
      return { ok: false, sent: 0, failed: 0, pruned: 0, error: 'MISSING_APPROVAL_ID', message: '取消审批推送缺少 approvalId。' };
    }
    if (isCancelQuestion && !cleanQuestionId) {
      return { ok: false, sent: 0, failed: 0, pruned: 0, error: 'MISSING_QUESTION_ID', message: '取消提问推送缺少 questionId。' };
    }
    if (!cleanBody && !isCancel) {
      return { ok: false, sent: 0, failed: 0, pruned: 0, error: 'EMPTY_BODY', message: '推送内容不能为空。' };
    }
    const cancelQuestionKey = isCancelQuestion ? JSON.stringify([pushType, cleanSessionId, cleanQuestionId, cleanDeviceId]) : '';
    let dedupKey: string | null = null;
    if (pushType !== 'test') {
      const normalizedBody = cleanBody.replace(/\s+/g, ' ').trim();
      dedupKey = isCancelApproval
        ? `cancel_approval|${cleanApprovalId}|${cleanDeviceId}`
        : isCancelQuestion
          ? (cleanTurnId ? `${cancelQuestionKey}|${cleanTurnId}` : cancelQuestionKey)
          : `${pushType}|${cleanSessionId}|${cleanTurnId}|${cleanApprovalId}|${cleanQuestionId}|${cleanTitle}|${normalizedBody}|${cleanDeviceId}`;
      if (this.hasRecentDispatch(dedupKey)) {
        return {
          ok: true,
          sent: 0,
          failed: 0,
          pruned: 0,
          skippedReason: 'deduplicated',
          message: '相同提醒刚刚已发送，已自动去重。',
        };
      }
      const inFlight = this.inFlightDispatches.get(dedupKey);
      if (inFlight) {
        return await inFlight;
      }
    }
    const sa = this.resolveServiceAccount();
    if (!sa) {
      return {
        ok: false,
        sent: 0,
        failed: 0,
        pruned: 0,
        error: 'FCM_NOT_CONFIGURED',
        message: '未检测到 Firebase 服务账号凭据（~/.Osmat/secrets/firebase/fcm-service-account.json）。',
      };
    }

    const targets = cleanDeviceId
      ? Array.from(this.devices.values()).filter((d) => d.id === cleanDeviceId)
      : Array.from(this.devices.values());

    if (targets.length === 0) {
      return {
        ok: false,
        sent: 0,
        failed: 0,
        pruned: 0,
        error: 'NO_REGISTERED_DEVICES',
        message: '暂无已注册的 Android 推送设备，请先在手机版 Osmat 打开一次并连接同步令牌。',
      };
    }

    let settled = false;
    let dispatchPromise: Promise<FcmPushSendResult> | undefined;
    dispatchPromise = (async (): Promise<FcmPushSendResult> => {
      try {
        let accessToken: string;
        try {
          accessToken = await this.getAccessToken(sa);
        } catch (err) {
          return {
            ok: false,
            sent: 0,
            failed: targets.length,
            pruned: 0,
            error: 'FCM_OAUTH_FAILED',
            message: err instanceof Error ? err.message : 'Firebase OAuth2 鉴权失败',
          };
        }

        const endpoint = `https://fcm.googleapis.com/v1/projects/${encodeURIComponent(sa.projectId)}/messages:send`;
        let sent = 0;
        let failed = 0;
        let pruned = 0;
        let lastErr = '';

        const eventId =
          pushType !== 'test'
            ? buildDeterministicEventId({
                type: pushType,
                approvalId: cleanApprovalId,
                questionId: cleanQuestionId,
                runId: cleanTurnId,
                sessionId: cleanSessionId,
                title: cleanTitle,
                body: cleanBody,
              })
            : '';

        const data: Record<string, string> = isCancelApproval
          ? {
              type: 'cancel_approval',
              channelId: OSMAT_FCM_CHANNEL_ID,
              approvalId: cleanApprovalId,
              approval_id: cleanApprovalId,
              event_id: eventId,
              ...(cleanSessionId ? { sessionId: cleanSessionId } : {}),
              ...(cleanTurnId ? { turn_id: cleanTurnId } : {}),
            }
          : isCancelQuestion
            ? {
                type: 'cancel_question',
                channelId: OSMAT_FCM_CHANNEL_ID,
                questionId: cleanQuestionId,
                question_id: cleanQuestionId,
                event_id: eventId,
                ...(cleanSessionId ? { sessionId: cleanSessionId } : {}),
                ...(cleanTurnId ? { turn_id: cleanTurnId } : {}),
              }
            : {
                title: cleanTitle,
                body: cleanBody,
                type: pushType,
                channelId: OSMAT_FCM_CHANNEL_ID,
                ...(eventId ? { event_id: eventId } : {}),
                ...(cleanSessionId ? { sessionId: cleanSessionId } : {}),
                ...(cleanTurnId ? { turn_id: cleanTurnId } : {}),
                ...(cleanApprovalId ? { approvalId: cleanApprovalId, approval_id: cleanApprovalId } : {}),
                ...(cleanQuestionId ? { questionId: cleanQuestionId, question_id: cleanQuestionId } : {}),
              };

        const sendFcmRequest = (bodyJson: string) =>
          this.fetchImpl(endpoint, {
            method: 'POST',
            headers: {
              Authorization: `Bearer ${accessToken}`,
              'Content-Type': 'application/json',
              Accept: 'application/json',
            },
            body: bodyJson,
            redirect: 'manual',
            signal: AbortSignal.timeout(FCM_REQUEST_TIMEOUT_MS),
          });

        let refreshedAfter401 = false;

        for (let i = 0; i < targets.length; i += 1) {
          const dev = targets[i]!;
          const bodyJson = JSON.stringify({
            message: {
              token: dev.token,
              data,
              android: {
                priority: 'HIGH',
                ttl: '3600s',
              },
            },
          });

          try {
            let res = await sendFcmRequest(bodyJson);
            if (res.status === 401 && !refreshedAfter401) {
              refreshedAfter401 = true;
              if (this.cachedAccessToken?.token === accessToken) {
                this.cachedAccessToken = null;
              }
              await res.body?.cancel().catch(() => undefined);
              try {
                accessToken = await this.getAccessToken(sa);
              } catch (err) {
                failed += targets.length - i;
                lastErr = err instanceof Error ? err.message : 'Firebase OAuth2 鉴权失败';
                console.warn(`[osmat-fcm] oauth refresh after 401 failed (${dev.id}, ${input.type ?? 'alert'}): ${lastErr}`);
                break;
              }
              res = await sendFcmRequest(bodyJson);
            }
            if (res.status >= 300 && res.status < 400) {
              await res.body?.cancel().catch(() => undefined);
              failed += 1;
              lastErr = `FCM redirect blocked (HTTP ${res.status})`;
              console.warn(`[osmat-fcm] send blocked redirect (${dev.id}, ${input.type ?? 'alert'}): HTTP ${res.status}`);
              continue;
            }
            if (res.ok) {
              sent += 1;
              continue;
            }
            if (res.status === 401 && this.cachedAccessToken?.token === accessToken) {
              this.cachedAccessToken = null;
            }
            failed += 1;
            const errText = await res.text().catch(() => '');
            if (isInvalidFcmRegistration(res.status, errText)) {
              this.devices.delete(dev.id);
              pruned += 1;
            }
            lastErr = `HTTP ${res.status}`;
            console.warn(`[osmat-fcm] send failed (${dev.id}, ${input.type ?? 'alert'}): HTTP ${res.status} ${errText.slice(0, 160)}`);
            if (res.status === 401) {
              failed += targets.length - i - 1;
              break;
            }
          } catch (err) {
            failed += 1;
            const info = describeFetchError(err, FCM_REQUEST_TIMEOUT_MS);
            lastErr = info.detail;
            console.warn(`[osmat-fcm] send error (${dev.id}, ${input.type ?? 'alert'}): ${lastErr}`);
          }
        }

        if (pruned > 0) this.persistDevices();
        if (sent > 0) {
          if (dedupKey) this.recordRecentDispatch(dedupKey);
          // Legacy retries can omit turnId. Do not let that alias suppress a different explicit turn.
          if (cancelQuestionKey && cleanTurnId) this.recordRecentDispatch(cancelQuestionKey);
          console.log(`[osmat-fcm] dispatched type=${input.type ?? 'alert'} sent=${sent} failed=${failed} pruned=${pruned}`);
        }

        return {
          ok: sent > 0,
          sent,
          failed,
          pruned,
          ...(sent === 0 && lastErr ? { error: lastErr } : {}),
          message: sent > 0
            ? `已通过 Firebase 推送至 ${sent} 台设备${pruned > 0 ? `（清理 ${pruned} 个失效令牌）` : ''}`
            : `Firebase 推送失败（${lastErr || '请检查网络与设备令牌'}）`,
        };
      } finally {
        settled = true;
        if (dedupKey && this.inFlightDispatches.get(dedupKey) === dispatchPromise) {
          this.inFlightDispatches.delete(dedupKey);
        }
      }
    })();

    if (dedupKey && !settled) {
      this.inFlightDispatches.set(dedupKey, dispatchPromise);
    }
    return await dispatchPromise;
  }
}

export type FcmPushCategory = 'reply' | 'error' | 'approval';

export function isServerFcmPushEnabled(
  settings: {
    notificationsEnabled?: boolean;
    fcmEnabled?: boolean;
    notifyReplies?: boolean;
    notifyErrors?: boolean;
    notifyApprovals?: boolean;
  },
  category?: FcmPushCategory,
): boolean {
  if (settings.notificationsEnabled === false || settings.fcmEnabled === false) return false;
  if (category === 'reply') return settings.notifyReplies !== false;
  if (category === 'error') return settings.notifyErrors !== false;
  if (category === 'approval') return settings.notifyApprovals !== false;
  return true;
}
