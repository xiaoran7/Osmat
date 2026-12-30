/**
 * Osmat v2.5.4 — Focused Minimal Welcome Stage (`OsmatWelcome.tsx`).
 * Clean, distraction-free home screen: Osma emblem + greeting + focused composer,
 * with at most a compact setup banner or urgent approval notice when needed.
 * Author: Tanner
 */
import { memo, type ReactNode } from 'react';
import { useI18n } from '../i18n/messages';
import type { AgentHubGlobalStore } from '../state/useAgentHubStore';
import { selectUrgentRemoteIntervention } from '../state/agentHubInterventionOrder';
import { getNativeApprovalsList, selectPrimaryNativeApproval } from '../state/nativeApprovalStore';
import type { OsmatProductStore } from '../types/product';
import { jumpToUrgentIntervention, shouldSuppressWelcomeUrgentBanner } from '../utils/interventionFocus';
import { intentPreloadHandlers, preloadSettingsPage } from '../utils/viewPreloader';
import { BrandLogo } from './BrandLogo';
import { WelcomePersonaSelector } from './ComposerPersonaPicker';
import { IconChevronRight, IconShieldKey } from './Icons';
import { QuickProviderSetupCard } from './QuickProviderSetupCard';

export type WelcomeGatewayBannerState =
  | { kind: 'none' }
  | { kind: 'gateway-retrying'; error: string }
  | { kind: 'gateway-error'; error: string }
  | { kind: 'workstations-offline'; pairedCount: number }
  | { kind: 'no-workstation' };

export function deriveWelcomeGatewayBannerState(
  isPlatformGateway: boolean,
  agentHub?: Pick<AgentHubGlobalStore, 'loading' | 'error' | 'runners' | 'onlineRunners' | 'lastSyncedAt' | 'fromCache' | 'snapshotPartial'>,
): WelcomeGatewayBannerState {
  if (!isPlatformGateway || !agentHub) {
    return { kind: 'none' };
  }
  const error = agentHub.error?.trim() ?? '';
  if (agentHub.loading) {
    return error ? { kind: 'gateway-retrying', error } : { kind: 'none' };
  }
  if (error) {
    return { kind: 'gateway-error', error };
  }
  if (agentHub.lastSyncedAt == null || agentHub.fromCache || agentHub.snapshotPartial || agentHub.onlineRunners.length > 0) {
    return { kind: 'none' };
  }
  if (agentHub.runners.length > 0) {
    return { kind: 'workstations-offline', pairedCount: agentHub.runners.length };
  }
  return { kind: 'no-workstation' };
}

export function runWelcomeGatewayBannerAction(
  gatewayBanner: WelcomeGatewayBannerState,
  opts: {
    refreshSnapshot?: AgentHubGlobalStore['refreshSnapshot'];
    onOpenWorkstationSettings?: () => void;
    onOpenModelSettings?: () => void;
    openFallbackSettings: () => void;
  },
): void {
  if (gatewayBanner.kind === 'gateway-retrying') {
    return;
  }
  const openWorkstationSettings = () => {
    if (opts.onOpenWorkstationSettings) opts.onOpenWorkstationSettings();
    else opts.openFallbackSettings();
  };
  if (gatewayBanner.kind === 'gateway-error') {
    if (opts.refreshSnapshot) void opts.refreshSnapshot();
    else openWorkstationSettings();
    return;
  }
  if (gatewayBanner.kind !== 'none') {
    openWorkstationSettings();
    return;
  }
  if (opts.onOpenModelSettings) opts.onOpenModelSettings();
  else opts.openFallbackSettings();
}

export interface OsmatWelcomeProps {
  store: OsmatProductStore;
  agentHub?: AgentHubGlobalStore;
  isMobile: boolean;
  showInAppBanner?: boolean;
  onOpenRemoteSession?: (runnerId: string, hubSessionId: string) => void;
  onOpenWorkstationSettings?: () => void;
  onOpenModelSettings?: () => void;
  composerSlot?: ReactNode;
}

export const OsmatWelcome = memo(function OsmatWelcome({
  store,
  agentHub,
  isMobile,
  showInAppBanner = false,
  onOpenRemoteSession,
  onOpenWorkstationSettings,
  onOpenModelSettings,
  composerSlot,
}: OsmatWelcomeProps) {
  const { locale, t } = useI18n();
  const isEn = locale === 'en';

  const hour = new Date().getHours();
  const greetingTitle =
    hour < 6 ? t.greetNight : hour < 12 ? t.greetMorning : hour < 18 ? t.greetAfternoon : t.greetEvening;

  const isPlatformGateway = store.connectionMode === 'platform-gateway';
  const hasConfiguredUpstream =
    Boolean(store.settings.upstreamBaseUrl.trim()) ||
    Boolean(store.settings.upstreamApiKey.trim()) ||
    Boolean(store.settings.hasUpstreamApiKey);
  const needsConnectionSetup =
    !isPlatformGateway &&
    Boolean(store.bootstrapped) &&
    ((store.connectionMode === 'browser-local' && !store.magpieConnected) ||
      (store.connectionMode === 'android-standalone' && !hasConfiguredUpstream) ||
      (store.connectionMode === 'server-hub' &&
        store.models.length === 0 &&
        !hasConfiguredUpstream));
  const gatewayBanner = deriveWelcomeGatewayBannerState(isPlatformGateway, agentHub);
  const isRetrying = gatewayBanner.kind === 'gateway-retrying';

  const bannerText =
    gatewayBanner.kind === 'gateway-retrying'
      ? (isEn ? 'Gateway connection failed · Retrying…' : '网关连接异常 · 正在重试同步…')
      : gatewayBanner.kind === 'gateway-error'
        ? (isEn ? 'Gateway connection failed · Click to retry' : '网关连接异常 · 点击重试同步')
        : gatewayBanner.kind === 'workstations-offline'
          ? (isEn
            ? `${gatewayBanner.pairedCount} paired ${gatewayBanner.pairedCount === 1 ? 'workstation' : 'workstations'} offline · Open Settings to check`
            : `已绑定 ${gatewayBanner.pairedCount} 台工作站均离线 · 前往设置查看`)
          : gatewayBanner.kind === 'no-workstation'
            ? (isEn ? 'No paired workstation yet · Open Settings to pair a computer' : '尚未绑定工作站 · 前往设置绑定电脑设备')
            : t.setupGatewayBanner;

  const handleBannerClick = () =>
    runWelcomeGatewayBannerAction(gatewayBanner, {
      refreshSnapshot: agentHub?.refreshSnapshot,
      onOpenWorkstationSettings,
      onOpenModelSettings,
      openFallbackSettings: () => store.setSettingsOpen(true),
    });

  const urgentSummary = selectUrgentRemoteIntervention(
    agentHub?.allPendingApprovals,
    agentHub?.allPendingQuestions,
  );
  const topUrgent = urgentSummary.top;
  const primaryNativeApproval = selectPrimaryNativeApproval(
    getNativeApprovalsList(store),
    store.activeSession?.sessionId,
  );
  const suppressUrgentInline = shouldSuppressWelcomeUrgentBanner({
    showInAppBanner,
    hasRemoteUrgent: Boolean(topUrgent),
    hasPrimaryNativeApproval: Boolean(primaryNativeApproval),
    isMobile,
    drawerOpen: Boolean(store.drawerOpen),
  });
  const urgentLabel = !topUrgent
    ? ''
    : topUrgent.kind === 'approval'
      ? topUrgent.item.toolName || (isEn ? 'Pending approval' : '远端待审批')
      : topUrgent.item.header || (isEn ? 'Pending question' : '远端待回复');
  const urgentDetail = !topUrgent
    ? ''
    : topUrgent.kind === 'approval'
      ? topUrgent.item.commandPreview ||
        topUrgent.item.sessionTitle ||
        agentHub?.runners.find((r) => r.id === topUrgent.item.runnerId)?.deviceName ||
        topUrgent.item.runnerId
      : (topUrgent.item.prompt && topUrgent.item.prompt !== topUrgent.item.header
          ? topUrgent.item.prompt
          : null) ||
        topUrgent.item.sessionTitle ||
        agentHub?.runners.find((r) => r.id === topUrgent.item.runnerId)?.deviceName ||
        topUrgent.item.runnerId;
  const urgentPreviewTitle = topUrgent ? `${urgentLabel} · ${urgentDetail}` : '';

  return (
    <div className="remote-welcome is-minimal-home">
      <div className="welcome-minimal-hero">
        <div className="welcome-brand-row">
          <BrandLogo size={50} variant="badge" />
        </div>
        {isMobile ? (
          <h1 className="welcome-minimal-title">{greetingTitle}</h1>
        ) : (
          <h2 className="welcome-minimal-title">{greetingTitle}</h2>
        )}
      </div>

      {gatewayBanner.kind !== 'none' ? (
        <button
          type="button"
          className="welcome-gateway-banner"
          aria-busy={isRetrying || undefined}
          aria-disabled={isRetrying || undefined}
          {...intentPreloadHandlers(preloadSettingsPage)}
          onClick={handleBannerClick}
        >
          <span style={{ display: 'inline-flex', alignItems: 'center', gap: 10, minWidth: 0 }}>
            <IconShieldKey size={16} />
            <span aria-live="polite">{bannerText}</span>
          </span>
          <IconChevronRight size={16} />
        </button>
      ) : needsConnectionSetup ? (
        <QuickProviderSetupCard store={store} onOpenModelSettings={onOpenModelSettings} />
      ) : null}

      {topUrgent && !suppressUrgentInline ? (
        <div className="welcome-urgent-inline">
          <span className="welcome-urgent-inline-copy">
            <IconShieldKey size={14} />
            <span title={urgentPreviewTitle}>
              <strong>{urgentLabel}</strong>
              {' · '}
              {urgentDetail}
            </span>
          </span>
          <button
            type="button"
            className="btn btn-compact btn-primary"
            onClick={() => jumpToUrgentIntervention(topUrgent, { openRemoteSession: onOpenRemoteSession })}
          >
            <span>
              {topUrgent.kind === 'approval'
                ? (isEn ? 'Review' : '立即审批')
                : (isEn ? 'Answer' : '立即回复')}
            </span>
          </button>
        </div>
      ) : null}

      <WelcomePersonaSelector store={store} isEn={isEn} />

      {composerSlot ? <div className="welcome-composer-wrap">{composerSlot}</div> : null}
    </div>
  );
});
