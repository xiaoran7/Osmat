import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, expect, it, vi } from 'vitest';
import { browseRemoteFsDirs, createRemoteFsDir, selectRemoteFsWorkspace } from '../src/lib/agenthubRemoteClient';
import * as api from '../src/state/productApiClient';
import { useProductStoreAux } from '../src/state/useProductStoreAux';

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it('keeps the 30-second deadline alongside caller cancellation for all folder operations', async () => {
  const deadline = new AbortController();
  const timeout = vi.spyOn(AbortSignal, 'timeout').mockReturnValue(deadline.signal);
  vi.stubGlobal('fetch', (_url: string, init: RequestInit) => new Promise((_resolve, reject) => {
    init.signal!.addEventListener('abort', () => reject(init.signal!.reason));
  }));
  const source = new AbortController();
  const browse = browseRemoteFsDirs('a', '/dir', source.signal);
  const mkdir = createRemoteFsDir('a', '/dir', 'child', source.signal);
  const select = selectRemoteFsWorkspace('a', '/dir', source.signal);
  expect(timeout.mock.calls.length).toBeGreaterThanOrEqual(3);
  expect(timeout.mock.calls.every(([ms]) => ms === 30_000)).toBe(true);
  deadline.abort(new DOMException('deadline', 'TimeoutError'));
  await expect(browse).resolves.toMatchObject({ ok: false, status: 408, errorCode: 'REQUEST_TIMEOUT' });
  await expect(mkdir).resolves.toMatchObject({ ok: false, status: 0, errorCode: 'REQUEST_TIMEOUT' });
  await expect(select).resolves.toMatchObject({ ok: false, status: 0, errorCode: 'REQUEST_TIMEOUT' });
  expect(source.signal.aborted).toBe(false);
});

it('discards selection after switching session, closing the menu or starting another selection', async () => {
  const activeSessionIdRef = { current: 'A' };
  const setWorkspace = vi.fn();
  const setSessions = vi.fn();
  let select!: ReturnType<typeof useProductStoreAux>['selectWorkspacePath'];
  function Probe() {
    select = useProductStoreAux({
      activeSessionIdRef, selectedWorkspacePath: '', setSelectedWorkspacePathState: setWorkspace, setSessions,
      pushToast: vi.fn(), addQuote: vi.fn(), setHostCapabilities: vi.fn(),
    }).selectWorkspacePath;
    return null;
  }
  renderToStaticMarkup(createElement(Probe));
  const pending = Promise.withResolvers<Awaited<ReturnType<typeof api.selectProductWorkspace>>>();
  vi.spyOn(api, 'selectProductWorkspace').mockReturnValue(pending.promise);
  const update = vi.spyOn(api, 'updateProductSession');
  const reply = { ok: true, created: true, workspace: { id: 'a', label: 'a', path: '/a', exists: true } };
  const first = select('/a');
  activeSessionIdRef.current = 'B';
  pending.resolve(reply);
  expect((await first).ok).toBe(false);
  const menu = new AbortController();
  const cancelled = select('/a', menu.signal);
  menu.abort();
  expect((await cancelled).ok).toBe(false);
  const old = select('/a');
  vi.mocked(api.selectProductWorkspace).mockResolvedValue({ ok: false });
  await select('/b');
  expect((await old).ok).toBe(false);
  expect(setWorkspace).not.toHaveBeenCalled();
  expect(setSessions).not.toHaveBeenCalled();
  expect(update).not.toHaveBeenCalled();
});
