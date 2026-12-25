/**
 * Cross-Platform Desktop UI Activity Reporter (`useDesktopActivityReporter.ts`).
 * - Sends real, event-driven desktop UI focus/interaction signals from non-Android desktop clients
 *   to `POST /v1/desktop/presence` when connected to `server-hub`.
 * - Zero background polling timers -> zero idle network traffic.
 * Author: Tanner
 */
import { useEffect } from 'react';
import type { ConnectionRuntimeMode } from '../types/product';
import { registerPreReleaseFlushHandler } from '../utils/experienceContinuity';
import { isTauriDesktopHost } from '../utils/tauriHostBridge';
import { hasAndroidNotificationBridge } from './notificationsBridge';
import { resolveHubApiUrl, withAndroidLoopbackAuth } from './productApiClient';

const ACTIVE_REPORT_THROTTLE_MS = 25_000;

export function isNonAndroidDesktopClient(): boolean {
  if (typeof window === 'undefined' || typeof document === 'undefined') return false;
  if (hasAndroidNotificationBridge()) return false;
  const ua = typeof navigator !== 'undefined' ? navigator.userAgent : '';
  if (/Android|iPhone|iPad|iPod|Mobile/i.test(ua)) return false;
  return true;
}

export async function reportDesktopActivitySignal(params: {
  active: boolean;
  clientId: string;
  focused: boolean;
  visible: boolean;
  keepalive?: boolean;
}): Promise<boolean> {
  if (!isNonAndroidDesktopClient()) return false;
  try {
    const url = resolveHubApiUrl('/v1/desktop/presence');
    const init = withAndroidLoopbackAuth(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        active: params.active,
        clientId: params.clientId,
        platform: isTauriDesktopHost() ? 'tauri-desktop' : 'desktop-web',
        focused: params.focused,
        visible: params.visible,
      }),
      ...(params.keepalive ? { keepalive: true } : {}),
    });
    const res = await fetch(url, init);
    return res.ok;
  } catch {
    return false;
  }
}

export function useDesktopActivityReporter(connectionMode: ConnectionRuntimeMode): void {
  useEffect(() => {
    if (connectionMode !== 'server-hub' || !isNonAndroidDesktopClient()) return;

    const clientId = `desktop-${Math.random().toString(36).slice(2, 10)}`;
    let lastActiveSentAt = 0;
    let reportedActive = false;
    let activeGen = 0;
    let inFlightInactive: Promise<boolean> | null = null;

    const isFocusedVisible = (): boolean => !document.hidden && document.hasFocus();

    const sendActive = (force = false): void => {
      if (!isFocusedVisible()) return;
      const now = Date.now();
      if (!force && reportedActive && now - lastActiveSentAt < ACTIVE_REPORT_THROTTLE_MS) return;
      lastActiveSentAt = now;
      activeGen += 1;
      reportedActive = true;
      inFlightInactive = null;
      void reportDesktopActivitySignal({ active: true, clientId, focused: true, visible: true });
    };

    const sendInactive = async (keepalive = false): Promise<void> => {
      if (inFlightInactive) {
        const ok = await inFlightInactive;
        if (ok || !keepalive) return;
        if (inFlightInactive) {
          await inFlightInactive;
          return;
        }
      }
      if (!reportedActive) return;
      const reqGen = activeGen;
      const req = reportDesktopActivitySignal({
        active: false,
        clientId,
        focused: false,
        visible: !document.hidden,
        keepalive,
      }).then((ok) => {
        if (inFlightInactive === req) inFlightInactive = null;
        if (ok && activeGen === reqGen) reportedActive = false;
        return ok;
      });
      inFlightInactive = req;
      await req;
    };

    const onFocus = (): void => sendActive(true);
    const onBlur = (): void => {
      void sendInactive(false);
    };
    const onVisibilityChange = (): void => {
      if (isFocusedVisible()) sendActive(true);
      else void sendInactive(false);
    };
    const onInteraction = (): void => sendActive(false);
    const onPageHide = (): void => {
      void sendInactive(true);
    };

    if (isFocusedVisible()) sendActive(true);

    const unregisterPreRelease = registerPreReleaseFlushHandler(() => sendInactive(true));
    window.addEventListener('focus', onFocus);
    window.addEventListener('blur', onBlur);
    window.addEventListener('pagehide', onPageHide);
    window.addEventListener('pointerdown', onInteraction, { passive: true });
    window.addEventListener('keydown', onInteraction, { passive: true });
    window.addEventListener('wheel', onInteraction, { passive: true });
    document.addEventListener('visibilitychange', onVisibilityChange);

    return () => {
      unregisterPreRelease();
      window.removeEventListener('focus', onFocus);
      window.removeEventListener('blur', onBlur);
      window.removeEventListener('pagehide', onPageHide);
      window.removeEventListener('pointerdown', onInteraction);
      window.removeEventListener('keydown', onInteraction);
      window.removeEventListener('wheel', onInteraction);
      document.removeEventListener('visibilitychange', onVisibilityChange);
      void sendInactive(true);
    };
  }, [connectionMode]);
}
