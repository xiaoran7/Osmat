import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { createElement, type ReactElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { MAX_REMOTE_COMMAND_BYTES } from '@osmat/protocol';
import { AgentHubActivityGroup } from '../src/components/AgentHubActivityGroup';
import {
  AgentHubComposer,
  enqueueAgentHubAttachments,
  type RemoteAttachmentPayload,
} from '../src/components/AgentHubComposer';
import { attachFilesToComposerQuotes } from '../src/components/ComposerAuxiliaryBars';
import { AgentHubMessageCard } from '../src/components/AgentHubMessageCard';
import {
  createSerializedAttachmentQueue,
  estimateRemoteCommandEnvelopeBytes,
  handleComposerPasteEvent,
  isClipboardFileNameEcho,
} from '../src/lib/composerAttachmentIntake';
import { createImeCompositionGuard } from '../src/utils/useImeCompositionGuard';
import { assertPostCompositionEscapeTabAndIdempotency } from './ime-guard-test-helpers';
import type { ComposerImageAttachment } from '../src/types/product';
import { LiveTurnProgress } from '../src/components/LiveTurnProgress';
import { OsmatErrorBoundary } from '../src/components/OsmatErrorBoundary';
import { MessageActionRow } from '../src/components/TimelineMessageActions';
import { ToolGroupCard, type MergedToolItem } from '../src/components/TimelineToolGroupCard';
import { I18nProvider } from '../src/i18n/messages';
import { dedupeAdjacentReplayUserItems, type ConversationActivityEntry } from '../src/lib/agenthubRemoteFold';
import {
  computeRealElapsedLabel,
  humanizeToolStatusLabel,
  resetRemoteTurnStartAnchorsForTest,
  resolveAnchoredRemoteTurnStart,
} from '../src/lib/liveTurnProgress';
import {
  mergeOptimisticTranscript,
  pruneReconciledOptimisticPrompts,
  type OptimisticRemotePrompt,
} from '../src/state/agentHubFsm';
import {
  getAndroidLoopbackToken,
  resetAndroidLoopbackTokenCacheForTest,
  syncAndroidLoopbackTokenFromNative,
} from '../src/state/productAndroidBridge';
import type { RemoteCommandRecord, RemoteSessionInfo, RemoteTranscriptItem } from '../src/lib/agenthubRemoteClient';

function makeRemoteSession(overrides: Partial<RemoteSessionInfo> = {}): RemoteSessionInfo {
  return {
    hubSessionId: 'hub_s1',
    runnerId: 'runner_xt',
    runnerName: 'demo-pc',
    agentType: 'codex',
    title: 'bro在吗',
    workspacePath: 'D:/Demospace',
    workspaceName: 'Demospace',
    status: 'running',
    executionState: 'idle',
    online: true,
    desktopActive: false,
    controlConnected: false,
    updatedAt: '2026-12-11T00:00:00Z',
    ...overrides,
  } as RemoteSessionInfo;
}

describe('Osmat v2.7.7 — Mobile UX, Replay Dedupe, Silent Queue, Progressive Tools & White-Screen Resilience', () => {
  it('1. dedupes adjacent initial/replay duplicate user bubbles while preserving genuine multi-command repeats', () => {
    const singleCmdReplay = dedupeAdjacentReplayUserItems(
      [
        { id: 'u1', kind: 'user', text: 'bro在吗', turnId: undefined },
        { id: 'u2', kind: 'user', text: 'bro在吗', turnId: 'turn-1' },
        { id: 'a1', kind: 'assistant', text: '在的，有什么需要我帮你处理？' },
      ],
      [{ commandId: 'cmd-1', type: 'send_prompt', payload: { prompt: 'bro在吗' } }],
    );
    expect(singleCmdReplay.filter((it) => it.kind === 'user')).toHaveLength(1);
    expect(singleCmdReplay.filter((it) => it.kind === 'assistant')).toHaveLength(1);

    const twoDistinctTurns = dedupeAdjacentReplayUserItems(
      [
        { id: 'u1', kind: 'user', text: '继续', turnId: 'turn-1' },
        { id: 'u2', kind: 'user', text: '继续', turnId: 'turn-2' },
      ],
      [
        { commandId: 'cmd-1', type: 'send_prompt', payload: { prompt: '继续' } },
        { commandId: 'cmd-2', type: 'send_prompt', payload: { prompt: '继续' } },
      ],
    );
    expect(twoDistinctTurns.filter((it) => it.kind === 'user')).toHaveLength(2);
  });

  it('keeps distinct screenshots with identical prompts while collapsing their replay', () => {
    const prompt = (id: string, data: string) => ({
      id, kind: 'user' as const, text: '看图', images: [{ media_type: 'image/png', data }],
    });
    const first = prompt('first', 'AQ==');
    const second = prompt('second', 'Ag==');
    expect(dedupeAdjacentReplayUserItems([first, prompt('replay', 'AQ=='), second], []))
      .toEqual([first, second]);
  });

  it('2. never resurrects reconciled optimistic user prompts after long tool/assistant transcripts', () => {
    const canonical = [
      { id: 'u1', kind: 'user' as const, text: 'bro在吗' },
      { id: 'a1', kind: 'assistant' as const, text: '在的' },
      { id: 'u2', kind: 'user' as const, text: '知不知道我的项目osmat，看看antigravity的记忆同步到你那里' },
      ...Array.from({ length: 24 }, (_, idx) => ({
        id: `t_${idx}`,
        kind: 'tool' as const,
        title: 'read_file',
        status: 'completed' as const,
      })),
      { id: 'a2', kind: 'assistant' as const, text: '我也核对了你 12 月 10 日的原话，把两条要求补进了 Codex 本地记忆。' },
    ];

    const optimistic: OptimisticRemotePrompt[] = [
      {
        id: 'opt_1',
        runnerId: 'runner_xt',
        hubSessionId: 'hub_s1',
        text: 'bro在吗',
        createdAt: 1000,
        status: 'sent',
      },
      {
        id: 'opt_2',
        runnerId: 'runner_xt',
        hubSessionId: 'hub_s1',
        text: '知不知道我的项目osmat，看看antigravity的记忆同步到你那里',
        createdAt: 2000,
        status: 'sent',
        priorUserKeys: new Set(['u1']),
      },
      {
        id: 'opt_failed',
        runnerId: 'runner_xt',
        hubSessionId: 'hub_s1',
        text: '发送失败的指令需要保留重试按钮',
        createdAt: 3000,
        status: 'failed',
        error: 'network timeout',
        priorUserKeys: new Set(['u1', 'u2']),
      },
    ];

    const merged = mergeOptimisticTranscript(canonical, optimistic, 'runner_xt', 'hub_s1');
    expect(merged.some((it) => it.optimisticId === 'opt_1')).toBe(false);
    expect(merged.some((it) => it.optimisticId === 'opt_2')).toBe(false);
    expect(merged.some((it) => it.optimisticId === 'opt_failed')).toBe(true);

    const pruned = pruneReconciledOptimisticPrompts(optimistic, canonical, 'runner_xt', 'hub_s1');
    expect(pruned.map((p) => p.id)).toEqual(['opt_failed']);
  });

  it('reconciles a pure image first message by receipt even when the transcript uses a smaller preview', () => {
    const canonical: RemoteTranscriptItem[] = [
      { id: 'user:turn-image', kind: 'user', text: '', images: [{ media_type: 'image/jpeg', data: 'dGh1bWI=' }] },
    ];
    const optimistic: OptimisticRemotePrompt[] = [
      {
        id: 'opt-image', clientCmdId: 'cmd-image', runnerId: 'runner', hubSessionId: 'hub',
        text: '', createdAt: 1, status: 'sent',
        attachments: [{ name: 'capture.png', encoding: 'base64', media_type: 'image/png', data: 'ZnVsbA==' }],
      },
    ];
    const commands = [
      { command: { client_cmd_id: 'cmd-image' }, receipt: { status: 'accepted', result: { turn: { id: 'turn-image' } } } },
    ] as RemoteCommandRecord[];
    expect(mergeOptimisticTranscript(canonical, optimistic, 'runner', 'hub', commands)).toBe(canonical);
    expect(pruneReconciledOptimisticPrompts(optimistic, canonical, 'runner', 'hub', commands)).toEqual([]);
  });

  it('3. eliminates user-facing Takeover / Spectate controls and queues cleanly into pending bar', () => {
    const composerHtml = renderToStaticMarkup(
      createElement(AgentHubComposer, {
        session: makeRemoteSession({ controlConnected: false }),
        runnerLabel: 'demo-pc',
        isMobile: true,
        isEn: false,
        isRemoteRunning: false,
        cmdBusy: false,
        browserOnline: true,
        canDeliverNow: false,
        promptDraft: '',
        queuedPrompt: '等工作站就绪后发送这条指令',
        onPromptDraftChange: () => {},
        onSubmitPrompt: async () => {},
        onInterrupt: () => {},
        onFlushQueuedNow: () => {},
        onEditQueued: () => {},
        onCancelQueued: () => {},
      }),
    );
    expect(composerHtml).not.toContain('旁观');
    expect(composerHtml).not.toContain('已接管');
    expect(composerHtml).not.toContain('自动接管');
    expect(composerHtml).toContain('队列（1）');

    const mainStageSrc = readFileSync(resolve(import.meta.dirname, '../src/components/AgentHubMainStage.tsx'), 'utf8');
    const headerSrc = readFileSync(resolve(import.meta.dirname, '../src/components/OsmatRemoteHeader.tsx'), 'utf8');
    const paletteSrc = readFileSync(resolve(import.meta.dirname, '../src/components/CommandPaletteAndCheckpoints.tsx'), 'utf8');
    expect(mainStageSrc).not.toContain('handleToggleControl');
    expect(mainStageSrc).not.toContain('正在接管');
    expect(headerSrc).not.toContain('已接管');
    expect(headerSrc).not.toContain('正在交还');
    expect(paletteSrc).not.toContain("'已接管'");
  });

  it('4. humanizes raw snake_case phone tools and renders authentic elapsed seconds only when startedAtMs is real', () => {
    expect(humanizeToolStatusLabel('Running command', false)).toBe('正在执行命令');
    expect(humanizeToolStatusLabel('Running phone_screen_observe', false)).toBe('正在观察手机屏幕');
    expect(humanizeToolStatusLabel('Running phone_screen_observe — display 0', false)).toBe('正在观察手机屏幕');
    expect(humanizeToolStatusLabel('正在调用 phone_act', false)).toBe('正在操作手机界面');
    expect(humanizeToolStatusLabel('正在执行 phone_act · tap #3', false)).toBe('正在操作手机界面');
    expect(humanizeToolStatusLabel('Running phone_screen_observe', true)).toBe('Inspecting phone screen');
    expect(computeRealElapsedLabel(null, 10_000)).toBeNull();
    expect(computeRealElapsedLabel(1_000, 15_000)).toBe('14s');

    resetRemoteTurnStartAnchorsForTest();
    // 1. Opening an already-running session anchors to recent lastActivityAtMs and never resets mid-turn
    const firstAnchor = resolveAnchoredRemoteTurnStart('ah:r1::s1', 't1', true, 100_000, 110_000);
    expect(firstAnchor).toBe(100_000);
    expect(resolveAnchoredRemoteTurnStart('ah:r1::s1', 't1', true, 125_000, 125_000)).toBe(100_000);
    // 2. Idle -> running transition anchors to nowMs instead of jumping to stale previous turn timestamp
    expect(resolveAnchoredRemoteTurnStart('ah:r1::s1', 't1', false, 125_000, 130_000)).toBeNull();
    expect(resolveAnchoredRemoteTurnStart('ah:r1::s1', 't2', true, 125_000, 900_000)).toBe(900_000);
    resetRemoteTurnStartAnchorsForTest();

    const withRealStart = renderToStaticMarkup(
      createElement(
        I18nProvider,
        { locale: 'zh', setLocale: () => {} },
        createElement(LiveTurnProgress, {
          items: [{ id: 'p1', kind: 'tool', title: 'phone_screen_observe', status: 'running' }],
          isTurnExecuting: true,
          isStreamingAssistant: false,
          startedAtMs: Date.now() - 12_000,
        }),
      ),
    );
    expect(withRealStart).toContain('正在观察手机屏幕');
    expect(withRealStart).not.toContain('phone_screen_observe');
    expect(withRealStart).toContain('remote-live-elapsed');

    const withoutRealStart = renderToStaticMarkup(
      createElement(
        I18nProvider,
        { locale: 'zh', setLocale: () => {} },
        createElement(LiveTurnProgress, {
          items: [{ id: 'p2', kind: 'tool', title: 'phone_screen_observe', status: 'running' }],
          isTurnExecuting: true,
          isStreamingAssistant: false,
        }),
      ),
    );
    expect(withoutRealStart).not.toContain('remote-live-elapsed');
  });

  it('5. fixes mobile composer crowding, removes redundant local switch button, and guards New Chat keyboard popup', () => {
    const composerSrc = readFileSync(resolve(import.meta.dirname, '../src/components/OsmatRemoteComposer.tsx'), 'utf8');
    const remoteControlsSrc = readFileSync(resolve(import.meta.dirname, '../src/components/ComposerRemoteControls.tsx'), 'utf8');
    const productStoreSrc = readFileSync(resolve(import.meta.dirname, '../src/state/useProductStore.ts'), 'utf8');
    const composerCss = readFileSync(resolve(import.meta.dirname, '../src/styles/remote-timeline-composer.css'), 'utf8');
    const gesturesSrc = readFileSync(resolve(import.meta.dirname, '../src/utils/useMobileGesturesAndViewport.ts'), 'utf8');

    expect(composerSrc).not.toContain('composer-remote-clear-btn');
    expect(composerSrc).not.toContain('>切回本机<');
    expect(remoteControlsSrc).not.toContain('composer-remote-mode-chip');
    expect(productStoreSrc).toContain('(pointer: coarse)');
    expect(composerCss).toContain('touch-action: pan-x');
    expect(gesturesSrc).toContain('.remote-composer-left');
  });

  it('6. keeps the three-dot message menu focused on metadata, Edit/Branch (when provided), and Retry', () => {
    const actionSrc = readFileSync(resolve(import.meta.dirname, '../src/components/TimelineMessageActions.tsx'), 'utf8');
    expect(actionSrc).not.toContain('引用到输入');
    expect(actionSrc).toContain('msg-more-meta');
    expect(actionSrc).toContain('重试');
    expect(actionSrc).toContain('IconEdit');
    expect(actionSrc).toContain('IconBranch');

    const rowHtml = renderToStaticMarkup(
      createElement(
        I18nProvider,
        { locale: 'zh', setLocale: () => {} },
        createElement(MessageActionRow, {
          content: '测试回复',
          quoteLabel: 'Osmat',
          entryId: 'e1',
          timestampLabel: '今天 00:08',
          modelLabel: 'GPT-5.4',
          onRetry: vi.fn(),
        }),
      ),
    );
    expect(rowHtml).toContain('msg-more-wrap');
    expect(rowHtml).toContain('更多消息操作');

    const remoteCardHtml = renderToStaticMarkup(
      createElement(AgentHubMessageCard, {
        item: { id: 'a1', kind: 'assistant', text: '远端回答内容' },
        agent: 'codex',
        showFooterActions: true,
        isStreaming: false,
        isEn: false,
        onRetryPrompt: vi.fn(),
      }),
    );
    expect(remoteCardHtml).toContain('msg-more-wrap');
  });

  it('7. expands large tool groups progressively (latest 8 first) with load-more and failed-only filter', () => {
    const remoteEntries: ConversationActivityEntry[] = Array.from({ length: 25 }, (_, i) => ({
      type: 'tool',
      item: {
        id: `rt_${i}`,
        kind: 'tool',
        title: 'read_file',
        description: `file_${i}.ts`,
        status: i === 2 ? 'failed' : 'completed',
      },
    }));
    const remoteHtml = renderToStaticMarkup(
      createElement(AgentHubActivityGroup, {
        entries: remoteEntries,
        isEn: false,
        defaultExpanded: true,
      }),
    );
    expect(remoteHtml).toContain('展开更早 15 项（还有 17 项）');
    expect(remoteHtml).toContain('仅看失败 (1)');
    expect(remoteHtml).toContain('file_24.ts');
    expect(remoteHtml).not.toContain('file_0.ts');

    // Small group (<= 10 tools) with 1 failure must NOT render an empty progressive bar
    const smallFailedHtml = renderToStaticMarkup(
      createElement(AgentHubActivityGroup, {
        entries: remoteEntries.slice(0, 4),
        isEn: false,
        defaultExpanded: true,
      }),
    );
    expect(smallFailedHtml).not.toContain('ah-activity-progressive-bar');
    expect(smallFailedHtml).toContain('1 项未成功');

    const nativeItems: MergedToolItem[] = Array.from({ length: 22 }, (_, i) => ({
      id: `nt_${i}`,
      toolName: 'read_file',
      category: 'read',
      argSummary: `native_${i}.kt`,
      outputText: 'ok',
      status: i === 1 ? 'failed' : 'completed',
    }));
    const nativeHtml = renderToStaticMarkup(
      createElement(
        I18nProvider,
        { locale: 'zh', setLocale: () => {} },
        createElement(ToolGroupCard, {
          items: nativeItems,
          defaultExpanded: true,
        }),
      ),
    );
    expect(nativeHtml).toContain('展开更早 14 项');
    expect(nativeHtml).not.toContain('全部展开');
    expect(nativeHtml).toContain('仅看异常 (1)');
    expect(nativeHtml).toContain('native_21.kt');
    expect(nativeHtml).not.toContain('native_0.kt');
  });

  it('8. provides OsmatErrorBoundary and zero-reload Android loopback token hot-sync', () => {
    const okHtml = renderToStaticMarkup(
      createElement(OsmatErrorBoundary, { scope: 'test' }, createElement('div', null, 'healthy-surface')),
    );
    expect(okHtml).toContain('healthy-surface');

    resetAndroidLoopbackTokenCacheForTest();
    const prevWindow = (globalThis as { window?: unknown }).window;
    try {
      (globalThis as { window?: unknown }).window = {
        location: { port: '4391', search: '' },
        OsmatAndroidBridge: { getLoopbackToken: () => 'tok_old_1' },
      };
      expect(getAndroidLoopbackToken()).toBe('tok_old_1');
      syncAndroidLoopbackTokenFromNative('tok_hot_synced_2');
      expect(getAndroidLoopbackToken()).toBe('tok_hot_synced_2');
    } finally {
      (globalThis as { window?: unknown }).window = prevWindow;
      resetAndroidLoopbackTokenCacheForTest();
    }
  });

  it('9. serializes concurrent multi-image intake in FIFO order and blocks cross-session leak during async reads', async () => {
    const ahQueue = createSerializedAttachmentQueue();
    let ahAttachments: RemoteAttachmentPayload[] = [];
    const ahToasts: string[] = [];
    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((resolve) => { releaseFirst = resolve; });

    const slowFile = new File([new Uint8Array([1, 2, 3])], 'first-slow.png', { type: 'image/png' });
    const fastFile = new File([new Uint8Array([4, 5, 6])], 'second-fast.png', { type: 'image/png' });
    const customReader = async (file: File): Promise<RemoteAttachmentPayload> => {
      if (file.name === 'first-slow.png') await firstGate;
      return { name: file.name, media_type: 'image/png', encoding: 'base64', data: 'AQID' };
    };

    const p1 = enqueueAgentHubAttachments([slowFile], {
      queue: ahQueue,
      getAttachments: () => ahAttachments,
      getPromptDraft: () => 'check these images',
      commitAttachments: (next) => { ahAttachments = [...ahAttachments, ...next]; },
      session: { hubSessionId: 'hub_order', hostGeneration: 'gen-1' },
      isEn: true,
      onToast: (m) => ahToasts.push(m),
      readFile: customReader,
    });
    const p2 = enqueueAgentHubAttachments([fastFile], {
      queue: ahQueue,
      getAttachments: () => ahAttachments,
      getPromptDraft: () => 'check these images',
      commitAttachments: (next) => { ahAttachments = [...ahAttachments, ...next]; },
      session: { hubSessionId: 'hub_order', hostGeneration: 'gen-1' },
      isEn: true,
      onToast: (m) => ahToasts.push(m),
      readFile: customReader,
    });
    releaseFirst();
    await Promise.all([p1, p2]);
    expect(ahAttachments.map((a) => a.name)).toEqual(['first-slow.png', 'second-fast.png']);
    expect(ahToasts).toEqual([]);

    // Cross-session guard in AgentHubComposer: switching session mid-read discards stale attachment & toast
    let currentAhScope = 'runner1\0hub_A\0codex';
    const leakedAh: RemoteAttachmentPayload[] = [];
    const staleToasts: string[] = [];
    let releaseCrossAh!: () => void;
    const crossAhGate = new Promise<void>((resolve) => { releaseCrossAh = resolve; });
    const crossAhPromise = enqueueAgentHubAttachments([slowFile], {
      queue: createSerializedAttachmentQueue(),
      expectedScopeKey: currentAhScope,
      getCurrentScopeKey: () => currentAhScope,
      getAttachments: () => leakedAh,
      getPromptDraft: () => 'session A',
      commitAttachments: (next) => { leakedAh.push(...next); },
      session: { hubSessionId: 'hub_A', hostGeneration: 'gen-1' },
      isEn: true,
      onToast: (m) => staleToasts.push(m),
      readFile: async (file) => {
        await crossAhGate;
        return { name: file.name, media_type: 'image/png', encoding: 'base64', data: 'AQID' };
      },
    });
    currentAhScope = 'runner1\0hub_B\0codex';
    releaseCrossAh();
    expect(await crossAhPromise).toBe(false);
    expect(leakedAh).toHaveLength(0);
    expect(staleToasts).toHaveLength(0);

    // OsmatRemoteComposer (attachFilesToComposerQuotes): FIFO ordering + cross-session scope guard
    const auxQueue = createSerializedAttachmentQueue();
    let liveImages: ComposerImageAttachment[] = [];
    const auxToasts: string[] = [];
    let releaseAuxFirst!: () => void;
    const auxFirstGate = new Promise<void>((resolve) => { releaseAuxFirst = resolve; });

    const slowImg = new File([new Uint8Array([0x89, 0x50, 0x4e, 0x47])], 'slow-1.png', { type: 'image/png' });
    Object.defineProperty(slowImg, 'arrayBuffer', {
      value: async () => {
        await auxFirstGate;
        return new Uint8Array([0x89, 0x50, 0x4e, 0x47]).buffer;
      },
    });
    const fastImg = new File([new Uint8Array([0x89, 0x50, 0x4e, 0x47])], 'fast-2.png', { type: 'image/png' });
    const auxStore = {
      addQuote: vi.fn(),
      pushToast: (msg: string) => auxToasts.push(msg),
      get attachedImages() { return liveImages; },
      addImageAttachments: (imgs: ComposerImageAttachment[]) => { liveImages = [...liveImages, ...imgs]; },
    };
    const auxOpts = {
      queue: auxQueue,
      expectedScopeKey: 'local:sess_1',
      getCurrentScopeKey: () => 'local:sess_1',
      getLiveState: () => ({ attachedImages: liveImages, quotes: [], composerText: '' }),
    };
    const a1 = attachFilesToComposerQuotes([slowImg], auxStore, false, true, auxOpts);
    const a2 = attachFilesToComposerQuotes([fastImg], auxStore, false, true, auxOpts);
    releaseAuxFirst();
    await Promise.all([a1, a2]);
    expect(liveImages.map((img) => img.name)).toEqual(['slow-1.png', 'fast-2.png']);

    // Cross-session guard in attachFilesToComposerQuotes: switching session while reading big image drops it
    let currentLocalScope = 'local:welcome';
    let releaseLocalSwitch!: () => void;
    const localSwitchGate = new Promise<void>((resolve) => { releaseLocalSwitch = resolve; });
    const bigReadingImg = new File([new Uint8Array([0x89, 0x50, 0x4e, 0x47])], 'late.png', { type: 'image/png' });
    Object.defineProperty(bigReadingImg, 'arrayBuffer', {
      value: async () => {
        await localSwitchGate;
        return new Uint8Array([0x89, 0x50, 0x4e, 0x47]).buffer;
      },
    });
    const leakedLocalImgs: ComposerImageAttachment[] = [];
    const leakedLocalToasts: string[] = [];
    const staleLocal = attachFilesToComposerQuotes(
      [bigReadingImg],
      {
        addQuote: vi.fn(),
        pushToast: (m) => leakedLocalToasts.push(m),
        attachedImages: [],
        addImageAttachments: (imgs) => leakedLocalImgs.push(...imgs),
      },
      false,
      false,
      {
        queue: createSerializedAttachmentQueue(),
        expectedScopeKey: currentLocalScope,
        getCurrentScopeKey: () => currentLocalScope,
      },
    );
    currentLocalScope = 'local:sess_new';
    releaseLocalSwitch();
    await staleLocal;
    expect(leakedLocalImgs).toHaveLength(0);
    expect(leakedLocalToasts).toHaveLength(0);

    // Concurrent batches each under 10 MiB (~5.5 MiB base64) but exceeding 10 MiB combined
    const budgetQueue = createSerializedAttachmentQueue();
    let budgetAttachments: RemoteAttachmentPayload[] = [];
    const budgetToasts: string[] = [];
    const bigData = 'A'.repeat(5_500_000);
    const bigReader = async (file: File): Promise<RemoteAttachmentPayload> => ({
      name: file.name, media_type: 'image/png', encoding: 'base64', data: bigData,
    });
    const b1 = enqueueAgentHubAttachments([new File(['x'], 'partA.png', { type: 'image/png' })], {
      queue: budgetQueue, getAttachments: () => budgetAttachments, getPromptDraft: () => 'compare',
      commitAttachments: (next) => { budgetAttachments = [...budgetAttachments, ...next]; },
      session: { hubSessionId: 'hub_budget', hostGeneration: 'gen-1' }, isEn: false,
      onToast: (m) => budgetToasts.push(m), readFile: bigReader,
    });
    const b2 = enqueueAgentHubAttachments([new File(['y'], 'partB.png', { type: 'image/png' })], {
      queue: budgetQueue, getAttachments: () => budgetAttachments, getPromptDraft: () => 'compare',
      commitAttachments: (next) => { budgetAttachments = [...budgetAttachments, ...next]; },
      session: { hubSessionId: 'hub_budget', hostGeneration: 'gen-1' }, isEn: false,
      onToast: (m) => budgetToasts.push(m), readFile: bigReader,
    });
    expect(await Promise.all([b1, b2])).toEqual([true, false]);
    expect(budgetAttachments.map((a) => a.name)).toEqual(['partA.png']);
    expect(budgetToasts.some((m) => m.includes('10 MiB'))).toBe(true);
  });

  it('10. rejects remote attachments before send when full command envelope (prompt + quotes + wrapper) exceeds 10 MiB', async () => {
    const existingData = 'B'.repeat(5_200_000);
    const candidateData = 'C'.repeat(5_280_000);
    const longPrompt = '请结合以下上下文分析这两张截图。'.repeat(200);
    const quotes = [{ label: 'notes.md', text: 'quoted context line\n'.repeat(120) }];

    const fullBytes = estimateRemoteCommandEnvelopeBytes({
      hubSessionId: 'hub_env_1',
      hostGeneration: 'gen-env',
      promptText: longPrompt,
      quotes,
      attachments: [
        { name: 'one.png', media_type: 'image/png', encoding: 'base64', data: existingData },
        { name: 'two.png', media_type: 'image/png', encoding: 'base64', data: candidateData },
      ],
      mode: 'send_prompt',
    });
    expect(existingData.length + candidateData.length).toBeLessThan(MAX_REMOTE_COMMAND_BYTES);
    expect(fullBytes).toBeGreaterThan(MAX_REMOTE_COMMAND_BYTES);

    let ahAttachments: RemoteAttachmentPayload[] = [
      { name: 'one.png', media_type: 'image/png', encoding: 'base64', data: existingData },
    ];
    const ahToasts: string[] = [];
    const ok = await enqueueAgentHubAttachments([new File(['c'], 'two.png', { type: 'image/png' })], {
      queue: createSerializedAttachmentQueue(),
      getAttachments: () => ahAttachments,
      getPromptDraft: () => longPrompt,
      commitAttachments: (next) => { ahAttachments = [...ahAttachments, ...next]; },
      session: { hubSessionId: 'hub_env_1', hostGeneration: 'gen-env' },
      isEn: true,
      onToast: (m) => ahToasts.push(m),
      readFile: async () => ({ name: 'two.png', media_type: 'image/png', encoding: 'base64', data: candidateData }),
    });
    expect(ok).toBe(false);
    expect(ahAttachments).toHaveLength(1);
    expect(ahToasts[0]).toContain('10 MiB');

    const existingImg: ComposerImageAttachment = {
      id: 'img_1',
      name: 'one.png',
      mediaType: 'image/png',
      dataBase64: 'D'.repeat(MAX_REMOTE_COMMAND_BYTES - 4_000),
      sizeBytes: 3_900_000,
    };
    const smallFile = new File([new Uint8Array(600)], 'tiny.png', { type: 'image/png' });
    const added: ComposerImageAttachment[] = [];
    const remoteToasts: string[] = [];
    await attachFilesToComposerQuotes(
      [smallFile],
      {
        addQuote: vi.fn(),
        pushToast: (m) => remoteToasts.push(m),
        attachedImages: [existingImg],
        addImageAttachments: (imgs) => added.push(...imgs),
      },
      false,
      true,
      {
        queue: createSerializedAttachmentQueue(),
        getLiveState: () => ({
          attachedImages: [existingImg],
          quotes,
          composerText: longPrompt,
          remoteEnvelope: { mode: 'connect', hostGeneration: 'gen-env' },
        }),
      },
    );
    expect(added).toHaveLength(0);
    expect(remoteToasts.some((m) => m.includes('10 MiB'))).toBe(true);
  });

  it('11. preserves mixed paste text, skips OS filename echoes, and reports unsupported HEIC/SVG formats', async () => {
    const pastedPng = new File([new Uint8Array([0x89, 0x50, 0x4e, 0x47])], 'clip.png', { type: 'image/png' });
    const pastedHeic = new File([new Uint8Array([0, 0, 0, 24])], 'photo.heic', { type: 'image/heic' });
    const preventDefault = vi.fn();
    const setSelectionRange = vi.fn();
    let draft = 'Hello WORLD!';
    let cursor = 0;
    const queuedFiles: File[] = [];

    const handled = handleComposerPasteEvent(
      {
        preventDefault,
        currentTarget: { selectionStart: 6, selectionEnd: 11, setSelectionRange },
        clipboardData: {
          items: [
            { kind: 'string', type: 'text/plain', getAsFile: () => null },
            { kind: 'file', type: 'image/png', getAsFile: () => pastedPng },
            { kind: 'file', type: 'image/heic', getAsFile: () => pastedHeic },
          ],
          getData: (type: string) => (type === 'text/plain' ? 'Osmat' : ''),
        },
      },
      {
        currentText: draft,
        onTextChange: (nextText, nextCursor) => { draft = nextText; cursor = nextCursor; },
        onFiles: (files) => queuedFiles.push(...files),
      },
    );
    expect(handled).toBe(true);
    expect(preventDefault).toHaveBeenCalledTimes(1);
    expect(draft).toBe('Hello Osmat!');
    expect(cursor).toBe(11);
    expect(setSelectionRange).toHaveBeenCalledWith(11, 11);
    expect(queuedFiles.map((f) => f.name)).toEqual(['clip.png', 'photo.heic']);

    // OS file-manager filename echo must NOT dump filename into textarea text
    expect(isClipboardFileNameEcho('clip.png', [pastedPng])).toBe(true);
    expect(isClipboardFileNameEcho('file:///Users/tanner/clip.png', [pastedPng])).toBe(true);
    expect(isClipboardFileNameEcho('Look at clip.png', [pastedPng])).toBe(false);
    const echoTextChange = vi.fn();
    const echoFiles: File[] = [];
    handleComposerPasteEvent(
      {
        preventDefault: vi.fn(),
        clipboardData: {
          items: [{ kind: 'file', type: 'image/png', getAsFile: () => pastedPng }],
          getData: () => 'clip.png',
        },
      },
      { currentText: 'keep ', onTextChange: echoTextChange, onFiles: (files) => echoFiles.push(...files) },
    );
    expect(echoTextChange).not.toHaveBeenCalled();
    expect(echoFiles).toEqual([pastedPng]);

    // Behavioral check on real AgentHubComposer textarea onPaste wiring
    let pastedDraft = 'Hi ';
    let ahTree: ReactNode = null;
    const RawAh = (AgentHubComposer as unknown as { type: (props: Record<string, unknown>) => ReactNode }).type;
    function AhInspector() {
      ahTree = RawAh({
        session: makeRemoteSession(), runnerLabel: 'pc', isMobile: false, isEn: true,
        isRemoteRunning: false, cmdBusy: false, browserOnline: true,
        promptDraft: pastedDraft, queuedPrompt: '', attachments: [],
        setAttachments: vi.fn(), onPromptDraftChange: (next: string) => { pastedDraft = next; },
        onSubmitPrompt: vi.fn(async () => {}), onInterrupt: vi.fn(),
        onFlushQueuedNow: vi.fn(), onEditQueued: vi.fn(), onCancelQueued: vi.fn(),
      });
      return null;
    }
    renderToStaticMarkup(createElement(AhInspector));
    const findTextarea = (node: ReactNode): ReactElement<Record<string, unknown>> | null => {
      if (!node || typeof node !== 'object') return null;
      if (Array.isArray(node)) { for (const c of node) { const f = findTextarea(c); if (f) return f; } return null; }
      const el = node as ReactElement<Record<string, unknown>>;
      if (el.type === 'textarea') return el;
      return el.props?.children ? findTextarea(el.props.children as ReactNode) : null;
    };
    const ahTextarea = findTextarea(ahTree);
    expect(ahTextarea).not.toBeNull();
    const pastePrevent = vi.fn();
    (ahTextarea!.props.onPaste as (ev: unknown) => void)({
      preventDefault: pastePrevent,
      currentTarget: { selectionStart: 3, selectionEnd: 3, setSelectionRange: vi.fn() },
      clipboardData: {
        items: [{ kind: 'file', type: 'image/png', getAsFile: () => pastedPng }],
        getData: () => 'mixed text',
      },
    });
    expect(pastePrevent).toHaveBeenCalledTimes(1);
    expect(pastedDraft).toBe('Hi mixed text');

    // HEIC and SVG produce format-specific bilingual toasts (SVG NOT attached as text quote)
    const heicFile = new File([new Uint8Array([0, 0, 0, 24])], 'IMG_001.heic', { type: 'image/heic' });
    const svgFile = new File(['<svg xmlns="http://www.w3.org/2000/svg"></svg>'], 'diagram.svg', { type: 'image/svg+xml' });
    const quotesZh: Array<{ label: string; text: string }> = [];
    const imgsZh: ComposerImageAttachment[] = [];
    const toastsZh: string[] = [];
    await attachFilesToComposerQuotes(
      [heicFile, svgFile],
      {
        addQuote: (label, text) => quotesZh.push({ label, text }),
        pushToast: (m) => toastsZh.push(m),
        attachedImages: [],
        addImageAttachments: (imgs) => imgsZh.push(...imgs),
      },
      false,
    );
    expect(quotesZh).toHaveLength(0);
    expect(imgsZh).toHaveLength(0);
    expect(toastsZh).toContain('暂不支持该图片格式，仅支持 PNG、JPEG、WebP 和 GIF 图片');
    expect(toastsZh.some((m) => m.includes('二进制文件'))).toBe(false);

    const toastsEn: string[] = [];
    await attachFilesToComposerQuotes(
      [new File(['raw'], 'photo.heif', { type: '' }), new File(['<svg/>'], 'icon.svg', { type: '' })],
      { addQuote: vi.fn(), pushToast: (m) => toastsEn.push(m), attachedImages: [], addImageAttachments: vi.fn() },
      true,
    );
    expect(toastsEn).toContain('Unsupported image format. Only PNG, JPEG, WebP, and GIF images are supported.');
  });

  it('12. guards desktop/mobile IME Enter confirmation, Safari post-compositionend window, fast follow-up Enter, and blur recovery', () => {
    let nowMs = 1000;
    const guard = createImeCompositionGuard({ now: () => nowMs });

    expect(guard.isComposingKeyEvent({ key: 'Enter', nativeEvent: { isComposing: true } })).toBe(true);
    expect(guard.isComposingKeyEvent({ key: 'Process', nativeEvent: { isComposing: false } })).toBe(true);
    expect(guard.isComposingKeyEvent({ key: 'Enter', nativeEvent: { isComposing: false, keyCode: 229 } })).toBe(true);

    guard.onCompositionStart();
    expect(guard.isComposingKeyEvent({ key: 'Enter', nativeEvent: { isComposing: false } })).toBe(true);
    guard.onBlur();
    expect(guard.isComposingKeyEvent({ key: 'Enter', nativeEvent: { isComposing: false } })).toBe(false);

    guard.onCompositionStart();
    guard.onCompositionEnd({ timeStamp: 1000 });
    expect(guard.isComposingKeyEvent({ key: 'Enter', timeStamp: 1001, nativeEvent: { isComposing: false } })).toBe(true);
    expect(guard.isComposingKeyEvent({ key: 'Enter', timeStamp: 1020, nativeEvent: { isComposing: false } })).toBe(false);

    nowMs = 2000;
    guard.onCompositionStart();
    guard.onCompositionEnd({ timeStamp: 2000 });
    nowMs = 2060;
    expect(guard.isComposingKeyEvent({ key: 'Enter', timeStamp: 2060, nativeEvent: { isComposing: false } })).toBe(true);
    nowMs = 2080;
    expect(guard.isComposingKeyEvent({ key: 'Enter', timeStamp: 2080, nativeEvent: { isComposing: false } })).toBe(false);

    nowMs = 3000;
    guard.onCompositionStart();
    guard.onCompositionEnd({ timeStamp: 3000 });
    nowMs = 3015;
    expect(guard.isComposingKeyEvent({ key: 'a', timeStamp: 3015, nativeEvent: { isComposing: false } })).toBe(false);
    nowMs = 3030;
    expect(guard.isComposingKeyEvent({ key: 'Enter', timeStamp: 3030, nativeEvent: { isComposing: false } })).toBe(false);

    nowMs = 4000;
    guard.onCompositionStart();
    guard.onCompositionEnd({ timeStamp: 4000 });
    nowMs = 4120;
    expect(guard.isComposingKeyEvent({ key: 'Enter', timeStamp: 4120, nativeEvent: { isComposing: false } })).toBe(false);
    assertPostCompositionEscapeTabAndIdempotency();
  });
});
