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
import { dirname, join, resolve } from 'node:path';
import type { WireToolSchema } from '@osmat/protocol';
import type { AgentHubGatewayClient } from './agenthub-client.js';
import type { DesktopSystemTelemetryService } from './desktop-system-telemetry.js';
import type { LocalOsmatRunnerDirectClient } from './local-runner-direct.js';
import { LocalCommandOutcomeLedger, readLocalSessionReplies } from './local-pc-control.js';
import { normalizePathSlashes } from './local-runner-merge.js';
import { resolveDefaultOsmatHomeDir } from './osmat-home.js';
import { readJsonFileSafe, writeAtomicUtf8Sync } from './product-store-io.js';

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
  hostRunning: boolean;
  requiresPin: boolean;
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
  isAvailable(): Promise<boolean>;
  invoke(action: string, params: Record<string, unknown>): Promise<{ ok: boolean; data?: unknown; code?: string; message?: string }>;
}

const BLOCKED_PUBLIC_RELAY_HOSTS = [
  '1kb.ren',
  'openuu.org',
  'iroh.network',
  'iroh.link',
  'iroh.computer',
  'n0.computer',
  'stun.l.google.com',
  'stun.cloudflare.com',
];

const REMOTE_WORKSPACE_ID_RE = /^ws-[A-Za-z0-9_-]{1,24}-[0-9a-f]{16}$/u;

function isEphemeralRemoteWorkspace(wsId: string, label?: string): boolean {
  const idLower = wsId.toLowerCase();
  if (
    idLower.startsWith('ws-_tmp') ||
    idLower.startsWith('ws-.tmp') ||
    idLower.startsWith('ws-agenthub-native-') ||
    idLower.startsWith('ws-temp-') ||
    idLower.startsWith('ws-probe-workspace-') ||
    idLower.startsWith('ws-outputs-')
  ) {
    return true;
  }
  const lbl = (label ?? '').replace(/\\/g, '/').toLowerCase();
  return (
    lbl.includes('/appdata/local/temp') ||
    lbl.includes('/.claude/worktrees/') ||
    lbl.includes('/_scratch/') ||
    lbl.includes('/e2e-data/')
  );
}

function normalizeRemoteAgentType(raw: unknown, available: string[]): string {
  const clean = String(raw ?? '').trim().toLowerCase();
  if (!clean || clean === 'auto') return available.includes('osmat') ? 'osmat' : 'codex';
  if (clean === 'claude' || clean === 'claude-code' || clean === 'claude_code') return 'claude_code';
  if (clean === 'antigravity' || clean === 'agy') return 'antigravity';
  return clean;
}

function isStrictPrivateOrTailnetHost(hostname: string): boolean {
  const h = hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (h === 'localhost' || h === '::1' || h.endsWith('.ts.net')) return true;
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
    const host = u.hostname.toLowerCase();
    if (BLOCKED_PUBLIC_RELAY_HOSTS.some((banned) => host === banned || host.endsWith(`.${banned}`))) {
      return { isTailnet: false, normalized: '' };
    }
    const isTailnet = isStrictPrivateOrTailnetHost(host);
    if (requiredScope === 'tailnet' && !isTailnet) return { isTailnet: false, normalized: '' };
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

function asObject(val: unknown): Record<string, unknown> | null {
  return val && typeof val === 'object' && !Array.isArray(val) ? (val as Record<string, unknown>) : null;
}

function extractRunnerMeta(rawRunner: Record<string, unknown>): {
  id: string;
  name: string;
  online: boolean;
  hostGeneration: string;
  workspaces: string[];
  workspaceLabels: Record<string, string>;
  availableAgents: string[];
} {
  const hello = asObject(rawRunner.hello);
  const id = String(rawRunner.runner_id ?? rawRunner.id ?? '').trim();
  const name = String(
    hello?.device_name ?? rawRunner.device_name ?? rawRunner.deviceName ?? id,
  ).trim() || id;
  const hostGeneration = String(
    hello?.host_generation ?? rawRunner.host_generation ?? rawRunner.hostGeneration ?? '',
  ).trim();
  const rawWs = Array.isArray(hello?.workspaces)
    ? hello.workspaces
    : Array.isArray(rawRunner.workspaces)
      ? rawRunner.workspaces
      : [];
  const workspaces = rawWs.filter((w): w is string => typeof w === 'string' && w.trim().length > 0);
  const workspaceLabels: Record<string, string> = {};
  const rawLabels = asObject(hello?.workspace_labels ?? rawRunner.workspace_labels);
  if (rawLabels) {
    for (const [k, v] of Object.entries(rawLabels)) {
      if (typeof v === 'string' && v.trim()) workspaceLabels[k] = v.trim();
    }
  }
  const rawAgents = Array.isArray(hello?.available_agents) ? hello.available_agents : [];
  const availableAgents = rawAgents
    .map((item) => asObject(item))
    .filter((a): a is Record<string, unknown> => Boolean(a && a.available !== false && a.launchable !== false))
    .map((a) => String(a.id ?? '').trim())
    .filter(Boolean);
  return { id, name, online: Boolean(rawRunner.online), hostGeneration, workspaces, workspaceLabels, availableAgents };
}

export class CrossDeviceBridge {
  private readonly configFile: string | null;
  private config: CrossDeviceConfig;
  private readonly localCommandLedger = new LocalCommandOutcomeLedger();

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

  public async listPeers(): Promise<{ ok: boolean; pcs: CrossDevicePeerSummary[]; phones: CrossDevicePeerSummary[]; warning?: string }> {
    const pcs: CrossDevicePeerSummary[] = [];
    const phones: CrossDevicePeerSummary[] = [];
    const status = this.agentHubClient.getStatusSummary();
    let warning: string | undefined;

    let sessionsStatus = 503;
    let sessionsBody: Record<string, unknown> = { error: 'AGENTHUB_NOT_CONFIGURED' };

    if (status.configured && status.hasAuth) {
      const [sessionsRes, mobileRes] = await Promise.all([
        this.agentHubClient.proxyJson('GET', '/v3/remote/sessions'),
        this.agentHubClient.proxyJson('GET', '/v3/remote/mobile-nodes'),
      ]);
      sessionsStatus = sessionsRes.status;
      sessionsBody = sessionsRes.body;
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

    const enrichedSessions = this.localRunnerDirect
      ? await this.localRunnerDirect.enrichRemoteSessionsResponse(sessionsStatus, sessionsBody).catch(() => ({ status: sessionsStatus, body: sessionsBody }))
      : { status: sessionsStatus, body: sessionsBody };
    if (enrichedSessions.status >= 200 && enrichedSessions.status < 300 && Array.isArray(enrichedSessions.body.runners)) {
      for (const raw of enrichedSessions.body.runners as Array<Record<string, unknown>>) {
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

    if (this.localPhoneAdapter && (await this.localPhoneAdapter.isAvailable().catch(() => false))) {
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
  }): Promise<RemoteControlSessionPlan> {
    const runnerId = (params.runnerId ?? '').trim();
    const deviceName = params.deviceName?.trim() || runnerId || 'Workstation';
    if (!params.isLocalHost && !this.config.reuseRunnerForRemoteControl) {
      return {
        ok: false,
        source: 'manual',
        runnerId,
        deviceName,
        deviceCode: '',
        tailnetCoordUrl: '',
        tailnetRelayUrl: '',
        publicCoordUrl: '',
        publicRelayUrl: '',
        hostRunning: false,
        requiresPin: true,
        message: '已在设置中关闭远程操控复用 osmat-runner 通道，请使用手动远控路由配置。',
      };
    }

    let deviceCode = '';
    let tailnetCoordUrl = '';
    let tailnetRelayUrl = '';
    let publicCoordUrl = '';
    let publicRelayUrl = '';
    let hostRunning = false;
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

    if (params.isLocalHost && this.systemTelemetry) {
      const snap = await this.systemTelemetry.getSnapshot(true);
      const rc = snap.remoteDesktop?.openuu;
      if (rc) {
        source = 'local-telemetry';
        hostRunning = Boolean(rc.running);
        if (rc.deviceCode) deviceCode = rc.deviceCode.replace(/[^0-9]/g, '').slice(0, 9);
        ingestGenericEndpoint(rc.coordUrl, rc.relayUrl);
      }
    } else if (runnerId) {
      const encoded = encodeURIComponent(runnerId);
      const rcRes = await this.agentHubClient.proxyJson('POST', `/v3/remote/runners/${encoded}/remote-control/session`, {});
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
        hostRunning = b.host_running !== false;
      } else {
        const sysRes = await this.agentHubClient.proxyJson('GET', `/v3/remote/runners/${encoded}/system`);
        if (sysRes.ok) {
          const snap = (asObject(sysRes.body.system) ?? asObject(sysRes.body.snapshot) ?? sysRes.body) as Record<string, unknown>;
          const rd = asObject(asObject(snap.remoteDesktop)?.openuu);
          if (rd) {
            source = 'osmat-runner';
            hostRunning = Boolean(rd.running);
            if (typeof rd.deviceCode === 'string') deviceCode = rd.deviceCode.replace(/[^0-9]/g, '').slice(0, 9);
            ingestGenericEndpoint(rd.coordUrl, rd.relayUrl);
          }
        }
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
        host_running: Boolean(rc.running),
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
  ): Promise<{ ok: boolean; data?: unknown; code?: string; message?: string }> {
    if (toolName === 'pc_list_devices' || toolName === 'pc_control') {
      if (!this.config.enablePcControlTools) {
        return {
          ok: false,
          code: 'CROSS_DEVICE_TOOL_DISABLED',
          message: 'PC control tools are disabled in Settings -> Runner, Devices & Plugins -> Cross-Device Control.',
        };
      }
      if (toolName === 'pc_list_devices') {
        const peers = await this.listPeers();
        return { ok: true, data: { pcs: peers.pcs, count: peers.pcs.length, warning: peers.warning } };
      }
      const action = String(input.action ?? 'system_status').trim();
      const runnerId = String(input.runnerId ?? input.runner_id ?? '').trim();
      if (!runnerId) {
        return { ok: false, code: 'MISSING_RUNNER_ID', message: 'runnerId is required. Call pc_list_devices first.' };
      }
      if (action === 'read_session') {
        const hub = String(input.hubSessionId ?? input.hub_session_id ?? '').trim();
        const after = input.after ?? 0;
        if (!hub || !Number.isSafeInteger(after) || Number(after) < 0) {
          return { ok: false, code: 'INVALID_SESSION_CURSOR', message: 'Provide hubSessionId and a non-negative cursor.' };
        }
        const commandId = String(input.commandId ?? input.command_id ?? '').trim();
        if (this.localRunnerDirect && (await this.localRunnerDirect.matchesLocalRunnerId(runnerId))) {
          return readLocalSessionReplies(this.localRunnerDirect, this.localCommandLedger, {
            runnerId, hubSessionId: hub, after: Number(after), ...(commandId ? { commandId } : {}),
          });
        }
        const path = '/v3/remote/sessions/' + encodeURIComponent(runnerId) + '/' + encodeURIComponent(hub);
        const query = new URLSearchParams({ after: String(after) });
        if (commandId) query.set('commandId', commandId);
        const page = await this.agentHubClient.proxyJson('GET', path + '/replies?' + query);
        if (!page.ok) return { ok: false, code: page.code ?? 'HTTP_' + page.status, message: 'Cannot read the delegated session.' };
        if (commandId && (page.body.commandId !== commandId || !page.body.status)) {
          return { ok: false, code: 'COMMAND_STATUS_UNAVAILABLE', message: 'Gateway did not return the requested command status.' };
        }
        return { ok: true, data: page.body };
      }
      if (action === 'system_status') {
        const res = await this.agentHubClient.proxyJson('GET', `/v3/remote/runners/${encodeURIComponent(runnerId)}/system`);
        if (res.ok) return { ok: true, data: res.body.system ?? res.body };
        if (res.status === 404 || res.status === 501) {
          return {
            ok: false,
            code: 'UNSUPPORTED_GATEWAY_FEATURE',
            message: 'Gateway or target runner does not expose /v3/remote/runners/:id/system yet.',
          };
        }
        return { ok: false, code: res.code ?? `HTTP_${res.status}`, message: String(res.body.message ?? 'Unable to read remote PC telemetry.') };
      }
      if (action === 'remote_control_info') {
        const plan = await this.resolveRunnerRemoteControlSession({ runnerId });
        return { ok: plan.ok, data: plan, message: plan.message };
      }
      if (action === 'dispatch_session') {
        const prompt = String(input.prompt ?? '').trim();
        if (!prompt) {
          return { ok: false, code: 'PROMPT_REQUIRED', message: 'prompt is required for pc_control(action="dispatch_session").' };
        }
        const sessionsProxy = await this.agentHubClient.proxyJson('GET', '/v3/remote/sessions');
        const sessionsSnap = this.localRunnerDirect
          ? await this.localRunnerDirect.enrichRemoteSessionsResponse(sessionsProxy.status, sessionsProxy.body)
          : sessionsProxy;
        const runners = Array.isArray(sessionsSnap.body.runners) ? (sessionsSnap.body.runners as Array<Record<string, unknown>>) : [];
        const targetRaw = runners.find((r) => String(r.runner_id ?? r.id ?? '') === runnerId);
        const target = targetRaw ? extractRunnerMeta(targetRaw) : null;
        if (!target || !target.online) {
          return { ok: false, code: 'RUNNER_OFFLINE', message: `Target PC "${runnerId}" is offline or unreachable.` };
        }
        if (!target.hostGeneration) {
          return { ok: false, code: 'MISSING_HOST_GENERATION', message: `Target PC "${runnerId}" has not reported host_generation yet.` };
        }
        const sessionsOk = sessionsSnap.status >= 200 && sessionsSnap.status < 300;
        const cursor = sessionsOk && Number.isFinite(Number(sessionsSnap.body.cursor)) ? Number(sessionsSnap.body.cursor) : 0;
        const localCursor = sessionsOk && Number.isFinite(Number(sessionsSnap.body.local_cursor)) ? Number(sessionsSnap.body.local_cursor) : cursor;
        const explicitSessionId = String(input.hubSessionId ?? input.hub_session_id ?? '').trim();
        const clientCmdId = `xdev-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
        const hubSessionId = explicitSessionId || `osmat-${clientCmdId}`;
        const dispatchCommand = async (command: Record<string, unknown>, workspaceId?: string) => {
          const payload = {
            client_cmd_id: clientCmdId, hub_session_id: hubSessionId, host_generation: target.hostGeneration, command,
          };
          const session = { runnerId, hubSessionId, workspaceId, cursor, commandId: clientCmdId };
          if (this.localRunnerDirect) {
            const direct = await this.localRunnerDirect.executeCommandDirect(runnerId, payload);
            if (direct.handled) {
              const localSession = { ...session, cursor: localCursor };
              if (direct.status === 502 || direct.body.error === 'command_outcome_unknown') {
                this.localCommandLedger.record({ runnerId, commandId: clientCmdId, hubSessionId, status: 'indeterminate' });
                return {
                  ok: false, code: 'COMMAND_OUTCOME_UNKNOWN',
                  data: { ...localSession, status: 'indeterminate', local: true },
                  message: 'Use read_session with this commandId before retrying.',
                };
              }
              if (direct.body.ok !== true) {
                const code = String(direct.body.error ?? 'command_rejected');
                this.localCommandLedger.record({ runnerId, commandId: clientCmdId, hubSessionId, status: 'rejected', code });
                return { ok: false, code, message: String(direct.body.message ?? 'Local command rejected.') };
              }
              this.localCommandLedger.record({ runnerId, commandId: clientCmdId, hubSessionId, status: 'accepted' });
              return { ok: true, data: { ...localSession, status: 'accepted', accepted: true, local: true } };
            }
          }
          const res = await this.agentHubClient.proxyJson('POST', `/v3/remote/runners/${encodeURIComponent(runnerId)}/commands`, payload);
          if (!res.ok && res.status < 500) {
            return { ok: false, code: res.code ?? `HTTP_${res.status}`, message: String(res.body.message ?? 'Remote PC command rejected.') };
          }
          if (!res.ok || res.body.status !== 'queued' || res.body.client_cmd_id !== clientCmdId) {
            return { ok: false, code: 'COMMAND_OUTCOME_UNKNOWN', data: { ...session, status: 'indeterminate' },
              message: 'Use read_session with this commandId before retrying.' };
          }
          return { ok: true, data: { ...session, status: 'queued' } };
        };

        if (explicitSessionId) {
          return dispatchCommand({ action: 'send_prompt', text: prompt, acquire_control: true });
        }

        const requestedWs = String(input.workspacePath ?? input.workspace_path ?? '').trim();
        const normalizedRequestedWs = requestedWs ? normalizePathSlashes(requestedWs) : '';
        const validWorkspaces = target.workspaces.filter((w) => REMOTE_WORKSPACE_ID_RE.test(w));
        const resolvedWs = requestedWs && requestedWs !== '.'
          ? validWorkspaces.find(id => id === requestedWs || target.workspaceLabels[id] === requestedWs || target.workspaceLabels[id] === normalizedRequestedWs)
          : validWorkspaces.find(id => !isEphemeralRemoteWorkspace(id, target.workspaceLabels[id])) ?? validWorkspaces[0];
        if (!resolvedWs) {
          return {
            ok: false,
            code: 'INVALID_WORKSPACE_ID',
            message: 'A valid remote workspace ID (ws-*) is required to create a new PC session; call pc_list_devices to inspect workspaces.',
          };
        }
        return dispatchCommand({
          action: 'connect', mode: 'create', workspace_path: resolvedWs,
          agent_type: normalizeRemoteAgentType(input.agent, target.availableAgents),
          initial_prompt: { text: prompt },
        }, resolvedWs);
      }
      return { ok: false, code: 'UNSUPPORTED_ACTION', message: `Unsupported pc_control action: "${action}".` };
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
        const peers = await this.listPeers();
        return { ok: true, data: { phones: peers.phones, count: peers.phones.length, warning: peers.warning } };
      }
      const action = String(input.action ?? 'observe').trim();
      const nodeId = String(input.nodeId ?? input.node_id ?? '').trim();
      const params = (asObject(input.params) ?? input) as Record<string, unknown>;

      const peers = await this.listPeers();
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
        return this.localPhoneAdapter.invoke(action, params);
      }

      const invokeRes = await this.agentHubClient.proxyJson(
        'POST',
        `/v3/remote/mobile-nodes/${encodeURIComponent(chosen.id)}/invoke`,
        { action, params, timeout_ms: 25_000 },
        { timeoutMs: 30_000 },
      );
      if (invokeRes.status === 404 || invokeRes.status === 501) {
        return {
          ok: false,
          code: invokeRes.code ?? 'UNSUPPORTED_GATEWAY_FEATURE',
          message: String(invokeRes.body.message ?? 'Mobile node relay is unavailable or phone is offline.'),
        };
      }
      return invokeRes.ok
        ? { ok: true, data: invokeRes.body }
        : {
            ok: false,
            code: invokeRes.code ?? `HTTP_${invokeRes.status}`,
            message: String(invokeRes.body.message ?? 'Remote phone invocation failed.'),
          };
    }

    return { ok: false, code: 'UNKNOWN_CROSS_DEVICE_TOOL', message: `Unknown tool: ${toolName}` };
  }
}

export function buildCrossDeviceAgentToolsRuntime(
  bridge?: CrossDeviceBridge,
): {
  tools: WireToolSchema[];
  execute: (call: { name: string; input: Record<string, unknown> }) => Promise<{ ok: boolean; content: string; isError?: boolean } | null>;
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
        description: 'dispatch_session starts or continues a PC task. For queued tasks use read_session with commandId to check acceptance before retrying. Read replies by cursor and append matching segments in order.',
        inputSchema: {
          type: 'object',
          properties: {
            runnerId: { type: 'string', description: 'Target PC runner ID from pc_list_devices.' },
            action: { type: 'string', enum: ['system_status', 'remote_control_info', 'dispatch_session', 'read_session'] },
            after: { type: 'integer', description: 'For read_session use the cursor returned by dispatch or the last page.' },
            commandId: { type: 'string', description: 'For read_session pass the commandId of a queued dispatch.' },
            prompt: { type: 'string', description: 'Prompt to dispatch when action="dispatch_session".' },
            workspacePath: { type: 'string', description: 'Remote workspace ID (ws-*) from pc_list_devices for new sessions.' },
            hubSessionId: { type: 'string', description: 'Existing hub session ID when continuing an active remote session.' },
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
    tools,
    execute: async (call) => {
      if (!registered.has(call.name)) return null;
      const res = await bridge.executeTool(call.name, call.input);
      return {
        ok: res.ok,
        content: JSON.stringify(res),
        ...(res.ok ? {} : { isError: true }),
      };
    },
  };
}
