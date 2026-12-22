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
  computeIdleBackoffMs,
  createTouchGestureState,
  finishTouchGesture,
  formatRunnerRemoteBadge,
  mapDomButtonToRunner,
  pruneAndComputeHudFps,
} from '../src/lib/remoteDesktopInput';
import type { RemoteDesktopStore } from '../src/state/useRemoteDesktopStore';
import { buildHostTelemetryTargets } from '../src/components/ContextHostTelemetryCard';
import { DeviceDetailSheet } from '../src/components/DeviceDetailSheet';
import { drawJpegBase64ToCanvas } from '../src/components/RemoteDesktopStage';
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

  it('guards canvas draw against stale slow decodes, closes discarded bitmaps, and rejects corrupt frames', async () => {
    const origCreateImageBitmap = globalThis.createImageBitmap;
    const drawnSources: unknown[] = [];
    let closedCount = 0;
    const ratioProps: Record<string, string> = {};
    const fakeCanvas = {
      width: 0,
      height: 0,
      parentElement: { style: { setProperty: (k: string, v: string) => { ratioProps[k] = v; } } },
      getContext: () => ({
        drawImage: (source: unknown) => {
          drawnSources.push(source);
        },
      }),
    } as unknown as HTMLCanvasElement;

    try {
      let releaseFirst!: () => void;
      const firstGate = new Promise<void>((r) => { releaseFirst = r; });
      let call = 0;
      globalThis.createImageBitmap = (async () => {
        call += 1;
        const id = call;
        if (id === 1) await firstGate;
        if (id === 3) throw new Error('corrupt_jpeg');
        return {
          id,
          width: 640,
          height: 360,
          close: () => { closedCount += 1; },
        } as unknown as ImageBitmap;
      }) as typeof createImageBitmap;

      let latestSeq = 0;
      const seq1 = ++latestSeq;
      const slowFirst = drawJpegBase64ToCanvas(fakeCanvas, btoa('frame1'), () => seq1 === latestSeq);

      const seq2 = ++latestSeq;
      const fastSecond = await drawJpegBase64ToCanvas(fakeCanvas, btoa('frame2'), () => seq2 === latestSeq);
      expect(fastSecond).toBe(true);

      releaseFirst();
      const firstResult = await slowFirst;
      expect(firstResult).toBe(false);
      expect(drawnSources).toHaveLength(1);
      expect((drawnSources[0] as { id: number }).id).toBe(2);
      expect(closedCount).toBe(2);
      expect(ratioProps['--rd-ratio']).toBe(String(640 / 360));

      await expect(drawJpegBase64ToCanvas(fakeCanvas, btoa('corrupt'), () => true)).rejects.toThrow('corrupt_jpeg');
    } finally {
      globalThis.createImageBitmap = origCreateImageBitmap;
    }
  });

  it('backs off static idle polls progressively and reports accurate 0fps HUD when unchanged', () => {
    expect(computeIdleBackoffMs(1)).toBe(340);
    expect(computeIdleBackoffMs(2)).toBe(600);
    expect(computeIdleBackoffMs(3)).toBe(1200);
    expect(computeIdleBackoffMs(4)).toBe(2000);
    expect(computeIdleBackoffMs(10)).toBe(2000);

    let state = pruneAndComputeHudFps([], 1000, true);
    expect(state.fps).toBe(1);
    state = pruneAndComputeHudFps(state.timestamps, 1200, true);
    state = pruneAndComputeHudFps(state.timestamps, 1400, true);
    state = pruneAndComputeHudFps(state.timestamps, 1600, true);
    expect(state.fps).toBe(2);

    // Unchanged polls must not push timestamps and must decay to 0fps after 2000ms.
    state = pruneAndComputeHudFps(state.timestamps, 3700, false);
    expect(state.timestamps).toHaveLength(0);
    expect(state.fps).toBe(0);

    expect(formatRunnerRemoteBadge(28, 0, 'hd', false)).toBe('公网 · 复用 Runner · 高清 · 28ms · 0fps');
    expect(formatRunnerRemoteBadge(28, 0, 'smooth', true)).toBe('Public · Runner Tunnel · Smooth · 28ms · 0fps');
    expect(formatRunnerRemoteBadge(0, 0, 'hd', false)).toBe('公网 · 复用 Runner · 高清');
  });
});
