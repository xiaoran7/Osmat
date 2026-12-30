/**
 * Behavioral regression tests for remote image restoration and composer attachment intake:
 * 1. Mid-turn steer prompt image restoration (accepted command without receipt.result.turn.id)
 * 2. Desktop-offset turn shift (earlier desktop/CLI user message in same turn)
 * 3. Turnless canonical item image persistence across optimistic pruning & MAX_CACHED_CHARS eviction
 * 4. Mixed raster + non-raster image batch (SVG/HEIC + PNG) alignment across transcript & restoration
 * 5. Multi-image ordering fidelity across refresh and prune
 * 6. Clipboard file path echo detection (Windows drive, UNC, Unix, quoted, file:// with % + backslashes)
 * 7. Remote byte-limit scaling in readImageFilesAsAttachments when remoteEnvelope is omitted
 * 8. Welcome target switch canceling stale async attachment reads in useOsmatComposerAttachmentIntake
 * 9. handleTextareaPaste forwarding nextCursor to autocomplete cursor sync
 * 10. acceptSubmittedInputs passing onlyIds so attachments/quotes staged mid-create survive
 * Author: Tanner
 */
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { PersistentChatSession } from '@osmat/protocol';
import type { RemoteCommandRecord } from '@xiaoran7/agenthub-remote-core/fold';
import {
  readImageFilesAsAttachments,
  useOsmatComposerAttachmentIntake,
} from '../src/components/ComposerAuxiliaryBars';
import type { RemoteLaunchTarget } from '../src/components/ComposerRemoteTargetPicker';
import { codexDisplayItem } from '../src/lib/codexTranscript';
import { isClipboardFileNameEcho } from '../src/lib/composerAttachmentIntake';
import {
  mergeOptimisticTranscript,
  pruneReconciledOptimisticPrompts,
  type OptimisticRemotePrompt,
} from '../src/state/agentHubFsm';
import { setComposerTextValue } from '../src/state/ephemeralStores';
import * as productApiClient from '../src/state/productApiClient';
import { DEFAULT_PRODUCT_SETTINGS } from '../src/state/productApiClient';
import { useProductRunActions, type ProductRunActionsDeps } from '../src/state/productRunActions';
import { clearScopedItemsInRecord, resolveAttachmentScopeKey } from '../src/state/productSessionTree';
import {
  clearPromptImages,
  promptWithFiles,
  rememberSentImages,
  restorePromptImages,
} from '../src/state/remotePromptImages';
import type { ComposerImageAttachment, QuotedSnippet } from '../src/types/product';

const ORIGINAL_FETCH = globalThis.fetch;

afterEach(() => {
  clearPromptImages();
  vi.restoreAllMocks();
  globalThis.fetch = ORIGINAL_FETCH;
  setComposerTextValue('');
});

function makePngAttachment(name: string, data: string) {
  return { name, media_type: 'image/png', encoding: 'base64' as const, data };
}

function makeSendCommand(
  clientCmdId: string,
  text: string,
  attachments: Array<{ name: string; media_type: string; encoding: 'base64' | 'utf8'; data: string }>,
  opts?: { receiptTurnId?: string; expectedTurnId?: string; hub?: string; status?: string },
): RemoteCommandRecord {
  const cmd: Record<string, unknown> = {
    action: 'send_prompt',
    text,
    attachments,
  };
  if (opts?.expectedTurnId) cmd.expected_turn_id = opts.expectedTurnId;
  return {
    command: {
      client_cmd_id: clientCmdId,
      hub_session_id: opts?.hub ?? 'hub-1',
      host_generation: 'gen-1',
      command: cmd,
    },
    receipt: {
      status: opts?.status ?? 'accepted',
      ...(opts?.receiptTurnId ? { result: { turn: { id: opts.receiptTurnId } } } : {}),
    },
  } as unknown as RemoteCommandRecord;
}

describe('Remote prompt image restoration & mixed-format transcript alignment', () => {
  it('restores images for accepted mid-turn steer commands without receipt.result.turn.id', () => {
    const steerImg1 = makePngAttachment('steer-1.png', 'c3RlZXIx');
    const steerImg2 = makePngAttachment('steer-2.png', 'c3RlZXIy');
    const record = makeSendCommand('cmd-steer', '请顺便看这两张截图', [steerImg1, steerImg2], {
      expectedTurnId: 'turn-1',
    });

    const canonical = [
      {
        id: 'native-initial',
        kind: 'user' as const,
        turnId: 'turn-1',
        text: '初始问题',
      },
      {
        id: 'native-steer',
        kind: 'user' as const,
        turnId: 'turn-1',
        text:
          '[附件 steer-1.png: image/png (已保存至本地临时路径: [local_path_redacted])]\n' +
          '[附件 steer-2.png: image/png (已保存至本地临时路径: [local_path_redacted])]\n\n请顺便看这两张截图',
      },
    ];

    const restored = restorePromptImages(canonical, 'runner-1', 'hub-1', [record]);
    expect(restored[0]?.images).toBeUndefined();
    expect(restored[1]?.images?.map((img) => ({ name: img.name, data: img.data }))).toEqual([
      { name: 'steer-1.png', data: 'c3RlZXIx' },
      { name: 'steer-2.png', data: 'c3RlZXIy' },
    ]);
  });

  it('restores Osmat image prompts even when an earlier desktop/CLI user message shifts turn position', () => {
    const webImg = makePngAttachment('web-shot.png', 'd2Vic2hvdA==');
    const record = makeSendCommand('cmd-web', '分析这个界面', [webImg], {
      receiptTurnId: 'turn-7',
    });

    const canonical = [
      {
        id: 'desktop-msg-0',
        kind: 'user' as const,
        turnId: 'turn-7',
        text: '桌面端先发的消息',
      },
      {
        id: 'native-web-1',
        kind: 'user' as const,
        turnId: 'turn-7',
        text: '[附件 web-shot.png: image/png (已保存至本地临时路径: [local_path_redacted])]\n\n分析这个界面',
      },
    ];

    const restored = restorePromptImages(canonical, 'runner-1', 'hub-1', [record]);
    expect(restored[0]?.images).toBeUndefined();
    expect(restored[1]?.images?.map((img) => ({ name: img.name, data: img.data }))).toEqual([
      { name: 'web-shot.png', data: 'd2Vic2hvdA==' },
    ]);
  });

  it('retains turnless canonical images in original order after optimistic pruning and re-render', () => {
    const imgA = makePngAttachment('a.png', 'YWFh');
    const imgB = makePngAttachment('b.png', 'YmJi');
    const canonical = [
      {
        id: 'turnless-user-1',
        kind: 'user' as const,
        text:
          '[附件 a.png: image/png (已保存至本地临时路径: [local_path_redacted])]\n' +
          '[附件 b.png: image/png (已保存至本地临时路径: [local_path_redacted])]\n\n按顺序对比',
      },
    ];
    const opt: OptimisticRemotePrompt = {
      id: 'opt-1',
      clientCmdId: 'cmd-turnless',
      runnerId: 'runner-1',
      hubSessionId: 'hub-1',
      text: '按顺序对比',
      createdAt: 1,
      status: 'sent',
      attachments: [imgA, imgB],
    };

    const firstMerge = mergeOptimisticTranscript(canonical, [opt], 'runner-1', 'hub-1', []);
    expect(firstMerge[0]?.images?.map((img) => img.name)).toEqual(['a.png', 'b.png']);

    const remaining = pruneReconciledOptimisticPrompts([opt], canonical, 'runner-1', 'hub-1', []);
    expect(remaining).toEqual([]);

    const afterPrune = mergeOptimisticTranscript(canonical, remaining, 'runner-1', 'hub-1', []);
    expect(afterPrune[0]?.images?.map((img) => ({ name: img.name, data: img.data }))).toEqual([
      { name: 'a.png', data: 'YWFh' },
      { name: 'b.png', data: 'YmJi' },
    ]);
  });

  it('restores turnless accepted command images via rememberSentImages when command data is stripped', () => {
    const img = makePngAttachment('only.png', 'b25seQ==');
    rememberSentImages('runner-1', 'hub-1', 'cmd-tl-2', [img]);
    const strippedRecord = makeSendCommand('cmd-tl-2', '无 turn 恢复', [{ ...img, data: '' }]);
    const canonical = [
      {
        id: 'native-tl-2',
        kind: 'user' as const,
        text: '[附件 only.png: image/png (已保存至本地临时路径: [local_path_redacted])]\n\n无 turn 恢复',
      },
    ];

    const restored = restorePromptImages(canonical, 'runner-1', 'hub-1', [strippedRecord]);
    expect(restored[0]?.images?.[0]?.data).toBe('b25seQ==');

    // Persists on subsequent snapshot even without commands
    const refreshed = restorePromptImages(canonical, 'runner-1', 'hub-1', []);
    expect(refreshed[0]?.images?.[0]?.data).toBe('b25seQ==');
  });

  it('evicts oldest turnless cached entries when exceeding MAX_CACHED_CHARS', () => {
    const bigChunk = 'A'.repeat(10 * 1024 * 1024); // 10M chars per entry; 3 entries > 24M MAX_CACHED_CHARS
    const items = [1, 2, 3].map((idx) => ({
      id: `turnless-big-${idx}`,
      kind: 'user' as const,
      text: `[附件 big-${idx}.png: image/png (已保存至本地临时路径: [local_path_redacted])]\n\nmsg ${idx}`,
    }));
    items.forEach((item, idx) => {
      const matched = new Map([[item, [{ name: `big-${idx + 1}.png`, media_type: 'image/png', data: bigChunk }]]]);
      const restored = restorePromptImages([item], 'runner-1', 'hub-1', [], matched);
      expect(restored[0]?.images?.[0]?.data.length).toBe(bigChunk.length);
    });

    // Entry 1 should have been evicted by MAX_CACHED_CHARS while entry 3 remains cached
    expect(restorePromptImages([items[0]!], 'runner-1', 'hub-1', [])[0]?.images).toBeUndefined();
    expect(restorePromptImages([items[2]!], 'runner-1', 'hub-1', [])[0]?.images?.[0]?.data.length).toBe(bigChunk.length);
  });

  it('treats non-raster SVG and HEIC headers as regular files while preserving PNG previews in mixed batches', () => {
    const svg = { name: 'icon.svg', media_type: 'image/svg+xml', encoding: 'base64' as const, data: 'PHN2Zz4=' };
    const heic = { name: 'photo.heic', media_type: 'image/heic', encoding: 'base64' as const, data: 'aGVpYw==' };
    const png = makePngAttachment('screen.png', 'cG5nZGF0YQ==');

    const rawText =
      '[附件 icon.svg: image/svg+xml (已保存至本地临时路径: [local_path_redacted])]\n' +
      '[附件 photo.heic: image/heic (已保存至本地临时路径: [local_path_redacted])]\n' +
      '[附件 screen.png: image/png (已保存至本地临时路径: [local_path_redacted])]\n\n核对混合附件';

    const display = codexDisplayItem({ id: 'mix-1', kind: 'user', text: rawText });
    expect(display.text).toBe(promptWithFiles('核对混合附件', [svg, heic, png]));
    expect(display.text).toBe('[附件: icon.svg] [附件: photo.heic]\n核对混合附件');
    expect(display.imageNames).toEqual(['screen.png']);
    expect(display.missingImageCount).toBe(1);

    const opt: OptimisticRemotePrompt = {
      id: 'opt-mix',
      clientCmdId: 'cmd-mix',
      runnerId: 'runner-1',
      hubSessionId: 'hub-1',
      text: '核对混合附件',
      createdAt: 1,
      status: 'sent',
      attachments: [svg, heic, png],
    };
    const canonical = [{ id: 'mix-1', kind: 'user' as const, turnId: 'turn-mix', text: rawText }];

    const merged = mergeOptimisticTranscript(canonical, [opt], 'runner-1', 'hub-1', []);
    expect(merged).toHaveLength(1);
    expect(merged[0]?.images?.map((img) => ({ name: img.name, data: img.data }))).toEqual([
      { name: 'screen.png', data: 'cG5nZGF0YQ==' },
    ]);
    expect(pruneReconciledOptimisticPrompts([opt], canonical, 'runner-1', 'hub-1', [])).toEqual([]);
  });

  it('restores sent raster images after clearPromptImages for accepted, running, and succeeded receipts (normalized) while skipping non-committed receipts', () => {
    const img1 = makePngAttachment('first.png', 'Zmlyc3Q=');
    const img2 = makePngAttachment('second.png', 'c2Vjb25k');
    const canonical = [
      {
        id: 'native-reload-1',
        kind: 'user' as const,
        turnId: 'turn-reload',
        text:
          '[附件 first.png: image/png (已保存至本地临时路径: [local_path_redacted])]\n' +
          '[附件 second.png: image/png (已保存至本地临时路径: [local_path_redacted])]\n\n请检查两张图',
      },
    ];

    for (const status of ['accepted', 'running', 'succeeded', ' Succeeded ', 'RUNNING']) {
      clearPromptImages();
      const record = makeSendCommand(`cmd-${status.trim()}`, '请检查两张图', [img1, img2], {
        receiptTurnId: 'turn-reload',
        status,
      });
      const restored = restorePromptImages(canonical, 'runner-1', 'hub-1', [record]);
      expect(restored[0]?.images?.map((img) => ({ name: img.name, data: img.data }))).toEqual([
        { name: 'first.png', data: 'Zmlyc3Q=' },
        { name: 'second.png', data: 'c2Vjb25k' },
      ]);
    }

    for (const status of ['failed', 'rejected', 'indeterminate', '']) {
      clearPromptImages();
      const record = makeSendCommand(`cmd-skip-${status || 'empty'}`, '请检查两张图', [img1, img2], {
        receiptTurnId: 'turn-reload',
        status,
      });
      const restored = restorePromptImages(canonical, 'runner-1', 'hub-1', [record]);
      expect(restored[0]?.images).toBeUndefined();
    }
  });
});

describe('Clipboard path echo suppression & remote byte-unit quota accuracy', () => {
  it('suppresses Windows drive, UNC, Unix, quoted, and %-encoded/broken file:// echoes without dropping real text', () => {
    const clip = new File(['png'], 'clip.png', { type: 'image/png' });
    const clipSpace = new File(['png'], 'my clip.png', { type: 'image/png' });

    expect(isClipboardFileNameEcho('C:\\Users\\example\\Pictures\\clip.png', [clip])).toBe(true);
    expect(isClipboardFileNameEcho('"C:\\Users\\example\\Pictures\\clip.png"', [clip])).toBe(true);
    expect(isClipboardFileNameEcho('D:/Shots/clip.png', [clip])).toBe(true);
    expect(isClipboardFileNameEcho('\\\\fileserver\\share\\shots\\clip.png', [clip])).toBe(true);
    expect(isClipboardFileNameEcho('"\\\\fileserver\\share\\shots\\clip.png"', [clip])).toBe(true);
    expect(isClipboardFileNameEcho('/Users/example/Desktop/clip.png', [clip])).toBe(true);
    expect(isClipboardFileNameEcho("'/Users/example/My Shots/my clip.png'", [clipSpace])).toBe(true);
    expect(isClipboardFileNameEcho('file:///C:\\Users\\100%\\clip.png', [clip])).toBe(true);
    expect(isClipboardFileNameEcho('"C:\\Users\\example\\clip.png"\r\n"/tmp/my clip.png"', [clip, clipSpace])).toBe(true);

    // Must NOT treat real user text mentioning paths or filenames as an echo
    expect(isClipboardFileNameEcho('请看 C:\\Users\\example\\Pictures\\clip.png', [clip])).toBe(false);
    expect(isClipboardFileNameEcho('Check /Users/example/Desktop/clip.png please', [clip])).toBe(false);
    expect(isClipboardFileNameEcho('C:\\Users\\example\\Pictures\\other.png', [clip])).toBe(false);
  });

  it('converts existingBytes to base64 byte scale when remote=true without remoteEnvelope', async () => {
    // 6 MiB raw existing -> 8 MiB base64; adding 3 MiB raw -> +4 MiB base64 = 12 MiB > 10 MiB limit
    const existingRawBytes = 6 * 1024 * 1024;
    const incoming = new File([new Uint8Array(3 * 1024 * 1024)], 'next.png', { type: 'image/png' });

    const result = await readImageFilesAsAttachments([incoming], existingRawBytes, true);
    expect(result.images).toHaveLength(0);
    expect(result.rejected).toEqual([{ name: 'next.png', reason: 'limit_exceeded' }]);
  });
});

describe('Welcome target switch staleness, paste cursor sync, and onlyIds clearing', () => {
  it('cancels stale async attachment reads when Welcome remote target switches mid-read', async () => {
    let resolveRead!: (buf: ArrayBuffer) => void;
    const slowFile = new File([new Uint8Array([0x89, 0x50, 0x4e, 0x47])], 'slow.png', { type: 'image/png' });
    Object.defineProperty(slowFile, 'arrayBuffer', {
      value: () => new Promise<ArrayBuffer>((resolve) => { resolveRead = resolve; }),
    });

    const addImageAttachments = vi.fn();
    const pushToast = vi.fn();
    const draftScopeKeyRef = { current: 'local:welcome' };
    const composerTextRef = { current: '' };
    const textareaRef = { current: null };
    const targetA: RemoteLaunchTarget = {
      runnerId: 'runner-a',
      runnerName: 'PC-A',
      workspacePath: 'ws-a',
      displayPath: 'D:/A',
      label: 'A',
      agentType: 'codex',
      agentLabel: 'Codex',
    };
    const targetB: RemoteLaunchTarget = {
      ...targetA,
      runnerId: 'runner-b',
      runnerName: 'PC-B',
      workspacePath: 'ws-b',
      label: 'B',
    };
    const intakeScopeKeyRef = { current: 'local:welcome|remote:runner-a|ws-a|codex' };

    let handleFileInputChange!: (e: { target: { files: File[]; value: string } }) => void;
    function Harness({ target }: { target: RemoteLaunchTarget }) {
      const hook = useOsmatComposerAttachmentIntake({
        store: {
          addQuote: vi.fn(),
          pushToast,
          attachedImages: [],
          addImageAttachments,
          quotes: [],
          setComposerText: vi.fn(),
        },
        isEn: false,
        attachedImages: [],
        draftScopeKey: 'local:welcome',
        draftScopeKeyRef,
        intakeScopeKey: intakeScopeKeyRef.current,
        intakeScopeKeyRef,
        composerTextRef,
        textareaRef,
        activeRemoteLaunch: target,
        activeRemoteRunner: null,
        activeRemoteAgentId: target.agentType,
        remoteModelId: '',
        effectiveRemoteEffort: '',
        remotePermissionMode: 'default',
      });
      handleFileInputChange = hook.handleFileInputChange as unknown as typeof handleFileInputChange;
      return null;
    }

    renderToStaticMarkup(createElement(Harness, { target: targetA }));
    handleFileInputChange({ target: { files: [slowFile], value: 'C:\\fakepath\\slow.png' } });
    await Promise.resolve();
    await Promise.resolve();

    // Switch Welcome remote target while slowFile.arrayBuffer() is still pending
    intakeScopeKeyRef.current = `local:welcome|remote:${targetB.runnerId}|${targetB.workspacePath}|${targetB.agentType}`;
    resolveRead(new Uint8Array([0x89, 0x50, 0x4e, 0x47]).buffer);
    await new Promise((resolve) => setTimeout(resolve, 10));

    expect(addImageAttachments).not.toHaveBeenCalled();
    expect(pushToast).not.toHaveBeenCalled();
  });

  it('forwards nextCursor from handleTextareaPaste to sync autocomplete cursor state', () => {
    const onPasteCursorChange = vi.fn();
    const setComposerText = vi.fn();
    const composerTextRef = { current: 'hi ' };
    const textarea = {
      selectionStart: 3,
      selectionEnd: 3,
      setSelectionRange: vi.fn(),
    } as unknown as HTMLTextAreaElement;
    const textareaRef = { current: textarea };
    const draftScopeKeyRef = { current: 'local:welcome' };

    let handleTextareaPaste!: (e: unknown) => void;
    function Harness() {
      const hook = useOsmatComposerAttachmentIntake({
        store: {
          addQuote: vi.fn(),
          pushToast: vi.fn(),
          attachedImages: [],
          addImageAttachments: vi.fn(),
          quotes: [],
          setComposerText,
        },
        isEn: false,
        attachedImages: [],
        draftScopeKey: 'local:welcome',
        draftScopeKeyRef,
        composerTextRef,
        textareaRef,
        onPasteCursorChange,
        activeRemoteLaunch: null,
        activeRemoteRunner: null,
        activeRemoteAgentId: '',
        remoteModelId: '',
        effectiveRemoteEffort: '',
        remotePermissionMode: 'default',
      });
      handleTextareaPaste = hook.handleTextareaPaste as unknown as typeof handleTextareaPaste;
      return null;
    }

    renderToStaticMarkup(createElement(Harness));
    const png = new File(['png'], 'paste.png', { type: 'image/png' });
    handleTextareaPaste({
      preventDefault: vi.fn(),
      currentTarget: textarea,
      clipboardData: {
        items: [{ kind: 'file', type: 'image/png', getAsFile: () => png }],
        getData: (fmt: string) => (fmt === 'text/plain' ? '/review' : ''),
      },
    });

    expect(setComposerText).toHaveBeenCalledWith('hi /review');
    expect(onPasteCursorChange).toHaveBeenCalledWith('hi /review'.length);
  });

  it('clears only submitted quote/image IDs in acceptSubmittedInputs so attachments added during createProductSession survive', async () => {
    let resolveCreate!: (session: PersistentChatSession) => void;
    vi.spyOn(productApiClient, 'createProductSession').mockImplementationOnce(
      () => new Promise<PersistentChatSession>((resolve) => { resolveCreate = resolve; }),
    );
    globalThis.fetch = vi.fn(async () => new Response(
      'event: run_done\ndata: {"ok":true,"runId":"r1","sessionId":"sess_new","modelId":"openai/gpt-5.4","turns":1,"text":"done","todos":[]}\n\n',
      { status: 200, headers: { 'Content-Type': 'text/event-stream' } },
    )) as unknown as typeof fetch;

    const welcomeScope = resolveAttachmentScopeKey('');
    const quotesByScopeRef: { current: Record<string, QuotedSnippet[]> } = {
      current: { [welcomeScope]: [{ id: 'qt_1', label: 'a.txt', text: 'alpha' }] },
    };
    const imagesByScopeRef: { current: Record<string, ComposerImageAttachment[]> } = {
      current: {
        [welcomeScope]: [
          { id: 'img_1', name: '1.png', mediaType: 'image/png', dataBase64: 'AQ==', sizeBytes: 1 },
        ],
      },
    };
    const clearQuotes = vi.fn((scopeSessionId?: string, onlyIds?: ReadonlyArray<string>) => {
      const scope = resolveAttachmentScopeKey(scopeSessionId ?? '');
      quotesByScopeRef.current = clearScopedItemsInRecord(quotesByScopeRef.current, scope, onlyIds);
    });
    const clearImageAttachments = vi.fn((scopeSessionId?: string, onlyIds?: ReadonlyArray<string>) => {
      const scope = resolveAttachmentScopeKey(scopeSessionId ?? '');
      imagesByScopeRef.current = clearScopedItemsInRecord(imagesByScopeRef.current, scope, onlyIds);
    });

    let sendPrompt!: () => Promise<boolean>;
    function Harness() {
      const deps: ProductRunActionsDeps = {
        connectionMode: 'server-hub',
        settings: DEFAULT_PRODUCT_SETTINGS,
        hostCapabilities: { platform: 'windows', workspaceRoot: 'D:/DemoSpace' },
        models: [],
        selectedWorkspacePath: 'D:/DemoSpace',
        selectedAgentId: 'osmat',
        strengthProfile: 'auto',
        selectedModelId: 'openai/gpt-5.4',
        effortLevel: 'medium',
        harnessMode: 'auto',
        executionPlane: 'cloud-hub',
        activeSessionIdRef: { current: '' },
        sessionsRef: { current: [] },
        streamingRunRef: { current: null },
        queuedBySessionRef: { current: {} },
        quotesByScopeRef,
        imagesByScopeRef,
        deletedSessionIdsRef: { current: new Set() },
        startingRunRef: { current: false },
        runEpochRef: { current: 1 },
        manualAbortedRef: { current: false },
        runAbortRef: { current: null },
        activeRunSettledRef: { current: null },
        sendPromptRef: { current: async () => false },
        pendingApproval: null,
        pendingApprovals: [],
        setActiveSessionId: vi.fn(),
        setActivePageState: vi.fn(),
        setSessions: vi.fn(),
        setStreamingRun: vi.fn(),
        setQueuedBySession: vi.fn(),
        setPendingApprovals: vi.fn(),
        setCheckpoints: vi.fn(),
        setCompiledPrompt: vi.fn(),
        setLastRunAborted: vi.fn(),
        enqueuePrompt: vi.fn(),
        removeQueuedPrompt: vi.fn(),
        refreshAgentHub: vi.fn(async () => {}),
        refreshBootstrap: vi.fn(async () => {}),
        clearQuotes,
        clearImageAttachments,
        pushToast: vi.fn(),
      };
      const actions = useProductRunActions(deps);
      sendPrompt = () => actions.sendPrompt();
      return null;
    }

    renderToStaticMarkup(createElement(Harness));
    setComposerTextValue('first prompt');
    const pendingSend = sendPrompt();
    await Promise.resolve();

    // User stages a second quote and second image while createProductSession is still pending
    quotesByScopeRef.current[welcomeScope] = [
      ...quotesByScopeRef.current[welcomeScope]!,
      { id: 'qt_2', label: 'b.txt', text: 'beta' },
    ];
    imagesByScopeRef.current[welcomeScope] = [
      ...imagesByScopeRef.current[welcomeScope]!,
      { id: 'img_2', name: '2.png', mediaType: 'image/png', dataBase64: 'Ag==', sizeBytes: 1 },
    ];

    const now = '2026-12-25T00:00:00.000Z';
    resolveCreate({
      sessionId: 'sess_new',
      title: 'first prompt',
      createdAt: now,
      updatedAt: now,
      agentId: 'osmat',
      strengthProfile: 'auto',
      modelId: 'openai/gpt-5.4',
      harnessMode: 'pi-sovereign',
      executionPlane: 'hub',
      entries: [],
      todos: [],
      checkpoints: [],
    });

    expect(await pendingSend).toBe(true);
    expect(clearQuotes).toHaveBeenCalledWith('', ['qt_1']);
    expect(clearImageAttachments).toHaveBeenCalledWith('', ['img_1']);
    expect(quotesByScopeRef.current[welcomeScope]?.map((q) => q.id)).toEqual(['qt_2']);
    expect(imagesByScopeRef.current[welcomeScope]?.map((i) => i.id)).toEqual(['img_2']);
  });
});
