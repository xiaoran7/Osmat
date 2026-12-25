/**
 * Osmat v2.6.3 — Integrated Desktop `osmat-runner` Lifecycle Control Card (`AgentHubRunnerSidecarCard.tsx`).
 * - Inside Windows Tauri (`isTauriDesktopHost`), talks directly to Rust `runner_runtime` IPC (`FloorJobCage` supervised,
 *   auto-starts with Osmat, supports silent headless-tray login startup & lossless `~/.agenthub/` -> `~/.Osmat/runner/` migration).
 * - In standalone Web/Server mode, falls back cleanly to `/v1/desktop/osmat-runner/{status,start,stop,migrate-legacy}`.
 * - Strictly adopts any already-running external legacy `agenthub-runner` read-only without port collisions.
 * Author: Tanner
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import { resolveHubApiUrl, withAndroidLoopbackAuth } from '../state/productApiClient';
import type { OsmatProductStore } from '../types/product';
import { WindowsControlPanel } from './WindowsControlPanel';
import {
  getDesktopOsmatRunnerStatus,
  isTauriDesktopHost,
  migrateDesktopLegacyRunnerConfig,
  setDesktopLaunchAtLogin,
  setDesktopRunnerAutoStart,
  startDesktopOsmatRunner,
  stopDesktopOsmatRunner,
  takeoverDesktopLegacyRunner,
  type DesktopOsmatRunnerStatus,
  type DesktopRunnerActionOutcome,
} from '../utils/tauriHostBridge';
import { IconAlertFence, IconCheck, IconMonitor, IconPlay, IconRefresh, IconStop } from './Icons';

export function normalizeGatewayUrl(raw: string | null | undefined): string {
  const trimmed = (raw ?? '').trim();
  if (!trimmed) return '';
  try {
    const parsed = new URL(trimmed);
    const protocol = parsed.protocol.toLowerCase();
    const host = parsed.host.toLowerCase();
    const path = parsed.pathname.replace(/\/+$/, '');
    return `${protocol}//${host}${path}${parsed.search}`.replace(/\/+$/, '');
  } catch {
    return trimmed.toLowerCase().replace(/\/+$/, '');
  }
}

export function isGatewayMismatch(
  boundGateway: string | null | undefined,
  configuredBaseUrl: string | null | undefined,
): boolean {
  const bound = normalizeGatewayUrl(boundGateway);
  const configured = normalizeGatewayUrl(configuredBaseUrl);
  return Boolean(bound && configured && bound !== configured);
}

export function resolveRunnerStateBadge(status: DesktopOsmatRunnerStatus | null): { cls: string; label: string } {
  if (status?.state === 'managed_running') {
    if (status.remoteConnected === false) {
      return { cls: 'pill-warn', label: '本地运行 · 远程离线' };
    }
    return { cls: 'pill-ok', label: '内置运行中' };
  }
  if (status?.state === 'external_running') {
    if (status.remoteConnected === false) {
      return { cls: 'pill-warn', label: '外部运行 · 远程离线' };
    }
    return { cls: 'pill-warn', label: '检测到外部独立 Runner' };
  }
  if (status?.state === 'stopped') {
    return { cls: 'pill-muted', label: '已内置 · 待启动' };
  }
  return { cls: 'pill-danger', label: '未检测到 osmat-runner' };
}

export interface RunnerBindActionState {
  forceRebind: boolean;
  idleLabel: string;
  busyLabel: string;
}

export function resolveRunnerBindAction(
  status: DesktopOsmatRunnerStatus | null,
  hasAgentHubAuth: boolean | undefined,
  configuredBaseUrl: string | null | undefined,
): RunnerBindActionState | null {
  if (!hasAgentHubAuth || !status) return null;
  if (!status.boundGateway) {
    return { forceRebind: false, idleLabel: '复用平台账号一键绑定', busyLabel: '绑定中…' };
  }
  if (isGatewayMismatch(status.boundGateway, configuredBaseUrl) || status.remoteConnected === false) {
    return { forceRebind: true, idleLabel: '重新绑定当前网关', busyLabel: '重新绑定中…' };
  }
  return null;
}

export async function requestAutoBindRunner(
  forceRebind: boolean,
  fetchImpl: typeof fetch = fetch,
): Promise<{
  ok: boolean;
  statusCode: number;
  status?: DesktopOsmatRunnerStatus;
  message?: string;
  error?: string;
}> {
  const url = resolveHubApiUrl('/v1/desktop/osmat-runner/auto-bind');
  const res = await fetchImpl(
    url,
    withAndroidLoopbackAuth(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(forceRebind ? { forceRebind: true } : {}),
    }),
  );
  const data = (await res.json().catch(() => ({}))) as {
    ok?: boolean;
    status?: DesktopOsmatRunnerStatus;
    message?: string;
    error?: string;
  };
  return {
    ok: res.ok && data.ok !== false,
    statusCode: res.status,
    status: data.status,
    message: data.message,
    error: data.error,
  };
}

export interface AutoBindRunnerDeps {
  inTauri: boolean;
  currentStatus: DesktopOsmatRunnerStatus | null;
  workspacePath?: string;
  forceRebind: boolean;
  startDesktopRunner: (workspacePath?: string) => Promise<DesktopRunnerActionOutcome | null>;
  requestAutoBind: (forceRebind: boolean) => Promise<Awaited<ReturnType<typeof requestAutoBindRunner>>>;
  setStatus: (status: DesktopOsmatRunnerStatus) => void;
  loadStatus: () => Promise<void>;
  pushToast: (message: string) => void;
}

export async function executeAutoBindRunner(deps: AutoBindRunnerDeps): Promise<void> {
  const {
    inTauri,
    currentStatus,
    workspacePath,
    forceRebind,
    startDesktopRunner,
    requestAutoBind,
    setStatus,
    loadStatus,
    pushToast,
  } = deps;
  if (inTauri && !currentStatus?.running) {
    const started = await startDesktopRunner(workspacePath);
    if (started?.status) setStatus(started.status);
    if (!started || !started.ok || !started.status.running) {
      pushToast(started?.message || started?.error || '启动 osmat-runner 失败');
      return;
    }
  }
  const data = await requestAutoBind(forceRebind);
  if (inTauri) {
    await loadStatus();
  } else if (data.status) {
    setStatus(data.status);
  } else {
    await loadStatus();
  }
  pushToast(
    data.message ??
      data.error ??
      (data.ok
        ? forceRebind
          ? '已重新绑定本机 osmat-runner 至当前平台网关'
          : '已复用平台账号绑定本机 osmat-runner'
        : `绑定失败 (HTTP ${data.statusCode})`),
  );
}

const RUNNER_STATUS_TIMEOUT_MS = 8_000;

function formatLocalClockTime(ms: number): string {
  const d = new Date(ms);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

export function AgentHubRunnerSidecarCard({
  store,
  target,
  onInspectLocalHost,
}: {
  store: OsmatProductStore;
  target?: { runnerId: string; hubSessionId: string } | null;
  onInspectLocalHost?: (deviceName: string) => void;
}) {
  const [loading, setLoading] = useState(false);
  const [actionBusy, setActionBusy] = useState(false);
  const [status, setStatus] = useState<DesktopOsmatRunnerStatus | null>(null);
  const [sampledAt, setSampledAt] = useState<number | null>(null);
  const [errorMsg, setErrorMsg] = useState('');
  const mountedRef = useRef(true);
  const loadSeqRef = useRef(0);
  const loadAbortRef = useRef<AbortController | null>(null);
  const inTauri = isTauriDesktopHost();

  const applyFreshStatus = useCallback((next: DesktopOsmatRunnerStatus) => {
    setStatus(next);
    setSampledAt(Date.now());
    setErrorMsg('');
  }, []);

  const isAndroidStandalone =
    store.connectionMode === 'android-standalone' ||
    (store.hostCapabilities.platform === 'android' && store.connectionMode !== 'server-hub');

  const loadStatus = useCallback(async () => {
    if (isAndroidStandalone) return;
    loadAbortRef.current?.abort();
    const ctrl = new AbortController();
    loadAbortRef.current = ctrl;
    const seq = ++loadSeqRef.current;
    let timedOut = false;
    const timer = globalThis.setTimeout(() => {
      timedOut = true;
      ctrl.abort();
    }, RUNNER_STATUS_TIMEOUT_MS);
    setLoading(true);
    try {
      if (inTauri) {
        const nativeStatus = await getDesktopOsmatRunnerStatus();
        if (!mountedRef.current || ctrl.signal.aborted || seq !== loadSeqRef.current) return;
        if (nativeStatus) {
          applyFreshStatus(nativeStatus);
          return;
        }
      }
      const url = resolveHubApiUrl('/v1/desktop/osmat-runner/status');
      const res = await fetch(url, withAndroidLoopbackAuth(url, { signal: ctrl.signal }));
      const data = (await res.json().catch(() => null)) as {
        ok?: boolean;
        runner?: DesktopOsmatRunnerStatus;
        message?: string;
      } | null;
      if (!mountedRef.current || ctrl.signal.aborted || seq !== loadSeqRef.current) return;
      if (res.ok && data?.runner) {
        applyFreshStatus(data.runner);
      } else {
        setErrorMsg(data?.message ?? `无法查询本机 osmat-runner 状态 (HTTP ${res.status})`);
      }
    } catch (err) {
      if (!mountedRef.current || seq !== loadSeqRef.current) return;
      if (ctrl.signal.aborted && !timedOut) return;
      if (timedOut) {
        setErrorMsg('查询本机 osmat-runner 状态超时，请确认本机控制面正常后重试');
        return;
      }
      const raw = err instanceof Error ? err.message : '';
      const isNetErr = /failed to fetch|networkerror|load failed/i.test(raw);
      setErrorMsg(
        isNetErr
          ? '未连接到本机桌面服务，请确认 Osmat 本地控制面已启动后重试'
          : raw || '无法连接本机桌面服务',
      );
    } finally {
      globalThis.clearTimeout(timer);
      if (mountedRef.current && seq === loadSeqRef.current) {
        setLoading(false);
      }
    }
  }, [applyFreshStatus, inTauri, isAndroidStandalone]);

  const agentHubAuthFingerprint = store.settings.agentHubAuthFingerprint ?? '';
  const agentHubBaseUrl = store.settings.agentHubBaseUrl ?? '';

  useEffect(() => {
    mountedRef.current = true;
    void loadStatus();
    return () => {
      mountedRef.current = false;
      loadAbortRef.current?.abort();
    };
  }, [loadStatus, agentHubAuthFingerprint, agentHubBaseUrl]);

  const triggerAction = async (action: 'start' | 'stop') => {
    setActionBusy(true);
    try {
      if (inTauri) {
        const res =
          action === 'start'
            ? await startDesktopOsmatRunner(store.selectedWorkspacePath || undefined)
            : await stopDesktopOsmatRunner();
        if (res) {
          applyFreshStatus(res.status);
          store.pushToast(res.message);
          return;
        }
      }
      const url = resolveHubApiUrl(`/v1/desktop/osmat-runner/${action}`);
      const res = await fetch(
        url,
        withAndroidLoopbackAuth(url, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ workspacePath: store.selectedWorkspacePath || undefined }),
        }),
      );
      const data = (await res.json().catch(() => ({}))) as {
        ok?: boolean;
        runner?: DesktopOsmatRunnerStatus;
        message?: string;
        error?: string;
      };
      if (data.runner) applyFreshStatus(data.runner);
      store.pushToast(data.message ?? data.error ?? (res.ok ? '操作成功' : `操作失败 (HTTP ${res.status})`));
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      store.pushToast(
        action === 'start'
          ? `启动 osmat-runner 失败：${msg || '无法连接本机服务'}`
          : `停止 osmat-runner 失败：${msg || '无法连接本机服务'}`,
      );
    } finally {
      setActionBusy(false);
    }
  };

  const handleAutoBindRunner = async (forceRebind = false) => {
    setActionBusy(true);
    try {
      await executeAutoBindRunner({
        inTauri,
        currentStatus: status,
        workspacePath: store.selectedWorkspacePath || undefined,
        forceRebind,
        startDesktopRunner: startDesktopOsmatRunner,
        requestAutoBind: requestAutoBindRunner,
        setStatus: applyFreshStatus,
        loadStatus,
        pushToast: store.pushToast,
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      store.pushToast(`复用平台账号绑定失败：${msg || '无法连接本机服务'}`);
    } finally {
      setActionBusy(false);
    }
  };

  const handleMigrateLegacy = async () => {
    setActionBusy(true);
    try {
      if (inTauri) {
        const res = await migrateDesktopLegacyRunnerConfig();
        if (res) {
          applyFreshStatus(res.status);
          store.pushToast(res.message);
          return;
        }
      }
      const url = resolveHubApiUrl('/v1/desktop/osmat-runner/migrate-legacy');
      const res = await fetch(url, withAndroidLoopbackAuth(url, { method: 'POST' }));
      const data = (await res.json().catch(() => ({}))) as {
        runner?: DesktopOsmatRunnerStatus;
        message?: string;
      };
      if (data.runner) applyFreshStatus(data.runner);
      store.pushToast(data.message ?? (res.ok ? '已迁移配置至 ~/.Osmat/runner/' : '迁移失败'));
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      store.pushToast(`迁移旧版 Runner 配置失败：${msg || '无法连接本机服务'}`);
    } finally {
      setActionBusy(false);
    }
  };

  const handleToggleAutoStart = async (next: boolean) => {
    if (!inTauri || actionBusy) return;
    setActionBusy(true);
    try {
      const res = await setDesktopRunnerAutoStart(next);
      if (res.ok && res.status) {
        applyFreshStatus(res.status);
        const applied = res.status.autoStartWithOsmat !== false;
        store.pushToast(applied ? '已开启：随 Osmat 启动自动拉起 osmat-runner' : '已关闭自动拉起，可随时手动启动');
      } else {
        store.pushToast(`更新自动启动配置失败：${res.error || '桌面端调用异常'}`);
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      store.pushToast(`更新自动启动配置失败：${msg || '桌面端调用异常'}`);
    } finally {
      setActionBusy(false);
    }
  };

  const handleToggleLoginAutostart = async (next: boolean) => {
    if (!inTauri || actionBusy) return;
    setActionBusy(true);
    try {
      const res = await setDesktopLaunchAtLogin(next);
      if (res.ok) {
        setStatus((prev) => (prev ? { ...prev, launchAtLogin: res.enabled } : prev));
        store.pushToast(
          res.enabled
            ? '已开启开机静默进入托盘（自动保持工作站在线，< 20 MB 内存）'
            : '已取消开机自启',
        );
      } else {
        store.pushToast(`更新开机自启设置失败：${res.error || '桌面端调用异常'}`);
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      store.pushToast(`更新开机自启设置失败：${msg || '桌面端调用异常'}`);
    } finally {
      setActionBusy(false);
    }
  };

  const handleTakeoverLegacy = async () => {
    if (!inTauri) return;
    setActionBusy(true);
    try {
      const res = await takeoverDesktopLegacyRunner(true);
      if (res) {
        applyFreshStatus(res.status);
        store.pushToast(res.message);
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      store.pushToast(`接管内置执行器失败：${msg || '桌面端调用异常'}`);
    } finally {
      setActionBusy(false);
    }
  };

  if (isAndroidStandalone) {
    return (
      <div className="stat-tile" style={{ gap: 6 }}>
        <strong style={{ fontSize: 13 }}>osmat-runner 桌面执行器（PC / 工作站专属）</strong>
        <span className="muted-text" style={{ fontSize: 12.5 }}>
          电脑端启动 Osmat 后内置 osmat-runner 会自动上线；在手机端左侧 AgentHub 列表即可查看并操作该工作站的会话。
        </span>
      </div>
    );
  }

  const stateBadge = resolveRunnerStateBadge(status);
  const gatewayMismatch = isGatewayMismatch(status?.boundGateway, store.settings.agentHubBaseUrl);
  const configuredGateway = normalizeGatewayUrl(store.settings.agentHubBaseUrl);
  const bindAction = resolveRunnerBindAction(
    status,
    store.settings.hasAgentHubAuth,
    store.settings.agentHubBaseUrl,
  );

  const configSourceText =
    status?.configSource === 'osmat-home'
      ? '~/.Osmat/runner/（统一主目录）'
      : status?.configSource === 'agenthub-legacy'
        ? '~/.agenthub/（旧版兼容读取）'
        : '~/.Osmat/runner/（待首次绑定）';

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
      <div className="stat-tile" style={{ gap: 10 }}>
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: 8 }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
            <strong style={{ fontSize: 13.5 }}>本机内置执行器 (osmat-runner)</strong>
            {status ? (
              <span className={`pill ${stateBadge.cls}`}>
                {status.running && stateBadge.cls === 'pill-ok' ? (
                  <IconCheck size={11} />
                ) : stateBadge.cls === 'pill-warn' ? (
                  <IconAlertFence size={11} />
                ) : null}
                <span>{stateBadge.label}</span>
              </span>
            ) : null}
          </div>
          <button type="button" className="btn btn-compact btn-subtle" disabled={loading} onClick={() => void loadStatus()}>
            <IconRefresh size={13} className={loading ? 'is-spinning' : undefined} />
            <span>{loading ? '检测中…' : '刷新'}</span>
          </button>
        </div>

        {errorMsg ? (
          <div
            role="alert"
            style={{
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between',
              flexWrap: 'wrap',
              gap: 8,
              padding: '7px 10px',
              borderRadius: 10,
              border: '1px solid var(--danger-border)',
              background: 'var(--danger-tint)',
              color: 'var(--danger-ink)',
              fontSize: 12.5,
              minWidth: 0,
            }}
          >
            <span style={{ display: 'inline-flex', alignItems: 'flex-start', gap: 6, minWidth: 0 }}>
              <IconAlertFence size={13} style={{ flexShrink: 0, marginTop: 2 }} />
              <span style={{ minWidth: 0, overflowWrap: 'anywhere', wordBreak: 'break-word' }}>{errorMsg}</span>
            </span>
            {status && sampledAt !== null ? (
              <span className="pill pill-warn tabular" style={{ flexShrink: 0 }}>
                缓存采样 {formatLocalClockTime(sampledAt)}
              </span>
            ) : null}
          </div>
        ) : sampledAt !== null ? (
          <div className="muted-text tabular" style={{ fontSize: 11.5 }}>
            最近采样 {formatLocalClockTime(sampledAt)}
          </div>
        ) : null}

        {status ? (() => {
          const cleanDeviceName = status.deviceName?.trim() || '';
          const cleanDeviceId = status.deviceId?.trim() || '';
          const nodeLabel = cleanDeviceName
            ? (cleanDeviceId ? `${cleanDeviceName} (${cleanDeviceId.slice(-6)})` : cleanDeviceName)
            : cleanDeviceId;
          return (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 5, fontSize: 12.5, minWidth: 0 }}>
            {nodeLabel ? (
              <div style={{ display: 'flex', justifyContent: 'space-between', gap: 8, minWidth: 0 }}>
                <span className="muted-text" style={{ flexShrink: 0 }}>本机节点</span>
                <span className="mono" style={{ minWidth: 0, overflowWrap: 'anywhere', textAlign: 'right' }}>{nodeLabel}</span>
              </div>
            ) : null}
            {status.boundGateway ? (
              <div style={{ display: 'flex', justifyContent: 'space-between', gap: 8, minWidth: 0 }}>
                <span className="muted-text" style={{ flexShrink: 0 }}>绑定网关</span>
                <span className="mono" style={{ minWidth: 0, overflowWrap: 'anywhere', textAlign: 'right' }}>{status.boundGateway}</span>
              </div>
            ) : null}
            {gatewayMismatch ? (
              <div style={{ display: 'flex', alignItems: 'flex-start', gap: 6, color: 'var(--warn-ink)', fontSize: 12, minWidth: 0 }}>
                <IconAlertFence size={13} style={{ flexShrink: 0, marginTop: 2 }} />
                <span style={{ minWidth: 0, overflowWrap: 'anywhere', wordBreak: 'break-word' }}>
                  当前平台网关（{configuredGateway}）与已绑定网关不一致，请点击下方按钮重新绑定。
                </span>
              </div>
            ) : null}
            <div style={{ display: 'flex', justifyContent: 'space-between', gap: 8, minWidth: 0 }}>
              <span className="muted-text" style={{ flexShrink: 0 }}>配置目录</span>
              <span className="mono" style={{ minWidth: 0, overflowWrap: 'anywhere', textAlign: 'right' }}>{configSourceText}</span>
            </div>
            <div style={{ display: 'flex', justifyContent: 'space-between', gap: 8, minWidth: 0 }}>
              <span className="muted-text" style={{ flexShrink: 0 }}>本地控制端口</span>
              <span className="mono" style={{ minWidth: 0, overflowWrap: 'anywhere', textAlign: 'right' }}>{status.consoleUrl}</span>
            </div>
            {status.binaryPath ? (
              <div style={{ display: 'flex', justifyContent: 'space-between', gap: 8 }}>
                <span className="muted-text">执行器程序</span>
                <span className="mono" style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', maxWidth: '68%' }} title={status.binaryPath}>
                  {status.binaryName || status.binaryPath}
                </span>
              </div>
            ) : (
              <div className="muted-text" style={{ fontSize: 12 }}>
                请确认安装包内的 <code>runner/osmat-runner.exe</code> 完整，或将其放置于 <code>~/.Osmat/runner/</code> 目录。
              </div>
            )}
            {status.lastError ? (
              <div style={{ color: 'var(--danger-ink)', fontSize: 12, overflowWrap: 'anywhere', wordBreak: 'break-word' }}>{status.lastError}</div>
            ) : null}
          </div>
          );
        })() : null}

        {inTauri || store.hostCapabilities.platform === 'windows' ? (
          <WindowsControlPanel
            key={[status?.state, status?.pid, target?.runnerId, target?.hubSessionId].join('/')}
            target={target}
          />
        ) : null}
        {inTauri && status ? (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 6, paddingTop: 6, borderTop: '1px solid var(--remote-line)' }}>
            <label style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 10, fontSize: 12.5, cursor: 'pointer' }}>
              <span>随 Osmat 自动启动 osmat-runner（推荐，电脑只开一个 Osmat）</span>
              <input
                type="checkbox"
                checked={status.autoStartWithOsmat !== false}
                disabled={actionBusy}
                onChange={(e) => void handleToggleAutoStart(e.target.checked)}
              />
            </label>
            <label style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 10, fontSize: 12.5, cursor: 'pointer' }}>
              <span>开机静默启动到系统托盘（手机随时远程唤醒，空载 &lt; 20 MB）</span>
              <input
                type="checkbox"
                checked={Boolean(status.launchAtLogin)}
                disabled={actionBusy}
                onChange={(e) => void handleToggleLoginAutostart(e.target.checked)}
              />
            </label>
          </div>
        ) : null}

        <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8 }}>
          {status && !status.running ? (
            <button
              type="button"
              className="btn btn-compact btn-primary"
              disabled={actionBusy || !status.binaryFound}
              onClick={() => void triggerAction('start')}
            >
              <IconPlay size={13} />
              <span>{actionBusy ? '启动中…' : '启动 osmat-runner'}</span>
            </button>
          ) : null}
          {status?.managedByOsmat ? (
            <button
              type="button"
              className="btn btn-compact btn-danger"
              disabled={actionBusy}
              onClick={() => void triggerAction('stop')}
            >
              <IconStop size={13} />
              <span>{actionBusy ? '停止中…' : '停止托管 Runner'}</span>
            </button>
          ) : null}
          {bindAction && status ? (
            <button
              type="button"
              className="btn btn-compact btn-primary"
              disabled={actionBusy || (!status.running && !status.binaryFound)}
              onClick={() => void handleAutoBindRunner(bindAction.forceRebind)}
            >
              <span>{actionBusy ? bindAction.busyLabel : bindAction.idleLabel}</span>
            </button>
          ) : null}
          {status?.legacyMigrationAvailable ? (
            <button
              type="button"
              className="btn btn-compact btn-primary"
              disabled={actionBusy}
              onClick={() => void handleMigrateLegacy()}
            >
              <span>无损迁移 ~/.agenthub 配置</span>
            </button>
          ) : null}
          {inTauri && status?.state === 'external_running' && status.binaryFound ? (
            <button
              type="button"
              className="btn btn-compact btn-primary"
              disabled={actionBusy}
              onClick={() => void handleTakeoverLegacy()}
            >
              <span>{actionBusy ? '切换中…' : '切换为 Osmat 内置执行器'}</span>
            </button>
          ) : null}
          {onInspectLocalHost ? (
            <button
              type="button"
              className="btn btn-compact btn-subtle"
              onClick={() => onInspectLocalHost(status?.deviceName || '本机工作站')}
            >
              <IconMonitor size={13} />
              <span>本机状态与远程操控</span>
            </button>
          ) : null}
        </div>
      </div>
    </div>
  );
}
