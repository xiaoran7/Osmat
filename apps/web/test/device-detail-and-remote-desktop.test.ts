/**
 * Unit Regression Suite for Zero-Config Runner-Tunneled Remote Control & Device Detail Sheet (`device-detail-and-remote-desktop.test.ts`).
 * Author: Tanner
 */
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import {
  captureRunnerDesktopFrame,
  fetchRunnerDesktopScreenInfo,
  focusRunnerDesktopWindow,
  formatStorageBytes,
  sendRunnerDesktopInput,
} from '../src/lib/remoteDesktopClient';
import {
  advanceTouchMove,
  clampTrackpadNorm,
  coalesceTouchActions,
  computeContainContentRect,
  createPendingTouchDispatch,
  createTouchGestureState,
  drainPendingTouchActions,
  finishTouchGesture,
  formatRunnerRemoteBadge,
  mapClientToContainNorm,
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

  it('computes object-fit: contain content rect and maps letterboxed/pillarboxed coordinates with zero offset', () => {
    // Letterboxed top/bottom: 16:9 frame inside 400x400 box -> 400x225 centered at top + 87.5
    const letterbox = computeContainContentRect({ left: 100, top: 50, width: 400, height: 400 }, 1920, 1080);
    expect(letterbox).not.toBeNull();
    expect(letterbox!.left).toBeCloseTo(100, 5);
    expect(letterbox!.top).toBeCloseTo(137.5, 5);
    expect(letterbox!.width).toBeCloseTo(400, 5);
    expect(letterbox!.height).toBeCloseTo(225, 5);

    const topQuarter = mapClientToContainNorm(200, 137.5 + 225 * 0.25, { left: 100, top: 50, width: 400, height: 400 }, 1920, 1080);
    expect(topQuarter).not.toBeNull();
    expect(topQuarter!.x).toBeCloseTo(0.25, 5);
    expect(topQuarter!.y).toBeCloseTo(0.25, 5);

    // Points inside top letterbox bar clamp to y = 0
    const clampedTop = mapClientToContainNorm(300, 60, { left: 100, top: 50, width: 400, height: 400 }, 1920, 1080);
    expect(clampedTop).toEqual({ x: 0.5, y: 0 });

    // Pillarboxed left/right: 16:9 frame inside 800x300 box -> 533.333x300 centered at left + 133.333
    const pillarbox = computeContainContentRect({ left: 0, top: 0, width: 800, height: 300 }, 1920, 1080);
    expect(pillarbox).not.toBeNull();
    expect(pillarbox!.left).toBeCloseTo((800 - 300 * (16 / 9)) / 2, 5);
    expect(pillarbox!.top).toBe(0);
    expect(pillarbox!.height).toBe(300);

    const leftEdge = mapClientToContainNorm(pillarbox!.left, 150, { left: 0, top: 0, width: 800, height: 300 }, 1920, 1080);
    expect(leftEdge!.x).toBeCloseTo(0, 5);
    expect(leftEdge!.y).toBeCloseTo(0.5, 5);

    // Uninitialized canvas dimensions fall back to element rect; zero box returns null
    const fallback = computeContainContentRect({ left: 10, top: 20, width: 320, height: 180 }, 0, 0);
    expect(fallback).toEqual({ left: 10, top: 20, width: 320, height: 180 });
    expect(computeContainContentRect({ left: 0, top: 0, width: 0, height: 180 }, 1920, 1080)).toBeNull();
  });

  it('coalesces throttled touch scroll deltas without dropping intermediate travel', () => {
    const st = createTouchGestureState(180, 400);
    const pending = createPendingTouchDispatch();
    const dispatched: number[] = [];

    // 20 rapid steps of -10px each -> expected total deltaY = -500
    let y = 400;
    for (let i = 0; i < 20; i += 1) {
      y -= 10;
      const { actions } = advanceTouchMove(st, 180, y, 'scroll', { x: 0.5, y: 0.5 }, { width: 360, height: 240 });
      expect(coalesceTouchActions(pending, actions)).toHaveLength(0);
      // Simulate 55ms throttle gate flushing every 4th step
      if (i % 4 === 0) {
        for (const act of drainPendingTouchActions(pending, { clientX: st.startX, clientY: st.startY })) {
          if (act.kind === 'scroll') dispatched.push(act.deltaY);
        }
      }
    }
    // Trailing flush on touchend
    for (const act of drainPendingTouchActions(pending, { clientX: st.startX, clientY: st.startY })) {
      if (act.kind === 'scroll') dispatched.push(act.deltaY);
    }

    const totalY = dispatched.reduce((sum, v) => sum + v, 0);
    expect(totalY).toBe(-500);
    // Buffer is cleared after drain
    expect(drainPendingTouchActions(pending, { clientX: 180, clientY: 400 })).toHaveLength(0);
  });

  it('retains and flushes trailing trackpad move to eliminate cursor misalignment on touchend', () => {
    const st = createTouchGestureState(100, 200);
    const pending = createPendingTouchDispatch();
    let trackpadNorm = { x: 0.5, y: 0.5 };
    let lastDispatched = { ...trackpadNorm };

    let x = 100;
    let y = 200;
    for (let i = 0; i < 10; i += 1) {
      x += 12;
      y -= 4;
      const { actions, nextTrackpadNorm } = advanceTouchMove(
        st,
        x,
        y,
        'trackpad',
        trackpadNorm,
        { width: 360, height: 202.5 },
      );
      trackpadNorm = nextTrackpadNorm;
      expect(coalesceTouchActions(pending, actions)).toHaveLength(0);
      // Throttle drops intermediate sends except step 0 and 4
      if (i === 0 || i === 4) {
        const flushed = drainPendingTouchActions(pending, { clientX: st.startX, clientY: st.startY });
        for (const act of flushed) {
          if (act.kind === 'mouse_norm') lastDispatched = { x: act.x, y: act.y };
        }
      }
    }

    // Before trailing flush, remote cursor lags behind visual trackpad dot
    expect(Math.abs(trackpadNorm.x - lastDispatched.x) * 1920).toBeGreaterThan(100);

    // Trailing flush on touchend syncs remote cursor to exact visual dot before finishTouchGesture
    const trailing = drainPendingTouchActions(pending, { clientX: st.startX, clientY: st.startY });
    expect(trailing).toHaveLength(1);
    expect(trailing[0]).toMatchObject({ kind: 'mouse_norm', phase: 'move', x: trackpadNorm.x, y: trackpadNorm.y });
    if (trailing[0]?.kind === 'mouse_norm') {
      lastDispatched = { x: trailing[0].x, y: trailing[0].y };
    }
    expect(Math.abs(trackpadNorm.x - lastDispatched.x) * 1920).toBe(0);
    expect(Math.abs(trackpadNorm.y - lastDispatched.y) * 1080).toBe(0);
    expect(finishTouchGesture(st, x, y, 'trackpad', trackpadNorm, false)).toHaveLength(0);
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
