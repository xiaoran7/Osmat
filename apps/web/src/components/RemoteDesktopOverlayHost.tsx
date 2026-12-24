/**
 * Global Device Detail Sheet & Lazy Runner-Tunneled Remote Control Overlay Host (`RemoteDesktopOverlayHost.tsx`).
 * Mounted once at app root so Remote Desktop and workstation telemetry details can be launched
 * seamlessly from the Right Context Sidebar, AgentHub stage, or Chat stage without duplicate dialogs.
 * Author: Tanner
 */
import { Suspense, lazy, useMemo } from 'react';
import { useI18n } from '../i18n/messages';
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
): ActiveDeviceDetailTarget | null {
  if (!detailTarget || !agentHub) return detailTarget;
  const runners = agentHub.runners ?? [];
  const sessions = agentHub.sessions ?? [];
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
      if (runningTaskCount === detailTarget.runningTaskCount) return detailTarget;
      return { ...detailTarget, runningTaskCount };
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
  const nextOnline = detailTarget.isLocalHost ? true : matchedRunner.online;
  const nextDeviceName = matchedRunner.deviceName || detailTarget.deviceName;
  const nextRunnerId = matchedRunner.id;
  if (
    detailTarget.online === nextOnline &&
    detailTarget.runningTaskCount === runningTaskCount &&
    detailTarget.deviceName === nextDeviceName &&
    detailTarget.runnerId === nextRunnerId
  ) {
    return detailTarget;
  }
  return {
    ...detailTarget,
    runnerId: nextRunnerId,
    deviceName: nextDeviceName,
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
    () => resolveLiveDeviceDetailTarget(remoteDesktop.detailTarget, agentHub),
    [agentHub?.lastSyncedAt, agentHub?.loading, agentHub?.runners, agentHub?.sessions, remoteDesktop.detailTarget],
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

      {remoteDesktop.activeDesktopTarget ? (
        <Suspense fallback={<div className="rd-overlay" aria-busy="true" style={{ position: 'fixed', inset: 0, zIndex: 1200, background: '#0d1016' }} />}>
          <RemoteDesktopStage
            key={remoteDesktop.activeDesktopTarget.deviceKey}
            target={remoteDesktop.activeDesktopTarget}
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
