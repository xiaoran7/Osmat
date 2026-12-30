import { createElement, type ReactElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AgentHubComposerProps } from '../src/components/AgentHubComposer';
import type { AgentHubComposerDockProps } from '../src/components/AgentHubComposerDock';
import { AgentHubQueuedBanner } from '../src/components/AgentHubQueuedBanner';
import type { RemoteSessionInfo } from '../src/lib/agenthubRemoteClient';
import { resolveCodexControlView, type CodexControlViewInput } from '../src/lib/codexControlView';
import { canSteerQueuedEntry } from '../src/lib/composerSubmitPreflight';
import type { RemoteQueueEntry } from '../src/state/useRemotePromptQueue';

const baseSession: RemoteSessionInfo = {
  hubSessionId: 'hub-retry-sem-1',
  runnerId: 'pc-retry-sem-1',
  title: 'Retry Semantics Session',
  agent: 'codex',
  workspacePath: '/repo',
  executionState: 'idle',
  controlConnected: true,
  hostGeneration: 'gen-1',
  online: true,
  currentTurnId: null,
  bindingStateAtMs: 1000,
};

function findElement(
  node: ReactNode,
  predicate: (el: ReactElement<Record<string, unknown>>) => boolean,
): ReactElement<Record<string, unknown>> | null {
  if (!node || typeof node !== 'object') return null;
  if (Array.isArray(node)) {
    for (const child of node) {
      const hit = findElement(child, predicate);
      if (hit) return hit;
    }
    return null;
  }
  const el = node as ReactElement<Record<string, unknown>>;
  if (predicate(el)) return el;
  return findElement(el.props?.children as ReactNode, predicate);
}

function createDockProps(overrides: Partial<AgentHubComposerDockProps> = {}): AgentHubComposerDockProps {
  const queue = {
    items: [] as RemoteQueueEntry[],
    busy: false,
    attachments: [],
    setAttachments: vi.fn(),
    migrateAttachments: vi.fn(),
    enqueue: vi.fn(async () => true),
    remove: vi.fn(async () => true),
    steer: vi.fn(async () => true),
  };
  return {
    startingTurn: false,
    controlPhase: 'controlled',
    queue,
    sendSessionCommand: vi.fn(async () => true),
    pushToast: vi.fn(),
    session: baseSession,
    sessionScopeKey: 'ah:pc-retry-sem-1::hub-retry-sem-1',
    runnerLabel: 'pc-retry-sem-1',
    modelOptions: [],
    codexGoal: false,
    canSendGoalNow: false,
    isMobile: false,
    isEn: true,
    isRemoteRunning: false,
    cmdBusy: false,
    controlPending: false,
    browserOnline: true,
    canDeliverNow: false,
    canRetryQueueHeadNow: false,
    canEnqueuePrompt: true,
    canSteer: false,
    syncDrafts: false,
    onDispatchPayload: vi.fn(async () => true),
    ...overrides,
  };
}

function resolveQueuedControlView(overrides: Partial<CodexControlViewInput> = {}) {
  return resolveCodexControlView({
    session: baseSession,
    runner: null,
    sessions: [baseSession],
    controlPhase: 'controlled',
    browserOnline: true,
    fromCache: false,
    stageVisible: true,
    isEn: true,
    waiting: false,
    isRemoteRunning: false,
    releasing: false,
    hasQueued: true,
    hasPendingOptimisticPrompt: false,
    cmdBusy: false,
    controlPending: false,
    controlNotice: '',
    controlReleased: false,
    ...overrides,
  });
}

async function mountDockWithHooks(initialProps: AgentHubComposerDockProps) {
  vi.resetModules();
  const states: unknown[] = [];
  const refs: Array<{ current: unknown }> = [];
  let stateIdx = 0;
  let refIdx = 0;
  const effects: Array<() => void> = [];

  vi.stubGlobal('window', {
    setTimeout: () => 0,
    clearTimeout: () => {},
    addEventListener: () => {},
    removeEventListener: () => {},
    requestAnimationFrame: (cb: () => void) => {
      cb();
      return 0;
    },
  });
  vi.stubGlobal('document', {
    hidden: false,
    addEventListener: () => {},
    removeEventListener: () => {},
  });

  vi.doMock('react', async () => {
    const actual = await vi.importActual<typeof import('react')>('react');
    return {
      ...actual,
      useState: (initial: unknown) => {
        const i = stateIdx++;
        if (!(i in states)) {
          states[i] = typeof initial === 'function' ? (initial as () => unknown)() : initial;
        }
        const setState = (next: unknown) => {
          states[i] = typeof next === 'function' ? (next as (prev: unknown) => unknown)(states[i]) : next;
        };
        return [states[i], setState];
      },
      useRef: (initial: unknown) => {
        const i = refIdx++;
        if (!(i in refs)) refs[i] = { current: initial };
        return refs[i];
      },
      useEffect: (fn: () => void) => {
        effects.push(fn);
      },
      useLayoutEffect: (fn: () => void) => {
        effects.push(fn);
      },
      useCallback: <T,>(fn: T) => fn,
      useMemo: <T,>(fn: T) => fn(),
      useSyncExternalStore: <T,>(_subscribe: unknown, getSnapshot: () => T) => getSnapshot(),
      useId: () => 'retry-sem-id',
    };
  });

  const dockMod = await import('../src/components/AgentHubComposerDock');
  const composerMod = await import('../src/components/AgentHubComposer');
  const DockFn = (dockMod.AgentHubComposerDock as unknown as { type: (p: AgentHubComposerDockProps) => ReactElement }).type;

  const renderDock = (overrideProps = initialProps) => {
    stateIdx = 0;
    refIdx = 0;
    effects.length = 0;
    const tree = DockFn(overrideProps);
    for (const fn of effects) fn();
    const composerEl = findElement(tree, (el) => el.type === composerMod.AgentHubComposer);
    return { tree, composerProps: composerEl!.props as unknown as AgentHubComposerProps };
  };

  return { renderDock };
}

describe('Remote queue retry FIFO gating, queueIndex reset, and blocker copy', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    vi.resetModules();
  });

  it('blocks queued[1] mid-turn retry even when canSteer is true and runningSend is steer', async () => {
    const props = createDockProps({
      isRemoteRunning: true,
      canSteer: true,
      runningSend: 'steer',
      canDeliverNow: false,
      canRetryQueueHeadNow: false,
      retryBlockedReason: 'Wait for the current turn to finish before retrying so queued order is preserved.',
    });
    props.queue.items = [
      { id: 'q-1', state: 'waiting', command: { text: 'Earlier prompt' } },
      { id: 'q-2', state: 'failed', error: 'runner_offline', command: { text: 'Later failed prompt' } },
    ];

    const { renderDock } = await mountDockWithHooks(props);
    renderDock(props).composerProps.onQueueIndexChange?.(1);
    const secondView = renderDock(props);

    expect(secondView.composerProps.queueIndex).toBe(1);
    expect(secondView.composerProps.retryDisabledReason).toBe(
      'Retry or clear earlier queued messages first so queued order is preserved.',
    );

    await secondView.composerProps.onRetryQueued?.();
    expect(props.queue.remove).not.toHaveBeenCalled();
    expect(props.onDispatchPayload).not.toHaveBeenCalled();
    expect(props.queue.enqueue).not.toHaveBeenCalled();
    expect(props.pushToast).toHaveBeenCalledWith(
      'Retry or clear earlier queued messages first so queued order is preserved.',
    );
  });

  it('respects runningSend preference on queued[0] mid-turn retry and preserves Send Now steering', async () => {
    const runningSession: RemoteSessionInfo = {
      ...baseSession,
      executionState: 'running',
      currentTurnId: 'turn-42',
    };

    // Default / 'queue' preference must NOT steer mid-turn on retry
    const queueModeProps = createDockProps({
      session: runningSession,
      isRemoteRunning: true,
      canSteer: true,
      runningSend: 'queue',
      canDeliverNow: false,
      canRetryQueueHeadNow: false,
      retryBlockedReason: 'Wait for the current turn to finish before retrying so queued order is preserved.',
    });
    queueModeProps.queue.items = [
      { id: 'q-head', state: 'failed', error: 'runner_offline', command: { text: 'Failed head' } },
      { id: 'q-tail', state: 'waiting', command: { text: 'Queued tail' } },
    ];

    const hQueue = await mountDockWithHooks(queueModeProps);
    const viewQueue = hQueue.renderDock(queueModeProps);
    expect(viewQueue.composerProps.retryDisabledReason).toBe(
      'Wait for the current turn to finish before retrying so queued order is preserved.',
    );
    await viewQueue.composerProps.onRetryQueued?.();
    expect(queueModeProps.onDispatchPayload).not.toHaveBeenCalled();
    expect(queueModeProps.queue.remove).not.toHaveBeenCalled();
    expect(queueModeProps.pushToast).toHaveBeenCalledWith(
      'Wait for the current turn to finish before retrying so queued order is preserved.',
    );

    // Explicit 'steer' preference allows head-only mid-turn steer retry
    const steerModeProps = createDockProps({
      session: runningSession,
      isRemoteRunning: true,
      canSteer: true,
      runningSend: 'steer',
      canDeliverNow: false,
      canRetryQueueHeadNow: false,
      retryBlockedReason: 'Wait for the current turn to finish before retrying so queued order is preserved.',
    });
    steerModeProps.queue.items = [
      { id: 'q-head-steer', state: 'failed', error: 'runner_offline', command: { text: 'Steer head now' } },
      { id: 'q-tail-steer', state: 'waiting', command: { text: 'Queued tail' } },
    ];

    const hSteer = await mountDockWithHooks(steerModeProps);
    const viewSteer = hSteer.renderDock(steerModeProps);
    expect(viewSteer.composerProps.retryDisabledReason).toBeUndefined();
    await viewSteer.composerProps.onRetryQueued?.();
    expect(steerModeProps.queue.remove).toHaveBeenCalledWith('q-head-steer');
    expect(steerModeProps.onDispatchPayload).toHaveBeenCalledWith(
      expect.objectContaining({ prompt: 'Steer head now' }),
      true,
    );

    // Explicit Send Now action remains intact for non-failed, non-slash prompts even under runningSend='queue'
    const flushProps = createDockProps({
      session: runningSession,
      isRemoteRunning: true,
      canSteer: true,
      runningSend: 'queue',
    });
    flushProps.queue.items = [
      { id: 'q-wait-1', state: 'waiting', command: { text: 'Explicit steer me' } },
    ];
    const hFlush = await mountDockWithHooks(flushProps);
    const viewFlush = hFlush.renderDock(flushProps);
    viewFlush.composerProps.onFlushQueuedNow();
    expect(flushProps.queue.steer).toHaveBeenCalledWith('q-wait-1', 'turn-42');
  });

  it('resets queueIndex on drain, shrink, and new head failure while allowing manual paging afterward', async () => {
    const baseProps = createDockProps({
      canDeliverNow: false,
      canRetryQueueHeadNow: true,
    });
    const batch1: RemoteQueueEntry[] = [
      { id: 'q-a', state: 'waiting', command: { text: 'Batch 1 head' } },
      { id: 'q-b', state: 'waiting', command: { text: 'Batch 1 tail' } },
    ];
    baseProps.queue.items = batch1;

    const { renderDock } = await mountDockWithHooks(baseProps);
    renderDock(baseProps).composerProps.onQueueIndexChange?.(1);
    expect(renderDock(baseProps).composerProps.queueIndex).toBe(1);

    // Drain to empty -> resets queueIndex to 0
    renderDock({ ...baseProps, queue: { ...baseProps.queue, items: [] } });

    // Refill with failed head -> banner immediately displays queued[0], error, and Retry
    const batch2: RemoteQueueEntry[] = [
      { id: 'q-c', state: 'failed', error: 'runner_offline', command: { text: 'Batch 2 failed head' } },
      { id: 'q-d', state: 'waiting', command: { text: 'Batch 2 tail' } },
    ];
    const refilled = renderDock({ ...baseProps, queue: { ...baseProps.queue, items: batch2 } });
    expect(refilled.composerProps.queueIndex).toBe(0);
    expect(refilled.composerProps.queuedState).toBe('failed');
    expect(refilled.composerProps.queuedPrompt).toBe('Batch 2 failed head');
    const bannerHtml = renderToStaticMarkup(
      createElement(AgentHubQueuedBanner, {
        isEn: true,
        queuedPrompt: refilled.composerProps.queuedPrompt,
        queuedAttachmentCount: 0,
        queuedState: refilled.composerProps.queuedState,
        queuedError: refilled.composerProps.queuedError,
        queueHeadPaused: refilled.composerProps.queueHeadPaused,
        queueLength: batch2.length,
        queueIndex: refilled.composerProps.queueIndex,
        sendingQueued: false,
        canSteer: false,
        retryDisabledReason: refilled.composerProps.retryDisabledReason,
        onRetryQueued: refilled.composerProps.onRetryQueued,
        onFlushQueuedNow: refilled.composerProps.onFlushQueuedNow,
        onEditQueued: refilled.composerProps.onEditQueued,
        onCancelQueued: refilled.composerProps.onCancelQueued,
      }),
    );
    expect(bannerHtml).toContain('Retry');
    expect(bannerHtml).toContain('Workstation offline. Retry once reconnected.');

    // User can still manually page to index 1 while head remains failed
    refilled.composerProps.onQueueIndexChange?.(1);
    const pagedAfterFail = renderDock({ ...baseProps, queue: { ...baseProps.queue, items: batch2 } });
    expect(pagedAfterFail.composerProps.queueIndex).toBe(1);

    // Shrink past queueIndex (2 -> 1) resets queueIndex to 0
    renderDock({ ...baseProps, queue: { ...baseProps.queue, items: [batch2[0]!] } });
    const afterShrink = renderDock({ ...baseProps, queue: { ...baseProps.queue, items: [batch2[0]!] } });
    expect(afterShrink.composerProps.queueIndex).toBe(0);

    // Direct transition of queued[0] from waiting -> failed while viewing index 1 resets to 0
    const waitingBatch: RemoteQueueEntry[] = [
      { id: 'q-e', state: 'waiting', command: { text: 'Head waiting' } },
      { id: 'q-f', state: 'waiting', command: { text: 'Tail waiting' } },
    ];
    renderDock({ ...baseProps, queue: { ...baseProps.queue, items: waitingBatch } })
      .composerProps.onQueueIndexChange?.(1);
    expect(renderDock({ ...baseProps, queue: { ...baseProps.queue, items: waitingBatch } }).composerProps.queueIndex).toBe(1);

    const headFailedBatch: RemoteQueueEntry[] = [
      { id: 'q-e', state: 'failed', error: 'runner_offline', command: { text: 'Head waiting' } },
      { id: 'q-f', state: 'waiting', command: { text: 'Tail waiting' } },
    ];
    renderDock({ ...baseProps, queue: { ...baseProps.queue, items: headFailedBatch } });
    const focusedOnFailure = renderDock({ ...baseProps, queue: { ...baseProps.queue, items: headFailedBatch } });
    expect(focusedOnFailure.composerProps.queueIndex).toBe(0);
    expect(focusedOnFailure.composerProps.queuedState).toBe('failed');
  });

  it('emits exact blocker-specific bilingual tooltips and toasts for all idle and active retry blockers', async () => {
    const scenarios: Array<{
      label: string;
      input: Partial<CodexControlViewInput>;
      expectedEn: string;
      expectedZh: string;
    }> = [
      {
        label: 'desktop occupied',
        input: { session: { ...baseSession, controlConnected: false, desktopActive: true } },
        expectedEn: 'Active in Codex Desktop. Close or release it on desktop before sending.',
        expectedZh: 'Codex 桌面端正在占用此会话，请先在桌面端关闭或释放后再发送',
      },
      {
        label: 'releasing control',
        input: { releasing: true },
        expectedEn: 'Releasing session control. Wait until release finishes.',
        expectedZh: '正在释放控制权，请等待释放完成后再发送',
      },
      {
        label: 'control pending',
        input: { controlPending: true },
        expectedEn: 'Wait for session control to finish before sending.',
        expectedZh: '请等控制权切换完成后再发送',
      },
      {
        label: 'browser offline',
        input: { browserOnline: false },
        expectedEn: 'Browser is offline. Reconnect before retrying.',
        expectedZh: '当前浏览器已离线，请恢复网络后再重试',
      },
      {
        label: 'workstation offline',
        input: { session: { ...baseSession, online: false } },
        expectedEn: 'Workstation is offline. Retry once reconnected.',
        expectedZh: '工作站当前离线，请恢复连接后再重试',
      },
      {
        label: 'approval or question wait',
        input: { waiting: true },
        expectedEn: 'Resolve the pending approval or question before retrying.',
        expectedZh: '请先处理待审批或提问后再重试',
      },
      {
        label: 'turn running',
        input: { isRemoteRunning: true },
        expectedEn: 'Wait for the current turn to finish before retrying so queued order is preserved.',
        expectedZh: '请等待当前轮次结束后再重试，以保持队列发送顺序',
      },
      {
        label: 'pending optimistic prompt',
        input: { hasPendingOptimisticPrompt: true },
        expectedEn: 'Wait for the pending message to be accepted before retrying.',
        expectedZh: '请等待上一条消息受理完成后再重试',
      },
    ];

    for (const scenario of scenarios) {
      for (const isEn of [true, false]) {
        const expected = isEn ? scenario.expectedEn : scenario.expectedZh;
        const view = resolveQueuedControlView({ ...scenario.input, isEn });
        expect(view.retryBlocked, `${scenario.label} (${isEn ? 'en' : 'zh'})`).toBe(true);
        expect(view.retryBlockedReason, `${scenario.label} (${isEn ? 'en' : 'zh'})`).toBe(expected);

        const props = createDockProps({
          session: scenario.input.session ?? baseSession,
          isEn,
          browserOnline: scenario.input.browserOnline ?? true,
          isRemoteRunning: scenario.input.isRemoteRunning ?? false,
          controlPending: scenario.input.controlPending ?? false,
          desktopOccupied: view.desktopOccupied,
          canDeliverNow: view.canDeliverNow,
          canRetryQueueHeadNow: !view.retryBlocked,
          retryBlockedReason: view.retryBlockedReason,
          canEnqueuePrompt: view.canEnqueuePrompt,
          writeBlockedReason: view.writeBlockedReason,
        });
        props.queue.items = [
          { id: 'q-b1', state: 'failed', error: 'runner_offline', command: { text: 'Head failed' } },
          { id: 'q-b2', state: 'waiting', command: { text: 'Tail waiting' } },
        ];

        const { renderDock } = await mountDockWithHooks(props);
        const rendered = renderDock(props);
        expect(rendered.composerProps.retryDisabledReason, `${scenario.label} tooltip`).toBe(expected);

        await rendered.composerProps.onRetryQueued?.();
        expect(props.queue.remove, `${scenario.label} remove`).not.toHaveBeenCalled();
        expect(props.onDispatchPayload, `${scenario.label} dispatch`).not.toHaveBeenCalled();
        expect(props.pushToast, `${scenario.label} toast`).toHaveBeenCalledWith(expected);
      }
    }

    // Local fallback when retryBlockedReason is omitted by a caller
    const offlineFallbackProps = createDockProps({
      isEn: true,
      browserOnline: false,
      canDeliverNow: false,
      canRetryQueueHeadNow: false,
    });
    offlineFallbackProps.queue.items = [
      { id: 'q-fb1', state: 'failed', error: 'runner_offline', command: { text: 'Head failed' } },
      { id: 'q-fb2', state: 'waiting', command: { text: 'Tail waiting' } },
    ];
    const { renderDock } = await mountDockWithHooks(offlineFallbackProps);
    const fbView = renderDock(offlineFallbackProps);
    expect(fbView.composerProps.retryDisabledReason).toBe('Browser is offline. Reconnect before retrying.');
  });

  it('enforces shared head-only canSteerQueuedEntry gate across banner visibility and handleFlushQueuedNow', async () => {
    const runningSession: RemoteSessionInfo = {
      ...baseSession,
      executionState: 'running',
      currentTurnId: 'turn-42',
    };

    const renderBannerForComposer = (composerProps: AgentHubComposerProps) =>
      renderToStaticMarkup(
        createElement(AgentHubQueuedBanner, {
          isEn: true,
          queuedPrompt: composerProps.queuedPrompt,
          queuedAttachmentCount: composerProps.queuedAttachmentCount ?? 0,
          queuedState: composerProps.queuedState,
          queuedError: composerProps.queuedError,
          queueHeadPaused: composerProps.queueHeadPaused,
          queueLength: composerProps.queueLength ?? 1,
          queueIndex: composerProps.queueIndex ?? 0,
          sendingQueued: composerProps.sendingQueued ?? false,
          canSteer: composerProps.canSteer ?? false,
          canFlushQueuedNow: composerProps.canFlushQueuedNow,
          retryDisabledReason: composerProps.retryDisabledReason,
          onQueueIndexChange: composerProps.onQueueIndexChange,
          onRetryQueued: composerProps.onRetryQueued,
          onFlushQueuedNow: composerProps.onFlushQueuedNow,
          onEditQueued: composerProps.onEditQueued,
          onCancelQueued: composerProps.onCancelQueued,
        }),
      );

    // Pure helper truth table
    expect(canSteerQueuedEntry({
      canSteer: true,
      prompt: 'Follow up',
      queueIndex: 0,
      queueHeadPaused: false,
      entryState: 'waiting',
      queueBusy: false,
      currentTurnId: 'turn-42',
    })).toBe(true);
    expect(canSteerQueuedEntry({
      canSteer: true,
      prompt: 'Follow up',
      queueIndex: 1,
      queueHeadPaused: false,
      entryState: 'waiting',
      queueBusy: false,
      currentTurnId: 'turn-42',
    })).toBe(false);
    expect(canSteerQueuedEntry({
      canSteer: true,
      prompt: 'Follow up',
      queueIndex: 0,
      queueHeadPaused: true,
      entryState: 'waiting',
      queueBusy: false,
      currentTurnId: 'turn-42',
    })).toBe(false);
    expect(canSteerQueuedEntry({
      canSteer: true,
      prompt: 'Follow up',
      queueIndex: 0,
      queueHeadPaused: false,
      entryState: 'sending',
      queueBusy: false,
      currentTurnId: 'turn-42',
    })).toBe(false);
    expect(canSteerQueuedEntry({
      canSteer: true,
      prompt: 'Follow up',
      queueIndex: 0,
      queueHeadPaused: false,
      entryState: 'waiting',
      queueBusy: true,
      currentTurnId: 'turn-42',
    })).toBe(false);
    expect(canSteerQueuedEntry({
      canSteer: true,
      prompt: 'Follow up',
      queueIndex: 0,
      queueHeadPaused: false,
      entryState: 'waiting',
      queueBusy: false,
      currentTurnId: null,
    })).toBe(false);
    expect(canSteerQueuedEntry({
      canSteer: true,
      prompt: '  /help',
      queueIndex: 0,
      queueHeadPaused: false,
      entryState: 'waiting',
      queueBusy: false,
      currentTurnId: 'turn-42',
    })).toBe(false);
    expect(canSteerQueuedEntry({
      canSteer: true,
      prompt: '  /goal ship v2',
      queueIndex: 0,
      queueHeadPaused: false,
      entryState: 'waiting',
      queueBusy: false,
      currentTurnId: 'turn-42',
    })).toBe(false);

    // 1. Inspecting 2/2 behind a paused failed head: Send Now hidden, steer blocked, pager/Edit/Cancel preserved
    const pausedProps = createDockProps({
      session: runningSession,
      isRemoteRunning: true,
      canSteer: true,
      runningSend: 'steer',
    });
    pausedProps.queue.items = [
      { id: 'q-paused-head', state: 'failed', error: 'runner_offline', command: { text: 'Failed head' } },
      { id: 'q-paused-tail', state: 'waiting', command: { text: 'Waiting tail' } },
    ];
    const pausedDock = await mountDockWithHooks(pausedProps);
    pausedDock.renderDock(pausedProps).composerProps.onQueueIndexChange?.(1);
    const pausedSecond = pausedDock.renderDock(pausedProps);
    expect(pausedSecond.composerProps.queueIndex).toBe(1);
    expect(pausedSecond.composerProps.queueHeadPaused).toBe(true);
    expect(pausedSecond.composerProps.canFlushQueuedNow).toBe(false);
    const pausedHtml = renderBannerForComposer(pausedSecond.composerProps);
    expect(pausedHtml).toContain('Head paused');
    expect(pausedHtml).toContain('2/2');
    expect(pausedHtml).toContain('aria-label="Queued message options"');
    expect(pausedHtml).toContain('aria-label="Remove queued message"');
    expect(pausedHtml).not.toContain('aria-label="Steer now"');
    pausedSecond.composerProps.onFlushQueuedNow();
    expect(pausedProps.queue.steer).not.toHaveBeenCalled();

    // 2. Inspecting 2/2 behind a waiting head: hidden on 2/2, restored when paging back to 1/2
    const fifoProps = createDockProps({
      session: runningSession,
      isRemoteRunning: true,
      canSteer: true,
      runningSend: 'queue',
    });
    fifoProps.queue.items = [
      { id: 'q-fifo-1', state: 'waiting', command: { text: 'First waiting' } },
      { id: 'q-fifo-2', state: 'waiting', command: { text: 'Second waiting' } },
    ];
    const fifoDock = await mountDockWithHooks(fifoProps);
    fifoDock.renderDock(fifoProps).composerProps.onQueueIndexChange?.(1);
    const fifoSecond = fifoDock.renderDock(fifoProps);
    expect(fifoSecond.composerProps.canFlushQueuedNow).toBe(false);
    expect(renderBannerForComposer(fifoSecond.composerProps)).not.toContain('aria-label="Steer now"');
    fifoSecond.composerProps.onFlushQueuedNow();
    expect(fifoProps.queue.steer).not.toHaveBeenCalled();

    fifoSecond.composerProps.onQueueIndexChange?.(0);
    const fifoHead = fifoDock.renderDock(fifoProps);
    expect(fifoHead.composerProps.canFlushQueuedNow).toBe(true);
    expect(renderBannerForComposer(fifoHead.composerProps)).toContain('aria-label="Steer now"');
    fifoHead.composerProps.onFlushQueuedNow();
    expect(fifoProps.queue.steer).toHaveBeenCalledWith('q-fifo-1', 'turn-42');

    // 3. Disallowed head cases: non-waiting state, queue.busy, missing currentTurnId, trimmed slash & /goal
    const blockedHeadCases: Array<{ label: string; overrides?: Partial<AgentHubComposerDockProps>; item: RemoteQueueEntry }> = [
      { label: 'sending state', item: { id: 'q-send', state: 'sending', command: { text: 'In flight' } } },
      { label: 'failed state', item: { id: 'q-fail', state: 'failed', error: 'runner_offline', command: { text: 'Failed' } } },
      { label: 'queue busy', overrides: { queue: { ...createDockProps().queue, busy: true } }, item: { id: 'q-busy', state: 'waiting', command: { text: 'Busy head' } } },
      { label: 'no currentTurnId', overrides: { session: { ...runningSession, currentTurnId: null } }, item: { id: 'q-noturn', state: 'waiting', command: { text: 'No turn id' } } },
      { label: 'trimmed slash', item: { id: 'q-slash', state: 'waiting', command: { text: '  /help' } } },
      { label: 'trimmed codex goal', item: { id: 'q-goal-pad', state: 'waiting', command: { text: '  /goal ship v2' } } },
      { label: 'codex goal', item: { id: 'q-goal', state: 'waiting', command: { text: '/goal ship v2' } } },
    ];
    for (const c of blockedHeadCases) {
      const props = createDockProps({
        session: runningSession,
        isRemoteRunning: true,
        canSteer: true,
        runningSend: 'steer',
        ...c.overrides,
      });
      props.queue.items = [c.item];
      const dock = await mountDockWithHooks(props);
      const view = dock.renderDock(props);
      expect(view.composerProps.canFlushQueuedNow, c.label).toBe(false);
      expect(renderBannerForComposer(view.composerProps), c.label).not.toContain('aria-label="Steer now"');
      view.composerProps.onFlushQueuedNow();
      expect(props.queue.steer, c.label).not.toHaveBeenCalled();
    }

    // 4. Valid waiting head item works under both runningSend='queue' and runningSend='steer'
    for (const mode of ['queue', 'steer'] as const) {
      const validProps = createDockProps({
        session: runningSession,
        isRemoteRunning: true,
        canSteer: true,
        runningSend: mode,
      });
      validProps.queue.items = [
        { id: `q-valid-${mode}`, state: 'waiting', command: { text: `Valid head (${mode})` } },
      ];
      const dock = await mountDockWithHooks(validProps);
      const view = dock.renderDock(validProps);
      expect(view.composerProps.canFlushQueuedNow, mode).toBe(true);
      expect(renderBannerForComposer(view.composerProps), mode).toContain('aria-label="Steer now"');
      view.composerProps.onFlushQueuedNow();
      expect(validProps.queue.steer, mode).toHaveBeenCalledWith(`q-valid-${mode}`, 'turn-42');
    }
  });
});
