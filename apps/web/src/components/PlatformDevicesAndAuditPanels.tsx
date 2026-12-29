/**
 * Osmat Cloud Platform Devices, Web Push Notifications & Audit Panels (`PlatformDevicesAndAuditPanels.tsx`).
 * Author: Tanner
 */
import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import { useI18n } from '../i18n/messages';
import { buildDeviceDisplayLabelMap } from '../lib/agenthubRunnerLabels';
import { clientVersion } from '../lib/clientRelease';
import {
  buildPlatformAuditContextItems,
  formatPlatformAuditMetadata,
} from '../lib/platformAuditFormat';
import {
  clearRevokedWorkstationState,
  evaluateBindingDeadline,
  evaluateBindingExpiry,
  formatLocalClockTime,
  type BindingExpiryState,
} from '../lib/platformDeviceHelpers';
import {
  createPlatformDeviceBinding,
  fetchPlatformAudit,
  fetchPlatformDevices,
  platformAccountErrorMessage,
  revokePlatformDevice,
  usePlatformGateway,
  type PlatformAuditEvent,
  type PlatformAuditScope,
  type PlatformDeviceRecord,
} from '../lib/platformGateway';
import {
  disablePlatformWebPush,
  enablePlatformWebPush,
  formatPlatformWebPushToast,
  inspectPlatformWebPush,
  type PlatformWebPushStatus,
} from '../lib/platformPush';
import type { OsmatUiPreferences } from '../state/uiPreferences';
import type { AgentHubGlobalStore } from '../state/useAgentHubStore';
import type { RemoteDesktopStore } from '../state/useRemoteDesktopStore';
import type { OsmatProductStore } from '../types/product';
import { useNativeModalDialog } from '../utils/useNativeModalDialog';
import { ContextHostTelemetryCard } from './ContextHostTelemetryCard';
import { DetailHelpToggletip } from './DetailHelpTip';
import {
  IconBell,
  IconChevronDown,
  IconChevronRight,
  IconCopy,
  IconExternalLink,
  IconHistory,
  IconMonitor,
  IconRefresh,
  IconShieldKey,
  IconSliders,
} from './Icons';
import { formatPlatformShortTime, PlatformInlineErrorBanner, useBusyKeys } from './PlatformAccountPanel';
import {
  SegmentedControl,
  SettingsDivider,
  SettingsInfoRow,
  SettingsNavRow,
  SettingsSection,
  SettingsSwitchRow,
} from './Primitives';

export { evaluateBindingDeadline, evaluateBindingExpiry, type BindingExpiryState };

interface ActiveDeviceBinding {
  binding_code: string;
  deadlineMonoMs: number | null;
  displayExpiresAt: string;
}

export function PlatformDevicesPanel({
  store,
  agentHub,
  remoteDesktop,
}: {
  store: OsmatProductStore;
  agentHub?: AgentHubGlobalStore;
  remoteDesktop?: RemoteDesktopStore;
}) {
  const { locale } = useI18n();
  const isEn = locale === 'en';
  const revokeTitleId = useId().replace(/:/g, '');
  const [devices, setDevices] = useState<PlatformDeviceRecord[] | null>(null);
  const [sampledAt, setSampledAt] = useState<number | null>(null);
  const [devicesError, setDevicesError] = useState('');
  const [devicesLoading, setDevicesLoading] = useState(false);
  const [binding, setBinding] = useState<ActiveDeviceBinding | null>(null);
  const [nowMonoMs, setNowMonoMs] = useState(() => performance.now());
  const [copied, setCopied] = useState(false);
  const { isBusy, runWithBusyKey } = useBusyKeys();
  const [pendingRevoke, setPendingRevoke] = useState<PlatformDeviceRecord | null>(null);
  const dialogRef = useRef<HTMLDialogElement | null>(null);
  const storeRef = useRef(store);
  storeRef.current = store;
  const agentHubRef = useRef(agentHub);
  agentHubRef.current = agentHub;
  const remoteDesktopRef = useRef(remoteDesktop);
  remoteDesktopRef.current = remoteDesktop;
  const mountedRef = useRef(true);
  const reqSeqRef = useRef(0);
  const abortRef = useRef<AbortController | null>(null);

  const bindingExpiry = binding ? evaluateBindingDeadline(binding.deadlineMonoMs, nowMonoMs) : null;
  const bindingExpired = bindingExpiry?.expired ?? false;
  const deviceLabelById = useMemo(
    () => buildDeviceDisplayLabelMap((devices ?? []).map((dev) => ({ id: dev.device_id, name: dev.display_name }))),
    [devices],
  );
  const pendingRevokeLabel = pendingRevoke
    ? (deviceLabelById.get(pendingRevoke.device_id) ?? (pendingRevoke.display_name?.trim() || pendingRevoke.device_id))
    : '';

  const loadDevices = useCallback(async () => {
    abortRef.current?.abort();
    const ctrl = new AbortController();
    abortRef.current = ctrl;
    const reqSeq = ++reqSeqRef.current;
    setDevicesLoading(true);
    try {
      const nextDevices = await fetchPlatformDevices(ctrl.signal);
      if (!mountedRef.current || ctrl.signal.aborted || reqSeq !== reqSeqRef.current) return;
      setDevices(nextDevices);
      setSampledAt(Date.now());
      setDevicesError('');
    } catch (err) {
      if (!mountedRef.current || ctrl.signal.aborted || reqSeq !== reqSeqRef.current) return;
      const message = platformAccountErrorMessage(err, isEn);
      setDevicesError(message);
      storeRef.current.pushToast(message);
    } finally {
      if (mountedRef.current && reqSeq === reqSeqRef.current) {
        setDevicesLoading(false);
      }
    }
  }, [isEn]);

  useEffect(() => {
    mountedRef.current = true;
    void loadDevices();
    return () => {
      mountedRef.current = false;
      abortRef.current?.abort();
    };
  }, [loadDevices]);

  useEffect(() => {
    if (!binding) return;
    const { expired, remainingMs } = evaluateBindingDeadline(binding.deadlineMonoMs, nowMonoMs);
    if (expired || remainingMs === null) return;
    const delay = Math.min(Math.max(1, Math.ceil(remainingMs)), 2_147_483_647);
    const timer = window.setTimeout(() => setNowMonoMs(performance.now()), delay);
    return () => window.clearTimeout(timer);
  }, [binding, nowMonoMs]);

  const closeRevokeDialog = useCallback(() => setPendingRevoke(null), []);
  useNativeModalDialog(dialogRef, pendingRevoke !== null, closeRevokeDialog);

  const handleGenerateBinding = async () => {
    setCopied(false);
    await runWithBusyKey('bind', async () => {
      try {
        const nextBinding = await createPlatformDeviceBinding();
        if (!mountedRef.current) return;
        const receivedMonoMs = performance.now();
        const receivedWallMs = Date.now();
        setNowMonoMs(receivedMonoMs);
        setBinding({
          binding_code: nextBinding.binding_code,
          deadlineMonoMs: nextBinding.ttlMs !== null ? receivedMonoMs + nextBinding.ttlMs : null,
          displayExpiresAt: nextBinding.ttlMs !== null
            ? new Date(receivedWallMs + nextBinding.ttlMs).toISOString()
            : nextBinding.expires_at,
        });
      } catch (err) {
        if (!mountedRef.current) return;
        storeRef.current.pushToast(platformAccountErrorMessage(err, isEn));
      }
    });
  };

  const handleCopyCode = async () => {
    if (!binding) return;
    const currentMonoMs = performance.now();
    if (evaluateBindingDeadline(binding.deadlineMonoMs, currentMonoMs).expired) {
      setNowMonoMs(currentMonoMs);
      return;
    }
    try {
      await navigator.clipboard.writeText(binding.binding_code);
      setCopied(true);
      store.pushToast(isEn ? 'Binding code copied' : '绑定码已复制');
    } catch {
      store.pushToast(isEn ? 'Copy failed; select and copy manually' : '复制失败，请手动选中复制');
    }
  };

  const handleRefreshDevices = () => {
    void loadDevices();
    void agentHubRef.current?.refreshSnapshot({ silent: true, forceHello: true });
  };

  const handleConfirmRevoke = async () => {
    if (!pendingRevoke) return;
    const target = pendingRevoke;
    setPendingRevoke(null);
    await runWithBusyKey(target.device_id, async () => {
      try {
        await revokePlatformDevice(target.device_id);
        const currentHub = agentHubRef.current;
        void currentHub?.refreshSnapshot({ silent: true, forceHello: true });
        if (!mountedRef.current) return;
        clearRevokedWorkstationState(target.device_id, currentHub, remoteDesktopRef.current);
        storeRef.current.pushToast(isEn ? 'Device revoked' : '设备已撤销');
        void loadDevices();
      } catch (err) {
        if (!mountedRef.current) return;
        storeRef.current.pushToast(platformAccountErrorMessage(err, isEn));
      }
    });
  };

  return (
    <div className="settings-pane-stack">
      <SettingsSection title={isEn ? 'Workstations & Binding' : '工作站绑定与设备'}>
        <div className="platform-list-row">
          <div className="platform-list-main">
            <IconMonitor size={16} />
            <span className="platform-list-title">{isEn ? 'Pair New Workstation' : '绑定新电脑工作站'}</span>
            <DetailHelpToggletip
              title={isEn ? 'Pair New Workstation' : '绑定新电脑工作站'}
              isEn={isEn}
              detail={isEn
                ? 'Generate a 10-minute one-time binding code here, or sign in directly inside Osmat Desktop to bind osmat-runner automatically.'
                : '可在此生成 10 分钟有效的一次性绑定码填入 Runner，或在电脑端 Osmat 直接登录账号自动完成绑定。'}
            />
          </div>
          <div className="platform-inline-actions">
            <button
              type="button"
              className="btn btn-compact btn-primary"
              disabled={isBusy('bind')}
              onClick={() => void handleGenerateBinding()}
            >
              {isBusy('bind') ? (isEn ? 'Generating…' : '生成中…') : (isEn ? 'Generate code' : '生成绑定码')}
            </button>
            <button
              type="button"
              className="btn btn-compact btn-subtle"
              aria-label={isEn ? 'Refresh devices' : '刷新设备列表'}
              onClick={handleRefreshDevices}
            >
              <IconRefresh size={14} />
            </button>
          </div>
        </div>

        {binding ? (
          <div className="platform-binding-box">
            <div className="platform-binding-row">
              <input
                type="text"
                readOnly
                className="platform-binding-input"
                aria-label={isEn ? 'One-time binding code' : '一次性绑定码'}
                value={binding.binding_code}
                onFocus={(e) => e.currentTarget.select()}
              />
              <button
                type="button"
                className="btn btn-compact btn-subtle"
                disabled={bindingExpired}
                onClick={() => void handleCopyCode()}
              >
                <IconCopy size={14} />
                <span>{copied ? (isEn ? 'Copied' : '已复制') : (isEn ? 'Copy' : '复制')}</span>
              </button>
              {bindingExpired ? (
                <button
                  type="button"
                  className="btn btn-compact btn-primary"
                  disabled={isBusy('bind')}
                  onClick={() => void handleGenerateBinding()}
                >
                  {isBusy('bind') ? (isEn ? 'Generating…' : '生成中…') : (isEn ? 'Regenerate' : '重新生成')}
                </button>
              ) : null}
            </div>
            {bindingExpired ? (
              <p className="osmat-auth-alert is-error" role="status">
                {isEn
                  ? 'Binding code expired. Generate a new code to pair a workstation.'
                  : '绑定码已过期，请重新生成后再绑定工作站。'}
              </p>
            ) : (
              <span className="platform-list-sub">
                {isEn
                  ? `Expires ${formatPlatformShortTime(binding.displayExpiresAt, true)}`
                  : `有效期至 ${formatPlatformShortTime(binding.displayExpiresAt, false)}，仅在当前窗口显示`}
              </span>
            )}
          </div>
        ) : null}

        {sampledAt !== null ? (
          <div className="platform-list-row" style={{ paddingTop: 0, paddingBottom: 6 }}>
            <span className="platform-list-sub tabular">
              {isEn
                ? `Last updated ${formatLocalClockTime(sampledAt)}`
                : `最近采样 ${formatLocalClockTime(sampledAt)}`}
            </span>
          </div>
        ) : null}

        {devicesError ? (
          <>
            <SettingsDivider />
            <PlatformInlineErrorBanner
              message={devicesError}
              isEn={isEn}
              retrying={devicesLoading}
              onRetry={() => void loadDevices()}
            />
          </>
        ) : null}

        {devices === null ? (
          devicesError ? null : (
            <div className="platform-list-row">
              <span className="platform-list-sub">{isEn ? 'Loading bound devices…' : '正在读取已绑定设备…'}</span>
            </div>
          )
        ) : devices.length === 0 ? (
          <>
            <SettingsDivider />
            <div className="platform-list-row">
              <span className="platform-list-sub">{isEn ? 'No bound devices yet.' : '暂无已绑定设备。'}</span>
            </div>
          </>
        ) : (
          devices.map((dev) => {
            const label = deviceLabelById.get(dev.device_id) ?? (dev.display_name?.trim() || dev.device_id);
            const statusText = dev.revoked
              ? (isEn ? 'Revoked' : '已撤销')
              : dev.online
                ? (isEn ? 'Online' : '在线')
                : (isEn ? 'Offline' : '离线');
            return (
              <div key={dev.device_id}>
                <SettingsDivider />
                <div className="platform-list-row">
                  <div className="platform-list-main">
                    <span className={`remote-status-dot ${dev.online && !dev.revoked ? 'online' : ''}`} />
                    <div className="platform-list-copy">
                      <span className="platform-list-title" title={dev.device_id}>{label}</span>
                      <span className="platform-list-sub">
                        {statusText}
                        {dev.os ? ` · ${dev.os}` : ''}
                        {dev.runner_version ? ` · v${dev.runner_version}` : ''}
                      </span>
                    </div>
                  </div>
                  <button
                    type="button"
                    className="btn btn-compact btn-subtle"
                    disabled={dev.revoked || isBusy(dev.device_id)}
                    onClick={() => setPendingRevoke(dev)}
                  >
                    {dev.revoked ? (isEn ? 'Revoked' : '已撤销') : isBusy(dev.device_id) ? (isEn ? 'Revoking…' : '撤销中…') : (isEn ? 'Revoke' : '撤销')}
                  </button>
                </div>
              </div>
            );
          })
        )}
      </SettingsSection>

      <ContextHostTelemetryCard store={store} agentHub={agentHub} remoteDesktop={remoteDesktop} variant="spacious" />

      <dialog
        ref={dialogRef}
        className="platform-confirm-dialog"
        aria-labelledby={revokeTitleId}
        {...({ closedby: 'any' } as Record<string, string>)}
      >
        <h3 id={revokeTitleId}>{isEn ? `Revoke "${pendingRevokeLabel}"?` : `撤销设备 "${pendingRevokeLabel}"？`}</h3>
        {pendingRevoke ? (
          <div className="platform-confirm-meta">
            <span className="platform-confirm-id mono">{pendingRevoke.device_id}</span>
            {pendingRevoke.os ? <span>{pendingRevoke.os}</span> : null}
            {pendingRevoke.runner_version ? <span className="tabular">v{pendingRevoke.runner_version}</span> : null}
          </div>
        ) : null}
        <p>{isEn ? 'Existing session history is preserved. You can pair the workstation again later with a new binding code.' : '历史对话记录将完整保留。撤销后可随时使用新的绑定码重新配对。'}</p>
        <div className="platform-confirm-actions">
          <button type="button" className="btn btn-compact btn-subtle" onClick={closeRevokeDialog}>
            {isEn ? 'Cancel' : '保留'}
          </button>
          <button type="button" className="btn btn-compact btn-primary" onClick={() => void handleConfirmRevoke()}>
            {isEn ? 'Revoke device' : '确认撤销'}
          </button>
        </div>
      </dialog>
    </div>
  );
}

export function formatPlatformWebPushLabel(
  pushStatus: PlatformWebPushStatus | 'loading',
  isEn: boolean,
): string {
  if (pushStatus === 'loading') return isEn ? 'Checking…' : '检测中…';
  if (pushStatus === 'subscribed') return isEn ? 'Active on this browser' : '已在当前浏览器开启';
  if (pushStatus === 'denied') return isEn ? 'Blocked by browser' : '浏览器已拦截权限';
  if (pushStatus === 'disabled') return isEn ? 'Not enabled on server' : '服务端未配置 VAPID';
  if (pushStatus === 'unsupported') return isEn ? 'Unsupported browser' : '当前浏览器不支持';
  if (pushStatus === 'error') return isEn ? 'Status check failed, toggle to retry' : '状态检查失败，点击开关重试';
  return isEn ? 'Receive approval & reply alerts in background' : '工作站待审批或回复完成时发送浏览器推送';
}

export function PlatformNotificationsPanel({
  store,
  prefs,
  updateUiPrefs,
}: {
  store: OsmatProductStore;
  prefs: OsmatUiPreferences;
  updateUiPrefs: (fn: (prev: OsmatUiPreferences) => OsmatUiPreferences) => void;
}) {
  const { locale } = useI18n();
  const isEn = locale === 'en';
  const { account } = usePlatformGateway();
  const currentUserId = account?.user.user_id;
  const [pushStatus, setPushStatus] = useState<PlatformWebPushStatus | 'loading'>('loading');
  const [pushBusy, setPushBusy] = useState(false);
  const pushBusyRef = useRef(false);
  const mountedRef = useRef(true);
  const userGenRef = useRef(0);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      userGenRef.current += 1;
    };
  }, []);

  useEffect(() => {
    let active = true;
    userGenRef.current += 1;
    pushBusyRef.current = false;
    setPushBusy(false);
    setPushStatus('loading');
    void inspectPlatformWebPush(currentUserId).then((st) => { if (active) setPushStatus(st); });
    return () => { active = false; };
  }, [currentUserId]);

  const togglePush = async (next: boolean) => {
    if (pushBusyRef.current) return;
    pushBusyRef.current = true;
    setPushBusy(true);
    const gen = userGenRef.current;
    try {
      const result = next ? await enablePlatformWebPush(currentUserId) : await disablePlatformWebPush();
      if (!mountedRef.current || userGenRef.current !== gen) return;
      setPushStatus(result);
      store.pushToast(formatPlatformWebPushToast(result, next, isEn));
    } catch {
      if (!mountedRef.current || userGenRef.current !== gen) return;
      store.pushToast(isEn ? 'Failed to update push subscription' : '更新浏览器推送订阅失败');
    } finally {
      if (mountedRef.current && userGenRef.current === gen) {
        pushBusyRef.current = false;
        setPushBusy(false);
      }
    }
  };

  const pushLabel = formatPlatformWebPushLabel(pushStatus, isEn);
  const pushDisabled = pushBusy || pushStatus === 'loading' || pushStatus === 'unsupported' || pushStatus === 'disabled';

  return (
    <div className="settings-pane-stack">
      <SettingsSection title={isEn ? 'Browser Push' : '浏览器推送通知'}>
        <SettingsSwitchRow
          icon={<IconBell size={15} />}
          title={isEn ? 'Web Push Notifications' : '开启 Web Push 推送'}
          detail={pushLabel}
          checked={pushStatus === 'subscribed'}
          disabled={pushDisabled}
          onChange={(next) => {
            if (pushDisabled) return;
            void togglePush(next);
          }}
        />
      </SettingsSection>

      <SettingsSection title={isEn ? 'In-App Alerts' : '页面提醒偏好'}>
        <SettingsSwitchRow
          icon={<IconShieldKey size={15} />}
          title={isEn ? 'Approval & Question Banners' : '审批与提问顶部提醒'}
          checked={prefs.notifications.inAppBanner}
          onChange={(next) => updateUiPrefs((p) => ({ ...p, notifications: { ...p.notifications, inAppBanner: next } }))}
        />
        <SettingsDivider />
        <SettingsSwitchRow
          icon={<IconBell size={15} />}
          title={isEn ? 'Notify on Pending Approvals' : '等待审批时提醒'}
          checked={prefs.notifications.notifyApprovals}
          onChange={(next) => updateUiPrefs((p) => ({ ...p, notifications: { ...p.notifications, notifyApprovals: next } }))}
        />
        <SettingsDivider />
        <SettingsSwitchRow
          icon={<IconBell size={15} />}
          title={isEn ? 'Notify on Task Completion' : '任务回复完成时提醒'}
          checked={prefs.notifications.notifyReplies}
          onChange={(next) => updateUiPrefs((p) => ({ ...p, notifications: { ...p.notifications, notifyReplies: next } }))}
        />
      </SettingsSection>
    </div>
  );
}

export function PlatformAuditEventRow({
  ev,
  activeScope,
  isEn,
  expanded,
  detailId,
  onToggle,
}: {
  ev: PlatformAuditEvent;
  activeScope: PlatformAuditScope;
  isEn: boolean;
  expanded: boolean;
  detailId: string;
  onToggle: () => void;
}) {
  const contextItems = buildPlatformAuditContextItems(ev, activeScope, isEn);
  const metadataEntries = formatPlatformAuditMetadata(ev.metadata);
  const hasDetails = metadataEntries.length > 0;
  const hasEventId = typeof ev.event_id === 'string' && ev.event_id.trim().length > 0;

  return (
    <div className="platform-audit-row">
      <div className="platform-audit-head">
        <span className="mono">{ev.action}</span>
        <span className="platform-audit-time">{formatPlatformShortTime(ev.created_at, isEn)}</span>
      </div>
      {contextItems.length > 0 || hasDetails ? (
        <div className="platform-audit-meta">
          {contextItems.length > 0 ? (
            <div className="platform-audit-context">
              {contextItems.map((item) => (
                <span key={item.kind} className="platform-audit-context-item">
                  <span className="platform-audit-context-label">{item.label}</span>
                  <span className="platform-audit-context-value mono">{item.value}</span>
                </span>
              ))}
            </div>
          ) : null}
          {hasDetails ? (
            <button
              type="button"
              className="platform-audit-toggle"
              aria-expanded={expanded}
              aria-controls={expanded ? detailId : undefined}
              onClick={onToggle}
            >
              {expanded ? <IconChevronDown size={13} /> : <IconChevronRight size={13} />}
              <span>
                {isEn
                  ? (expanded ? 'Hide details' : `Details (${metadataEntries.length})`)
                  : (expanded ? '收起详情' : `详情 (${metadataEntries.length})`)}
              </span>
            </button>
          ) : null}
        </div>
      ) : null}
      {hasDetails && expanded ? (
        <dl id={detailId} className="platform-audit-details">
          {hasEventId ? (
            <div className="platform-audit-detail-row">
              <dt className="platform-audit-detail-key mono">event_id</dt>
              <dd className="platform-audit-detail-val mono">{ev.event_id}</dd>
            </div>
          ) : null}
          {metadataEntries.map((entry) => (
            <div key={entry.key} className="platform-audit-detail-row">
              <dt className="platform-audit-detail-key mono">{entry.key}</dt>
              <dd className={`platform-audit-detail-val mono${entry.redacted ? ' is-redacted' : ''}`}>
                {entry.value}
              </dd>
            </div>
          ))}
        </dl>
      ) : null}
    </div>
  );
}

export function PlatformSystemAuditPanel({
  store,
  resetAppearance,
}: {
  store: OsmatProductStore;
  resetAppearance: () => Promise<void>;
}) {
  const { locale, t } = useI18n();
  const isEn = locale === 'en';
  const detailIdPrefix = useId().replace(/:/g, '');
  const [scope, setScope] = useState<PlatformAuditScope>('account');
  const [events, setEvents] = useState<PlatformAuditEvent[]>([]);
  const [nextBefore, setNextBefore] = useState<string | undefined>(undefined);
  const [loading, setLoading] = useState(true);
  const [auditError, setAuditError] = useState('');
  const [failedBefore, setFailedBefore] = useState<string | undefined>(undefined);
  const [expandedIds, setExpandedIds] = useState<Record<string, boolean>>({});
  const mountedRef = useRef(true);
  const reqIdRef = useRef(0);
  const abortRef = useRef<AbortController | null>(null);

  const loadAudit = useCallback(async (targetScope: PlatformAuditScope, before?: string) => {
    abortRef.current?.abort();
    const ctrl = new AbortController();
    abortRef.current = ctrl;
    const reqId = ++reqIdRef.current;
    setLoading(true);
    try {
      const page = await fetchPlatformAudit(targetScope, before, ctrl.signal);
      if (!mountedRef.current || ctrl.signal.aborted || reqId !== reqIdRef.current) return;
      setEvents((prev) => (before ? [...prev, ...page.events] : page.events));
      setNextBefore(page.next_before);
      setAuditError('');
      setFailedBefore(undefined);
    } catch (err) {
      if (!mountedRef.current || ctrl.signal.aborted || reqId !== reqIdRef.current) return;
      setAuditError(platformAccountErrorMessage(err, isEn));
      setFailedBefore(before);
    } finally {
      if (abortRef.current === ctrl) abortRef.current = null;
      if (mountedRef.current && reqId === reqIdRef.current) {
        setLoading(false);
      }
    }
  }, [isEn]);

  const handleScopeChange = (next: PlatformAuditScope) => {
    if (next === scope) return;
    abortRef.current?.abort();
    reqIdRef.current += 1;
    setScope(next);
    setEvents([]);
    setNextBefore(undefined);
    setAuditError('');
    setFailedBefore(undefined);
    setExpandedIds({});
  };

  const toggleExpanded = (eventId: string) => {
    setExpandedIds((prev) => ({ ...prev, [eventId]: !prev[eventId] }));
  };

  useEffect(() => {
    mountedRef.current = true;
    void loadAudit(scope);
    return () => {
      mountedRef.current = false;
      abortRef.current?.abort();
    };
  }, [loadAudit, scope]);

  return (
    <div className="settings-pane-stack">
      <SettingsSection title={isEn ? 'Audit Log' : '安全审计记录'}>
        <div className="platform-list-row">
          <div className="platform-list-main">
            <IconHistory size={15} />
            <SegmentedControl<PlatformAuditScope>
              ariaLabel={isEn ? 'Audit scope' : '审计范围'}
              compact
              value={scope}
              onChange={handleScopeChange}
              options={[
                { value: 'account', label: isEn ? 'Account' : '个人账号' },
                { value: 'workspace', label: isEn ? 'Workspace' : '工作区' },
              ]}
            />
          </div>
          <button type="button" className="btn btn-compact btn-subtle" aria-label={isEn ? 'Refresh audit log' : '刷新审计记录'} onClick={() => void loadAudit(scope)}>
            <IconRefresh size={14} />
          </button>
        </div>

        {auditError && !failedBefore ? (
          <>
            <SettingsDivider />
            <PlatformInlineErrorBanner
              message={auditError}
              isEn={isEn}
              retrying={loading}
              onRetry={() => void loadAudit(scope)}
            />
          </>
        ) : null}

        {loading && events.length === 0 ? (
          <div className="platform-list-row">
            <span className="platform-list-sub">{isEn ? 'Loading audit events…' : '正在加载审计记录…'}</span>
          </div>
        ) : events.length === 0 ? (
          auditError ? null : (
            <>
              <SettingsDivider />
              <div className="platform-list-row">
                <span className="platform-list-sub">{isEn ? 'No audit events recorded.' : '暂无审计记录。'}</span>
              </div>
            </>
          )
        ) : (
          events.map((ev, index) => (
            <div key={ev.event_id}>
              <SettingsDivider />
              <PlatformAuditEventRow
                ev={ev}
                activeScope={scope}
                isEn={isEn}
                expanded={Boolean(expandedIds[ev.event_id])}
                detailId={`${detailIdPrefix}-audit-${index}`}
                onToggle={() => toggleExpanded(ev.event_id)}
              />
            </div>
          ))
        )}

        {auditError && failedBefore ? (
          <>
            <SettingsDivider />
            <PlatformInlineErrorBanner
              message={auditError}
              isEn={isEn}
              retrying={loading}
              onRetry={() => void loadAudit(scope, failedBefore)}
            />
          </>
        ) : null}

        {nextBefore ? (
          <>
            <SettingsDivider />
            <div className="platform-list-row">
              <button
                type="button"
                className="btn btn-compact btn-subtle"
                disabled={loading}
                onClick={() => void loadAudit(scope, nextBefore)}
              >
                {loading ? (isEn ? 'Loading…' : '加载中…') : (isEn ? 'Load older events' : '加载更早记录')}
              </button>
            </div>
          </>
        ) : null}
      </SettingsSection>

      <SettingsSection title={isEn ? 'About Osmat' : '关于 Osmat'}>
        <SettingsInfoRow title={isEn ? 'Osmat Web Version' : 'Osmat Web 版本'} value={`v${clientVersion}`} />
        <SettingsDivider />
        <SettingsInfoRow title={isEn ? 'Remote Protocol' : '远控协议'} value="Remote v3 (MIT · xiaoran7/agenthub)" />
        <SettingsDivider />
        <SettingsNavRow
          icon={<IconExternalLink size={15} />}
          title={isEn ? 'Download Desktop & Android' : '下载桌面端与 Android 客户端'}
          detail="osmat.tannerlab.xyz"
          onClick={() => window.open('https://osmat.tannerlab.xyz', '_blank', 'noopener,noreferrer')}
        />
        <SettingsDivider />
        <SettingsNavRow
          icon={<IconSliders size={15} />}
          title={t.rowResetBg}
          detail={t.rowResetBgDetail}
          onClick={() => {
            void resetAppearance();
            store.pushToast(isEn ? 'Restored default appearance' : '已恢复默认外观与背景');
          }}
        />
      </SettingsSection>
    </div>
  );
}
