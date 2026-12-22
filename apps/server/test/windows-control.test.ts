import { once } from 'node:events';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { dispatchDesktopTool } from '@osmat/harness';
import { ControlBrowser, findControlBrowser } from '../src/control-browser.js';
import { DesktopNativeBridge } from '../src/desktop-bridge.js';
import { createDesktopHandlers } from '../src/production-executors.js';
import { LocalOsmatRunnerDirectClient } from '../src/local-runner-direct.js';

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

it('respects explicit browser paths including spaces and rejects relative or missing executables', () => {
  const dir = mkdtempSync(join(tmpdir(), '浏览器 path '));
  const file = join(dir, 'chrome.exe');
  try {
    vi.stubEnv('OSMAT_CONTROL_BROWSER', 'chrome.exe');
    expect(findControlBrowser()).toBeUndefined();
    vi.stubEnv('OSMAT_CONTROL_BROWSER', file);
    expect(findControlBrowser()).toBeUndefined();
    writeFileSync(file, '');
    expect(findControlBrowser()).toBe(file);
  } finally {
    vi.unstubAllEnvs();
    rmSync(dir, { recursive: true, force: true });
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
  await expect(browser.run({ action: 'open', url: 'file:///local' })).rejects.toThrow('HTTP');
  for (const codePoints of [[], [0], ['U+0000'], ['U+D800'], ['U+110000'], ['oops']]) {
    await expect(browser.run({ action: 'fill', codePoints })).rejects.toThrow();
  }
  await expect(browser.run({ action: 'click', tabId: 1, ref: 'e1' })).rejects.toThrow('BROWSER_DISCONNECTED');
});

it.runIf(process.platform === 'win32' && findControlBrowser())(
  'keeps tabs isolated, exercises a real form and reconnects without reusing old tab IDs',
  async () => {
    const server = createServer((request, response) => {
      response.setHeader('Content-Type', 'text/html;charset=UTF-8');
      if (request.url === '/long') {
        response.end('<div style="height:4200px;overflow-wrap:anywhere">' + '长'.repeat(36_500) +
          '</div><button onclick="document.body.textContent=\'完成\'">末尾</button>');
        return;
      }
      response.end('<input aria-label="姓名"><button onclick="this.textContent=this.previousSibling.value">确认</button>');
    });
    const browser = new ControlBrowser({ allowLoopback: true });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    try {
      const address = server.address();
      if (!address || typeof address === 'string') throw new Error('Missing test address');
      const url = 'http://127.0.0.1:' + address.port;
      const first = await browser.run({ action: 'open', url });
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
