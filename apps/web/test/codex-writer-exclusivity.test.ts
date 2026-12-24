/**
 * Standalone regression suite for Codex single-writer exclusivity gating (`codex-writer-exclusivity.test.ts`).
 * Covers:
 * 1. Read-only / desktop-occupied Codex sessions forbid all remote write requests (direct send, queue enqueue, approvals)
 *    while preserving editable draft text and surfacing clear blocked feedback.
 * 2. Image thumbnail previews and non-image attachment chips (including empty-MIME inference & removal) remain usable
 *    while read-only / desktop-occupied.
 * 3. Releasing control blocks writes until release finishes, after which composer dispatch, approval, and takeover recover.
 * Author: Tanner
 */
import { createElement, type FormEvent, type ReactElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AgentHubApprovalCard } from '../src/components/AgentHubApprovalCard';
import {
  AgentHubComposer,
  readFileAsRemoteAttachment,
  type AgentHubComposerProps,
  type AgentHubComposerSubmitPayload,
  type RemoteAttachmentPayload,
} from '../src/components/AgentHubComposer';
import { AgentHubComposerDock, type AgentHubComposerDockProps } from '../src/components/AgentHubComposerDock';
import { RemoteMessageImages } from '../src/components/RemoteMessageImages';
import type { RemoteRunnerInfo, RemoteSessionInfo } from '../src/lib/agenthubRemoteClient';
import { resolveCodexControlView, type CodexControlViewInput } from '../src/lib/codexControlView';

const providerSessionId = '01234567-1234-4321-9123-123456789abc';
const baseSession: RemoteSessionInfo = {
  runnerId: 'pc',
  hubSessionId: 'hub',
  hostGeneration: 'g',
  title: 'Review',
  agent: 'codex',
  workspacePath: 'ws-test-0123456789abcdef',
  providerSessionId,
  online: true,
  executionState: 'idle',
  controlConnected: false,
  currentTurnId: null,
};
const baseCandidate = {
  provider: 'codex',
  providerSessionId,
  executionState: 'idle',
  desktopActive: false,
  workspacePath: baseSession.workspacePath,
  title: baseSession.title,
};
const baseRunner: RemoteRunnerInfo = {
  id: 'pc',
  online: true,
  hostGeneration: 'g',
  candidates: [baseCandidate],
  workspaces: [baseSession.workspacePath],
  workspaceLabels: {},
  remoteFsSupported: true,
};

function makeControlInput(overrides: Partial<CodexControlViewInput> = {}): CodexControlViewInput {
  const session = overrides.session ?? baseSession;
  return {
    session,
    runner: baseRunner,
    sessions: [session],
    controlPhase: 'readonly',
    browserOnline: true,
    fromCache: false,
    isEn: false,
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
  };
}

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

function findAllElements(
  node: ReactNode,
  predicate: (el: ReactElement<Record<string, unknown>>) => boolean,
  acc: Array<ReactElement<Record<string, unknown>>> = [],
): Array<ReactElement<Record<string, unknown>>> {
  if (!node || typeof node !== 'object') return acc;
  if (Array.isArray(node)) {
    for (const child of node) findAllElements(child, predicate, acc);
    return acc;
  }
  const el = node as ReactElement<Record<string, unknown>>;
  if (predicate(el)) acc.push(el);
  const props = el.props ?? {};
  for (const key of Object.keys(props)) {
    const val = props[key];
    if (key === 'children' || (val && typeof val === 'object')) {
      findAllElements(val as ReactNode, predicate, acc);
    }
  }
  return acc;
}

function renderAndCapture<P extends object>(
  Component: { type?: (props: P) => ReactNode } | ((props: P) => ReactNode),
  props: P,
): { html: string; tree: ReactNode } {
  const fn = typeof Component === 'function' ? Component : Component.type!;
  let captured: ReactNode = null;
  const Probe = () => {
    captured = fn(props);
    return captured;
  };
  const html = renderToStaticMarkup(createElement(Probe));
  return { html, tree: captured };
}

class MockFileReader {
  result: string | ArrayBuffer | null = null;
  onload: (() => void) | null = null;
  onerror: (() => void) | null = null;

  readAsDataURL(file: Blob): void {
    void file.arrayBuffer().then(
      (buffer) => {
        const base64 = Buffer.from(buffer).toString('base64');
        this.result = `data:${file.type || 'application/octet-stream'};base64,${base64}`;
        this.onload?.();
      },
      () => { this.onerror?.(); },
    );
  }
}

function makeDockAgentHub(overrides: Record<string, unknown> = {}) {
  return {
    queue: {
      items: [],
      attachments: [],
      busy: false,
      enqueue: vi.fn(async () => true),
      remove: vi.fn(async () => true),
      steer: vi.fn(async () => true),
      setAttachments: vi.fn(),
    },
    activeItems: [],
    startingTurn: false,
    controlPhase: 'readonly',
    pushToast: vi.fn(),
    sendSessionCommand: vi.fn(async () => true),
    ...overrides,
  } as unknown as AgentHubComposerDockProps['agentHub'];
}

function makeApprovalAgentHub() {
  return {
    cmdBusy: false,
    browserOnline: true,
    resolvingIds: new Set<string>(),
    resolveApproval: vi.fn(async () => 'confirmed' as const),
    sendSessionCommand: vi.fn(async () => true),
    refreshSnapshot: vi.fn(async () => {}),
    refreshActiveHistory: vi.fn(async () => {}),
  };
}

describe('Codex single-writer exclusivity gate', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('forbids issuing any write requests while desktop-occupied readonly, preserving editable draft', async () => {
    const idleDesktopSession: RemoteSessionInfo = {
      ...baseSession,
      executionState: 'idle',
      controlConnected: false,
      desktopActive: true,
    };
    const idleDesktopRunner: RemoteRunnerInfo = {
      ...baseRunner,
      candidates: [{ ...baseCandidate, executionState: 'idle', desktopActive: true }],
    };
    const gateZh = resolveCodexControlView(makeControlInput({
      session: idleDesktopSession,
      runner: idleDesktopRunner,
      sessions: [idleDesktopSession],
    }));
    expect(gateZh).toMatchObject({
      desktopOccupied: true,
      canDeliverNow: false,
      canEnqueuePrompt: false,
      retryBlocked: true,
      canContinueStep: false,
      interventionsBlocked: true,
    });
    expect(gateZh.writeBlockedReason).toContain('Codex 桌面端');

    const onSubmitPrompt = vi.fn(async () => {});
    const onToast = vi.fn();
    const composerProps: AgentHubComposerProps = {
      session: idleDesktopSession,
      runnerLabel: 'demo-pc',
      isMobile: false,
      isEn: false,
      isRemoteRunning: false,
      cmdBusy: false,
      controlPending: false,
      browserOnline: true,
      desktopOccupied: gateZh.desktopOccupied,
      canDeliverNow: gateZh.canDeliverNow,
      canEnqueuePrompt: gateZh.canEnqueuePrompt,
      writeBlockedReason: gateZh.writeBlockedReason,
      promptDraft: '保留未发送的草稿',
      queuedPrompt: '',
      attachments: [],
      setAttachments: () => {},
      onPromptDraftChange: () => {},
      onSubmitPrompt,
      onInterrupt: () => {},
      onFlushQueuedNow: () => {},
      onEditQueued: () => {},
      onCancelQueued: () => {},
      onToast,
    };
    const { html: composerHtml, tree: composerTree } = renderAndCapture(AgentHubComposer, composerProps);
    expect(composerHtml).toContain('保留未发送的草稿');
    expect(composerHtml).not.toMatch(/<textarea[^>]*\sdisabled\b/);
    expect(composerHtml).toMatch(/<button[^>]*class="remote-send-btn"[^>]*disabled=""/);
    expect(composerHtml).toContain('Codex 桌面端');

    // Triggering form submit directly must NOT issue a write request and must surface the blocked reason.
    const formEl = findElement(composerTree, (el) => el.type === 'form');
    expect(formEl).not.toBeNull();
    const preventDefault = vi.fn();
    (formEl!.props.onSubmit as (e: FormEvent<HTMLFormElement>) => void)({ preventDefault } as unknown as FormEvent<HTMLFormElement>);
    expect(preventDefault).toHaveBeenCalledTimes(1);
    expect(onSubmitPrompt).not.toHaveBeenCalled();
    expect(onToast).toHaveBeenCalledWith(gateZh.writeBlockedReason);

    // Dock must block both direct dispatch and persistent queue enqueue when desktopOccupied.
    const dockHub = makeDockAgentHub();
    const onDispatchPayload = vi.fn(async () => true);
    const { html: dockHtml, tree: dockTree } = renderAndCapture(AgentHubComposerDock, {
      agentHub: dockHub,
      session: idleDesktopSession,
      sessionScopeKey: 'ah:pc::hub',
      runnerLabel: 'demo-pc',
      modelOptions: [],
      codexGoal: false,
      canSendGoalNow: false,
      isMobile: false,
      isEn: false,
      isRemoteRunning: false,
      cmdBusy: false,
      controlPending: false,
      browserOnline: true,
      desktopOccupied: gateZh.desktopOccupied,
      canDeliverNow: gateZh.canDeliverNow,
      canEnqueuePrompt: gateZh.canEnqueuePrompt,
      writeBlockedReason: gateZh.writeBlockedReason,
      canSteer: false,
      syncDrafts: false,
      onDispatchPayload,
    });
    expect(dockHtml).toContain('Codex 桌面端');
    expect(dockHtml).toMatch(/<button[^>]*class="remote-send-btn"[^>]*disabled=""/);
    const childComposer = findElement(dockTree, (el) => el.type === AgentHubComposer);
    expect(childComposer).not.toBeNull();
    const submitFromDock = childComposer!.props.onSubmitPrompt as (p: AgentHubComposerSubmitPayload, q?: boolean) => Promise<void>;
    await submitFromDock({ prompt: 'should not dispatch', permissionMode: 'default' }, false);
    await submitFromDock({ prompt: 'should not enqueue', permissionMode: 'default' }, true);
    expect(onDispatchPayload).not.toHaveBeenCalled();
    expect(dockHub.queue.enqueue).not.toHaveBeenCalled();
    expect(dockHub.pushToast).toHaveBeenCalledWith(gateZh.writeBlockedReason);

    // Approval card must disable actions and ignore click handlers when interventionsBlocked is true.
    const approval = {
      approvalId: 'ap_readonly',
      hubSessionId: 'hub',
      toolName: 'Bash',
      commandPreview: 'npm test',
      canApprove: true,
      canDecline: true,
    };
    const approvalHub = makeApprovalAgentHub();
    const { html: approvalHtml, tree: approvalTree } = renderAndCapture(AgentHubApprovalCard, {
      approval,
      session: idleDesktopSession,
      agentHub: approvalHub as unknown as Parameters<typeof AgentHubApprovalCard>[0]['agentHub'],
      isEn: false,
      busy: gateZh.interventionsBlocked,
    });
    expect(approvalHtml.match(/<button[^>]*disabled=""/g)?.length).toBe(2);
    for (const btn of findAllElements(approvalTree, (el) => el.type === 'button')) {
      (btn.props.onClick as () => void)();
    }
    expect(approvalHub.resolveApproval).not.toHaveBeenCalled();
    expect(approvalHub.sendSessionCommand).not.toHaveBeenCalled();
  });

  it('keeps image thumbnail previews and attachment removal usable while readonly, while still blocking send', async () => {
    vi.stubGlobal('FileReader', MockFileReader);
    const inferredPng = await readFileAsRemoteAttachment(
      new File([new Uint8Array([0x89, 0x50, 0x4e, 0x47])], 'screenshot.png', { type: '' }),
    );
    expect(inferredPng?.media_type).toBe('image/png');
    const secondImg: RemoteAttachmentPayload = {
      name: 'photo.jpg',
      media_type: 'image/jpeg',
      encoding: 'base64',
      data: '/9j/4AAQ',
    };
    const textFile: RemoteAttachmentPayload = {
      name: 'notes.txt',
      media_type: 'text/plain',
      encoding: 'base64',
      data: 'aGVsbG8=',
    };

    const idleDesktopSession: RemoteSessionInfo = {
      ...baseSession,
      executionState: 'idle',
      controlConnected: false,
      desktopActive: true,
    };
    const gate = resolveCodexControlView(makeControlInput({
      session: idleDesktopSession,
      runner: { ...baseRunner, candidates: [{ ...baseCandidate, desktopActive: true }] },
      sessions: [idleDesktopSession],
    }));
    expect(gate.desktopOccupied).toBe(true);

    let staged: RemoteAttachmentPayload[] = [inferredPng!, secondImg, textFile];
    const setAttachments = vi.fn((updater: RemoteAttachmentPayload[] | ((prev: RemoteAttachmentPayload[]) => RemoteAttachmentPayload[])) => {
      staged = typeof updater === 'function' ? updater(staged) : updater;
    });
    const onSubmitPrompt = vi.fn(async () => {});
    const onToast = vi.fn();

    const { html, tree } = renderAndCapture(AgentHubComposer, {
      session: idleDesktopSession,
      runnerLabel: 'demo-pc',
      isMobile: false,
      isEn: false,
      isRemoteRunning: false,
      cmdBusy: false,
      controlPending: false,
      browserOnline: true,
      desktopOccupied: gate.desktopOccupied,
      canDeliverNow: gate.canDeliverNow,
      canEnqueuePrompt: gate.canEnqueuePrompt,
      writeBlockedReason: gate.writeBlockedReason,
      promptDraft: '查看附件',
      queuedPrompt: '',
      attachments: staged,
      setAttachments,
      onPromptDraftChange: () => {},
      onSubmitPrompt,
      onInterrupt: () => {},
      onFlushQueuedNow: () => {},
      onEditQueued: () => {},
      onCancelQueued: () => {},
      onToast,
    });

    // Both raster images render thumbnail <img> previews and non-image renders as a chip.
    expect(html).toContain(`data:image/png;base64,${inferredPng!.data}`);
    expect(html).toContain(`data:image/jpeg;base64,${secondImg.data}`);
    expect(html).toContain('notes.txt');
    expect(html).toMatch(/<button[^>]*class="remote-send-btn"[^>]*disabled=""/);

    // Removing the first image preview works while readonly without affecting other attachments.
    const imagesEl = findElement(tree, (el) => el.type === RemoteMessageImages);
    expect(imagesEl).not.toBeNull();
    (imagesEl!.props.onRemove as (index: number) => void)(0);
    expect(setAttachments).toHaveBeenCalledTimes(1);
    expect(staged).toEqual([secondImg, textFile]);

    // Sending remains blocked even with attachments staged.
    const formEl = findElement(tree, (el) => el.type === 'form');
    (formEl!.props.onSubmit as (e: FormEvent<HTMLFormElement>) => void)({ preventDefault: vi.fn() } as unknown as FormEvent<HTMLFormElement>);
    expect(onSubmitPrompt).not.toHaveBeenCalled();
    expect(onToast).toHaveBeenCalledWith(gate.writeBlockedReason);
  });

  it('blocks writes while releasing control and restores composer dispatch and approvals once release completes', async () => {
    const releasingSession: RemoteSessionInfo = {
      ...baseSession,
      controlConnected: true,
      executionState: 'releasing_control',
    };
    const releasingGate = resolveCodexControlView(makeControlInput({
      session: releasingSession,
      sessions: [releasingSession],
      controlPhase: 'releasing',
      releasing: true,
      controlPending: true,
    }));
    expect(releasingGate).toMatchObject({
      desktopOccupied: false,
      canDeliverNow: false,
      canEnqueuePrompt: false,
      retryBlocked: true,
      canContinueStep: false,
      interventionsBlocked: true,
    });
    expect(releasingGate.writeBlockedReason).toContain('释放控制权');

    const approval = {
      approvalId: 'ap_release',
      hubSessionId: 'hub',
      toolName: 'Bash',
      commandPreview: 'npm test',
      canApprove: true,
      canDecline: true,
    };

    // During release: dock and approval card must not emit any write request.
    const releasingDockHub = makeDockAgentHub({ controlPhase: 'releasing' });
    const releasingDispatch = vi.fn(async () => true);
    const { html: releasingDockHtml, tree: releasingDockTree } = renderAndCapture(AgentHubComposerDock, {
      agentHub: releasingDockHub,
      session: releasingSession,
      sessionScopeKey: 'ah:pc::hub',
      runnerLabel: 'demo-pc',
      modelOptions: [],
      codexGoal: false,
      canSendGoalNow: false,
      isMobile: false,
      isEn: false,
      isRemoteRunning: false,
      cmdBusy: false,
      controlPending: true,
      browserOnline: true,
      desktopOccupied: releasingGate.desktopOccupied,
      canDeliverNow: releasingGate.canDeliverNow,
      canEnqueuePrompt: releasingGate.canEnqueuePrompt,
      writeBlockedReason: releasingGate.writeBlockedReason,
      canSteer: false,
      syncDrafts: false,
      onDispatchPayload: releasingDispatch,
    });
    expect(releasingDockHtml).toMatch(/<button[^>]*class="remote-send-btn"[^>]*disabled=""/);
    const releasingComposer = findElement(releasingDockTree, (el) => el.type === AgentHubComposer);
    await (releasingComposer!.props.onSubmitPrompt as (p: AgentHubComposerSubmitPayload, q?: boolean) => Promise<void>)(
      { prompt: 'blocked during release', permissionMode: 'default' },
      false,
    );
    expect(releasingDispatch).not.toHaveBeenCalled();
    expect(releasingDockHub.queue.enqueue).not.toHaveBeenCalled();

    const releasingApprovalHub = makeApprovalAgentHub();
    const { html: releasingApprovalHtml, tree: releasingApprovalTree } = renderAndCapture(AgentHubApprovalCard, {
      approval,
      session: releasingSession,
      agentHub: releasingApprovalHub as unknown as Parameters<typeof AgentHubApprovalCard>[0]['agentHub'],
      isEn: false,
      busy: releasingGate.interventionsBlocked,
    });
    expect(releasingApprovalHtml.match(/<button[^>]*disabled=""/g)?.length).toBe(2);
    for (const btn of findAllElements(releasingApprovalTree, (el) => el.type === 'button')) {
      (btn.props.onClick as () => void)();
    }
    expect(releasingApprovalHub.resolveApproval).not.toHaveBeenCalled();

    // After release completes: session is idle and unoccupied; write gates and actions recover.
    const releasedIdleSession: RemoteSessionInfo = {
      ...baseSession,
      controlConnected: false,
      executionState: 'idle',
      desktopActive: false,
    };
    const recoveredGate = resolveCodexControlView(makeControlInput({
      session: releasedIdleSession,
      sessions: [releasedIdleSession],
      controlPhase: 'readonly',
      releasing: false,
      controlPending: false,
      controlReleased: true,
    }));
    expect(recoveredGate).toMatchObject({
      desktopOccupied: false,
      canDeliverNow: true,
      canEnqueuePrompt: true,
      retryBlocked: false,
      canContinueStep: true,
      interventionsBlocked: false,
      writeBlockedReason: '',
      canTakeoverIdleCodex: true,
    });

    const recoveredSubmit = vi.fn(async () => {});
    const { html: recoveredComposerHtml, tree: recoveredComposerTree } = renderAndCapture(AgentHubComposer, {
      session: releasedIdleSession,
      runnerLabel: 'demo-pc',
      isMobile: false,
      isEn: false,
      isRemoteRunning: false,
      cmdBusy: false,
      controlPending: false,
      browserOnline: true,
      desktopOccupied: recoveredGate.desktopOccupied,
      canDeliverNow: recoveredGate.canDeliverNow,
      canEnqueuePrompt: recoveredGate.canEnqueuePrompt,
      writeBlockedReason: recoveredGate.writeBlockedReason,
      promptDraft: '释放完成后恢复发送',
      queuedPrompt: '',
      attachments: [],
      setAttachments: () => {},
      onPromptDraftChange: () => {},
      onSubmitPrompt: recoveredSubmit,
      onInterrupt: () => {},
      onFlushQueuedNow: () => {},
      onEditQueued: () => {},
      onCancelQueued: () => {},
    });
    expect(recoveredComposerHtml).not.toMatch(/<button[^>]*class="remote-send-btn"[^>]*disabled=""/);
    const recoveredForm = findElement(recoveredComposerTree, (el) => el.type === 'form');
    (recoveredForm!.props.onSubmit as (e: FormEvent<HTMLFormElement>) => void)({ preventDefault: vi.fn() } as unknown as FormEvent<HTMLFormElement>);
    expect(recoveredSubmit).toHaveBeenCalledTimes(1);
    expect(recoveredSubmit).toHaveBeenCalledWith(
      expect.objectContaining({ prompt: '释放完成后恢复发送' }),
      true,
    );

    const recoveredDockHub = makeDockAgentHub({ controlPhase: 'readonly' });
    const recoveredDispatch = vi.fn(async () => true);
    const { tree: recoveredDockTree } = renderAndCapture(AgentHubComposerDock, {
      agentHub: recoveredDockHub,
      session: releasedIdleSession,
      sessionScopeKey: 'ah:pc::hub',
      runnerLabel: 'demo-pc',
      modelOptions: [],
      codexGoal: false,
      canSendGoalNow: false,
      isMobile: false,
      isEn: false,
      isRemoteRunning: false,
      cmdBusy: false,
      controlPending: false,
      browserOnline: true,
      desktopOccupied: recoveredGate.desktopOccupied,
      canDeliverNow: recoveredGate.canDeliverNow,
      canEnqueuePrompt: recoveredGate.canEnqueuePrompt,
      writeBlockedReason: recoveredGate.writeBlockedReason,
      canSteer: false,
      syncDrafts: false,
      onDispatchPayload: recoveredDispatch,
    });
    const recoveredChildComposer = findElement(recoveredDockTree, (el) => el.type === AgentHubComposer);
    await (recoveredChildComposer!.props.onSubmitPrompt as (p: AgentHubComposerSubmitPayload, q?: boolean) => Promise<void>)(
      { prompt: '释放完成后恢复发送', permissionMode: 'default' },
      false,
    );
    expect(recoveredDispatch).toHaveBeenCalledTimes(1);
    expect(recoveredDockHub.queue.enqueue).not.toHaveBeenCalled();

    const recoveredApprovalHub = makeApprovalAgentHub();
    const { html: recoveredApprovalHtml, tree: recoveredApprovalTree } = renderAndCapture(AgentHubApprovalCard, {
      approval,
      session: releasedIdleSession,
      agentHub: recoveredApprovalHub as unknown as Parameters<typeof AgentHubApprovalCard>[0]['agentHub'],
      isEn: false,
      busy: recoveredGate.interventionsBlocked,
    });
    expect(recoveredApprovalHtml).not.toMatch(/<button[^>]*disabled=""/);
    const approvalButtons = findAllElements(recoveredApprovalTree, (el) => el.type === 'button');
    expect(approvalButtons.length).toBe(2);
    (approvalButtons[1]!.props.onClick as () => void)();
    expect(recoveredApprovalHub.resolveApproval).toHaveBeenCalledTimes(1);
    expect(recoveredApprovalHub.resolveApproval).toHaveBeenCalledWith(approval, true, 'pc');
  });
});
