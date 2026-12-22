import { once } from 'node:events';
import { existsSync, mkdtempSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BrowserContext, Page, Route } from 'playwright-core';
import { expect, it, vi } from 'vitest';
import { ControlBrowser } from '../src/control-browser.js';

const CHROME_BIN = '/usr/bin/google-chrome';

function attachMockSession(browser: ControlBrowser, opts?: {
  connected?: boolean;
  closeImpl?: () => Promise<void>;
  profileDir?: string;
  page?: Partial<Page>;
}) {
  const closed = { value: false };
  const page = {
    isClosed: () => closed.value,
    url: () => 'https://example.com/',
    title: async () => 'Example',
    mainFrame: () => ({} as never),
    ariaSnapshot: async () => '- button "Go" [ref=e1]',
    goto: vi.fn(async () => null),
    evaluate: vi.fn(async () => 0),
    getByRef: vi.fn(() => ({
      click: vi.fn(async () => undefined),
      fill: vi.fn(async () => undefined),
      press: vi.fn(async () => undefined),
      scrollIntoViewIfNeeded: vi.fn(async () => undefined),
      evaluate: vi.fn(async () => ''),
    })),
    close: vi.fn(async () => { closed.value = true; }),
    once: vi.fn(),
    on: vi.fn(),
    ...opts?.page,
  } as unknown as Page;

  const context = {
    browser: () => ({ isConnected: () => opts?.connected ?? true }),
    pages: () => [page],
    newPage: vi.fn(async () => page),
    unrouteAll: vi.fn(async () => undefined),
    close: vi.fn(opts?.closeImpl ?? (async () => undefined)),
    on: vi.fn(),
  } as unknown as BrowserContext;

  const internal = browser as unknown as {
    context?: BrowserContext;
    profile?: string;
    tabs: Map<number, Page>;
    nextId: number;
  };
  internal.context = context;
  internal.profile = opts?.profileDir;
  internal.tabs.set(1, page);
  internal.nextId = 2;
  return { context, page };
}

it('rejects loopback, private LAN, metadata, IPv6, and non-public DNS targets by default on open and navigate', async () => {
  const blockedUrls = [
    'http://127.0.0.1:4390/v1/health',
    'http://localhost:4390/v1/health',
    'http://169.254.169.254/latest/meta-data/',
    'http://10.0.0.1/admin',
    'http://172.16.0.1/status',
    'http://192.168.1.1/router',
    'http://100.64.0.1/tailnet',
    'http://[::1]:4390/v1/health',
    'http://[fc00::1]/',
    'http://[fe80::1]/',
    'http://[::ffff:127.0.0.1]:4390/',
    'http://metadata.google.internal/computeMetadata/v1/',
  ];
  const browser = new ControlBrowser();
  for (const url of blockedUrls) {
    await expect(browser.run({ action: 'open', url })).rejects.toThrow('SSRF_BLOCKED');
    await expect(browser.run({ action: 'navigate', tabId: 1, url })).rejects.toThrow('SSRF_BLOCKED');
  }
  await expect(browser.run({ action: 'open', url: 'http://user:pass@example.com/' })).rejects.toThrow('HTTP');
  await expect(browser.run({ action: 'open', url: 'file:///etc/passwd' })).rejects.toThrow('HTTP');

  for (const resolvedIp of ['127.0.0.1', '169.254.169.254', '10.1.2.3', '::1', 'fc00::1']) {
    const family = resolvedIp.includes(':') ? 6 : 4;
    const dnsBrowser = new ControlBrowser({
      dnsLookup: async () => [{ address: resolvedIp, family }],
    });
    await expect(dnsBrowser.run({ action: 'open', url: 'https://rebind.example/path' })).rejects.toThrow('SSRF_BLOCKED');
    await expect(dnsBrowser.run({ action: 'navigate', tabId: 1, url: 'https://rebind.example/path' })).rejects.toThrow('SSRF_BLOCKED');
  }
});

it('supports explicit allowLoopback opt-in without weakening private LAN, metadata, or DNS rebinding blocks', async () => {
  const browser = new ControlBrowser({
    allowLoopback: true,
    dnsLookup: async (host) => {
      if (host === 'localhost') return [{ address: '127.0.0.1', family: 4 }];
      return [{ address: '127.0.0.1', family: 4 }];
    },
  });

  // Allowed loopback targets pass URL validation and reach connection check.
  for (const url of ['http://127.0.0.1:4390/v1/health', 'http://[::1]:4390/', 'http://localhost:4390/']) {
    await expect(browser.run({ action: 'navigate', tabId: 1, url })).rejects.toThrow('BROWSER_DISCONNECTED');
  }

  // Non-loopback private/metadata targets and DNS rebinding remain blocked.
  for (const url of [
    'http://169.254.169.254/latest/meta-data/',
    'http://10.0.0.1/',
    'http://172.16.0.1/',
    'http://192.168.1.1/',
    'http://100.64.0.1/',
    'http://[fc00::1]/',
    'http://[fe80::1]/',
    'http://metadata.google.internal/',
    'https://evil-rebind.example/',
  ]) {
    await expect(browser.run({ action: 'open', url })).rejects.toThrow('SSRF_BLOCKED');
  }
});

it('route guard allows safe internal schemes and blocks file/unknown schemes, SSRF requests, and SSRF redirects', async () => {
  const browser = new ControlBrowser({
    dnsLookup: async (host) => {
      if (host === 'public.example') return [{ address: '93.184.216.34', family: 4 }];
      if (host === 'rebind.example') return [{ address: '169.254.169.254', family: 4 }];
      return [{ address: '93.184.216.34', family: 4 }];
    },
  });

  let handler: ((route: Route) => Promise<void>) | undefined;
  const fakeContext = {
    route: vi.fn(async (_pattern: string, fn: (route: Route) => Promise<void>) => {
      handler = fn;
    }),
  } as unknown as BrowserContext;
  await browser.installRouteGuard(fakeContext);
  expect(handler).toBeDefined();

  const makeRoute = (url: string, fetchImpl?: Route['fetch']) => {
    const abort = vi.fn(async () => undefined);
    const cont = vi.fn(async () => undefined);
    const fulfill = vi.fn(async () => undefined);
    const fetch = vi.fn(fetchImpl ?? (async () => ({
      status: () => 200,
      headers: () => ({}),
      dispose: vi.fn(async () => undefined),
    }) as never));
    const route = {
      request: () => ({
        url: () => url,
        method: () => 'GET',
        isNavigationRequest: () => false,
      }),
      abort,
      continue: cont,
      fulfill,
      fetch,
    } as unknown as Route;
    return { route, abort, cont, fulfill, fetch };
  };

  for (const safeInternal of ['about:blank', 'about:srcdoc', 'data:text/plain,hello', 'blob:https://public.example/123']) {
    const r = makeRoute(safeInternal);
    await handler!(r.route);
    expect(r.cont).toHaveBeenCalledOnce();
    expect(r.abort).not.toHaveBeenCalled();
  }

  for (const blocked of [
    'file:///etc/passwd',
    'ftp://public.example/file',
    'chrome://settings',
    'http://127.0.0.1:4390/v1/health',
    'http://169.254.169.254/latest/meta-data/',
    'http://10.0.0.1/internal',
    'https://rebind.example/data',
  ]) {
    const r = makeRoute(blocked);
    await handler!(r.route);
    expect(r.abort).toHaveBeenCalledWith('blockedbyclient');
    expect(r.fetch).not.toHaveBeenCalled();
  }

  // Single-hop 302 redirect from public page to 127.0.0.1 is blocked before hitting target.
  const dispose1 = vi.fn(async () => undefined);
  const redirLoopback = makeRoute('https://public.example/start', async () => ({
    status: () => 302,
    headers: () => ({ location: 'http://127.0.0.1:4390/v1/health' }),
    dispose: dispose1,
  }) as never);
  await handler!(redirLoopback.route);
  expect(dispose1).toHaveBeenCalledOnce();
  expect(redirLoopback.abort).toHaveBeenCalledWith('blockedbyclient');
  expect(redirLoopback.fulfill).not.toHaveBeenCalled();

  // Multi-hop 302 redirect (public -> public -> 169.254.169.254) is blocked on hop 2.
  let hop = 0;
  const redirChain = makeRoute('https://public.example/hop1', async () => {
    hop += 1;
    if (hop === 1) {
      return { status: () => 302, headers: () => ({ location: '/hop2' }), dispose: vi.fn(async () => undefined) } as never;
    }
    return {
      status: () => 302,
      headers: () => ({ location: 'http://169.254.169.254/latest/meta-data/' }),
      dispose: vi.fn(async () => undefined),
    } as never;
  });
  await handler!(redirChain.route);
  expect(redirChain.fetch).toHaveBeenCalledTimes(2);
  expect(redirChain.abort).toHaveBeenCalledWith('blockedbyclient');
  expect(redirChain.fulfill).not.toHaveBeenCalled();

  // Safe public redirect succeeds and fulfills with final response.
  let safeHop = 0;
  const finalResp = { status: () => 200, headers: () => ({}), dispose: vi.fn(async () => undefined) };
  const safeRedir = makeRoute('https://public.example/go', async () => {
    safeHop += 1;
    if (safeHop === 1) {
      return { status: () => 302, headers: () => ({ location: '/done' }), dispose: vi.fn(async () => undefined) } as never;
    }
    return finalResp as never;
  });
  await handler!(safeRedir.route);
  expect(safeRedir.fulfill).toHaveBeenCalledWith({ response: finalResp });
  expect(safeRedir.abort).not.toHaveBeenCalled();
});

it('recovers from a disconnected context whose close() throws and cleans up the old profile directory on open', async () => {
  const oldProfile = mkdtempSync(join(tmpdir(), 'osmat-dead-profile-'));
  const fakeBinDir = mkdtempSync(join(tmpdir(), 'osmat-fake-chrome-'));
  const fakeChrome = join(fakeBinDir, 'chrome.exe');
  const { writeFileSync, rmSync } = await import('node:fs');
  writeFileSync(fakeChrome, '');
  vi.stubEnv('OSMAT_CONTROL_BROWSER', fakeChrome);

  const { chromium } = await import('playwright-core');
  const freshPage = {
    isClosed: () => false,
    url: () => 'about:blank',
    title: async () => 'Recovered',
    mainFrame: () => ({} as never),
    ariaSnapshot: async () => '- heading "Recovered"',
    goto: vi.fn(async () => null),
    close: vi.fn(async () => undefined),
    once: vi.fn(),
    on: vi.fn(),
  } as unknown as Page;
  const freshContext = {
    browser: () => ({ isConnected: () => true }),
    pages: () => [freshPage],
    newPage: vi.fn(async () => freshPage),
    setDefaultTimeout: vi.fn(),
    setDefaultNavigationTimeout: vi.fn(),
    route: vi.fn(async () => undefined),
    unrouteAll: vi.fn(async () => undefined),
    close: vi.fn(async () => undefined),
    on: vi.fn(),
  } as unknown as BrowserContext;
  const launchSpy = vi.spyOn(chromium, 'launchPersistentContext').mockResolvedValue(freshContext);

  const browser = new ControlBrowser({
    dnsLookup: async () => [{ address: '93.184.216.34', family: 4 }],
  });
  const { context: deadContext } = attachMockSession(browser, {
    connected: false,
    profileDir: oldProfile,
    closeImpl: async () => {
      throw new Error('Target page, context or browser has been closed');
    },
  });

  try {
    expect(existsSync(oldProfile)).toBe(true);
    const opened = await browser.run({ action: 'open', url: 'https://example.com/' });
    expect(opened.ok).toBe(true);
    expect(deadContext.close).toHaveBeenCalledOnce();
    expect(existsSync(oldProfile)).toBe(false);
    expect(launchSpy).toHaveBeenCalledOnce();
    expect(freshContext.route).toHaveBeenCalledWith('**/*', expect.any(Function));
    expect(freshPage.goto).toHaveBeenCalledWith('https://example.com/', { waitUntil: 'domcontentloaded' });
  } finally {
    await browser.close();
    launchSpy.mockRestore();
    vi.unstubAllEnvs();
    rmSync(fakeBinDir, { recursive: true, force: true });
  }
});

it('preserves cached snapshotId when invalid action arguments or blocked navigate fail', async () => {
  const browser = new ControlBrowser();
  const clickSpy = vi.fn(async () => undefined);
  const { page } = attachMockSession(browser, {
    page: {
      getByRef: vi.fn(() => ({
        click: clickSpy,
        fill: vi.fn(async () => undefined),
        press: vi.fn(async () => undefined),
        scrollIntoViewIfNeeded: vi.fn(async () => undefined),
        evaluate: vi.fn(async () => ''),
      })) as never,
    },
  });

  const initial = await browser.run({ action: 'snapshot', tabId: 1 });
  const snapshotId = initial.snapshotId as number;
  expect(typeof snapshotId).toBe('number');

  await expect(browser.run({ action: 'scroll', tabId: 1, deltaY: 0 })).rejects.toThrow('deltaY');
  await expect(browser.run({ action: 'click', tabId: 1, ref: 'not-a-ref', snapshotId })).rejects.toThrow('ref');
  await expect(browser.run({ action: 'press', tabId: 1, ref: 'e1', snapshotId })).rejects.toThrow('text');
  await expect(browser.run({ action: 'unknown', tabId: 1 })).rejects.toThrow('未知');
  await expect(browser.run({ action: 'navigate', tabId: 1, url: 'http://127.0.0.1:4390/v1/health' })).rejects.toThrow('SSRF_BLOCKED');

  expect(clickSpy).not.toHaveBeenCalled();
  expect(page.goto).not.toHaveBeenCalled();

  // Cached snapshotId must still be valid for the follow-up action.
  const followUp = await browser.run({ action: 'click', tabId: 1, ref: 'e1', snapshotId });
  expect(followUp.ok).toBe(true);
  expect(clickSpy).toHaveBeenCalledOnce();
});

it.runIf(existsSync(CHROME_BIN))(
  'blocks real Chromium 302 redirects and iframes targeting metadata and loopback endpoints',
  async () => {
    const secretHits: string[] = [];
    const secretServer = createServer((req, res) => {
      secretHits.push(req.url ?? '');
      res.end('SECRET_DATA');
    });
    secretServer.listen(0, '127.0.0.1');
    await once(secretServer, 'listening');
    const secretPort = (secretServer.address() as { port: number }).port;

    const fixtureServer = createServer((req, res) => {
      if (req.url === '/redir-metadata') {
        res.writeHead(302, { Location: 'http://169.254.169.254/latest/meta-data/' });
        res.end();
        return;
      }
      res.setHeader('Content-Type', 'text/html;charset=UTF-8');
      res.end(`<h1>Fixture</h1><iframe src="http://169.254.169.254/latest/meta-data/"></iframe>`);
    });
    fixtureServer.listen(0, '127.0.0.1');
    await once(fixtureServer, 'listening');
    const fixturePort = (fixtureServer.address() as { port: number }).port;

    const { chromium } = await import('playwright-core');
    const chrome = await chromium.launch({
      executablePath: CHROME_BIN,
      headless: true,
      args: ['--no-sandbox'],
    });
    try {
      // 1. Even with allowLoopback: true, a 302 redirect to metadata is blocked with SSRF_BLOCKED.
      const loopbackBrowser = new ControlBrowser({ allowLoopback: true });
      const ctx1 = await chrome.newContext();
      await loopbackBrowser.installRouteGuard(ctx1);
      const page1 = await ctx1.newPage();
      const internal1 = loopbackBrowser as unknown as { context?: BrowserContext; tabs: Map<number, Page> };
      internal1.context = ctx1;
      internal1.tabs.set(1, page1);
      await expect(
        loopbackBrowser.run({ action: 'navigate', tabId: 1, url: `http://127.0.0.1:${fixturePort}/redir-metadata` }),
      ).rejects.toThrow('SSRF_BLOCKED');
      await ctx1.close();

      // 2. Under default production policy (allowLoopback: false), an iframe targeting 127.0.0.1 is aborted.
      const prodBrowser = new ControlBrowser();
      const ctx2 = await chrome.newContext();
      await prodBrowser.installRouteGuard(ctx2);
      const page2 = await ctx2.newPage();
      await page2.setContent(
        `<h1>Untrusted Page</h1><iframe src="http://127.0.0.1:${secretPort}/iframe-secret"></iframe>`,
        { waitUntil: 'networkidle' },
      );
      expect(secretHits).toEqual([]);
      await ctx2.close();
    } finally {
      await chrome.close();
      fixtureServer.close();
      fixtureServer.closeAllConnections();
      secretServer.close();
      secretServer.closeAllConnections();
    }
  },
  25_000,
);
