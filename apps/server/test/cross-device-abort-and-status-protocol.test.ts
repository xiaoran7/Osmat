/**
 * Unit tests for cross-device abort propagation, strict HTTP 404 vs 501 splitting
 * (remote_phone_control & pc_control system_status), and HTTP 499 CLIENT_ABORTED
 * translation in local-runner-protocol.
 * Author: Tanner
 */
import { describe, expect, it } from 'vitest';
import { CrossDeviceBridge } from '../src/cross-device-bridge.js';
import { translateLocalExecuteResponse } from '../src/local-runner-protocol.js';

describe('cross-device abort propagation, 404/501 split, and HTTP 499 translation', () => {
  it('translates HTTP 499 in translateLocalExecuteResponse to CLIENT_ABORTED instead of local_runner_rejected', () => {
    const plain499 = translateLocalExecuteResponse(
      { ok: false, status: 499, json: null },
      'runner_1',
      'hub_1',
    );
    expect(plain499.result.handled).toBe(true);
    expect(plain499.result.status).toBe(499);
    expect(plain499.result.body).toMatchObject({
      ok: false,
      local_direct: true,
      code: 'CLIENT_ABORTED',
      error: 'CLIENT_ABORTED',
      message: 'Client disconnected.',
    });
    expect(plain499.result.body.pre_send_abort).toBeUndefined();
    expect(plain499.invalidateRunnerStatus).toBe(false);
    expect(plain499.invalidateSnapshots).toBe(false);

    const preSend499 = translateLocalExecuteResponse(
      { ok: false, status: 499, json: { pre_send_abort: true, message: 'Aborted before send.' } },
      'runner_1',
      'hub_1',
    );
    expect(preSend499.result.status).toBe(499);
    expect(preSend499.result.body).toMatchObject({
      ok: false,
      local_direct: true,
      code: 'CLIENT_ABORTED',
      error: 'CLIENT_ABORTED',
      pre_send_abort: true,
      message: 'Aborted before send.',
    });
  });

  it('prevents dispatch after pre-abort or abort during peer discovery and propagates mid-flight abort to LocalPhoneExecutorAdapter', async () => {
    let localInvokeCalls = 0;
    let proxyCalls = 0;
    let observedSignal: AbortSignal | undefined;

    const mockAgentHub = {
      getStatusSummary: () => ({ configured: false, hasAuth: false }),
      proxyJson: async () => {
        proxyCalls += 1;
        return { ok: true, status: 200, body: {} };
      },
    } as unknown as ConstructorParameters<typeof CrossDeviceBridge>[0];

    const preAborted = new AbortController();
    preAborted.abort();

    const bridge = new CrossDeviceBridge(
      mockAgentHub,
      undefined,
      {
        isAvailable: async () => true,
        invoke: async (_action, _params, opts) => {
          localInvokeCalls += 1;
          observedSignal = opts?.signal;
          return { ok: true, data: { screen: 'ok' } };
        },
      },
      null,
    );

    const preRes = await bridge.executeTool('remote_phone_control', { action: 'observe' }, { signal: preAborted.signal });
    expect(preRes).toMatchObject({ ok: false, code: 'CLIENT_ABORTED', status: 499 });
    expect(localInvokeCalls).toBe(0);
    expect(proxyCalls).toBe(0);

    // Abort triggered during listPeers must NOT proceed to invoke()
    const midListController = new AbortController();
    let midListInvokeCalls = 0;
    const midListBridge = new CrossDeviceBridge(
      {
        getStatusSummary: () => ({ configured: true, hasAuth: true }),
        proxyJson: async (_method: string, path: string) => {
          if (path === '/v3/remote/mobile-nodes') {
            midListController.abort();
            return { ok: true, status: 200, body: { nodes: [{ node_id: 'phone-1', online: true }] } };
          }
          if (path.includes('/invoke')) {
            midListInvokeCalls += 1;
          }
          return { ok: true, status: 200, body: { runners: [], sessions: [] } };
        },
      } as unknown as ConstructorParameters<typeof CrossDeviceBridge>[0],
      undefined,
      {
        isAvailable: async () => true,
        invoke: async () => {
          midListInvokeCalls += 1;
          return { ok: true };
        },
      },
      null,
    );
    const midListRes = await midListBridge.executeTool(
      'remote_phone_control',
      { action: 'observe' },
      { signal: midListController.signal },
    );
    expect(midListRes).toMatchObject({ ok: false, code: 'CLIENT_ABORTED', status: 499 });
    expect(midListInvokeCalls).toBe(0);

    // Mid-flight abort inside LocalPhoneExecutorAdapter.invoke passes signal and resolves promptly
    const midInvokeController = new AbortController();
    let releaseHungInvoke!: () => void;
    const midInvokeBridge = new CrossDeviceBridge(
      mockAgentHub,
      undefined,
      {
        isAvailable: async () => true,
        invoke: async (_action, _params, opts) => {
          observedSignal = opts?.signal;
          await new Promise<void>((resolve) => {
            releaseHungInvoke = resolve;
          });
          return { ok: true };
        },
      },
      null,
    );

    const startMs = Date.now();
    const pending = midInvokeBridge.executeTool(
      'remote_phone_control',
      { action: 'observe' },
      { signal: midInvokeController.signal },
    );
    await new Promise((r) => setTimeout(r, 15));
    expect(observedSignal).toBe(midInvokeController.signal);
    midInvokeController.abort();
    const midInvokeRes = await pending;
    releaseHungInvoke();

    expect(midInvokeRes).toMatchObject({ ok: false, code: 'CLIENT_ABORTED', status: 499 });
    expect(Date.now() - startMs).toBeLessThan(1_000);
  });

  it('forwards signal to /v3/remote/mobile-nodes/:id/invoke and strictly splits HTTP 404 vs 501 for remote_phone_control and system_status', async () => {
    let forwardedInvokeSignal: AbortSignal | undefined;
    let mobileInvokeResponse: { ok: boolean; status: number; code?: string; body: Record<string, unknown> } = {
      ok: false,
      status: 404,
      code: 'PHONE_NODE_OFFLINE',
      body: { message: 'Phone node offline.' },
    };
    let systemStatusResponse: { ok: boolean; status: number; code?: string; body: Record<string, unknown> } = {
      ok: false,
      status: 404,
      code: 'RUNNER_OFFLINE_404',
      body: { message: 'Runner missing.' },
    };

    const bridge = new CrossDeviceBridge(
      {
        getStatusSummary: () => ({ configured: true, hasAuth: true }),
        proxyJson: async (
          _method: string,
          path: string,
          _body?: unknown,
          opts?: { signal?: AbortSignal },
        ) => {
          if (path === '/v3/remote/sessions') return { ok: true, status: 200, body: { runners: [], sessions: [] } };
          if (path === '/v3/remote/mobile-nodes') {
            return { ok: true, status: 200, body: { nodes: [{ node_id: 'phone-1', device_name: 'Pixel', online: true }] } };
          }
          if (path === '/v3/remote/mobile-nodes/phone-1/invoke') {
            forwardedInvokeSignal = opts?.signal;
            return mobileInvokeResponse;
          }
          if (path === '/v3/remote/runners/pc-1/system') {
            return systemStatusResponse;
          }
          return { ok: false, status: 404, body: {} };
        },
      } as unknown as ConstructorParameters<typeof CrossDeviceBridge>[0],
      undefined,
      undefined,
      null,
    );

    const reqController = new AbortController();
    const phone404Custom = await bridge.executeTool(
      'remote_phone_control',
      { nodeId: 'phone-1', action: 'observe' },
      { signal: reqController.signal },
    );
    expect(forwardedInvokeSignal).toBe(reqController.signal);
    expect(phone404Custom).toMatchObject({ ok: false, code: 'PHONE_NODE_OFFLINE', status: 404 });

    mobileInvokeResponse = { ok: false, status: 404, body: {} };
    const phone404Default = await bridge.executeTool('remote_phone_control', { nodeId: 'phone-1', action: 'observe' });
    expect(phone404Default).toMatchObject({ ok: false, code: 'MOBILE_NODE_NOT_FOUND', status: 404 });

    mobileInvokeResponse = { ok: false, status: 501, body: {} };
    const phone501 = await bridge.executeTool('remote_phone_control', { nodeId: 'phone-1', action: 'observe' });
    expect(phone501).toMatchObject({ ok: false, code: 'UNSUPPORTED_GATEWAY_FEATURE', status: 501 });

    const sys404Custom = await bridge.executeTool('pc_control', { runnerId: 'pc-1', action: 'system_status' });
    expect(sys404Custom).toMatchObject({ ok: false, code: 'RUNNER_OFFLINE_404', status: 404 });

    systemStatusResponse = { ok: false, status: 404, body: {} };
    const sys404Default = await bridge.executeTool('pc_control', { runnerId: 'pc-1', action: 'system_status' });
    expect(sys404Default).toMatchObject({ ok: false, code: 'RUNNER_NOT_FOUND', status: 404 });

    systemStatusResponse = { ok: false, status: 501, body: {} };
    const sys501 = await bridge.executeTool('pc_control', { runnerId: 'pc-1', action: 'system_status' });
    expect(sys501).toMatchObject({ ok: false, code: 'UNSUPPORTED_GATEWAY_FEATURE', status: 501 });
  });
});
