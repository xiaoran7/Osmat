/**
 * Unit Regression Suite for Zero-Config Runner-Tunneled Remote Control & Device Detail Sheet (`device-detail-and-remote-desktop.test.ts`).
 * Author: Tanner
 */
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import {
  captureRunnerDesktopFrame,
  fetchRemoteRunnerSystemStatus,
  fetchRunnerDesktopScreenInfo,
  focusRunnerDesktopWindow,
  formatStorageBytes,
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
import { buildHostTelemetryTargets } from '../src/components/ContextHostTelemetryCard';
import { DeviceDetailSheet } from '../src/components/DeviceDetailSheet';
import { RemoteDesktopStatusCard, RemoteDesktopTopbar } from '../src/components/RemoteDesktopStageChrome';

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

  it('formats storage bytes cleanly', () => {
    expect(formatStorageBytes(16 * 1024 ** 3)).toBe('16.0 GB');
    expect(formatStorageBytes(1.8 * 1024 ** 4)).toBe('1.8 TB');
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

  it('binds local host strictly by localDirect or exact localRunnerId and disambiguates same-name remote runners', () => {
    // 1. Exact localRunnerId match deduplicates only the matching local runner, while keeping
    //    same-name offline/online remote runners visible with real online status and disambiguators.
    const sameNameTargets = buildHostTelemetryTargets({
      canQueryLocalHost: true,
      isEn: false,
      localHostname: 'DEV-WORKSTATION',
      localRunnerId: 'runner-local-01',
      runners: [
        { id: 'runner-local-01', deviceName: 'DEV-WORKSTATION', online: true },
        { id: 'runner-remote-99', deviceName: 'dev-workstation', online: false },
        { id: 'runner-studio-02', deviceName: 'Studio-Box', online: true },
      ],
      sessions: [
        { runnerId: 'runner-local-01', online: true, executionState: 'running' },
        { runnerId: 'runner-remote-99', online: false, executionState: 'running' },
        { runnerId: 'runner-studio-02', online: true, executionState: 'idle' },
      ],
    });
    expect(sameNameTargets).toHaveLength(3);
    expect(sameNameTargets[0]).toMatchObject({
      deviceKey: 'runner-local-01',
      runnerId: 'runner-local-01',
      isLocalHost: true,
      online: true,
      runningTaskCount: 1,
      disambiguator: '本机',
    });
    expect(sameNameTargets[1]).toMatchObject({
      deviceKey: 'runner-remote-99',
      deviceName: 'dev-workstation',
      runnerId: 'runner-remote-99',
      online: false,
      runningTaskCount: 0,
      disambiguator: 'ote-99',
    });
    expect(sameNameTargets[1]?.isLocalHost).toBeUndefined();
    expect(sameNameTargets[2]).toMatchObject({
      deviceKey: 'runner-studio-02',
      deviceName: 'Studio-Box',
      online: true,
    });
    expect(sameNameTargets[2]?.disambiguator).toBeUndefined();

    // 2. Unbound osmat-runner keeps dedicated local-host target and NEVER collapses same-name remote runners.
    const unboundWithSameName = buildHostTelemetryTargets({
      canQueryLocalHost: true,
      isEn: true,
      localHostname: 'DEV-WORKSTATION',
      localRunnerId: 'runner-local-01',
      runners: [
        { id: 'runner-remote-99', deviceName: 'DEV-WORKSTATION', online: false },
        { id: 'runner-remote-88', deviceName: 'DEV-WORKSTATION', online: true },
      ],
      sessions: [
        { runnerId: 'runner-remote-88', online: true, executionState: 'running' },
      ],
    });
    expect(unboundWithSameName).toHaveLength(3);
    expect(unboundWithSameName[0]).toMatchObject({
      deviceKey: 'local-host',
      deviceName: 'DEV-WORKSTATION',
      isLocalHost: true,
      online: true,
      runningTaskCount: 0,
      disambiguator: 'Local',
    });
    expect(unboundWithSameName[0]?.runnerId).toBeUndefined();
    expect(unboundWithSameName[1]).toMatchObject({
      deviceKey: 'runner-remote-99',
      runnerId: 'runner-remote-99',
      online: false,
      runningTaskCount: 0,
      disambiguator: 'ote-99',
    });
    expect(unboundWithSameName[2]).toMatchObject({
      deviceKey: 'runner-remote-88',
      runnerId: 'runner-remote-88',
      online: true,
      runningTaskCount: 1,
      disambiguator: 'ote-88',
    });

    // 3. Strict localDirect match binds local host even when hostnames differ.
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
    expect(byLocalDirect[0]?.disambiguator).toBeUndefined();
  });

  it('renders offline DeviceDetailSheet with disambiguator, explicit error alert, retry control, and no zero-filled metrics', () => {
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
          deviceKey: 'runner-remote-99',
          deviceName: 'DEV-WORKSTATION',
          disambiguator: 'ote-99',
          runnerId: 'runner-remote-99',
          online: false,
          runningTaskCount: 0,
        },
        remoteDesktop: stubStore,
        isEn: false,
        onClose: () => {},
        onViewTasks: () => {},
        onToast: () => {},
      }),
    );

    expect(html).toContain('DEV-WORKSTATION');
    expect(html).toContain('ote-99');
    expect(html).toContain('role="alert"');
    expect(html).toContain('工作站当前离线');
    expect(html).toContain('重试');
    expect(html).toContain('待采集');
    expect(html).not.toContain('dev-meter');
  });

  it('returns explicit remote /system errors without probing /v1/desktop/system-status and honors AbortSignal', async () => {
    const origFetch = globalThis.fetch;
    const requestedUrls: string[] = [];
    try {
      globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
        const url = String(input);
        requestedUrls.push(url);
        if (init?.signal?.aborted) {
          throw new DOMException('Aborted', 'AbortError');
        }
        return new Response(
          JSON.stringify({ ok: false, error: 'runner_offline', message: 'Runner runner-remote-99 is offline' }),
          { status: 503, headers: { 'Content-Type': 'application/json' } },
        );
      }) as typeof fetch;

      const failed = await fetchRemoteRunnerSystemStatus('runner-remote-99', true);
      expect(failed.ok).toBe(false);
      expect(failed.snapshot).toBeNull();
      expect(failed.error).toContain('Runner runner-remote-99 is offline');
      expect(requestedUrls.some((u) => u.includes('/v1/desktop/system-status'))).toBe(false);

      const ac = new AbortController();
      ac.abort();
      const aborted = await fetchRemoteRunnerSystemStatus('runner-remote-99', false, ac.signal);
      expect(aborted.ok).toBe(false);
      expect(aborted.aborted).toBe(true);
      expect(aborted.snapshot).toBeNull();
    } finally {
      globalThis.fetch = origFetch;
    }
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
