/**
 * Osmat v2.6.4 — Cross-Device Control Bridge & Runner-Backed Remote Control Resolver (`cross-device-bridge.ts`).
 * - Persists toggleable cross-device control preferences (`~/.Osmat/cross-device.json`, zero secrets).
 * - Resolves Remote Control connection metadata directly via same-account `AgentHub` + `osmat-runner`
 *   (strictly blocking third-party public relays, URL credentials, and spoofed Tailnet domains).
 * - Executes real bidirectional Phone <-> PC tools (`pc_list_devices`, `pc_control`, `remote_phone_list`,
 *   `remote_phone_control`) over authenticated same-account AgentHub routes or connected local ADB bridge.
 * Author: Tanner
 */
import { existsSync, mkdirSync } from 'node:fs';
import { isIP } from 'node:net';
import { dirname, join, resolve } from 'node:path';
import type { WireToolSchema } from '@osmat/protocol';
import type { AgentHubGatewayClient } from './agenthub-client.js';
import { isBlockedOpenuuRelayHost, type DesktopSystemTelemetryService } from './desktop-system-telemetry.js';
import type { LocalOsmatRunnerDirectClient } from './local-runner-direct.js';
import { isSyntheticLocalRunnerId } from './local-runner-protocol.js';
import {
  asObject,
  executePcControlAction,
  extractRunnerMeta,
  type CrossDeviceToolResult,
} from './cross-device-pc-actions.js';
import { resolveDefaultOsmatHomeDir } from './osmat-home.js';
import { readJsonFileSafe, writeAtomicUtf8Sync } from './product-store-io.js';

const LOCAL_FALLBACK_CLOUD_TIMEOUT_MS = 2_500;
const REMOTE_CONTROL_FALLBACK_STATUSES = new Set([404, 405, 501]);

export interface CrossDeviceConfig {
  enablePcControlTools: boolean;
  enablePhoneControlTools: boolean;
  allowRemoteDeviceControl: boolean;
  reuseRunnerForRemoteControl: boolean;
}

export const DEFAULT_CROSS_DEVICE_CONFIG: CrossDeviceConfig = {
  enablePcControlTools: true,
  enablePhoneControlTools: true,
  allowRemoteDeviceControl: false,
  reuseRunnerForRemoteControl: true,
};

export interface RemoteControlSessionPlan {
  ok: boolean;
  source: 'osmat-runner' | 'local-telemetry' | 'manual';
  runnerId: string;
  deviceName: string;
  deviceCode: string;
  tailnetCoordUrl: string;
  tailnetRelayUrl: string;
  publicCoordUrl: string;
  publicRelayUrl: string;
  hostRunning: boolean | null;
  requiresPin: boolean;
  code?: string;
  status?: number;
  message?: string;
}

export interface CrossDevicePeerSummary {
  id: string;
  kind: 'pc' | 'phone';
  name: string;
  online: boolean;
  transport: 'platform-runner' | 'platform-mobile-node' | 'local-adb';
  workspaces?: string[];
  workspaceLabels?: Record<string, string>;
  availableAgents?: string[];
  capabilities?: string[];
}

export interface LocalPhoneExecutorAdapter {
  isAvailable(options?: { signal?: AbortSignal }): Promise<boolean>;
  invoke(
    action: string,
    params: Record<string, unknown>,
    options?: { signal?: AbortSignal },
  ): Promise<{ ok: boolean; data?: unknown; code?: string; status?: number; message?: string }>;
}

function isStrictPrivateOrTailnetHost(hostname: string): boolean {
  const raw = hostname.toLowerCase();
  const h = raw.startsWith('[') && raw.endsWith(']') ? raw.slice(1, -1) : raw;
  if (h === 'localhost' || h === '::1' || h.endsWith('.ts.net')) return true;
  if (isIP(h) === 6 && /^f[cd][0-9a-f]{2}:/.test(h)) return true;
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(h);
  if (!m) return false;
  const [a, b, c, d] = [Number(m[1]), Number(m[2]), Number(m[3]), Number(m[4])];
  if (a > 255 || b > 255 || c > 255 || d > 255) return false;
  if (a === 10 || a === 127) return true;
  if (a === 192 && b === 168) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 100 && b >= 64 && b <= 127) return true;
  return false;
}

export function sanitizeRemoteControlUrl(
  rawUrl: unknown,
  kind: 'coord' | 'relay',
  requiredScope?: 'tailnet' | 'public',
): { isTailnet: boolean; normalized: string } {
  if (typeof rawUrl !== 'string') return { isTailnet: false, normalized: '' };
  const clean = rawUrl.trim();
  if (!clean || clean.length > 256) return { isTailnet: false, normalized: '' };
  try {
    const u = new URL(clean);
    if (u.username || u.password) return { isTailnet: false, normalized: '' };
    const proto = u.protocol.toLowerCase();
    const host = u.hostname.toLowerCase().replace(/\.+$/, '');
    if (!host || isBlockedOpenuuRelayHost(host)) {
      return { isTailnet: false, normalized: '' };
    }
    const isTailnet = isStrictPrivateOrTailnetHost(host);
    if (requiredScope === 'tailnet' && !isTailnet) return { isTailnet: false, normalized: '' };
    if (requiredScope === 'public' && isTailnet) return { isTailnet: false, normalized: '' };
    const effectiveScope = requiredScope ?? (isTailnet ? 'tailnet' : 'public');
    const allowedProtos =
      kind === 'coord'
        ? effectiveScope === 'public'
          ? ['https:']
          : ['http:', 'https:']
        : effectiveScope === 'public'
          ? ['https:', 'wss:']
          : ['http:', 'https:', 'ws:', 'wss:'];
    if (!allowedProtos.includes(proto)) return { isTailnet: false, normalized: '' };
    const cleanPath = u.pathname === '/' ? '' : u.pathname;
    return { isTailnet, normalized: `${proto}//${u.host}${cleanPath}`.replace(/\/+$/, '') };
  } catch {
    return { isTailnet: false, normalized: '' };
  }
}

export class CrossDeviceBridge {
  private readonly configFile: string | null;
  private config: CrossDeviceConfig;

  constructor(
    private readonly agentHubClient: AgentHubGatewayClient,
    private readonly systemTelemetry?: DesktopSystemTelemetryService,
    private readonly localPhoneAdapter?: LocalPhoneExecutorAdapter,
    osmatHomeDir: string | null = resolveDefaultOsmatHomeDir(),
    private readonly localRunnerDirect?: LocalOsmatRunnerDirectClient,
  ) {
    this.configFile = osmatHomeDir ? join(resolve(osmatHomeDir), 'cross-device.json') : null;
    this.config = this.loadConfig();
  }

  private loadConfig(): CrossDeviceConfig {
    if (!this.configFile || !existsSync(this.configFile)) return { ...DEFAULT_CROSS_DEVICE_CONFIG };
    const raw = readJsonFileSafe<Partial<CrossDeviceConfig>>(this.configFile);
    if (!raw || typeof raw !== 'object') return { ...DEFAULT_CROSS_DEVICE_CONFIG };
    return {
      enablePcControlTools: typeof raw.enablePcControlTools === 'boolean' ? raw.enablePcControlTools : DEFAULT_CROSS_DEVICE_CONFIG.enablePcControlTools,
      enablePhoneControlTools: typeof raw.enablePhoneControlTools === 'boolean' ? raw.enablePhoneControlTools : DEFAULT_CROSS_DEVICE_CONFIG.enablePhoneControlTools,
      allowRemoteDeviceControl: typeof raw.allowRemoteDeviceControl === 'boolean' ? raw.allowRemoteDeviceControl : DEFAULT_CROSS_DEVICE_CONFIG.allowRemoteDeviceControl,
      reuseRunnerForRemoteControl: typeof raw.reuseRunnerForRemoteControl === 'boolean' ? raw.reuseRunnerForRemoteControl : DEFAULT_CROSS_DEVICE_CONFIG.reuseRunnerForRemoteControl,
    };
  }

  public getConfig(): CrossDeviceConfig {
    return { ...this.config };
  }

  public updateConfig(patch: Partial<CrossDeviceConfig>): CrossDeviceConfig {
    this.config = {
      enablePcControlTools: typeof patch.enablePcControlTools === 'boolean' ? patch.enablePcControlTools : this.config.enablePcControlTools,
      enablePhoneControlTools: typeof patch.enablePhoneControlTools === 'boolean' ? patch.enablePhoneControlTools : this.config.enablePhoneControlTools,
      allowRemoteDeviceControl: typeof patch.allowRemoteDeviceControl === 'boolean' ? patch.allowRemoteDeviceControl : this.config.allowRemoteDeviceControl,
      reuseRunnerForRemoteControl: typeof patch.reuseRunnerForRemoteControl === 'boolean' ? patch.reuseRunnerForRemoteControl : this.config.reuseRunnerForRemoteControl,
    };
    if (this.configFile) {
      try {
        mkdirSync(dirname(this.configFile), { recursive: true });
        writeAtomicUtf8Sync(this.configFile, `${JSON.stringify(this.config, null, 2)}\n`, false);
      } catch {
        /* non-fatal persistence failure */
      }
    }
    return this.getConfig();
  }

  public async listPeers(
    options?: { signal?: AbortSignal },
  ): Promise<{ ok: boolean; pcs: CrossDevicePeerSummary[]; phones: CrossDevicePeerSummary[]; warning?: string }> {
    const pcs: CrossDevicePeerSummary[] = [];
    const phones: CrossDevicePeerSummary[] = [];
    if (options?.signal?.aborted) {
      return { ok: false, pcs, phones, warning: 'CLIENT_ABORTED' };
    }
    const status = this.agentHubClient.getStatusSummary();
    const signalOpts = options?.signal ? { signal: options.signal } : {};
    let warning: string | undefined;
    let sessions: { status: number; body: Record<string, unknown> } = { status: 503, body: {} };
    let localAdbAvailable: boolean | undefined;

    if (status.configured && status.hasAuth) {
      const [localRunnerId, adbAvailable] = await Promise.all([
        this.localRunnerDirect && typeof this.localRunnerDirect.resolveLocalRunnerId === 'function'
          ? this.localRunnerDirect.resolveLocalRunnerId().catch(() => null)
          : Promise.resolve(null),
        this.localPhoneAdapter
          ? this.localPhoneAdapter.isAvailable(signalOpts).catch(() => false)
          : Promise.resolve(false),
      ]);
      localAdbAvailable = adbAvailable;
      if (options?.signal?.aborted) {
        return { ok: false, pcs, phones, warning: 'CLIENT_ABORTED' };
      }
      const hasLocalFallback = Boolean(localRunnerId) || adbAvailable;
      const cloudProxyOpts = hasLocalFallback
        ? { timeoutMs: LOCAL_FALLBACK_CLOUD_TIMEOUT_MS, maxRetries: 0, ...signalOpts }
        : signalOpts;
      const [sessionsRes, mobileRes] = await Promise.all([
        this.agentHubClient.proxyJson('GET', '/v3/remote/sessions', undefined, cloudProxyOpts),
        this.agentHubClient.proxyJson('GET', '/v3/remote/mobile-nodes', undefined, cloudProxyOpts),
      ]);
      sessions = sessionsRes;
      if (!sessionsRes.ok) {
        warning = typeof sessionsRes.body.message === 'string' ? sessionsRes.body.message : sessionsRes.code;
      }

      if (mobileRes.ok && Array.isArray(mobileRes.body.nodes)) {
        for (const n of mobileRes.body.nodes as Array<Record<string, unknown>>) {
          const id = String(n.node_id ?? n.id ?? '').trim();
          if (!id) continue;
          phones.push({
            id,
            kind: 'phone',
            name: String(n.device_name ?? n.name ?? id),
            online: Boolean(n.online),
            transport: 'platform-mobile-node',
            capabilities: Array.isArray(n.capabilities) ? (n.capabilities as string[]) : ['observe', 'act', 'launch', 'termux_exec', 'media'],
          });
        }
      }
    }

    if (options?.signal?.aborted) {
      return { ok: false, pcs, phones, warning: 'CLIENT_ABORTED' };
    }
    if (this.localRunnerDirect) {
      sessions = await this.localRunnerDirect.enrichRemoteSessionsResponse(sessions.status, sessions.body, 'catalog');
    }
    if (sessions.status >= 200 && sessions.status < 300 && Array.isArray(sessions.body.runners)) {
      for (const raw of sessions.body.runners as Array<Record<string, unknown>>) {
        const meta = extractRunnerMeta(raw);
        if (!meta.id) continue;
        pcs.push({
          id: meta.id,
          kind: 'pc',
          name: meta.name,
          online: meta.online,
          transport: 'platform-runner',
          workspaces: meta.workspaces,
          ...(Object.keys(meta.workspaceLabels).length > 0 ? { workspaceLabels: meta.workspaceLabels } : {}),
          ...(meta.availableAgents.length > 0 ? { availableAgents: meta.availableAgents } : {}),
          capabilities: ['sessions', 'telemetry', 'remote-control'],
        });
      }
    }

    if (options?.signal?.aborted) {
      return { ok: false, pcs, phones, warning: 'CLIENT_ABORTED' };
    }
    const hasLocalPhone = localAdbAvailable !== undefined
      ? localAdbAvailable
      : Boolean(this.localPhoneAdapter && (await this.localPhoneAdapter.isAvailable(signalOpts).catch(() => false)));
    if (hasLocalPhone) {
      if (options?.signal?.aborted) {
        return { ok: false, pcs, phones, warning: 'CLIENT_ABORTED' };
      }
      if (!phones.some((p) => p.transport === 'local-adb')) {
        phones.push({
          id: 'local-adb',
          kind: 'phone',
          name: 'Connected Android (ADB)',
          online: true,
          transport: 'local-adb',
          capabilities: ['observe', 'act', 'launch', 'media'],
        });
      }
    }

    return { ok: true, pcs, phones, ...(warning ? { warning } : {}) };
  }

  /**
   * Resolves Remote Control route + device code directly via `osmat-runner` / `AgentHub`.
   * Honors `reuseRunnerForRemoteControl` and strictly strips blocked public relays and URL credentials.
   */
  public async resolveRunnerRemoteControlSession(params: {
    runnerId?: string;
    deviceName?: string;
    isLocalHost?: boolean;
    signal?: AbortSignal;
  }): Promise<RemoteControlSessionPlan> {
    const runnerId = (params.runnerId ?? '').trim();
    const deviceName = params.deviceName?.trim() || runnerId || 'Workstation';
    const emptyPlan = (overrides?: Partial<RemoteControlSessionPlan>): RemoteControlSessionPlan => ({
      ok: false,
      source: 'manual',
      runnerId,
      deviceName,
      deviceCode: '',
      tailnetCoordUrl: '',
      tailnetRelayUrl: '',
      publicCoordUrl: '',
      publicRelayUrl: '',
      hostRunning: null,
      requiresPin: true,
      ...overrides,
    });
    const abortedPlan = (): RemoteControlSessionPlan =>
      emptyPlan({ code: 'CLIENT_ABORTED', status: 499, message: 'Client disconnected.' });
    const proxyErrorPlan = (
      res: { status: number; code?: string; body: Record<string, unknown> },
    ): RemoteControlSessionPlan => {
      const code =
        (typeof res.body.code === 'string' && res.body.code.trim()) ||
        (typeof res.body.error === 'string' && res.body.error.trim()) ||
        res.code ||
        `HTTP_${res.status}`;
      const message =
        (typeof res.body.message === 'string' && res.body.message.trim()) ||
        '无法从目标工作站获取远程操控信息。';
      return emptyPlan({ code, status: res.status, message });
    };

    if (params.signal?.aborted) return abortedPlan();

    const matchedLocal = Boolean(
      !params.isLocalHost &&
      runnerId &&
      this.localRunnerDirect &&
      typeof this.localRunnerDirect.matchesLocalRunnerId === 'function' &&
      (await this.localRunnerDirect.matchesLocalRunnerId(runnerId)),
    );
    if (params.signal?.aborted) return abortedPlan();
    const isLocalTarget = Boolean(params.isLocalHost || matchedLocal);

    if (!isLocalTarget && runnerId && isSyntheticLocalRunnerId(runnerId)) {
      return emptyPlan({ code: 'runner_offline', status: 503, message: 'Local osmat-runner is offline.' });
    }
    if (!isLocalTarget && !this.config.reuseRunnerForRemoteControl) {
      return emptyPlan({ message: '已在设置中关闭远程操控复用 osmat-runner 通道，请使用手动远控路由配置。' });
    }

    let deviceCode = '';
    let tailnetCoordUrl = '';
    let tailnetRelayUrl = '';
    let publicCoordUrl = '';
    let publicRelayUrl = '';
    let hostRunning: boolean | null = null;
    let source: RemoteControlSessionPlan['source'] = 'manual';

    const ingestGenericEndpoint = (rawCoord?: unknown, rawRelay?: unknown) => {
      const c = sanitizeRemoteControlUrl(rawCoord, 'coord');
      if (c.normalized) {
        if (c.isTailnet && !tailnetCoordUrl) tailnetCoordUrl = c.normalized;
        if (!c.isTailnet && !publicCoordUrl) publicCoordUrl = c.normalized;
      }
      const r = sanitizeRemoteControlUrl(rawRelay, 'relay');
      if (r.normalized) {
        if (r.isTailnet && !tailnetRelayUrl) tailnetRelayUrl = r.normalized;
        if (!r.isTailnet && !publicRelayUrl) publicRelayUrl = r.normalized;
      }
    };

    if (isLocalTarget) {
      if (this.systemTelemetry) {
        const snap = await this.systemTelemetry.getSnapshot(true);
        if (params.signal?.aborted) return abortedPlan();
        const rc = snap.remoteDesktop?.openuu;
        if (rc) {
          source = 'local-telemetry';
          hostRunning = typeof rc.running === 'boolean' ? rc.running : null;
          if (rc.deviceCode) deviceCode = rc.deviceCode.replace(/[^0-9]/g, '').slice(0, 9);
          ingestGenericEndpoint(rc.coordUrl, rc.relayUrl);
        }
      }
    } else if (runnerId) {
      const encoded = encodeURIComponent(runnerId);
      const proxyOpts = params.signal ? { signal: params.signal } : {};
      const rcRes = await this.agentHubClient.proxyJson('POST', `/v3/remote/runners/${encoded}/remote-control/session`, {}, proxyOpts);
      if (params.signal?.aborted || rcRes.status === 499 || rcRes.code === 'CLIENT_ABORTED') {
        return abortedPlan();
      }
      if (rcRes.ok) {
        source = 'osmat-runner';
        const b = rcRes.body;
        if (typeof b.device_code === 'string') deviceCode = b.device_code.replace(/[^0-9]/g, '').slice(0, 9);
        if (typeof b.deviceCode === 'string' && !deviceCode) deviceCode = b.deviceCode.replace(/[^0-9]/g, '').slice(0, 9);
        tailnetCoordUrl = sanitizeRemoteControlUrl(b.tailnet_coord_url ?? b.tailnetCoordUrl, 'coord', 'tailnet').normalized;
        tailnetRelayUrl = sanitizeRemoteControlUrl(b.tailnet_relay_url ?? b.tailnetRelayUrl, 'relay', 'tailnet').normalized;
        publicCoordUrl = sanitizeRemoteControlUrl(b.public_coord_url ?? b.publicCoordUrl, 'coord', 'public').normalized;
        publicRelayUrl = sanitizeRemoteControlUrl(b.public_relay_url ?? b.publicRelayUrl, 'relay', 'public').normalized;
        ingestGenericEndpoint(b.coord_url ?? b.coordUrl, b.relay_url ?? b.relayUrl);
        hostRunning = typeof b.host_running === 'boolean' ? b.host_running : null;
      } else if (REMOTE_CONTROL_FALLBACK_STATUSES.has(rcRes.status)) {
        const sysRes = await this.agentHubClient.proxyJson('GET', `/v3/remote/runners/${encoded}/system`, undefined, proxyOpts);
        if (params.signal?.aborted || sysRes.status === 499 || sysRes.code === 'CLIENT_ABORTED') {
          return abortedPlan();
        }
        if (sysRes.ok) {
          const snap = (asObject(sysRes.body.system) ?? asObject(sysRes.body.snapshot) ?? sysRes.body) as Record<string, unknown>;
          const rd = asObject(asObject(snap.remoteDesktop)?.openuu);
          if (rd) {
            source = 'osmat-runner';
            hostRunning = typeof rd.running === 'boolean' ? rd.running : null;
            if (typeof rd.deviceCode === 'string') deviceCode = rd.deviceCode.replace(/[^0-9]/g, '').slice(0, 9);
            ingestGenericEndpoint(rd.coordUrl, rd.relayUrl);
          }
        } else {
          return proxyErrorPlan(sysRes);
        }
      } else {
        return proxyErrorPlan(rcRes);
      }
    }

    return {
      ok: Boolean(deviceCode || tailnetCoordUrl || publicCoordUrl),
      source,
      runnerId,
      deviceName,
      deviceCode,
      tailnetCoordUrl,
      tailnetRelayUrl,
      publicCoordUrl,
      publicRelayUrl,
      hostRunning,
      requiresPin: true,
      message: deviceCode
        ? '已通过 osmat-runner 自动同步设备码与远控通道'
        : '目标工作站暂未上报远程操控节点信息，可在路由配置中手动补充或保持 osmat-runner 在线。',
    };
  }

  /**
   * Publishes strictly non-secret local Remote Control endpoint metadata to `AgentHub`
   * when both `allowRemoteDeviceControl` and `reuseRunnerForRemoteControl` are enabled.
   */
  public async announceLocalRemoteControl(runnerId: string): Promise<boolean> {
    const cleanRunner = runnerId.trim();
    if (
      !cleanRunner ||
      !this.config.allowRemoteDeviceControl ||
      !this.config.reuseRunnerForRemoteControl ||
      !this.systemTelemetry
    ) {
      return false;
    }
    const status = this.agentHubClient.getStatusSummary();
    if (!status.configured || !status.hasAuth) return false;
    const rc = this.systemTelemetry.getRemoteControlHostInfo();
    if (!rc) return false;
    const deviceCode = typeof rc.deviceCode === 'string' ? rc.deviceCode.replace(/[^0-9]/g, '').slice(0, 9) : '';
    const coord = sanitizeRemoteControlUrl(rc.coordUrl, 'coord');
    const relay = sanitizeRemoteControlUrl(rc.relayUrl, 'relay');
    if (!deviceCode && !coord.normalized && !relay.normalized) return false;
    const res = await this.agentHubClient.proxyJson(
      'POST',
      `/v3/remote/runners/${encodeURIComponent(cleanRunner)}/remote-control/announce`,
      {
        device_code: deviceCode,
        tailnet_coord_url: coord.isTailnet ? coord.normalized : '',
        tailnet_relay_url: relay.isTailnet ? relay.normalized : '',
        public_coord_url: !coord.isTailnet ? coord.normalized : '',
        public_relay_url: !relay.isTailnet ? relay.normalized : '',
        ...(typeof rc.running === 'boolean' ? { host_running: rc.running } : {}),
      },
    );
    return res.ok;
  }

  /**
   * Periodically refreshes local Remote Control announcements before Gateway's 5-min TTL expires.
   * Returns a cleanup function that stops both initial and recurring timers.
   */
  public startPeriodicRemoteControlAnnounce(getRunnerId: () => string | null | Promise<string | null>): () => void {
    const tick = () => {
      void Promise.resolve(getRunnerId())
        .then((id) => (id ? this.announceLocalRemoteControl(id) : false))
        .catch(() => { /* best effort */ });
    };
    const initial = setTimeout(tick, 8_000);
    initial.unref?.();
    const interval = setInterval(tick, 180_000);
    interval.unref?.();
    return () => {
      clearTimeout(initial);
      clearInterval(interval);
    };
  }

  public async executeTool(
    toolName: string,
    input: Record<string, unknown>,
    options?: { signal?: AbortSignal },
  ): Promise<CrossDeviceToolResult> {
    const signal = options?.signal;
    if (toolName === 'pc_list_devices' || toolName === 'pc_control') {
      if (!this.config.enablePcControlTools) {
        return {
          ok: false,
          code: 'CROSS_DEVICE_TOOL_DISABLED',
          message: 'PC control tools are disabled in Settings -> Runner, Devices & Plugins -> Cross-Device Control.',
        };
      }
      if (toolName === 'pc_list_devices') {
        if (signal?.aborted) {
          return { ok: false, code: 'CLIENT_ABORTED', status: 499, message: 'Client disconnected.' };
        }
        const peers = await this.listPeers({ signal });
        if (!peers.ok || signal?.aborted) {
          return { ok: false, code: 'CLIENT_ABORTED', status: 499, message: 'Client disconnected.' };
        }
        return { ok: true, data: { pcs: peers.pcs, count: peers.pcs.length, warning: peers.warning } };
      }
      return executePcControlAction({
        agentHubClient: this.agentHubClient,
        localRunnerDirect: this.localRunnerDirect,
        resolveRemoteControl: (runnerId, sig) => this.resolveRunnerRemoteControlSession({ runnerId, signal: sig }),
        input,
        signal,
      });
    }

    if (toolName === 'remote_phone_list' || toolName === 'remote_phone_control') {
      if (!this.config.enablePhoneControlTools) {
        return {
          ok: false,
          code: 'CROSS_DEVICE_TOOL_DISABLED',
          message: 'Phone control tools are disabled in Settings -> Runner, Devices & Plugins -> Cross-Device Control.',
        };
      }
      if (toolName === 'remote_phone_list') {
        if (signal?.aborted) {
          return { ok: false, code: 'CLIENT_ABORTED', status: 499, message: 'Client disconnected.' };
        }
        const peers = await this.listPeers({ signal });
        if (!peers.ok || signal?.aborted) {
          return { ok: false, code: 'CLIENT_ABORTED', status: 499, message: 'Client disconnected.' };
        }
        return { ok: true, data: { phones: peers.phones, count: peers.phones.length, warning: peers.warning } };
      }
      if (signal?.aborted) {
        return { ok: false, code: 'CLIENT_ABORTED', status: 499, message: 'Client disconnected.' };
      }
      const action = String(input.action ?? 'observe').trim();
      const nodeId = String(input.nodeId ?? input.node_id ?? '').trim();
      const params = (asObject(input.params) ?? input) as Record<string, unknown>;

      const peers = await this.listPeers({ signal });
      if (!peers.ok || signal?.aborted) {
        return { ok: false, code: 'CLIENT_ABORTED', status: 499, message: 'Client disconnected.' };
      }
      const chosen = nodeId
        ? peers.phones.find((p) => p.id === nodeId && p.online)
        : peers.phones.find((p) => p.online && p.transport === 'platform-mobile-node') ?? peers.phones.find((p) => p.online);

      if (!chosen) {
        return {
          ok: false,
          code: 'NO_ONLINE_PHONE_NODE',
          message: 'No same-account Android Osmat phone is currently online (or connected via ADB). Keep Osmat keep-alive enabled on your phone.',
        };
      }

      if (chosen.transport === 'local-adb' && this.localPhoneAdapter) {
        return this.invokeLocalPhoneAdapter(action, params, signal);
      }

      const invokeRes = await this.agentHubClient.proxyJson(
        'POST',
        `/v3/remote/mobile-nodes/${encodeURIComponent(chosen.id)}/invoke`,
        { action, params, timeout_ms: 25_000 },
        { timeoutMs: 30_000, ...(signal ? { signal } : {}) },
      );
      if (invokeRes.status === 501) {
        return {
          ok: false,
          code: 'UNSUPPORTED_GATEWAY_FEATURE',
          status: 501,
          message: String(invokeRes.body.message ?? 'Gateway does not support /v3/remote/mobile-nodes/:id/invoke yet.'),
        };
      }
      if (invokeRes.status === 404) {
        return {
          ok: false,
          code: invokeRes.code ?? 'MOBILE_NODE_NOT_FOUND',
          status: 404,
          message: String(invokeRes.body.message ?? 'Target mobile node was not found or is offline.'),
        };
      }
      return invokeRes.ok
        ? { ok: true, data: invokeRes.body }
        : {
            ok: false,
            code: invokeRes.code ?? `HTTP_${invokeRes.status}`,
            status: invokeRes.status,
            message: String(invokeRes.body.message ?? 'Remote phone invocation failed.'),
          };
    }

    return { ok: false, code: 'UNKNOWN_CROSS_DEVICE_TOOL', message: `Unknown tool: ${toolName}` };
  }

  private async invokeLocalPhoneAdapter(
    action: string,
    params: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<CrossDeviceToolResult> {
    if (signal?.aborted) {
      return { ok: false, code: 'CLIENT_ABORTED', status: 499, message: 'Client disconnected.' };
    }
    const invokePromise = this.localPhoneAdapter!.invoke(action, params, signal ? { signal } : undefined);
    if (!signal) return invokePromise;
    return new Promise<CrossDeviceToolResult>((resolveResult, rejectResult) => {
      const onAbort = () => {
        resolveResult({ ok: false, code: 'CLIENT_ABORTED', status: 499, message: 'Client disconnected.' });
      };
      if (signal.aborted) {
        onAbort();
        return;
      }
      signal.addEventListener('abort', onAbort, { once: true });
      invokePromise.then(
        (res) => {
          signal.removeEventListener('abort', onAbort);
          resolveResult(res);
        },
        (err) => {
          signal.removeEventListener('abort', onAbort);
          if (signal.aborted) {
            onAbort();
          } else {
            rejectResult(err);
          }
        },
      );
    });
  }
}

export function buildCrossDeviceAgentToolsRuntime(
  bridge?: CrossDeviceBridge,
): {
  runtimeId: string;
  tools: WireToolSchema[];
  execute: (
    call: { name: string; input: Record<string, unknown> },
    options?: { signal?: AbortSignal },
  ) => Promise<{ ok: boolean; content: string; isError?: boolean } | null>;
} | null {
  if (!bridge) return null;
  const cfg = bridge.getConfig();
  const tools: WireToolSchema[] = [];

  if (cfg.enablePcControlTools) {
    tools.push(
      {
        name: 'pc_list_devices',
        description: 'List same-account online PCs running Osmat / osmat-runner under AgentHub, including valid ws-* workspace IDs.',
        inputSchema: { type: 'object', properties: {}, required: [] },
      },
      {
        name: 'pc_control',
        description: 'dispatch_session starts or continues a PC task, cancel_session (or interrupt) stops an active turn. For queued or indeterminate tasks use read_session with commandId to check acceptance before retrying. Read replies by cursor and append matching segments in order.',
        inputSchema: {
          type: 'object',
          properties: {
            runnerId: { type: 'string', description: 'Target PC runner ID from pc_list_devices.' },
            action: { type: 'string', enum: ['system_status', 'remote_control_info', 'dispatch_session', 'read_session', 'cancel_session', 'interrupt'] },
            after: { type: 'integer', description: 'For read_session use the cursor returned by dispatch or the last page.' },
            commandId: { type: 'string', description: 'For read_session pass the commandId of a queued dispatch.' },
            prompt: { type: 'string', description: 'Prompt to dispatch when action="dispatch_session".' },
            workspacePath: { type: 'string', description: 'Remote workspace ID (ws-*) from pc_list_devices for new sessions.' },
            hubSessionId: { type: 'string', description: 'Existing hub session ID when continuing, reading, or canceling a remote session.' },
            agent: { type: 'string', description: 'Target agent engine (codex / claude_code / antigravity / osmat).' },
          },
          required: ['runnerId', 'action'],
        },
      },
    );
  }

  if (cfg.enablePhoneControlTools) {
    tools.push(
      {
        name: 'remote_phone_list',
        description: 'List same-account online Android phones running Osmat (or locally connected via ADB).',
        inputSchema: { type: 'object', properties: {}, required: [] },
      },
      {
        name: 'remote_phone_control',
        description: 'Operate a same-account online Android phone running Osmat (observe screen, guarded UI act, launch app, media control, or Termux shell; payment/PIN screens remain hard-blocked).',
        inputSchema: {
          type: 'object',
          properties: {
            nodeId: { type: 'string', description: 'Optional phone node ID from remote_phone_list (defaults to first online phone).' },
            action: { type: 'string', enum: ['observe', 'act', 'launch', 'termux_exec', 'media'] },
            params: { type: 'object', description: 'Action parameters (e.g. { packageName }, { actions: [...] }, { command }, { mediaAction }).' },
          },
          required: ['action'],
        },
      },
    );
  }

  if (tools.length === 0) return null;
  const registered = new Set(tools.map((t) => t.name));
  return {
    runtimeId: 'cross_device',
    tools,
    execute: async (call, options) => {
      if (!registered.has(call.name)) return null;
      const res = await bridge.executeTool(call.name, call.input, options);
      return {
        ok: res.ok,
        content: JSON.stringify(res),
        ...(res.ok ? {} : { isError: true }),
      };
    },
  };
}
