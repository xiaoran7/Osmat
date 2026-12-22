/**
 * Unit Regression Suite for Zero-Config Runner-Tunneled Remote Control & Device Detail Sheet (`device-detail-and-remote-desktop.test.ts`).
 * Author: Tanner
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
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
  buildCanvasKeyInputPayload,
  clampTrackpadNorm,
  createTouchGestureState,
  finishTouchGesture,
  formatRunnerRemoteBadge,
  isBareModifierKey,
  isImeComposingEnterEvent,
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
});
