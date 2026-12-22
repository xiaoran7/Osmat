/**
 * Unit Regression Suite for Zero-Config Runner-Tunneled Remote Control & Device Detail Sheet (`device-detail-and-remote-desktop.test.ts`).
 * Author: Tanner
 */
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import {
  captureRunnerDesktopFrame,
  DEFAULT_TELEMETRY_STALE_AFTER_MS,
  fetchLocalDesktopSystemStatus,
  fetchRemoteRunnerSystemStatus,
  fetchRunnerDesktopScreenInfo,
  focusRunnerDesktopWindow,
  formatSampledAtLabel,
  formatStorageBytes,
  getTelemetryFreshness,
  normalizeDeviceSystemSnapshot,
  sendRunnerDesktopInput,
} from '../src/lib/remoteDesktopClient';
import {
  advanceTouchMove,
  clampTrackpadNorm,
  createTouchGestureState,
  finishTouchGesture,
  formatRunnerRemoteBadge,
  mapDomButtonToRunner,
} from '../src/lib/remoteDesktopInput';
import type { RemoteDesktopStore } from '../src/state/useRemoteDesktopStore';
import { buildHostTelemetryTargets, ContextHostTelemetryCard } from '../src/components/ContextHostTelemetryCard';
import { DeviceDetailSheet } from '../src/components/DeviceDetailSheet';
import { RemoteDesktopStatusCard, RemoteDesktopTopbar } from '../src/components/RemoteDesktopStageChrome';
import type { DeviceSystemSnapshot } from '@osmat/protocol';
import type { OsmatProductStore } from '../src/types/product';

describe('Zero-Config Runner-Tunneled Remote Control & Device Detail Sheet', () => {
  it('requires affirmative focus and input acknowledgements', async () => {
    const original = globalThis.fetch;
    try {
      for (const body of [{ ok: true }, { ok: true, dispatched: false, focused: false }, { ok: true, applied: 'false' }]) {
        globalThis.fetch = async () => Response.json(body);
        expect((await focusRunnerDesktopWindow('pc', 123)).ok).toBe(false);
        expect((await sendRunnerDesktopInput('pc', { kind: 'text', hwnd: 123, text: '测试' })).ok).toBe(false);
      }
      globalThis.fetch = async () => Response.json({ ok: false, error: 'window_not_focused' }, { status: 502 });
      expect((await sendRunnerDesktopInput('pc', { kind: 'key', key: 'Enter', hwnd: 123 })).error).toContain('未在前台');
    } finally {
      globalThis.fetch = original;
    }
  });

  it('formats storage bytes cleanly and distinguishes unknown null/undefined from genuine 0 B', () => {
    expect(formatStorageBytes(16 * 1024 ** 3)).toBe('16.0 GB');
    expect(formatStorageBytes(1.8 * 1024 ** 4)).toBe('1.8 TB');
    expect(formatStorageBytes(0)).toBe('0 B');
    expect(formatStorageBytes(512)).toBe('512 B');
    expect(formatStorageBytes(null)).toBe('--');
    expect(formatStorageBytes(undefined)).toBe('--');
    expect(formatStorageBytes(Number.NaN)).toBe('--');
    expect(formatStorageBytes(-10)).toBe('--');
  });

  it('normalizes legacy osmat-runner payloads, preserves genuine 0 B free when totalBytes > 0, and computes freshness', async () => {
    const legacyFailedDisk = normalizeDeviceSystemSnapshot({
      ok: true,
      hostname: 'Legacy-PC',
      osName: 'Windows',
      osVersion: '10.0.22631',
      arch: 'x64',
      cpu: { model: 'Intel Core i7', logicalCores: 8, usagePct: 24.5 },
      memory: { totalBytes: 16 * 1024 ** 3, availableBytes: 8 * 1024 ** 3, usedBytes: 8 * 1024 ** 3, usedPct: 50 },
      disk: { mount: 'C:\\', totalBytes: 0, freeBytes: 0, usedBytes: 0, usedPct: 0 },
      sampledAt: '2026-12-22T08:00:00Z',
    });
    expect(legacyFailedDisk).not.toBeNull();
    expect(legacyFailedDisk?.source).toBe('agenthub-runner');
    expect(legacyFailedDisk?.cpu.usagePct).toBe(24.5);
    expect(legacyFailedDisk?.memory.totalBytes).toBe(16 * 1024 ** 3);
    expect(legacyFailedDisk?.disk).toEqual({
      mount: 'C:\\',
      totalBytes: null,
      freeBytes: null,
      usedBytes: null,
      usedPct: null,
    });

    const fullDisk = normalizeDeviceSystemSnapshot({
      ok: true,
      source: 'osmat-win-driver',
      hostname: 'Full-Disk-PC',
      osName: 'Windows',
      osVersion: '10.0.26100',
      arch: 'x64',
      cpu: { model: 'Ryzen 9', logicalCores: 16, usagePct: 0 },
      memory: { totalBytes: 32 * 1024 ** 3, availableBytes: 0, usedBytes: 32 * 1024 ** 3, usedPct: 100 },
      disk: { mount: 'C:\\', totalBytes: 512 * 1024 ** 3, freeBytes: 0, usedBytes: 512 * 1024 ** 3, usedPct: 100 },
      sampledAt: '2026-12-22T08:00:00Z',
      cached: true,
      staleAfterMs: 10_000,
    });
    expect(fullDisk?.cpu.usagePct).toBe(0);
    expect(fullDisk?.disk.freeBytes).toBe(0);
    expect(formatStorageBytes(fullDisk?.disk.freeBytes)).toBe('0 B');
    expect(fullDisk?.disk.usedPct).toBe(100);

    const fresh = getTelemetryFreshness(fullDisk!, Date.parse('2026-12-22T08:00:05Z'));
    expect(fresh.isStale).toBe(false);
    expect(fresh.cached).toBe(true);
    expect(fresh.ageMs).toBe(5_000);
    const stale = getTelemetryFreshness(fullDisk!, Date.parse('2026-12-22T08:00:15Z'));
    expect(stale.isStale).toBe(true);
    expect(stale.staleAfterMs).toBe(10_000);
    expect(formatSampledAtLabel('2026-12-22T08:00:00Z')).toMatch(/^\d{2}:\d{2}:\d{2}$/);
    expect(formatSampledAtLabel('')).toBe('--');

    const defaultFreshness = getTelemetryFreshness(
      { sampledAt: '2026-12-22T08:00:00Z' },
      Date.parse('2026-12-22T08:00:00Z') + DEFAULT_TELEMETRY_STALE_AFTER_MS,
    );
    expect(defaultFreshness.isStale).toBe(true);

    // Fetch helpers normalize payloads automatically.
    const origFetch = globalThis.fetch;
    try {
      globalThis.fetch = (async () =>
        Response.json({
          ok: true,
          source: 'osmat-node',
          hostname: 'local-box',
          osName: 'Linux',
          osVersion: '6.18',
          arch: 'x64',
          cpu: { model: 'Test', logicalCores: 4, usagePct: null },
          memory: { totalBytes: 8 * 1024 ** 3, availableBytes: 4 * 1024 ** 3, usedBytes: 4 * 1024 ** 3, usedPct: 50 },
          disk: { mount: '/', totalBytes: 0, freeBytes: 0, usedBytes: 0, usedPct: 0 },
          sampledAt: '2026-12-22T08:00:00Z',
        })) as typeof fetch;
      const localRes = await fetchLocalDesktopSystemStatus(true);
      expect(localRes.ok).toBe(true);
      expect(localRes.snapshot?.cpu.usagePct).toBeNull();
      expect(localRes.snapshot?.disk.totalBytes).toBeNull();

      const remoteRes = await fetchRemoteRunnerSystemStatus('dev-1', false);
      expect(remoteRes.ok).toBe(true);
      expect(remoteRes.snapshot?.disk.freeBytes).toBeNull();
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  it('renders partial probe failures as unavailable instead of 0%/0 B and shows source, sampledAt, and stale badge in both UI surfaces', () => {
    const partialStaleSnap: DeviceSystemSnapshot = {
      ok: true,
      source: 'osmat-win-driver',
      hostname: 'workstation-1',
      osName: 'Windows',
      osVersion: '10.0.26100',
      arch: 'x64',
      activityState: 'active',
      idleSeconds: 5,
      power: { source: 'ac', batteryPct: null, charging: null },
      cpu: { model: 'AMD Ryzen 9', logicalCores: 16, usagePct: 37 },
      memory: {
        totalBytes: 32 * 1024 ** 3,
        availableBytes: 16 * 1024 ** 3,
        usedBytes: 16 * 1024 ** 3,
        usedPct: 50,
      },
      disk: {
        mount: 'C:\\',
        totalBytes: null,
        freeBytes: null,
        usedBytes: null,
        usedPct: null,
      },
      version: { component: 'osmat-desktop', currentVersion: '2.10.5', latestVersion: null, upToDate: null },
      sampledAt: '2026-12-22T08:00:00Z',
      cached: true,
      staleAfterMs: 15_000,
    };
    const nowAfterTtl = Date.parse('2026-12-22T08:01:00Z');
    const stubStore: RemoteDesktopStore = {
      detailTarget: null,
      activeDesktopTarget: null,
      openDeviceDetail: () => {},
      closeDeviceDetail: () => {},
      openRemoteDesktop: () => {},
      closeRemoteDesktop: () => {},
    };

    const detailHtml = renderToStaticMarkup(
      createElement(DeviceDetailSheet, {
        target: {
          deviceKey: 'dev-1',
          deviceName: 'workstation-1',
          runnerId: 'dev-1',
          online: true,
          runningTaskCount: 1,
        },
        remoteDesktop: stubStore,
        isEn: false,
        onClose: () => {},
        onViewTasks: () => {},
        onToast: () => {},
        initialSnapshot: partialStaleSnap,
        nowMs: nowAfterTtl,
      }),
    );

    expect(detailHtml).toContain('37%');
    expect(detailHtml).toContain('16.0 GB');
    expect(detailHtml).toContain('磁盘指标暂不可用');
    expect(detailHtml).not.toContain('0 B');
    expect(detailHtml).toContain('osmat-win-driver');
    expect(detailHtml).toContain('dateTime="2026-12-22T08:00:00Z"');
    expect(detailHtml).toContain('已过期');
    expect(detailHtml).toContain('缓存');

    const minimalProductStore = {
      connectionMode: 'local-desktop',
      hostCapabilities: { platform: 'windows' },
      pushToast: () => {},
      setSettingsOpen: () => {},
      openContextSidebar: () => {},
    } as unknown as OsmatProductStore;

    const cardHtml = renderToStaticMarkup(
      createElement(ContextHostTelemetryCard, {
        store: minimalProductStore,
        remoteDesktop: stubStore,
        initialSnapshot: partialStaleSnap,
        nowMs: nowAfterTtl,
      }),
    );

    expect(cardHtml).toContain('37%');
    expect(cardHtml).toContain('16.0 GB / 32.0 GB (50%)');
    expect(cardHtml).toContain('暂不可用');
    expect(cardHtml).not.toContain('0 B');
    expect(cardHtml).toContain('osmat-win-driver');
    expect(cardHtml).toContain('dateTime="2026-12-22T08:00:00Z"');
    expect(cardHtml).toContain('已过期');
  });

  it('renders DeviceDetailSheet with native light-dismiss dialog, zero Tailnet/OpenUU forms, and Runner auth status', () => {
    const stubStore: RemoteDesktopStore = {
      detailTarget: null,
      activeDesktopTarget: null,
      openDeviceDetail: () => {},
      closeDeviceDetail: () => {},
      openRemoteDesktop: () => {},
      closeRemoteDesktop: () => {},
    };

    const html = renderToStaticMarkup(
      createElement(DeviceDetailSheet, {
        target: {
          deviceKey: 'dev-1',
          deviceName: 'demo-pc',
          runnerId: 'dev-1',
          online: true,
          runningTaskCount: 2,
        },
        remoteDesktop: stubStore,
        isEn: false,
        onClose: () => {},
        onViewTasks: () => {},
        onToast: () => {},
      }),
    );

    expect(html).toContain('closedby="any"');
    expect(html).toContain('demo-pc');
    expect(html).toContain('查看任务');
    expect(html).toContain('远程操控');
    expect(html).toContain('公网直连 · 复用 Runner 认证');
    expect(html).not.toContain('Tailnet');
    expect(html).not.toContain('OpenUU');
    expect(html).not.toContain('远控双路由');
    expect(html).not.toContain('Telegram');
    expect(html).toContain('待采集');
    expect(html).not.toContain('已是最新版本');
  });

  it('renders zero-config RemoteDesktopStatusCard & Topbar with no device code, PIN, or Tailnet controls', () => {
    const statusHtml = renderToStaticMarkup(
      createElement(RemoteDesktopStatusCard, {
        deviceName: 'demo-pc',
        connecting: true,
        statusText: '正在复用 osmat-runner 公网通道连接桌面…',
        errorText: '',
        isEn: false,
        onRetry: () => {},
        onClose: () => {},
      }),
    );
    expect(statusHtml).toContain('demo-pc');
    expect(statusHtml).toContain('osmat-runner');
    expect(statusHtml).not.toContain('Tailnet');
    expect(statusHtml).not.toContain('9 位设备码');
    expect(statusHtml).not.toContain('访问密码');
    expect(statusHtml).not.toContain('<input');

    const topbarHtml = renderToStaticMarkup(
      createElement(RemoteDesktopTopbar, {
        activeTitle: 'demo-pc · 整屏桌面',
        linkBadgeText: formatRunnerRemoteBadge(92, 6, 'hd', false),
        connected: true,
        isMobile: false,
        quality: 'hd',
        isEn: false,
        onToggleWindows: () => {},
        onFullScreen: () => {},
        onToggleQuality: () => {},
        onSendShortcut: () => {},
        onSyncClipboard: () => {},
        onClose: () => {},
      }),
    );
    expect(topbarHtml).toContain('公网 · 复用 Runner · 高清 · 92ms · 6fps');
    expect(topbarHtml).not.toContain('Tailnet');
  });

  it('maps DOM mouse buttons, clamps normalized trackpad coordinates, and handles direct touch drag lifecycle', () => {
    expect(mapDomButtonToRunner(0)).toBe('left');
    expect(mapDomButtonToRunner(2)).toBe('right');
    expect(mapDomButtonToRunner(1)).toBe('middle');

    const moved = clampTrackpadNorm({ x: 0.5, y: 0.5 }, 100, -400, { width: 400, height: 300 }, 1.5);
    expect(moved.x).toBeGreaterThan(0.5);
    expect(moved.x).toBeLessThanOrEqual(1);
    expect(moved.y).toBe(0);

    const st = createTouchGestureState(50, 50);
    const step1 = advanceTouchMove(st, 52, 52, 'direct', { x: 0.5, y: 0.5 }, { width: 400, height: 300 });
    expect(step1.actions).toHaveLength(0);
    const step2 = advanceTouchMove(st, 80, 90, 'direct', { x: 0.5, y: 0.5 }, { width: 400, height: 300 });
    expect(step2.actions.map((a) => a.kind === 'mouse_client' && a.phase)).toEqual(['down', 'move']);
    const endActions = finishTouchGesture(st, 80, 90, 'direct', { x: 0.5, y: 0.5 }, true);
    expect(endActions).toHaveLength(1);
    expect(endActions[0]?.kind === 'mouse_client' ? endActions[0].phase : '').toBe('up');
  });

  it('deduplicates local PC against same-hostname online runner while preserving distinct remote workstations', () => {
    const deduped = buildHostTelemetryTargets({
      canQueryLocalHost: true,
      isEn: false,
      localHostname: 'Demo-Workstation',
      runners: [
        { id: 'r-local', deviceName: 'demo-workstation', online: true },
        { id: 'r-studio', deviceName: 'Studio-Box', online: true },
      ],
      sessions: [
        { runnerId: 'r-local', online: true, executionState: 'running' },
        { runnerId: 'r-studio', online: true, executionState: 'idle' },
      ],
    });
    expect(deduped).toHaveLength(2);
    expect(deduped[0]).toMatchObject({
      deviceKey: 'r-local',
      runnerId: 'r-local',
      isLocalHost: true,
      runningTaskCount: 1,
    });
    expect(deduped[1]).toMatchObject({
      deviceKey: 'r-studio',
      deviceName: 'Studio-Box',
    });
    expect(deduped[1]?.isLocalHost).toBeUndefined();

    const byLocalDirect = buildHostTelemetryTargets({
      canQueryLocalHost: true,
      isEn: false,
      localHostname: 'LOCAL-PC',
      runners: [{ id: 'dev_68f670', deviceName: 'demo-pc', online: true, localDirect: true }],
      sessions: [],
    });
    expect(byLocalDirect).toHaveLength(1);
    expect(byLocalDirect[0]).toMatchObject({
      deviceKey: 'dev_68f670',
      deviceName: 'demo-pc',
      runnerId: 'dev_68f670',
      isLocalHost: true,
    });
  });

  it('parses exact host_desktop_win.rs wire contract (data_b64, scaled_width, virtual_x, dispatched)', async () => {
    const origFetch = globalThis.fetch;
    try {
      globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
        const req = JSON.parse(String(init?.body ?? '{}')) as { action?: string };
        if (req.action === 'screen_info') {
          return new Response(
            JSON.stringify({ ok: true, width: 1920, height: 1080, virtual_x: 0, virtual_y: -280, os: 'windows' }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          );
        }
        if (req.action === 'capture') {
          return new Response(
            JSON.stringify({
              ok: true,
              unchanged: false,
              mime: 'image/jpeg',
              data_b64: '/9j/4AAQSkZJRg==',
              hash: 'deadbeef',
              width: 1920,
              height: 1080,
              scaled_width: 960,
              scaled_height: 540,
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          );
        }
        return new Response(JSON.stringify({ ok: true, dispatched: true }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }) as typeof fetch;

      const info = await fetchRunnerDesktopScreenInfo('dev_1');
      expect(info.ok).toBe(true);
      expect(info.data).toMatchObject({ width: 1920, height: 1080, virtualLeft: 0, virtualTop: -280, os: 'windows' });

      const frame = await captureRunnerDesktopFrame('dev_1', { maxWidth: 960, quality: 60 });
      expect(frame.ok).toBe(true);
      expect(frame.data).toMatchObject({
        width: 1920,
        height: 1080,
        captureWidth: 960,
        captureHeight: 540,
        hash: 'deadbeef',
        unchanged: false,
        jpegBase64: '/9j/4AAQSkZJRg==',
      });

      const inp = await sendRunnerDesktopInput('dev_1', { kind: 'click', x: 0.5, y: 0.5, button: 'left' });
      expect(inp.ok).toBe(true);
      expect(inp.data?.applied).toBe(true);
    } finally {
      globalThis.fetch = origFetch;
    }
  });
});
