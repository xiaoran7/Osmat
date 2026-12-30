import { afterEach, describe, expect, it, vi } from 'vitest';
import { releaseSessionControl, takeOverIdleCodex } from '../src/lib/codexTakeover';
import type { RemoteSessionInfo } from '../src/lib/agenthubRemoteClient';

const providerSessionId = '01234567-1234-4321-9123-123456789abc';
const baseSession: RemoteSessionInfo = {
  runnerId: 'pc',
  hubSessionId: 'hub',
  hostGeneration: 'g1',
  title: 'Review',
  agent: 'codex',
  workspacePath: 'ws-test-0123456789abcdef',
  providerSessionId,
  online: true,
  executionState: 'idle',
  controlConnected: false,
  currentTurnId: null,
};

const baseBinding = {
  hub_session_id: 'hub',
  provider_session_id: providerSessionId,
  workspace_path: baseSession.workspacePath,
  host_generation: 'g1',
  execution_state: 'idle',
  control_connected: true,
  current_turn_id: null,
};

function makeSnapshotResponse() {
  return Response.json({
    runners: [{
      runner_id: 'pc',
      online: true,
      hello: {
        host_generation: 'g1',
        discovery: {
          candidates: [{
            provider_session_id: providerSessionId,
            provider: 'codex',
            desktop_active: false,
            execution_state: 'idle',
          }],
        },
      },
    }],
    sessions: [{
      runner_id: 'pc',
      provider: 'codex',
      online: true,
      binding: { ...baseBinding, control_connected: false },
    }],
  });
}

type OperationKind = 'takeover' | 'release';

function startOperation(kind: OperationKind, signal: AbortSignal) {
  if (kind === 'takeover') {
    return takeOverIdleCodex(baseSession, signal, vi.fn());
  }
  return releaseSessionControl({ ...baseSession, controlConnected: true }, signal, vi.fn());
}

function unknownOutcomePattern(kind: OperationKind) {
  return kind === 'takeover' ? /接管结果尚未确认/ : /尚未确认释放结果/;
}

function acceptedBinding(kind: OperationKind) {
  return kind === 'takeover'
    ? { ...baseBinding, control_connected: true, execution_state: 'idle' }
    : { ...baseBinding, control_connected: false, execution_state: 'idle' };
}

describe('Codex queued control poll binding drift and eviction guards', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it.each<OperationKind>(['takeover', 'release'])(
    '%s fails fast on first poll when detail.data.binding host_generation drifts without duplicate writes',
    async (kind) => {
      vi.useFakeTimers();
      const writes: Array<Record<string, unknown>> = [];
      let detailPolls = 0;
      vi.stubGlobal('fetch', async (url: string, options?: RequestInit) => {
        if (url.endsWith('/sessions')) return makeSnapshotResponse();
        if (options?.method === 'POST') {
          const command = JSON.parse(String(options.body));
          writes.push(command);
          return Response.json({ status: 'queued', client_cmd_id: command.client_cmd_id }, { status: 202 });
        }
        detailPolls += 1;
        return Response.json({
          binding: { ...baseBinding, host_generation: 'g2' },
          commands: [{ command: writes[0], receipt: null }],
        });
      });

      const pending = startOperation(kind, new AbortController().signal);
      const assertion = expect(pending).rejects.toThrow(unknownOutcomePattern(kind));
      await vi.advanceTimersByTimeAsync(800);
      await assertion;
      expect(detailPolls).toBe(1);
      expect(writes).toHaveLength(1);
    },
  );

  it.each<OperationKind>(['takeover', 'release'])(
    '%s fails fast on first poll when detail.data.binding hub_session_id drifts without duplicate writes',
    async (kind) => {
      vi.useFakeTimers();
      const writes: Array<Record<string, unknown>> = [];
      let detailPolls = 0;
      vi.stubGlobal('fetch', async (url: string, options?: RequestInit) => {
        if (url.endsWith('/sessions')) return makeSnapshotResponse();
        if (options?.method === 'POST') {
          const command = JSON.parse(String(options.body));
          writes.push(command);
          return Response.json({ status: 'queued', client_cmd_id: command.client_cmd_id }, { status: 202 });
        }
        detailPolls += 1;
        return Response.json({
          binding: { ...baseBinding, hub_session_id: 'hub-other' },
          commands: [{ command: writes[0], receipt: null }],
        });
      });

      const pending = startOperation(kind, new AbortController().signal);
      const assertion = expect(pending).rejects.toThrow(unknownOutcomePattern(kind));
      await vi.advanceTimersByTimeAsync(800);
      await assertion;
      expect(detailPolls).toBe(1);
      expect(writes).toHaveLength(1);
    },
  );

  it.each<OperationKind>(['takeover', 'release'])(
    '%s fails fast on first poll when detail.data.binding is null without duplicate writes',
    async (kind) => {
      vi.useFakeTimers();
      const writes: Array<Record<string, unknown>> = [];
      let detailPolls = 0;
      vi.stubGlobal('fetch', async (url: string, options?: RequestInit) => {
        if (url.endsWith('/sessions')) return makeSnapshotResponse();
        if (options?.method === 'POST') {
          const command = JSON.parse(String(options.body));
          writes.push(command);
          return Response.json({ status: 'queued', client_cmd_id: command.client_cmd_id }, { status: 202 });
        }
        detailPolls += 1;
        return Response.json({
          binding: null,
          commands: [{ command: writes[0], receipt: null }],
        });
      });

      const pending = startOperation(kind, new AbortController().signal);
      const assertion = expect(pending).rejects.toThrow(unknownOutcomePattern(kind));
      await vi.advanceTimersByTimeAsync(800);
      await assertion;
      expect(detailPolls).toBe(1);
      expect(writes).toHaveLength(1);
    },
  );

  it.each<OperationKind>(['takeover', 'release'])(
    '%s fails fast on first poll when binding is omitted and cmdId is absent',
    async (kind) => {
      vi.useFakeTimers();
      const writes: Array<Record<string, unknown>> = [];
      let detailPolls = 0;
      vi.stubGlobal('fetch', async (url: string, options?: RequestInit) => {
        if (url.endsWith('/sessions')) return makeSnapshotResponse();
        if (options?.method === 'POST') {
          const command = JSON.parse(String(options.body));
          writes.push(command);
          return Response.json({ status: 'queued', client_cmd_id: command.client_cmd_id }, { status: 202 });
        }
        detailPolls += 1;
        return Response.json({ commands: [] });
      });

      const pending = startOperation(kind, new AbortController().signal);
      const assertion = expect(pending).rejects.toThrow(unknownOutcomePattern(kind));
      await vi.advanceTimersByTimeAsync(800);
      await assertion;
      expect(detailPolls).toBe(1);
      expect(writes).toHaveLength(1);
    },
  );

  it.each<OperationKind>(['takeover', 'release'])(
    '%s exits after 3 consecutive missing-command polls when binding stays valid without duplicate writes',
    async (kind) => {
      vi.useFakeTimers();
      const writes: Array<Record<string, unknown>> = [];
      let detailPolls = 0;
      vi.stubGlobal('fetch', async (url: string, options?: RequestInit) => {
        if (url.endsWith('/sessions')) return makeSnapshotResponse();
        if (options?.method === 'POST') {
          const command = JSON.parse(String(options.body));
          writes.push(command);
          return Response.json({ status: 'queued', client_cmd_id: command.client_cmd_id }, { status: 202 });
        }
        detailPolls += 1;
        return Response.json({
          binding: baseBinding,
          commands: [],
        });
      });

      const pending = startOperation(kind, new AbortController().signal);
      const assertion = expect(pending).rejects.toThrow(unknownOutcomePattern(kind));
      await vi.advanceTimersByTimeAsync(1_600);
      expect(detailPolls).toBe(2);
      await vi.advanceTimersByTimeAsync(800);
      await assertion;
      expect(detailPolls).toBe(3);
      expect(writes).toHaveLength(1);
    },
  );

  it.each<OperationKind>(['takeover', 'release'])(
    '%s tolerates 2 transient missing-command polls, resets counter on match, and succeeds without duplicate writes',
    async (kind) => {
      vi.useFakeTimers();
      const writes: Array<Record<string, unknown>> = [];
      let detailPolls = 0;
      vi.stubGlobal('fetch', async (url: string, options?: RequestInit) => {
        if (url.endsWith('/sessions')) return makeSnapshotResponse();
        if (options?.method === 'POST') {
          const command = JSON.parse(String(options.body));
          writes.push(command);
          return Response.json({ status: 'queued', client_cmd_id: command.client_cmd_id }, { status: 202 });
        }
        detailPolls += 1;
        // Polls 1-2: transient absence; Poll 3: match without receipt (resets counter to 0);
        // Polls 4-5: transient absence again; Poll 6: match with accepted receipt.
        if (detailPolls === 3) {
          return Response.json({
            binding: baseBinding,
            commands: [{ command: writes[0], receipt: null }],
          });
        }
        if (detailPolls === 6) {
          return Response.json({
            binding: acceptedBinding(kind),
            commands: [{
              command: writes[0],
              receipt: { status: 'accepted', result: { binding: acceptedBinding(kind) } },
            }],
          });
        }
        return Response.json({
          binding: baseBinding,
          commands: [],
        });
      });

      const pending = startOperation(kind, new AbortController().signal);
      await vi.advanceTimersByTimeAsync(4_800);
      await expect(pending).resolves.toMatchObject({
        hubSessionId: 'hub',
        controlConnected: kind === 'takeover',
      });
      expect(detailPolls).toBe(6);
      expect(writes).toHaveLength(1);
    },
  );
});
