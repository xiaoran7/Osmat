import type { ReactElement, ReactNode } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  getDesktopGlobalHotkey,
  setDesktopGlobalHotkey,
} from '../src/utils/tauriHostBridge';
import { eventToDesktopAccelerator } from '../src/components/DesktopHotkeySettingRow';

describe('desktop global hotkey bridge & accelerator conversion', () => {
  const originalWindow = globalThis.window;

  afterEach(() => {
    if (originalWindow === undefined) {
      delete (globalThis as { window?: unknown }).window;
    } else {
      Object.defineProperty(globalThis, 'window', {
        value: originalWindow,
        configurable: true,
        writable: true,
      });
    }
  });

  it('returns null / unavailable when Tauri host bridge is inactive', async () => {
    Object.defineProperty(globalThis, 'window', {
      value: {},
      configurable: true,
      writable: true,
    });

    await expect(getDesktopGlobalHotkey()).resolves.toBeNull();
    const res = await setDesktopGlobalHotkey(true, 'Alt+Space');
    expect(res.ok).toBe(false);
    expect(res.errorCode).toBe('host_unavailable');
  });

  it('invokes osmat_get_global_hotkey and osmat_set_global_hotkey via __TAURI_INTERNALS__', async () => {
    const invoke = vi.fn(async (cmd: string, args?: Record<string, unknown>) => {
      if (cmd === 'osmat_get_global_hotkey') {
        return { enabled: true, accelerator: 'Alt+Space', registered: true };
      }
      if (cmd === 'osmat_set_global_hotkey') {
        if (args?.accelerator === 'Ctrl+Shift+O') {
          return {
            ok: false,
            enabled: true,
            accelerator: 'Alt+Space',
            registered: true,
            errorCode: 'hotkey_conflict',
            error: 'Already in use',
          };
        }
        return {
          ok: true,
          enabled: Boolean(args?.enabled),
          accelerator: String(args?.accelerator ?? ''),
          registered: Boolean(args?.enabled),
        };
      }
      return null;
    });

    Object.defineProperty(globalThis, 'window', {
      value: { __TAURI_INTERNALS__: { invoke } },
      configurable: true,
      writable: true,
    });

    const initial = await getDesktopGlobalHotkey();
    expect(initial).toEqual({ enabled: true, accelerator: 'Alt+Space', registered: true });

    const conflict = await setDesktopGlobalHotkey(true, 'Ctrl+Shift+O');
    expect(conflict.ok).toBe(false);
    expect(conflict.errorCode).toBe('hotkey_conflict');
    expect(conflict.accelerator).toBe('Alt+Space');

    const updated = await setDesktopGlobalHotkey(true, 'Alt+K');
    expect(updated).toEqual({
      ok: true,
      enabled: true,
      accelerator: 'Alt+K',
      registered: true,
    });
  });

  it('converts keyboard events to Windows global accelerator strings via eventToShortcutCombo', () => {
    expect(
      eventToDesktopAccelerator({
        key: ' ',
        code: 'Space',
        ctrlKey: false,
        metaKey: false,
        altKey: true,
        shiftKey: false,
      }),
    ).toBe('Alt+Space');

    expect(
      eventToDesktopAccelerator({
        key: 'o',
        code: 'KeyO',
        ctrlKey: true,
        metaKey: false,
        altKey: false,
        shiftKey: true,
      }),
    ).toBe('Ctrl+Shift+O');

    expect(
      eventToDesktopAccelerator({
        key: 'k',
        code: 'KeyK',
        ctrlKey: false,
        metaKey: true,
        altKey: false,
        shiftKey: false,
      }),
    ).toBe('Win+K');

    // Bare key without modifiers is rejected.
    expect(
      eventToDesktopAccelerator({
        key: 'o',
        code: 'KeyO',
        ctrlKey: false,
        metaKey: false,
        altKey: false,
        shiftKey: false,
      }),
    ).toBeNull();
  });
});

function collectElements(
  node: ReactNode,
  out: ReactElement<Record<string, unknown>>[] = [],
): ReactElement<Record<string, unknown>>[] {
  if (!node || typeof node !== 'object') return out;
  if (Array.isArray(node)) {
    for (const child of node) collectElements(child, out);
    return out;
  }
  const el = node as ReactElement<Record<string, unknown>>;
  if (el.props) {
    out.push(el);
    collectElements(el.props.children as ReactNode, out);
  }
  return out;
}

async function mountDesktopHotkeyRow(isEn: boolean) {
  vi.resetModules();
  const refs: Array<{ current: unknown }> = [];
  const states: Array<{ value: unknown }> = [];
  const ids: string[] = [];
  let refIdx = 0;
  let stateIdx = 0;
  let idIdx = 0;
  const onToast = vi.fn();

  vi.doMock('react', async () => {
    const actual = await vi.importActual<typeof import('react')>('react');
    return {
      ...actual,
      useId: () => {
        const idx = idIdx++;
        if (!ids[idx]) ids[idx] = `:hotkey-test-${idx}:`;
        return ids[idx]!;
      },
      useRef: <T,>(init: T) => {
        const idx = refIdx++;
        if (!refs[idx]) refs[idx] = { current: init };
        return refs[idx];
      },
      useState: <T,>(init: T | (() => T)) => {
        const idx = stateIdx++;
        if (!states[idx]) {
          states[idx] = { value: typeof init === 'function' ? (init as () => T)() : init };
        }
        return [
          states[idx]!.value as T,
          (next: T | ((prev: T) => T)) => {
            states[idx]!.value =
              typeof next === 'function' ? (next as (prev: T) => T)(states[idx]!.value as T) : next;
          },
        ] as const;
      },
      useEffect: () => {},
    };
  });

  const { DesktopHotkeySettingRow } = await import('../src/components/DesktopHotkeySettingRow');
  const render = () => {
    refIdx = 0;
    stateIdx = 0;
    idIdx = 0;
    const tree = DesktopHotkeySettingRow({ isEn, onToast });
    const elements = collectElements(tree);
    const recordButton = elements.find(
      (el) => el.type === 'button' && String(el.props.className ?? '').includes('shortcuts-record-btn'),
    );
    const statusRegion = elements.find((el) => el.props.role === 'status');
    return { recordButton, statusRegion };
  };

  return {
    render,
    cleanup: () => {
      vi.doUnmock('react');
      vi.resetModules();
    },
  };
}

describe('DesktopHotkeySettingRow toggle button accessibility (zh & en)', () => {
  it.each([
    {
      locale: 'zh',
      isEn: false,
      expectedLabel: '修改全局唤起快捷键（当前 Alt+Space）',
      expectedHint: '请按下组合键，按 Esc 取消',
    },
    {
      locale: 'en',
      isEn: true,
      expectedLabel: 'Change global summon hotkey (Alt+Space)',
      expectedHint: 'Press shortcut combination, Escape to cancel',
    },
  ])(
    'keeps accessible name stable and exposes recording status via aria-describedby in $locale',
    async ({ isEn, expectedLabel, expectedHint }) => {
      const harness = await mountDesktopHotkeyRow(isEn);
      try {
        // Idle state: aria-pressed=false, stable aria-label, no aria-describedby, empty live status
        const idle = harness.render();
        expect(idle.recordButton).toBeDefined();
        expect(idle.statusRegion).toBeDefined();
        expect(idle.recordButton!.props['aria-pressed']).toBe(false);
        expect(idle.recordButton!.props['aria-label']).toBe(expectedLabel);
        expect(idle.recordButton!.props['aria-describedby']).toBeUndefined();
        expect(idle.statusRegion!.props['aria-live']).toBe('polite');
        expect(idle.statusRegion!.props['aria-atomic']).toBe('true');
        expect(idle.statusRegion!.props.children).toBe('');

        // Enter recording state: aria-pressed=true, same stable aria-label, aria-describedby points to live status
        (idle.recordButton!.props.onClick as () => void)();
        const recording = harness.render();
        expect(recording.recordButton!.props['aria-pressed']).toBe(true);
        expect(recording.recordButton!.props['aria-label']).toBe(expectedLabel);
        expect(recording.recordButton!.props['aria-describedby']).toBe(recording.statusRegion!.props.id);
        expect(recording.statusRegion!.props.children).toBe(expectedHint);

        // Toggle back to idle: aria-pressed=false, aria-label still unchanged, aria-describedby cleared
        (recording.recordButton!.props.onClick as () => void)();
        const restored = harness.render();
        expect(restored.recordButton!.props['aria-pressed']).toBe(false);
        expect(restored.recordButton!.props['aria-label']).toBe(expectedLabel);
        expect(restored.recordButton!.props['aria-describedby']).toBeUndefined();
        expect(restored.statusRegion!.props.children).toBe('');
      } finally {
        harness.cleanup();
      }
    },
  );
});
