/**
 * Waiting, selecting, history, dialogs and uploads of the isolated browser (`control-browser-actions.test.ts`).
 * Author: Tanner
 */
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { ControlBrowser, findControlBrowser } from '../src/control-browser.js';
import { formatControlError } from '../src/control-mcp.js';

const hasBrowser = Boolean(await findControlBrowser());
const dir = mkdtempSync(join(tmpdir(), 'osmat-browser-actions-'));
const browser = new ControlBrowser();
const PAGE = `<select aria-label="城市" onchange="document.title=this.value"><option value="bj">北京</option><option value="sh">上海</option></select>
<button onclick="setTimeout(()=>{document.querySelector('p').textContent='加载完成'},300)">加载</button>
<button onclick="this.textContent=confirm('确定删除吗？')?'已删除':'未删除'">删除</button>
<button onclick="this.textContent=prompt('新名字')">改名</button>
<input type="file" aria-label="附件" onchange="document.querySelector('p').textContent='收到 '+this.files[0].name">
<button onclick="document.querySelector('input').click()">选择文件</button><p>等待中</p><a href="/next">下一页</a>`;
let slow = false;
const server = createServer((request, response) => {
  response.setHeader('Content-Type', 'text/html;charset=UTF-8');
  response.setHeader('Cache-Control', 'no-store');
  if (slow) return void response.write('<p>');
  response.end(request.url === '/state' ? '<button onclick="history.pushState(2,0);this.textContent=\'第二步\'">第一步</button><script>onpopstate=()=>{document.querySelector("button").textContent="第一步"}</script>' : request.url === '/warn' ? '<input aria-label="草稿"><script>addEventListener("beforeunload",e=>e.preventDefault())</script>' : request.url === '/next' ? '<h1>第二页</h1>' : PAGE);
});
const ref = (page: Record<string, unknown>, label: string) => String(page.snapshot).split('\n')
  .find(line => line.includes(label))?.match(/\[ref=(\w+)\]/)?.[1];

afterAll(async () => {
  await browser.close();
  server.closeAllConnections();
  server.close();
  rmSync(dir, { recursive: true, force: true });
});

it('rejects invalid input before touching a page', async () => {
  for (const input of [
    { action: 'upload', ref: 'e1', files: ['/etc/hosts'] }, { action: 'select', ref: 'e1' }, { action: 'wait' }, { action: 'wait', text: 'x', timeoutMs: 60_000 },
    { action: 'wait', text: 'x', onDialog: 'accept' }, { action: 'click', ref: 'e1', promptText: 'x' },
  ]) await expect(browser.run({ tabId: 1, ...input })).rejects.toMatchObject({ code: 'INVALID_INPUT' });
  mkdirSync(join(dir, '.ssh'));
  writeFileSync(join(dir, '.ssh', 'id'), 'secret');
  for (const files of [[], ['relative.txt'], ['//server/share/a.txt'], [dir], [join(dir, 'missing')], [join(dir, '.ssh', 'id')]]) {
    await expect(browser.upload({ tabId: 1, ref: 'e1', files })).rejects.toMatchObject({ code: 'INVALID_INPUT' });
  }
});

it('refuses to upload credentials, system files and hub data, whether or not they exist', async () => {
  vi.stubEnv('OSMAT_DATA_DIR', join(dir, 'hub-data'));
  mkdirSync(join(dir, 'hub-data'));
  for (const name of ['.env', 'server.pem', 'hub-data/state.json']) writeFileSync(join(dir, name), 'secret');
  const files = [
    '.env', '.env.local', 'server.pem', 'id_ed25519', 'hub-data/state.json', 'notes.txt:stream',
    ...['.aws/credentials', '.kube/config', '.config/gcloud/x.db', '.codex/auth.json', '.claude/settings.json', '.gemini/oauth.json'],
    ...['Roaming/gcloud/credentials.db', 'Roaming/GitHub CLI/hosts.yml', 'Roaming/Microsoft/Credentials/ABC', 'Roaming/Mozilla/Firefox/Profiles/x/logins.json',
      'Local/Google/Chrome/User Data/Default/Login Data', 'Local/Microsoft/Edge/User Data/Default/Network/Cookies', 'Local/Chromium/User Data/Local State'].map(name => `AppData/${name}`),
  ].map(name => join(dir, name));
  files.push(process.platform === 'win32' ? 'C:\\Windows\\win.ini' : '/etc/passwd');
  if (process.platform !== 'win32') {
    for (const [name, target] of [['env-link.txt', join(dir, '.env')], ['data-link.txt', join(dir, 'hub-data/state.json')], ['system-link.txt', '/etc/passwd']] as const) {
      symlinkSync(target, join(dir, name));
      files.push(join(dir, name));
    }
  }
  try {
    for (const file of files) {
      await expect(browser.upload({ tabId: 1, ref: 'e1', files: [file] }), file).rejects.toMatchObject({ message: expect.stringContaining('受保护') });
    }
  } finally {
    vi.unstubAllEnvs();
  }
});

/** A browser whose only tab is `page`; nothing is launched. */
function withPage(page: Record<string, unknown>) {
  const mocked = new ControlBrowser();
  const state = mocked as unknown as { context: unknown; tabs: Map<number, unknown> };
  state.context = { browser: () => ({ isConnected: () => true }) };
  state.tabs.set(1, { isClosed: () => false, url: () => 'http://127.0.0.1/', ariaSnapshot: async () => '', title: async () => '', ...page });
  return mocked;
}
const DO_NOT_REPLAY = { code: 'ACTION_RECEIPT_INDETERMINATE', actionDispatched: true, doNotReplay: true };

it('does not invite a second jump when the page cannot be read after going back', async () => {
  let jumps = 0;
  const cdp = { send: async () => ({ currentIndex: 1, entries: [{}, {}] }), detach: async () => undefined };
  const mocked = withPage({
    context: () => ({ newCDPSession: async () => cdp }), goBack: async () => { jumps += 1; return null; },
    ariaSnapshot: async () => { throw new Error('Execution context was destroyed'); },
  });
  await expect(mocked.run({ action: 'back', tabId: 1 })).rejects.toMatchObject(DO_NOT_REPLAY);
  expect(jumps).toBe(1);
});

it('does not invite a second jump when going back fails half way, but does when it never started', async () => {
  const back = (entries: unknown[], message: string) => withPage({
    context: () => ({ newCDPSession: async () => ({ send: async () => ({ currentIndex: 1, entries }), detach: async () => undefined }) }),
    goBack: async () => { throw new Error(message); },
  }).run({ action: 'back', tabId: 1 });
  for (const message of ['page.goBack: net::ERR_ABORTED', 'Execution context was destroyed']) {
    await expect(back([{}, {}], message)).rejects.toMatchObject(DO_NOT_REPLAY);
  }
  await expect(back([], '')).rejects.toMatchObject({ code: 'INVALID_INPUT', doNotReplay: false });
});

it('does not invite a second click when an upload button opens no file chooser', async () => {
  let clicks = 0;
  const file = join(dir, 'a.txt');
  writeFileSync(file, 'ok');
  const timeout = Object.assign(new Error('page.waitForEvent: Timeout 5000ms exceeded.'), { name: 'TimeoutError' });
  const upload = (click: () => Promise<void>) => withPage({
    waitForEvent: async () => { throw timeout; }, getByRef: () => ({ evaluate: async () => false, click }),
  }).upload({ tabId: 1, ref: 'e1', files: [file] });
  await expect(upload(async () => { clicks += 1; })).rejects.toMatchObject(DO_NOT_REPLAY);
  expect(clicks).toBe(1);
  await expect(upload(async () => { throw timeout; })).rejects.toMatchObject({ code: 'ACTION_TIMEOUT', actionDispatched: false });
});

it('treats performing click action timeouts as indeterminate receipts for click and upload', async () => {
  const performingClickTimeout = Object.assign(new Error([
    'locator.click: Timeout 5000ms exceeded.',
    'Call log:',
    '  - waiting for locator(\'aria-ref=e3\')',
    '  - locator resolved to <button id="slow-submit">提交</button>',
    '  - attempting click action',
    '  - waiting for element to be visible, enabled and stable',
    '  - element is visible, enabled and stable',
    '  - scrolling into view if needed',
    '  - done scrolling',
    '  - performing click action',
  ].join('\n')), { name: 'TimeoutError' });
  const expected = { ...DO_NOT_REPLAY, name: 'ControlBrowserError', retryAction: 'snapshot' };
  const mockedClick = withPage({ getByRef: () => ({ click: async () => { throw performingClickTimeout; } }) });
  await expect(mockedClick.run({ action: 'click', tabId: 1, ref: 'e3' })).rejects.toMatchObject(expected);

  const file = join(dir, 'performing-upload.txt');
  writeFileSync(file, 'ok');
  const mockedUpload = withPage({
    waitForEvent: () => new Promise(() => undefined),
    getByRef: () => ({ evaluate: async () => false, click: async () => { throw performingClickTimeout; } }),
  });
  await expect(mockedUpload.upload({ tabId: 1, ref: 'e3', files: [file] })).rejects.toMatchObject(expected);
});

it('keeps pre-dispatch click timeouts replayable when performing click action was never logged', async () => {
  const preDispatchLogs = [
    ['locator.click: Timeout 5000ms exceeded.', 'Call log:', '  - waiting for locator(\'aria-ref=e4\')', '  - element is not enabled', '  - retrying click action'],
    ['locator.click: Timeout 5000ms exceeded.', 'Call log:', '  - waiting for locator(\'aria-ref=e5\')', '  - <div>遮罩</div> intercepts pointer events', '  - retrying click action'],
    ['locator.click: Timeout 5000ms exceeded.', 'Call log:', '  - waiting for locator(\'aria-ref=e99\')'],
  ];
  for (const lines of preDispatchLogs) {
    const err = Object.assign(new Error(lines.join('\n')), { name: 'TimeoutError' });
    const mocked = withPage({ getByRef: () => ({ click: async () => { throw err; } }) });
    await expect(mocked.run({ action: 'click', tabId: 1, ref: 'e4' })).rejects.toMatchObject({
      name: 'ControlBrowserError',
      code: 'ACTION_TIMEOUT',
      actionDispatched: false,
      doNotReplay: false,
      retryAction: 'snapshot',
    });
  }
});

type MockOpenPage = {
  isClosed: () => boolean;
  url: () => string;
  goto: (targetUrl: string) => Promise<void>;
  close: () => Promise<void>;
  title: () => Promise<string>;
  ariaSnapshot: () => Promise<string>;
  once: () => void;
  on: () => void;
  mainFrame: () => object;
};

function makeMockPage(overrides: Partial<MockOpenPage> = {}): MockOpenPage & { closed: boolean; closeCalls: number } {
  const frame = {};
  const page = {
    closed: false,
    closeCalls: 0,
    isClosed() { return page.closed; },
    url: () => 'about:blank',
    goto: async () => undefined,
    close: async () => {
      page.closeCalls += 1;
      page.closed = true;
    },
    title: async () => 'OK',
    ariaSnapshot: async () => '- text "ok"',
    once: () => undefined,
    on: () => undefined,
    mainFrame: () => frame,
    ...overrides,
  };
  return page;
}

it('rolls back a cold-start failed open and resets the empty context before a subsequent valid open', async () => {
  const mocked = new ControlBrowser();
  const state = mocked as unknown as {
    context?: { browser: () => { isConnected: () => boolean }; close: () => Promise<void>; newPage: () => Promise<MockOpenPage> };
    tabs: Map<number, MockOpenPage>;
    connect: () => Promise<unknown>;
    register: (page: MockOpenPage) => number | undefined;
  };
  let connectCount = 0;
  let contextCloseCount = 0;
  const firstBlank = makeMockPage({
    goto: async () => {
      throw new Error('page.goto: net::ERR_CONNECTION_REFUSED at http://127.0.0.1:1/\nCall log:\n  - navigating');
    },
    close: async () => {
      firstBlank.closeCalls += 1;
      firstBlank.closed = true;
      throw new Error('secondary page close error');
    },
  });
  const secondBlank = makeMockPage({
    url: () => 'about:blank',
    goto: async () => {
      secondBlank.url = () => 'http://127.0.0.1/ok';
    },
  });
  state.connect = async () => {
    if (state.context?.browser().isConnected()) return state.context;
    connectCount += 1;
    const initial = connectCount === 1 ? firstBlank : secondBlank;
    let connected = true;
    state.context = {
      browser: () => ({ isConnected: () => connected }),
      close: async () => {
        contextCloseCount += 1;
        connected = false;
      },
      newPage: async () => initial,
    };
    state.register(initial);
    return state.context;
  };

  let caught: unknown;
  try {
    await mocked.run({ action: 'open', url: 'http://127.0.0.1:1/' });
  } catch (error) {
    caught = error;
  }
  expect(caught).toMatchObject({
    name: 'ControlBrowserError',
    code: 'NAVIGATION_FAILED',
    actionDispatched: false,
    doNotReplay: false,
    retryAction: 'none',
    message: expect.stringContaining('page.goto: net::ERR_CONNECTION_REFUSED at http://127.0.0.1:1/'),
  });
  expect(firstBlank.closeCalls).toBe(1);
  expect(contextCloseCount).toBe(1);
  expect(state.tabs.size).toBe(0);
  expect(state.context).toBeUndefined();

  const formatted = formatControlError(caught);
  expect(formatted).toMatchObject({
    ok: false,
    code: 'NAVIGATION_FAILED',
    actionDispatched: false,
    doNotReplay: false,
    nextStep: 'none',
  });
  expect('retry' in formatted).toBe(false);

  const opened = await mocked.run({ action: 'open', url: 'http://127.0.0.1/ok' });
  expect(opened).toMatchObject({ ok: true, url: 'http://127.0.0.1/ok' });
  expect(connectCount).toBe(2);
  expect(state.tabs.size).toBe(1);
});

it('rolls back a failed open alongside an existing healthy tab without disturbing the healthy tab', async () => {
  const mocked = new ControlBrowser();
  const state = mocked as unknown as {
    context?: { browser: () => { isConnected: () => boolean }; close: () => Promise<void>; newPage: () => Promise<MockOpenPage> };
    tabs: Map<number, MockOpenPage>;
    connect: () => Promise<unknown>;
    register: (page: MockOpenPage) => number | undefined;
  };
  let contextCloseCount = 0;
  const healthy = makeMockPage({ url: () => 'http://127.0.0.1/healthy', title: async () => 'Healthy' });
  const failing = makeMockPage({
    goto: async () => { throw new Error('page.goto: net::ERR_NAME_NOT_RESOLVED at http://bad.invalid/'); },
  });
  state.context = {
    browser: () => ({ isConnected: () => true }),
    close: async () => { contextCloseCount += 1; },
    newPage: async () => failing,
  };
  state.register(healthy);
  state.connect = async () => state.context;

  await expect(mocked.run({ action: 'open', url: 'http://bad.invalid/' })).rejects.toMatchObject({
    name: 'ControlBrowserError',
    code: 'NAVIGATION_FAILED',
    actionDispatched: false,
    doNotReplay: false,
    retryAction: 'none',
  });
  expect(failing.closeCalls).toBe(1);
  expect(healthy.closeCalls).toBe(0);
  expect(contextCloseCount).toBe(0);
  expect(await mocked.run({ action: 'tabs' })).toEqual({
    ok: true,
    tabs: [{ tabId: 1, title: 'Healthy', url: 'http://127.0.0.1/healthy' }],
  });
});

it('rolls back a timed-out open tab and throws ACTION_TIMEOUT with retryAction none', async () => {
  const mocked = new ControlBrowser();
  const state = mocked as unknown as {
    context?: { browser: () => { isConnected: () => boolean }; close: () => Promise<void>; newPage: () => Promise<MockOpenPage> };
    tabs: Map<number, MockOpenPage>;
    connect: () => Promise<unknown>;
    register: (page: MockOpenPage) => number | undefined;
  };
  const timeout = Object.assign(new Error('page.goto: Timeout 15000ms exceeded.'), { name: 'TimeoutError' });
  const blank = makeMockPage({ goto: async () => { throw timeout; } });
  let contextCloseCount = 0;
  state.connect = async () => {
    state.context = {
      browser: () => ({ isConnected: () => true }),
      close: async () => { contextCloseCount += 1; },
      newPage: async () => blank,
    };
    state.register(blank);
    return state.context;
  };

  await expect(mocked.run({ action: 'open', url: 'http://127.0.0.1/slow' })).rejects.toMatchObject({
    name: 'ControlBrowserError',
    code: 'ACTION_TIMEOUT',
    actionDispatched: false,
    doNotReplay: false,
    retryAction: 'none',
  });
  expect(blank.closeCalls).toBe(1);
  expect(contextCloseCount).toBe(1);
  expect(state.tabs.size).toBe(0);
});

it('preserves the tab on failed navigate, returns NAVIGATION_FAILED with retryAction snapshot, and omits retry control_status', async () => {
  let closeCalls = 0;
  let closed = false;
  let gotoBehavior: () => Promise<void> = async () => {
    throw new Error('page.goto: net::ERR_CONNECTION_REFUSED at http://127.0.0.1:1/\nCall log:\n  - navigating');
  };
  const mocked = withPage({
    isClosed: () => closed,
    close: async () => { closeCalls += 1; closed = true; },
    goto: async () => gotoBehavior(),
  });
  const state = mocked as unknown as { tabs: Map<number, unknown> };

  let navError: unknown;
  try {
    await mocked.run({ action: 'navigate', tabId: 1, url: 'http://127.0.0.1:1/' });
  } catch (error) {
    navError = error;
  }
  expect(navError).toMatchObject({
    name: 'ControlBrowserError',
    code: 'NAVIGATION_FAILED',
    actionDispatched: false,
    doNotReplay: false,
    retryAction: 'snapshot',
    message: expect.stringContaining('page.goto: net::ERR_CONNECTION_REFUSED at http://127.0.0.1:1/'),
  });
  expect(closeCalls).toBe(0);
  expect(state.tabs.has(1)).toBe(true);

  const formatted = formatControlError(navError);
  expect(formatted).toMatchObject({
    ok: false,
    code: 'NAVIGATION_FAILED',
    actionDispatched: false,
    doNotReplay: false,
    nextStep: 'snapshot',
  });
  expect('retry' in formatted).toBe(false);

  gotoBehavior = async () => {
    closed = true;
    throw new Error('Target page, context or browser has been closed');
  };
  await expect(mocked.run({ action: 'navigate', tabId: 1, url: 'http://127.0.0.1/closed' })).rejects.toMatchObject({
    name: 'ControlBrowserError',
    code: 'TAB_UNAVAILABLE',
    retryAction: 'tabs',
  });
});

describe.runIf(hasBrowser)('in a real browser', () => {
  let url = '';
  let page: Record<string, unknown>;
  beforeAll(async () => {
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;
    page = await browser.run({ action: 'open', url });
  }, 20_000);
  const act = async (input: Record<string, unknown>) => (page = await browser.run({ tabId: page.tabId, ...input }));

  it('selects by label and waits for text', async () => {
    expect((await act({ action: 'select', ref: ref(page, 'combobox'), values: ['上海'] })).title).toBe('sh');
    await act({ action: 'click', ref: ref(page, '"加载"') });
    expect((await act({ action: 'wait', text: '加载完成' })).snapshot).toContain('加载完成');
    expect((await act({ action: 'wait', text: '等待中', state: 'hidden' })).ok).toBe(true);
    await expect(act({ action: 'wait', text: '不存在', timeoutMs: 200 })).rejects.toMatchObject({ code: 'ACTION_TIMEOUT' });
  }, 20_000);

  it('dismisses dialogs unless asked to accept, and reports them once', async () => {
    await act({ action: 'snapshot' });
    await act({ action: 'click', ref: ref(page, '"删除"') });
    expect(page).toMatchObject({ dialogs: [{ type: 'confirm', message: '确定删除吗？', accepted: false }], snapshot: expect.stringContaining('未删除') });
    await act({ action: 'click', ref: ref(page, '"未删除"'), onDialog: 'accept' });
    expect(page).toMatchObject({ dialogs: [{ accepted: true }], snapshot: expect.stringContaining('已删除') });
    await act({ action: 'click', ref: ref(page, '"改名"'), onDialog: 'accept', promptText: '小唐' });
    expect(page.snapshot).toContain('小唐');
    expect((await act({ action: 'snapshot' })).dialogs).toBeUndefined();
  }, 20_000);

  it('uploads through a file field or the button that opens it', async () => {
    const file = join(dir, '报告.txt');
    writeFileSync(file, 'ok');
    page = await browser.upload({ tabId: page.tabId, ref: ref(page, '"附件"'), files: [file] });
    expect(page.snapshot).toContain('收到 报告.txt');
    writeFileSync(join(dir, 'b.txt'), 'ok');
    page = await browser.upload({ tabId: page.tabId, ref: ref(page, '"选择文件"'), files: [join(dir, 'b.txt')] });
    expect(page.snapshot).toContain('收到 b.txt');
  }, 20_000);

  it('leaves a page that warns about unsaved changes', async () => {
    const warned = await browser.run({ action: 'open', url: `${url}warn` });
    const { tabId } = warned;
    await browser.run({ action: 'fill', tabId, ref: ref(warned, 'textbox'), text: 'x' });
    const left = await browser.run({ action: 'navigate', tabId, url: `${url}next` });
    expect(left).toMatchObject({ url: `${url}next`, dialogs: [{ type: 'beforeunload', accepted: true }] });
    await browser.run({ action: 'close', tabId });
  }, 20_000);

  it('goes back and forward, and says when there is nowhere to go or the page is slow', async () => {
    await act({ action: 'click', ref: ref(page, 'link') });
    expect((await act({ action: 'back' })).url).toBe(url);
    expect((await act({ action: 'forward' })).url).toBe(`${url}next`);
    await expect(act({ action: 'forward' })).rejects.toMatchObject({ code: 'INVALID_INPUT' });
    await act({ action: 'click', ref: ref(await act({ action: 'navigate', url: `${url}slow` }), 'link') });
    slow = true;
    await expect(act({ action: 'back' })).rejects.toMatchObject({ code: 'ACTION_RECEIPT_INDETERMINATE', doNotReplay: true });
    slow = false;
    await act({ action: 'navigate', url: `${url}state` });
    await act({ action: 'click', ref: ref(page, 'button') });
    expect(page.snapshot).toContain('第二步');
    expect((await act({ action: 'back' })).snapshot).toContain('第一步');
  }, 40_000);
});
