/**
 * Behavioral regression suite for AgentHubComposer turn-transition submission guard
 * and placeholder copy alignment (`agenthub-composer-transition-and-placeholder.test.ts`).
 * Author: Tanner
 */
import { createElement, type FormEvent, type ReactElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import {
  AgentHubComposer,
  type AgentHubComposerProps,
} from '../src/components/AgentHubComposer';
import { MESSAGES } from '../src/i18n/messages';
import type { RemoteRunnerInfo, RemoteSessionInfo } from '../src/lib/agenthubRemoteClient';
import { resolveCodexControlView, type CodexControlViewInput } from '../src/lib/codexControlView';

const baseSession: RemoteSessionInfo = {
  runnerId: 'pc-1',
  hubSessionId: 'hub-1',
  hostGeneration: 'gen-1',
  title: 'Review',
  agent: 'codex',
  workspacePath: 'ws-test-0123456789abcdef',
  providerSessionId: '01234567-1234-4321-9123-123456789abc',
  online: true,
  executionState: 'idle',
  controlConnected: true,
  currentTurnId: null,
};

const baseRunner: RemoteRunnerInfo = {
  id: 'pc-1',
  online: true,
  hostGeneration: 'gen-1',
  candidates: [],
  workspaces: [baseSession.workspacePath],
  workspaceLabels: {},
  remoteFsSupported: true,
};

function findElement(
  node: ReactNode,
  predicate: (el: ReactElement<Record<string, unknown>>) => boolean,
): ReactElement<Record<string, unknown>> | null {
  if (!node || typeof node !== 'object') return null;
  if (Array.isArray(node)) {
    for (const child of node) {
      const found = findElement(child, predicate);
      if (found) return found;
    }
    return null;
  }
  const el = node as ReactElement<Record<string, unknown>>;
  if (predicate(el)) return el;
  const props = el.props ?? {};
  for (const key of Object.keys(props)) {
    const val = props[key];
    if (key === 'children' || (val && typeof val === 'object')) {
      const found = findElement(val as ReactNode, predicate);
      if (found) return found;
    }
  }
  return null;
}

function renderComposer(overrides: Partial<AgentHubComposerProps> = {}) {
  const onSubmitPrompt = vi.fn(async () => {});
  const onToast = vi.fn();
  const props: AgentHubComposerProps = {
    session: baseSession,
    runnerLabel: 'pc-1',
    isMobile: false,
    isEn: true,
    isRemoteRunning: false,
    cmdBusy: false,
    controlPending: false,
    browserOnline: true,
    desktopOccupied: false,
    canDeliverNow: true,
    canEnqueuePrompt: true,
    writeBlockedReason: '',
    canSteer: false,
    promptDraft: 'Check status',
    queuedPrompt: '',
    attachments: [],
    setAttachments: vi.fn(),
    onPromptDraftChange: vi.fn(),
    onSubmitPrompt,
    onInterrupt: vi.fn(),
    onFlushQueuedNow: vi.fn(),
    onEditQueued: vi.fn(),
    onCancelQueued: vi.fn(),
    onToast,
    ...overrides,
  };
  const RawComposer = (AgentHubComposer as unknown as { type: (p: AgentHubComposerProps) => ReactNode }).type;
  let tree: ReactNode = null;
  function Probe() {
    tree = RawComposer(props);
    return tree;
  }
  const html = renderToStaticMarkup(createElement(Probe));
  const textarea = findElement(tree, (el) => el.type === 'textarea');
  const form = findElement(tree, (el) => el.type === 'form');
  return { html, tree, textarea: textarea!, form: form!, onSubmitPrompt, onToast };
}

function makeKeyEvent(overrides: Record<string, unknown> = {}) {
  return {
    key: 'Enter',
    shiftKey: false,
    altKey: false,
    ctrlKey: false,
    metaKey: false,
    repeat: false,
    timeStamp: 100,
    preventDefault: vi.fn(),
    nativeEvent: { isComposing: false },
    ...overrides,
  };
}

function makeControlView(overrides: Partial<CodexControlViewInput> = {}) {
  const session = overrides.session ?? baseSession;
  return resolveCodexControlView({
    session,
    runner: baseRunner,
    sessions: [session],
    controlPhase: 'controlled',
    browserOnline: true,
    fromCache: false,
    isEn: true,
    waiting: false,
    isRemoteRunning: false,
    releasing: false,
    hasQueued: false,
    hasPendingOptimisticPrompt: false,
    cmdBusy: false,
    controlPending: false,
    controlNotice: '',
    controlReleased: false,
    ...overrides,
  });
}

describe('AgentHubComposer turnTransition submission guards', () => {
  it.each(['starting', 'stopping'] as const)(
    'blocks Enter, Ctrl+Enter, Cmd+Enter, and form submit during turnTransition=%s without stray newlines or false toasts',
    (turnTransition) => {
      const { textarea, form, onSubmitPrompt, onToast } = renderComposer({ turnTransition });
      const onKeyDown = textarea.props.onKeyDown as (e: unknown) => void;
      const onSubmit = form.props.onSubmit as (e: FormEvent<HTMLFormElement>) => void;

      const enterEv = makeKeyEvent();
      onKeyDown(enterEv);
      expect(enterEv.preventDefault).toHaveBeenCalledTimes(1);

      const ctrlEnterEv = makeKeyEvent({ ctrlKey: true });
      onKeyDown(ctrlEnterEv);
      expect(ctrlEnterEv.preventDefault).toHaveBeenCalledTimes(1);

      const cmdEnterEv = makeKeyEvent({ metaKey: true });
      onKeyDown(cmdEnterEv);
      expect(cmdEnterEv.preventDefault).toHaveBeenCalledTimes(1);

      const formEv = { preventDefault: vi.fn() } as unknown as FormEvent<HTMLFormElement>;
      onSubmit(formEv);
      expect(formEv.preventDefault).toHaveBeenCalledTimes(1);

      expect(onSubmitPrompt).not.toHaveBeenCalled();
      expect(onToast).not.toHaveBeenCalled();
    },
  );

  it('preserves Shift+Enter newline insertion during turnTransition and idle states', () => {
    for (const turnTransition of ['starting', 'stopping', undefined] as const) {
      const { textarea, onSubmitPrompt } = renderComposer({ turnTransition });
      const onKeyDown = textarea.props.onKeyDown as (e: unknown) => void;

      const shiftEnterEv = makeKeyEvent({ shiftKey: true });
      onKeyDown(shiftEnterEv);
      expect(shiftEnterEv.preventDefault).not.toHaveBeenCalled();
      expect(onSubmitPrompt).not.toHaveBeenCalled();
    }
  });

  it('preserves IME composition guard and recovery when not transitioning', () => {
    const { textarea, onSubmitPrompt } = renderComposer({ turnTransition: undefined });
    const onCompositionStart = textarea.props.onCompositionStart as () => void;
    const onBlur = textarea.props.onBlur as () => void;
    const onKeyDown = textarea.props.onKeyDown as (e: unknown) => void;

    onCompositionStart();
    const enterDuringIme = makeKeyEvent({ timeStamp: 100 });
    onKeyDown(enterDuringIme);
    expect(enterDuringIme.preventDefault).not.toHaveBeenCalled();
    expect(onSubmitPrompt).not.toHaveBeenCalled();

    onBlur();
    const enterAfterBlur = makeKeyEvent({ timeStamp: 120 });
    onKeyDown(enterAfterBlur);
    expect(enterAfterBlur.preventDefault).toHaveBeenCalledTimes(1);
    expect(onSubmitPrompt).toHaveBeenCalledTimes(1);
  });

  it('preserves mobile touch form submit when idle while blocking form and Mod+Enter submit during turnTransition', () => {
    const idleMobile = renderComposer({ isMobile: true, turnTransition: undefined });
    const idleKeyDown = idleMobile.textarea.props.onKeyDown as (e: unknown) => void;
    const idleFormSubmit = idleMobile.form.props.onSubmit as (e: FormEvent<HTMLFormElement>) => void;

    const mobilePlainEnter = makeKeyEvent();
    idleKeyDown(mobilePlainEnter);
    expect(mobilePlainEnter.preventDefault).not.toHaveBeenCalled();
    expect(idleMobile.onSubmitPrompt).not.toHaveBeenCalled();

    idleFormSubmit({ preventDefault: vi.fn() } as unknown as FormEvent<HTMLFormElement>);
    expect(idleMobile.onSubmitPrompt).toHaveBeenCalledTimes(1);

    const startingMobile = renderComposer({ isMobile: true, turnTransition: 'starting' });
    const startingKeyDown = startingMobile.textarea.props.onKeyDown as (e: unknown) => void;
    const startingFormSubmit = startingMobile.form.props.onSubmit as (e: FormEvent<HTMLFormElement>) => void;

    const mobileCmdEnter = makeKeyEvent({ metaKey: true });
    startingKeyDown(mobileCmdEnter);
    expect(mobileCmdEnter.preventDefault).toHaveBeenCalledTimes(1);

    startingFormSubmit({ preventDefault: vi.fn() } as unknown as FormEvent<HTMLFormElement>);
    expect(startingMobile.onSubmitPrompt).not.toHaveBeenCalled();
    expect(startingMobile.onToast).not.toHaveBeenCalled();
  });
});

describe('AgentHubComposer placeholder copy alignment', () => {
  it('renders remoteQueuePlaceholder during awaiting_permission and awaiting_question waits', () => {
    for (const executionState of ['awaiting_permission', 'awaiting_question'] as const) {
      for (const isEn of [true, false]) {
        const session: RemoteSessionInfo = { ...baseSession, executionState };
        const view = makeControlView({ session, waiting: true, isRemoteRunning: false, isEn });
        expect(view.canDeliverNow).toBe(false);
        expect(view.canEnqueuePrompt).toBe(true);

        const { textarea } = renderComposer({
          session,
          isEn,
          isRemoteRunning: false,
          canDeliverNow: view.canDeliverNow,
          canEnqueuePrompt: view.canEnqueuePrompt,
          desktopOccupied: view.desktopOccupied,
          writeBlockedReason: view.writeBlockedReason,
        });
        expect(textarea.props.placeholder).toBe(MESSAGES[isEn ? 'en' : 'zh'].remoteQueuePlaceholder);
      }
    }
  });

  it('renders writeBlockedReason for controlPending, releasing_control, and desktopOccupied states', () => {
    // controlPending
    const pendingView = makeControlView({ controlPending: true, isEn: true });
    const pending = renderComposer({
      controlPending: true,
      canDeliverNow: pendingView.canDeliverNow,
      canEnqueuePrompt: pendingView.canEnqueuePrompt,
      desktopOccupied: pendingView.desktopOccupied,
      writeBlockedReason: pendingView.writeBlockedReason,
    });
    expect(pendingView.writeBlockedReason).not.toBe('');
    expect(pending.textarea.props.placeholder).toBe(pendingView.writeBlockedReason);

    // releasing_control
    const releasingSession: RemoteSessionInfo = { ...baseSession, executionState: 'releasing_control' };
    const releasingView = makeControlView({ session: releasingSession, releasing: true, isEn: true });
    const releasing = renderComposer({
      session: releasingSession,
      canDeliverNow: releasingView.canDeliverNow,
      canEnqueuePrompt: releasingView.canEnqueuePrompt,
      desktopOccupied: releasingView.desktopOccupied,
      writeBlockedReason: releasingView.writeBlockedReason,
    });
    expect(releasingView.writeBlockedReason).not.toBe('');
    expect(releasing.textarea.props.placeholder).toBe(releasingView.writeBlockedReason);

    // desktopOccupied
    const occupiedSession: RemoteSessionInfo = {
      ...baseSession,
      controlConnected: false,
      desktopActive: true,
    };
    const occupiedView = makeControlView({ session: occupiedSession, controlPhase: 'readonly', isEn: true });
    const occupied = renderComposer({
      session: occupiedSession,
      canDeliverNow: occupiedView.canDeliverNow,
      canEnqueuePrompt: occupiedView.canEnqueuePrompt,
      desktopOccupied: occupiedView.desktopOccupied,
      writeBlockedReason: occupiedView.writeBlockedReason,
    });
    expect(occupiedView.desktopOccupied).toBe(true);
    expect(occupied.textarea.props.placeholder).toBe(occupiedView.writeBlockedReason);
  });

  it('keeps offline placeholder ahead of queue-only fallback when browser or session is offline', () => {
    const browserOff = renderComposer({
      browserOnline: false,
      isRemoteRunning: false,
      canDeliverNow: false,
      canEnqueuePrompt: true,
    });
    expect(browserOff.textarea.props.placeholder).toBe(MESSAGES.en.remoteOfflinePlaceholder);

    const sessionOff = renderComposer({
      session: { ...baseSession, online: false },
      browserOnline: true,
      isRemoteRunning: false,
      canDeliverNow: false,
      canEnqueuePrompt: true,
    });
    expect(sessionOff.textarea.props.placeholder).toBe(MESSAGES.en.remoteOfflinePlaceholder);
  });

  it('preserves running-steer, running-queue, and idle placeholders', () => {
    const runningSteer = renderComposer({
      isRemoteRunning: true,
      canSteer: true,
      runningSend: 'steer',
      canDeliverNow: false,
      canEnqueuePrompt: true,
    });
    expect(runningSteer.textarea.props.placeholder).toBe(MESSAGES.en.remoteSteerPlaceholder);

    const runningQueueByMode = renderComposer({
      isRemoteRunning: true,
      canSteer: true,
      runningSend: 'queue',
      canDeliverNow: false,
      canEnqueuePrompt: true,
    });
    expect(runningQueueByMode.textarea.props.placeholder).toBe(MESSAGES.en.remoteQueuePlaceholder);

    const runningQueueNoSteer = renderComposer({
      isRemoteRunning: true,
      canSteer: false,
      runningSend: 'steer',
      canDeliverNow: false,
      canEnqueuePrompt: true,
    });
    expect(runningQueueNoSteer.textarea.props.placeholder).toBe(MESSAGES.en.remoteQueuePlaceholder);

    const idle = renderComposer({
      isRemoteRunning: false,
      canDeliverNow: true,
      canEnqueuePrompt: true,
    });
    expect(idle.textarea.props.placeholder).toBe(MESSAGES.en.composerPlaceholder);
  });
});
