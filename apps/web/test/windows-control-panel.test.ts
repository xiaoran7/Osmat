/**
 * Behavioral regression tests for WindowsControlPanel, light-theme WCAG AA contrast tokens,
 * and @media (pointer: coarse) compact button touch targets.
 * Author: Tanner
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

const hookHarness = vi.hoisted(() => {
  const states: unknown[] = [];
  const refs: Array<{ current: unknown }> = [];
  let stateCursor = 0;
  let refCursor = 0;
  let effectPrevDeps: unknown[] | undefined;
  let pendingEffect: (() => void | (() => void)) | null = null;
  let effectCleanup: (() => void) | null = null;
  return {
    reset() {
      effectCleanup?.();
      effectCleanup = null;
      states.length = 0;
      refs.length = 0;
      stateCursor = 0;
      refCursor = 0;
      effectPrevDeps = undefined;
      pendingEffect = null;
    },
    beginRender() {
      stateCursor = 0;
      refCursor = 0;
      pendingEffect = null;
    },
    useState<T>(initial: T | (() => T)): [T, (next: T | ((prev: T) => T)) => void] {
      const idx = stateCursor++;
      if (!(idx in states)) {
        states[idx] = typeof initial === 'function' ? (initial as () => T)() : initial;
      }
      const setter = (next: T | ((prev: T) => T)) => {
        states[idx] = typeof next === 'function' ? (next as (prev: T) => T)(states[idx] as T) : next;
      };
      return [states[idx] as T, setter];
    },
    useRef<T>(initial: T): { current: T } {
      const idx = refCursor++;
      if (!(idx in refs)) {
        refs[idx] = { current: initial };
      }
      return refs[idx] as { current: T };
    },
    useEffect(fn: () => void | (() => void), deps?: unknown[]) {
      const changed =
        !deps ||
        !effectPrevDeps ||
        deps.length !== effectPrevDeps.length ||
        deps.some((d, i) => !Object.is(d, effectPrevDeps![i]));
      if (changed) {
        effectPrevDeps = deps ? [...deps] : undefined;
        pendingEffect = fn;
      }
    },
    flushEffect() {
      const fn = pendingEffect;
      pendingEffect = null;
      if (fn) {
        effectCleanup?.();
        const cleanup = fn();
        effectCleanup = typeof cleanup === 'function' ? cleanup : null;
      }
    },
    unmount() {
      effectCleanup?.();
      effectCleanup = null;
    },
  };
});

vi.mock('react', async () => {
  const actual = await vi.importActual<typeof import('react')>('react');
  return {
    ...actual,
    useState: hookHarness.useState,
    useRef: hookHarness.useRef,
    useEffect: hookHarness.useEffect,
    useCallback: <T extends (...args: never[]) => unknown>(fn: T): T => fn,
  };
});

import { AgentHubRunnerSidecarCard, requestAutoBindRunner } from '../src/components/AgentHubRunnerSidecarCard';
import { IconRefresh } from '../src/components/Icons';
import { WindowsControlPanel } from '../src/components/WindowsControlPanel';
import type { OsmatProductStore } from '../src/types/product';
import { findButtons, findElements, getText, makeStatus } from './helpers/runnerSidecarTestHelpers';

function stubTauriWindow(invoke: (cmd: string, args?: Record<string, unknown>) => Promise<unknown>) {
  vi.stubGlobal('window', {
    __TAURI_INTERNALS__: { invoke },
    location: { origin: 'http://127.0.0.1:4390', protocol: 'http:', hostname: '127.0.0.1', port: '4390' },
  });
}

function parseHex(hex: string): [number, number, number] {
  const clean = hex.trim().replace('#', '');
  return [
    parseInt(clean.slice(0, 2), 16),
    parseInt(clean.slice(2, 4), 16),
    parseInt(clean.slice(4, 6), 16),
  ];
}

function compositeRgbaOver(rgba: string, bgHex: string): [number, number, number] {
  const m = rgba.match(/rgba\(\s*(\d+),\s*(\d+),\s*(\d+),\s*([\d.]+)\s*\)/);
  if (!m) throw new Error(`Invalid rgba: ${rgba}`);
  const [r, g, b, a] = [Number(m[1]), Number(m[2]), Number(m[3]), Number(m[4])];
  const [br, bg, bb] = parseHex(bgHex);
  return [r * a + br * (1 - a), g * a + bg * (1 - a), b * a + bb * (1 - a)];
}

function relativeLuminance([r, g, b]: [number, number, number]): number {
  const toLinear = (c: number) => {
    const s = c / 255;
    return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
  };
  return 0.2126 * toLinear(r) + 0.7152 * toLinear(g) + 0.0722 * toLinear(b);
}

function contrastRatio(fg: [number, number, number], bg: [number, number, number]): number {
  const l1 = relativeLuminance(fg);
  const l2 = relativeLuminance(bg);
  return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
}

describe('WindowsControlPanel hardening', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    hookHarness.reset();
  });

  it('scopes busyAction to active button, protects Remove CLI with btn-danger two-step confirm, and scopes aria-live vs role=alert', async () => {
    let resolveRepair!: (val: string) => void;
    const invokeMock = vi.fn((cmd: string, args?: Record<string, unknown>) => {
      if (cmd === 'osmat_codex_control' && args?.action === 'status') return Promise.resolve('ready');
      if (cmd === 'osmat_codex_control' && args?.action === 'repair') {
        return new Promise<string>((resolve) => { resolveRepair = resolve; });
      }
      if (cmd === 'osmat_codex_control' && args?.action === 'remove') return Promise.resolve('absent');
      return Promise.reject(new Error(`unexpected ${cmd}`));
    });
    stubTauriWindow(invokeMock);

    // 1) Mount queries status once
    hookHarness.beginRender();
    let tree = WindowsControlPanel({ target: { runnerId: 'r1', hubSessionId: 's1' } });
    hookHarness.flushEffect();
    await new Promise((r) => setTimeout(r, 0));
    expect(invokeMock).toHaveBeenCalledTimes(1);
    expect(invokeMock).toHaveBeenCalledWith('osmat_codex_control', { action: 'status' });

    // Outer container must NOT have aria-live; polite live region is dedicated
    expect((tree as { props?: Record<string, unknown> }).props?.['aria-live']).toBeUndefined();
    const politeRegions = findElements(tree, (el) => el.props?.['aria-live'] === 'polite');
    expect(politeRegions).toHaveLength(1);

    // 2) Running repair disables Check Connection without spinning IconRefresh or switching its label
    hookHarness.beginRender();
    tree = WindowsControlPanel({ target: { runnerId: 'r1', hubSessionId: 's1' } });
    const repairBtn = findButtons(tree).find((b) => getText(b.props.children).includes('修复 CLI'))!;
    const repairPromise = (repairBtn.props.onClick as () => Promise<void>)();

    hookHarness.beginRender();
    const busyTree = WindowsControlPanel({ target: { runnerId: 'r1', hubSessionId: 's1' } });
    const probeBtnBusy = findButtons(busyTree).find((b) => getText(b.props.children).includes('检测连接'))!;
    const repairBtnBusy = findButtons(busyTree).find((b) => getText(b.props.children).includes('修复 CLI'))!;
    expect(probeBtnBusy.props.disabled).toBe(true);
    expect(probeBtnBusy.props['aria-busy']).toBeUndefined();
    const refreshIcon = findElements(probeBtnBusy.props.children, (el) => el.type === IconRefresh)[0];
    expect(refreshIcon?.props.className).toBeUndefined();
    expect(repairBtnBusy.props['aria-busy']).toBe(true);

    resolveRepair('ready');
    await repairPromise;

    // 3) Remove CLI Registration uses btn-danger and requires inline confirmation before invoking remove
    hookHarness.beginRender();
    tree = WindowsControlPanel({ target: { runnerId: 'r1', hubSessionId: 's1' } });
    const removeBtn = findButtons(tree).find((b) => getText(b.props.children).includes('移除 CLI 注册'))!;
    expect(String(removeBtn.props.className)).toContain('btn-danger');
    (removeBtn.props.onClick as () => void)();
    expect(invokeMock).not.toHaveBeenCalledWith('osmat_codex_control', { action: 'remove' });

    hookHarness.beginRender();
    tree = WindowsControlPanel({ target: { runnerId: 'r1', hubSessionId: 's1' } });
    const confirmBtn = findButtons(tree).find((b) => getText(b.props.children).includes('确认移除注册'))!;
    const cancelBtn = findButtons(tree).find((b) => getText(b.props.children).includes('取消'))!;
    expect(String(confirmBtn.props.className)).toContain('btn-danger');
    expect(cancelBtn).toBeDefined();

    await (confirmBtn.props.onClick as () => Promise<void>)();
    expect(invokeMock).toHaveBeenCalledWith('osmat_codex_control', { action: 'remove' });
  });

  it('renders report.error outside aria-live="polite" with role="alert" and danger ink, and aborts probes on unmount', async () => {
    let capturedSignal: AbortSignal | undefined;
    const fetchMock = vi.fn((_input: RequestInfo | URL, init?: RequestInit) => {
      capturedSignal = init?.signal ?? undefined;
      return Promise.resolve(
        new Response(JSON.stringify({ ok: false, error: 'Driver offline', session: { state: 'offline' } }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        }),
      );
    });
    vi.stubGlobal('fetch', fetchMock);

    hookHarness.beginRender();
    let tree = WindowsControlPanel({ target: { runnerId: 'r1', hubSessionId: 's1' } });
    hookHarness.flushEffect();

    const probeBtn = findButtons(tree).find((b) => getText(b.props.children).includes('检测连接'))!;
    (probeBtn.props.onClick as () => void)();
    await new Promise((r) => setTimeout(r, 0));

    hookHarness.beginRender();
    tree = WindowsControlPanel({ target: { runnerId: 'r1', hubSessionId: 's1' } });
    const alerts = findElements(tree, (el) => el.props?.role === 'alert');
    expect(alerts).toHaveLength(1);
    expect(getText(alerts[0].props.children)).toContain('Driver offline');
    expect((alerts[0].props.style as Record<string, string>)?.color).toBe('var(--danger-ink)');
    const politeRegion = findElements(tree, (el) => el.props?.['aria-live'] === 'polite')[0];
    expect(getText(politeRegion.props.children)).not.toContain('Driver offline');

    // Unmount aborts any in-flight probe signal
    const hangingFetch = vi.fn((_input: RequestInfo | URL, init?: RequestInit) => {
      capturedSignal = init?.signal ?? undefined;
      return new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')), { once: true });
      });
    });
    vi.stubGlobal('fetch', hangingFetch);
    const reprobeBtn = findButtons(tree).find((b) => getText(b.props.children).includes('重新检测'))!;
    (reprobeBtn.props.onClick as () => void)();
    await new Promise((r) => setTimeout(r, 0));
    expect(capturedSignal?.aborted).toBe(false);
    hookHarness.unmount();
    expect(capturedSignal?.aborted).toBe(true);
    await new Promise((r) => setTimeout(r, 0));
  });

  it('aborts in-flight loadStatus before runner mutations and times out hanging action fetch calls', async () => {
    vi.useFakeTimers();
    try {
      const initial = makeStatus({ state: 'stopped', running: false, managedByOsmat: true, legacyMigrationAvailable: true });
      const started = makeStatus({
        state: 'managed_running',
        running: true,
        managedByOsmat: true,
        legacyMigrationAvailable: true,
        deviceName: 'Fresh-Host',
      });
      let statusCallCount = 0;
      let secondStatusSignal: AbortSignal | undefined;
      let resolveSecondStatus!: (res: Response) => void;

      const fetchMock = vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url.includes('/v1/desktop/osmat-runner/status')) {
          statusCallCount += 1;
          if (statusCallCount === 1) {
            return Promise.resolve(new Response(JSON.stringify({ ok: true, runner: initial }), { status: 200 }));
          }
          secondStatusSignal = init?.signal ?? undefined;
          return new Promise<Response>((resolve) => { resolveSecondStatus = resolve; });
        }
        if (url.includes('/v1/desktop/osmat-runner/start')) {
          return Promise.resolve(new Response(JSON.stringify({ ok: true, runner: started, message: 'started' }), { status: 200 }));
        }
        if (url.includes('/v1/desktop/osmat-runner/migrate-legacy') || url.includes('/v1/desktop/osmat-runner/auto-bind')) {
          return new Promise<Response>((_resolve, reject) => {
            init?.signal?.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')), { once: true });
          });
        }
        throw new Error(`unexpected ${url}`);
      });
      vi.stubGlobal('fetch', fetchMock);

      const store = {
        connectionMode: 'server-hub',
        hostCapabilities: { platform: 'linux' },
        selectedWorkspacePath: '',
        pushToast: vi.fn(),
        settings: { hasAgentHubAuth: true, agentHubAuthFingerprint: 'fp-1', agentHubBaseUrl: 'https://hub.example.test' },
      } as unknown as OsmatProductStore;

      hookHarness.beginRender();
      AgentHubRunnerSidecarCard({ store });
      hookHarness.flushEffect();
      await vi.advanceTimersByTimeAsync(0);

      hookHarness.beginRender();
      let tree = AgentHubRunnerSidecarCard({ store });
      const refreshBtn = findButtons(tree).find((b) => getText(b.props.children).includes('刷新'))!;
      void (refreshBtn.props.onClick as () => void)();

      const startBtn = findButtons(tree).find((b) => getText(b.props.children).includes('启动 osmat-runner'))!;
      await (startBtn.props.onClick as () => Promise<void>)();
      expect(secondStatusSignal?.aborted).toBe(true);

      resolveSecondStatus(new Response(JSON.stringify({ ok: true, runner: { ...initial, deviceName: 'Stale-Host' } }), { status: 200 }));
      await vi.advanceTimersByTimeAsync(0);
      hookHarness.beginRender();
      tree = AgentHubRunnerSidecarCard({ store });
      expect(getText(tree)).toContain('Fresh-Host');
      expect(getText(tree)).not.toContain('Stale-Host');

      const migrateBtn = findButtons(tree).find((b) => getText(b.props.children).includes('无损迁移'))!;
      const hangingMigrate = (migrateBtn.props.onClick as () => Promise<void>)();
      await vi.advanceTimersByTimeAsync(15_001);
      await hangingMigrate;
      hookHarness.beginRender();
      tree = AgentHubRunnerSidecarCard({ store });
      const migrateAfterTimeout = findButtons(tree).find((b) => getText(b.props.children).includes('无损迁移'))!;
      expect(migrateAfterTimeout.props.disabled).toBe(false);
      expect(migrateAfterTimeout.props['aria-busy']).toBeUndefined();

      const bindPromise = requestAutoBindRunner(false, fetchMock as unknown as typeof fetch, { timeoutMs: 15_000 });
      const bindExpect = expect(bindPromise).rejects.toThrow();
      await vi.advanceTimersByTimeAsync(15_001);
      await bindExpect;
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('Light-theme semantic ink contrast and coarse-pointer touch targets', () => {
  it('ensures light-theme ok, warn, and danger inks reach >= 4.5:1 contrast over #ffffff and #f7f9fc', () => {
    const css = readFileSync(resolve(process.cwd(), 'apps/web/src/styles/cds-tokens.css'), 'utf8');
    const lightBlock = css.slice(css.indexOf(':root[data-theme="light"]'), css.indexOf(':root[data-theme="dark"]'));
    const pick = (name: string) => {
      const m = lightBlock.match(new RegExp(`${name}:\\s*([^;]+);`));
      if (!m) throw new Error(`Missing ${name}`);
      return m[1].trim();
    };

    const green = pick('--remote-green');
    const amber = pick('--remote-amber');
    const warnInk = pick('--warn-ink');
    const red = pick('--remote-red');
    const okTint = pick('--ok-tint');
    const warnTint = pick('--warn-tint');
    const dangerTint = pick('--danger-tint');

    expect(green).toBe('#1b6e49');
    expect(amber).toBe('#9a4506');
    expect(warnInk).toBe('#9a4506');
    expect(red).toBe('#b82d37');

    for (const surface of ['#f7f9fc', '#ffffff']) {
      expect(contrastRatio(parseHex(red), compositeRgbaOver(dangerTint, surface))).toBeGreaterThanOrEqual(4.5);
      expect(contrastRatio(parseHex(amber), compositeRgbaOver(warnTint, surface))).toBeGreaterThanOrEqual(4.5);
      expect(contrastRatio(parseHex(green), compositeRgbaOver(okTint, surface))).toBeGreaterThanOrEqual(4.5);
    }
  });

  it('sets .btn.btn-compact min-block-size to 44px under @media (pointer: coarse)', () => {
    const css = readFileSync(resolve(process.cwd(), 'apps/web/src/styles/ux-v269.css'), 'utf8');
    expect(css).toMatch(/@media\s*\(pointer:\s*coarse\)\s*\{[\s\S]*?\.btn\.btn-compact\s*\{\s*min-block-size:\s*44px;\s*\}/);
  });
});
