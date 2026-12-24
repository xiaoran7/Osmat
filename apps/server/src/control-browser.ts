import { execFile } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { mkdir, mkdtemp, readdir, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import type { BrowserContext, Page } from 'playwright-core';

// Only available inside page.evaluate. The Hub compiles against Node without lib.dom.
declare const window: { scrollY: number; scrollBy(options: { top: number; behavior: 'instant' }): void };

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

async function registeredBrowsers(): Promise<string[]> {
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
    const stdout = await new Promise<string>((resolve, reject) => {
      execFile(
        join(root, 'System32/WindowsPowerShell/v1.0/powershell.exe'),
        ['-NoProfile', '-NonInteractive', '-Command', script],
        { windowsHide: true, timeout: 2_500, encoding: 'utf8' },
        (error, output) => (error ? reject(error) : resolve(output)),
      );
    });
    return stdout.split(/\r?\n/).map(path => path.trim().replace(/^"|"$/g, '')).filter(Boolean);
  } catch {
    return [];
  }
}

async function executable(path: string): Promise<boolean> {
  if (!isAbsolute(path) || !/\.exe$/i.test(path)) return false;
  try {
    return (await stat(path)).isFile();
  } catch {
    return false;
  }
}

let cachedControlBrowser: string | undefined;

export function resetControlBrowserCacheForTest(): void {
  cachedControlBrowser = undefined;
}

export async function findControlBrowser(): Promise<string | undefined> {
  const configured = process.env.OSMAT_CONTROL_BROWSER?.trim();
  if (configured) return (await executable(configured)) ? configured : undefined;
  if (cachedControlBrowser) {
    if (await executable(cachedControlBrowser)) return cachedControlBrowser;
    cachedControlBrowser = undefined;
  }
  const roots = [process.env.ProgramFiles, process.env['ProgramFiles(x86)'], process.env.LOCALAPPDATA];
  for (const root of roots) {
    if (!root) continue;
    for (const rel of ['Google/Chrome/Application/chrome.exe', 'Microsoft/Edge/Application/msedge.exe']) {
      const path = join(root, rel);
      if (await executable(path)) {
        cachedControlBrowser = path;
        return path;
      }
    }
  }
  for (const path of await registeredBrowsers()) {
    if (await executable(path)) {
      cachedControlBrowser = path;
      return path;
    }
  }
  return undefined;
}

export type ControlBrowserErrorCode =
  | 'ACTION_RECEIPT_INDETERMINATE'
  | 'ACTION_TIMEOUT'
  | 'BROWSER_DISCONNECTED'
  | 'BROWSER_MISSING'
  | 'TAB_UNAVAILABLE'
  | 'STALE_SNAPSHOT'
  | 'INVALID_INPUT';

export type ControlBrowserRetryAction = 'control_status' | 'snapshot' | 'tabs' | 'none';

export interface ControlBrowserErrorOptions {
  code: ControlBrowserErrorCode;
  actionDispatched?: boolean;
  doNotReplay?: boolean;
  retryAction: ControlBrowserRetryAction;
  cause?: unknown;
}

export class ControlBrowserError extends Error {
  readonly code: ControlBrowserErrorCode;
  readonly actionDispatched: boolean;
  readonly doNotReplay: boolean;
  readonly retryAction: ControlBrowserRetryAction;

  constructor(message: string, options: ControlBrowserErrorOptions) {
    super(message, options.cause !== undefined ? { cause: options.cause } : undefined);
    this.name = 'ControlBrowserError';
    this.code = options.code;
    this.actionDispatched = options.actionDispatched ?? false;
    this.doNotReplay = options.doNotReplay ?? false;
    this.retryAction = options.retryAction;
  }
}

function invalidInput(message: string) {
  return new ControlBrowserError(message, { code: 'INVALID_INPUT', retryAction: 'none' });
}

function hasPostDispatchSignal(error: unknown, action: string): boolean {
  const message = error instanceof Error ? error.message : String(error);
  if (/click action done|press action done|fill action done|waiting for scheduled navigations to finish/i.test(message)) {
    return true;
  }
  return action === 'press' && /elementHandle\.press\(/i.test(message);
}

function isTimeoutError(error: unknown): boolean {
  if (error instanceof Error && error.name === 'TimeoutError') return true;
  const message = error instanceof Error ? error.message : String(error);
  return /\bTimeout\b.*\bexceeded\b/i.test(message);
}

function isPageClosedOrUnavailable(page: Page, error: unknown): boolean {
  if (page.isClosed()) return true;
  const message = error instanceof Error ? error.message : String(error);
  return /target page, context or browser has been closed|page closed|target closed/i.test(message);
}

function isNavigationContextError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return /execution context was destroyed|cannot find context|frame was detached/i.test(message);
}

function indeterminateReceipt(action: string, page: Page, error: unknown): ControlBrowserError {
  const retryAction: ControlBrowserRetryAction = isPageClosedOrUnavailable(page, error) ? 'tabs' : 'snapshot';
  return new ControlBrowserError(
    `ACTION_RECEIPT_INDETERMINATE: ${action} 已派发，但页面仍在导航或状态读取失败，请先用 ${retryAction} 检查页面结果，切勿重复提交。`,
    {
      code: 'ACTION_RECEIPT_INDETERMINATE',
      actionDispatched: true,
      doNotReplay: true,
      retryAction,
      cause: error,
    },
  );
}

function fillText(text: unknown, points: unknown): string {
  if (points === undefined) {
    if (typeof text !== 'string' || text.includes('\0')) throw invalidInput('fill 需要有效文本，精确输入可使用 codePoints。');
    return text;
  }
  if (text !== undefined || !Array.isArray(points) || !points.length) {
    throw invalidInput('精确输入需要非空 codePoints 数组，请省略 text。');
  }
  return points.map(point => {
    if (typeof point !== 'string' || !/^U\+[0-9a-f]{4,6}$/i.test(point)) throw invalidInput('请按 U+XXXX 格式提供码点。');
    const value = Number.parseInt(point.slice(2), 16);
    if (!value || value > 0x10ffff || (value >= 0xd800 && value <= 0xdfff)) throw invalidInput('无效或不可输入的 Unicode 码点。');
    return String.fromCodePoint(value);
  }).join('');
}

function pageUrl(value: unknown) {
  const url = typeof value === 'string' ? URL.parse(value) : null;
  if (!url || !['http:', 'https:'].includes(url.protocol) || url.username || url.password) {
    throw invalidInput('请提供不含登录凭据的 HTTP 或 HTTPS 地址。');
  }
  return url.href;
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
  private context?: BrowserContext;
  private profile?: string;
  private tabs = new Map<number, Page>();
  private nextId = 1;
  private snapshots = new WeakMap<Page, { id: number; text: string }>();
  private nextSnapshotId = 1;
  private newPageLock: Promise<void> = Promise.resolve();
  private probingNewPage = false;
  private deferredProbePages: Page[] = [];

  private async withNewPageLock<T>(task: () => Promise<T>): Promise<T> {
    const previous = this.newPageLock;
    let release!: () => void;
    this.newPageLock = new Promise<void>(resolve => {
      release = resolve;
    });
    await previous;
    try {
      return await task();
    } finally {
      release();
    }
  }

  private findTabId(page: Page): number | undefined {
    for (const [id, item] of this.tabs) {
      if (item === page) return id;
    }
    return undefined;
  }

  private register(page: Page): number | undefined {
    if (this.probingNewPage) {
      this.deferredProbePages.push(page);
      return undefined;
    }
    const existing = this.findTabId(page);
    if (existing !== undefined) return existing;
    const id = this.nextId++;
    this.tabs.set(id, page);
    page.once('close', () => {
      this.tabs.delete(id);
      this.snapshots.delete(page);
    });
    page.on('framenavigated', frame => {
      if (frame === page.mainFrame()) this.snapshots.delete(page);
    });
    return id;
  }

  private async connect() {
    if (this.context?.browser()?.isConnected()) return this.context;
    await this.close();
    const executablePath = await findControlBrowser();
    if (!executablePath) {
      throw new ControlBrowserError(process.env.OSMAT_CONTROL_BROWSER?.trim()
        ? 'BROWSER_MISSING: OSMAT_CONTROL_BROWSER 必须指向可用的浏览器 exe 绝对路径。'
        : 'BROWSER_MISSING: 请安装 Chrome 或 Edge，或设置 OSMAT_CONTROL_BROWSER。', {
        code: 'BROWSER_MISSING',
        retryAction: 'control_status',
      });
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
    const owner = this.context?.browser()?.isConnected() ? this : new ControlBrowser();
    try {
      const context = await owner.connect();
      const page = await owner.withNewPageLock(async () => {
        owner.probingNewPage = true;
        let probePage: Page | undefined;
        try {
          probePage = await context.newPage();
          return probePage;
        } finally {
          owner.probingNewPage = false;
          const deferred = owner.deferredProbePages.splice(0);
          for (const candidate of deferred) {
            if (candidate !== probePage && owner.context === context && !candidate.isClosed()) {
              owner.register(candidate);
            }
          }
        }
      });
      try {
        await page.ariaSnapshot({ mode: 'ai' });
      } finally {
        await page.close().catch(() => undefined);
      }
      return { ok: true, state: 'ready' };
    } catch (error) {
      const missing = error instanceof ControlBrowserError
        ? error.code === 'BROWSER_MISSING'
        : error instanceof Error && error.message.startsWith('BROWSER_MISSING');
      return {
        ok: false, state: missing ? 'missing' : 'unavailable',
        error: missing ? (error as Error).message : 'BROWSER_UNAVAILABLE: 隔离浏览器启动或读取失败，请重新检测。',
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
    this.deferredProbePages.length = 0;
    this.snapshots = new WeakMap();
    try {
      await context?.close();
    } catch (error) {
      if (!(error instanceof Error && /already closed|has been closed|disconnected|EPIPE|ECONNRESET/i.test(error.message))) {
        throw error;
      }
    } finally {
      if (profile) await removeProfile(profile);
    }
  }

  private rethrowSessionError(page: Page, error: unknown): never {
    if (!this.context?.browser()?.isConnected()) {
      throw new ControlBrowserError('BROWSER_DISCONNECTED: 请用 open 重新连接。', {
        code: 'BROWSER_DISCONNECTED',
        retryAction: 'control_status',
        cause: error,
      });
    }
    if (isPageClosedOrUnavailable(page, error)) {
      throw new ControlBrowserError('TAB_UNAVAILABLE: 请用 tabs 重新获取标签页。', {
        code: 'TAB_UNAVAILABLE',
        retryAction: 'tabs',
        cause: error,
      });
    }
    throw error;
  }

  private rethrowActionError(
    action: string,
    page: Page,
    error: unknown,
    timeoutRetryAction: ControlBrowserRetryAction = 'snapshot',
  ): never {
    if (error instanceof ControlBrowserError) throw error;
    if (isTimeoutError(error)) {
      const hint = timeoutRetryAction === 'tabs' ? '请重试 tabs。' : '请重新获取快照后重试。';
      throw new ControlBrowserError(`ACTION_TIMEOUT: ${action} 超时，${hint}`, {
        code: 'ACTION_TIMEOUT',
        actionDispatched: false,
        doNotReplay: false,
        retryAction: timeoutRetryAction,
        cause: error,
      });
    }
    this.rethrowSessionError(page, error);
  }

  async run(input: Record<string, unknown>): Promise<Record<string, unknown>> {
    const { action, ref, text } = input;
    if (typeof action !== 'string' || !browserTool.inputSchema.properties.action.enum.includes(action)) {
      throw invalidInput('未知的浏览器操作。');
    }
    const { offset = 0 } = input;
    if (typeof offset !== 'number' || !Number.isSafeInteger(offset) || offset < 0 ||
        (input.offset !== undefined && action !== 'snapshot')) throw invalidInput('Invalid snapshot offset.');
    if (input.snapshotId !== undefined && (typeof input.snapshotId !== 'number' ||
        !Number.isSafeInteger(input.snapshotId) || input.snapshotId < 1)) throw invalidInput('Invalid snapshotId.');
    if (input.codePoints !== undefined && action !== 'fill') throw invalidInput('codePoints 仅适用于 fill。');
    const value = action === 'fill' ? fillText(text, input.codePoints) : undefined;
    let exactMatch: boolean | undefined;
    const url = action === 'open' || action === 'navigate' ? pageUrl(input.url) : undefined;
    if (action === 'tabs' || action === 'open') await this.connect();
    if (!this.context?.browser()?.isConnected()) {
      throw new ControlBrowserError('BROWSER_DISCONNECTED: 请用 open 重新连接。', {
        code: 'BROWSER_DISCONNECTED',
        retryAction: 'control_status',
      });
    }
    if (action === 'tabs') {
      const results = await Promise.all(Array.from(this.tabs, async ([tabId, page]) => {
        if (page.isClosed()) {
          this.tabs.delete(tabId);
          this.snapshots.delete(page);
          return null;
        }
        let title = '';
        try {
          title = await page.title();
        } catch (error) {
          if (!this.context?.browser()?.isConnected()) {
            throw new ControlBrowserError('BROWSER_DISCONNECTED: 请用 open 重新连接。', {
              code: 'BROWSER_DISCONNECTED',
              retryAction: 'control_status',
              cause: error,
            });
          }
          if (isPageClosedOrUnavailable(page, error)) {
            this.tabs.delete(tabId);
            this.snapshots.delete(page);
            return null;
          }
          if (!isNavigationContextError(error)) {
            this.rethrowActionError('tabs', page, error, 'tabs');
          }
        }
        if (page.isClosed()) {
          this.tabs.delete(tabId);
          this.snapshots.delete(page);
          return null;
        }
        return { tabId, title, url: page.url() };
      }));
      return { ok: true, tabs: results.filter((tab): tab is NonNullable<typeof tab> => tab !== null) };
    }

    let tabId = input.tabId;
    if (action === 'open') {
      const onlyTab = this.tabs.size === 1 ? this.tabs.values().next().value : undefined;
      const page = onlyTab?.url() === 'about:blank'
        ? onlyTab
        : await this.withNewPageLock(async () => {
          if (!this.context?.browser()?.isConnected()) {
            throw new ControlBrowserError('BROWSER_DISCONNECTED: 请用 open 重新连接。', {
              code: 'BROWSER_DISCONNECTED',
              retryAction: 'control_status',
            });
          }
          return this.context.newPage();
        });
      tabId = this.findTabId(page) ?? (!page.isClosed() ? this.register(page) : undefined);
    }
    const page = typeof tabId === 'number' && this.tabs.get(tabId);
    if (!page || page.isClosed()) {
      throw new ControlBrowserError('TAB_UNAVAILABLE: 请用 tabs 重新获取标签页。', {
        code: 'TAB_UNAVAILABLE',
        retryAction: 'tabs',
      });
    }
    if (action === 'close') {
      try {
        await page.close();
      } catch (error) {
        this.rethrowActionError('close', page, error);
      }
      if (!this.tabs.size) await this.close();
      return { ok: true, tabId };
    }
    if (ref !== undefined && input.snapshotId !== undefined && input.snapshotId !== this.snapshots.get(page)?.id) {
      throw new ControlBrowserError('STALE_SNAPSHOT: 请重新获取快照和元素引用。', {
        code: 'STALE_SNAPSHOT',
        retryAction: 'snapshot',
      });
    }
    let actionDispatched = false;
    if (url) {
      this.snapshots.delete(page);
      try {
        await page.goto(url, { waitUntil: 'domcontentloaded' });
      } catch (error) {
        if (error instanceof ControlBrowserError) throw error;
        if (isTimeoutError(error)) {
          throw new ControlBrowserError('ACTION_TIMEOUT: 页面导航超时，请重新获取快照或检查地址后重试。', {
            code: 'ACTION_TIMEOUT',
            actionDispatched: false,
            doNotReplay: false,
            retryAction: 'snapshot',
            cause: error,
          });
        }
        this.rethrowSessionError(page, error);
      }
    } else if (action === 'scroll' && ref === undefined) {
      if (typeof input.deltaY !== 'number' || !Number.isSafeInteger(input.deltaY) || !input.deltaY) {
        throw invalidInput('scroll 需要 ref 或非零整数 deltaY。');
      }
      this.snapshots.delete(page);
      try {
        await page.evaluate(delta => window.scrollBy({ top: delta, behavior: 'instant' }), input.deltaY);
      } catch (error) {
        this.rethrowActionError('scroll', page, error);
      }
    } else if (action === 'click' || action === 'fill' || action === 'press' || action === 'scroll') {
      if (typeof ref !== 'string' || !/^(f\d+)?e\d+$/.test(ref)) throw invalidInput('请提供最近一次快照中的 ref。');
      if (action === 'press' && (typeof text !== 'string' || !text)) throw invalidInput('请提供按键名称 text。');
      const target = page.getByRef(ref);
      this.snapshots.delete(page);
      try {
        if (action === 'scroll') await target.scrollIntoViewIfNeeded();
        else if (action === 'click') {
          await target.click();
          actionDispatched = true;
        } else if (value !== undefined) {
          await target.fill(value);
          actionDispatched = true;
          if (input.codePoints !== undefined) {
            const actual = await target.evaluate(element => 'value' in element ? element.value : element.textContent);
            exactMatch = actual === value;
          }
        } else {
          await target.press(text as string);
          actionDispatched = true;
        }
      } catch (error) {
        if (error instanceof ControlBrowserError) throw error;
        if (actionDispatched || hasPostDispatchSignal(error, action)) {
          throw indeterminateReceipt(action, page, error);
        }
        if (isTimeoutError(error)) {
          throw new ControlBrowserError(`ACTION_TIMEOUT: ${action} 在派发前超时，请重新获取快照后重试。`, {
            code: 'ACTION_TIMEOUT',
            actionDispatched: false,
            doNotReplay: false,
            retryAction: 'snapshot',
            cause: error,
          });
        }
        this.rethrowSessionError(page, error);
      }
    } else if (action === 'screenshot') {
      try {
        const image = await page.screenshot({ type: 'png' });
        return { ok: true, tabId, screenshotPngBase64: image.toString('base64') };
      } catch (error) {
        this.rethrowActionError('screenshot', page, error);
      }
    }
    if (page.isClosed()) return { ok: true, tabId, closed: true };
    let record = this.snapshots.get(page);
    try {
      if (!offset) {
        record = { id: this.nextSnapshotId++, text: await page.ariaSnapshot({ mode: 'ai' }) };
        this.snapshots.set(page, record);
      } else if (!record || input.snapshotId !== record.id || offset >= record.text.length) {
        throw new ControlBrowserError('STALE_SNAPSHOT: 请省略 offset 和 snapshotId 获取新快照。', {
          code: 'STALE_SNAPSHOT',
          retryAction: 'snapshot',
        });
      }
      const total = record.text.length;
      let end = Math.min(offset + 8_000, total);
      if (end < total) {
        const line = record.text.lastIndexOf('\n', end - 1);
        if (line >= offset + 4_000) end = line + 1;
        else if (/[\uD800-\uDBFF]/.test(record.text[end - 1]!)) end--;
      }
      const scrollY = action === 'scroll' ? await page.evaluate(() => window.scrollY) : undefined;
      const title = await page.title();
      return {
        ok: true, tabId, title, url: page.url(), scrollY, exactMatch,
        snapshotId: record.id, offset, total, nextOffset: end < total ? end : null,
        snapshot: record.text.slice(offset, end),
      };
    } catch (error) {
      if (error instanceof ControlBrowserError) throw error;
      if (actionDispatched) {
        throw indeterminateReceipt(String(action), page, error);
      }
      this.rethrowSessionError(page, error);
    }
  }
}
