/**
 * Global Device Detail Sheet & Lazy Runner-Tunneled Remote Control Overlay Host (`RemoteDesktopOverlayHost.tsx`).
 * Mounted once at app root so Remote Desktop and workstation telemetry details can be launched
 * seamlessly from the Right Context Sidebar, AgentHub stage, or Chat stage without duplicate dialogs.
 * Author: Tanner
 */
import { Suspense, lazy } from 'react';
import { useI18n } from '../i18n/messages';
import type { ActiveDeviceDetailTarget, RemoteDesktopStore } from '../state/useRemoteDesktopStore';
const DeviceDetailSheet = lazy(() =>
  import('./DeviceDetailSheet').then((m) => ({ default: m.DeviceDetailSheet })),
);
const RemoteDesktopStage = lazy(() =>
  import('./RemoteDesktopStage').then((m) => ({ default: m.RemoteDesktopStage })),
);

export interface RemoteDesktopOverlayHostProps {
  remoteDesktop: RemoteDesktopStore;
  isMobile: boolean;
  onToast: (msg: string) => void;
  onViewTasks: (target: ActiveDeviceDetailTarget) => void;
}

export function RemoteDesktopOverlayHost({
  remoteDesktop,
  isMobile,
  onToast,
  onViewTasks,
}: RemoteDesktopOverlayHostProps) {
  const { locale } = useI18n();
  const isEn = locale === 'en';

  return (
    <>
      {remoteDesktop.detailTarget ? (
        <Suspense fallback={null}>
          <DeviceDetailSheet
            target={remoteDesktop.detailTarget}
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
