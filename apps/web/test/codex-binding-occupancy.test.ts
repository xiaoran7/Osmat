/**
 * Behavioral regression tests for Codex desktop occupancy preservation across
 * `applyBindingUpdatesToSessions` -> `enrichSessionsWithRunners` -> `resolveCodexControlView`.
 * Author: Tanner
 */
import { describe, expect, it } from 'vitest';
import { applyBindingUpdatesToSessions } from '../src/state/agentHubFsm';
import { enrichSessionsWithRunners } from '../src/lib/agenthubSessionTree';
import { resolveCodexControlView } from '../src/lib/codexControlView';
import type {
  RemoteRunnerInfo,
  RemoteSessionInfo,
  SnapshotBindingUpdate,
} from '../src/lib/agenthubRemoteClient';

const PROVIDER_SID = '01234567-1234-4321-9123-123456789abc';
const WORKSPACE_PATH = '/workspace/osmat';

function makeSession(overrides: Partial<RemoteSessionInfo> = {}): RemoteSessionInfo {
  return {
    runnerId: 'pc-1',
    hubSessionId: 'hub-codex-1',
    hostGeneration: 'gen-1',
    title: 'Desktop Codex Thread',
    agent: 'codex',
    workspacePath: WORKSPACE_PATH,
    providerSessionId: PROVIDER_SID,
    online: true,
    executionState: 'unknown',
    controlConnected: false,
    currentTurnId: null,
    desktopActive: true,
    ...overrides,
  };
}

function makeRunner(overrides: Partial<RemoteRunnerInfo> = {}): RemoteRunnerInfo {
  return {
    id: 'pc-1',
    online: true,
    hostGeneration: 'gen-1',
    candidates: [],
    workspaces: [WORKSPACE_PATH],
    workspaceLabels: {},
    remoteFsSupported: true,
    ...overrides,
  };
}

function makeUpdate(
  bindingOverrides: Partial<SnapshotBindingUpdate['binding']> & {
    host_generation?: string;
    title?: string;
  } = {},
  updateOverrides: Partial<Omit<SnapshotBindingUpdate, 'binding'>> = {},
): SnapshotBindingUpdate {
  return {
    runnerId: 'pc-1',
    provider: 'codex',
    ...updateOverrides,
    binding: {
      hub_session_id: 'hub-codex-1',
      provider_session_id: PROVIDER_SID,
      workspace_path: WORKSPACE_PATH,
      host_generation: 'gen-1',
      execution_state: 'unknown',
      control_connected: false,
      current_turn_id: null,
      ...bindingOverrides,
    } as SnapshotBindingUpdate['binding'],
  };
}

function evaluatePipeline(
  sessions: RemoteSessionInfo[],
  updates: SnapshotBindingUpdate[],
  runners: RemoteRunnerInfo[],
  observedAtMs?: number,
) {
  const afterBinding = applyBindingUpdatesToSessions(sessions, updates, runners, observedAtMs);
  const enriched = enrichSessionsWithRunners(afterBinding, runners);
  const target = enriched[0]!;
  const view = resolveCodexControlView({
    session: target,
    runner: runners[0] ?? null,
    sessions: enriched,
    controlPhase: target.controlConnected ? 'controlled' : 'readonly',
    browserOnline: true,
    fromCache: false,
    stageVisible: true,
    isEn: true,
    waiting: false,
    isRemoteRunning: false,
    releasing: false,
    hasQueued: false,
    hasPendingOptimisticPrompt: false,
    cmdBusy: false,
    launchingKey: null,
    pendingCountForSession: () => 0,
    controlPending: false,
    controlNotice: '',
    controlReleased: false,
  });
  return { afterBinding, enriched, target, view };
}

describe('Codex desktop occupancy lock across binding updates', () => {
  const preserveMatrix: Array<{
    name: string;
    session?: Partial<RemoteSessionInfo>;
    runner?: Partial<RemoteRunnerInfo>;
    updates: SnapshotBindingUpdate[];
    observedAtMs?: number;
  }> = [
    { name: '01: history poll indeterminate unknown', updates: [makeUpdate()] },
    { name: '02: history poll with omitted execution_state', updates: [makeUpdate({ execution_state: '' })] },
    { name: '03: preload adoption without provider_session_id', updates: [makeUpdate({ provider_session_id: '' })] },
    { name: '04: preload adoption without host_generation', updates: [makeUpdate({ host_generation: undefined })] },
    { name: '05: SSE binding frame with positive cursor', updates: [makeUpdate({}, { cursor: 12 })], observedAtMs: 5000 },
    { name: '06: SSE binding frame with uppercase provider_session_id', updates: [makeUpdate({ provider_session_id: PROVIDER_SID.toUpperCase() })] },
    { name: '07: SSE binding frame with updated title', updates: [makeUpdate({ title: 'Renamed Desktop Thread' })] },
    { name: '08: SSE binding frame with empty workspace_path', updates: [makeUpdate({ workspace_path: '' })] },
    { name: '09: SSE binding frame with omitted provider field', updates: [makeUpdate({}, { provider: undefined })] },
    { name: '10: whitespace-only current_turn_id treated as empty', updates: [makeUpdate({ current_turn_id: '   ' })] },
    {
      name: '11: runner has unrelated candidate only',
      runner: {
        candidates: [{
          provider: 'codex',
          providerSessionId: '99999999-1234-4321-9123-123456789abc',
          executionState: 'idle',
          desktopActive: false,
          workspacePath: WORKSPACE_PATH,
          title: 'Other Thread',
        }],
      },
      updates: [makeUpdate()],
    },
    {
      name: '12: runner candidate omits desktopActive boolean',
      runner: {
        candidates: [{
          provider: 'codex',
          providerSessionId: PROVIDER_SID,
          executionState: 'unknown',
          workspacePath: WORKSPACE_PATH,
          title: 'Desktop Codex Thread',
        }],
      },
      updates: [makeUpdate()],
    },
    {
      name: '13: runner candidate also reports desktopActive true',
      runner: {
        candidates: [{
          provider: 'codex',
          providerSessionId: PROVIDER_SID,
          executionState: 'unknown',
          desktopActive: true,
          workspacePath: WORKSPACE_PATH,
          title: 'Desktop Codex Thread',
        }],
      },
      updates: [makeUpdate()],
    },
    { name: '14: repeated history poll followed by SSE frame', updates: [makeUpdate(), makeUpdate({}, { cursor: 20 })], observedAtMs: 8000 },
    { name: '15: three consecutive indeterminate updates with title change', updates: [makeUpdate(), makeUpdate({ title: 'Step 2' }), makeUpdate()] },
    { name: '16: session has existing lastActivityAtMs from snapshot', session: { lastActivityAtMs: 1_700_000_000_000 }, updates: [makeUpdate()], observedAtMs: 1_700_000_005_000 },
    { name: '17: session has existing bindingCursor from earlier frame', session: { bindingCursor: 5 }, updates: [makeUpdate({}, { cursor: 9 })], observedAtMs: 9000 },
    { name: '18: attachment-prefixed title ignored while preserving occupancy', updates: [makeUpdate({ title: '[附件] screenshot.png' })] },
    { name: '19: empty string current_turn_id treated as no turn', updates: [makeUpdate({ current_turn_id: '' })] },
    { name: '20: observedAtMs provided without cursor on unowned preview', updates: [makeUpdate()], observedAtMs: 12_345 },
  ];

  it.each(preserveMatrix)(
    'preserves desktopActive and writer lock on $name',
    ({ session, runner, updates, observedAtMs }) => {
      const initial = [makeSession(session)];
      const runners = [makeRunner(runner)];
      const { afterBinding, target, view } = evaluatePipeline(initial, updates, runners, observedAtMs);

      expect(afterBinding[0]?.desktopActive).toBe(true);
      expect(afterBinding[0]?.bindingStateAtMs).toBeUndefined();
      expect(target.desktopActive).toBe(true);
      expect(view.desktopOccupied).toBe(true);
      expect(view.canDeliverNow).toBe(false);
      expect(view.canEnqueuePrompt).toBe(false);
      expect(view.interventionsBlocked).toBe(true);
      expect(view.writeBlockedReason).not.toBe('');
    },
  );

  it('clears desktopActive when Web acquires control', () => {
    const initial = [makeSession()];
    const runners = [makeRunner()];

    for (const execState of ['idle', 'unknown']) {
      const { afterBinding, target, view } = evaluatePipeline(
        initial,
        [makeUpdate({ control_connected: true, execution_state: execState })],
        runners,
        2000,
      );
      expect(afterBinding[0]?.desktopActive).toBe(false);
      expect(afterBinding[0]?.controlConnected).toBe(true);
      expect(target.desktopActive).toBe(false);
      expect(view.desktopOccupied).toBe(false);
      expect(view.canDeliverNow).toBe(true);
      expect(view.canEnqueuePrompt).toBe(true);
    }
  });

  it('clears desktopActive when an active owned turn id arrives', () => {
    const initial = [makeSession()];
    const runners = [makeRunner()];
    const { afterBinding, target, view } = evaluatePipeline(
      initial,
      [makeUpdate({ current_turn_id: 'turn-42', execution_state: 'unknown' })],
      runners,
      3000,
    );

    expect(afterBinding[0]?.desktopActive).toBe(false);
    expect(afterBinding[0]?.currentTurnId).toBe('turn-42');
    expect(target.desktopActive).toBe(false);
    expect(view.desktopOccupied).toBe(false);
  });

  it('clears desktopActive on releasing_control settlement', () => {
    const initial = [makeSession({
      executionState: 'releasing_control',
      desktopActive: true,
      bindingStateAtMs: 3000,
    })];
    const runners = [makeRunner()];
    const { afterBinding, target, view } = evaluatePipeline(
      initial,
      [makeUpdate({ execution_state: 'unknown', control_connected: false })],
      runners,
      4000,
    );

    expect(afterBinding[0]?.desktopActive).toBe(false);
    expect(afterBinding[0]?.bindingStateAtMs).toBe(4000);
    expect(target.desktopActive).toBe(false);
    expect(view.desktopOccupied).toBe(false);
    expect(view.canDeliverNow).toBe(true);
  });

  it.each(['idle', 'completed', 'done', 'error', 'failed', 'stopped', 'aborted', 'cancelled'])(
    'clears desktopActive on explicit settled execution_state "%s"',
    (settledState) => {
      const initial = [makeSession()];
      const runners = [makeRunner()];
      const { afterBinding, target, view } = evaluatePipeline(
        initial,
        [makeUpdate({ execution_state: settledState })],
        runners,
        5000,
      );

      expect(afterBinding[0]?.desktopActive).toBe(false);
      expect(target.desktopActive).toBe(false);
      expect(view.desktopOccupied).toBe(false);
      expect(view.canDeliverNow).toBe(true);
      expect(view.canEnqueuePrompt).toBe(true);
    },
  );

  it('clears desktopActive when host_generation changes', () => {
    const initial = [makeSession({ hostGeneration: 'gen-1' })];
    const runners = [makeRunner({ hostGeneration: 'gen-2' })];
    const { afterBinding, target, view } = evaluatePipeline(
      initial,
      [makeUpdate({ host_generation: 'gen-2', execution_state: 'unknown' })],
      runners,
      6000,
    );

    expect(afterBinding[0]?.hostGeneration).toBe('gen-2');
    expect(afterBinding[0]?.desktopActive).toBe(false);
    expect(target.desktopActive).toBe(false);
    expect(view.desktopOccupied).toBe(false);
    expect(view.canDeliverNow).toBe(true);
  });

  it('clears desktopActive when provider_session_id changes', () => {
    const nextProviderSid = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
    const initial = [makeSession({ providerSessionId: PROVIDER_SID })];
    const runners = [makeRunner()];
    const { afterBinding, target, view } = evaluatePipeline(
      initial,
      [makeUpdate({ provider_session_id: nextProviderSid, execution_state: 'unknown' })],
      runners,
      7000,
    );

    expect(afterBinding[0]?.providerSessionId).toBe(nextProviderSid);
    expect(afterBinding[0]?.desktopActive).toBe(false);
    expect(target.desktopActive).toBe(false);
    expect(view.desktopOccupied).toBe(false);
    expect(view.canDeliverNow).toBe(true);
  });

  it('preserves the previous array reference on no-op indeterminate updates', () => {
    const runners = [makeRunner()];
    const occupied = [makeSession({ desktopActive: true })];
    const inactiveFalse = [makeSession({ desktopActive: false })];
    const inactiveUndefined = [makeSession({ desktopActive: undefined })];

    expect(applyBindingUpdatesToSessions(occupied, [makeUpdate()], runners)).toBe(occupied);
    expect(applyBindingUpdatesToSessions(inactiveFalse, [makeUpdate()], runners)).toBe(inactiveFalse);
    expect(applyBindingUpdatesToSessions(inactiveUndefined, [makeUpdate()], runners)).toBe(inactiveUndefined);

    const renamed = applyBindingUpdatesToSessions(
      occupied,
      [makeUpdate({ title: 'Updated Title' })],
      runners,
    );
    expect(renamed).not.toBe(occupied);
    expect(renamed[0]?.title).toBe('Updated Title');
    expect(renamed[0]?.desktopActive).toBe(true);
  });
});
