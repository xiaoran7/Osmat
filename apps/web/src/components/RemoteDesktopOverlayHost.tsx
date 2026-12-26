/**
 * Global Device Detail Sheet & Lazy Runner-Tunneled Remote Control Overlay Host (`RemoteDesktopOverlayHost.tsx`).
 * Mounted once at app root so Remote Desktop and workstation telemetry details can be launched
 * seamlessly from the Right Context Sidebar, AgentHub stage, or Chat stage without duplicate dialogs.
 * Author: Tanner
 */
import { Suspense, lazy, useMemo } from 'react';
import { useI18n } from '../i18n/messages';
import { buildDeviceDisambiguatorMap } from '../lib/agenthubRunnerLabels';
import { isRemoteSessionRunning } from '../lib/agenthubSessionTree';
import type { AgentHubGlobalStore } from '../state/useAgentHubStore';
import type { ActiveDeviceDetailTarget, RemoteDesktopStore } from '../state/useRemoteDesktopStore';
const DeviceDetailSheet = lazy(() =>
  import('./DeviceDetailSheet').then((m) => ({ default: m.DeviceDetailSheet })),
);
const RemoteDesktopStage = lazy(() =>
  import('./RemoteDesktopStage').then((m) => ({ default: m.RemoteDesktopStage })),
);

export type LiveTelemetryAgentHubSource = Pick<AgentHubGlobalStore, 'runners' | 'sessions'> &
  Partial<Pick<AgentHubGlobalStore, 'lastSyncedAt' | 'loading'>>;

export function resolveLiveDeviceDetailTarget(
  detailTarget: ActiveDeviceDetailTarget | null,
  agentHub?: LiveTelemetryAgentHubSource,
  isEn?: boolean,
): ActiveDeviceDetailTarget | null {
  if (!detailTarget || !agentHub) return detailTarget;
  const runners = agentHub.runners ?? [];
  const sessions = agentHub.sessions ?? [];
  const localEn = isEn ?? detailTarget.disambiguator === 'Local';
  const matchedRunner = runners.find(
    (r) =>
      (detailTarget.runnerId && r.id === detailTarget.runnerId) ||
      r.id === detailTarget.deviceKey,
  );
  if (!matchedRunner) {
    if (detailTarget.isLocalHost) {
      const runningTaskCount = detailTarget.runnerId
        ? sessions.filter((s) => s.runnerId === detailTarget.runnerId && isRemoteSessionRunning(s)).length
        : 0;
      const disambiguators = buildDeviceDisambiguatorMap(
        [
          { id: detailTarget.deviceKey, name: detailTarget.deviceName, isLocalHost: true },
          ...runners.map((r) => ({ id: r.id, name: r.deviceName || r.id, isLocalHost: Boolean(r.localDirect) })),
        ],
        localEn,
      );
      const nextDisambiguator = disambiguators.get(detailTarget.deviceKey);
      if (
        runningTaskCount === detailTarget.runningTaskCount &&
        detailTarget.disambiguator === nextDisambiguator
      ) {
        return detailTarget;
      }
      return { ...detailTarget, runningTaskCount, disambiguator: nextDisambiguator };
    }
    const hasLastSyncedAt = 'lastSyncedAt' in agentHub && agentHub.lastSyncedAt !== undefined;
    const inventoryLoaded =
      runners.length > 0 || (hasLastSyncedAt ? agentHub.lastSyncedAt !== null : !agentHub.loading);
    if (!inventoryLoaded || (!detailTarget.online && detailTarget.runningTaskCount === 0)) {
      return detailTarget;
    }
    return { ...detailTarget, online: false, runningTaskCount: 0 };
  }
  const runningTaskCount = sessions.filter(
    (s) => s.runnerId === matchedRunner.id && isRemoteSessionRunning(s),
  ).length;
  const nextOnline = matchedRunner.online;
  const nextDeviceName = matchedRunner.deviceName || detailTarget.deviceName;
  const nextRunnerId = matchedRunner.id;
  const disambiguators = buildDeviceDisambiguatorMap(
    runners.map((r) => ({
      id: r.id,
      name: r.id === matchedRunner.id ? nextDeviceName : (r.deviceName || r.id),
      isLocalHost: r.id === matchedRunner.id ? Boolean(detailTarget.isLocalHost) : Boolean(r.localDirect),
    })),
    localEn,
  );
  const nextDisambiguator = disambiguators.get(matchedRunner.id);
  if (
    detailTarget.online === nextOnline &&
    detailTarget.runningTaskCount === runningTaskCount &&
    detailTarget.deviceName === nextDeviceName &&
    detailTarget.runnerId === nextRunnerId &&
    detailTarget.disambiguator === nextDisambiguator
  ) {
    return detailTarget;
  }
  return {
    ...detailTarget,
    runnerId: nextRunnerId,
    deviceName: nextDeviceName,
    disambiguator: nextDisambiguator,
    online: nextOnline,
    runningTaskCount,
  };
}

export interface RemoteDesktopOverlayHostProps {
  remoteDesktop: RemoteDesktopStore;
  agentHub?: LiveTelemetryAgentHubSource;
  isMobile: boolean;
  onToast: (msg: string) => void;
  onViewTasks: (target: ActiveDeviceDetailTarget) => void;
}

export function RemoteDesktopOverlayHost({
  remoteDesktop,
  agentHub,
  isMobile,
  onToast,
  onViewTasks,
}: RemoteDesktopOverlayHostProps) {
  const { locale } = useI18n();
  const isEn = locale === 'en';
  const resolvedTarget = useMemo(
    () => resolveLiveDeviceDetailTarget(remoteDesktop.detailTarget, agentHub, isEn),
    [agentHub?.lastSyncedAt, agentHub?.loading, agentHub?.runners, agentHub?.sessions, isEn, remoteDesktop.detailTarget],
  );
  const resolvedDesktopTarget = useMemo(
    () => resolveLiveDeviceDetailTarget(remoteDesktop.activeDesktopTarget, agentHub, isEn),
    [agentHub?.lastSyncedAt, agentHub?.loading, agentHub?.runners, agentHub?.sessions, isEn, remoteDesktop.activeDesktopTarget],
  );

  return (
    <>
      {resolvedTarget ? (
        <Suspense fallback={null}>
          <DeviceDetailSheet
            target={resolvedTarget}
            remoteDesktop={remoteDesktop}
            isEn={isEn}
            onClose={remoteDesktop.closeDeviceDetail}
            onToast={onToast}
            onViewTasks={onViewTasks}
          />
        </Suspense>
      ) : null}

      {resolvedDesktopTarget ? (
        <Suspense fallback={<div className="rd-overlay" aria-busy="true" style={{ position: 'fixed', inset: 0, zIndex: 1200, background: '#0d1016' }} />}>
          <RemoteDesktopStage
            key={resolvedDesktopTarget.deviceKey}
            target={resolvedDesktopTarget}
            isMobile={isMobile}
            isEn={isEn}
            onClose={remoteDesktop.closeRemoteDesktop}
            onToast={onToast}
          />
        </Suspense>
      ) : null}
    </>
  );
}
