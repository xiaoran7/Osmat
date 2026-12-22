/**
 * Unit Regression Suite for Zero-Config Runner-Tunneled Remote Control & Device Detail Sheet (`device-detail-and-remote-desktop.test.ts`).
 * Author: Tanner
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import {
  captureRunnerDesktopFrame,
  fetchLocalDesktopSystemStatus,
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
import { resolveLiveDeviceDetailTarget } from '../src/components/RemoteDesktopOverlayHost';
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

  it('forwards composed AbortSignal with 10s timeout on telemetry fetches and distinguishes caller abort vs timeout (S6)', async () => {
    const origFetch = globalThis.fetch;
    try {
      const seenSignals: Array<AbortSignal | undefined> = [];
      globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
        const sig = init?.signal ?? undefined;
        seenSignals.push(sig);
        return await new Promise<Response>((_resolve, reject) => {
          sig?.addEventListener('abort', () => {
            reject(sig.reason ?? new DOMException('Aborted', 'AbortError'));
          });
        });
      }) as typeof fetch;

      // 1. Caller abort on close/switch cancels local & remote fetches cleanly with aborted=true.
      const localCtrl = new AbortController();
      const localPending = fetchLocalDesktopSystemStatus(false, localCtrl.signal);
      localCtrl.abort();
      const localRes = await localPending;
      expect(seenSignals[0]).toBeInstanceOf(AbortSignal);
      expect(seenSignals[0]?.aborted).toBe(true);
      expect(localRes).toEqual({ ok: false, snapshot: null, aborted: true });

      const remoteCtrl = new AbortController();
      const remotePending = fetchRemoteRunnerSystemStatus('dev-1', true, remoteCtrl.signal);
      remoteCtrl.abort();
      const remoteRes = await remotePending;
      expect(seenSignals[1]).toBeInstanceOf(AbortSignal);
      expect(seenSignals[1]?.aborted).toBe(true);
      expect(remoteRes).toEqual({ ok: false, snapshot: null, aborted: true });

      // 2. Hung probe applies 10_000ms AbortSignal.timeout and returns timedOut=true with diagnostic error.
      const origTimeout = AbortSignal.timeout.bind(AbortSignal);
      const timeoutSpy = vi.spyOn(AbortSignal, 'timeout').mockImplementation((ms: number) => {
        expect(ms).toBe(10_000);
        return origTimeout(30);
      });
      try {
        const hungRes = await fetchRemoteRunnerSystemStatus('dev-hung', false);
        expect(timeoutSpy).toHaveBeenCalledWith(10_000);
        expect(seenSignals[2]).toBeInstanceOf(AbortSignal);
        expect(seenSignals[2]?.aborted).toBe(true);
        expect(hungRes.ok).toBe(false);
        expect(hungRes.timedOut).toBe(true);
        expect(hungRes.aborted).toBeUndefined();
        expect(hungRes.error).toContain('超时');
      } finally {
        timeoutSpy.mockRestore();
      }
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  it('syncs live runner online state and runningTaskCount for DeviceDetailSheet without mutating unchanged targets', () => {
    const baseTarget = {
      deviceKey: 'dev-remote',
      deviceName: 'Studio-PC',
      runnerId: 'dev-remote',
      online: true,
      runningTaskCount: 1,
    };

    const unchanged = resolveLiveDeviceDetailTarget(baseTarget, {
      runners: [{ id: 'dev-remote', deviceName: 'Studio-PC', online: true } as never],
      sessions: [{ runnerId: 'dev-remote', online: true, executionState: 'running' } as never],
    });
    expect(unchanged).toBe(baseTarget);

    // Offline transition updates online=false and runningTaskCount=0.
    const wentOffline = resolveLiveDeviceDetailTarget(baseTarget, {
      runners: [{ id: 'dev-remote', deviceName: 'Studio-PC', online: false } as never],
      sessions: [{ runnerId: 'dev-remote', online: false, executionState: 'idle' } as never],
    });
    expect(wentOffline).toMatchObject({ deviceKey: 'dev-remote', online: false, runningTaskCount: 0 });

    // Recovery back online updates online=true and latest runningTaskCount=2.
    const backOnline = resolveLiveDeviceDetailTarget(wentOffline, {
      runners: [{ id: 'dev-remote', deviceName: 'Studio-PC', online: true } as never],
      sessions: [
        { runnerId: 'dev-remote', online: true, executionState: 'running' } as never,
        { runnerId: 'dev-remote', online: true, executionState: 'running' } as never,
      ],
    });
    expect(backOnline).toMatchObject({ deviceKey: 'dev-remote', online: true, runningTaskCount: 2 });
  });

  it('renders clear offline and unbound-runner diagnostics with manual Retry instead of misleading upgrade prompt', () => {
    const stubStore: RemoteDesktopStore = {
      detailTarget: null,
      activeDesktopTarget: null,
      openDeviceDetail: () => {},
      closeDeviceDetail: () => {},
      openRemoteDesktop: () => {},
      closeRemoteDesktop: () => {},
    };

    const offlineHtml = renderToStaticMarkup(
      createElement(DeviceDetailSheet, {
        target: {
          deviceKey: 'dev-off',
          deviceName: 'Offline-PC',
          runnerId: 'dev-off',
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
    expect(offlineHtml).toContain('工作站当前离线');
    expect(offlineHtml).toContain('重试');
    expect(offlineHtml).not.toContain('升级本机 osmat-runner');

    const unboundHtml = renderToStaticMarkup(
      createElement(DeviceDetailSheet, {
        target: {
          deviceKey: 'dev-unbound',
          deviceName: 'Unbound-PC',
          online: true,
          runningTaskCount: 0,
        },
        remoteDesktop: stubStore,
        isEn: false,
        onClose: () => {},
        onViewTasks: () => {},
        onToast: () => {},
      }),
    );
    expect(unboundHtml).toContain('尚未绑定 osmat-runner');
    expect(unboundHtml).toContain('重试');
    expect(unboundHtml).not.toContain('升级本机 osmat-runner');
  });

  it('keys ContextHostTelemetryCard & DeviceDetailSheet telemetry effects on primitive target identity with AbortController (S7)', () => {
    const cardSrc = readFileSync(resolve(process.cwd(), 'apps/web/src/components/ContextHostTelemetryCard.tsx'), 'utf8');
    const sheetSrc = readFileSync(resolve(process.cwd(), 'apps/web/src/components/DeviceDetailSheet.tsx'), 'utf8');

    expect(cardSrc).not.toContain('[canQueryLocalHost, effectiveTarget, isEn]');
    expect(cardSrc).toContain('[canQueryLocalHost, isEn, targetDeviceKey, targetDeviceName, targetIsLocalHost, targetOnline, targetRunnerId]');
    expect(cardSrc).toContain('new AbortController()');
    expect(cardSrc).toContain('if (!targetIsLocalHost && !targetOnline)');

    expect(sheetSrc).not.toContain('[isEn, target]');
    expect(sheetSrc).toContain('[hasTarget, isEn, targetDeviceKey, targetDeviceName, targetIsLocalHost, targetOnline, targetRunnerId]');
    expect(sheetSrc).toContain('new AbortController()');
    expect(sheetSrc).toContain('if (!targetIsLocalHost && !targetRunnerId)');
    expect(sheetSrc).toContain('if (!targetIsLocalHost && !targetOnline)');
  });
});
