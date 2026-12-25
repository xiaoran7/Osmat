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
import { flushPreReleaseSync, runPreReleaseFlush } from './experienceContinuity';

interface TauriInternalsBridge {
  invoke?: <T>(cmd: string, args?: Record<string, unknown>) => Promise<T>;
}

declare global {
  interface Window {
    __TAURI_INTERNALS__?: TauriInternalsBridge;
    __OSMAT_WINDOW_GEN__?: number;
  }
}

const INTERACTIVE_TOPBAR_SELECTOR =
  'button, select, input, textarea, a, summary, [role="button"], [role="tab"], [data-no-drag="true"]';

export type DesktopWindowThemeMode = 'light' | 'dark' | 'system';

let readySeq = 0;
let lastSyncedWindowThemeKey: string | null = null;
let windowThemeSyncSeq = 0;

export function resetDesktopWindowThemeSyncCache(): void {
  lastSyncedWindowThemeKey = null;
  windowThemeSyncSeq += 1;
}

function readDesktopThemeMode(isDark: boolean): DesktopWindowThemeMode {
  if (typeof document !== 'undefined') {
    const attrMode = document.documentElement.dataset?.themeMode;
    if (attrMode === 'light' || attrMode === 'dark' || attrMode === 'system') {
      return attrMode;
    }
  }
  if (typeof window !== 'undefined') {
    try {
      const stored = window.localStorage?.getItem('osmat-theme');
      if (stored === 'light' || stored === 'dark' || stored === 'system') {
        return stored;
      }
    } catch {
      // Ignore storage access errors
    }
  }
  return isDark ? 'dark' : 'light';
}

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
  flushPreReleaseSync();
  try {
    await invokeTauriCommand('osmat_release_webview');
    return true;
  } catch {
    return false;
  }
}

export async function syncDesktopWindowTheme(
  dark: boolean,
  mode?: DesktopWindowThemeMode,
): Promise<void> {
  if (!isTauriDesktopHost()) return;
  const effectiveMode: DesktopWindowThemeMode = mode ?? (dark ? 'dark' : 'light');
  const cacheKey = `${effectiveMode}:${dark ? '1' : '0'}`;
  if (lastSyncedWindowThemeKey === cacheKey) return;
  lastSyncedWindowThemeKey = cacheKey;
  const seq = ++windowThemeSyncSeq;
  try {
    const ok = await invokeTauriCommand<boolean>('osmat_set_window_theme', { dark, mode: effectiveMode });
    if (ok !== false) return;
  } catch {
    // Non-fatal outside desktop host
  }
  if (windowThemeSyncSeq === seq) {
    lastSyncedWindowThemeKey = null;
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
    return await invokeTauriCommand<DesktopLocalHubStatus>('osmat_ensure_local_hub');
  } catch {
    return null;
  }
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
  remoteConnected?: boolean | null;
  remoteTransport?: string | null;
  remoteEndpoint?: string | null;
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

export interface DesktopRunnerAutoStartResult {
  ok: boolean;
  status: DesktopOsmatRunnerStatus | null;
  error?: string;
}

export interface DesktopLaunchAtLoginResult {
  ok: boolean;
  enabled: boolean;
  error?: string;
}

export async function setDesktopRunnerAutoStart(enabled: boolean): Promise<DesktopRunnerAutoStartResult> {
  if (!isTauriDesktopHost()) {
    return { ok: false, status: null, error: 'Desktop host unavailable' };
  }
  try {
    const status = await invokeTauriCommand<DesktopOsmatRunnerStatus>('osmat_runner_set_auto_start', { enabled });
    return { ok: true, status };
  } catch (err) {
    return {
      ok: false,
      status: null,
      error: err instanceof Error ? err.message : String(err || 'IPC error'),
    };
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

export async function setDesktopLaunchAtLogin(enabled: boolean): Promise<DesktopLaunchAtLoginResult> {
  if (!isTauriDesktopHost()) {
    return { ok: false, enabled: false, error: 'Desktop host unavailable' };
  }
  try {
    const applied = await invokeTauriCommand<boolean>('osmat_set_launch_at_login', { enabled });
    return { ok: true, enabled: Boolean(applied) };
  } catch (err) {
    return {
      ok: false,
      enabled: false,
      error: err instanceof Error ? err.message : String(err || 'IPC error'),
    };
  }
}

export async function closeDesktopWindow(): Promise<boolean> {
  if (!isTauriDesktopHost()) return false;
  flushPreReleaseSync();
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
          const style = document.documentElement.style as CSSStyleDeclaration & { zoom?: string };
          style.zoom = '';
          style.removeProperty('--osmat-css-zoom');
        }
        return;
      }
    } catch {
      // Fallback to CSS zoom below if command is unavailable
    }
  }
  if (typeof document !== 'undefined') {
    const style = document.documentElement.style as CSSStyleDeclaration & { zoom?: string };
    const isReset = Math.abs(safe - 1) < 0.005;
    style.zoom = isReset ? '' : String(safe);
    if (isReset) {
      style.removeProperty('--osmat-css-zoom');
    } else {
      style.setProperty('--osmat-css-zoom', String(safe));
    }
  }
  if (typeof window !== 'undefined' && typeof CustomEvent === 'function') {
    window.dispatchEvent(new CustomEvent(OSMAT_WINDOW_ZOOM_EVENT, { detail: { zoom: safe } }));
  }
}

export const OSMAT_WINDOW_MAXIMIZED_EVENT = 'osmat-window-maximized';
export const OSMAT_WINDOW_DPI_EVENT = 'osmat-window-dpi-changed';
export const OSMAT_WINDOW_ZOOM_EVENT = 'osmat-window-zoom-changed';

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

function handleHostMaximizedEvent(event: Event): void {
  const detail = (event as CustomEvent<{ maximized?: unknown }>).detail;
  if (typeof detail?.maximized !== 'boolean') return;
  if (maximizedDebounceTimer !== null && typeof window !== 'undefined') {
    window.clearTimeout(maximizedDebounceTimer);
    maximizedDebounceTimer = null;
  }
  broadcastDesktopMaximized(detail.maximized);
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
      window.addEventListener(OSMAT_WINDOW_MAXIMIZED_EVENT, handleHostMaximizedEvent);
      pollDesktopMaximized();
    } else {
      setMaximized(cachedMaximized);
    }
    return () => {
      maximizedListeners.delete(listener);
      if (maximizedListeners.size === 0 && maximizedResizeBound) {
        maximizedResizeBound = false;
        window.removeEventListener('resize', handleSharedMaximizedResize);
        window.removeEventListener(OSMAT_WINDOW_MAXIMIZED_EVENT, handleHostMaximizedEvent);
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
    void toggleMaximizeDesktopWindow().then((next) => {
      broadcastDesktopMaximized(next);
    });
    return;
  }
  void startDesktopWindowDragging();
}

export function bindTauriPrepareReleaseListener(): () => void {
  if (typeof window === 'undefined' || typeof window.addEventListener !== 'function') {
    return () => undefined;
  }
  const onPrepareRelease = (event: Event) => {
    const detail = (event as CustomEvent<{ token?: unknown }>).detail;
    const token =
      typeof detail?.token === 'number' && Number.isFinite(detail.token) ? detail.token : null;
    void runPreReleaseFlush(180).finally(() => {
      if (token !== null && isTauriDesktopHost()) {
        void invokeTauriCommand('osmat_flush_complete', { token }).catch(() => undefined);
      }
    });
  };
  window.addEventListener('osmat:prepare-release', onPrepareRelease);
  return () => {
    window.removeEventListener('osmat:prepare-release', onPrepareRelease);
  };
}

export function useTauriDesktopLifecycle(layoutKey?: string): void {
  useEffect(() => {
    if (!isTauriDesktopHost()) return;

    let cancelled = false;
    let rafOuter = 0;
    let rafInner = 0;
    const unbindPrepareRelease = bindTauriPrepareReleaseListener();

    if (typeof document !== 'undefined') {
      document.documentElement.dataset.desktopHost = 'true';
    }
    const isDark =
      typeof document !== 'undefined' && document.documentElement.dataset.theme === 'dark';
    void syncDesktopWindowTheme(isDark, readDesktopThemeMode(isDark));

    rafOuter = window.requestAnimationFrame(() => {
      rafInner = window.requestAnimationFrame(() => {
        if (cancelled) return;
        readySeq += 1;
        const g = window.__OSMAT_WINDOW_GEN__;
        const args = typeof g === 'number' && Number.isSafeInteger(g) && g > 0 ? { seq: readySeq, windowGen: g } : { seq: readySeq };
        void invokeTauriCommand('osmat_first_frame_ready', args).catch(() => undefined);
      });
    });

    return () => {
      cancelled = true;
      unbindPrepareRelease();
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
      const dpr = Number.isFinite(window.devicePixelRatio) && window.devicePixelRatio > 0
        ? window.devicePixelRatio
        : 1;
      const signature = JSON.stringify({ dpr, payload });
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

    const forceResync = () => {
      lastSignature = '';
      scheduleSync();
    };

    let removeDprListener: (() => void) | null = null;
    const bindDprMediaListener = () => {
      removeDprListener?.();
      removeDprListener = null;
      if (typeof window.matchMedia !== 'function') return;
      const dpr = Number.isFinite(window.devicePixelRatio) && window.devicePixelRatio > 0
        ? window.devicePixelRatio
        : 1;
      const mql = window.matchMedia(`(resolution: ${dpr}dppx)`);
      const onDprChange = () => {
        bindDprMediaListener();
        forceResync();
      };
      if (typeof mql.addEventListener === 'function') {
        mql.addEventListener('change', onDprChange, { once: true });
        removeDprListener = () => mql.removeEventListener('change', onDprChange);
      } else if (typeof mql.addListener === 'function') {
        mql.addListener(onDprChange);
        removeDprListener = () => mql.removeListener(onDprChange);
      }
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

    bindDprMediaListener();
    window.addEventListener('resize', scheduleSync);
    window.addEventListener(OSMAT_WINDOW_DPI_EVENT, forceResync);
    window.addEventListener(OSMAT_WINDOW_ZOOM_EVENT, forceResync);

    return () => {
      window.cancelAnimationFrame(syncRaf);
      window.clearTimeout(delayedTimer);
      removeDprListener?.();
      removeDprListener = null;
      resizeObserver.disconnect();
      mutationObserver.disconnect();
      bodyObserver.disconnect();
      window.removeEventListener('resize', scheduleSync);
      window.removeEventListener(OSMAT_WINDOW_DPI_EVENT, forceResync);
      window.removeEventListener(OSMAT_WINDOW_ZOOM_EVENT, forceResync);
    };
  }, [layoutKey]);
}
