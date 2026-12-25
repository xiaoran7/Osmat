import { createElement, type ReactElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AgentHubComposer, type AgentHubComposerProps } from '../src/components/AgentHubComposer';
import { AgentHubComposerDock, type AgentHubComposerDockProps } from '../src/components/AgentHubComposerDock';
import { I18nProvider } from '../src/i18n/messages';
import type { RemoteSessionInfo } from '../src/lib/agenthubRemoteClient';
import { resolveCodexControlView, type CodexControlViewInput } from '../src/lib/codexControlView';
import type { AgentHubGlobalStore } from '../src/state/useAgentHubStore';
import {
  formatRemoteQueueError,
  type RemoteQueueEntry,
} from '../src/state/useRemotePromptQueue';

const baseSession: RemoteSessionInfo = {
  hubSessionId: 'hub-queue-1',
  runnerId: 'pc-queue-1',
  title: 'Queue Session',
  agent: 'codex',
  workspacePath: '/repo',
  executionState: 'idle',
  controlConnected: true,
  hostGeneration: 'gen-1',
  online: true,
  currentTurnId: null,
  bindingStateAtMs: 1000,
};

function makeAttachment(name = 'trace.log') {
  return { name, media_type: 'text/plain', encoding: 'utf8' as const, data: 'sample' };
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
    agentHub: {
      startingTurn: false,
      controlPhase: 'controlling',
      activeItems: [],
      queue,
      sendSessionCommand: vi.fn(async () => true),
      pushToast: vi.fn(),
    } as unknown as AgentHubGlobalStore,
    session: baseSession,
    sessionScopeKey: 'ah:pc-queue-1::hub-queue-1',
    runnerLabel: 'pc-queue-1',
    modelOptions: [],
    codexGoal: false,
    canSendGoalNow: false,
    isMobile: false,
    isEn: true,
    isRemoteRunning: false,
    cmdBusy: false,
    controlPending: false,
    browserOnline: true,
    canDeliverNow: true,
    canEnqueuePrompt: true,
    canSteer: false,
    syncDrafts: false,
    onDispatchPayload: vi.fn(async () => true),
    ...overrides,
  };
}

function findElement(node: ReactNode, predicate: (el: ReactElement<Record<string, unknown>>) => boolean): ReactElement<Record<string, unknown>> | null {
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

describe('formatRemoteQueueError bilingual mapping & backward compatibility', () => {
  it('defaults to Chinese for backward compatibility and maps delivery codes in both languages', () => {
    expect(formatRemoteQueueError('payload_too_large')).toBe('附件总量过大，请移除部分附件后重试');
    expect(formatRemoteQueueError('HTTP_413', true)).toBe('Attachments exceed size limit. Remove some files and retry.');
    expect(formatRemoteQueueError('queue_full')).toBe('队列已满，请先处理排队消息');
    expect(formatRemoteQueueError('queue_full', true)).toBe('Queue is full. Handle pending items first.');
    expect(formatRemoteQueueError('queue_conflict')).toBe('队列已变化，请刷新后重试');
    expect(formatRemoteQueueError('runner_offline', false)).toBe('工作站离线，恢复连接后可重试');
    expect(formatRemoteQueueError('runner_offline', true)).toBe('Workstation offline. Retry once reconnected.');
    expect(formatRemoteQueueError('desktop_active', true)).toBe('Active on desktop. Release it there and retry.');
    expect(formatRemoteQueueError('host_generation_mismatch', true)).toBe('Workstation restarted. Retry sending.');
    expect(formatRemoteQueueError('session_not_found', false)).toBe('远端会话不存在或已关闭');
    expect(formatRemoteQueueError('command_rejected', true)).toBe('Workstation rejected this prompt. Edit and retry.');
    expect(formatRemoteQueueError('indeterminate', true)).toBe('Delivery outcome unknown. Check transcript before retrying.');
  });

  it('never leaks raw stack traces or unknown internal error messages', () => {
    const raw = 'TypeError: Cannot read properties of undefined\n    at /srv/gateway/queue.ts:88:12';
    const zh = formatRemoteQueueError(raw);
    const en = formatRemoteQueueError(raw, true);
    expect(zh).toBe('未能确认队列变更，请检查连接后重试');
    expect(en).toBe('Delivery failed. Check connection and retry.');
    expect(zh).not.toContain('TypeError');
    expect(en).not.toContain('/srv/gateway');
  });
});

describe('AgentHubQueuedBanner SSR accessibility, error display, head-paused state, and Edit state', () => {
  it('renders formatted error, terracotta Retry button, enabled Edit with append tooltip, and role=status + aria-live=polite', () => {
    const queued: RemoteQueueEntry[] = [
      {
        id: 'q-1',
        state: 'failed',
        error: 'payload_too_large',
        command: { text: 'Run integration tests after rebase', attachments: [makeAttachment()] },
      },
      {
        id: 'q-2',
        state: 'waiting',
        command: { text: 'Follow up cleanup' },
      },
    ];
    const html = renderToStaticMarkup(
      createElement(I18nProvider, { locale: 'en', setLocale: () => {} },
        createElement(AgentHubComposer, {
          session: baseSession,
          runnerLabel: 'pc-queue-1',
          isMobile: false,
          isEn: true,
          isRemoteRunning: false,
          cmdBusy: false,
          browserOnline: true,
          canDeliverNow: true,
          queueLength: queued.length,
          queuedState: 'failed',
          queuedError: queued[0]!.error,
          queueHeadPaused: true,
          queueIndex: 0,
          onQueueIndexChange: () => {},
          promptDraft: 'Also check the reconnect handler',
          queuedPrompt: queued[0]!.command.text,
          queuedAttachmentCount: 1,
          attachments: [],
          setAttachments: () => {},
          onPromptDraftChange: () => {},
          onSubmitPrompt: async () => {},
          onInterrupt: () => {},
          onRetryQueued: () => {},
          onFlushQueuedNow: () => {},
          onEditQueued: () => {},
          onCancelQueued: () => {},
        }),
      ),
    );

    expect(html).toContain('class="ah-queued-banner is-failed"');
    expect(html).toContain('role="status"');
    expect(html).toContain('aria-live="polite"');
    expect(html).toContain('Paused · delivery failed');
    expect(html).toContain('Attachments exceed size limit. Remove some files and retry.');
    expect(html).toContain('class="remote-card-mini-copy is-retry"');
    expect(html).toContain('><span>Retry</span></button>');
    expect(html).toMatch(/<button[^>]*title="Append to current draft"[^>]*><span>Edit<\/span><\/button>/);
    expect(html).not.toMatch(/<button[^>]*disabled=""[^>]*><span>Edit<\/span><\/button>/);
  });

  it('shows head-paused indicator when viewing queueIndex > 0 while queued[0] is failed', () => {
    const htmlEn = renderToStaticMarkup(
      createElement(I18nProvider, { locale: 'en', setLocale: () => {} },
        createElement(AgentHubComposer, {
          session: baseSession,
          runnerLabel: 'pc-queue-1',
          isMobile: false,
          isEn: true,
          isRemoteRunning: false,
          cmdBusy: false,
          browserOnline: true,
          canDeliverNow: true,
          queueLength: 3,
          queuedState: 'waiting',
          queueHeadPaused: true,
          queueIndex: 1,
          onQueueIndexChange: () => {},
          promptDraft: '',
          queuedPrompt: 'Second item',
          attachments: [],
          setAttachments: () => {},
          onPromptDraftChange: () => {},
          onSubmitPrompt: async () => {},
          onInterrupt: () => {},
          onRetryQueued: () => {},
          onFlushQueuedNow: () => {},
          onEditQueued: () => {},
          onCancelQueued: () => {},
        }),
      ),
    );
    expect(htmlEn).toContain('class="ah-queued-banner is-head-paused"');
    expect(htmlEn).toContain('Queued (3) · Head paused');
    expect(htmlEn).toContain('2/3');

    const htmlZh = renderToStaticMarkup(
      createElement(I18nProvider, { locale: 'zh', setLocale: () => {} },
        createElement(AgentHubComposer, {
          session: baseSession,
          runnerLabel: 'pc-queue-1',
          isMobile: false,
          isEn: false,
          isRemoteRunning: false,
          cmdBusy: false,
          browserOnline: true,
          canDeliverNow: true,
          queueLength: 3,
          queuedState: 'waiting',
          queueHeadPaused: true,
          queueIndex: 1,
          onQueueIndexChange: () => {},
          promptDraft: '草稿文本',
          queuedPrompt: '第二条消息',
          attachments: [],
          setAttachments: () => {},
          onPromptDraftChange: () => {},
          onSubmitPrompt: async () => {},
          onInterrupt: () => {},
          onRetryQueued: () => {},
          onFlushQueuedNow: () => {},
          onEditQueued: () => {},
          onCancelQueued: () => {},
        }),
      ),
    );
    expect(htmlZh).toContain('队列（3）· 队首暂停');
    expect(htmlZh).toContain('title="追加到当前草稿"');
  });

  it('omits one-click Retry for indeterminate/command_outcome_unknown errors and disables Retry when retryDisabledReason is set', () => {
    const htmlIndeterminate = renderToStaticMarkup(
      createElement(I18nProvider, { locale: 'en', setLocale: () => {} },
        createElement(AgentHubComposer, {
          session: baseSession,
          runnerLabel: 'pc-queue-1',
          isMobile: false,
          isEn: true,
          isRemoteRunning: false,
          cmdBusy: false,
          browserOnline: true,
          canDeliverNow: true,
          queueLength: 1,
          queuedState: 'failed',
          queuedError: 'command_outcome_unknown',
          queueHeadPaused: true,
          queueIndex: 0,
          promptDraft: '',
          queuedPrompt: 'Maybe already sent',
          attachments: [],
          setAttachments: () => {},
          onPromptDraftChange: () => {},
          onSubmitPrompt: async () => {},
          onInterrupt: () => {},
          onRetryQueued: () => {},
          onFlushQueuedNow: () => {},
          onEditQueued: () => {},
          onCancelQueued: () => {},
        }),
      ),
    );
    expect(htmlIndeterminate).toContain('Delivery outcome unknown. Check transcript before retrying.');
    expect(htmlIndeterminate).not.toContain('is-retry');
    expect(htmlIndeterminate).toContain('><span>Edit</span></button>');

    const htmlFifoBlocked = renderToStaticMarkup(
      createElement(I18nProvider, { locale: 'en', setLocale: () => {} },
        createElement(AgentHubComposer, {
          session: baseSession,
          runnerLabel: 'pc-queue-1',
          isMobile: false,
          isEn: true,
          isRemoteRunning: true,
          cmdBusy: false,
          browserOnline: true,
          canDeliverNow: false,
          queueLength: 2,
          queuedState: 'failed',
          queuedError: 'runner_offline',
          queueHeadPaused: true,
          retryDisabledReason: 'Wait for the current turn to finish before retrying so queued order is preserved.',
          queueIndex: 0,
          promptDraft: '',
          queuedPrompt: 'First item',
          attachments: [],
          setAttachments: () => {},
          onPromptDraftChange: () => {},
          onSubmitPrompt: async () => {},
          onInterrupt: () => {},
          onRetryQueued: () => {},
          onFlushQueuedNow: () => {},
          onEditQueued: () => {},
          onCancelQueued: () => {},
        }),
      ),
    );
    expect(htmlFifoBlocked).toMatch(/<button[^>]*disabled=""[^>]*title="Wait for the current turn to finish before retrying so queued order is preserved\."[^>]*class="remote-card-mini-copy is-retry"/);
  });
});

describe('AgentHubComposerDock behavioral retry, edit draftRef sync, and Cmd+Enter parity', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    vi.resetModules();
  });

  async function renderDockWithHooks(props: AgentHubComposerDockProps) {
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
      requestAnimationFrame: (cb: () => void) => { cb(); return 0; },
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
        useEffect: (fn: () => void) => { effects.push(fn); },
        useLayoutEffect: (fn: () => void) => { effects.push(fn); },
        useCallback: <T,>(fn: T) => fn,
        useMemo: <T,>(fn: () => T) => fn(),
        useSyncExternalStore: <T,>(_subscribe: unknown, getSnapshot: () => T) => getSnapshot(),
        useId: () => 'test-id',
      };
    });

    const dockMod = await import('../src/components/AgentHubComposerDock');
    const composerMod = await import('../src/components/AgentHubComposer');
    const DockFn = (dockMod.AgentHubComposerDock as unknown as { type: (p: AgentHubComposerDockProps) => ReactElement }).type;
    const ComposerFn = (composerMod.AgentHubComposer as unknown as { type: (p: AgentHubComposerProps) => ReactElement }).type;

    const renderDock = (overrideProps = props) => {
      stateIdx = 0;
      refIdx = 0;
      effects.length = 0;
      const tree = DockFn(overrideProps);
      for (const fn of effects) fn();
      const composerEl = findElement(tree, (el) => el.type === composerMod.AgentHubComposer);
      return { tree, composerProps: composerEl!.props as unknown as AgentHubComposerProps };
    };

    return { renderDock, ComposerFn, states, refs };
  }

  it('updates draftRef.current synchronously during handleEditQueued and merges attachments', async () => {
    const attachment = makeAttachment('diff.patch');
    const storedDrafts = new Map<string, string>();
    const storage = {
      getItem: (k: string) => storedDrafts.get(k) ?? null,
      setItem: (k: string, v: string) => { storedDrafts.set(k, v); },
      removeItem: (k: string) => { storedDrafts.delete(k); },
    };
    vi.stubGlobal('localStorage', storage);

    const draftHandoffRef = { current: null as null | { flush: () => void; markMigrated: () => void } };
    let stagedAttachments = [makeAttachment('existing.txt')];
    const props = createDockProps({ draftHandoffRef });
    props.agentHub.queue.items = [
      { id: 'q-fail', state: 'failed', error: 'runner_offline', command: { text: 'Retry me', attachments: [attachment] } },
    ];
    props.agentHub.queue.setAttachments = vi.fn((updater) => {
      stagedAttachments = typeof updater === 'function' ? updater(stagedAttachments) : updater;
    });

    const { renderDock, states, refs } = await renderDockWithHooks(props);
    (globalThis as unknown as { window: Record<string, unknown> }).window.localStorage = storage;
    states[0] = 'Existing draft';
    const { composerProps } = renderDock(props);

    expect(composerProps.queuedError).toBe('runner_offline');
    expect(composerProps.queueHeadPaused).toBe(true);

    await composerProps.onEditQueued();

    // Verify synchronous draftRef update BEFORE any React re-render
    expect(refs[0]?.current).toBe('Existing draft\nRetry me');
    storedDrafts.clear();
    draftHandoffRef.current?.flush();
    expect(states[0]).toBe('Existing draft\nRetry me');
    expect(Array.from(storedDrafts.values()).some(v => v.includes('Existing draft\\nRetry me') || v.includes('Existing draft\nRetry me'))).toBe(true);
    expect(stagedAttachments.map(a => a.name)).toEqual(['existing.txt', 'diff.patch']);
  });

  it('retries failed item via direct dispatch when canDeliverNow, or re-enqueues when busy, and rolls back to draft on second-step failure', async () => {
    const attachment = makeAttachment('build.log');
    let stagedAttachments: ReturnType<typeof makeAttachment>[] = [];
    const onDispatchPayload = vi.fn(async () => true);
    const props = createDockProps({ canDeliverNow: true, onDispatchPayload });
    props.agentHub.queue.items = [
      {
        id: 'q-retry-1',
        state: 'failed',
        error: 'runner_offline',
        command: { text: 'Run tests', attachments: [attachment], model: 'gpt-5.4', effort: 'high', permission_mode: 'acceptEdits' },
      },
    ];
    props.agentHub.queue.setAttachments = vi.fn((updater) => {
      stagedAttachments = typeof updater === 'function' ? updater(stagedAttachments) : updater;
    });

    const { renderDock, states } = await renderDockWithHooks(props);
    const first = renderDock(props);
    await first.composerProps.onRetryQueued?.();

    expect(props.agentHub.queue.remove).toHaveBeenCalledWith('q-retry-1');
    expect(onDispatchPayload).toHaveBeenCalledWith(
      { prompt: 'Run tests', attachments: [attachment], model: 'gpt-5.4', effort: 'high', permissionMode: 'auto' },
      false,
    );
    expect(props.agentHub.queue.enqueue).not.toHaveBeenCalled();
    expect(states[0]).toBe('');

    // Re-enqueue path when cannot deliver directly
    const busyProps = createDockProps({ canDeliverNow: false, canSteer: false, canEnqueuePrompt: true });
    busyProps.agentHub.queue.items = [
      { id: 'q-retry-2', state: 'failed', error: 'turn_changed', command: { text: 'Queued again' } },
    ];
    const second = renderDock(busyProps);
    await second.composerProps.onRetryQueued?.();
    expect(busyProps.agentHub.queue.remove).toHaveBeenCalledWith('q-retry-2');
    expect(busyProps.agentHub.queue.enqueue).toHaveBeenCalledWith({ prompt: 'Queued again', attachments: undefined });

    // Rollback path when second-step dispatch fails after remove
    const failingDispatch = vi.fn(async () => false);
    const rollbackProps = createDockProps({ canDeliverNow: true, onDispatchPayload: failingDispatch });
    rollbackProps.agentHub.queue.items = [
      { id: 'q-retry-3', state: 'failed', error: 'runner_offline', command: { text: 'Do not lose me', attachments: [attachment] } },
    ];
    rollbackProps.agentHub.queue.setAttachments = vi.fn((updater) => {
      stagedAttachments = typeof updater === 'function' ? updater(stagedAttachments) : updater;
    });
    states[0] = 'Current draft';
    const third = renderDock(rollbackProps);
    await third.composerProps.onRetryQueued?.();

    expect(rollbackProps.agentHub.queue.remove).toHaveBeenCalledWith('q-retry-3');
    expect(failingDispatch).toHaveBeenCalledTimes(1);
    expect(states[0]).toBe('Current draft\nDo not lose me');
    expect(stagedAttachments.map(a => a.name)).toEqual(['build.log']);
    expect(rollbackProps.agentHub.pushToast).toHaveBeenCalledWith('Retry failed. Restored message to the composer draft.');
  });

  it('supports Cmd+Enter (metaKey) with the same submit(alternate) parity as Ctrl+Enter', async () => {
    const onSubmitPrompt = vi.fn(async () => {});
    const props = createDockProps();
    const { ComposerFn } = await renderDockWithHooks(props);

    const tree = ComposerFn({
      session: baseSession,
      runnerLabel: 'pc-queue-1',
      isMobile: true,
      isEn: true,
      isRemoteRunning: true,
      cmdBusy: false,
      browserOnline: true,
      canDeliverNow: false,
      canSteer: true,
      runningSend: 'queue',
      promptDraft: 'Ship fix',
      queuedPrompt: '',
      attachments: [],
      setAttachments: () => {},
      onPromptDraftChange: () => {},
      onSubmitPrompt,
      onInterrupt: () => {},
      onFlushQueuedNow: () => {},
      onEditQueued: () => {},
      onCancelQueued: () => {},
    });

    const textarea = findElement(tree, (el) => el.type === 'textarea');
    expect(textarea).not.toBeNull();
    const onKeyDown = textarea!.props.onKeyDown as (ev: Record<string, unknown>) => void;
    const preventDefault = vi.fn();

    onKeyDown({
      key: 'Enter',
      metaKey: true,
      ctrlKey: false,
      shiftKey: false,
      altKey: false,
      repeat: false,
      nativeEvent: { isComposing: false, keyCode: 13 },
      preventDefault,
    });

    expect(preventDefault).toHaveBeenCalledTimes(1);
    expect(onSubmitPrompt).toHaveBeenCalledWith(
      expect.objectContaining({ prompt: 'Ship fix' }),
      false, // alternate=true flips runningSend='queue' to immediate steer (queueIntent=false)
    );
  });

  it('isolates failed-retry rollback to capturedScopeKey when switching sessions mid-flight', async () => {
    const attachment = makeAttachment('old-session.log');
    const storedDrafts = new Map<string, string>();
    const storage = {
      getItem: (k: string) => storedDrafts.get(k) ?? null,
      setItem: (k: string, v: string) => { storedDrafts.set(k, v); },
      removeItem: (k: string) => { storedDrafts.delete(k); },
    };
    vi.stubGlobal('localStorage', storage);

    let resolveDispatch!: (ok: boolean) => void;
    const onDispatchPayload = vi.fn(() => new Promise<boolean>((resolve) => { resolveDispatch = resolve; }));
    const setAttachments = vi.fn();
    const propsA = createDockProps({
      sessionScopeKey: 'ah:pc-queue-1::session-A',
      canDeliverNow: true,
      onDispatchPayload,
    });
    propsA.agentHub.queue.items = [
      { id: 'q-race-1', state: 'failed', error: 'runner_offline', command: { text: 'Original A text', attachments: [attachment] } },
    ];
    propsA.agentHub.queue.setAttachments = setAttachments;

    const { renderDock, states } = await renderDockWithHooks(propsA);
    (globalThis as unknown as { window: Record<string, unknown> }).window.localStorage = storage;
    const first = renderDock(propsA);

    const retryPromise = first.composerProps.onRetryQueued?.();
    await Promise.resolve();
    await Promise.resolve();

    // User switches to session B while onDispatchPayload is still in flight
    states[0] = 'Session B active draft';
    renderDock({ ...propsA, sessionScopeKey: 'ah:pc-queue-1::session-B' });

    resolveDispatch(false);
    await retryPromise;

    // Session B active draft must NOT be polluted; attachments restore strictly to original session target
    expect(states[0]).toBe('Session B active draft');
    expect(setAttachments).toHaveBeenCalledTimes(1);
    const [restoreAttachments, targetOverride] = setAttachments.mock.calls[0]!;
    expect(targetOverride).toEqual({ runnerId: propsA.session.runnerId, hubSessionId: propsA.session.hubSessionId });
    expect((restoreAttachments as (prev: unknown[]) => unknown[])([])).toEqual([attachment]);
    expect(propsA.agentHub.pushToast).not.toHaveBeenCalled();

    // Original A text must be persisted only to session-A's storage entry
    const rawDraftMap = storedDrafts.get('osmat.v25.session-drafts') ?? '{}';
    const parsed = JSON.parse(rawDraftMap) as Record<string, string>;
    expect(parsed['ah:pc-queue-1::session-A']).toBe('Original A text');
    expect(parsed['ah:pc-queue-1::session-B']).toBeUndefined();
  });

  it('blocks one-click retry when FIFO order would be disrupted or error is indeterminate', async () => {
    const fifoProps = createDockProps({ canDeliverNow: false, canSteer: false, canEnqueuePrompt: true });
    fifoProps.agentHub.queue.items = [
      { id: 'q-a', state: 'failed', error: 'runner_offline', command: { text: 'First A' } },
      { id: 'q-b', state: 'waiting', command: { text: 'Second B' } },
    ];

    const { renderDock } = await renderDockWithHooks(fifoProps);
    const fifoRender = renderDock(fifoProps);
    expect(fifoRender.composerProps.retryDisabledReason).toBeTruthy();

    await fifoRender.composerProps.onRetryQueued?.();
    expect(fifoProps.agentHub.queue.remove).not.toHaveBeenCalled();
    expect(fifoProps.agentHub.queue.enqueue).not.toHaveBeenCalled();
    expect(fifoProps.agentHub.pushToast).toHaveBeenCalledWith(fifoRender.composerProps.retryDisabledReason);

    // Indeterminate error must also block blind one-click retry even when canDeliverNow is true
    const indetProps = createDockProps({ canDeliverNow: true });
    indetProps.agentHub.queue.items = [
      { id: 'q-indet', state: 'failed', error: 'indeterminate', command: { text: 'Unknown outcome' } },
    ];
    const indetRender = renderDock(indetProps);
    await indetRender.composerProps.onRetryQueued?.();
    expect(indetProps.agentHub.queue.remove).not.toHaveBeenCalled();
    expect(indetProps.onDispatchPayload).not.toHaveBeenCalled();
    expect(indetProps.agentHub.queue.enqueue).not.toHaveBeenCalled();
    expect(indetProps.agentHub.pushToast).toHaveBeenCalledWith(
      'Delivery outcome unknown. Check transcript before retrying.',
    );
  });

  function resolveQueuedControlView(overrides: Partial<CodexControlViewInput> = {}) {
    return resolveCodexControlView({
      session: baseSession,
      runner: null,
      sessions: [baseSession],
      controlPhase: 'controlled',
      browserOnline: true,
      fromCache: false,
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

  it('wires real resolveCodexControlView(hasQueued: true) to unblock idle queue-head retry for 2-item and 1-item queues while keeping new submits enqueued', async () => {
    const control = resolveQueuedControlView();
    expect(control.canDeliverNow).toBe(false);
    expect(control.retryBlocked).toBe(false);
    expect(control.canEnqueuePrompt).toBe(true);

    // 2-item paused queue on idle session: head retries directly, queued[1] stays intact, new submit enqueues
    const onDispatch2 = vi.fn(async () => true);
    const props2 = createDockProps({
      canDeliverNow: control.canDeliverNow,
      canRetryQueueHeadNow: !control.retryBlocked,
      canEnqueuePrompt: control.canEnqueuePrompt,
      desktopOccupied: control.desktopOccupied,
      writeBlockedReason: control.writeBlockedReason,
      onDispatchPayload: onDispatch2,
    });
    props2.agentHub.queue.items = [
      { id: 'q-head', state: 'failed', error: 'runner_offline', command: { text: 'Head prompt' } },
      { id: 'q-second', state: 'waiting', command: { text: 'Second waiting prompt' } },
    ];

    const { renderDock } = await renderDockWithHooks(props2);
    const rendered2 = renderDock(props2);
    expect(rendered2.composerProps.retryDisabledReason).toBeUndefined();

    await rendered2.composerProps.onRetryQueued?.();
    expect(props2.agentHub.queue.remove).toHaveBeenCalledWith('q-head');
    expect(onDispatch2).toHaveBeenCalledTimes(1);
    expect(onDispatch2).toHaveBeenCalledWith({ prompt: 'Head prompt', attachments: undefined }, false);
    expect(props2.agentHub.queue.enqueue).not.toHaveBeenCalled();

    // New composer submission while items remain queued must still enqueue behind waiting items
    await rendered2.composerProps.onSubmitPrompt({ prompt: 'Third follow-up' }, true);
    expect(props2.agentHub.queue.enqueue).toHaveBeenCalledTimes(1);
    expect(props2.agentHub.queue.enqueue).toHaveBeenCalledWith({ prompt: 'Third follow-up' });
    expect(onDispatch2).toHaveBeenCalledTimes(1);

    // 1-item paused queue on idle session: direct single-write dispatch (no remove+enqueue fallback)
    const onDispatch1 = vi.fn(async () => true);
    const props1 = createDockProps({
      canDeliverNow: control.canDeliverNow,
      canRetryQueueHeadNow: !control.retryBlocked,
      canEnqueuePrompt: control.canEnqueuePrompt,
      onDispatchPayload: onDispatch1,
    });
    props1.agentHub.queue.items = [
      { id: 'q-only', state: 'failed', error: 'runner_offline', command: { text: 'Only head prompt' } },
    ];
    const rendered1 = renderDock(props1);
    expect(rendered1.composerProps.retryDisabledReason).toBeUndefined();
    await rendered1.composerProps.onRetryQueued?.();
    expect(props1.agentHub.queue.remove).toHaveBeenCalledWith('q-only');
    expect(onDispatch1).toHaveBeenCalledTimes(1);
    expect(props1.agentHub.queue.enqueue).not.toHaveBeenCalled();

    // Deterministic 30-run verification: 0 deadlocks on idle 2-item queue head
    for (let i = 0; i < 30; i += 1) {
      const dispatch = vi.fn(async () => true);
      const runProps = createDockProps({
        canDeliverNow: control.canDeliverNow,
        canRetryQueueHeadNow: !control.retryBlocked,
        canEnqueuePrompt: control.canEnqueuePrompt,
        onDispatchPayload: dispatch,
      });
      runProps.agentHub.queue.items = [
        { id: `q-h-${i}`, state: 'failed', error: 'runner_offline', command: { text: `Head ${i}` } },
        { id: `q-t-${i}`, state: 'waiting', command: { text: `Tail ${i}` } },
      ];
      const view = renderDock(runProps);
      expect(view.composerProps.retryDisabledReason).toBeUndefined();
      await view.composerProps.onRetryQueued?.();
      expect(dispatch).toHaveBeenCalledTimes(1);
      expect(runProps.agentHub.queue.enqueue).not.toHaveBeenCalled();
    }
  });

  it('blocks non-head queued[1] on idle sessions and preserves blocking tooltips when session is running, waiting, offline, or desktop occupied', async () => {
    const idleControl = resolveQueuedControlView();
    const nonHeadProps = createDockProps({
      canDeliverNow: idleControl.canDeliverNow,
      canRetryQueueHeadNow: !idleControl.retryBlocked,
      canEnqueuePrompt: idleControl.canEnqueuePrompt,
    });
    nonHeadProps.agentHub.queue.items = [
      { id: 'q-1', state: 'waiting', command: { text: 'First item' } },
      { id: 'q-2', state: 'failed', error: 'runner_offline', command: { text: 'Second failed item' } },
    ];

    const { renderDock } = await renderDockWithHooks(nonHeadProps);
    const initial = renderDock(nonHeadProps);
    initial.composerProps.onQueueIndexChange?.(1);
    const secondView = renderDock(nonHeadProps);

    expect(secondView.composerProps.queueIndex).toBe(1);
    expect(secondView.composerProps.retryDisabledReason).toBe(
      'Retry or clear earlier queued messages first so queued order is preserved.',
    );
    await secondView.composerProps.onRetryQueued?.();
    expect(nonHeadProps.agentHub.queue.remove).not.toHaveBeenCalled();
    expect(nonHeadProps.onDispatchPayload).not.toHaveBeenCalled();
    expect(nonHeadProps.agentHub.queue.enqueue).not.toHaveBeenCalled();
    expect(nonHeadProps.agentHub.pushToast).toHaveBeenCalledWith(secondView.composerProps.retryDisabledReason);

    const blockedScenarios: Array<{ label: string; input: Partial<CodexControlViewInput> }> = [
      { label: 'running', input: { isRemoteRunning: true } },
      { label: 'awaiting approval', input: { waiting: true } },
      { label: 'offline', input: { browserOnline: false } },
      {
        label: 'desktop occupied',
        input: { session: { ...baseSession, controlConnected: false, desktopActive: true } },
      },
    ];
    for (const scenario of blockedScenarios) {
      const blockedControl = resolveQueuedControlView(scenario.input);
      expect(blockedControl.retryBlocked, scenario.label).toBe(true);
      const blockedProps = createDockProps({
        session: scenario.input.session ?? baseSession,
        browserOnline: scenario.input.browserOnline ?? true,
        isRemoteRunning: scenario.input.isRemoteRunning ?? false,
        canDeliverNow: blockedControl.canDeliverNow,
        canRetryQueueHeadNow: !blockedControl.retryBlocked,
        canEnqueuePrompt: blockedControl.canEnqueuePrompt,
        desktopOccupied: blockedControl.desktopOccupied,
        writeBlockedReason: blockedControl.writeBlockedReason,
      });
      blockedProps.agentHub.queue.items = [
        { id: 'q-head-blocked', state: 'failed', error: 'runner_offline', command: { text: 'Blocked head' } },
        { id: 'q-tail-blocked', state: 'waiting', command: { text: 'Blocked tail' } },
      ];
      const view = renderDock(blockedProps);
      view.composerProps.onQueueIndexChange?.(0);
      const headView = renderDock(blockedProps);
      expect(headView.composerProps.retryDisabledReason, scenario.label).toBeTruthy();
      await headView.composerProps.onRetryQueued?.();
      expect(blockedProps.agentHub.queue.remove, scenario.label).not.toHaveBeenCalled();
      expect(blockedProps.onDispatchPayload, scenario.label).not.toHaveBeenCalled();
    }
  });
});
