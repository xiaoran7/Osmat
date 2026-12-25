/**
 * Unit tests for structured cloud error metadata parsing and feedback handling
 * (`401`, `403`, `429`, legacy `gateway_unavailable`, and recovery).
 * Author: Tanner
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { fetchRemoteSessionsSnapshot } from '../src/lib/agenthubRemoteClient';
import type { RemoteRunnerInfo, RemoteSessionInfo } from '../src/lib/agenthubRemoteFold';
import { formatAgentHubBannerError } from '../src/lib/agenthubWorkspaceFormat';
import {
  parseSnapshotGateway,
  resolveGatewaySnapshotFeedback,
  type GatewayCursorRegressionState,
} from '../src/state/agentHubGatewayFeedback';
import {
  interventionKey,
  reconcileSnapshotInterventions,
  type GlobalRemoteApproval,
} from '../src/state/agentHubInterventions';
import { readSessionSnapshots } from '../src/state/agentHubSnapshot';
import * as productApiClient from '../src/state/productApiClient';
import {
  formatAgentHubSignInMessage,
  signInAgentHubGateway,
} from '../src/state/productConfigActions';

const remoteRunner: RemoteRunnerInfo = {
  id: 'workstation-b',
  online: true,
  hostGeneration: 'gen-b',
  workspaces: [],
  workspaceLabels: {},
  remoteFsSupported: true,
  candidates: [],
};

const remoteSession: RemoteSessionInfo = {
  hubSessionId: 'remote-chat',
  runnerId: 'workstation-b',
  title: 'Remote Session',
  agent: 'codex',
  workspacePath: '/ws',
  executionState: 'idle',
  controlConnected: true,
  hostGeneration: 'gen-b',
  online: true,
};

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('AgentHub structured cloud error metadata & gateway feedback', () => {
  it('parses structured gateway metadata for 401, 403, 429 and preserves legacy gateway_unavailable compatibility', () => {
    expect(parseSnapshotGateway({
      gateway_unavailable: true,
      gateway_status: 401,
      gateway_error: 'unauthorized',
      gateway_message: 'Token expired',
      gateway_auth_error: true,
    })).toEqual({
      state: 'unavailable',
      status: 401,
      error: 'unauthorized',
      message: 'Token expired',
      authError: true,
    });

    expect(parseSnapshotGateway({
      gateway_unavailable: true,
      gateway_status: 429,
      gateway_error: 'rate_limited',
      gateway_auth_error: false,
    })).toEqual({
      state: 'unavailable',
      status: 429,
      error: 'rate_limited',
      authError: false,
    });

    // Backward compatibility with older servers sending only gateway_unavailable: true
    expect(parseSnapshotGateway({ gateway_unavailable: true })).toEqual({
      state: 'unavailable',
    });
  });

  it('preserves globalCursorRef/snapshotCursorRef and increments backoffAttemptRef on 401, 403, and 429', async () => {
    const localPayload = {
      ok: true,
      local_direct: true,
      runners: [{ runner_id: 'local-pc', local_direct: true, online: true }],
      sessions: [{ runner_id: 'local-pc', hub_session_id: 'local-chat', online: true }],
    };

    vi.stubGlobal('fetch', vi.fn()
      .mockResolvedValueOnce(Response.json({
        ...localPayload,
        gateway_unavailable: true,
        gateway_status: 401,
        gateway_error: 'unauthorized',
        gateway_message: 'Session expired',
        gateway_auth_error: true,
      }))
      .mockResolvedValueOnce(Response.json({
        ...localPayload,
        gateway_unavailable: true,
        gateway_status: 403,
        gateway_error: 'forbidden',
        gateway_auth_error: true,
      }))
      .mockResolvedValueOnce(Response.json({
        ...localPayload,
        gateway_unavailable: true,
        gateway_status: 429,
        gateway_error: 'rate_limited',
        gateway_auth_error: false,
      }))
      .mockResolvedValueOnce(Response.json({
        ...localPayload,
        cursor: 91,
      })));

    let globalCursor = 64;
    let snapshotCursor = 64;
    let backoffAttempt = 1;
    let errorText = '';
    let lastAuthError = false;
    let current = { cursor: globalCursor, runners: [remoteRunner], sessions: [remoteSession] };
    const signal = new AbortController().signal;

    const applySnapshot = (snap: Awaited<ReturnType<typeof fetchRemoteSessionsSnapshot>>) => {
      const feedback = resolveGatewaySnapshotFeedback({
        gateway: snap.gateway,
        error: snap.error,
        currentBackoffAttempt: backoffAttempt,
        currentGlobalCursor: globalCursor,
        currentSnapshotCursor: snapshotCursor,
        incomingCursor: snap.cursor,
      });
      lastAuthError = feedback.authError;
      if (feedback.nextError !== null) {
        backoffAttempt = feedback.nextBackoffAttempt;
        errorText = feedback.nextError;
      }
      globalCursor = feedback.nextGlobalCursor;
      snapshotCursor = feedback.nextSnapshotCursor;
      current = { cursor: feedback.cacheCursor, runners: snap.runners, sessions: snap.sessions };
    };

    // 401 auth error
    await readSessionSnapshots(signal, false, () => current, applySnapshot);
    expect(lastAuthError).toBe(true);
    expect(globalCursor).toBe(64);
    expect(snapshotCursor).toBe(64);
    expect(backoffAttempt).toBe(2);
    expect(errorText).toContain('401');
    expect(formatAgentHubBannerError(errorText, false).summary).toContain('登录已失效');
    expect(current.sessions).toMatchObject([
      { hubSessionId: 'local-chat', online: true },
      { hubSessionId: 'remote-chat', online: false, controlConnected: false },
    ]);

    // 403 auth error
    await readSessionSnapshots(signal, false, () => current, applySnapshot);
    expect(lastAuthError).toBe(true);
    expect(globalCursor).toBe(64);
    expect(snapshotCursor).toBe(64);
    expect(backoffAttempt).toBe(3);
    expect(errorText).toContain('403');
    expect(formatAgentHubBannerError(errorText, true).summary).toContain('sign-in expired');

    // 429 rate limit
    await readSessionSnapshots(signal, false, () => current, applySnapshot);
    expect(lastAuthError).toBe(false);
    expect(globalCursor).toBe(64);
    expect(snapshotCursor).toBe(64);
    expect(backoffAttempt).toBe(4);
    expect(errorText).toContain('429');
    expect(formatAgentHubBannerError(errorText, false).summary).toContain('退避重试');
    expect(formatAgentHubBannerError(errorText, true).summary).toContain('rate-limited');

    // Recovery advances cursor, resets backoff to 0, and clears error
    await readSessionSnapshots(signal, false, () => current, applySnapshot);
    expect(lastAuthError).toBe(false);
    expect(globalCursor).toBe(91);
    expect(snapshotCursor).toBe(91);
    expect(backoffAttempt).toBe(0);
    expect(errorText).toBe('');
  });

  it('handles legacy gateway_unavailable responses without extra metadata fields', () => {
    const feedback = resolveGatewaySnapshotFeedback({
      gateway: { state: 'unavailable' },
      currentBackoffAttempt: 2,
      currentGlobalCursor: 42,
      currentSnapshotCursor: 40,
      incomingCursor: 0,
    });
    expect(feedback).toEqual({
      pending: false,
      offline: true,
      authError: false,
      nextBackoffAttempt: 3,
      nextError: 'AgentHub 网关离线',
      nextGlobalCursor: 42,
      nextSnapshotCursor: 40,
      cacheCursor: 42,
    });
  });

  it('clamps nextGlobalCursor, nextSnapshotCursor, and cacheCursor monotonically when a healthy snapshot lags behind SSE cursor', () => {
    const laggingBehindSse = resolveGatewaySnapshotFeedback({
      currentBackoffAttempt: 2,
      currentGlobalCursor: 150,
      currentSnapshotCursor: 80,
      incomingCursor: 100,
    });
    expect(laggingBehindSse).toEqual({
      pending: false,
      offline: false,
      authError: false,
      nextBackoffAttempt: 0,
      nextError: '',
      nextGlobalCursor: 150,
      nextSnapshotCursor: 100,
      cacheCursor: 150,
    });

    const outOfOrderSnapshot = resolveGatewaySnapshotFeedback({
      currentBackoffAttempt: 0,
      currentGlobalCursor: 150,
      currentSnapshotCursor: 120,
      incomingCursor: 100,
    });
    expect(outOfOrderSnapshot).toEqual({
      pending: false,
      offline: false,
      authError: false,
      nextBackoffAttempt: 0,
      nextError: '',
      nextGlobalCursor: 150,
      nextSnapshotCursor: 120,
      cacheCursor: 150,
    });

    const afterReset = resolveGatewaySnapshotFeedback({
      currentBackoffAttempt: 0,
      currentGlobalCursor: 0,
      currentSnapshotCursor: 0,
      incomingCursor: 12,
    });
    expect(afterReset).toEqual({
      pending: false,
      offline: false,
      authError: false,
      nextBackoffAttempt: 0,
      nextError: '',
      nextGlobalCursor: 12,
      nextSnapshotCursor: 12,
      cacheCursor: 12,
    });
  });

  it('resets cursors immediately after SSE resync or gateway outage when a restarted gateway emits a lower cursor', () => {
    // Post-resync restart: cursor drops from 500 to 10
    const resyncRegression: GatewayCursorRegressionState = { armed: true, regressedWatermark: null };
    const postResync = resolveGatewaySnapshotFeedback({
      currentBackoffAttempt: 0,
      currentGlobalCursor: 500,
      currentSnapshotCursor: 500,
      incomingCursor: 10,
      regression: resyncRegression,
    });
    expect(postResync).toEqual({
      pending: false,
      offline: false,
      authError: false,
      nextBackoffAttempt: 0,
      nextError: '',
      nextGlobalCursor: 10,
      nextSnapshotCursor: 10,
      cacheCursor: 10,
      cursorReset: true,
    });
    expect(resyncRegression).toEqual({ armed: false, regressedWatermark: null });

    // Post-outage restart: unavailable arms detection, then healthy snapshot lowers cursor
    const outageRegression: GatewayCursorRegressionState = { armed: false, regressedWatermark: null };
    const offlineFeedback = resolveGatewaySnapshotFeedback({
      gateway: { state: 'unavailable', status: 503 },
      currentBackoffAttempt: 0,
      currentGlobalCursor: 500,
      currentSnapshotCursor: 500,
      incomingCursor: 0,
      regression: outageRegression,
    });
    expect(offlineFeedback.cursorReset).toBeUndefined();
    expect(offlineFeedback.nextGlobalCursor).toBe(500);
    expect(outageRegression.armed).toBe(true);

    // Pending and partial snapshots never trigger a reset or disarm pending recovery
    const pendingFeedback = resolveGatewaySnapshotFeedback({
      gateway: { state: 'pending' },
      currentBackoffAttempt: 1,
      currentGlobalCursor: 500,
      currentSnapshotCursor: 500,
      incomingCursor: 0,
      regression: outageRegression,
    });
    expect(pendingFeedback.cursorReset).toBeUndefined();
    expect(outageRegression.armed).toBe(true);

    const partialFeedback = resolveGatewaySnapshotFeedback({
      gateway: { state: 'partial' },
      currentBackoffAttempt: 1,
      currentGlobalCursor: 500,
      currentSnapshotCursor: 500,
      incomingCursor: 10,
      regression: outageRegression,
    });
    expect(partialFeedback.cursorReset).toBeUndefined();
    expect(outageRegression.armed).toBe(true);

    const recovered = resolveGatewaySnapshotFeedback({
      currentBackoffAttempt: 1,
      currentGlobalCursor: 500,
      currentSnapshotCursor: 500,
      incomingCursor: 10,
      regression: outageRegression,
    });
    expect(recovered.cursorReset).toBe(true);
    expect(recovered.nextGlobalCursor).toBe(10);
    expect(recovered.nextSnapshotCursor).toBe(10);
    expect(recovered.cacheCursor).toBe(10);

    // End-to-end store contract: lowering globalCursor before computing snapshotStale
    // clears stale approvals and allows subsequent live SSE frames (cursor 11 > floor 10).
    let globalCursor = 500;
    let snapshotCursor = 500;
    const staleKey = interventionKey(remoteRunner.id, remoteSession.hubSessionId, 'app-stale');
    const prevApprovals: Record<string, GlobalRemoteApproval> = {
      [staleKey]: {
        approvalId: 'app-stale',
        runnerId: remoteRunner.id,
        hubSessionId: remoteSession.hubSessionId,
        turnId: 'turn-old',
        hostGeneration: remoteRunner.hostGeneration,
        toolName: 'exec',
        summary: 'Old approval before restart',
      },
    };
    const e2eRegression: GatewayCursorRegressionState = { armed: true, regressedWatermark: null };
    const snapCursor = 10;
    const snapFeedback = resolveGatewaySnapshotFeedback({
      currentBackoffAttempt: 0,
      currentGlobalCursor: globalCursor,
      currentSnapshotCursor: snapshotCursor,
      incomingCursor: snapCursor,
      regression: e2eRegression,
    });
    if (snapFeedback.cursorReset) globalCursor = snapFeedback.nextGlobalCursor;
    const snapOpts = { snapshotStale: snapCursor < globalCursor, gatewayPartial: false };
    expect(snapOpts.snapshotStale).toBe(false);
    const authoritativeRunner = { ...remoteRunner, hasFullDiscovery: true, pendingApprovals: [] };
    const nextApprovals = reconcileSnapshotInterventions(
      prevApprovals,
      [authoritativeRunner],
      [authoritativeRunner],
      [authoritativeRunner],
      snapOpts,
      (r) => (r.pendingApprovals ?? []).map((app) => [interventionKey(r.id, app.hubSessionId, app.approvalId), { ...app, runnerId: r.id }]),
    );
    expect(nextApprovals).toEqual({});
    globalCursor = snapFeedback.nextGlobalCursor;
    snapshotCursor = snapFeedback.nextSnapshotCursor;
    const liveSseFrameCursor = 11;
    expect(liveSseFrameCursor > snapshotCursor).toBe(true);
  });

  it('resets cursors on the second consecutive regressive snapshot without resync, including cold reload (snapshotCursor=0) and zero-cursor restart', () => {
    // Silent restart without outage or resync
    const silentRegression: GatewayCursorRegressionState = { armed: false, regressedWatermark: null };
    const first = resolveGatewaySnapshotFeedback({
      currentBackoffAttempt: 0,
      currentGlobalCursor: 500,
      currentSnapshotCursor: 500,
      incomingCursor: 10,
      regression: silentRegression,
    });
    expect(first.cursorReset).toBeUndefined();
    expect(first.nextGlobalCursor).toBe(500);
    expect(first.nextSnapshotCursor).toBe(500);
    expect(silentRegression.regressedWatermark).toBe(500);

    const second = resolveGatewaySnapshotFeedback({
      currentBackoffAttempt: 0,
      currentGlobalCursor: first.nextGlobalCursor,
      currentSnapshotCursor: first.nextSnapshotCursor,
      incomingCursor: 12,
      regression: silentRegression,
    });
    expect(second.cursorReset).toBe(true);
    expect(second.nextGlobalCursor).toBe(12);
    expect(second.nextSnapshotCursor).toBe(12);
    expect(second.cacheCursor).toBe(12);
    expect(silentRegression).toEqual({ armed: false, regressedWatermark: null });

    // Cold reload within 30s cache TTL starts with snapshotCursor=0 and recovers on 2nd regressive snapshot
    const coldRegression: GatewayCursorRegressionState = { armed: true, regressedWatermark: null };
    const coldFirst = resolveGatewaySnapshotFeedback({
      currentBackoffAttempt: 0,
      currentGlobalCursor: 500,
      currentSnapshotCursor: 0,
      incomingCursor: 10,
      regression: coldRegression,
    });
    expect(coldFirst.cursorReset).toBeUndefined();
    expect(coldFirst.nextGlobalCursor).toBe(500);
    expect(coldFirst.nextSnapshotCursor).toBe(10);
    expect(coldRegression.regressedWatermark).toBe(500);

    const coldSecond = resolveGatewaySnapshotFeedback({
      currentBackoffAttempt: 0,
      currentGlobalCursor: coldFirst.nextGlobalCursor,
      currentSnapshotCursor: coldFirst.nextSnapshotCursor,
      incomingCursor: 10,
      regression: coldRegression,
    });
    expect(coldSecond.cursorReset).toBe(true);
    expect(coldSecond.nextGlobalCursor).toBe(10);
    expect(coldSecond.nextSnapshotCursor).toBe(10);
    expect(coldSecond.cacheCursor).toBe(10);

    // Zero-cursor restart (fresh gateway with no events yet)
    const zeroArmed: GatewayCursorRegressionState = { armed: true, regressedWatermark: null };
    const zeroReset = resolveGatewaySnapshotFeedback({
      currentBackoffAttempt: 0,
      currentGlobalCursor: 500,
      currentSnapshotCursor: 500,
      incomingCursor: 0,
      regression: zeroArmed,
    });
    expect(zeroReset.cursorReset).toBe(true);
    expect(zeroReset.nextGlobalCursor).toBe(0);
    expect(zeroReset.nextSnapshotCursor).toBe(0);
    expect(zeroReset.cacheCursor).toBe(0);
  });

  it('retains monotonic cursors for a single stale snapshot and during continuous SSE bursts', () => {
    // Single stale snapshot followed by normal healthy snapshot
    const staleRegression: GatewayCursorRegressionState = { armed: false, regressedWatermark: null };
    const staleSnap = resolveGatewaySnapshotFeedback({
      currentBackoffAttempt: 0,
      currentGlobalCursor: 500,
      currentSnapshotCursor: 500,
      incomingCursor: 480,
      regression: staleRegression,
    });
    expect(staleSnap.cursorReset).toBeUndefined();
    expect(staleSnap.nextGlobalCursor).toBe(500);
    expect(staleSnap.nextSnapshotCursor).toBe(500);

    const normalSnap = resolveGatewaySnapshotFeedback({
      currentBackoffAttempt: 0,
      currentGlobalCursor: 500,
      currentSnapshotCursor: 500,
      incomingCursor: 505,
      regression: staleRegression,
    });
    expect(normalSnap.cursorReset).toBeUndefined();
    expect(normalSnap.nextGlobalCursor).toBe(505);
    expect(normalSnap.nextSnapshotCursor).toBe(505);
    expect(staleRegression).toEqual({ armed: false, regressedWatermark: null });

    // Steady-state SSE burst: incomingCursor >= currentSnapshotCursor never resets even if armed
    const burstRegression: GatewayCursorRegressionState = { armed: true, regressedWatermark: null };
    const burstSnap = resolveGatewaySnapshotFeedback({
      currentBackoffAttempt: 0,
      currentGlobalCursor: 150,
      currentSnapshotCursor: 80,
      incomingCursor: 100,
      regression: burstRegression,
    });
    expect(burstSnap.cursorReset).toBeUndefined();
    expect(burstSnap.nextGlobalCursor).toBe(150);
    expect(burstSnap.nextSnapshotCursor).toBe(100);
    expect(burstRegression).toEqual({ armed: false, regressedWatermark: null });

    // SSE advances globalCursor above regressedWatermark between snapshots -> clears regression without reset
    const advancingRegression: GatewayCursorRegressionState = { armed: false, regressedWatermark: null };
    const firstLag = resolveGatewaySnapshotFeedback({
      currentBackoffAttempt: 0,
      currentGlobalCursor: 500,
      currentSnapshotCursor: 0,
      incomingCursor: 490,
      regression: advancingRegression,
    });
    expect(firstLag.cursorReset).toBeUndefined();
    expect(advancingRegression.regressedWatermark).toBe(500);

    // Live SSE frame advances globalCursor from 500 -> 505 before the next snapshot arrives
    const secondLag = resolveGatewaySnapshotFeedback({
      currentBackoffAttempt: 0,
      currentGlobalCursor: 505,
      currentSnapshotCursor: firstLag.nextSnapshotCursor,
      incomingCursor: 495,
      regression: advancingRegression,
    });
    expect(secondLag.cursorReset).toBeUndefined();
    expect(secondLag.nextGlobalCursor).toBe(505);
    expect(secondLag.nextSnapshotCursor).toBe(495);
    expect(advancingRegression).toEqual({ armed: false, regressedWatermark: null });

    // Out-of-order snapshot 350 followed by normally advancing snapshot 450 (still behind SSE global=500)
    // must cancel the regression candidate instead of misclassifying as a gateway restart.
    const advancingAfterStale: GatewayCursorRegressionState = { armed: false, regressedWatermark: null };
    const stale350 = resolveGatewaySnapshotFeedback({
      currentBackoffAttempt: 0,
      currentGlobalCursor: 500,
      currentSnapshotCursor: 400,
      incomingCursor: 350,
      regression: advancingAfterStale,
    });
    expect(stale350.cursorReset).toBeUndefined();
    expect(stale350.nextGlobalCursor).toBe(500);
    expect(stale350.nextSnapshotCursor).toBe(400);
    expect(advancingAfterStale.regressedWatermark).toBe(500);
    expect(advancingAfterStale.regressedSnapshotWatermark).toBe(400);

    const advancing450 = resolveGatewaySnapshotFeedback({
      currentBackoffAttempt: 0,
      currentGlobalCursor: 500,
      currentSnapshotCursor: stale350.nextSnapshotCursor,
      incomingCursor: 450,
      regression: advancingAfterStale,
    });
    expect(advancing450.cursorReset).toBeUndefined();
    expect(advancing450.nextGlobalCursor).toBe(500);
    expect(advancing450.nextSnapshotCursor).toBe(450);
    expect(advancing450.cacheCursor).toBe(500);
    expect(advancingAfterStale).toEqual({ armed: false, regressedWatermark: null });

    // Equal-to-watermark second snapshot (350 -> 400 with global=500, snapshot=400) also cancels candidate
    const equalAfterStale: GatewayCursorRegressionState = { armed: false, regressedWatermark: null };
    resolveGatewaySnapshotFeedback({
      currentBackoffAttempt: 0,
      currentGlobalCursor: 500,
      currentSnapshotCursor: 400,
      incomingCursor: 350,
      regression: equalAfterStale,
    });
    const recovered400 = resolveGatewaySnapshotFeedback({
      currentBackoffAttempt: 0,
      currentGlobalCursor: 500,
      currentSnapshotCursor: 400,
      incomingCursor: 400,
      regression: equalAfterStale,
    });
    expect(recovered400.cursorReset).toBeUndefined();
    expect(recovered400.nextGlobalCursor).toBe(500);
    expect(recovered400.nextSnapshotCursor).toBe(400);
    expect(equalAfterStale).toEqual({ armed: false, regressedWatermark: null });
  });

  it('wires resolveGatewaySnapshotFeedback into useAgentHubStore.ts', () => {
    const src = readFileSync(resolve(import.meta.dirname, '../src/state/useAgentHubStore.ts'), 'utf8');
    expect(src).toContain("import { resolveGatewaySnapshotFeedback } from './agentHubGatewayFeedback'");
    expect(src).toContain('globalCursorRef.current = feedback.nextGlobalCursor');
    expect(src).toContain('snapshotCursorRef.current = feedback.nextSnapshotCursor');
  });

  it('surfaces localized runnerBinding failure warnings in signInAgentHubGateway while preserving normal success messages', async () => {
    expect(formatAgentHubSignInMessage({ attempted: true, bound: false, reason: 'RUNNER_NOT_RUNNING' }, false)).toContain('RUNNER_NOT_RUNNING');
    expect(formatAgentHubSignInMessage({ attempted: true, bound: false, reason: 'RUNNER_NOT_RUNNING' }, false)).toContain('重新绑定');
    expect(formatAgentHubSignInMessage({ attempted: true, bound: false, reason: 'RUNNER_PORT_CONFLICT' }, true)).toContain('RUNNER_PORT_CONFLICT');
    expect(formatAgentHubSignInMessage({ attempted: true, bound: false }, true)).toContain('local runner binding failed');
    expect(formatAgentHubSignInMessage({ attempted: true, bound: true }, false)).toBe('已登录 AgentHub 网关');
    expect(formatAgentHubSignInMessage(undefined, true)).toBe('Signed in to AgentHub Gateway');

    vi.spyOn(productApiClient, 'getActiveConnectionInfo').mockReturnValue({
      mode: 'server-hub',
      hubOrigin: 'http://127.0.0.1:4390',
      androidOrigin: null,
    });
    vi.stubGlobal(
      'fetch',
      vi.fn()
        .mockResolvedValueOnce(
          Response.json({
            ok: true,
            runnerBinding: { attempted: true, bound: false, reason: 'RUNNER_BIND_UNREACHABLE' },
          }),
        )
        .mockResolvedValueOnce(
          Response.json({
            ok: true,
            runnerBinding: { attempted: true, bound: true, alreadyBound: false, deviceId: 'dev-1' },
          }),
        ),
    );

    const warnRes = await signInAgentHubGateway({
      baseUrl: 'https://hub.example.test',
      email: 'alice@example.test',
      password: 'secret',
      isEn: false,
    });
    expect(warnRes.ok).toBe(true);
    expect(warnRes.message).toContain('RUNNER_BIND_UNREACHABLE');
    expect(warnRes.message).toContain('重新绑定');

    const okRes = await signInAgentHubGateway({
      baseUrl: 'https://hub.example.test',
      email: 'alice@example.test',
      password: 'secret',
      isEn: true,
    });
    expect(okRes).toEqual({ ok: true, message: 'Signed in to AgentHub Gateway' });
  });
});
