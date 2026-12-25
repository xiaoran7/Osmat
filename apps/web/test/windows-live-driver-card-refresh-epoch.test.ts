/**
 * Regression tests for WindowsLiveDriverCard refresh epoch fencing and locale switching:
 * - Switching locale must not trigger a redundant refreshSnapshot via useEffect dependencies
 * - Fallback list-error copy updates to the active locale without re-fetching
 * - Out-of-order overlapping refreshes cannot overwrite newer DESKTOP_LOCKED alerts or clear loading early
 * Author: Tanner
 */
import { isValidElement, type ReactElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DesktopHostDoctorReport, LiveDesktopWindowInfo } from '@osmat/protocol';

type LocaleCode = 'zh' | 'en';

const hookState = vi.hoisted(() => ({
  slots: [] as unknown[],
  cursor: 0,
  idCounter: 0,
  locale: 'zh' as LocaleCode,
  pendingEffects: [] as Array<() => void>,
}));

function depsChanged(prev: readonly unknown[] | undefined, next: readonly unknown[] | undefined): boolean {
  if (!prev || !next || prev.length !== next.length) return true;
  return next.some((item, idx) => !Object.is(item, prev[idx]));
}

vi.mock('react', async () => {
  const actual = await vi.importActual<typeof import('react')>('react');
  return {
    ...actual,
    useState: <T,>(initial: T | (() => T)) => {
      const idx = hookState.cursor++;
      if (!(idx in hookState.slots)) {
        hookState.slots[idx] = typeof initial === 'function' ? (initial as () => T)() : initial;
      }
      const setState = (next: T | ((prev: T) => T)) => {
        hookState.slots[idx] = typeof next === 'function'
          ? (next as (prev: T) => T)(hookState.slots[idx] as T)
          : next;
      };
      return [hookState.slots[idx] as T, setState] as const;
    },
    useRef: <T,>(initial: T) => {
      const idx = hookState.cursor++;
      if (!(idx in hookState.slots)) {
        hookState.slots[idx] = { current: initial };
      }
      return hookState.slots[idx] as { current: T };
    },
    useCallback: <T extends (...args: never[]) => unknown>(fn: T, deps?: readonly unknown[]) => {
      const idx = hookState.cursor++;
      const prev = hookState.slots[idx] as { fn: T; deps?: readonly unknown[] } | undefined;
      if (!prev || depsChanged(prev.deps, deps)) {
        hookState.slots[idx] = { fn, deps };
      }
      return (hookState.slots[idx] as { fn: T }).fn;
    },
    useEffect: (effect: () => void, deps?: readonly unknown[]) => {
      const idx = hookState.cursor++;
      const prev = hookState.slots[idx] as { deps?: readonly unknown[] } | undefined;
      if (!prev || depsChanged(prev.deps, deps)) {
        hookState.slots[idx] = { deps };
        hookState.pendingEffects.push(effect);
      }
    },
    useContext: () => null,
    useId: () => `:osmat-refresh-epoch-${++hookState.idCounter}:`,
  };
});

import { getMessages } from '../src/i18n/messages';
import { WindowsLiveDriverCard } from '../src/components/WindowsLiveDriverCard';

vi.mock('../src/i18n/messages', async () => {
  const actual = await vi.importActual<typeof import('../src/i18n/messages')>('../src/i18n/messages');
  return {
    ...actual,
    useI18n: () => {
      const m = actual.getMessages(hookState.locale);
      return { locale: hookState.locale, t: m, m, setLocale: (next: LocaleCode) => { hookState.locale = next; } };
    },
  };
});

const origFetch = globalThis.fetch;
const origWindow = (globalThis as { window?: unknown }).window;

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

function makeWindow(overrides: Partial<LiveDesktopWindowInfo> = {}): LiveDesktopWindowInfo {
  return {
    hwnd: 101,
    pid: 4001,
    exeName: 'notepad.exe',
    className: 'Notepad',
    normalizedClass: 'StandardWin32Window',
    title: 'Untitled - Notepad',
    rect: { left: 0, top: 0, right: 800, bottom: 600, width: 800, height: 600 },
    integrityLevel: 'Medium',
    inSelfSet: false,
    isProtectedBlacklisted: false,
    gateAllowed: true,
    selectedRoute: 'L1_UIA_InvokePattern_PrintWindow',
    ...overrides,
  };
}

function makeHostStatus(): DesktopHostDoctorReport {
  return {
    ok: true,
    platform: 'win32',
    driverAvailable: true,
    dpiAwareness: 'PerMonitorAwareV2',
    pid: 1234,
    integrityLevel: 'Medium',
    integrityRid: 8192,
    selfSetPids: [1234],
    floorJobKernelVerified: true,
    antiFlashCloakSupported: true,
    snapLayoutsSupported: true,
  };
}

function extractText(node: ReactNode): string {
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (Array.isArray(node)) return node.map(extractText).join('');
  if (isValidElement<{ children?: ReactNode }>(node)) return extractText(node.props.children);
  return '';
}

function findButtonByText(
  node: ReactNode,
  label: string,
): ReactElement<{ disabled?: boolean; onClick?: () => unknown }> | null {
  if (!node) return null;
  if (Array.isArray(node)) {
    for (const child of node) {
      const found = findButtonByText(child, label);
      if (found) return found;
    }
    return null;
  }
  if (isValidElement<{ children?: ReactNode; disabled?: boolean; onClick?: () => unknown }>(node)) {
    if (node.type === 'button' && extractText(node.props.children).includes(label)) {
      return node;
    }
    return findButtonByText(node.props.children, label);
  }
  return null;
}

async function flushMicrotasks(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 0));
}

function renderCard(hostPlatform?: string): { tree: ReactElement; html: string } {
  hookState.cursor = 0;
  hookState.pendingEffects = [];
  const tree = WindowsLiveDriverCard({ hostPlatform });
  const savedCursor = hookState.cursor;
  const html = renderToStaticMarkup(tree);
  hookState.cursor = savedCursor;
  return { tree, html };
}

function runPendingEffects(): void {
  const effects = hookState.pendingEffects.splice(0);
  for (const fx of effects) fx();
}

beforeEach(() => {
  hookState.slots = [];
  hookState.cursor = 0;
  hookState.idCounter = 0;
  hookState.locale = 'zh';
  hookState.pendingEffects = [];
  (globalThis as { window?: unknown }).window = {
    location: {
      origin: 'http://localhost:3430',
      protocol: 'http:',
      host: 'localhost:3430',
      hostname: 'localhost',
      port: '3430',
      href: 'http://localhost:3430/',
      pathname: '/',
    },
  };
});

afterEach(() => {
  globalThis.fetch = origFetch;
  (globalThis as { window?: unknown }).window = origWindow;
  vi.restoreAllMocks();
});

describe('WindowsLiveDriverCard refresh epoch fencing and locale stability', () => {
  it('does not re-fetch on locale switch and updates localized lock status in place', async () => {
    const host = makeHostStatus();
    const lockMsg = 'DESKTOP_LOCKED: 请在电脑上解锁 Windows 后重试。';
    let windowsFetchCount = 0;

    globalThis.fetch = vi.fn((input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('/v1/desktop/host-status')) {
        return Promise.resolve(jsonResponse({ ...host, report: host }));
      }
      if (url.includes('/v1/desktop/windows')) {
        windowsFetchCount += 1;
        return Promise.resolve(jsonResponse({ ok: false, driverAvailable: true, windows: [], error: lockMsg }));
      }
      return Promise.resolve(new Response('', { status: 404 }));
    }) as typeof fetch;

    renderCard('win32');
    runPendingEffects();
    await flushMicrotasks();

    let view = renderCard('win32');
    expect(windowsFetchCount).toBe(1);
    expect(view.html).toContain(getMessages('zh').winDesktopLocked);
    expect(view.html).toContain(lockMsg);

    // Switch locale from zh -> en: must NOT re-trigger useEffect / fetchDesktopSnapshot
    hookState.locale = 'en';
    view = renderCard('win32');
    expect(hookState.pendingEffects).toHaveLength(0);
    expect(windowsFetchCount).toBe(1);
    expect(view.html).toContain(getMessages('en').winDesktopLocked);
    expect(view.html).not.toContain(getMessages('zh').winDesktopLocked);
    expect(view.html).toContain(lockMsg);
  });

  it('ignores stale earlier refresh that resolves after a newer DESKTOP_LOCKED refresh', async () => {
    const notepad = makeWindow({ hwnd: 101, exeName: 'notepad.exe' });
    const host = makeHostStatus();
    const lockMsg = 'DESKTOP_LOCKED: 请在电脑上解锁 Windows 后重试。';
    const pendingWindowsResolvers: Array<(res: Response) => void> = [];

    globalThis.fetch = vi.fn((input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('/v1/desktop/host-status')) {
        return Promise.resolve(jsonResponse({ ...host, report: host }));
      }
      if (url.includes('/v1/desktop/windows')) {
        return new Promise<Response>((resolve) => {
          pendingWindowsResolvers.push(resolve);
        });
      }
      return Promise.resolve(new Response('', { status: 404 }));
    }) as typeof fetch;

    // 1. Mount triggers refresh A (remains pending)
    let view = renderCard('win32');
    runPendingEffects();
    await flushMicrotasks();
    expect(pendingWindowsResolvers).toHaveLength(1);

    // 2. Start overlapping refresh B while A is still in flight
    view = renderCard('win32');
    const refreshBtn = findButtonByText(view.tree, '扫描中');
    expect(refreshBtn).not.toBeNull();
    refreshBtn?.props.onClick?.();
    await flushMicrotasks();
    expect(pendingWindowsResolvers).toHaveLength(2);

    // 3. Newer refresh B finishes FIRST with DESKTOP_LOCKED
    pendingWindowsResolvers[1](
      jsonResponse({ ok: false, driverAvailable: true, windows: [], error: lockMsg }),
    );
    await flushMicrotasks();
    view = renderCard('win32');
    expect(view.html).toContain('桌面已锁屏');
    expect(view.html).toContain(lockMsg);
    expect(view.html).not.toContain('notepad.exe');
    expect(findButtonByText(view.tree, '刷新窗口')?.props.disabled).toBe(false);

    // 4. Stale refresh A resolves LATE with old unlocked windows -> must be ignored
    pendingWindowsResolvers[0](
      jsonResponse({ ok: true, driverAvailable: true, windows: [notepad] }),
    );
    await flushMicrotasks();
    view = renderCard('win32');
    expect(view.html).toContain('桌面已锁屏');
    expect(view.html).toContain(lockMsg);
    expect(view.html).not.toContain('notepad.exe');
    expect(findButtonByText(view.tree, '刷新窗口')?.props.disabled).toBe(false);
  });

  it('keeps loading=true when stale refresh A settles while newer refresh B is still in flight', async () => {
    const notepad = makeWindow({ hwnd: 101, exeName: 'notepad.exe' });
    const host = makeHostStatus();
    const lockMsg = 'DESKTOP_LOCKED: 请在电脑上解锁 Windows 后重试。';
    const pendingWindowsResolvers: Array<(res: Response) => void> = [];

    globalThis.fetch = vi.fn((input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('/v1/desktop/host-status')) {
        return Promise.resolve(jsonResponse({ ...host, report: host }));
      }
      if (url.includes('/v1/desktop/windows')) {
        return new Promise<Response>((resolve) => {
          pendingWindowsResolvers.push(resolve);
        });
      }
      return Promise.resolve(new Response('', { status: 404 }));
    }) as typeof fetch;

    // 1. Mount triggers refresh A; overlapping click triggers refresh B
    renderCard('win32');
    runPendingEffects();
    await flushMicrotasks();
    let view = renderCard('win32');
    findButtonByText(view.tree, '扫描中')?.props.onClick?.();
    await flushMicrotasks();
    expect(pendingWindowsResolvers).toHaveLength(2);

    // 2. Older refresh A finishes FIRST while B is still pending -> state ignored AND loading stays true
    pendingWindowsResolvers[0](
      jsonResponse({ ok: true, driverAvailable: true, windows: [notepad] }),
    );
    await flushMicrotasks();
    view = renderCard('win32');
    expect(view.html).not.toContain('notepad.exe');
    expect(findButtonByText(view.tree, '扫描中')?.props.disabled).toBe(true);

    // 3. Newer refresh B resolves -> updates alert and clears loading
    pendingWindowsResolvers[1](
      jsonResponse({ ok: false, driverAvailable: true, windows: [], error: lockMsg }),
    );
    await flushMicrotasks();
    view = renderCard('win32');
    expect(view.html).toContain('桌面已锁屏');
    expect(view.html).toContain(lockMsg);
    expect(findButtonByText(view.tree, '刷新窗口')?.props.disabled).toBe(false);
  });
});
