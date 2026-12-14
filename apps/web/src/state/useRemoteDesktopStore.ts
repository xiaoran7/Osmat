/**
 * Client-side Remote Desktop Routing & Device Detail Store (`useRemoteDesktopStore.ts`).
 * Persists Tailnet + Public dual-route defaults and per-device profiles locally (never stores plaintext PINs).
 * Author: Tanner
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import type {
  DeviceRemoteDesktopProfile,
  RemoteDesktopGlobalDefaults,
} from '@osmat/protocol';

const DEFAULTS_STORAGE_KEY = 'osmat_remote_desktop_defaults_v1';
const PROFILES_STORAGE_KEY = 'osmat_remote_desktop_profiles_v1';

export interface ActiveDeviceDetailTarget {
  deviceKey: string;
  deviceName: string;
  runnerId?: string;
  isLocalHost?: boolean;
  online: boolean;
  runningTaskCount: number;
}

export const EMPTY_REMOTE_DESKTOP_DEFAULTS: RemoteDesktopGlobalDefaults = {
  routeMode: 'auto',
  tailnetCoordUrl: '',
  tailnetRelayUrl: '',
  publicCoordUrl: '',
  publicRelayUrl: '',
  relayAuthToken: '',
  preferSingleWindow: true,
  mobileSnugAdaptive: true,
};

function readDefaults(): RemoteDesktopGlobalDefaults {
  try {
    const raw = localStorage.getItem(DEFAULTS_STORAGE_KEY);
    if (!raw) return { ...EMPTY_REMOTE_DESKTOP_DEFAULTS };
    const parsed = JSON.parse(raw) as Partial<RemoteDesktopGlobalDefaults>;
    return {
      ...EMPTY_REMOTE_DESKTOP_DEFAULTS,
      ...parsed,
      routeMode:
        parsed.routeMode === 'tailnet' || parsed.routeMode === 'public' || parsed.routeMode === 'auto'
          ? parsed.routeMode
          : 'auto',
    };
  } catch {
    return { ...EMPTY_REMOTE_DESKTOP_DEFAULTS };
  }
}

function readProfiles(): Record<string, DeviceRemoteDesktopProfile> {
  try {
    const raw = localStorage.getItem(PROFILES_STORAGE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as Record<string, DeviceRemoteDesktopProfile>;
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

export function buildDefaultDeviceProfile(
  deviceKey: string,
  defaults: RemoteDesktopGlobalDefaults,
): DeviceRemoteDesktopProfile {
  return {
    deviceKey,
    engine: 'openuu',
    routeMode: defaults.routeMode,
    openuuCode: '',
    openuuTicket: '',
    tailnetCoordUrl: '',
    tailnetRelayUrl: '',
    publicCoordUrl: '',
    publicRelayUrl: '',
    relayAuthToken: '',
    preferSingleWindow: defaults.preferSingleWindow,
    mobileSnugAdaptive: defaults.mobileSnugAdaptive,
    externalTailnetUri: '',
    externalPublicUri: '',
    updatedAt: '',
  };
}

export interface RemoteDesktopStore {
  defaults: RemoteDesktopGlobalDefaults;
  profiles: Record<string, DeviceRemoteDesktopProfile>;
  detailTarget: ActiveDeviceDetailTarget | null;
  activeDesktopTarget: ActiveDeviceDetailTarget | null;
  openDeviceDetail: (target: ActiveDeviceDetailTarget) => void;
  closeDeviceDetail: () => void;
  openRemoteDesktop: (target: ActiveDeviceDetailTarget) => void;
  closeRemoteDesktop: () => void;
  getDeviceProfile: (deviceKey: string) => DeviceRemoteDesktopProfile;
  saveDeviceProfile: (deviceKey: string, patch: Partial<DeviceRemoteDesktopProfile>) => DeviceRemoteDesktopProfile;
  saveGlobalDefaults: (patch: Partial<RemoteDesktopGlobalDefaults>) => void;
}

export function useRemoteDesktopStore(): RemoteDesktopStore {
  const [defaults, setDefaults] = useState<RemoteDesktopGlobalDefaults>(() => readDefaults());
  const [profiles, setProfiles] = useState<Record<string, DeviceRemoteDesktopProfile>>(() => readProfiles());
  const profilesRef = useRef(profiles);
  profilesRef.current = profiles;
  const [detailTarget, setDetailTarget] = useState<ActiveDeviceDetailTarget | null>(null);
  const [activeDesktopTarget, setActiveDesktopTarget] = useState<ActiveDeviceDetailTarget | null>(null);

  useEffect(() => {
    try {
      localStorage.setItem(DEFAULTS_STORAGE_KEY, JSON.stringify(defaults));
    } catch {
      /* ignore storage quota errors */
    }
  }, [defaults]);

  useEffect(() => {
    try {
      localStorage.setItem(PROFILES_STORAGE_KEY, JSON.stringify(profiles));
    } catch {
      /* ignore storage quota errors */
    }
  }, [profiles]);

  const getDeviceProfile = useCallback(
    (deviceKey: string): DeviceRemoteDesktopProfile => {
      const existing = profiles[deviceKey];
      const base = buildDefaultDeviceProfile(deviceKey, defaults);
      if (!existing) return base;
      return { ...base, ...existing, deviceKey };
    },
    [defaults, profiles],
  );

  const saveDeviceProfile = useCallback(
    (deviceKey: string, patch: Partial<DeviceRemoteDesktopProfile>): DeviceRemoteDesktopProfile => {
      const prev = profilesRef.current;
      const saved: DeviceRemoteDesktopProfile = {
        ...buildDefaultDeviceProfile(deviceKey, defaults),
        ...(prev[deviceKey] ?? {}),
        ...patch,
        deviceKey,
        updatedAt: new Date().toISOString(),
      };
      const next = { ...prev, [deviceKey]: saved };
      profilesRef.current = next;
      setProfiles(next);
      return saved;
    },
    [defaults],
  );

  const saveGlobalDefaults = useCallback((patch: Partial<RemoteDesktopGlobalDefaults>) => {
    setDefaults((prev) => ({ ...prev, ...patch }));
  }, []);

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

  return {
    defaults,
    profiles,
    detailTarget,
    activeDesktopTarget,
    openDeviceDetail,
    closeDeviceDetail,
    openRemoteDesktop,
    closeRemoteDesktop,
    getDeviceProfile,
    saveDeviceProfile,
    saveGlobalDefaults,
  };
}
