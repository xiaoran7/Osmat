/**
 * Client-side Device Detail Sheet & Remote Control Overlay Store (`useRemoteDesktopStore.ts`).
 * Tracks which workstation detail sheet or Runner-tunneled remote control overlay is currently open.
 * Author: Tanner
 */
import { useCallback, useState } from 'react';

export interface ActiveDeviceDetailTarget {
  deviceKey: string;
  deviceName: string;
  disambiguator?: string;
  runnerId?: string;
  isLocalHost?: boolean;
  online: boolean;
  runningTaskCount: number;
}

export interface RemoteDesktopStore {
  detailTarget: ActiveDeviceDetailTarget | null;
  activeDesktopTarget: ActiveDeviceDetailTarget | null;
  openDeviceDetail: (target: ActiveDeviceDetailTarget) => void;
  closeDeviceDetail: () => void;
  openRemoteDesktop: (target: ActiveDeviceDetailTarget) => void;
  closeRemoteDesktop: () => void;
  dismissAllOverlays: () => void;
}

export function useRemoteDesktopStore(): RemoteDesktopStore {
  const [detailTarget, setDetailTarget] = useState<ActiveDeviceDetailTarget | null>(null);
  const [activeDesktopTarget, setActiveDesktopTarget] = useState<ActiveDeviceDetailTarget | null>(null);

  const openDeviceDetail = useCallback((target: ActiveDeviceDetailTarget) => {
    setDetailTarget(target);
  }, []);

  const closeDeviceDetail = useCallback(() => {
    setDetailTarget(null);
  }, []);

  const openRemoteDesktop = useCallback((target: ActiveDeviceDetailTarget) => {
    setDetailTarget(null);
    setActiveDesktopTarget(target);
  }, []);

  const closeRemoteDesktop = useCallback(() => {
    setActiveDesktopTarget(null);
  }, []);

  const dismissAllOverlays = useCallback(() => {
    setDetailTarget(null);
    setActiveDesktopTarget(null);
  }, []);

  return {
    detailTarget,
    activeDesktopTarget,
    openDeviceDetail,
    closeDeviceDetail,
    openRemoteDesktop,
    closeRemoteDesktop,
    dismissAllOverlays,
  };
}
