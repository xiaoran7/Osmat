/**
 * Osmat v1.0.0 Lightweight Tauri v2 / WebView2 Host Bridge (Zero NPM Dependency)
 * - Detects `window.__TAURI_INTERNALS__?.invoke` at runtime
 * - Signals `osmat_first_frame_ready` after double `requestAnimationFrame` to uncloak `DWMWA_CLOAK`
 * - Syncs `.topbar` interactive `CssRect` exclusions for Windows 11 Snap Layouts (`WM_NCHITTEST`)
 * - Releases WebView2 back to `< 20 MB` Win32 tray daemon (`osmat_release_webview`)
 * Author: Tanner
 */
import { useEffect, useState } from 'react';
import type { CssRect } from '@osmat/protocol';
import { setDesktopHubPort, setDesktopHubToken } from '../state/productAndroidBridge';

interface TauriInternalsBridge {
  invoke?: <T>(cmd: string, args?: Record<string, unknown>) => Promise<T>;
  transformCallback?: (callback: (payload: unknown) => void, once?: boolean) => number;
  unregisterCallback?: (id: number) => void;
}

interface TauriGlobalEventBridge {
  event?: {
    listen?: (event: string, handler: (event: unknown) => void) => Promise<() => void>;
  };
}

declare global {
  interface Window {
    __TAURI_INTERNALS__?: TauriInternalsBridge;
    __TAURI__?: TauriGlobalEventBridge;
  }
}

export const DESKTOP_SYSTEM_RESUMED_EVENT = 'osmat://system-resumed';

const INTERACTIVE_TOPBAR_SELECTOR =
  'button, select, input, textarea, a, summary, [role="button"], [role="tab"], [data-no-drag="true"]';

let readySeq = 0;

export function isTauriDesktopHost(): boolean {
  return (
    typeof window !== 'undefined' &&
    typeof window.__TAURI_INTERNALS__?.invoke === 'function'
  );
}

export function isMobilePlatformContext(
  hostPlatform: string | undefined,
  isMobileViewport: boolean,
): boolean;
export function isMobilePlatformContext(
  hostPlatform: string | undefined,
  connectionMode: string | undefined,
  isMobileViewport: boolean,
): boolean;
export function isMobilePlatformContext(
  hostPlatform: string | undefined,
  connectionModeOrViewport: string | boolean | undefined,
  maybeMobileViewport?: boolean,
): boolean {
  const connectionMode =
    typeof connectionModeOrViewport === 'string' ? connectionModeOrViewport : undefined;
  const isMobileViewport =
    typeof connectionModeOrViewport === 'boolean'
      ? connectionModeOrViewport
      : Boolean(maybeMobileViewport);
  if (hostPlatform === 'android' || connectionMode === 'android-standalone') {
    return true;
  }
  if (isTauriDesktopHost()) {
    return false;
  }
  const hasAndroidBridge =
    typeof window !== 'undefined' &&
    Boolean((window as unknown as { OsmatAndroidBridge?: unknown }).OsmatAndroidBridge);
  if (hasAndroidBridge) {
    return true;
  }
  const ua = typeof navigator !== 'undefined' ? (navigator.userAgent || '') : '';
  const isMobileUa = /Android|iPhone|iPad|iPod/i.test(ua);
  const normPlatform = (hostPlatform ?? '').trim().toLowerCase();
  const isDesktopHostOs =
    normPlatform === 'win32' ||
    normPlatform === 'windows' ||
    normPlatform === 'darwin' ||
    normPlatform === 'macos' ||
    normPlatform === 'linux';
  if (isDesktopHostOs && !isMobileUa) {
    return false;
  }
  return isMobileViewport;
}

export async function invokeTauriCommand<T = unknown>(
  cmd: string,
  args?: Record<string, unknown>
): Promise<T> {
  const invoker =
    typeof window !== 'undefined' ? window.__TAURI_INTERNALS__?.invoke : undefined;
  if (typeof invoker !== 'function') {
    throw new Error(`Tauri v2 host bridge is not active (${cmd})`);
  }
  return invoker<T>(cmd, args ?? {});
}

export function collectTopbarCaptionPayload(topbarEl: HTMLElement): {
  barHeight: number;
  interactiveRects: CssRect[];
} {
  const barBox = topbarEl.getBoundingClientRect();
  const barHeight = Math.max(0, Math.round(barBox.height));
  const controls = topbarEl.querySelectorAll<HTMLElement>(INTERACTIVE_TOPBAR_SELECTOR);
  const interactiveRects: CssRect[] = [];

  for (const node of controls) {
    const style = window.getComputedStyle(node);
    if (style.display === 'none' || style.visibility === 'hidden') continue;
    const rect = node.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) continue;
    interactiveRects.push({
      x: Math.round(rect.x),
      y: Math.round(rect.y),
      width: Math.round(rect.width),
      height: Math.round(rect.height)
    });
  }

  return { barHeight, interactiveRects };
}

export function resolveActiveCaptionPayload(
  topbarEl: HTMLElement | null,
): { barHeight: number; interactiveRects: CssRect[] } | null {
  if (typeof document === 'undefined') return null;
  if (document.querySelector('dialog[open], .ht-sheet-backdrop, .rd-overlay')) {
    return { barHeight: 0, interactiveRects: [] };
  }
  const settingsOpen = document.querySelector<HTMLElement>('.settings-page:not(.is-cached-hidden)');
  const activeHeader = settingsOpen
    ? settingsOpen.querySelector<HTMLElement>('.ht-settings-header')
    : topbarEl;
  if (!activeHeader) return null;
  const payload = collectTopbarCaptionPayload(activeHeader);
  const sidebarHeader = !settingsOpen
    ? document.querySelector<HTMLElement>('.remote-sidebar:not(.collapsed) .remote-sidebar-header')
    : null;
  if (sidebarHeader) {
    const sbPayload = collectTopbarCaptionPayload(sidebarHeader);
    payload.barHeight = Math.max(payload.barHeight, sbPayload.barHeight);
    payload.interactiveRects.push(...sbPayload.interactiveRects);
  }
  return payload;
}

export async function releaseDesktopWebViewToTray(): Promise<boolean> {
  if (!isTauriDesktopHost()) return false;
  try {
    await invokeTauriCommand('osmat_release_webview');
    return true;
  } catch {
    return false;
  }
}

export async function syncDesktopWindowTheme(dark: boolean): Promise<void> {
  if (!isTauriDesktopHost()) return;
  try {
    await invokeTauriCommand('osmat_set_window_theme', { dark });
  } catch {
    // Non-fatal outside desktop host
  }
}

export async function syncDesktopCloseToTray(enabled: boolean): Promise<void> {
  if (!isTauriDesktopHost()) return;
  try {
    await invokeTauriCommand('osmat_set_close_to_tray', { enabled });
  } catch {
    // Non-fatal outside desktop host
  }
}

export async function minimizeDesktopWindow(): Promise<boolean> {
  if (!isTauriDesktopHost()) return false;
  try {
    return await invokeTauriCommand<boolean>('osmat_window_minimize');
  } catch {
    return false;
  }
}

export async function isDesktopWindowMaximized(): Promise<boolean> {
  if (!isTauriDesktopHost()) return false;
  try {
    return await invokeTauriCommand<boolean>('osmat_window_is_maximized');
  } catch {
    return false;
  }
}

export async function toggleMaximizeDesktopWindow(): Promise<boolean> {
  if (!isTauriDesktopHost()) return false;
  try {
    return await invokeTauriCommand<boolean>('osmat_window_toggle_maximize');
  } catch {
    return false;
  }
}

export async function startDesktopWindowDragging(): Promise<boolean> {
  if (!isTauriDesktopHost()) return false;
  try {
    return await invokeTauriCommand<boolean>('osmat_window_start_dragging');
  } catch {
    return false;
  }
}

export interface DesktopLocalHubStatus {
  ok: boolean;
  healthy: boolean;
  port: number;
  nodePath?: string | null;
  entryPath?: string | null;
  apiToken?: string | null;
  api_token?: string | null;
  error?: string | null;
}

export async function ensureDesktopLocalHub(): Promise<DesktopLocalHubStatus | null> {
  if (!isTauriDesktopHost()) return null;
  try {
    const status = await invokeTauriCommand<DesktopLocalHubStatus>('osmat_ensure_local_hub');
    if (status) {
      setDesktopHubPort(status.port);
      const tok = status.apiToken || status.api_token;
      if (tok) setDesktopHubToken(tok);
    }
    return status;
  } catch {
    return null;
  }
}

export function subscribeDesktopSystemResumed(onResumed: () => void): () => void {
  if (typeof window === 'undefined' || !isTauriDesktopHost()) return () => {};
  let disposed = false;
  let unlistenFn: (() => void) | null = null;
  let callbackId: number | null = null;
  let eventId: number | null = null;

  const globalEventListen = window.__TAURI__?.event?.listen;
  if (typeof globalEventListen === 'function') {
    void globalEventListen(DESKTOP_SYSTEM_RESUMED_EVENT, () => {
      if (!disposed) onResumed();
    })
      .then((unlisten) => {
        if (disposed) {
          unlisten();
        } else {
          unlistenFn = unlisten;
        }
      })
      .catch(() => undefined);
  } else {
    const internals = window.__TAURI_INTERNALS__;
    if (typeof internals?.transformCallback === 'function' && typeof internals.invoke === 'function') {
      const id = internals.transformCallback(() => {
        if (!disposed) onResumed();
      }, false);
      callbackId = id;
      void internals
        .invoke<number>('plugin:event|listen', {
          event: DESKTOP_SYSTEM_RESUMED_EVENT,
          target: { kind: 'Any' },
          handler: id,
        })
        .then((rid) => {
          if (disposed) {
            void internals
              .invoke?.('plugin:event|unlisten', {
                event: DESKTOP_SYSTEM_RESUMED_EVENT,
                eventId: rid,
              })
              .catch(() => undefined);
          } else if (typeof rid === 'number') {
            eventId = rid;
          }
        })
        .catch(() => undefined);
    }
  }

  return () => {
    disposed = true;
    if (unlistenFn) {
      unlistenFn();
      unlistenFn = null;
    }
    const internals = window.__TAURI_INTERNALS__;
    if (eventId !== null && typeof internals?.invoke === 'function') {
      const rid = eventId;
      eventId = null;
      void internals
        .invoke('plugin:event|unlisten', {
          event: DESKTOP_SYSTEM_RESUMED_EVENT,
          eventId: rid,
        })
        .catch(() => undefined);
    }
    if (callbackId !== null) {
      internals?.unregisterCallback?.(callbackId);
      callbackId = null;
    }
  };
}

export async function getDesktopLocalHubToken(): Promise<string> {
  if (!isTauriDesktopHost()) return '';
  try {
    const tok = await invokeTauriCommand<string>('osmat_get_local_hub_token');
    return typeof tok === 'string' ? tok.trim() : '';
  } catch {
    return '';
  }
}

export async function notifyDesktopNative(title: string, body: string): Promise<boolean> {
  if (!isTauriDesktopHost()) return false;
  try {
    return Boolean(await invokeTauriCommand<boolean>('osmat_notify_desktop', { title, body }));
  } catch {
    return false;
  }
}

export interface DesktopOsmatRunnerStatus {
  state: 'external_running' | 'managed_running' | 'stopped' | 'binary_missing';
  running: boolean;
  managedByOsmat: boolean;
  supervisedBy?: 'tauri-host' | 'osmat-server';
  binaryFound: boolean;
  binaryName?: string | null;
  binaryPath: string | null;
  port: number;
  consoleUrl: string;
  deviceId: string | null;
  deviceName: string | null;
  boundGateway: string | null;
  configDir?: string;
  configSource?: 'osmat-home' | 'agenthub-legacy' | 'none';
  legacyMigrationAvailable?: boolean;
  autoStartWithOsmat?: boolean;
  launchAtLogin?: boolean;
  pid: number | null;
  lastError: string | null;
}

export interface DesktopRunnerActionOutcome {
  ok: boolean;
  status: DesktopOsmatRunnerStatus;
  message: string;
  error?: string;
}

export interface DesktopLegacyMigrationOutcome {
  ok: boolean;
  migratedFiles: string[];
  skippedFiles: string[];
  targetDir: string;
  status: DesktopOsmatRunnerStatus;
  message: string;
}

export async function getDesktopOsmatRunnerStatus(): Promise<DesktopOsmatRunnerStatus | null> {
  if (!isTauriDesktopHost()) return null;
  try {
    return await invokeTauriCommand<DesktopOsmatRunnerStatus>('osmat_runner_status');
  } catch {
    return null;
  }
}

export async function startDesktopOsmatRunner(workspacePath?: string): Promise<DesktopRunnerActionOutcome | null> {
  if (!isTauriDesktopHost()) return null;
  try {
    return await invokeTauriCommand<DesktopRunnerActionOutcome>('osmat_runner_start', {
      workspacePath: workspacePath || null,
    });
  } catch {
    return null;
  }
}

export async function stopDesktopOsmatRunner(): Promise<DesktopRunnerActionOutcome | null> {
  if (!isTauriDesktopHost()) return null;
  try {
    return await invokeTauriCommand<DesktopRunnerActionOutcome>('osmat_runner_stop');
  } catch {
    return null;
  }
}

export async function setDesktopRunnerAutoStart(enabled: boolean): Promise<DesktopOsmatRunnerStatus | null> {
  if (!isTauriDesktopHost()) return null;
  try {
    return await invokeTauriCommand<DesktopOsmatRunnerStatus>('osmat_runner_set_auto_start', { enabled });
  } catch {
    return null;
  }
}

export async function migrateDesktopLegacyRunnerConfig(): Promise<DesktopLegacyMigrationOutcome | null> {
  if (!isTauriDesktopHost()) return null;
  try {
    return await invokeTauriCommand<DesktopLegacyMigrationOutcome>('osmat_runner_migrate_legacy_config');
  } catch {
    return null;
  }
}

export async function takeoverDesktopLegacyRunner(
  disableLegacyAutostart = true,
): Promise<DesktopRunnerActionOutcome | null> {
  if (!isTauriDesktopHost()) return null;
  try {
    return await invokeTauriCommand<DesktopRunnerActionOutcome>('osmat_runner_takeover_legacy', {
      disableLegacyAutostart,
    });
  } catch {
    return null;
  }
}

export async function getDesktopLaunchAtLogin(): Promise<boolean> {
  if (!isTauriDesktopHost()) return false;
  try {
    return await invokeTauriCommand<boolean>('osmat_get_launch_at_login');
  } catch {
    return false;
  }
}

export async function setDesktopLaunchAtLogin(enabled: boolean): Promise<boolean> {
  if (!isTauriDesktopHost()) return false;
  try {
    return await invokeTauriCommand<boolean>('osmat_set_launch_at_login', { enabled });
  } catch {
    return false;
  }
}

export async function closeDesktopWindow(): Promise<boolean> {
  if (!isTauriDesktopHost()) return false;
  try {
    return await invokeTauriCommand<boolean>('osmat_window_close');
  } catch {
    return false;
  }
}

export function getActiveCssZoom(): number {
  if (typeof document === 'undefined') return 1;
  const raw = (document.documentElement.style as CSSStyleDeclaration & { zoom?: string }).zoom;
  if (!raw) return 1;
  const parsed = Number.parseFloat(raw);
  if (!Number.isFinite(parsed) || parsed <= 0.1) return 1;
  return parsed;
}

export async function syncDesktopWindowZoom(factor: number): Promise<void> {
  const safe = Number.isFinite(factor) ? Math.min(1.35, Math.max(0.75, factor)) : 1;
  if (isTauriDesktopHost()) {
    try {
      const ok = await invokeTauriCommand<boolean>('osmat_window_set_zoom', { factor: safe });
      if (ok) {
        if (typeof document !== 'undefined') {
          (document.documentElement.style as CSSStyleDeclaration & { zoom?: string }).zoom = '';
        }
        return;
      }
    } catch {
      // Fallback to CSS zoom below if command is unavailable
    }
  }
  if (typeof document !== 'undefined') {
    (document.documentElement.style as CSSStyleDeclaration & { zoom?: string }).zoom =
      Math.abs(safe - 1) < 0.005 ? '' : String(safe);
  }
}

/* Shared singleton maximized-state subscriber so multiple headers never fire duplicate resize IPCs */
let cachedMaximized = false;
const maximizedListeners = new Set<(val: boolean) => void>();
let maximizedResizeBound = false;
let maximizedDebounceTimer: number | null = null;

export function broadcastDesktopMaximized(next: boolean): void {
  if (cachedMaximized === next) return;
  cachedMaximized = next;
  for (const fn of maximizedListeners) fn(next);
}

function pollDesktopMaximized(): void {
  void isDesktopWindowMaximized().then((val) => {
    broadcastDesktopMaximized(val);
  });
}

function handleSharedMaximizedResize(): void {
  if (typeof window === 'undefined') return;
  if (maximizedDebounceTimer !== null) window.clearTimeout(maximizedDebounceTimer);
  maximizedDebounceTimer = window.setTimeout(() => {
    maximizedDebounceTimer = null;
    pollDesktopMaximized();
  }, 120);
}

export function useDesktopWindowMaximized(inTauriHost: boolean): [boolean, (next: boolean) => void] {
  const [maximized, setMaximized] = useState<boolean>(cachedMaximized);

  useEffect(() => {
    if (!inTauriHost || typeof window === 'undefined') return;
    const listener = (val: boolean) => setMaximized(val);
    maximizedListeners.add(listener);
    if (!maximizedResizeBound) {
      maximizedResizeBound = true;
      window.addEventListener('resize', handleSharedMaximizedResize, { passive: true });
      pollDesktopMaximized();
    } else {
      setMaximized(cachedMaximized);
    }
    return () => {
      maximizedListeners.delete(listener);
      if (maximizedListeners.size === 0 && maximizedResizeBound) {
        maximizedResizeBound = false;
        window.removeEventListener('resize', handleSharedMaximizedResize);
        if (maximizedDebounceTimer !== null) {
          window.clearTimeout(maximizedDebounceTimer);
          maximizedDebounceTimer = null;
        }
      }
    };
  }, [inTauriHost]);

  return [maximized, broadcastDesktopMaximized];
}

export function isDragRegionTarget(target: EventTarget | null): boolean {
  if (!(target instanceof Element)) return true;
  return target.closest(INTERACTIVE_TOPBAR_SELECTOR) === null;
}

export function handleDesktopDragMouseDown(event: { button: number; detail?: number; target: EventTarget | null }): void {
  if (!isTauriDesktopHost() || event.button !== 0) return;
  if (!isDragRegionTarget(event.target)) return;
  if (event.detail && event.detail >= 2) {
    void toggleMaximizeDesktopWindow();
    return;
  }
  void startDesktopWindowDragging();
}

export function useTauriDesktopLifecycle(layoutKey?: string): void {
  useEffect(() => {
    if (!isTauriDesktopHost()) return;

    let cancelled = false;
    let rafOuter = 0;
    let rafInner = 0;

    if (typeof document !== 'undefined') {
      document.documentElement.dataset.desktopHost = 'true';
    }
    const isDark =
      typeof document !== 'undefined' && document.documentElement.dataset.theme === 'dark';
    void syncDesktopWindowTheme(isDark);

    rafOuter = window.requestAnimationFrame(() => {
      rafInner = window.requestAnimationFrame(() => {
        if (cancelled) return;
        readySeq += 1;
        void invokeTauriCommand('osmat_first_frame_ready', { seq: readySeq }).catch(
          () => undefined
        );
      });
    });

    let resumeRefreshInFlight = false;
    const unsubscribeResume = subscribeDesktopSystemResumed(() => {
      if (cancelled || resumeRefreshInFlight) return;
      resumeRefreshInFlight = true;
      void ensureDesktopLocalHub()
        .then((status) => {
          if (cancelled || typeof window === 'undefined' || typeof window.dispatchEvent !== 'function') return;
          try {
            window.dispatchEvent(new CustomEvent('osmat:system-resumed', { detail: status }));
            window.dispatchEvent(new Event('online'));
          } catch {
            // Ignore non-DOM environments
          }
        })
        .finally(() => {
          resumeRefreshInFlight = false;
        });
    });

    return () => {
      cancelled = true;
      unsubscribeResume();
      window.cancelAnimationFrame(rafOuter);
      window.cancelAnimationFrame(rafInner);
    };
  }, []);

  useEffect(() => {
    if (!isTauriDesktopHost()) return;
    const topbarEl =
      document.querySelector<HTMLElement>('.remote-main > header') ??
      document.querySelector<HTMLElement>('.topbar');
    if (!topbarEl || typeof ResizeObserver === 'undefined') return;

    let syncRaf = 0;
    let delayedTimer = 0;
    let lastSignature = '';
    let overlayActive = false;
    const observedEls = new Set<HTMLElement>();

    const pushCaptionRects = () => {
      const payload = resolveActiveCaptionPayload(topbarEl);
      if (!payload) return;
      overlayActive = payload.barHeight === 0 && Boolean(document.querySelector('dialog[open], .ht-sheet-backdrop, .rd-overlay'));
      const signature = JSON.stringify(payload);
      if (signature === lastSignature) return;
      lastSignature = signature;
      void invokeTauriCommand('osmat_update_caption_hit_rects', {
        topBarHeight: payload.barHeight,
        rects: payload.interactiveRects,
      }).catch(() => undefined);
    };

    const scheduleSync = () => {
      window.cancelAnimationFrame(syncRaf);
      syncRaf = window.requestAnimationFrame(pushCaptionRects);
    };

    const resizeObserver = new ResizeObserver(scheduleSync);
    const mutationObserver = new MutationObserver(scheduleSync);

    const observeHeaderEl = (el: HTMLElement | null) => {
      if (!el || observedEls.has(el)) return;
      observedEls.add(el);
      resizeObserver.observe(el);
      mutationObserver.observe(el, {
        childList: true,
        subtree: true,
        attributes: true,
        attributeFilter: ['class', 'style', 'hidden', 'disabled', 'open'],
      });
    };

    const refreshObservedHeaders = () => {
      observeHeaderEl(topbarEl);
      observeHeaderEl(document.querySelector<HTMLElement>('.ht-settings-header'));
      observeHeaderEl(document.querySelector<HTMLElement>('.remote-sidebar-header'));
    };

    refreshObservedHeaders();
    pushCaptionRects();
    delayedTimer = window.setTimeout(() => {
      refreshObservedHeaders();
      scheduleSync();
    }, 80);

    const OVERLAY_SELECTOR = 'dialog, .ht-sheet-backdrop, .rd-overlay, .ht-settings-header';
    const hasOverlayNode = (list: NodeList): boolean => {
      for (let i = 0; i < list.length; i += 1) {
        const node = list[i];
        if (!node || node.nodeType !== 1) continue;
        const el = node as HTMLElement;
        if (
          el.tagName === 'DIALOG' ||
          el.classList.contains('ht-sheet-backdrop') ||
          el.classList.contains('rd-overlay') ||
          el.classList.contains('settings-page') ||
          (el.firstElementChild && el.querySelector(OVERLAY_SELECTOR))
        ) {
          return true;
        }
      }
      return false;
    };
    const bodyObserver = new MutationObserver((records) => {
      let relevant = false;
      for (const rec of records) {
        if (rec.type === 'attributes') {
          if (rec.attributeName === 'open') {
            if (rec.target.nodeName === 'DIALOG') { relevant = true; break; }
            continue;
          }
          if (
            rec.target.nodeType === 1 &&
            ((rec.target as HTMLElement).classList.contains('settings-page') ||
              (rec.target as HTMLElement).classList.contains('remote-sidebar'))
          ) {
            relevant = true;
            break;
          }
        } else if (rec.type === 'childList') {
          if (
            !(overlayActive && rec.removedNodes.length > 0) &&
            rec.target.nodeType === 1 &&
            (rec.target as HTMLElement).closest('.remote-md-content, .ah-timeline-list')
          ) {
            continue;
          }
          if (hasOverlayNode(rec.addedNodes) || hasOverlayNode(rec.removedNodes)) {
            relevant = true;
            break;
          }
        }
      }
      if (relevant) {
        refreshObservedHeaders();
        scheduleSync();
      }
    });
    if (document.body) {
      bodyObserver.observe(document.body, {
        childList: true,
        subtree: true,
        attributes: true,
        attributeFilter: ['open', 'class'],
      });
    }

    window.addEventListener('resize', scheduleSync);

    return () => {
      window.cancelAnimationFrame(syncRaf);
      window.clearTimeout(delayedTimer);
      resizeObserver.disconnect();
      mutationObserver.disconnect();
      bodyObserver.disconnect();
      window.removeEventListener('resize', scheduleSync);
    };
  }, [layoutKey]);
}
