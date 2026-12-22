import { execFileSync } from 'node:child_process';
import { lookup as defaultDnsLookup } from 'node:dns/promises';
import { statSync, writeFileSync } from 'node:fs';
import { mkdir, mkdtemp, readdir, rm } from 'node:fs/promises';
import { isIP } from 'node:net';
import { tmpdir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import type { BrowserContext, Page, Route } from 'playwright-core';
import { type DnsLookupAllFn, validateSafePublicUrl, verifyResolvedDnsIsPublic } from './ssrf-fetch.js';

// Only available inside page.evaluate. The Hub compiles against Node without lib.dom.
declare const window: { scrollY: number; scrollBy(options: { top: number; behavior: 'instant' }): void };

const VALID_ACTIONS = new Set([
  'open', 'tabs', 'navigate', 'snapshot', 'scroll', 'screenshot', 'click', 'fill', 'press', 'close',
]);
const MAX_REDIRECT_HOPS = 10;

export interface ControlBrowserOptions {
  /** Explicit opt-in for local development/integration tests targeting loopback only. Never enabled by default. */
  allowLoopback?: boolean;
  /** Optional DNS lookup override for deterministic testing. */
  dnsLookup?: DnsLookupAllFn;
}

export const browserTool = {
  name: 'browser',
  description: 'Operate isolated Chrome or Edge. Open HTTP(S), use tabId and refs from the latest snapshot. Continue long snapshots with offset=nextOffset and snapshotId. Scroll to a ref or by deltaY pixels. Retry open after disconnect. Never replay a failed submission automatically.',
  inputSchema: {
    type: 'object',
    properties: {
      action: { type: 'string', enum: ['open', 'tabs', 'navigate', 'snapshot', 'scroll', 'screenshot', 'click', 'fill', 'press', 'close'] },
      tabId: { type: 'number', description: 'Required except for open and tabs.' },
      url: { type: 'string', description: 'HTTP(S) URL for open or navigate.' },
      ref: { type: 'string', description: 'Element reference, for example e3, for click, fill, press or scroll.' },
      deltaY: { type: 'integer', description: 'For scroll without ref. Positive pixels scroll down, negative up.' },
      offset: { type: 'integer', minimum: 0, description: 'For snapshot, pass nextOffset to continue. Omit to refresh.' },
      snapshotId: { type: 'integer', description: 'Required with nextOffset. Optional with ref to reject stale actions.' },
      text: { type: 'string', description: 'Literal text for fill or key name for press. For supplied Unicode code points use codePoints instead.' },
      codePoints: {
        type: 'array', items: { type: 'string' }, minItems: 1,
        description: 'Exact fill from U+XXXX strings, e.g. ["U+0041","U+1F600"]. Omit text. Check exactMatch before submitting.',
      },
    },
    required: ['action'],
    additionalProperties: false,
  },
};

function registeredBrowsers(): string[] {
  const root = process.env.SystemRoot;
  if (process.platform !== 'win32' || !root || !isAbsolute(root)) return [];
  // Read the Unicode registry values without parsing localized reg.exe output.
  const script = [
    '[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)',
    'foreach ($hive in "HKEY_CURRENT_USER", "HKEY_LOCAL_MACHINE") {',
    '  foreach ($app in "chrome.exe", "msedge.exe") {',
    '    [Microsoft.Win32.Registry]::GetValue("$hive\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\App Paths\\$app", "", $null)',
    '  }',
    '}',
  ].join('\n');
  try {
    return execFileSync(join(root, 'System32/WindowsPowerShell/v1.0/powershell.exe'),
      ['-NoProfile', '-NonInteractive', '-Command', script],
      { windowsHide: true, timeout: 2_500, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] })
      .split(/\r?\n/).map(path => path.trim().replace(/^"|"$/g, ''));
  } catch {
    return [];
  }
}

function executable(path: string) {
  return isAbsolute(path) && /\.exe$/i.test(path) && statSync(path, { throwIfNoEntry: false })?.isFile();
}

export function findControlBrowser() {
  const configured = process.env.OSMAT_CONTROL_BROWSER?.trim();
  if (configured) return executable(configured) ? configured : undefined;
  const registered = registeredBrowsers().find(executable);
  if (registered) return registered;
  const roots = [process.env.ProgramFiles, process.env['ProgramFiles(x86)'], process.env.LOCALAPPDATA];
  for (const root of roots) {
    if (!root) continue;
    for (const rel of ['Google/Chrome/Application/chrome.exe', 'Microsoft/Edge/Application/msedge.exe']) {
      const path = join(root, rel);
      if (executable(path)) return path;
    }
  }
  return undefined;
}

function fillText(text: unknown, points: unknown): string {
  if (points === undefined) {
    if (typeof text !== 'string' || text.includes('\0')) throw new Error('fill 需要有效文本，精确输入可使用 codePoints。');
    return text;
  }
  if (text !== undefined || !Array.isArray(points) || !points.length) {
    throw new Error('精确输入需要非空 codePoints 数组，请省略 text。');
  }
  return points.map(point => {
    if (typeof point !== 'string' || !/^U\+[0-9a-f]{4,6}$/i.test(point)) throw new Error('请按 U+XXXX 格式提供码点。');
    const value = Number.parseInt(point.slice(2), 16);
    if (!value || value > 0x10ffff || (value >= 0xd800 && value <= 0xdfff)) throw new Error('无效或不可输入的 Unicode 码点。');
    return String.fromCodePoint(value);
  }).join('');
}

function isLoopbackIp(rawAddr: string): boolean {
  const addr = rawAddr.toLowerCase().split('%')[0]!;
  const ver = isIP(addr);
  if (ver === 4) return addr.startsWith('127.');
  if (ver !== 6) return false;
  if (addr === '::1' || /^0+(?::0+)*:0*1$/.test(addr)) return true;
  const v4Mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(addr);
  if (v4Mapped) return isIP(v4Mapped[1]!) === 4 && v4Mapped[1]!.startsWith('127.');
  const v4HexMapped = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(addr);
  if (v4HexMapped) return ((Number.parseInt(v4HexMapped[1]!, 16) >> 8) & 0xff) === 127;
  return false;
}

function isExpectedCloseError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error ?? '');
  return /closed|destroyed|disconnected|epipe|econnreset/i.test(message);
}

async function validateBrowserUrl(
  value: unknown,
  options: { allowLoopback: boolean; dnsLookup?: DnsLookupAllFn },
): Promise<string> {
  const url = typeof value === 'string' ? URL.parse(value.trim()) : null;
  if (!url || !['http:', 'https:'].includes(url.protocol) || url.username || url.password) {
    throw new Error('请提供不含登录凭据的 HTTP 或 HTTPS 地址。');
  }
  const host = url.hostname.replace(/^\[|\]$/g, '').replace(/\.$/, '').toLowerCase();
  const publicCheck = validateSafePublicUrl(url.href);
  if (!publicCheck.ok) {
    if (options.allowLoopback && (isLoopbackIp(host) || host === 'localhost')) {
      if (host === 'localhost') {
        let records: Array<{ address: string; family: number }>;
        try {
          records = options.dnsLookup
            ? await options.dnsLookup(host)
            : await defaultDnsLookup(host, { all: true, verbatim: true });
        } catch (err) {
          throw new Error(`SSRF_BLOCKED: DNS lookup failed for "${host}": ${err instanceof Error ? err.message : String(err)}`);
        }
        if (records.length === 0 || records.some(rec => !isLoopbackIp(rec.address))) {
          throw new Error(`SSRF_BLOCKED: "${host}" resolved to a non-loopback address.`);
        }
      }
      return url.href;
    }
    throw new Error(`SSRF_BLOCKED: ${publicCheck.error}`);
  }
  const dnsCheck = await verifyResolvedDnsIsPublic(publicCheck.parsed, options.dnsLookup);
  if (!dnsCheck.ok) {
    throw new Error(`SSRF_BLOCKED: ${dnsCheck.error}`);
  }
  return url.href;
}

function routeMainPage(route: Route): Page | undefined {
  try {
    const req = route.request();
    if (!req.isNavigationRequest()) return undefined;
    const frame = req.frame();
    const page = frame.page();
    return frame === page.mainFrame() ? page : undefined;
  } catch {
    return undefined;
  }
}

async function removeProfile(dir: string) {
  await rm(dir, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 });
}

async function newProfile() {
  const root = join(tmpdir(), 'osmat-browser-sessions');
  await mkdir(root, { recursive: true });
  // A Windows job can end the MCP process before its stdin cleanup runs.
  for (const entry of await readdir(root, { withFileTypes: true })) {
    const owner = /^(\d+)-[a-zA-Z0-9]{6}$/.exec(entry.name);
    if (!entry.isDirectory() || !owner) continue;
    try {
      process.kill(Number(owner[1]), 0);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ESRCH') {
        await removeProfile(join(root, entry.name)).catch(() => undefined);
      }
    }
  }
  return mkdtemp(join(root, process.pid + '-'));
}

// The MCP process owns one private context. Tab IDs survive other tabs closing and are never recycled.
export class ControlBrowser {
  private readonly allowLoopback: boolean;
  private readonly dnsLookup?: DnsLookupAllFn;
  private context?: BrowserContext;
  private profile?: string;
  private tabs = new Map<number, Page>();
  private nextId = 1;
  private snapshots = new WeakMap<Page, { id: number; text: string }>();
  private blockedErrors = new WeakMap<Page, string>();
  private nextSnapshotId = 1;

  constructor(options: ControlBrowserOptions = {}) {
    this.allowLoopback = options.allowLoopback === true;
    this.dnsLookup = options.dnsLookup;
  }

  private register(page: Page) {
    const id = this.nextId++;
    this.tabs.set(id, page);
    page.once('close', () => this.tabs.delete(id));
    page.on('framenavigated', frame => {
      if (frame === page.mainFrame()) this.snapshots.delete(page);
    });
  }

  async installRouteGuard(context: BrowserContext): Promise<void> {
    await context.route('**/*', route => this.handleRoute(route));
  }

  private async handleRoute(route: Route): Promise<void> {
    const recordBlock = (message: string) => {
      const page = routeMainPage(route);
      if (page) this.blockedErrors.set(page, message);
    };
    const abortBlocked = async (message: string, code: 'blockedbyclient' | 'failed' = 'blockedbyclient') => {
      recordBlock(message);
      await route.abort(code).catch(() => undefined);
    };
    try {
      const rawUrl = route.request().url();
      if (rawUrl === 'about:blank' || rawUrl === 'about:srcdoc') {
        await route.continue();
        return;
      }
      const parsed = URL.parse(rawUrl);
      if (!parsed) {
        await abortBlocked(`SSRF_BLOCKED: Invalid browser request URL "${rawUrl}".`);
        return;
      }
      if (parsed.protocol === 'data:' || parsed.protocol === 'blob:') {
        await route.continue();
        return;
      }
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
        await abortBlocked(`SSRF_BLOCKED: Blocked browser request scheme "${parsed.protocol}".`);
        return;
      }

      let currentUrl: string;
      try {
        currentUrl = await validateBrowserUrl(parsed.href, {
          allowLoopback: this.allowLoopback,
          dnsLookup: this.dnsLookup,
        });
      } catch (error) {
        await abortBlocked(error instanceof Error ? error.message : String(error));
        return;
      }

      let method = route.request().method();
      let response = await route.fetch({ maxRedirects: 0 });
      for (let hop = 0; hop < MAX_REDIRECT_HOPS; hop += 1) {
        const status = response.status();
        const location = response.headers()['location'];
        if (status < 300 || status >= 400 || !location) break;
        const nextParsed = URL.parse(location, currentUrl);
        await response.dispose().catch(() => undefined);
        if (!nextParsed) {
          await abortBlocked(`SSRF_BLOCKED: Invalid redirect target "${location}".`);
          return;
        }
        try {
          currentUrl = await validateBrowserUrl(nextParsed.href, {
            allowLoopback: this.allowLoopback,
            dnsLookup: this.dnsLookup,
          });
        } catch (error) {
          await abortBlocked(error instanceof Error ? error.message : String(error));
          return;
        }
        if (status === 303 || ((status === 301 || status === 302) && method === 'POST')) {
          method = 'GET';
        }
        response = await route.fetch({ url: currentUrl, method, maxRedirects: 0 });
      }

      if (response.status() >= 300 && response.status() < 400 && response.headers()['location']) {
        await response.dispose().catch(() => undefined);
        await abortBlocked('SSRF_BLOCKED: Too many redirects.', 'failed');
        return;
      }
      await route.fulfill({ response });
    } catch (error) {
      if (isExpectedCloseError(error)) return;
      await route.abort('failed').catch(() => undefined);
    }
  }

  private async connect() {
    if (this.context?.browser()?.isConnected()) return this.context;
    await this.close();
    const executablePath = findControlBrowser();
    if (!executablePath) {
      throw new Error(process.env.OSMAT_CONTROL_BROWSER?.trim()
        ? 'BROWSER_MISSING: OSMAT_CONTROL_BROWSER 必须指向可用的浏览器 exe 绝对路径。'
        : 'BROWSER_MISSING: 请安装 Chrome 或 Edge，或设置 OSMAT_CONTROL_BROWSER。');
    }
    const { chromium } = await import('playwright-core');
    const dir = await newProfile();
    try {
      // Avoid Windows blank-password probes on a new Chrome or Edge profile.
      writeFileSync(join(dir, 'Local State'), JSON.stringify({
        password_manager: { os_password_blank: false, os_password_last_changed: '9223372036854775807' },
      }));
      const context = await chromium.launchPersistentContext(dir, {
        executablePath, chromiumSandbox: true, headless: true, timeout: 10_000,
        acceptDownloads: false, viewport: { width: 1366, height: 850 },
      });
      context.setDefaultTimeout(5_000);
      context.setDefaultNavigationTimeout(15_000);
      await this.installRouteGuard(context);
      this.profile = dir;
      this.context = context;
      context.on('page', page => this.register(page));
      for (const page of context.pages()) this.register(page);
      return context;
    } catch (error) {
      await removeProfile(dir);
      throw error;
    }
  }

  async probe() {
    // A stalled cold start must not hold the tab session open when the status request times out.
    const owner = this.context?.browser()?.isConnected()
      ? this
      : new ControlBrowser({ allowLoopback: this.allowLoopback, dnsLookup: this.dnsLookup });
    try {
      const context = await owner.connect();
      const page = await context.newPage();
      try {
        await page.ariaSnapshot({ mode: 'ai' });
      } finally {
        await page.close();
      }
      return { ok: true, state: 'ready' };
    } catch (error) {
      const missing = error instanceof Error && error.message.startsWith('BROWSER_MISSING');
      return {
        ok: false, state: missing ? 'missing' : 'unavailable',
        error: missing ? error.message : 'BROWSER_UNAVAILABLE: 隔离浏览器启动或读取失败，请重新检测。',
      };
    } finally {
      if (owner !== this) await owner.close();
    }
  }

  async close() {
    const { context, profile } = this;
    this.context = undefined;
    this.profile = undefined;
    this.tabs.clear();
    try {
      await context?.unrouteAll?.({ behavior: 'ignoreErrors' }).catch(() => undefined);
      await context?.close();
    } catch (error) {
      if (!isExpectedCloseError(error)) throw error;
    } finally {
      if (profile) await removeProfile(profile);
    }
  }

  async run(input: Record<string, unknown>): Promise<Record<string, unknown>> {
    const { action, ref, text } = input;
    if (typeof action !== 'string' || !VALID_ACTIONS.has(action)) {
      throw new Error('未知的浏览器操作。');
    }
    if (input.codePoints !== undefined && action !== 'fill') throw new Error('codePoints 仅适用于 fill。');
    const value = action === 'fill' ? fillText(text, input.codePoints) : undefined;
    const url = action === 'open' || action === 'navigate'
      ? await validateBrowserUrl(input.url, { allowLoopback: this.allowLoopback, dnsLookup: this.dnsLookup })
      : undefined;

    if (action === 'scroll' && ref === undefined) {
      if (typeof input.deltaY !== 'number' || !Number.isSafeInteger(input.deltaY) || !input.deltaY) {
        throw new Error('scroll 需要 ref 或非零整数 deltaY。');
      }
    } else if (action === 'click' || action === 'fill' || action === 'press' || action === 'scroll') {
      if (typeof ref !== 'string' || !/^(f\d+)?e\d+$/.test(ref)) {
        throw new Error('请提供最近一次快照中的 ref。');
      }
      if (action === 'press' && (typeof text !== 'string' || !text)) {
        throw new Error('请提供按键名称 text。');
      }
    }
    const offset = action === 'snapshot' && input.offset !== undefined ? input.offset : 0;
    if (typeof offset !== 'number' || !Number.isSafeInteger(offset) || offset < 0) {
      throw new Error('Invalid snapshot offset.');
    }

    let exactMatch: boolean | undefined;
    if (action === 'tabs' || action === 'open') await this.connect();
    if (!this.context?.browser()?.isConnected()) throw new Error('BROWSER_DISCONNECTED: 请用 open 重新连接。');
    if (action === 'tabs') {
      const tabs = await Promise.all(Array.from(this.tabs, async ([tabId, page]) =>
        ({ tabId, title: await page.title(), url: page.url() })));
      return { ok: true, tabs };
    }

    let tabId = input.tabId;
    if (action === 'open') {
      let page = this.tabs.size === 1 ? this.context.pages()[0] : undefined;
      if (page?.url() !== 'about:blank') page = await this.context.newPage();
      tabId = Array.from(this.tabs).find(([, item]) => item === page)?.[0];
    }
    const page = typeof tabId === 'number' && this.tabs.get(tabId);
    if (!page || page.isClosed()) throw new Error('TAB_UNAVAILABLE: 请用 tabs 重新获取标签页。');
    if (action === 'close') {
      await page.close();
      if (!this.tabs.size) await this.close();
      return { ok: true, tabId };
    }
    if (ref !== undefined && input.snapshotId !== undefined && input.snapshotId !== this.snapshots.get(page)?.id) {
      throw new Error('STALE_SNAPSHOT: 请重新获取快照和元素引用。');
    }
    if (action !== 'snapshot' && action !== 'screenshot') this.snapshots.delete(page);
    if (url) {
      this.blockedErrors.delete(page);
      try {
        await page.goto(url, { waitUntil: 'domcontentloaded' });
      } catch (error) {
        const blocked = this.blockedErrors.get(page);
        if (blocked) throw new Error(blocked);
        throw error;
      } finally {
        this.blockedErrors.delete(page);
      }
    } else if (action === 'scroll' && ref === undefined) {
      await page.evaluate(delta => window.scrollBy({ top: delta, behavior: 'instant' }), input.deltaY as number);
    } else if (action === 'click' || action === 'fill' || action === 'press' || action === 'scroll') {
      const target = page.getByRef(ref as string);
      if (action === 'scroll') await target.scrollIntoViewIfNeeded();
      else if (action === 'click') await target.click();
      else if (value !== undefined) {
        await target.fill(value);
        if (input.codePoints !== undefined) {
          const actual = await target.evaluate(element => 'value' in element ? element.value : element.textContent);
          exactMatch = actual === value;
        }
      } else {
        await target.press(text as string);
      }
    } else if (action === 'screenshot') {
      const image = await page.screenshot({ type: 'png' });
      return { ok: true, tabId, screenshotPngBase64: image.toString('base64') };
    }
    if (page.isClosed()) return { ok: true, tabId, closed: true };
    let record = this.snapshots.get(page);
    if (!offset) {
      record = { id: this.nextSnapshotId++, text: await page.ariaSnapshot({ mode: 'ai' }) };
      this.snapshots.set(page, record);
    } else if (!record || input.snapshotId !== record.id || offset >= record.text.length) {
      throw new Error('STALE_SNAPSHOT: 请省略 offset 和 snapshotId 获取新快照。');
    }
    const total = record.text.length;
    let end = Math.min(offset + 8_000, total);
    if (end < total) {
      const line = record.text.lastIndexOf('\n', end - 1);
      if (line >= offset + 4_000) end = line + 1;
      else if (/[\uD800-\uDBFF]/.test(record.text[end - 1]!)) end--;
    }
    const scrollY = action === 'scroll' ? await page.evaluate(() => window.scrollY) : undefined;
    return {
      ok: true, tabId, title: await page.title(), url: page.url(), scrollY, exactMatch,
      snapshotId: record.id, offset, total, nextOffset: end < total ? end : null,
      snapshot: record.text.slice(offset, end),
    };
  }
}
