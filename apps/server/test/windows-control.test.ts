import { execFile } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { dispatchDesktopTool } from '@osmat/harness';
import {
  ControlBrowser,
  ControlBrowserError,
  findControlBrowser,
  resetControlBrowserCacheForTest,
} from '../src/control-browser.js';
import { formatControlError, handleControlMcpLine } from '../src/control-mcp.js';
import { DesktopNativeBridge } from '../src/desktop-bridge.js';
import { createDesktopHandlers } from '../src/production-executors.js';
import { LocalOsmatRunnerDirectClient } from '../src/local-runner-direct.js';

const { execFileMock, setRealExecFile, resetExecFileMock } = vi.hoisted(() => {
  let realExecFile: typeof execFile | undefined;
  const mock = vi.fn((...args: Parameters<typeof execFile>) => realExecFile!(...args));
  return {
    execFileMock: mock,
    setRealExecFile: (fn: typeof execFile) => {
      realExecFile = fn;
    },
    resetExecFileMock: () => {
      mock.mockReset();
      mock.mockImplementation((...args: Parameters<typeof execFile>) => realExecFile!(...args));
    },
  };
});

vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  setRealExecFile(actual.execFile);
  resetExecFileMock();
  return { ...actual, execFile: execFileMock };
});

beforeEach(() => {
  resetControlBrowserCacheForTest();
});

afterEach(() => {
  resetControlBrowserCacheForTest();
});

it('checks the selected local session only and hides unrelated Runner data', async () => {
  const fetchImpl = vi.fn(async () => Response.json({
    type: 'codex_control',
    result: { state: 'partial', tools: ['browser', 'other'], shared: true, config: 'private' },
  }));
  type Options = ConstructorParameters<typeof LocalOsmatRunnerDirectClient>[0];
  const client = new LocalOsmatRunnerDirectClient({
    runnerSidecar: {
      getStatus: async () => ({ running: true, deviceId: 'local', hostGeneration: 'g', port: 4200 }),
      getCandidateLocalWebTokens: () => ['test-token'],
    } as unknown as Options['runnerSidecar'],
    productStore: {} as Options['productStore'],
    fetchImpl,
  });
  expect(await client.codexControlStatus('elsewhere', 'a')).toEqual({ state: 'remote' });
  expect(fetchImpl).not.toHaveBeenCalled();
  expect(await client.codexControlStatus('local', 'a&b')).toEqual({ state: 'partial', tools: ['browser'], shared: true });
  expect(fetchImpl).toHaveBeenCalledWith('http://127.0.0.1:4200/api/codex-control?hub_session_id=a%26b',
    expect.objectContaining({ headers: expect.objectContaining({ Authorization: 'Bearer test-token' }) }));
});

it('rejects malformed actuation before invoking the driver while preserving an explicit clear', async () => {
  const driver = new DesktopNativeBridge({
    driverBinPath: process.execPath,
    runnerOverride: async () => ({ stdout: '{"ok":true}', stderr: '', exitCode: 0 }),
  });
  const handlers = createDesktopHandlers(driver);
  const session = vi.spyOn(driver, 'desktopSession').mockResolvedValue({ ok: true, state: 'ready' });
  const setValue = { action: 'set_value_uia' as const, hwnd: 42, refId: '@e3' };
  for (const input of [
    setValue, { ...setValue, value: 12 }, { ...setValue, value: null }, { ...setValue, value: '\0' },
    { ...setValue, value: 'abc', refId: '' }, { action: 'send_keys', hwnd: '42', mode: 'bad', keys: 'Esc' },
    { action: 'click_point', hwnd: '42', x: 1, y: 1, button: 'invalid' },
    { action: 'scroll_point', hwnd: '42', x: 1, y: 1 },
  ]) {
    expect((await dispatchDesktopTool('desktop_act', input, handlers, false)).isError).toBe(true);
  }
  expect((await driver.actuateWindow(setValue)).ok).toBe(false);
  expect(driver.getRecentInvocations()).toHaveLength(0);
  expect(session).not.toHaveBeenCalled();
  for (const value of ['', '  文本  ']) {
    expect((await dispatchDesktopTool('desktop_act', { ...setValue, value }, handlers, false)).isError).toBe(false);
    expect(driver.getRecentInvocations().at(-1)?.args.slice(-2)).toEqual(['--value', value]);
  }
});

it('respects explicit browser paths including spaces and rejects relative or missing executables', async () => {
  const dir = mkdtempSync(join(tmpdir(), '浏览器 path '));
  const file = join(dir, 'chrome.exe');
  try {
    vi.stubEnv('OSMAT_CONTROL_BROWSER', 'chrome.exe');
    expect(await findControlBrowser()).toBeUndefined();
    vi.stubEnv('OSMAT_CONTROL_BROWSER', file);
    expect(await findControlBrowser()).toBeUndefined();
    writeFileSync(file, '');
    expect(await findControlBrowser()).toBe(file);
  } finally {
    vi.unstubAllEnvs();
    rmSync(dir, { recursive: true, force: true });
  }
});

it('resolves standard install paths without PowerShell, caches hits, invalidates missing files, and isolates overrides', async () => {
  const root = mkdtempSync(join(tmpdir(), 'osmat-browser-cache-'));
  const hostChromeDir = join(root, 'HostProgramFiles', 'Google', 'Chrome', 'Application');
  const hostChromeExe = join(hostChromeDir, 'chrome.exe');
  const chromeDir = join(root, 'ProgramFiles', 'Google', 'Chrome', 'Application');
  const chromeExe = join(chromeDir, 'chrome.exe');
  const edgeDir = join(root, 'LocalAppData', 'Microsoft', 'Edge', 'Application');
  const edgeExe = join(edgeDir, 'msedge.exe');
  const overrideExe = join(root, 'custom.exe');
  mkdirSync(hostChromeDir, { recursive: true });
  mkdirSync(chromeDir, { recursive: true });
  mkdirSync(edgeDir, { recursive: true });
  writeFileSync(hostChromeExe, '');
  writeFileSync(chromeExe, '');
  writeFileSync(edgeExe, '');
  writeFileSync(overrideExe, '');

  const platformSpy = vi.spyOn(process, 'platform', 'get').mockReturnValue('win32');
  vi.stubEnv('OSMAT_CONTROL_BROWSER', '');
  vi.stubEnv('SystemRoot', root);
  vi.stubEnv('ProgramFiles', join(root, 'HostProgramFiles'));
  vi.stubEnv('ProgramFiles(x86)', '');
  vi.stubEnv('LOCALAPPDATA', '');
  execFileMock.mockClear();

  try {
    // Simulate a pre-warmed host Chrome cache (as populated by top-level win32 test guard) and verify reset isolates it.
    expect(await findControlBrowser()).toBe(hostChromeExe);
    resetControlBrowserCacheForTest();
    vi.stubEnv('ProgramFiles', join(root, 'ProgramFiles'));
    vi.stubEnv('LOCALAPPDATA', join(root, 'LocalAppData'));

    // Fast-path hits standard install path without invoking PowerShell.
    expect(await findControlBrowser()).toBe(chromeExe);
    expect(execFileMock).not.toHaveBeenCalled();

    // OSMAT_CONTROL_BROWSER override neither reads nor corrupts the auto-discovery cache.
    vi.stubEnv('OSMAT_CONTROL_BROWSER', overrideExe);
    expect(await findControlBrowser()).toBe(overrideExe);
    vi.stubEnv('OSMAT_CONTROL_BROWSER', join(root, 'missing.exe'));
    expect(await findControlBrowser()).toBeUndefined();
    vi.stubEnv('OSMAT_CONTROL_BROWSER', '');

    // Cache hit still serves chromeExe even when env roots are cleared.
    vi.stubEnv('ProgramFiles', '');
    expect(await findControlBrowser()).toBe(chromeExe);
    expect(execFileMock).not.toHaveBeenCalled();

    // Removing the cached executable invalidates the cache and falls through to remaining roots.
    rmSync(chromeExe, { force: true });
    expect(await findControlBrowser()).toBe(edgeExe);
    expect(execFileMock).not.toHaveBeenCalled();

    // Removing the last standard path triggers PowerShell fallback and does not cache undefined.
    rmSync(edgeExe, { force: true });
    const registryExe = join(root, 'registry-chrome.exe');
    execFileMock.mockImplementation((...args: unknown[]) => {
      const cb = args.at(-1) as (err: Error | null, stdout: string, stderr: string) => void;
      setTimeout(() => cb(null, `"${registryExe}"\r\n`, ''), 10);
      return {} as ReturnType<typeof execFile>;
    });
    expect(await findControlBrowser()).toBeUndefined();
    expect(execFileMock).toHaveBeenCalledTimes(1);

    // Once the browser executable appears, retry succeeds immediately and caches it.
    writeFileSync(registryExe, '');
    expect(await findControlBrowser()).toBe(registryExe);
    expect(execFileMock).toHaveBeenCalledTimes(2);
    expect(await findControlBrowser()).toBe(registryExe);
    expect(execFileMock).toHaveBeenCalledTimes(2);
  } finally {
    platformSpy.mockRestore();
    vi.unstubAllEnvs();
    resetExecFileMock();
    rmSync(root, { recursive: true, force: true });
  }
});

it('keeps the event loop responsive while async PowerShell browser discovery runs', async () => {
  const root = mkdtempSync(join(tmpdir(), 'osmat-browser-async-'));
  const registryExe = join(root, 'async-chrome.exe');
  writeFileSync(registryExe, '');
  const platformSpy = vi.spyOn(process, 'platform', 'get').mockReturnValue('win32');
  vi.stubEnv('OSMAT_CONTROL_BROWSER', '');
  vi.stubEnv('SystemRoot', root);
  vi.stubEnv('ProgramFiles', '');
  vi.stubEnv('ProgramFiles(x86)', '');
  vi.stubEnv('LOCALAPPDATA', '');
  execFileMock.mockClear();

  execFileMock.mockImplementation((file: unknown, args: unknown, opts: unknown, cb: unknown) => {
    expect(String(file)).toMatch(/powershell\.exe$/i);
    expect(Array.isArray(args)).toBe(true);
    expect(opts).toMatchObject({ windowsHide: true, timeout: 2_500, encoding: 'utf8' });
    const done = cb as (err: Error | null, stdout: string, stderr: string) => void;
    setTimeout(() => done(null, `${registryExe}\n`, ''), 45);
    return {} as ReturnType<typeof execFile>;
  });

  try {
    let ticks = 0;
    const timer = setInterval(() => {
      ticks += 1;
    }, 5);
    try {
      const [found, concurrentWork] = await Promise.all([
        findControlBrowser(),
        new Promise<string>(resolve => setTimeout(() => resolve('desktop-ready'), 15)),
      ]);
      expect(found).toBe(registryExe);
      expect(concurrentWork).toBe('desktop-ready');
      expect(ticks).toBeGreaterThanOrEqual(2);
    } finally {
      clearInterval(timer);
    }
  } finally {
    platformSpy.mockRestore();
    vi.unstubAllEnvs();
    resetExecFileMock();
    rmSync(root, { recursive: true, force: true });
  }
});

it('rediscovers a repaired driver and checks the current lock state on every retry', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'osmat-bridge-test-'));
  const file = join(dir, 'driver.mjs');
  vi.stubEnv('OSMAT_WIN_DRIVER_BIN', file);
  try {
    const driver = new DesktopNativeBridge();
    expect(await driver.desktopSession()).toMatchObject({ ok: false, state: 'missing' });
    writeFileSync(file, 'console.log(JSON.stringify({ok:true}))');
    expect(await driver.desktopSession()).toMatchObject({ ok: false, state: 'unavailable' });
    writeFileSync(file, 'console.log(JSON.stringify({ok:false,state:"locked",error:"DESKTOP_LOCKED"}))');
    expect(await driver.desktopSession()).toEqual({ ok: false, state: 'locked', error: 'DESKTOP_LOCKED' });
    writeFileSync(file, 'console.log(JSON.stringify({ok:true,state:"ready"}))');
    expect(await driver.desktopSession()).toEqual({ ok: true, state: 'ready' });
    expect(driver.getRecentInvocations().every(call => call.subcommand === 'desktop-session' && call.windowsHide)).toBe(true);
  } finally {
    vi.unstubAllEnvs();
    rmSync(dir, { recursive: true, force: true });
  }
});

it('rejects local files and stale browser actions before starting a browser', async () => {
  const browser = new ControlBrowser();
  await expect(browser.run({ action: 'open', url: 'file:///local' })).rejects.toMatchObject({
    name: 'ControlBrowserError',
    code: 'INVALID_INPUT',
    actionDispatched: false,
    doNotReplay: false,
    retryAction: 'none',
  });
  await expect(browser.run({ action: 'open', url: 'file:///local' })).rejects.toThrow('HTTP');
  for (const invalid of [
    { action: 'unknown' },
    { action: 'snapshot', offset: -1 },
    { action: 'click', offset: 1, tabId: 1, ref: 'e1' },
    { action: 'click', snapshotId: 0, tabId: 1, ref: 'e1' },
  ]) {
    await expect(browser.run(invalid)).rejects.toMatchObject({ code: 'INVALID_INPUT', retryAction: 'none' });
  }
  for (const codePoints of [[], [0], ['U+0000'], ['U+D800'], ['U+110000'], ['oops']]) {
    await expect(browser.run({ action: 'fill', codePoints })).rejects.toMatchObject({
      code: 'INVALID_INPUT',
      retryAction: 'none',
    });
  }
  await expect(browser.run({ action: 'click', tabId: 1, ref: 'e1' })).rejects.toMatchObject({
    code: 'BROWSER_DISCONNECTED',
    actionDispatched: false,
    doNotReplay: false,
    retryAction: 'control_status',
  });
});

function attachMockPage(page: Record<string, unknown>) {
  const browser = new ControlBrowser();
  const state = browser as unknown as {
    context: unknown;
    tabs: Map<number, unknown>;
    snapshots: WeakMap<object, { id: number; text: string }>;
  };
  state.context = {
    browser: () => ({ isConnected: () => true }),
    pages: () => [page],
  };
  state.tabs.set(1, page);
  state.snapshots.set(page, { id: 1, text: '- button "Submit" [ref=e4]' });
  return browser;
}

it('classifies post-dispatch timeouts, page.goto timeouts, and post-action snapshot failures accurately', async () => {
  const clickError = new Error([
    'locator.click: Timeout 5000ms exceeded.',
    'Call log:',
    '  - performing click action',
    '  - click action done',
    '  - waiting for scheduled navigations to finish',
  ].join('\n'));
  const pressError = new Error([
    'locator.press: Timeout 5000ms exceeded.',
    'Call log:',
    '  - waiting for locator(\'aria-ref=f2e3\')',
    '  - elementHandle.press("Enter")',
  ].join('\n'));
  const preDispatchError = new Error([
    'locator.click: Timeout 5000ms exceeded.',
    'Call log:',
    '  - waiting for locator(\'aria-ref=e999\')',
  ].join('\n'));
  const navTimeoutError = Object.assign(new Error('page.goto: Timeout 15000ms exceeded.'), { name: 'TimeoutError' });

  let closed = false;
  let clickBehavior: () => Promise<void> = async () => { throw clickError; };
  let pressBehavior: () => Promise<void> = async () => { throw pressError; };
  let gotoBehavior: () => Promise<void> = async () => { throw navTimeoutError; };
  let snapshotBehavior: () => Promise<string> = async () => '- text "ok"';
  let titleBehavior: () => Promise<string> = async () => 'Done';

  const page = {
    isClosed: () => closed,
    url: () => 'http://127.0.0.1/form',
    goto: () => gotoBehavior(),
    getByRef: (ref: string) => ({
      click: () => (ref === 'e999' ? Promise.reject(preDispatchError) : clickBehavior()),
      press: () => pressBehavior(),
      fill: async () => undefined,
      scrollIntoViewIfNeeded: async () => undefined,
    }),
    ariaSnapshot: () => snapshotBehavior(),
    title: () => titleBehavior(),
  };
  const browser = attachMockPage(page);

  // Invalid click ref must NOT delete cached snapshot before failing validation
  await expect(browser.run({ action: 'click', tabId: 1, ref: 'bad-ref' })).rejects.toMatchObject({ code: 'INVALID_INPUT' });
  await expect(browser.run({ action: 'click', tabId: 1, ref: 'e4', snapshotId: 1 })).rejects.toMatchObject({
    name: 'ControlBrowserError',
    code: 'ACTION_RECEIPT_INDETERMINATE',
    actionDispatched: true,
    doNotReplay: true,
    retryAction: 'snapshot',
  });

  await expect(browser.run({ action: 'navigate', tabId: 1, url: 'http://127.0.0.1/slow' })).rejects.toMatchObject({
    code: 'ACTION_TIMEOUT',
    actionDispatched: false,
    doNotReplay: false,
    retryAction: 'snapshot',
  });

  await expect(browser.run({ action: 'press', tabId: 1, ref: 'f2e3', text: 'Enter' })).rejects.toMatchObject({
    code: 'ACTION_RECEIPT_INDETERMINATE',
    actionDispatched: true,
    doNotReplay: true,
    retryAction: 'snapshot',
  });

  await expect(browser.run({ action: 'click', tabId: 1, ref: 'e999' })).rejects.toMatchObject({
    code: 'ACTION_TIMEOUT',
    actionDispatched: false,
    doNotReplay: false,
    retryAction: 'snapshot',
  });

  clickBehavior = async () => undefined;
  snapshotBehavior = async () => { throw new Error('Execution context was destroyed, most likely because of a navigation'); };
  await expect(browser.run({ action: 'click', tabId: 1, ref: 'e4' })).rejects.toMatchObject({
    code: 'ACTION_RECEIPT_INDETERMINATE',
    actionDispatched: true,
    doNotReplay: true,
    retryAction: 'snapshot',
  });

  snapshotBehavior = async () => '- text "ok"';
  titleBehavior = async () => {
    closed = true;
    throw new Error('Target page, context or browser has been closed');
  };
  await expect(browser.run({ action: 'click', tabId: 1, ref: 'e4' })).rejects.toMatchObject({
    code: 'ACTION_RECEIPT_INDETERMINATE',
    actionDispatched: true,
    doNotReplay: true,
    retryAction: 'tabs',
  });

  closed = false;
  await expect(browser.run({ action: 'click', tabId: 1, ref: 'e4', snapshotId: 999 })).rejects.toMatchObject({
    code: 'STALE_SNAPSHOT',
    actionDispatched: false,
    doNotReplay: false,
    retryAction: 'snapshot',
  });
  await expect(browser.run({ action: 'click', tabId: 999, ref: 'e4' })).rejects.toMatchObject({
    code: 'TAB_UNAVAILABLE',
    actionDispatched: false,
    doNotReplay: false,
    retryAction: 'tabs',
  });
});

it('formats structured ControlBrowserError responses in control-mcp and restricts retry: control_status', async () => {
  const indeterminate = formatControlError(new ControlBrowserError('ACTION_RECEIPT_INDETERMINATE: line1\nline2', {
    code: 'ACTION_RECEIPT_INDETERMINATE',
    actionDispatched: true,
    doNotReplay: true,
    retryAction: 'snapshot',
  }));
  expect(indeterminate).toEqual({
    ok: false,
    error: 'ACTION_RECEIPT_INDETERMINATE: line1',
    code: 'ACTION_RECEIPT_INDETERMINATE',
    actionDispatched: true,
    doNotReplay: true,
    nextStep: 'snapshot',
  });
  expect('retry' in indeterminate).toBe(false);

  const navTimeout = formatControlError(new ControlBrowserError('ACTION_TIMEOUT: nav', {
    code: 'ACTION_TIMEOUT',
    retryAction: 'snapshot',
  }));
  expect('retry' in navTimeout).toBe(false);

  const disconnected = formatControlError(new ControlBrowserError('BROWSER_DISCONNECTED: 请用 open 重新连接。', {
    code: 'BROWSER_DISCONNECTED',
    retryAction: 'control_status',
  }));
  expect(disconnected).toEqual({
    ok: false,
    error: 'BROWSER_DISCONNECTED: 请用 open 重新连接。',
    code: 'BROWSER_DISCONNECTED',
    actionDispatched: false,
    doNotReplay: false,
    nextStep: 'control_status',
    retry: 'control_status',
  });

  const unclassified = formatControlError(new Error('unexpected driver crash\nstack'));
  expect(unclassified).toEqual({
    ok: false,
    error: 'unexpected driver crash',
    retry: 'control_status',
  });

  const invalidReply = await handleControlMcpLine(JSON.stringify({
    jsonrpc: '2.0',
    id: 1,
    method: 'tools/call',
    params: { name: 'browser', arguments: { action: 'open', url: 'file:///etc/passwd' } },
  }));
  const invalidPayload = JSON.parse((invalidReply?.result as { content: { text: string }[] }).content[0]!.text);
  expect(invalidPayload).toMatchObject({
    ok: false,
    code: 'INVALID_INPUT',
    actionDispatched: false,
    doNotReplay: false,
    nextStep: 'none',
  });
  expect('retry' in invalidPayload).toBe(false);

  const disconnectedReply = await handleControlMcpLine(JSON.stringify({
    jsonrpc: '2.0',
    id: 2,
    method: 'tools/call',
    params: { name: 'browser', arguments: { action: 'click', tabId: 1, ref: 'e1' } },
  }));
  const disconnectedPayload = JSON.parse((disconnectedReply?.result as { content: { text: string }[] }).content[0]!.text);
  expect(disconnectedPayload).toMatchObject({
    ok: false,
    code: 'BROWSER_DISCONNECTED',
    nextStep: 'control_status',
    retry: 'control_status',
  });
});

it('releases the profile on disconnect but reports unrelated close failures', async () => {
  const browser = new ControlBrowser();
  const profile = mkdtempSync(join(tmpdir(), 'osmat-control-'));
  const close = vi.fn().mockRejectedValueOnce(new Error('Browser disconnected')).mockRejectedValue(new Error('other failure'));
  Object.assign(browser, { profile, context: { close } });
  await browser.close();
  expect(existsSync(profile)).toBe(false);
  await browser.close();
  expect(close).toHaveBeenCalledTimes(1);
  Object.assign(browser, { context: { close } });
  await expect(browser.close()).rejects.toThrow('other failure');
});

it('keeps tabs, popups, and concurrent open intact when probe() runs on a live context', async () => {
  const browser = new ControlBrowser();
  const state = browser as unknown as {
    context: unknown;
    tabs: Map<number, unknown>;
    register: (page: unknown) => void;
  };
  const makePage = (url: string, opts?: { closeThrows?: boolean }) => ({
    isClosed: () => false,
    url: () => url,
    title: async () => url,
    once: () => undefined,
    on: () => undefined,
    goto: async () => undefined,
    ariaSnapshot: async () => '- text "ok"',
    close: async () => {
      if (opts?.closeThrows) throw new Error('Target page, context or browser has been closed');
    },
  });
  const firstPage = makePage('http://127.0.0.1/first');
  const popupPage = makePage('http://127.0.0.1/popup');
  const pages: unknown[] = [firstPage];
  let newPageCalls = 0;
  let releaseProbeNewPage!: () => void;
  const probeNewPageGate = new Promise<void>(resolve => { releaseProbeNewPage = resolve; });
  let probeNewPageStarted!: () => void;
  const probeStarted = new Promise<void>(resolve => { probeNewPageStarted = resolve; });
  state.context = {
    browser: () => ({ isConnected: () => true }),
    pages: () => pages,
    newPage: async () => {
      newPageCalls++;
      if (newPageCalls === 1) {
        probeNewPageStarted();
        await probeNewPageGate;
      }
      const next = newPageCalls === 1
        ? makePage('about:blank', { closeThrows: true })
        : makePage('about:blank');
      pages.push(next);
      state.register(next);
      return next;
    },
  };
  state.register(firstPage);
  expect(Array.from(state.tabs.keys())).toEqual([1]);

  const probePromise = browser.probe();
  await probeStarted;
  // Interleave both a popup page event and a concurrent open while probe() is inside context.newPage().
  state.register(popupPage);
  const openPromise = browser.run({ action: 'open', url: 'http://127.0.0.1/second' });
  releaseProbeNewPage();

  const [probeResult, opened] = await Promise.all([probePromise, openPromise]);
  expect(probeResult).toEqual({ ok: true, state: 'ready' });
  expect(opened.tabId).toBe(3);
  expect(Array.from(state.tabs.entries()).map(([id, p]) => [id, (p as { url: () => string }).url()])).toEqual([
    [1, 'http://127.0.0.1/first'],
    [2, 'http://127.0.0.1/popup'],
    [3, 'about:blank'],
  ]);
});

it('isolates per-tab close and navigation errors in tabs while still throwing BROWSER_DISCONNECTED', async () => {
  const browser = new ControlBrowser();
  const state = browser as unknown as {
    context: unknown;
    tabs: Map<number, unknown>;
  };
  let connected = true;
  let closingTabClosed = false;
  const healthy = {
    isClosed: () => false,
    url: () => 'http://127.0.0.1/healthy',
    title: async () => 'Healthy',
  };
  const alreadyClosed = {
    isClosed: () => true,
    url: () => 'http://127.0.0.1/gone',
    title: async () => 'Gone',
  };
  const closingMidFlight = {
    isClosed: () => closingTabClosed,
    url: () => 'http://127.0.0.1/closing',
    title: async () => {
      closingTabClosed = true;
      throw new Error('Target page, context or browser has been closed');
    },
  };
  const navigating = {
    isClosed: () => false,
    url: () => 'http://127.0.0.1/nav',
    title: async () => {
      throw new Error('Execution context was destroyed, most likely because of a navigation');
    },
  };
  state.context = { browser: () => ({ isConnected: () => connected }) };
  state.tabs.set(1, healthy);
  state.tabs.set(2, alreadyClosed);
  state.tabs.set(3, closingMidFlight);
  state.tabs.set(4, navigating);

  expect(await browser.run({ action: 'tabs' })).toEqual({
    ok: true,
    tabs: [
      { tabId: 1, title: 'Healthy', url: 'http://127.0.0.1/healthy' },
      { tabId: 4, title: '', url: 'http://127.0.0.1/nav' },
    ],
  });
  expect(Array.from(state.tabs.keys())).toEqual([1, 4]);

  healthy.title = async () => {
    throw Object.assign(new Error('page.title: Timeout 5000ms exceeded.'), { name: 'TimeoutError' });
  };
  await expect(browser.run({ action: 'tabs' })).rejects.toMatchObject({
    name: 'ControlBrowserError',
    code: 'ACTION_TIMEOUT',
    actionDispatched: false,
    doNotReplay: false,
    retryAction: 'tabs',
  });

  healthy.title = async () => {
    throw new Error('unexpected protocol failure');
  };
  await expect(browser.run({ action: 'tabs' })).rejects.toThrow('unexpected protocol failure');

  healthy.title = async () => {
    connected = false;
    throw new Error('Browser disconnected');
  };
  await expect(browser.run({ action: 'tabs' })).rejects.toMatchObject({
    name: 'ControlBrowserError',
    code: 'BROWSER_DISCONNECTED',
    actionDispatched: false,
    doNotReplay: false,
    retryAction: 'control_status',
  });
});

it('classifies screenshot timeout, scroll(deltaY) tab close, and close disconnect into structured ControlBrowserError', async () => {
  let connected = true;
  let closed = false;
  const page = {
    isClosed: () => closed,
    url: () => 'http://127.0.0.1/work',
    screenshot: async () => {
      throw Object.assign(new Error('page.screenshot: Timeout 5000ms exceeded.'), { name: 'TimeoutError' });
    },
    evaluate: async () => {
      closed = true;
      throw new Error('Target page, context or browser has been closed');
    },
    close: async () => {
      connected = false;
      throw new Error('Browser has been closed');
    },
  };
  const browser = attachMockPage(page);
  const state = browser as unknown as { context: unknown };
  state.context = { browser: () => ({ isConnected: () => connected }), pages: () => [page] };

  const screenshotErr = await browser.run({ action: 'screenshot', tabId: 1 }).catch(e => e);
  expect(screenshotErr).toBeInstanceOf(ControlBrowserError);
  expect(formatControlError(screenshotErr)).toMatchObject({
    ok: false,
    code: 'ACTION_TIMEOUT',
    actionDispatched: false,
    doNotReplay: false,
    nextStep: 'snapshot',
  });

  const scrollErr = await browser.run({ action: 'scroll', tabId: 1, deltaY: 300 }).catch(e => e);
  expect(scrollErr).toBeInstanceOf(ControlBrowserError);
  expect(formatControlError(scrollErr)).toMatchObject({
    ok: false,
    code: 'TAB_UNAVAILABLE',
    actionDispatched: false,
    doNotReplay: false,
    nextStep: 'tabs',
  });

  closed = false;
  const closeErr = await browser.run({ action: 'close', tabId: 1 }).catch(e => e);
  expect(closeErr).toBeInstanceOf(ControlBrowserError);
  expect(formatControlError(closeErr)).toMatchObject({
    ok: false,
    code: 'BROWSER_DISCONNECTED',
    actionDispatched: false,
    doNotReplay: false,
    nextStep: 'control_status',
    retry: 'control_status',
  });
});

const hasControlBrowser = process.platform === 'win32' && Boolean(await findControlBrowser());
resetControlBrowserCacheForTest();

it.runIf(hasControlBrowser)(
  'keeps tabs isolated, exercises a real form and reconnects without reusing old tab IDs',
  async () => {
    const server = createServer((request, response) => {
      response.setHeader('Content-Type', 'text/html;charset=UTF-8');
      if (request.url === '/redirect') {
        response.writeHead(302, { Location: '/form/index.html' }).end();
        return;
      }
      if (request.url === '/long') {
        response.end('<div style="height:4200px;overflow-wrap:anywhere">' + '长'.repeat(36_500) +
          '</div><button onclick="document.body.textContent=\'完成\'">末尾</button>');
        return;
      }
      response.end('<input aria-label="姓名"><button onclick="this.textContent=this.previousSibling.value">确认</button>');
    });
    const browser = new ControlBrowser();
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    try {
      const address = server.address();
      if (!address || typeof address === 'string') throw new Error('Missing test address');
      const url = 'http://127.0.0.1:' + address.port;
      const first = await browser.run({ action: 'open', url: url + '/redirect' });
      expect(first.url).toBe(url + '/form/index.html');
      const { tabId } = first;
      const ref = (snapshot: unknown, role: string) => String(snapshot).split('\n')
        .find(line => line.includes(role))?.match(/\[ref=(\w+)\]/)?.[1];
      const text = String.fromCodePoint(0x5317, 0x4eac, 0x8d5b, 0x8f66, 0x7fa4);
      const filled = await browser.run({ action: 'fill', tabId, ref: ref(first.snapshot, 'textbox'), text });
      expect(filled.snapshot).toContain(text);
      const target = { action: 'fill', tabId, ref: ref(filled.snapshot, 'textbox') };
      const codePoints = ['U+5317', 'U+4EAC', 'U+8D5B', 'U+8F66', 'U+7FA4'];
      await expect(browser.run({ ...target, text: '\0' })).rejects.toThrow('codePoints');
      await expect(browser.run({ ...target, text: '', codePoints })).rejects.toThrow('省略 text');
      expect((await browser.run({ action: 'snapshot', tabId })).snapshot).toContain(text);
      expect((await browser.run({ ...target, codePoints: ['U+1F600'] })).exactMatch).toBe(true);
      const exact = await browser.run({ ...target, codePoints });
      expect(exact.exactMatch).toBe(true);
      expect(exact.snapshot).toContain(text);
      const clicked = await browser.run({ action: 'click', tabId, ref: ref(exact.snapshot, 'button') });
      expect(clicked.snapshot).toContain(`button "${text}"`);
      const second = await browser.run({ action: 'open', url });
      expect((await browser.run({ action: 'tabs' })).tabs).toHaveLength(2);
      const other = second.tabId;
      let part = await browser.run({ action: 'navigate', tabId: other, url: url + '/long' });
      expect(part.total).toBeGreaterThan(36_500);
      const next = { action: 'snapshot', tabId: other, snapshotId: part.snapshotId, offset: part.nextOffset };
      await expect(browser.run({ ...next, tabId })).rejects.toThrow('STALE_SNAPSHOT');
      for (const input of [
        { action: 'invalid' }, { action: 'click', ref: 'bad' }, { action: 'press', ref: 'e1', text: '' },
        { action: 'scroll', deltaY: 0 }, { action: 'navigate', url: 'file:///local' }, { action: 'snapshot', offset: -1 },
      ]) {
        await expect(browser.run({ tabId: other, ...input })).rejects.toThrow();
      }
      let full = String(part.snapshot);
      while (part.nextOffset !== null) {
        expect(part.nextOffset).toBe(full.length);
        part = await browser.run({ ...next, offset: part.nextOffset });
        full += part.snapshot;
      }
      expect(full.length).toBe(part.total);
      expect(part.snapshot).toContain('末尾');
      const bottom = ref(part.snapshot, 'button');
      expect((await browser.run({ action: 'scroll', tabId: other, deltaY: 440 })).scrollY).toBe(440);
      await expect(browser.run(next)).rejects.toThrow('STALE_SNAPSHOT');
      await expect(browser.run({ action: 'click', tabId: other, ref: bottom, snapshotId: part.snapshotId }))
        .rejects.toThrow('STALE_SNAPSHOT');
      expect(Number((await browser.run({ action: 'scroll', tabId: other, ref: bottom })).scrollY)).toBeGreaterThan(440);
      expect((await browser.run({ action: 'click', tabId: other, ref: bottom })).snapshot).toContain('完成');
      expect((await browser.run({ action: 'screenshot', tabId: other })).screenshotPngBase64).toMatch(/^iVBOR/);
      expect((await browser.probe()).ok).toBe(true);
      expect((await browser.run({ action: 'snapshot', tabId })).snapshot).toContain(`button "${text}"`);
      await browser.run({ action: 'close', tabId: second.tabId });
      await browser.run({ action: 'close', tabId });
      const recovered = await browser.run({ action: 'open', url });
      expect(recovered.tabId).not.toBe(tabId);
      await expect(browser.run({ action: 'click', tabId, ref: 'e1' })).rejects.toThrow('TAB_UNAVAILABLE');
    } finally {
      await browser.close();
      server.close();
      server.closeAllConnections();
    }
  }, 35_000,
);
