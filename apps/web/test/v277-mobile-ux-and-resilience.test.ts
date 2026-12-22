import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { AgentHubActivityGroup } from '../src/components/AgentHubActivityGroup';
import { AgentHubComposer } from '../src/components/AgentHubComposer';
import { AgentHubMessageCard } from '../src/components/AgentHubMessageCard';
import { LiveTurnProgress } from '../src/components/LiveTurnProgress';
import { OsmatErrorBoundary } from '../src/components/OsmatErrorBoundary';
import { OsmatRemoteComposer } from '../src/components/OsmatRemoteComposer';
import { MessageActionRow } from '../src/components/TimelineMessageActions';
import type { OsmatProductStore } from '../src/types/product';

let mockedVoiceActive: boolean | null = null;
const observedVoiceScopes: Array<string | null> = [];

vi.mock('../src/components/ComposerToolbar', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/components/ComposerToolbar')>();
  return {
    ...actual,
    useComposerVoice: (...args: Parameters<typeof actual.useComposerVoice>) => {
      observedVoiceScopes.push(args[0]);
      if (mockedVoiceActive === null) return actual.useComposerVoice(...args);
      return {
        active: mockedVoiceActive,
        controls: createElement('div', { className: mockedVoiceActive ? 'composer-dictation' : 'composer-mic' }),
      };
    },
  };
});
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

  it('6. streamlines the three-dot message menu to metadata + Retry on both native and remote tracks', () => {
    const actionSrc = readFileSync(resolve(import.meta.dirname, '../src/components/TimelineMessageActions.tsx'), 'utf8');
    expect(actionSrc).not.toContain('从此处分支');
    expect(actionSrc).not.toContain('引用到输入');
    expect(actionSrc).toContain('msg-more-meta');
    expect(actionSrc).toContain('重试');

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

  it('9. keeps mobile local composer expanded and preserves dictation scope while voice input is active', () => {
    const mockStore = {
      activeSession: { sessionId: 'sess_local_1', workspacePath: '', workspaceLabel: '' },
      streamingRun: null,
      sessions: [],
      models: [{ id: 'anthropic/claude-opus-4-6', displayName: 'Claude Opus 4.6', provider: 'anthropic' }],
      agents: [{ id: 'osmat', label: 'Osmat', kind: 'builtin', available: true, launchable: true }],
      workspaces: [],
      selectedModelId: 'anthropic/claude-opus-4-6',
      selectedAgentId: 'osmat',
      selectedWorkspacePath: '',
      strengthProfile: 'auto',
      harnessMode: 'auto',
      effortLevel: 'medium',
      connectionMode: 'server-hub',
      hostCapabilities: { platform: 'android', workspaceRoot: '' },
      isRunning: false,
      runningSessionId: '',
      quotes: [],
      attachedImages: [],
      queuedPrompt: '',
      queuedPrompts: [],
      pendingApproval: null,
      skills: [],
      settings: { defaultModelId: 'anthropic/claude-opus-4-6' },
      setComposerText: () => {},
      clearQuotes: () => {},
      pushToast: () => {},
      sendPrompt: async () => {},
    } as unknown as OsmatProductStore;

    try {
      observedVoiceScopes.length = 0;
      mockedVoiceActive = true;
      const activeHtml = renderToStaticMarkup(
        createElement(
          I18nProvider,
          { locale: 'zh', setLocale: () => {} },
          createElement(OsmatRemoteComposer, {
            store: mockStore,
            isMobile: true,
            stageVisible: true,
            folded: true,
          }),
        ),
      );
      expect(observedVoiceScopes.at(-1)).toBeTruthy();
      expect(activeHtml).not.toContain('composer-folded-row');
      expect(activeHtml).toContain('composer-dictation');
      expect(activeHtml).toContain('<textarea');

      mockedVoiceActive = false;
      const idleFoldedHtml = renderToStaticMarkup(
        createElement(
          I18nProvider,
          { locale: 'zh', setLocale: () => {} },
          createElement(OsmatRemoteComposer, {
            store: mockStore,
            isMobile: true,
            stageVisible: true,
            folded: true,
          }),
        ),
      );
      expect(observedVoiceScopes.at(-1)).toBeTruthy();
      expect(idleFoldedHtml).toContain('composer-folded-row');
      expect(idleFoldedHtml).not.toContain('<textarea');
    } finally {
      mockedVoiceActive = null;
      observedVoiceScopes.length = 0;
    }
  });
});
