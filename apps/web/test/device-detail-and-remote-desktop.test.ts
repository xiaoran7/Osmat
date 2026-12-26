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
  DEFAULT_TELEMETRY_STALE_AFTER_MS,
  fetchLocalDesktopSystemStatus,
  fetchRemoteRunnerSystemStatus,
  fetchRunnerDesktopScreenInfo,
  focusRunnerDesktopWindow,
  formatSampledAtLabel,
  formatStorageBytes,
  getTelemetryFreshness,
  sanitizeDeviceSystemSnapshot,
  sendRunnerDesktopInput,
} from '../src/lib/remoteDesktopClient';
import {
  advanceTouchMove,
  buildCanvasKeyInputPayload,
  clampTrackpadNorm,
  coalesceTouchActions,
  computeContainContentRect,
  computeIdleBackoffMs,
  createPendingTouchDispatch,
  createTouchGestureState,
  drainPendingTouchActions,
  finishTouchGesture,
  formatRunnerRemoteBadge,
  isBareModifierKey,
  isImeComposingEnterEvent,
  mapClientToContainNorm,
  mapDomButtonToRunner,
  pruneAndComputeHudFps,
} from '../src/lib/remoteDesktopInput';
import { formatDeviceTargetLabel } from '../src/lib/agenthubRunnerLabels';
import type { RemoteDesktopStore } from '../src/state/useRemoteDesktopStore';
import { buildHostTelemetryTargets } from '../src/components/ContextHostTelemetryCard';
import { DeviceDetailSheet } from '../src/components/DeviceDetailSheet';
import { resolveLiveDeviceDetailTarget } from '../src/components/RemoteDesktopOverlayHost';
import { drawJpegBase64ToCanvas, RemoteDesktopStage } from '../src/components/RemoteDesktopStage';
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

  it('renders DeviceDetailSheet with native light-dismiss dialog, zero Tailnet/OpenUU forms, and Runner auth status', () => {
    const stubStore: RemoteDesktopStore = {
      detailTarget: null,
      activeDesktopTarget: null,
      openDeviceDetail: () => {},
      closeDeviceDetail: () => {},
      openRemoteDesktop: () => {},
      closeRemoteDesktop: () => {},
      dismissAllOverlays: () => {},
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
    const sameNameTargets = buildHostTelemetryTargets({
      canQueryLocalHost: true,
      isEn: false,
      localHostname: 'Demo-Workstation',
      localRunnerId: 'runner-local-01',
      runners: [
        { id: 'runner-local-01', deviceName: 'Demo-Workstation', online: true },
        { id: 'runner-remote-99', deviceName: 'demo-workstation', online: false },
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
      deviceName: 'demo-workstation',
      runnerId: 'runner-remote-99',
      online: false,
      runningTaskCount: 0,
      disambiguator: 'ote-99',
    });
    expect(sameNameTargets[1]?.isLocalHost).toBeUndefined();
    expect(sameNameTargets[2]).toMatchObject({ deviceKey: 'runner-studio-02', deviceName: 'Studio-Box', online: true });
    expect(sameNameTargets[2]?.disambiguator).toBeUndefined();

    // Unbound osmat-runner keeps dedicated local-host with runningTaskCount=0 and NEVER collapses same-name remote runners
    const unbound = buildHostTelemetryTargets({
      canQueryLocalHost: true,
      isEn: true,
      localHostname: 'Demo-Workstation',
      localRunnerId: 'runner-local-01',
      runners: [
        { id: 'runner-remote-99', deviceName: 'Demo-Workstation', online: false },
        { id: 'runner-remote-88', deviceName: 'Demo-Workstation', online: true },
      ],
      sessions: [{ runnerId: 'runner-remote-88', online: true, executionState: 'running' }],
    });
    expect(unbound).toHaveLength(3);
    expect(unbound[0]).toMatchObject({
      deviceKey: 'local-host',
      deviceName: 'Demo-Workstation',
      isLocalHost: true,
      online: true,
      runningTaskCount: 0,
      disambiguator: 'Local',
    });
    expect(unbound[0]?.runnerId).toBeUndefined();
    expect(unbound[1]).toMatchObject({ deviceKey: 'runner-remote-99', online: false, disambiguator: 'ote-99' });
    expect(unbound[2]).toMatchObject({ deviceKey: 'runner-remote-88', online: true, runningTaskCount: 1, disambiguator: 'ote-88' });

    const byLocalDirect = buildHostTelemetryTargets({
      canQueryLocalHost: true,
      isEn: false,
      localHostname: 'XIAORAN',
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

  it('forwards composed 10s timeout & caller AbortSignal without local fallback, and sanitizes nullable telemetry payloads', async () => {
    const origFetch = globalThis.fetch;
    const requestedUrls: string[] = [];
    try {
      const seenSignals: Array<AbortSignal | undefined> = [];
      globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
        const url = String(input);
        requestedUrls.push(url);
        seenSignals.push(init?.signal ?? undefined);
        if (url.includes('dev-hung') || url.includes('dev-abort')) {
          return await new Promise<Response>((_res, rej) => {
            init?.signal?.addEventListener('abort', () => rej(init.signal?.reason ?? new DOMException('Aborted', 'AbortError')));
          });
        }
        return Response.json({ ok: false, error: 'runner_offline', message: 'Runner runner-remote-99 is offline' }, { status: 503 });
      }) as typeof fetch;

      const failed = await fetchRemoteRunnerSystemStatus('runner-remote-99', true);
      expect(failed.ok).toBe(false);
      expect(failed.error).toContain('Runner runner-remote-99 is offline');
      expect(requestedUrls.some((u) => u.includes('/v1/desktop/system-status'))).toBe(false);

      const ac = new AbortController();
      const pendingAbort = fetchRemoteRunnerSystemStatus('dev-abort', false, ac.signal);
      ac.abort();
      expect(await pendingAbort).toEqual({ ok: false, snapshot: null, aborted: true });

      const origTimeout = AbortSignal.timeout.bind(AbortSignal);
      const timeoutSpy = vi.spyOn(AbortSignal, 'timeout').mockImplementation((ms: number) => {
        expect(ms).toBe(10_000);
        return origTimeout(25);
      });
      try {
        const hung = await fetchRemoteRunnerSystemStatus('dev-hung', false);
        expect(hung.ok).toBe(false);
        expect(hung.timedOut).toBe(true);
        expect(hung.aborted).toBeUndefined();
      } finally {
        timeoutSpy.mockRestore();
      }
    } finally {
      globalThis.fetch = origFetch;
    }

    const legacyFailedDisk = sanitizeDeviceSystemSnapshot({
      ok: true,
      hostname: 'Legacy-PC',
      osName: 'Windows',
      osVersion: '10.0',
      arch: 'x64',
      cpu: { model: 'Core i7', logicalCores: 8, usagePct: 24.5 },
      memory: { totalBytes: 16 * 1024 ** 3, availableBytes: 8 * 1024 ** 3, usedBytes: 8 * 1024 ** 3, usedPct: 50 },
      disk: { mount: 'C:\\', totalBytes: 0, freeBytes: 0, usedBytes: 0, usedPct: 0 },
      sampledAt: '2026-12-22T08:00:00Z',
    });
    expect(legacyFailedDisk?.disk).toEqual({ mount: 'C:\\', totalBytes: null, freeBytes: null, usedBytes: null, usedPct: null });

    const fullDisk = sanitizeDeviceSystemSnapshot({
      ok: true,
      source: 'osmat-win-driver',
      hostname: 'Full-Disk-PC',
      osName: 'Windows',
      osVersion: '10.0',
      arch: 'x64',
      cpu: { model: 'Ryzen 9', logicalCores: 16, usagePct: 0 },
      memory: { totalBytes: 32 * 1024 ** 3, availableBytes: 0, usedBytes: 32 * 1024 ** 3, usedPct: 100 },
      disk: { mount: 'C:\\', totalBytes: 512 * 1024 ** 3, freeBytes: 0, usedBytes: 512 * 1024 ** 3, usedPct: 100 },
      sampledAt: '2026-12-22T08:00:00Z',
      cached: true,
      staleAfterMs: 10_000,
    });
    expect(fullDisk?.disk.freeBytes).toBe(0);
    expect(formatStorageBytes(fullDisk?.disk.freeBytes)).toBe('0 B');
    const receivedAtMs = Date.parse('2026-12-22T08:00:00Z');
    expect(getTelemetryFreshness(fullDisk!, Date.parse('2026-12-22T08:00:05Z'), receivedAtMs).isStale).toBe(false);
    expect(getTelemetryFreshness(fullDisk!, Date.parse('2026-12-22T08:00:15Z'), receivedAtMs).isStale).toBe(true);
    expect(getTelemetryFreshness({ sampledAt: '2026-12-22T08:00:00Z' }, receivedAtMs + DEFAULT_TELEMETRY_STALE_AFTER_MS, receivedAtMs).isStale).toBe(true);
    expect(formatSampledAtLabel('2026-12-22T08:00:00Z')).toMatch(/^\d{2}:\d{2}:\d{2}$/);
    expect(formatSampledAtLabel('')).toBe('--');
  });

  it('syncs live runner status for DeviceDetailSheet, zeroes unbound local task count, and renders honest offline/unbound states', () => {
    const baseTarget = { deviceKey: 'dev-remote', deviceName: 'Studio-PC', runnerId: 'dev-remote', online: true, runningTaskCount: 1 };
    expect(resolveLiveDeviceDetailTarget(baseTarget, {
      runners: [{ id: 'dev-remote', deviceName: 'Studio-PC', online: true } as never],
      sessions: [{ runnerId: 'dev-remote', online: true, executionState: 'running' } as never],
    })).toBe(baseTarget);
    const offline = resolveLiveDeviceDetailTarget(baseTarget, {
      runners: [{ id: 'dev-remote', deviceName: 'Studio-PC', online: false } as never],
      sessions: [{ runnerId: 'dev-remote', online: false, executionState: 'idle' } as never],
    });
    expect(offline).toMatchObject({ deviceKey: 'dev-remote', online: false, runningTaskCount: 0 });
    const unboundLocal = resolveLiveDeviceDetailTarget(
      { deviceKey: 'local-host', deviceName: 'This PC', isLocalHost: true, online: true, runningTaskCount: 3 },
      { runners: [], sessions: [{ runnerId: 'other', online: true, executionState: 'running' } as never] },
    );
    expect(unboundLocal?.runningTaskCount).toBe(0);
    expect(resolveLiveDeviceDetailTarget(baseTarget, {
      runners: [{ id: 'dev-other', deviceName: 'Other-PC', online: true } as never],
      sessions: [],
    })).toMatchObject({ deviceKey: 'dev-remote', online: false, runningTaskCount: 0 });
    expect(resolveLiveDeviceDetailTarget(baseTarget, { runners: [], sessions: [], lastSyncedAt: 1_700_000_000_000, loading: false }))
      .toMatchObject({ deviceKey: 'dev-remote', online: false, runningTaskCount: 0 });
    expect(resolveLiveDeviceDetailTarget(baseTarget, { runners: [], sessions: [], lastSyncedAt: null, loading: false })).toBe(baseTarget);
    expect(resolveLiveDeviceDetailTarget(baseTarget, { runners: [], sessions: [], loading: true })).toBe(baseTarget);
    expect(resolveLiveDeviceDetailTarget(baseTarget, { runners: [], sessions: [], loading: false }))
      .toMatchObject({ deviceKey: 'dev-remote', online: false, runningTaskCount: 0 });
    expect(resolveLiveDeviceDetailTarget(offline!, { runners: [], sessions: [], lastSyncedAt: 1_700_000_000_000 })).toBe(offline);

    const stubStore: RemoteDesktopStore = {
      detailTarget: null, activeDesktopTarget: null,
      openDeviceDetail: () => {}, closeDeviceDetail: () => {}, openRemoteDesktop: () => {}, closeRemoteDesktop: () => {}, dismissAllOverlays: () => {},
    };
    const offlineHtml = renderToStaticMarkup(createElement(DeviceDetailSheet, {
      target: { deviceKey: 'runner-remote-99', deviceName: 'Demo-Workstation', disambiguator: 'ote-99', runnerId: 'runner-remote-99', online: false, runningTaskCount: 0 },
      remoteDesktop: stubStore, isEn: false, onClose: () => {}, onViewTasks: () => {}, onToast: () => {},
    }));
    expect(offlineHtml).toContain('ote-99');
    expect(offlineHtml).toContain('role="alert"');
    expect(offlineHtml).toContain('工作站当前离线');
    expect(offlineHtml).toContain('重试');
    expect(offlineHtml).not.toContain('升级本机 osmat-runner');

    const unboundHtml = renderToStaticMarkup(createElement(DeviceDetailSheet, {
      target: { deviceKey: 'dev-unbound', deviceName: 'Unbound-PC', online: true, runningTaskCount: 0 },
      remoteDesktop: stubStore, isEn: false, onClose: () => {}, onViewTasks: () => {}, onToast: () => {},
    }));
    expect(unboundHtml).toContain('尚未绑定 osmat-runner');
    expect(unboundHtml).not.toContain('>重试<');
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

  it('aborts in-flight sendRunnerDesktopInput immediately when AbortSignal fires and keeps fresh mouseup requests non-aborted', async () => {
    const origFetch = globalThis.fetch;
    try {
      const dispatched: Array<{ kind: string; aborted: boolean }> = [];
      globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
        const req = JSON.parse(String(init?.body ?? '{}')) as { kind?: string };
        const sig = init?.signal;
        if (req.kind === 'wheel') {
          return new Promise<Response>((_resolve, reject) => {
            const onAbort = () => {
              dispatched.push({ kind: 'wheel', aborted: true });
              const err = new Error('The operation was aborted.');
              err.name = 'AbortError';
              reject(err);
            };
            if (sig?.aborted) {
              onAbort();
              return;
            }
            sig?.addEventListener('abort', onAbort, { once: true });
          });
        }
        dispatched.push({ kind: req.kind ?? 'unknown', aborted: Boolean(sig?.aborted) });
        return new Response(JSON.stringify({ ok: true, dispatched: true }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }) as typeof fetch;

      const controller = new AbortController();
      const wheelPromise = sendRunnerDesktopInput(
        'dev_1',
        { kind: 'wheel', x: 0.5, y: 0.5, delta_x: 0, delta_y: -120 },
        controller.signal,
      );
      controller.abort();
      const wheelRes = await wheelPromise;
      expect(wheelRes.ok).toBe(false);
      expect(wheelRes.error).toBe('aborted');

      // Fresh non-aborted mouseup release succeeds immediately after aborting non-release inputs.
      const releaseRes = await sendRunnerDesktopInput('dev_1', {
        kind: 'mouseup',
        x: 0.5,
        y: 0.5,
        button: 'left',
      });
      expect(releaseRes.ok).toBe(true);
      expect(releaseRes.data?.applied).toBe(true);
      expect(dispatched).toEqual([
        { kind: 'wheel', aborted: true },
        { kind: 'mouseup', aborted: false },
      ]);
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  it('filters bare modifier keydowns while forwarding combo keys and printable text cleanly', () => {
    for (const mod of ['Control', 'Shift', 'Alt', 'Meta']) {
      expect(isBareModifierKey(mod)).toBe(true);
      expect(
        buildCanvasKeyInputPayload({
          key: mod,
          code: `${mod}Left`,
          ctrlKey: mod === 'Control',
          altKey: mod === 'Alt',
          shiftKey: mod === 'Shift',
          metaKey: mod === 'Meta',
        }),
      ).toBeNull();
    }

    // Composing and Unidentified keydowns are ignored
    expect(
      buildCanvasKeyInputPayload({
        key: 'a',
        code: 'KeyA',
        ctrlKey: false,
        altKey: false,
        shiftKey: false,
        metaKey: false,
        isComposing: true,
      }),
    ).toBeNull();
    expect(
      buildCanvasKeyInputPayload({
        key: 'Unidentified',
        code: '',
        ctrlKey: false,
        altKey: false,
        shiftKey: false,
        metaKey: false,
      }),
    ).toBeNull();

    // Combo keys preserve modifier flags
    expect(
      buildCanvasKeyInputPayload({
        key: 'c',
        code: 'KeyC',
        ctrlKey: true,
        altKey: false,
        shiftKey: false,
        metaKey: false,
      }),
    ).toEqual({
      kind: 'key',
      key: 'c',
      code: 'KeyC',
      state: 'press',
      ctrl: true,
      alt: false,
      shift: false,
      meta: false,
    });
    expect(
      buildCanvasKeyInputPayload({
        key: 'Tab',
        code: 'Tab',
        ctrlKey: false,
        altKey: true,
        shiftKey: false,
        metaKey: false,
      }),
    ).toEqual({
      kind: 'key',
      key: 'Tab',
      code: 'Tab',
      state: 'press',
      ctrl: false,
      alt: true,
      shift: false,
      meta: false,
    });

    // Printable character without Ctrl/Alt/Meta maps to text
    expect(
      buildCanvasKeyInputPayload({
        key: 'A',
        code: 'KeyA',
        ctrlKey: false,
        altKey: false,
        shiftKey: true,
        metaKey: false,
      }),
    ).toEqual({ kind: 'text', text: 'A' });
  });

  it('guards rd-text-form Enter during CJK IME composition while allowing post-composition submit', () => {
    expect(isImeComposingEnterEvent({ key: 'Enter', isComposing: true }, false, null)).toBe(true);
    expect(isImeComposingEnterEvent({ key: 'Enter', isComposing: false }, true, null)).toBe(true);
    expect(isImeComposingEnterEvent({ key: 'Enter', isComposing: false, keyCode: 229 }, false, null)).toBe(true);
    expect(isImeComposingEnterEvent({ key: 'Enter', isComposing: false, timeStamp: 1020 }, false, 1000)).toBe(true);
    expect(isImeComposingEnterEvent({ key: 'Enter', isComposing: false, timeStamp: 1120 }, false, 1000)).toBe(false);
    expect(isImeComposingEnterEvent({ key: 'a', isComposing: true }, true, null)).toBe(false);
  });

  it('wires inputEpochRef/inputAbortRef blur cancellation, child unmount release, and IME guard in remote desktop components', () => {
    const stageSrc = readFileSync(resolve(process.cwd(), 'apps/web/src/components/RemoteDesktopStage.tsx'), 'utf8');
    expect(stageSrc).toContain('inputEpochRef');
    expect(stageSrc).toContain('inputAbortRef');
    expect(stageSrc).toContain("window.addEventListener('blur'");
    expect(stageSrc).toContain("document.addEventListener('visibilitychange'");
    expect(stageSrc).toContain("input.kind === 'mouseup'");

    const surfaceSrc = readFileSync(resolve(process.cwd(), 'apps/web/src/components/RemoteDesktopCanvasSurface.tsx'), 'utf8');
    expect(surfaceSrc).toContain('buildCanvasKeyInputPayload');
    expect(surfaceSrc).toContain('releaseAllInputsRef.current()');

    const chromeSrc = readFileSync(resolve(process.cwd(), 'apps/web/src/components/RemoteDesktopStageChrome.tsx'), 'utf8');
    expect(chromeSrc).toContain('onCompositionStart');
    expect(chromeSrc).toContain('onCompositionEnd');
    expect(chromeSrc).toContain('isImeComposingEnterEvent');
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

    state = pruneAndComputeHudFps(state.timestamps, 3700, false);
    expect(state.timestamps).toHaveLength(0);
    expect(state.fps).toBe(0);

    expect(formatRunnerRemoteBadge(28, 0, 'hd', false)).toBe('公网 · 复用 Runner · 高清 · 28ms · 0fps');
    expect(formatRunnerRemoteBadge(28, 0, 'smooth', true)).toBe('Public · Runner Tunnel · Smooth · 28ms · 0fps');
    expect(formatRunnerRemoteBadge(0, 0, 'hd', false)).toBe('公网 · 复用 Runner · 高清');
  });

  it('computes object-fit: contain content rect and maps letterboxed/pillarboxed coordinates with zero offset', () => {
    const letterbox = computeContainContentRect({ left: 100, top: 50, width: 400, height: 400 }, 1920, 1080);
    expect(letterbox).not.toBeNull();
    expect(letterbox!.left).toBeCloseTo(100, 5);
    expect(letterbox!.top).toBeCloseTo(137.5, 5);
    expect(letterbox!.width).toBeCloseTo(400, 5);
    expect(letterbox!.height).toBeCloseTo(225, 5);

    const topQuarter = mapClientToContainNorm(200, 137.5 + 225 * 0.25, { left: 100, top: 50, width: 400, height: 400 }, 1920, 1080);
    expect(topQuarter!.x).toBeCloseTo(0.25, 5);
    expect(topQuarter!.y).toBeCloseTo(0.25, 5);

    const clampedTop = mapClientToContainNorm(300, 60, { left: 100, top: 50, width: 400, height: 400 }, 1920, 1080);
    expect(clampedTop).toEqual({ x: 0.5, y: 0 });

    const pillarbox = computeContainContentRect({ left: 0, top: 0, width: 800, height: 300 }, 1920, 1080);
    expect(pillarbox!.left).toBeCloseTo((800 - 300 * (16 / 9)) / 2, 5);
    expect(pillarbox!.top).toBe(0);
    expect(pillarbox!.height).toBe(300);

    const leftEdge = mapClientToContainNorm(pillarbox!.left, 150, { left: 0, top: 0, width: 800, height: 300 }, 1920, 1080);
    expect(leftEdge!.x).toBeCloseTo(0, 5);
    expect(leftEdge!.y).toBeCloseTo(0.5, 5);

    expect(computeContainContentRect({ left: 10, top: 20, width: 320, height: 180 }, 0, 0)).toEqual({ left: 10, top: 20, width: 320, height: 180 });
    expect(computeContainContentRect({ left: 0, top: 0, width: 0, height: 180 }, 1920, 1080)).toBeNull();
  });

  it('coalesces throttled touch scroll deltas and flushes trailing trackpad move on touchend', () => {
    const st = createTouchGestureState(180, 400);
    const pending = createPendingTouchDispatch();
    const dispatched: number[] = [];
    let y = 400;
    for (let i = 0; i < 20; i += 1) {
      y -= 10;
      const { actions } = advanceTouchMove(st, 180, y, 'scroll', { x: 0.5, y: 0.5 }, { width: 360, height: 240 });
      expect(coalesceTouchActions(pending, actions)).toHaveLength(0);
      if (i % 4 === 0) {
        for (const act of drainPendingTouchActions(pending, { clientX: st.startX, clientY: st.startY })) {
          if (act.kind === 'scroll') dispatched.push(act.deltaY);
        }
      }
    }
    for (const act of drainPendingTouchActions(pending, { clientX: st.startX, clientY: st.startY })) {
      if (act.kind === 'scroll') dispatched.push(act.deltaY);
    }
    expect(dispatched.reduce((sum, v) => sum + v, 0)).toBe(-500);
    expect(drainPendingTouchActions(pending, { clientX: 180, clientY: 400 })).toHaveLength(0);

    const tp = createTouchGestureState(100, 200);
    const tpPending = createPendingTouchDispatch();
    let trackpadNorm = { x: 0.5, y: 0.5 };
    let lastDispatched = { ...trackpadNorm };
    let x = 100;
    let py = 200;
    for (let i = 0; i < 10; i += 1) {
      x += 12;
      py -= 4;
      const { actions, nextTrackpadNorm } = advanceTouchMove(tp, x, py, 'trackpad', trackpadNorm, { width: 360, height: 202.5 });
      trackpadNorm = nextTrackpadNorm;
      expect(coalesceTouchActions(tpPending, actions)).toHaveLength(0);
      if (i === 0 || i === 4) {
        for (const act of drainPendingTouchActions(tpPending, { clientX: tp.startX, clientY: tp.startY })) {
          if (act.kind === 'mouse_norm') lastDispatched = { x: act.x, y: act.y };
        }
      }
    }
    expect(Math.abs(trackpadNorm.x - lastDispatched.x) * 1920).toBeGreaterThan(100);
    const trailing = drainPendingTouchActions(tpPending, { clientX: tp.startX, clientY: tp.startY });
    expect(trailing).toHaveLength(1);
    expect(trailing[0]).toMatchObject({ kind: 'mouse_norm', phase: 'move', x: trackpadNorm.x, y: trackpadNorm.y });
    expect(finishTouchGesture(tp, x, py, 'trackpad', trackpadNorm, false)).toHaveLength(0);
  });

  it('preserves workstation disambiguators in RemoteDesktopStage and single-window RemoteDesktopTopbar across EN/ZH', () => {
    expect(formatDeviceTargetLabel({ deviceName: 'Studio PC', disambiguator: 'bbb222' })).toBe('Studio PC (bbb222)');
    expect(formatDeviceTargetLabel({ deviceName: 'Studio PC' })).toBe('Studio PC');
    const target = { deviceKey: 'runner-bbb222', deviceName: 'Studio PC', disambiguator: 'bbb222', runnerId: 'runner-bbb222', online: true, runningTaskCount: 0 };
    vi.stubGlobal('window', { matchMedia: () => ({ matches: false }) });
    try {
      const enHtml = renderToStaticMarkup(createElement(RemoteDesktopStage, { target, isMobile: false, isEn: true, onClose: () => {}, onToast: () => {} }));
      expect(enHtml).toContain('aria-label="Studio PC (bbb222) Remote Control"');
      expect(enHtml).toContain('Studio PC (bbb222) · Full Desktop');
      expect(enHtml).toContain('Studio PC (bbb222) · Remote Control');
      const zhHtml = renderToStaticMarkup(createElement(RemoteDesktopStage, { target: { ...target, disambiguator: '本机', isLocalHost: true }, isMobile: false, isEn: false, onClose: () => {}, onToast: () => {} }));
      expect(zhHtml).toContain('aria-label="Studio PC (本机) 远程操控"');
      expect(zhHtml).toContain('Studio PC (本机) · 整屏桌面');
      expect(zhHtml).toContain('Studio PC (本机) · 远程操控');
    } finally {
      vi.unstubAllGlobals();
    }
    const winWithDisambig = renderToStaticMarkup(createElement(RemoteDesktopTopbar, { activeTitle: 'Code.exe', hostLabel: 'Studio PC (bbb222)', disambiguator: 'bbb222', linkBadgeText: 'HD', connected: true, isMobile: false, quality: 'hd', isEn: true, onToggleWindows: () => {}, onFullScreen: () => {}, onToggleQuality: () => {}, onSendShortcut: () => {}, onSyncClipboard: () => {}, onClose: () => {} }));
    expect(winWithDisambig).toContain('title="Studio PC (bbb222) · Code.exe"');
    expect(winWithDisambig).toContain('>bbb222<');
    const winNoDisambig = renderToStaticMarkup(createElement(RemoteDesktopTopbar, { activeTitle: 'Code.exe', hostLabel: 'Studio PC', linkBadgeText: 'HD', connected: true, isMobile: false, quality: 'hd', isEn: true, onToggleWindows: () => {}, onFullScreen: () => {}, onToggleQuality: () => {}, onSendShortcut: () => {}, onSyncClipboard: () => {}, onClose: () => {} }));
    expect(winNoDisambig).toContain('title="Code.exe"');
    expect(winNoDisambig).not.toContain('Studio PC · Code.exe');
  });
});
