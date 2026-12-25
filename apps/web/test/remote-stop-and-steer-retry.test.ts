import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AgentHubComposerDock } from '../src/components/AgentHubComposerDock';
import { I18nProvider } from '../src/i18n/messages';
import type { RemoteSessionInfo } from '../src/lib/agenthubRemoteClient';
import { resolveRetryPromptOptions } from '../src/lib/remoteCommandRetry';
import {
  transitionControlFsm,
  type AgentHubControlPhase,
  type OptimisticRemotePrompt,
} from '../src/state/agentHubFsm';
import { createTimerBag } from '../src/state/ephemeralStores';
import { useAgentHubActions } from '../src/state/useAgentHubActions';
import type { AgentHubGlobalStore } from '../src/state/useAgentHubStore';
import { createIdempotencyGuard } from '../src/utils/experienceContinuity';
import { makeRemoteTestSession } from './helpers/agentHubActionsHarness';

function mountStatefulActions(initialSession: RemoteSessionInfo, initialPhase: AgentHubControlPhase = 'controlled') {
  let activeSession = initialSession;
  const sessionsRef = { current: [initialSession] };
  let prompts: OptimisticRemotePrompt[] = [];
  let controlPhase: AgentHubControlPhase = initialPhase;
  const idempotencyRef = { current: createIdempotencyGuard() };
  const timersRef = { current: createTimerBag() };
  const onToastRef = { current: vi.fn() };
  let actions!: ReturnType<typeof useAgentHubActions>;

  const render = () => {
    function Harness() {
      actions = useAgentHubActions({
        runners: [],
        sessionsRef,
        navigationEpochRef: { current: 1 },
        connectionEpochRef: { current: 1 },
        activeSession,
        activeRunner: null,
        canonicalItems: [],
        optimisticPrompts: prompts,
        setOptimisticPrompts: (updater) => {
          prompts = typeof updater === 'function' ? updater(prompts) : updater;
        },
        setSessions: (updater) => {
          sessionsRef.current = typeof updater === 'function' ? updater(sessionsRef.current) : updater;
          activeSession = sessionsRef.current[0] ?? activeSession;
        },
        setActiveTarget: vi.fn(),
        setControlPhase: (updater) => {
          controlPhase = typeof updater === 'function' ? updater(controlPhase) : updater;
        },
        setGlobalApprovals: vi.fn(),
        setGlobalQuestions: vi.fn(),
        refreshSnapshot: vi.fn(async () => {}),
        refreshActiveHistory: vi.fn(async () => {}),
        idempotencyRef,
        timersRef,
        onToastRef,
      });
      return null;
    }
    renderToStaticMarkup(createElement(Harness));
  };

  render();
  return {
    getActions: () => {
      render();
      return actions;
    },
    getControlPhase: () => controlPhase,
    getPrompts: () => prompts,
    setLiveSession: (next: RemoteSessionInfo, updateActiveProp = true) => {
      sessionsRef.current = [next];
      if (updateActiveProp) activeSession = next;
    },
  };
}

function renderDockStopButton(session: RemoteSessionInfo, controlPhase: AgentHubControlPhase): string {
  const html = renderToStaticMarkup(
    createElement(
      I18nProvider,
      { locale: 'zh', setLocale: () => {} },
      createElement(AgentHubComposerDock, {
        agentHub: {
          startingTurn: false,
          controlPhase,
          activeItems: [],
          queue: {
            items: [],
            busy: false,
            attachments: [],
            setAttachments: () => {},
            enqueue: async () => true,
            remove: async () => true,
            steer: async () => true,
          },
          sendSessionCommand: async () => true,
        } as unknown as AgentHubGlobalStore,
        session,
        sessionScopeKey: `ah:${session.runnerId}::${session.hubSessionId}`,
        runnerLabel: session.runnerId,
        modelOptions: [],
        codexGoal: false,
        canSendGoalNow: false,
        isMobile: false,
        isEn: false,
        isRemoteRunning: true,
        cmdBusy: false,
        controlPending: false,
        browserOnline: true,
        canDeliverNow: false,
        canSteer: true,
        syncDrafts: false,
        onDispatchPayload: async () => true,
      }),
    ),
  );
  return html.match(/<button[^>]*class="remote-interrupt-btn"[^>]*>/)?.[0] ?? '';
}

describe('Scoped CMD_FAIL control FSM transitions', () => {
  it('preserves interrupting on non-interrupt CMD_FAIL and exits interrupting on interrupt or omitted action', () => {
    expect(transitionControlFsm('interrupting', { type: 'CMD_FAIL', action: 'prompt', fallbackControlled: true })).toBe('interrupting');
    expect(transitionControlFsm('interrupting', { type: 'CMD_FAIL', action: 'prompt', fallbackControlled: false })).toBe('interrupting');
    expect(transitionControlFsm('interrupting', { type: 'CMD_FAIL', action: 'command', fallbackControlled: true })).toBe('interrupting');
    expect(transitionControlFsm('interrupting', { type: 'CMD_FAIL', action: 'acquire', fallbackControlled: true })).toBe('interrupting');
    expect(transitionControlFsm('interrupting', { type: 'CMD_FAIL', action: 'release', fallbackControlled: false })).toBe('interrupting');

    expect(transitionControlFsm('interrupting', { type: 'CMD_FAIL', action: 'interrupt', fallbackControlled: true })).toBe('controlled');
    expect(transitionControlFsm('interrupting', { type: 'CMD_FAIL', action: 'interrupt', fallbackControlled: false })).toBe('readonly');
    expect(transitionControlFsm('interrupting', { type: 'CMD_FAIL', fallbackControlled: true })).toBe('controlled');
    expect(transitionControlFsm('interrupting', { type: 'CMD_FAIL', fallbackControlled: false })).toBe('readonly');

    expect(transitionControlFsm('acquiring', { type: 'CMD_FAIL', action: 'prompt', fallbackControlled: false })).toBe('readonly');
    expect(transitionControlFsm('acquiring', { type: 'CMD_FAIL', action: 'prompt', fallbackControlled: true })).toBe('controlled');
  });
});

describe('resolveRetryPromptOptions', () => {
  it('strips stale expectedTurnId and sets acquireControl: true when turn ended or changed', () => {
    const failedSteer = {
      expectedTurnId: 'turn-1',
      acquireControl: false,
      permissionMode: 'workspace-write' as const,
      model: 'gpt-5',
      effort: 'high',
    };

    expect(resolveRetryPromptOptions(failedSteer, { currentTurnId: null })).toEqual({
      acquireControl: true,
      expectedTurnId: undefined,
      permissionMode: 'workspace-write',
      model: 'gpt-5',
      effort: 'high',
    });

    expect(resolveRetryPromptOptions(failedSteer, { currentTurnId: 'turn-2' })).toEqual({
      acquireControl: true,
      expectedTurnId: undefined,
      permissionMode: 'workspace-write',
      model: 'gpt-5',
      effort: 'high',
    });
  });

  it('preserves expectedTurnId and acquireControl: false when the same turn is still active', () => {
    const failedSteer = {
      expectedTurnId: 'turn-1',
      acquireControl: false,
      permissionMode: 'workspace-write' as const,
      model: 'gpt-5',
    };

    expect(resolveRetryPromptOptions(failedSteer, { currentTurnId: 'turn-1' })).toEqual({
      acquireControl: false,
      expectedTurnId: 'turn-1',
      permissionMode: 'workspace-write',
      model: 'gpt-5',
    });
  });

  it('defaults acquireControl to true for non-steer prompts when omitted', () => {
    expect(resolveRetryPromptOptions({}, { currentTurnId: null })).toEqual({
      acquireControl: true,
      expectedTurnId: undefined,
    });
  });
});

describe('Remote stop preservation and stale steer retry behavior (N=20)', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('keeps controlPhase interrupting and Stop disabled across 20 concurrent prompt and command failures, then exits when interrupt fails', async () => {
    let clobbers = 0;
    let duplicateStops = 0;

    for (let i = 0; i < 20; i += 1) {
      const running: RemoteSessionInfo = {
        ...makeRemoteTestSession(`stop-hub-${i}`),
        executionState: 'running',
        currentTurnId: `turn-${i}`,
      };
      const harness = mountStatefulActions(running, 'controlled');
      let resolveInterrupt!: (res: Response) => void;
      let interruptCmdId = '';

      vi.stubGlobal('fetch', vi.fn((_url: string, init?: RequestInit) => {
        const body = JSON.parse(String(init?.body ?? '{}')) as {
          client_cmd_id: string;
          command: { action: string };
        };
        if (body.command.action === 'interrupt') {
          interruptCmdId = body.client_cmd_id;
          return new Promise<Response>((resolve) => {
            resolveInterrupt = resolve;
          });
        }
        return Promise.resolve(Response.json({
          receipt: { client_cmd_id: body.client_cmd_id, status: 'rejected', code: 'turn_changed' },
        }));
      }));

      const interruptPromise = harness.getActions().sendSessionCommand({ action: 'interrupt' }, '中断当前轮次');
      expect(harness.getControlPhase()).toBe('interrupting');

      const promptOk = await harness.getActions().sendOptimisticPrompt('concurrent steer', {
        expectedTurnId: `turn-${i}`,
        acquireControl: false,
      });
      expect(promptOk).toBe(false);
      if (harness.getControlPhase() !== 'interrupting') clobbers += 1;
      if (!renderDockStopButton(running, harness.getControlPhase()).includes('disabled')) duplicateStops += 1;

      const cmdOk = await harness.getActions().sendSessionCommand({ action: 'compact' }, '压缩上下文');
      expect(cmdOk).toBe(false);
      if (harness.getControlPhase() !== 'interrupting') clobbers += 1;
      if (!renderDockStopButton(running, harness.getControlPhase()).includes('disabled')) duplicateStops += 1;

      const shouldFailInterrupt = i % 2 === 1;
      resolveInterrupt(Response.json({
        receipt: shouldFailInterrupt
          ? { client_cmd_id: interruptCmdId, status: 'failed', code: 'interrupt_failed' }
          : { client_cmd_id: interruptCmdId, status: 'accepted' },
      }));
      expect(await interruptPromise).toBe(!shouldFailInterrupt);
      expect(harness.getControlPhase()).toBe('controlled');
    }

    expect(clobbers).toBe(0);
    expect(duplicateStops).toBe(0);
  });

  it('strips stale expected_turn_id and sets acquire_control: true across 20 retries after turn ends or changes, with 1 write request per retry', async () => {
    let permanentTurnChanged = 0;
    let totalRetryWrites = 0;

    for (let i = 0; i < 20; i += 1) {
      const running: RemoteSessionInfo = {
        ...makeRemoteTestSession(`steer-hub-${i}`),
        executionState: 'running',
        currentTurnId: `turn-${i}`,
      };
      const harness = mountStatefulActions(running, 'controlled');
      let phase: 'initial' | 'retry' = 'initial';
      let retryWrites = 0;
      let retryPayload: Record<string, unknown> | undefined;

      vi.stubGlobal('fetch', vi.fn((_url: string, init?: RequestInit) => {
        const body = JSON.parse(String(init?.body ?? '{}')) as {
          client_cmd_id: string;
          command: Record<string, unknown>;
        };
        if (phase === 'initial') {
          return Promise.resolve(Response.json({
            receipt: { client_cmd_id: body.client_cmd_id, status: 'rejected', code: 'turn_changed' },
          }));
        }
        retryWrites += 1;
        retryPayload = body.command;
        if (body.command.expected_turn_id) {
          return Promise.resolve(Response.json({
            receipt: { client_cmd_id: body.client_cmd_id, status: 'rejected', code: 'turn_changed' },
          }));
        }
        return Promise.resolve(Response.json({
          receipt: { client_cmd_id: body.client_cmd_id, status: 'accepted', result: { turn: { id: `next-${i}` } } },
        }));
      }));

      const initialOk = await harness.getActions().sendOptimisticPrompt('steer follow-up', {
        expectedTurnId: `turn-${i}`,
        acquireControl: false,
        permissionMode: 'workspace-write',
        model: 'gpt-5',
      });
      expect(initialOk).toBe(false);
      const failedPrompt = harness.getPrompts()[0];
      expect(failedPrompt?.status).toBe('failed');
      expect(failedPrompt?.expectedTurnId).toBe(`turn-${i}`);
      expect(failedPrompt?.acquireControl).toBe(false);

      // Half end idle (updated in sessionsRef even if activeSession prop lags), half move to a different turn.
      if (i % 2 === 0) {
        harness.setLiveSession({ ...running, executionState: 'idle', currentTurnId: null }, false);
      } else {
        harness.setLiveSession({ ...running, executionState: 'running', currentTurnId: `turn-other-${i}` }, true);
      }

      phase = 'retry';
      const retriedOk = await harness.getActions().retryOptimisticPrompt(failedPrompt!.id);
      totalRetryWrites += retryWrites;
      if (!retriedOk) permanentTurnChanged += 1;
      expect(retryWrites).toBe(1);
      expect(retryPayload?.expected_turn_id).toBeUndefined();
      expect(retryPayload?.acquire_control).toBe(true);
    }

    expect(permanentTurnChanged).toBe(0);
    expect(totalRetryWrites).toBe(20);
  });

  it('preserves expected_turn_id and acquire_control: false when retrying a steer while the same turn is still active', async () => {
    const running: RemoteSessionInfo = {
      ...makeRemoteTestSession('active-steer-hub'),
      executionState: 'running',
      currentTurnId: 'turn-active-1',
    };
    const harness = mountStatefulActions(running, 'controlled');
    let phase: 'initial' | 'retry' = 'initial';
    let retryPayload: Record<string, unknown> | undefined;

    vi.stubGlobal('fetch', vi.fn((_url: string, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? '{}')) as {
        client_cmd_id: string;
        command: Record<string, unknown>;
      };
      if (phase === 'initial') {
        return Promise.resolve(Response.json({
          receipt: { client_cmd_id: body.client_cmd_id, status: 'rejected', code: 'temporary_busy' },
        }));
      }
      retryPayload = body.command;
      return Promise.resolve(Response.json({
        receipt: { client_cmd_id: body.client_cmd_id, status: 'accepted' },
      }));
    }));

    expect(await harness.getActions().sendOptimisticPrompt('still steering', {
      expectedTurnId: 'turn-active-1',
      acquireControl: false,
    })).toBe(false);
    const failedPrompt = harness.getPrompts()[0]!;

    phase = 'retry';
    expect(await harness.getActions().retryOptimisticPrompt(failedPrompt.id)).toBe(true);
    expect(retryPayload).toMatchObject({
      action: 'send_prompt',
      text: 'still steering',
      expected_turn_id: 'turn-active-1',
      acquire_control: false,
    });
  });
});
