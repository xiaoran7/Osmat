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
} from '../src/state/agentHubGatewayFeedback';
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
