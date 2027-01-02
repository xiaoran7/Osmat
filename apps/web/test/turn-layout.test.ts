import { afterEach, expect, it, vi } from 'vitest';
import { useTurnLayout } from '../src/utils/turnLayout';
import { readMessageAnchor } from '../src/utils/experienceContinuity';

const hooks = await vi.hoisted(async () => (await import('./helpers/reactHookHarness')).createReactHookHarness());
vi.mock('react', async original => ({
  ...await original<typeof import('react')>(),
  useState: hooks.useState,
  useLayoutEffect: hooks.useEffect,
}));
vi.mock('../src/utils/experienceContinuity', () => ({
  readScrollPosition: () => 8400,
  readMessageAnchor: vi.fn(),
}));

afterEach(() => {
  hooks.reset();
  vi.unstubAllGlobals();
  vi.resetAllMocks();
});

function timeline() {
  let resize: () => void;
  vi.stubGlobal('ResizeObserver', class {
    constructor(callback: () => void) { resize = callback; }
    observe() {}
    disconnect() {}
  });
  const style = { zoom: '1.25' };
  vi.stubGlobal('document', { documentElement: { style } });
  const messages = Array.from({ length: 60 }, (_, index) => ({ id: String(index) }));
  const host = Object.assign(new EventTarget(), {
    scrollTop: 8400, clientHeight: 600,
    getBoundingClientRect: () => ({ top: 50, bottom: 800, height: 750 }),
    querySelector: (selector: string) => selector.includes('timeline') ? list : null,
  });
  const rows = messages.map((message, index) => ({
    dataset: { turnGap: message.id },
    querySelector: () => index === 2 ? {} : null,
    getBoundingClientRect: () => {
      const top = (index * 280 - host.scrollTop) * 1.25 + 50;
      return { top, height: 320.625, bottom: top + 320.625 };
    },
  }));
  let gaps: number[] | undefined;
  const list = {
    width: 900,
    getBoundingClientRect: () => ({ width: list.width }),
    querySelectorAll: (selector: string) => selector.includes('turn-gap') ? rows.filter((_, index) => gaps?.[index]) : rows,
  };
  const getHost = () => host as unknown as HTMLElement;
  const view = { source: messages as typeof messages | undefined, layout: 'default', scope: 'local:test' };
  const options = { keepTail: false, finding: false, matchTurn: -1 };
  const enter = () => hooks.mount(() => {
    gaps = useTurnLayout(getHost, view.source, view.scope, view.layout, rows.length, options);
    return gaps;
  });
  expect(enter().get()).toBeUndefined();
  resize!();
  return { host, list, style, view, options, enter, resize: () => resize() };
}

it('retains exact space and dynamic rows, and reveals jumps without evicting visited turns', async () => {
  const { host, enter, view } = timeline();
  const session = enter();
  expect(session.get()?.[0]).toBe(256.5);
  for (const index of [2, 29, 30, 31, 32]) expect(session.get()?.[index]).toBe(0);
  expect(session.get()?.[59]).toBe(256.5);
  host.scrollTop = 0;
  host.dispatchEvent(new Event('scroll'));
  await Promise.resolve();
  expect(session.get()?.[0]).toBe(0);
  expect(session.get()?.[30]).toBe(0);
  expect(session.get()?.[52]).toBe(256.5);
  const source = view.source;
  view.source = undefined;
  expect(session.rerender()).toBeUndefined();
  view.source = source;
  expect(session.rerender()).toBeUndefined();
});

it('keeps a live tail mounted and restores an idle tail when scrolled to the end', async () => {
  const { host, enter, options } = timeline();
  options.keepTail = true;
  expect(enter().get()?.[59]).toBe(0);
  options.keepTail = false;
  const session = enter();
  expect(session.get()?.[59]).toBe(256.5);
  host.scrollTop = 16180;
  host.dispatchEvent(new Event('scroll'));
  await Promise.resolve();
  expect(session.get()?.[59]).toBe(0);
  expect(session.get()?.[30]).toBe(0);
});

it('opening find keeps gaps and stepping mounts only the requested turns before scrolling', async () => {
  const { enter, options, host } = timeline();
  const session = enter();
  const initial = session.get();
  options.finding = true;
  expect(session.rerender()).toBe(initial);
  for (const index of [0, 59, 0]) {
    options.matchTurn = index;
    session.rerender();
    await Promise.resolve();
    expect(session.get()?.[index]).toBe(0);
    expect(session.get()?.[1]).toBe(256.5);
    expect(session.get()?.[58]).toBe(256.5);
  }
  options.finding = false;
  options.matchTurn = -1;
  session.rerender();
  host.scrollTop = 0;
  host.dispatchEvent(new Event('scroll'));
  await Promise.resolve();
  for (const index of [0, 1, 30, 59]) expect(session.get()?.[index]).toBe(0);
  expect(session.get()?.[58]).toBe(256.5);
});

it('discards gaps on resize or if the saved message cannot be found', async () => {
  const { list, resize, enter } = timeline();
  const session = enter();
  list.width = 600;
  resize();
  await Promise.resolve();
  expect(session.get()).toBeUndefined();
  resize();
  expect(enter().get()?.[0]).toBe(256.5);
  vi.mocked(readMessageAnchor).mockReturnValue({ id: 'missing', offset: 0 });
  const changed = enter();
  await Promise.resolve();
  expect(changed.get()).toBeUndefined();
});

it('requires the same transcript, scope, display preferences and zoom', () => {
  const { view, style, enter } = timeline();
  const source = view.source!;
  view.source = [...source];
  expect(enter().get()).toBeUndefined();
  view.source = source;
  view.scope = 'local:other';
  expect(enter().get()).toBeUndefined();
  view.scope = 'local:test';
  view.layout = 'large';
  expect(enter().get()).toBeUndefined();
  view.layout = 'default';
  style.zoom = '1';
  expect(enter().get()).toBeUndefined();
});
