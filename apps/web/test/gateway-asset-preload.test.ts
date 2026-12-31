/**
 * Unit Tests for Gateway Cold-Boot Asset & Preload Diet (`gateway-asset-preload.test.ts`).
 * Covers single-icon consolidation, system-first gateway font gating, and interaction-deferred idle preloads.
 * Author: Tanner
 */
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { BrandLogo } from '../src/components/BrandLogo';
import { getAgentBrandMeta } from '../src/lib/agenthubSessionTree';
import { shouldLoadRemoteWebFonts } from '../src/lib/platformGateway';
import { intentPreloadHandlers, resetViewPreloaderForTest, scheduleIdlePreloads } from '../src/utils/viewPreloader';

const WEB_ROOT = resolve(import.meta.dirname, '..');
const PUBLIC_DIR = resolve(WEB_ROOT, 'public');

describe('Gateway cold-boot asset and preload diet', () => {
  afterEach(() => {
    resetViewPreloaderForTest();
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('declares separate any and maskable icons (including 512x512) in manifest.webmanifest and aligns index.html and sw.js icons with public assets', () => {
    const manifest = JSON.parse(readFileSync(resolve(PUBLIC_DIR, 'manifest.webmanifest'), 'utf8')) as {
      icons?: Array<{ src?: string; sizes?: string; type?: string; purpose?: string }>;
    };
    const icons = manifest.icons ?? [];
    expect(icons).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ src: '/icons/osma-icon-64.png', sizes: '64x64', type: 'image/png', purpose: 'any' }),
        expect.objectContaining({ src: '/icons/osma-icon-128.png', sizes: '128x128', type: 'image/png', purpose: 'any' }),
        expect.objectContaining({ src: '/icons/osma-icon-128.png', sizes: '128x128', type: 'image/png', purpose: 'maskable' }),
        expect.objectContaining({ src: '/icons/osma-icon-192.png', sizes: '192x192', type: 'image/png', purpose: 'any' }),
        expect.objectContaining({ src: '/icons/osma-icon-192.png', sizes: '192x192', type: 'image/png', purpose: 'maskable' }),
        expect.objectContaining({ src: '/icons/osma-icon-512.png', sizes: '512x512', type: 'image/png', purpose: 'any' }),
        expect.objectContaining({ src: '/icons/osma-icon-512.png', sizes: '512x512', type: 'image/png', purpose: 'maskable' }),
      ]),
    );
    for (const icon of icons) {
      expect(icon.purpose).not.toBe('any maskable');
      expect(['any', 'maskable']).toContain(icon.purpose);
      expect(icon.src).toMatch(/^\/icons\/.+\.png$/);
      expect(existsSync(resolve(PUBLIC_DIR, icon.src!.replace(/^\//, '')))).toBe(true);
    }

    const icon512 = readFileSync(resolve(PUBLIC_DIR, 'icons/osma-icon-512.png'));
    expect(icon512.subarray(0, 8)).toEqual(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
    expect(icon512.readUInt32BE(16)).toBe(512);
    expect(icon512.readUInt32BE(20)).toBe(512);

    const indexHtml = readFileSync(resolve(WEB_ROOT, 'index.html'), 'utf8');
    expect(indexHtml).toContain('<link rel="icon" type="image/png" sizes="64x64" href="./icons/osma-icon-64.png" />');
    expect(indexHtml).not.toContain('rel="icon" type="image/png" sizes="128x128"');

    const swSource = readFileSync(resolve(PUBLIC_DIR, 'sw.js'), 'utf8');
    expect(swSource).toContain("icon: '/icons/osma-icon-192.png'");
    expect(swSource).toContain("badge: '/icons/osma-icon-64.png'");
  });

  it('uses one shared osma-icon-128.png asset across BrandLogo sizes and agenthubSessionTree', () => {
    vi.stubEnv('VITE_OSMAT_PLATFORM_MODE', '');
    expect(renderToStaticMarkup(createElement(BrandLogo, { size: 50, variant: 'badge' }))).toContain('src="./icons/osma-icon-128.png"');
    expect(renderToStaticMarkup(createElement(BrandLogo, { size: 28, variant: 'mark' }))).toContain('src="./icons/osma-icon-128.png"');
    expect(getAgentBrandMeta('osmat').iconSrc).toBe('./icons/osma-icon-128.png');

    vi.stubEnv('VITE_OSMAT_PLATFORM_MODE', 'gateway');
    expect(renderToStaticMarkup(createElement(BrandLogo, { size: 46, variant: 'badge' }))).toContain('src="/icons/osma-icon-128.png"');
    expect(renderToStaticMarkup(createElement(BrandLogo, { size: 26, variant: 'mark' }))).toContain('src="/icons/osma-icon-128.png"');
    expect(getAgentBrandMeta('osmat').iconSrc).toBe('/icons/osma-icon-128.png');
  });

  it('disables remote Google Fonts in gateway mode by default while supporting explicit opt-in and non-gateway builds', () => {
    vi.stubGlobal('document', {});
    vi.stubGlobal('navigator', { onLine: true });
    vi.stubGlobal('window', { location: { protocol: 'https:' } });

    vi.stubEnv('VITE_OSMAT_PLATFORM_MODE', 'gateway');
    vi.stubEnv('VITE_OSMAT_REMOTE_FONTS', '');
    expect(shouldLoadRemoteWebFonts()).toBe(false);

    vi.stubEnv('VITE_OSMAT_REMOTE_FONTS', 'true');
    expect(shouldLoadRemoteWebFonts()).toBe(true);

    vi.stubEnv('VITE_OSMAT_PLATFORM_MODE', '');
    vi.stubEnv('VITE_OSMAT_REMOTE_FONTS', '');
    expect(shouldLoadRemoteWebFonts()).toBe(true);

    vi.stubGlobal('window', { location: { protocol: 'http:' }, __TAURI_INTERNALS__: { invoke: vi.fn() } });
    expect(shouldLoadRemoteWebFonts()).toBe(false);

    vi.stubGlobal('window', { location: { protocol: 'https:' }, OsmatAndroidBridge: {} });
    expect(shouldLoadRemoteWebFonts()).toBe(false);
  });

  it('defers speculative idle preloads until first user interaction in gateway mode while keeping intentPreloadHandlers immediate', () => {
    const listeners = new Map<string, Set<() => void>>();
    const setTimeoutSpy = vi.fn(() => 101);
    const clearTimeoutSpy = vi.fn();

    vi.stubGlobal('navigator', { connection: { saveData: false, effectiveType: '4g' } });
    vi.stubGlobal('window', {
      setTimeout: setTimeoutSpy,
      clearTimeout: clearTimeoutSpy,
      addEventListener: (event: string, fn: () => void) => {
        const set = listeners.get(event) ?? new Set();
        set.add(fn);
        listeners.set(event, set);
      },
      removeEventListener: (event: string, fn: () => void) => {
        listeners.get(event)?.delete(fn);
      },
    });

    vi.stubEnv('VITE_OSMAT_PLATFORM_MODE', 'gateway');
    const cancelGateway = scheduleIdlePreloads({ magpieEnabled: true });
    expect(setTimeoutSpy).not.toHaveBeenCalled();
    expect(listeners.get('pointerdown')?.size).toBe(1);
    expect(listeners.get('keydown')?.size).toBe(1);
    expect(listeners.get('touchstart')?.size).toBe(1);

    // First interaction triggers staggered timers and cleans up remaining listeners
    const firstHandler = Array.from(listeners.get('pointerdown') ?? [])[0];
    firstHandler?.();
    expect(setTimeoutSpy).toHaveBeenCalledTimes(3);
    expect(listeners.get('pointerdown')?.size).toBe(0);
    expect(listeners.get('keydown')?.size).toBe(0);
    expect(listeners.get('touchstart')?.size).toBe(0);

    cancelGateway();
    expect(clearTimeoutSpy).toHaveBeenCalledTimes(3);

    // Non-gateway mode still schedules idle preloads immediately
    setTimeoutSpy.mockClear();
    vi.stubEnv('VITE_OSMAT_PLATFORM_MODE', '');
    const cancelLocal = scheduleIdlePreloads();
    expect(setTimeoutSpy).toHaveBeenCalledTimes(3);
    cancelLocal();

    // Hover/focus intent preloading still warms immediately
    const loader = vi.fn(() => Promise.resolve());
    const handlers = intentPreloadHandlers(loader);
    handlers.onPointerEnter();
    handlers.onFocus();
    expect(loader).toHaveBeenCalledTimes(1);
  });
});
