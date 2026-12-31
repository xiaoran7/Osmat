/**
 * Osmat v2.5.6 — Multi-Level Drill-Down Connection, Model API & AgentHub Settings (`SettingsConnectionPanel.tsx`).
 * - Root view shows clean connection status + 3 navigation rows (zero exposed raw credentials or floating popups).
 * - Model sub-page supports live model fetching (`拉取模型`) + real vendor SVG icons + free custom model input.
 * - AgentHub sub-page handles offline local-hub diagnostics cleanly (never surfaces raw `Failed to fetch`).
 * Author: Tanner
 */
import { useEffect, useId, useRef, useState, type FormEvent } from 'react';
import { useI18n } from '../i18n/messages';
import { fetchWithAndroidLoopbackAuth, resolveHubApiUrl } from '../state/productApiClient';
import {
  createDeduplicatedToastPusher,
  isMaskedApiKeyPlaceholder,
  signInAgentHubGateway,
} from '../state/productConfigActions';
import type { OsmatProductStore } from '../types/product';
import { formatLocalizedConnectionLabel } from '../utils/copyLabels';
import { ensureDesktopLocalHub, isTauriDesktopHost } from '../utils/tauriHostBridge';
import { useSettingsSubViewFocus } from '../utils/useSettingsSubViewFocus';
import { DetailTitle } from './DetailTitle';
import {
  IconAlertFence,
  IconMonitor,
  IconRefresh,
  IconShieldKey,
  IconSpark,
} from './Icons';
import { LocalIntegrationsSettingsCard } from './LocalIntegrationPromptDialog';
import { createBoundedAbort, raceWithAbortSignal } from './runnerSidecarHelpers';
import { SettingsModelConfigSubView } from './SettingsModelConfigSubView';
import {
  SettingsDivider,
  SettingsInfoRow,
  SettingsNavRow,
  SettingsSection,
  registerOverlayBackHandler,
} from './Primitives';

type ConnSubView = 'root' | 'model' | 'agenthub' | 'gateway';

export function formatHostSummary(rawUrl: string | undefined): string {
  const clean = (rawUrl ?? '').trim();
  if (!clean) return '';
  try {
    return new URL(clean).host;
  } catch {
    return clean.slice(0, 32);
  }
}

export function SettingsConnectionPanel({
  store,
  settingsOpen = true,
  initialSubView,
  initialSubViewSeq = 0,
  onRefreshMagpiePlugin,
}: {
  store: OsmatProductStore;
  settingsOpen?: boolean;
  initialSubView?: ConnSubView;
  initialSubViewSeq?: number;
  onRefreshMagpiePlugin?: () => Promise<void>;
}) {
  const baseId = useId().replace(/:/g, '');
  const { locale, t } = useI18n();
  const isEn = locale === 'en';

  const [subView, setSubView] = useState<ConnSubView>(initialSubView ?? 'root');
  const { containerRef, captureOpener } = useSettingsSubViewFocus({ subView, rootView: 'root', settingsOpen });
  const [gatewayDraft, setGatewayDraft] = useState<string>(store.gatewayBaseUrl);
  const [gatewayDirty, setGatewayDirty] = useState<boolean>(false);
  const [agentHubUrlDraft, setAgentHubUrlDraft] = useState<string>(store.settings.agentHubBaseUrl || '');
  const [agentHubUrlDirty, setAgentHubUrlDirty] = useState<boolean>(false);
  const [agentHubTokenDraft, setAgentHubTokenDraft] = useState<string>('');
  const [agentHubTokenDirty, setAgentHubTokenDirty] = useState<boolean>(false);
  const [clearAgentHubAuth, setClearAgentHubAuth] = useState<boolean>(false);
  const [agentHubEmailDraft, setAgentHubEmailDraft] = useState<string>('');
  const [agentHubPasswordDraft, setAgentHubPasswordDraft] = useState<string>('');
  const [busy, setBusy] = useState<boolean>(false);
  const [checkingConn, setCheckingConn] = useState<boolean>(false);
  const prevOpenRef = useRef<boolean>(settingsOpen);
  const busyRef = useRef<boolean>(false);
  const checkingConnRef = useRef<boolean>(false);
  const gatewayDraftRevRef = useRef<number>(0);
  const storeRef = useRef<OsmatProductStore>(store);
  storeRef.current = store;
  const pushUniqueToastRef = useRef<((msg: string) => boolean) | null>(null);
  if (!pushUniqueToastRef.current) {
    pushUniqueToastRef.current = createDeduplicatedToastPusher(
      () => storeRef.current.toasts ?? [],
      (id) => storeRef.current.dismissToast?.(id),
      (msg) => storeRef.current.pushToast(msg),
    );
  }

  useEffect(() => {
    const justOpened = settingsOpen && !prevOpenRef.current;
    const justClosed = !settingsOpen && prevOpenRef.current;
    prevOpenRef.current = settingsOpen;
    if (justClosed) {
      setAgentHubPasswordDraft('');
      setSubView('root');
      return;
    }
    if (!justOpened) return;
    setSubView('root');
    gatewayDraftRevRef.current += 1;
    setGatewayDraft(store.gatewayBaseUrl);
    setGatewayDirty(false);
    setAgentHubUrlDraft(store.settings.agentHubBaseUrl || '');
    setAgentHubUrlDirty(false);
    setAgentHubTokenDraft('');
    setAgentHubTokenDirty(false);
    setClearAgentHubAuth(false);
    setAgentHubEmailDraft('');
    setAgentHubPasswordDraft('');
  }, [
    settingsOpen,
    store.gatewayBaseUrl,
    store.settings.agentHubBaseUrl,
  ]);

  useEffect(() => {
    if (initialSubView && initialSubViewSeq > 0) {
      setSubView(initialSubView);
    }
  }, [initialSubView, initialSubViewSeq]);

  useEffect(() => {
    if (!settingsOpen || subView === 'root') return;
    return registerOverlayBackHandler(() => setSubView('root'));
  }, [settingsOpen, subView]);

  useEffect(() => {
    if (!gatewayDirty) setGatewayDraft(store.gatewayBaseUrl);
  }, [gatewayDirty, store.gatewayBaseUrl]);
  useEffect(() => {
    if (!agentHubUrlDirty) setAgentHubUrlDraft(store.settings.agentHubBaseUrl || '');
  }, [agentHubUrlDirty, store.settings.agentHubBaseUrl]);

  const pushUniqueToast = (rawMessage: string) => {
    pushUniqueToastRef.current?.(rawMessage);
  };

  const handleSaveAgentHub = async (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    if (busyRef.current) return;
    busyRef.current = true;
    setBusy(true);
    try {
      const trimmedToken = agentHubTokenDraft.trim();
      const shouldSaveToken =
        agentHubTokenDirty &&
        trimmedToken.length > 0 &&
        !isMaskedApiKeyPlaceholder(trimmedToken, store.settings.agentHubTokenMasked);
      const saved = await store.updateSettings({
        agentHubBaseUrl: agentHubUrlDraft.trim(),
        ...(clearAgentHubAuth
          ? { clearAgentHubToken: true, clearAgentHubCookie: true }
          : shouldSaveToken
            ? { agentHubToken: trimmedToken }
            : {}),
      });
      if (!saved) return;
      setAgentHubUrlDirty(false);
      setAgentHubTokenDraft('');
      setAgentHubTokenDirty(false);
      setClearAgentHubAuth(false);
      await store.refreshBootstrap();
    } finally {
      busyRef.current = false;
      setBusy(false);
    }
  };

  const handleAgentHubLogin = async () => {
    if (busyRef.current) return;
    busyRef.current = true;
    setBusy(true);
    try {
      const outcome = await signInAgentHubGateway({
        baseUrl: agentHubUrlDraft,
        email: agentHubEmailDraft,
        password: agentHubPasswordDraft,
        isEn,
        onRefreshConnection: store.refreshBootstrap,
      });
      pushUniqueToast(outcome.message);
      if (outcome.ok) {
        setAgentHubPasswordDraft('');
        await store.refreshBootstrap();
      }
    } finally {
      busyRef.current = false;
      setBusy(false);
    }
  };

  const handleAgentHubLogout = async () => {
    if (busyRef.current) return;
    busyRef.current = true;
    setBusy(true);
    const bound = createBoundedAbort(10_000);
    try {
      const logoutUrl = resolveHubApiUrl('/v1/agenthub/logout');
      const res = await fetchWithAndroidLoopbackAuth(logoutUrl, {
        method: 'POST',
        signal: bound.ctrl.signal,
      });
      const data = (await raceWithAbortSignal(res.json(), bound.ctrl.signal).catch((jsonErr) => {
        if (bound.ctrl.signal.aborted || bound.isTimedOut()) throw jsonErr;
        return null;
      })) as { message?: string; error?: string } | null;
      if (!res.ok) {
        const detail =
          (typeof data?.message === 'string' && data.message.trim()) ||
          (typeof data?.error === 'string' && data.error.trim()) ||
          `HTTP ${res.status}`;
        pushUniqueToast(isEn ? `Sign out failed: ${detail}` : `退出登录失败：${detail}`);
        return;
      }
      pushUniqueToast(isEn ? 'Signed out from AgentHub' : '已退出 AgentHub 登录');
      await store.refreshBootstrap();
    } catch {
      const detail = bound.isTimedOut()
        ? (isEn ? 'request timed out' : '请求超时')
        : (isEn ? 'network error' : '网络异常');
      pushUniqueToast(isEn ? `Sign out failed: ${detail}` : `退出登录失败：${detail}`);
    } finally {
      bound.cleanup();
      busyRef.current = false;
      setBusy(false);
    }
  };

  const handleSaveGateway = async (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    if (busyRef.current) return;
    busyRef.current = true;
    setBusy(true);
    const startRev = gatewayDraftRevRef.current;
    try {
      await store.saveGatewayBaseUrl(gatewayDraft);
      if (gatewayDraftRevRef.current === startRev) {
        setGatewayDirty(false);
      }
    } finally {
      busyRef.current = false;
      setBusy(false);
    }
  };

  const handleResetGateway = async () => {
    if (busyRef.current) return;
    busyRef.current = true;
    setBusy(true);
    const startRev = gatewayDraftRevRef.current;
    try {
      await store.saveGatewayBaseUrl('');
      if (gatewayDraftRevRef.current === startRev) {
        setGatewayDraft('');
        setGatewayDirty(false);
      }
    } catch {
      pushUniqueToast(
        isEn
          ? 'Failed to reset local hub URL. Please try again.'
          : '恢复自动连接失败，请重试',
      );
    } finally {
      busyRef.current = false;
      setBusy(false);
    }
  };

  const runLiveCheck = async () => {
    if (checkingConnRef.current) return;
    checkingConnRef.current = true;
    setCheckingConn(true);
    try {
      let hubErr = '';
      if (isTauriDesktopHost() && store.connectionMode === 'browser-local') {
        const res = await ensureDesktopLocalHub();
        if (res && (!res.ok || !res.healthy) && res.error) hubErr = res.error;
      }
      await store.refreshBootstrap();
      pushUniqueToast(
        hubErr
          ? (isEn ? `Local hub not ready: ${hubErr}` : `本机服务启动受阻：${hubErr}`)
          : (isEn ? 'Connection status refreshed' : '已完成连接健康检测'),
      );
    } finally {
      checkingConnRef.current = false;
      setCheckingConn(false);
    }
  };

  const isOnline = store.connectionMode !== 'browser-local' || store.magpieConnected;

  if (subView === 'model') {
    return (
      <div ref={containerRef} tabIndex={-1}>
        <SettingsModelConfigSubView
          store={store}
          settingsOpen={settingsOpen}
          isEn={isEn}
          baseId={baseId}
          busy={busy}
          busyRef={busyRef}
          setBusy={setBusy}
          pushUniqueToast={pushUniqueToast}
          onBack={() => setSubView('root')}
        />
      </div>
    );
  }

  if (subView === 'agenthub') {
    return (
      <div ref={containerRef} tabIndex={-1} className="settings-pane-stack">
        <DetailTitle title={isEn ? 'AgentHub account' : '平台账号与工作站网关'} onBack={() => setSubView('root')} />

        <SettingsSection title={isEn ? 'Platform Account & osmat-runner Single Sign-In' : 'AgentHub 统一登录'}>
          <form onSubmit={(e) => void handleSaveAgentHub(e)} className="settings-inline-pad settings-inline-form">
            <p className="muted-text" style={{ margin: 0, fontSize: '0.8125rem', lineHeight: 1.55 }}>
              {isEn
                ? 'Osmat reuses your AgentHub account directly across AgentHub sessions, local osmat-runner, remote control, and cross-device tools.'
                : '直接复用 AgentHub 账号密码：登录一次即打通 AgentHub 会话、本机 osmat-runner、远程操控与手机/电脑跨端互控。'}
            </p>
            {store.connectionMode === 'browser-local' ? (
              <div className="mp-held-banner" style={{ alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: 10 }}>
                <span style={{ display: 'inline-flex', alignItems: 'center', gap: 8, flex: '1 1 240px', minWidth: 0 }}>
                  <IconAlertFence size={15} style={{ flexShrink: 0 }} />
                  <span>
                    {isEn
                      ? 'Local Osmat control plane is not connected yet. Start it to proxy AgentHub login without CORS limits, or use a Bearer Token.'
                      : '本机 Osmat 控制面尚未就绪，启动后可自动代理 AgentHub 会话（无跨域限制），或先使用访问令牌连接。'}
                  </span>
                </span>
                <button
                  type="button"
                  className="btn btn-compact btn-subtle"
                  disabled={checkingConn}
                  onClick={() => void runLiveCheck()}
                >
                  <IconRefresh size={13} className={checkingConn ? 'is-spinning' : undefined} />
                  <span>{checkingConn ? (isEn ? 'Connecting…' : '正在连接…') : (isEn ? 'Start Local Hub' : '启动本机服务')}</span>
                </button>
              </div>
            ) : null}

            <div className="settings-form-field">
              <label htmlFor={`${baseId}-ah-url`}>{isEn ? 'Platform / AgentHub URL' : '平台网关地址'}</label>
              <div className="field-shell">
                <input
                  id={`${baseId}-ah-url`}
                  type="url"
                  className="field-input mono"
                  placeholder="https://platform.example.com"
                  autoComplete="off"
                  spellCheck={false}
                  value={agentHubUrlDraft}
                  onChange={(e) => {
                    setAgentHubUrlDraft(e.target.value);
                    setAgentHubUrlDirty(true);
                  }}
                />
              </div>
            </div>

            <div className="settings-form-field">
              <div className="settings-field-row-head">
                <label htmlFor={`${baseId}-ah-tok`}>{isEn ? 'Bearer Token' : '访问令牌 (Token)'}</label>
                {store.settings.hasAgentHubAuth && !clearAgentHubAuth ? (
                  <button
                    type="button"
                    className="remote-card-mini-copy"
                    onClick={() => {
                      setClearAgentHubAuth(true);
                      setAgentHubTokenDraft('');
                      setAgentHubTokenDirty(false);
                    }}
                  >
                    <span>{isEn ? 'Clear Auth' : '清除已存凭据'}</span>
                  </button>
                ) : null}
              </div>
              <div className="field-shell">
                <input
                  id={`${baseId}-ah-tok`}
                  type="password"
                  className="field-input mono"
                  placeholder={
                    clearAgentHubAuth
                      ? (isEn ? 'Will clear stored credentials on save' : '保存后将清除已存凭据')
                      : store.settings.hasAgentHubAuth
                        ? (isEn ? `Saved (${store.settings.agentHubTokenMasked || '••••'}); leave blank to keep` : `已加密保存（${store.settings.agentHubTokenMasked || '••••'}），留空保持不变`)
                        : (isEn ? 'Paste AgentHub API token or sign in below' : '粘贴 AgentHub Token 或在下方使用账号登录')
                  }
                  autoComplete="off"
                  value={agentHubTokenDraft}
                  onChange={(e) => {
                    setAgentHubTokenDraft(e.target.value);
                    setAgentHubTokenDirty(true);
                    if (e.target.value.trim()) setClearAgentHubAuth(false);
                  }}
                />
              </div>
            </div>

            <div className="settings-sub-divider" />

            <div className="settings-form-field" role="group" aria-labelledby={`${baseId}-ah-account`}>
              <span id={`${baseId}-ah-account`}>{isEn ? 'Or Sign In with AgentHub Account' : '或使用 AgentHub 账号密码登录'}</span>
              <div className="settings-two-col">
                <div className="field-shell">
                  <input
                    type="email"
                    className="field-input"
                    aria-label={isEn ? 'Account email' : '登录邮箱'}
                    placeholder={isEn ? 'Account email' : '登录邮箱'}
                    autoComplete="username"
                    value={agentHubEmailDraft}
                    onChange={(e) => setAgentHubEmailDraft(e.target.value)}
                  />
                </div>
                <div className="field-shell">
                  <input
                    type="password"
                    className="field-input"
                    aria-label={isEn ? 'Account password' : '登录密码'}
                    placeholder={isEn ? 'Account password' : '登录密码'}
                    autoComplete="current-password"
                    value={agentHubPasswordDraft}
                    onChange={(e) => setAgentHubPasswordDraft(e.target.value)}
                  />
                </div>
              </div>
            </div>

            <div className="settings-inline-actions">
              <button type="button" className="btn btn-subtle" disabled={busy} onClick={() => void handleAgentHubLogin()}>
                {isEn ? 'Sign In' : '账号登录'}
              </button>
              {store.settings.hasAgentHubAuth ? (
                <button type="button" className="btn btn-subtle" disabled={busy} onClick={handleAgentHubLogout}>
                  {isEn ? 'Sign Out' : '退出登录'}
                </button>
              ) : null}
              <button type="submit" className="btn btn-primary" disabled={busy}>
                {busy ? (isEn ? 'Saving…' : '保存中…') : (isEn ? 'Save Connection' : '保存网关配置')}
              </button>
            </div>
          </form>
        </SettingsSection>
      </div>
    );
  }

  if (subView === 'gateway') {
    return (
      <div ref={containerRef} tabIndex={-1} className="settings-pane-stack">
        <DetailTitle title={isEn ? 'Local Hub' : '本机控制面地址'} onBack={() => setSubView('root')} />

        <SettingsSection title={isEn ? 'Workspace Hub URL' : '工作台控制面'}>
          <form onSubmit={(e) => void handleSaveGateway(e)} className="settings-inline-pad settings-inline-form">
            <div className="settings-form-field">
              <label htmlFor={`${baseId}-gw-url`}>{isEn ? 'Workspace Hub URL' : '工作台控制面地址'}</label>
              <div className="field-shell">
                <input
                  id={`${baseId}-gw-url`}
                  type="url"
                  className="field-input mono"
                  placeholder={isEn ? 'Leave blank for automatic local discovery' : '留空自动发现本机或手机服务'}
                  autoComplete="off"
                  spellCheck={false}
                  value={gatewayDraft}
                  onChange={(e) => {
                    gatewayDraftRevRef.current += 1;
                    setGatewayDraft(e.target.value);
                    setGatewayDirty(true);
                  }}
                />
              </div>
              <span className="muted-text" style={{ fontSize: '0.78125rem' }}>
                {isEn
                  ? 'Leave blank to connect automatically to the local desktop hub or Android loopback service.'
                  : '留空将自动发现本机控制面，仅跨机访问自建服务时手动填写。'}
              </span>
            </div>

            <div className="settings-inline-actions">
              {gatewayDraft.trim() ? (
                <button
                  type="button"
                  className="btn btn-subtle"
                  disabled={busy}
                  onClick={() => void handleResetGateway()}
                >
                  {isEn ? 'Auto Discover' : '恢复自动连接'}
                </button>
              ) : null}
              <button type="submit" className="btn btn-primary" disabled={busy}>
                {busy ? (isEn ? 'Connecting…' : '正在连接…') : (isEn ? 'Save & Connect' : '保存并连接')}
              </button>
            </div>
          </form>
        </SettingsSection>
      </div>
    );
  }

  const upstreamHost = formatHostSummary(store.settings.upstreamBaseUrl);
  const agentHubHost = formatHostSummary(store.settings.agentHubBaseUrl);
  const gatewayHost = formatHostSummary(store.gatewayBaseUrl);

  return (
    <div ref={containerRef} tabIndex={-1} className="settings-pane-stack">
      <SettingsSection title={isEn ? 'Connection Health' : '服务连接状态'}>
        <div className="settings-inline-pad">
          <div className="settings-status-banner">
            <span className="settings-status-lead">
              <span className={`remote-status-dot ${isOnline ? 'online' : ''}`} />
              <strong>{formatLocalizedConnectionLabel(store, locale, t)}</strong>
            </span>
            <button
              type="button"
              className="btn btn-compact btn-subtle"
              disabled={checkingConn}
              onClick={() => void runLiveCheck()}
            >
              <IconRefresh size={13} className={checkingConn ? 'is-spinning' : undefined} />
              <span>{checkingConn ? (isEn ? 'Checking…' : '检测中…') : (isEn ? 'Check Now' : '重新检测')}</span>
            </button>
          </div>
        </div>
        <SettingsDivider />
        <SettingsInfoRow title={isEn ? 'Host Platform' : '宿主平台'} value={store.hostCapabilities.platform} />
      </SettingsSection>

      <LocalIntegrationsSettingsCard
        store={store}
        onRefreshMagpiePlugin={onRefreshMagpiePlugin}
      />

      <SettingsSection title={isEn ? 'Endpoints & Credentials' : '接口与服务配置'}>
        <SettingsNavRow
          icon={<IconSpark size={15} />}
          title={isEn ? 'Model API & Default Model' : '模型接口与默认模型'}
          detail={upstreamHost || (isEn ? 'Configure API URL, key, and fetch live models' : '配置模型接口地址、密钥并拉取可用模型')}
          value={
            store.models.length > 0
              ? `${store.models.length} ${isEn ? 'models' : '个可用'}`
              : upstreamHost
                ? (isEn ? 'Pending' : '待检测')
                : (isEn ? 'Not Set' : '未配置')
          }
          badgeTone={store.models.length > 0 ? 'ok' : 'muted'}
          onClick={() => { captureOpener(); setSubView('model'); }}
        />
        <SettingsDivider />
        <SettingsNavRow
          icon={<IconShieldKey size={15} />}
          title={isEn ? 'Unified Platform Account (AgentHub)' : '统一平台账号（AgentHub / Runner）'}
          detail={agentHubHost || (isEn ? 'AgentHub · single sign-in for workstations & remote control' : 'AgentHub · 一次登录复用工作站与远程操控')}
          value={
            store.settings.agentHubBaseUrl
              ? store.settings.hasAgentHubAuth
                ? (isEn ? 'Connected' : '已连接')
                : (isEn ? 'Sign-In Needed' : '待登录')
              : (isEn ? 'Not Set' : '未配置')
          }
          badgeTone={store.settings.hasAgentHubAuth ? 'ok' : 'muted'}
          onClick={() => { captureOpener(); setSubView('agenthub'); }}
        />
        <SettingsDivider />
        <SettingsNavRow
          icon={<IconMonitor size={15} />}
          title={isEn ? 'Local Hub Control Plane' : '本机控制面地址'}
          detail={gatewayHost || (isEn ? 'Automatic local discovery' : '自动发现本机或移动端服务')}
          value={gatewayHost ? (isEn ? 'Custom' : '已自定义') : (isEn ? 'Auto' : '自动发现')}
          onClick={() => { captureOpener(); setSubView('gateway'); }}
        />
      </SettingsSection>
    </div>
  );
}
