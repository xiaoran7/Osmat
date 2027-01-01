import { afterEach, expect, it, vi } from 'vitest';
import { measureTurnLayout } from '../src/utils/turnLayout';

afterEach(() => vi.unstubAllGlobals());

it('reuses exact heights only for settled rows of the same transcript, width, scale and preferences', () => {
  let resize: () => void;
  vi.stubGlobal('ResizeObserver', class {
    constructor(callback: () => void) { resize = callback; }
    observe() { resize(); }
    disconnect() {}
  });
  const style = { zoom: '1.25' };
  vi.stubGlobal('document', { documentElement: { style } });
  const row = (height: number, dynamic = false) => ({
    getBoundingClientRect: vi.fn(() => ({ height })),
    querySelector: () => dynamic ? {} : null,
    style: {
      contentVisibility: '',
      containIntrinsicBlockSize: '',
      removeProperty(name: string) {
        if (name === 'content-visibility') this.contentVisibility = '';
        if (name === 'contain-intrinsic-block-size') this.containIntrinsicBlockSize = '';
      },
    },
  });
  const stable = row(320.625);
  const dynamic = row(410, true);
  const tail = row(60);
  let width = 900;
  const list = {
    querySelectorAll: () => [stable, dynamic, tail],
    getBoundingClientRect: () => ({ width }),
  } as unknown as HTMLElement;
  const messages = [{ id: 'a' }];
  measureTurnLayout(list, messages, 'default')();
  const leave = measureTurnLayout(list, messages, 'default');
  expect(stable.style.containIntrinsicBlockSize).toBe('auto 256.5px');
  expect(stable.style.contentVisibility).toBe('auto');
  expect(stable.getBoundingClientRect).toHaveBeenCalledTimes(1);
  expect(dynamic.style.contentVisibility).toBe('');
  expect(tail.style.contentVisibility).toBe('');
  width = 600;
  resize!();
  expect(stable.style.contentVisibility).toBe('');
  leave();
  const remount = measureTurnLayout(list, messages, 'default');
  expect(stable.style.contentVisibility).toBe('auto');
  remount();
  expect(stable.style.contentVisibility).toBe('');
  for (const [source, prefs, scale] of [
    [messages, 'large', '1.25'],
    [messages, 'large', '1'],
    [[...messages], 'large', '1'],
  ] as const) {
    style.zoom = scale;
    const cleanup = measureTurnLayout(list, source, prefs);
    expect(stable.style.contentVisibility).toBe('');
    cleanup();
  }
});
