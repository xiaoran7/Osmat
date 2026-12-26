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
import type { OsmatProductStore } from '../types/product';
import { intentPreloadHandlers, preloadSettingsPage } from '../utils/viewPreloader';
import { BrandLogo } from './BrandLogo';
import { IconChevronRight, IconShieldKey } from './Icons';

export interface OsmatWelcomeProps {
  store: OsmatProductStore;
  agentHub?: AgentHubGlobalStore;
  isMobile: boolean;
  onOpenRemoteSession?: (runnerId: string, hubSessionId: string) => void;
  onOpenWorkstationSettings?: () => void;
  onOpenModelSettings?: () => void;
  composerSlot?: ReactNode;
}

export const OsmatWelcome = memo(function OsmatWelcome({
  store,
  agentHub,
  isMobile,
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
  const needsWorkstationSetup =
    isPlatformGateway &&
    Boolean(agentHub) &&
    !agentHub!.loading &&
    agentHub!.onlineRunners.length === 0;

  const urgentSummary = selectUrgentRemoteIntervention(
    agentHub?.allPendingApprovals,
    agentHub?.allPendingQuestions,
  );
  const topUrgent = urgentSummary.top;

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

      {needsConnectionSetup || needsWorkstationSetup ? (
        <button
          type="button"
          className="welcome-gateway-banner"
          {...intentPreloadHandlers(preloadSettingsPage)}
          onClick={() =>
            needsWorkstationSetup && onOpenWorkstationSettings
              ? onOpenWorkstationSettings()
              : onOpenModelSettings
                ? onOpenModelSettings()
                : store.setSettingsOpen(true)
          }
        >
          <span style={{ display: 'inline-flex', alignItems: 'center', gap: 10, minWidth: 0 }}>
            <IconShieldKey size={16} />
            <span>
              {needsWorkstationSetup
                ? (isEn ? 'No online workstation yet · Open Settings to pair a computer' : '暂无在线工作站 · 前往设置绑定电脑设备')
                : t.setupGatewayBanner}
            </span>
          </span>
          <IconChevronRight size={16} />
        </button>
      ) : null}

      {topUrgent ? (
        <div className="welcome-urgent-inline">
          <span className="welcome-urgent-inline-copy">
            <IconShieldKey size={14} />
            {topUrgent.kind === 'approval' ? (
              <span>
                <strong>{topUrgent.item.toolName || (isEn ? 'Pending approval' : '远端待审批')}</strong>
                {' · '}
                {topUrgent.item.commandPreview ||
                  topUrgent.item.sessionTitle ||
                  agentHub?.runners.find((r) => r.id === topUrgent.item.runnerId)?.deviceName ||
                  topUrgent.item.runnerId}
              </span>
            ) : (
              <span>
                <strong>{topUrgent.item.header || (isEn ? 'Pending question' : '远端待回复')}</strong>
                {' · '}
                {(topUrgent.item.prompt && topUrgent.item.prompt !== topUrgent.item.header
                  ? topUrgent.item.prompt
                  : null) ||
                  topUrgent.item.sessionTitle ||
                  agentHub?.runners.find((r) => r.id === topUrgent.item.runnerId)?.deviceName ||
                  topUrgent.item.runnerId}
              </span>
            )}
          </span>
          <button
            type="button"
            className="btn btn-compact btn-primary"
            onClick={() => onOpenRemoteSession?.(topUrgent.item.runnerId, topUrgent.item.hubSessionId)}
          >
            <span>
              {topUrgent.kind === 'approval'
                ? (isEn ? 'Review' : '立即审批')
                : (isEn ? 'Answer' : '立即回复')}
            </span>
          </button>
        </div>
      ) : null}

      {composerSlot ? <div className="welcome-composer-wrap">{composerSlot}</div> : null}
    </div>
  );
});
