import { expect, it, vi } from 'vitest';
import { ControlBrowser } from '../src/control-browser.js';
import { formatControlError, handleControlMcpLine } from '../src/control-mcp.js';

type BrowserState = {
  context?: unknown;
  tabs: Map<number, unknown>;
  connect: () => Promise<unknown>;
};

it('fails fast with BROWSER_DISCONNECTED on cold tabs before open without connecting', async () => {
  const browser = new ControlBrowser();
  const state = browser as unknown as BrowserState;
  const connectSpy = vi.spyOn(state, 'connect');

  await expect(browser.run({ action: 'tabs' })).rejects.toMatchObject({
    name: 'ControlBrowserError',
    code: 'BROWSER_DISCONNECTED',
    actionDispatched: false,
    doNotReplay: false,
    retryAction: 'control_status',
  });
  expect(connectSpy).not.toHaveBeenCalled();

  const reply = await handleControlMcpLine(JSON.stringify({
    jsonrpc: '2.0',
    id: 1,
    method: 'tools/call',
    params: { name: 'browser', arguments: { action: 'tabs' } },
  }));
  const payload = JSON.parse((reply?.result as { content: { text: string }[] }).content[0]!.text);
  expect(payload).toMatchObject({
    ok: false,
    code: 'BROWSER_DISCONNECTED',
    actionDispatched: false,
    doNotReplay: false,
    nextStep: 'control_status',
    retry: 'control_status',
  });
});

it('fails fast with BROWSER_DISCONNECTED on tabs after browser exit without reconnecting', async () => {
  const browser = new ControlBrowser();
  const state = browser as unknown as BrowserState;
  let connected = true;
  state.context = { browser: () => ({ isConnected: () => connected }) };
  state.tabs.set(1, {
    isClosed: () => false,
    url: () => 'http://127.0.0.1/work',
    title: async () => 'Work',
  });

  expect(await browser.run({ action: 'tabs' })).toEqual({
    ok: true,
    tabs: [{ tabId: 1, title: 'Work', url: 'http://127.0.0.1/work' }],
  });

  connected = false;
  const connectSpy = vi.spyOn(state, 'connect');
  let caught: unknown;
  try {
    await browser.run({ action: 'tabs' });
  } catch (error) {
    caught = error;
  }
  expect(connectSpy).not.toHaveBeenCalled();
  expect(caught).toMatchObject({
    name: 'ControlBrowserError',
    code: 'BROWSER_DISCONNECTED',
    actionDispatched: false,
    doNotReplay: false,
    retryAction: 'control_status',
  });
  expect(formatControlError(caught)).toEqual({
    ok: false,
    error: 'BROWSER_DISCONNECTED: 请用 open 重新连接。',
    code: 'BROWSER_DISCONNECTED',
    actionDispatched: false,
    doNotReplay: false,
    nextStep: 'control_status',
    retry: 'control_status',
  });
});

it('routes post-dispatch browser disconnect on click to control_status while keeping single-tab close on tabs', async () => {
  const browser = new ControlBrowser();
  const state = browser as unknown as BrowserState;
  let connected = true;
  let closed = false;
  let clickBehavior: () => Promise<void> = async () => undefined;
  let snapshotBehavior: () => Promise<string> = async () => '- text "ok"';
  let titleBehavior: () => Promise<string> = async () => 'Title';

  const page = {
    isClosed: () => closed,
    url: () => 'http://127.0.0.1/form',
    title: async () => titleBehavior(),
    ariaSnapshot: async () => snapshotBehavior(),
    getByRef: () => ({
      click: async () => clickBehavior(),
    }),
  };
  state.context = { browser: () => ({ isConnected: () => connected }) };
  state.tabs.set(1, page);

  // Case 1: click fails with post-dispatch signal as the browser disconnects.
  clickBehavior = async () => {
    connected = false;
    throw new Error('click action done\nTarget page, context or browser has been closed');
  };
  let clickSignalError: unknown;
  try {
    await browser.run({ action: 'click', tabId: 1, ref: 'e1' });
  } catch (error) {
    clickSignalError = error;
  }
  expect(clickSignalError).toMatchObject({
    name: 'ControlBrowserError',
    code: 'ACTION_RECEIPT_INDETERMINATE',
    actionDispatched: true,
    doNotReplay: true,
    retryAction: 'control_status',
  });
  expect(formatControlError(clickSignalError)).toEqual({
    ok: false,
    error: 'ACTION_RECEIPT_INDETERMINATE: click 已派发，但浏览器连接已断开，请先用 control_status 检查状态并用 open 重新连接，切勿重复提交。',
    code: 'ACTION_RECEIPT_INDETERMINATE',
    actionDispatched: true,
    doNotReplay: true,
    nextStep: 'control_status',
    retry: 'control_status',
  });

  // Case 2: click succeeds, then browser disconnects during post-action snapshot.
  connected = true;
  closed = false;
  clickBehavior = async () => undefined;
  snapshotBehavior = async () => {
    connected = false;
    throw new Error('Target page, context or browser has been closed');
  };
  let postSnapshotError: unknown;
  try {
    await browser.run({ action: 'click', tabId: 1, ref: 'e1' });
  } catch (error) {
    postSnapshotError = error;
  }
  expect(postSnapshotError).toMatchObject({
    name: 'ControlBrowserError',
    code: 'ACTION_RECEIPT_INDETERMINATE',
    actionDispatched: true,
    doNotReplay: true,
    retryAction: 'control_status',
  });
  expect(formatControlError(postSnapshotError)).toMatchObject({
    ok: false,
    code: 'ACTION_RECEIPT_INDETERMINATE',
    actionDispatched: true,
    doNotReplay: true,
    nextStep: 'control_status',
    retry: 'control_status',
  });

  // Case 3: single-tab closes while browser remains connected -> retryAction stays 'tabs'.
  connected = true;
  closed = false;
  snapshotBehavior = async () => '- text "ok"';
  titleBehavior = async () => {
    closed = true;
    throw new Error('Target page, context or browser has been closed');
  };
  let tabCloseError: unknown;
  try {
    await browser.run({ action: 'click', tabId: 1, ref: 'e1' });
  } catch (error) {
    tabCloseError = error;
  }
  expect(tabCloseError).toMatchObject({
    name: 'ControlBrowserError',
    code: 'ACTION_RECEIPT_INDETERMINATE',
    actionDispatched: true,
    doNotReplay: true,
    retryAction: 'tabs',
  });
  const formattedTabClose = formatControlError(tabCloseError);
  expect(formattedTabClose).toMatchObject({
    ok: false,
    code: 'ACTION_RECEIPT_INDETERMINATE',
    actionDispatched: true,
    doNotReplay: true,
    nextStep: 'tabs',
  });
  expect('retry' in formattedTabClose).toBe(false);
});

it('preserves ACTION_RECEIPT_INDETERMINATE on post-dispatch back/forward disconnect and keeps pre-dispatch BROWSER_DISCONNECTED', async () => {
  const browser = new ControlBrowser();
  const state = browser as unknown as BrowserState;
  let connected = true;
  let cdpHistoryBehavior: () => Promise<{ currentIndex: number; entries: unknown[] }> = async () => ({
    currentIndex: 1,
    entries: [{ id: 1 }, { id: 2 }, { id: 3 }],
  });
  let goBackBehavior: () => Promise<void> = async () => undefined;
  let goForwardBehavior: () => Promise<void> = async () => undefined;

  const page = {
    isClosed: () => false,
    url: () => 'http://127.0.0.1/page2',
    title: async () => 'Page 2',
    ariaSnapshot: async () => '- text "page2"',
    context: () => ({
      newCDPSession: async () => ({
        send: async () => cdpHistoryBehavior(),
        detach: async () => undefined,
      }),
    }),
    goBack: async () => goBackBehavior(),
    goForward: async () => goForwardBehavior(),
  };
  state.context = { browser: () => ({ isConnected: () => connected }) };
  state.tabs.set(1, page);

  // Post-dispatch disconnect on back.
  goBackBehavior = async () => {
    connected = false;
    throw new Error('Target page, context or browser has been closed');
  };
  let backError: unknown;
  try {
    await browser.run({ action: 'back', tabId: 1 });
  } catch (error) {
    backError = error;
  }
  expect(backError).toMatchObject({
    name: 'ControlBrowserError',
    code: 'ACTION_RECEIPT_INDETERMINATE',
    actionDispatched: true,
    doNotReplay: true,
    retryAction: 'control_status',
  });
  expect(formatControlError(backError)).toEqual({
    ok: false,
    error: 'ACTION_RECEIPT_INDETERMINATE: back 已派发，但浏览器连接已断开，请先用 control_status 检查状态并用 open 重新连接，切勿重复提交。',
    code: 'ACTION_RECEIPT_INDETERMINATE',
    actionDispatched: true,
    doNotReplay: true,
    nextStep: 'control_status',
    retry: 'control_status',
  });

  // Post-dispatch disconnect on forward.
  connected = true;
  goForwardBehavior = async () => {
    connected = false;
    throw new Error('Target page, context or browser has been closed');
  };
  let forwardError: unknown;
  try {
    await browser.run({ action: 'forward', tabId: 1 });
  } catch (error) {
    forwardError = error;
  }
  expect(forwardError).toMatchObject({
    name: 'ControlBrowserError',
    code: 'ACTION_RECEIPT_INDETERMINATE',
    actionDispatched: true,
    doNotReplay: true,
    retryAction: 'control_status',
  });
  expect(formatControlError(forwardError)).toEqual({
    ok: false,
    error: 'ACTION_RECEIPT_INDETERMINATE: forward 已派发，但浏览器连接已断开，请先用 control_status 检查状态并用 open 重新连接，切勿重复提交。',
    code: 'ACTION_RECEIPT_INDETERMINATE',
    actionDispatched: true,
    doNotReplay: true,
    nextStep: 'control_status',
    retry: 'control_status',
  });

  // Pre-dispatch disconnect during CDP history lookup -> BROWSER_DISCONNECTED with actionDispatched: false.
  connected = true;
  cdpHistoryBehavior = async () => {
    connected = false;
    throw new Error('Browser disconnected');
  };
  let preDispatchError: unknown;
  try {
    await browser.run({ action: 'back', tabId: 1 });
  } catch (error) {
    preDispatchError = error;
  }
  expect(preDispatchError).toMatchObject({
    name: 'ControlBrowserError',
    code: 'BROWSER_DISCONNECTED',
    actionDispatched: false,
    doNotReplay: false,
    retryAction: 'control_status',
  });
  expect(formatControlError(preDispatchError)).toEqual({
    ok: false,
    error: 'BROWSER_DISCONNECTED: 请用 open 重新连接。',
    code: 'BROWSER_DISCONNECTED',
    actionDispatched: false,
    doNotReplay: false,
    nextStep: 'control_status',
    retry: 'control_status',
  });
});
