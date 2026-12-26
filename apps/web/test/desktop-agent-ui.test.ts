import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';

type MinimalHookHarness = {
  state: unknown;
  initialized: boolean;
  cleanup: (() => void) | void;
  pendingEffect: (() => void | (() => void)) | null;
};
let activeHookHarness: MinimalHookHarness | null = null;

vi.mock('react', async (importOriginal) => {
  const actual = await importOriginal<typeof import('react')>();
  return {
    ...actual,
    useState<T>(initial: T | (() => T)) {
      const h = activeHookHarness;
      if (!h) return actual.useState(initial);
      if (!h.initialized) {
        h.state = typeof initial === 'function' ? (initial as () => T)() : initial;
        h.initialized = true;
      }
      const setState = (next: T | ((prev: T) => T)) => {
        h.state = typeof next === 'function' ? (next as (prev: T) => T)(h.state as T) : next;
      };
      return [h.state as T, setState] as const;
    },
    useEffect(create: () => void | (() => void), deps?: unknown[]) {
      const h = activeHookHarness;
      if (!h) return actual.useEffect(create, deps);
      h.pendingEffect = create;
    },
  };
});

import type { SessionTreeEntry, SkillDocument, WorkspaceTreeFileItem } from '@osmat/protocol';
import { attachFilesToComposerQuotes, readImageFilesAsAttachments } from '../src/components/ComposerAuxiliaryBars';
import {
  applyAutocompleteSelectionToText,
  applyAutocompleteSelectionWithCursor,
  resolveComposerAutocomplete,
} from '../src/components/ComposerSlashAndFileMenu';
import { LiveTurnProgress } from '../src/components/LiveTurnProgress';
import { SettingsSystemPanel } from '../src/components/SettingsPluginsAndSystemPanels';
import { buildTimelineBlocks, ToolGroupCard } from '../src/components/TimelineToolGroupCard';
import { I18nProvider } from '../src/i18n/messages';
import { DEFAULT_UI_PREFS } from '../src/state/uiPreferences';
import type { OsmatProductStore } from '../src/types/product';
import { dispatchOsmatNotification } from '../src/state/notificationsBridge';
import {
  appendQueuedItemToRecord,
  createQueuedFollowUpItem,
  getSessionActiveBranchEntries,
  buildSiblingBranchIndex,
  shiftSessionQueueHead,
} from '../src/state/productSessionTree';
import {
  normalizeIncomingFrame,
  resetAndroidLoopbackTokenCacheForTest,
  setDesktopHubToken,
  withAndroidLoopbackAuth,
  type NormalizedRunStreamEvent,
} from '../src/state/productSseClient';
import { resolveActiveCaptionPayload } from '../src/utils/tauriHostBridge';
import { createAgentHubWakeController, type WakeExecutionContext } from '../src/state/agentHubWake';
import { registerWakeFreshnessListeners } from '../src/state/useProductStoreAux';
import { OSMAT_POWER_RESUMED_EVENT, useNetworkStatus } from '../src/utils/experienceContinuity';

const origWindow = (globalThis as { window?: unknown }).window;
const origDocument = (globalThis as { document?: unknown }).document;
const origNavigatorDesc = Object.getOwnPropertyDescriptor(globalThis, 'navigator');

afterEach(() => {
  activeHookHarness = null;
  resetAndroidLoopbackTokenCacheForTest();
  (globalThis as { window?: unknown }).window = origWindow;
  (globalThis as { document?: unknown }).document = origDocument;
  if (origNavigatorDesc) Object.defineProperty(globalThis, 'navigator', origNavigatorDesc);
});

describe('@osmat/web desktop agent UI parity', () => {
  it('injects X-Osmat-Token for desktop :4390 hub only when desktop token is set and isolates Android :4391 tokens', () => {
    (globalThis as { window?: unknown }).window = {
      location: { hostname: 'tauri.localhost', protocol: 'http:', port: '', search: '' },
    };
    setDesktopHubToken('desk_tok_abc');
    const hubReq = withAndroidLoopbackAuth('http://127.0.0.1:4390/v1/product/bootstrap');
    expect(new Headers(hubReq.headers).get('X-Osmat-Token')).toBe('desk_tok_abc');

    const relReq = withAndroidLoopbackAuth('/v1/runs/stream', { method: 'POST' });
    expect(new Headers(relReq.headers).get('X-Osmat-Token')).toBe('desk_tok_abc');

    const extReq = withAndroidLoopbackAuth('https://api.example.com/v1/models');
    expect(new Headers(extReq.headers).get('X-Osmat-Token')).toBeNull();

    // Reset clears cached desktop token cleanly
    resetAndroidLoopbackTokenCacheForTest();
    const afterReset = withAndroidLoopbackAuth('http://127.0.0.1:4390/v1/product/bootstrap');
    expect(new Headers(afterReset.headers).get('X-Osmat-Token')).toBeNull();
  });

  it('keeps LiveTurnProgress visible during active foreground tools even while isStreamingAssistant is true', () => {
    const runningHtml = renderToStaticMarkup(
      createElement(
        I18nProvider,
        { locale: 'zh', setLocale: () => {} },
        createElement(LiveTurnProgress, {
          items: [{ id: 'fg-1', kind: 'tool', title: 'exec_shell', command: 'npm test', status: 'running' }],
          isTurnExecuting: true,
          isStreamingAssistant: true,
        }),
      ),
    );
    expect(runningHtml).toContain('remote-turn-shimmer-row');

    const textOnlyHtml = renderToStaticMarkup(
      createElement(
        I18nProvider,
        { locale: 'zh', setLocale: () => {} },
        createElement(LiveTurnProgress, {
          items: [],
          isTurnExecuting: true,
          isStreamingAssistant: true,
        }),
      ),
    );
    expect(textOnlyHtml).toContain('正在回复');
    expect(textOnlyHtml).not.toContain('正在思考');
  });

  it('preserves turn_start, tool_output_delta, approval_needed metadata & approval_resolved in normalizeIncomingFrame', () => {
    const events: NormalizedRunStreamEvent[] = [];
    normalizeIncomingFrame('turn_start', { type: 'turn_start', runId: 'r1', sessionId: 's1', turn: 2 }, 's1', 'm1', (e) => events.push(e));
    normalizeIncomingFrame(
      'tool_output_delta',
      { type: 'tool_output_delta', runId: 'r1', sessionId: 's1', turn: 2, toolCallId: 'tc1', toolName: 'exec_shell', stream: 'stdout', delta: 'ok\n' },
      's1', 'm1', (e) => events.push(e),
    );
    normalizeIncomingFrame(
      'approval_needed',
      { type: 'approval_needed', runId: 'r1', sessionId: 's1', turn: 2, approvalId: 'appr_9', toolCallId: 'tc1', toolName: 'exec_shell', input: { command: 'rm -rf tmp' }, code: 'POLICY', reason: 'Confirm', risk: 'high' },
      's1', 'm1', (e) => events.push(e),
    );
    normalizeIncomingFrame(
      'approval_resolved',
      { type: 'approval_resolved', runId: 'r1', sessionId: 's1', turn: 2, approvalId: 'appr_9', toolCallId: 'tc1', toolName: 'exec_shell', approved: true },
      's1', 'm1', (e) => events.push(e),
    );
    expect(events[0]).toMatchObject({ type: 'turn_start', turn: 2 });
    expect(events[1]).toMatchObject({ type: 'tool_output_delta', toolCallId: 'tc1', delta: 'ok\n' });
    expect(events[2]).toMatchObject({ type: 'approval_needed', approvalId: 'appr_9', risk: 'high', input: { command: 'rm -rf tmp' } });
    expect(events[3]).toMatchObject({ type: 'approval_resolved', approvalId: 'appr_9', approved: true });
  });

  it('renders earlier-turn ToolGroupCards chronologically above intermediate assistant messages during multi-turn streaming', () => {
    const entries: SessionTreeEntry[] = [
      { id: 'u1', parentId: null, timestamp: '2026-12-09T00:00:00Z', kind: 'user', harnessMode: 'pi-sovereign', content: 'Fix bug' },
      { id: 'tc1', parentId: 'u1', timestamp: '2026-12-09T00:00:01Z', kind: 'tool_call', harnessMode: 'pi-sovereign', toolName: 'read_file', toolStatus: 'completed' },
      { id: 'tr1', parentId: 'tc1', timestamp: '2026-12-09T00:00:02Z', kind: 'tool_result', harnessMode: 'pi-sovereign', toolName: 'read_file', toolStatus: 'completed', content: 'code' },
      { id: 'a1', parentId: 'tr1', timestamp: '2026-12-09T00:00:03Z', kind: 'assistant', harnessMode: 'pi-sovereign', content: 'Found it, running tests now.' },
      { id: 'tc2', parentId: 'a1', timestamp: '2026-12-09T00:00:04Z', kind: 'tool_call', harnessMode: 'pi-sovereign', toolName: 'exec_shell', toolStatus: 'running' },
    ];
    const blocks = buildTimelineBlocks(entries, true, true);
    expect(blocks.map((b) => (b.kind === 'tool_group' ? `tools:${b.items[0]?.toolName}` : b.entry.kind))).toEqual([
      'user',
      'tools:read_file',
      'assistant',
    ]);
  });

  it('accepts a large batch of tiny photos and counts bytes already in the draft', async () => {
    const photos = Array.from({ length: 24 }, (_, index) => new File(['1234'], `${index}.png`, { type: 'image/png' }));
    const local = 20 * 1024 * 1024;
    const remote = 10 * 1024 * 1024;
    const result = await readImageFilesAsAttachments(photos, local - 96);
    expect(result.images.map(image => image.name)).toEqual(photos.map(file => file.name));
    expect((await readImageFilesAsAttachments(photos, local - 95)).rejected).toHaveLength(1);
    const remoteRawBudget = Math.floor(((remote - 192) * 3) / 4);
    expect((await readImageFilesAsAttachments(photos, remoteRawBudget, true)).images).toHaveLength(24);
    expect((await readImageFilesAsAttachments(photos, remoteRawBudget + 1, true)).rejected).toHaveLength(1);
    const addImageAttachments = vi.fn();
    const pushToast = vi.fn();
    const huge = new File([new Uint8Array(5 * 1024 * 1024 + 1)], 'big.png', { type: 'image/png' });
    await attachFilesToComposerQuotes([...photos, huge], { addQuote: vi.fn(), addImageAttachments, pushToast, attachedImages: [] }, false);
    expect(addImageAttachments).not.toHaveBeenCalled();
    expect(pushToast).toHaveBeenCalledWith(expect.stringContaining('5 MiB'));
  });

  it('encodes valid PNG files to base64 attachments and rejects unsupported binaries cleanly without fake placeholder text', async () => {
    const pngBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    const pngFile = new File([pngBytes], 'screen.png', { type: 'image/png' });
    const binFile = new File([new Uint8Array([0x4d, 0x5a, 0x90, 0x00])], 'installer.exe', { type: 'application/octet-stream' });

    const direct = await readImageFilesAsAttachments([pngFile, binFile], 0);
    expect(direct.images).toHaveLength(1);
    expect(direct.images[0]?.mediaType).toBe('image/png');
    expect(direct.images[0]?.dataBase64.length).toBeGreaterThan(4);
    expect(direct.rejected[0]).toEqual({ name: 'installer.exe', reason: 'unsupported_type' });

    const quotes: Array<{ label: string; text: string }> = [];
    const addedImages: unknown[] = [];
    const toasts: string[] = [];
    await attachFilesToComposerQuotes(
      [pngFile, binFile],
      {
        addQuote: (label, text) => quotes.push({ label, text }),
        pushToast: (msg) => toasts.push(msg),
        attachedImages: [],
        addImageAttachments: (imgs) => addedImages.push(...imgs),
      },
      false,
    );
    expect(quotes).toHaveLength(0);
    expect(addedImages).toHaveLength(1);
    expect(toasts.some((t) => t.includes('暂不支持直接附加该二进制文件'))).toBe(true);
  });

  it('projects Pi non-destructive session tree branches, computes < 1/2 > siblings, and preserves flat legacy fixtures', () => {
    const tree: SessionTreeEntry[] = [
      { id: 'u1', parentId: null, timestamp: '2026-12-10T00:00:00Z', kind: 'user', harnessMode: 'pi-sovereign', content: 'First prompt' },
      { id: 'a1', parentId: 'u1', timestamp: '2026-12-10T00:00:01Z', kind: 'assistant', harnessMode: 'pi-sovereign', content: 'Reply 1' },
      { id: 'u2a', parentId: 'a1', timestamp: '2026-12-10T00:00:02Z', kind: 'user', harnessMode: 'pi-sovereign', content: 'Follow-up v1' },
      { id: 'a2a', parentId: 'u2a', timestamp: '2026-12-10T00:00:03Z', kind: 'assistant', harnessMode: 'pi-sovereign', content: 'Answer v1' },
      { id: 'u2b', parentId: 'a1', timestamp: '2026-12-10T00:00:04Z', kind: 'user', harnessMode: 'pi-sovereign', content: 'Follow-up v2 (edited)' },
      { id: 'a2b', parentId: 'u2b', timestamp: '2026-12-10T00:00:05Z', kind: 'assistant', harnessMode: 'pi-sovereign', content: 'Answer v2' },
    ];

    expect(getSessionActiveBranchEntries(tree).map((e) => e.id)).toEqual(['u1', 'a1', 'u2b', 'a2b']);
    expect(getSessionActiveBranchEntries(tree, 'a2a').map((e) => e.id)).toEqual(['u1', 'a1', 'u2a', 'a2a']);

    const branches = buildSiblingBranchIndex(tree);
    const sib2 = branches.get('u2b');
    expect(sib2).toMatchObject({ index: 1, total: 2, prevLeafId: 'a2a', nextLeafId: null });
    const sib1 = branches.get('u2a');
    expect(sib1).toMatchObject({ index: 0, total: 2, prevLeafId: null, nextLeafId: 'a2b' });

    // Flat legacy fixtures (all parentId === null) remain untouched
    const flat: SessionTreeEntry[] = [
      { id: 'f1', parentId: null, timestamp: '2026-12-10T00:00:00Z', kind: 'user', harnessMode: 'pi-sovereign', content: 'Hi' },
      { id: 'f2', parentId: null, timestamp: '2026-12-10T00:00:01Z', kind: 'assistant', harnessMode: 'pi-sovereign', content: 'Hello' },
    ];
    expect(getSessionActiveBranchEntries(flat).map((e) => e.id)).toEqual(['f1', 'f2']);
    // Missing or explicit null activeLeafId returns [] (matching @osmat/protocol projectActiveBranchEntries)
    expect(getSessionActiveBranchEntries(tree, 'nonexistent-leaf-id')).toEqual([]);
    expect(getSessionActiveBranchEntries(tree, null)).toEqual([]);
  });

  it('matches / slash commands + skills and @file fuzzy workspace paths, and preserves images across multi-item queues', () => {
    const skills: SkillDocument[] = [
      {
        id: 'code-audit', name: 'Code Audit', category: 'code', summary: 'Run security audit',
        content: 'Audit code', builtin: false, enabled: true, autoLoad: false,
        requiresTools: [], scanStatus: 'clean', scanFindings: [], updatedAt: '2026-12-10T00:00:00Z',
      },
    ];
    const files: WorkspaceTreeFileItem[] = [
      { path: 'src', name: 'src', isDir: true, sizeBytes: 0, updatedAt: '' },
      { path: 'src/auth/login.ts', name: 'login.ts', isDir: false, sizeBytes: 420, updatedAt: '' },
      { path: 'src/index.ts', name: 'index.ts', isDir: false, sizeBytes: 120, updatedAt: '' },
    ];

    const slash = resolveComposerAutocomplete({ text: '/com', skills, workspaceFiles: files, isEn: false });
    expect(slash?.mode).toBe('slash');
    expect(slash?.items[0]?.label).toBe('/compact');

    const skillSlash = resolveComposerAutocomplete({ text: '/audit', skills, workspaceFiles: files, isEn: false });
    expect(skillSlash?.items.some((i) => i.label === '/code-audit')).toBe(true);

    const fileAt = resolveComposerAutocomplete({ text: 'Check @log', skills, workspaceFiles: files, isEn: false });
    expect(fileAt?.mode).toBe('file');
    expect(fileAt?.items[0]?.label).toBe('@src/auth/login.ts');
    expect(applyAutocompleteSelectionToText('Check @log', fileAt!, fileAt!.items[0]!)).toBe('Check @src/auth/login.ts ');

    // Multi-item queue preserves image attachments across FIFO dequeue
    let rec = {};
    const q1 = createQueuedFollowUpItem('s1', 'Analyze first', [{ mediaType: 'image/png', dataBase64: 'AAAA', name: 'a.png' }]);
    const q2 = createQueuedFollowUpItem('s1', 'Then refactor');
    rec = appendQueuedItemToRecord(rec, q1);
    rec = appendQueuedItemToRecord(rec, q2);
    const popped1 = shiftSessionQueueHead(rec, 's1');
    expect(popped1.head?.text).toBe('Analyze first');
    expect(popped1.head?.images?.[0]?.name).toBe('a.png');
    const popped2 = shiftSessionQueueHead(popped1.next, 's1');
    expect(popped2.head?.text).toBe('Then refactor');
  });

  it('sends ntfy Chinese notifications via UTF-8 JSON body without ByteString headers, expands failed ToolGroupCard, and parses dag_update', async () => {
    const origFetch = globalThis.fetch;
    const calls: Array<{ url: string; init?: RequestInit }> = [];
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      calls.push({ url: String(input), init });
      return new Response('ok', { status: 200 });
    }) as unknown as typeof fetch;

    try {
      const out = await dispatchOsmatNotification(
        'Osmat 审批提醒',
        '高风险命令需要确认',
        {
          notifyApprovals: true, notifyReplies: true, inAppBanner: false, haptics: false,
          fcmEnabled: false, ntfyEnabled: true, ntfyServer: 'https://ntfy.example.test/',
          ntfyTopic: 'osmat-alerts', ntfyToken: 'tk_test',
        },
        false,
      );
      expect(out.ntfySent).toBe(true);
      expect(calls).toHaveLength(1);
      expect(calls[0]!.url).toBe('https://ntfy.example.test');
      const hdrs = calls[0]!.init?.headers as Record<string, string>;
      expect(hdrs.Title).toBeUndefined();
      expect(hdrs['Content-Type']).toContain('application/json');
      expect(JSON.parse(String(calls[0]!.init?.body))).toEqual({
        topic: 'osmat-alerts',
        title: 'Osmat 审批提醒',
        message: '高风险命令需要确认',
      });
    } finally {
      globalThis.fetch = origFetch;
    }

    const html = renderToStaticMarkup(
      createElement(
        I18nProvider,
        { locale: 'zh', setLocale: () => {} },
        createElement(ToolGroupCard, {
          items: [{ id: 't1', toolName: 'exec_shell', category: 'command', argSummary: 'npm test', outputText: 'FAIL', status: 'failed' }],
          onQuote: () => {},
        }),
      ),
    );
    expect(html).not.toContain('open=""');
    expect(html).toContain('运行命令');
    expect(html).toContain('未成功');

    // normalizeIncomingFrame preserves dag_update
    const evs: NormalizedRunStreamEvent[] = [];
    normalizeIncomingFrame(
      'dag_update',
      { type: 'dag_update', runId: 'r1', sessionId: 's1', nodes: [{ id: 'n1', title: 'Explore', category: 'quick', status: 'running', dependsOn: [], residency: 'in_context' }] },
      's1', 'm1', (e) => evs.push(e),
    );
    expect(evs[0]).toMatchObject({ type: 'dag_update', sessionId: 's1' });
  });

  it('preserves flat legacy prefixes in branch projection, supports mid-text @dir/ cursor replacement, and sends ntfy subpath via ?title=', async () => {
    // 1. Flat legacy transcript continued by a parent-linked turn preserves earlier flat entries
    const flatPlusLinked: SessionTreeEntry[] = [
      { id: 'u1', parentId: null, timestamp: '2026-12-10T00:00:01Z', kind: 'user', harnessMode: 'pi-sovereign', content: 'Old Q' },
      { id: 'a1', parentId: null, timestamp: '2026-12-10T00:00:02Z', kind: 'assistant', harnessMode: 'pi-sovereign', content: 'Old A' },
      { id: 'u2', parentId: 'a1', timestamp: '2026-12-10T00:00:03Z', kind: 'user', harnessMode: 'pi-sovereign', content: 'New Q' },
      { id: 'a2', parentId: 'u2', timestamp: '2026-12-10T00:00:04Z', kind: 'assistant', harnessMode: 'pi-sovereign', content: 'New A' },
    ];
    expect(getSessionActiveBranchEntries(flatPlusLinked, 'a2').map((e) => e.id)).toEqual(['u1', 'a1', 'u2', 'a2']);
    // Pure flat legacy transcript does NOT show bogus root sibling switcher
    expect(buildSiblingBranchIndex(flatPlusLinked.slice(0, 2)).size).toBe(0);
    // Root-branched user entries DO show < 1/2 > even before assistant replies arrive
    const rootUsers: SessionTreeEntry[] = [
      { id: 'ru1', parentId: null, timestamp: '2026-12-10T00:00:01Z', kind: 'user', harnessMode: 'pi-sovereign', content: 'Root V1' },
      { id: 'ru2', parentId: null, timestamp: '2026-12-10T00:00:02Z', kind: 'user', harnessMode: 'pi-sovereign', content: 'Root V2' },
    ];
    expect(buildSiblingBranchIndex(rootUsers).get('ru2')).toMatchObject({ index: 1, total: 2, prevLeafId: 'ru1' });

    // 2. Mid-text cursor @dir/ replacement preserves trailing text and advances caret accurately
    const files: WorkspaceTreeFileItem[] = [
      { path: 'src/auth', name: 'auth', isDir: true, sizeBytes: 0, updatedAt: '' },
      { path: 'src/index.ts', name: 'index.ts', isDir: false, sizeBytes: 120, updatedAt: '' },
    ];
    const draft = 'Inspect @au right now';
    const midMatch = resolveComposerAutocomplete({ text: draft, cursorIndex: 11, skills: [], workspaceFiles: files, isEn: false });
    expect(midMatch?.items[0]?.label).toBe('@src/auth/');
    const applied = applyAutocompleteSelectionWithCursor(draft, midMatch!, midMatch!.items[0]!);
    expect(applied.nextText).toBe('Inspect @src/auth/ right now');
    expect(applied.nextCursor).toBe('Inspect @src/auth/'.length);

    // 3. Subpath ntfy reverse proxy uses ?title= plain-text publish and strips accidental /topic suffix
    const origFetch = globalThis.fetch;
    const calls: Array<{ url: string; init?: RequestInit }> = [];
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      calls.push({ url: String(input), init });
      return new Response('ok', { status: 200 });
    }) as unknown as typeof fetch;
    try {
      const out = await dispatchOsmatNotification(
        '审批提醒',
        '请确认执行',
        {
          notifyApprovals: true, notifyReplies: true, inAppBanner: false, haptics: false,
          fcmEnabled: false, ntfyEnabled: true, ntfyServer: 'https://proxy.example.test/ntfy/osmat-alerts/',
          ntfyTopic: 'osmat-alerts', ntfyToken: 'tk_sub',
        },
        false,
      );
      expect(out.ntfySent).toBe(true);
      expect(calls[0]!.url).toBe(`https://proxy.example.test/ntfy/osmat-alerts?title=${encodeURIComponent('审批提醒')}`);
      expect(calls[0]!.init?.body).toBe('请确认执行');
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  it('keeps Desktop Window & Display settings visible when isMobile is true on desktop hosts and hides them on Android/mobile browsers', () => {
    const makeSystemStore = (platform: string, connectionMode: OsmatProductStore['connectionMode']): OsmatProductStore =>
      ({
        hostCapabilities: { platform },
        connectionMode,
        androidStatus: null,
        pushToast: () => {},
      }) as unknown as OsmatProductStore;

    const renderSystem = (store: OsmatProductStore, inTauriHost: boolean, isMobile: boolean) =>
      renderToStaticMarkup(
        createElement(
          I18nProvider,
          { locale: 'zh', setLocale: () => {} },
          createElement(SettingsSystemPanel, {
            store,
            inTauriHost,
            isMobile,
            prefs: DEFAULT_UI_PREFS,
            updateUiPrefs: () => {},
            resetAppearance: async () => {},
          }),
        ),
      );

    // 1. Tauri desktop host with isMobile === true keeps Desktop Window & Display visible
    (globalThis as { window?: unknown }).window = {
      __TAURI_INTERNALS__: { invoke: vi.fn() },
    };
    const tauriNarrowHtml = renderSystem(makeSystemStore('windows', 'server-hub'), true, true);
    expect(tauriNarrowHtml).toContain('桌面窗口与显示');
    expect(tauriNarrowHtml).toContain('随 Osmat 自动启动 osmat-runner');
    expect(tauriNarrowHtml).toContain('110%');

    // 2. Desktop OS browser without mobile UA with isMobile === true keeps Desktop Window & Display visible
    (globalThis as { window?: unknown }).window = {};
    const desktopBrowserNarrowHtml = renderSystem(makeSystemStore('windows', 'server-hub'), false, true);
    expect(desktopBrowserNarrowHtml).toContain('桌面窗口与显示');
    expect(desktopBrowserNarrowHtml).toContain('110%');

    // 3. Android standalone host hides Desktop Window & Display
    const androidHtml = renderSystem(makeSystemStore('android', 'android-standalone'), false, true);
    expect(androidHtml).not.toContain('桌面窗口与显示');

    // 4. Mobile browser hides Desktop Window & Display
    const mobileBrowserHtml = renderSystem(makeSystemStore('browser', 'browser-local'), false, true);
    expect(mobileBrowserHtml).not.toContain('桌面窗口与显示');
  });

  it('suppresses titlebar caption hit-testing while .remote-drawer-backdrop.open is active and restores it on close', () => {
    let backdropClasses: Set<string> | null = null;
    const matchesSelector = (selector: string): boolean => {
      if (!backdropClasses) return false;
      return selector.split(',').some((part) => {
        const trimmed = part.trim();
        if (trimmed === '.remote-drawer-backdrop.open') {
          return backdropClasses!.has('remote-drawer-backdrop') && backdropClasses!.has('open');
        }
        if (trimmed === '.remote-drawer-backdrop') {
          return backdropClasses!.has('remote-drawer-backdrop');
        }
        return false;
      });
    };

    (globalThis as { window?: unknown }).window = {
      getComputedStyle: () => ({ display: 'flex', visibility: 'visible' }),
    };
    (globalThis as { document?: unknown }).document = {
      querySelector: (selector: string) => (matchesSelector(selector) ? { nodeName: 'DIV' } : null),
    };

    const fakeTopbar = {
      getBoundingClientRect: () => ({ x: 0, y: 0, width: 680, height: 52 }),
      querySelectorAll: () => [
        { getBoundingClientRect: () => ({ x: 12, y: 8, width: 36, height: 36 }) },
      ],
    } as unknown as HTMLElement;

    // 1. Mounted closed backdrop (OsmatRemoteSidebar keeps .remote-drawer-backdrop in DOM without .open)
    backdropClasses = new Set(['remote-drawer-backdrop']);
    const closedPayload = resolveActiveCaptionPayload(fakeTopbar);
    expect(closedPayload).toEqual({
      barHeight: 52,
      interactiveRects: [{ x: 12, y: 8, width: 36, height: 36 }],
    });

    // 2. Adding .open suppresses caption hit-testing over the drawer backdrop
    backdropClasses.add('open');
    expect(resolveActiveCaptionPayload(fakeTopbar)).toEqual({
      barHeight: 0,
      interactiveRects: [],
    });

    // 3. Removing .open from the mounted backdrop restores normal caption hit-testing
    backdropClasses.delete('open');
    expect(resolveActiveCaptionPayload(fakeTopbar)).toEqual({
      barHeight: 52,
      interactiveRects: [{ x: 12, y: 8, width: 36, height: 36 }],
    });

    // 4. Dynamically mounted .remote-drawer-backdrop.open (OsmatContextSidebar) suppresses, and unmounting restores
    backdropClasses = new Set(['remote-drawer-backdrop', 'open']);
    expect(resolveActiveCaptionPayload(fakeTopbar)).toEqual({
      barHeight: 0,
      interactiveRects: [],
    });
    backdropClasses = null;
    expect(resolveActiveCaptionPayload(fakeTopbar)).toEqual({
      barHeight: 52,
      interactiveRects: [{ x: 12, y: 8, width: 36, height: 36 }],
    });
  });

  it('guards useNetworkStatus against offline power-resumed and synthetic online events', () => {
    const win = new EventTarget();
    let onlineFlag = false;
    (globalThis as { window?: unknown }).window = win;
    Object.defineProperty(globalThis, 'navigator', {
      configurable: true,
      value: { get onLine() { return onlineFlag; } },
    });

    const harness: MinimalHookHarness = { state: undefined, initialized: false, cleanup: undefined, pendingEffect: null };
    activeHookHarness = harness;
    const initial = useNetworkStatus();
    expect(initial).toEqual({ online: false, lastChangedAt: null });
    harness.cleanup = harness.pendingEffect?.();
    harness.pendingEffect = null;

    // Power-resume while offline keeps status offline
    win.dispatchEvent(new CustomEvent(OSMAT_POWER_RESUMED_EVENT));
    expect(harness.state).toEqual({ online: false, lastChangedAt: null });

    // Synthetic/spurious browser online event while navigator.onLine is false does not flip online to true
    win.dispatchEvent(new Event('online'));
    expect(harness.state).toEqual({ online: false, lastChangedAt: null });

    // Real online recovery flips status to true
    onlineFlag = true;
    win.dispatchEvent(new Event('online'));
    expect(harness.state).toMatchObject({ online: true });
    expect(typeof (harness.state as { lastChangedAt: number | null }).lastChangedAt).toBe('number');

    // Subsequent offline event flips status back to false
    onlineFlag = false;
    win.dispatchEvent(new Event('offline'));
    expect(harness.state).toMatchObject({ online: false });

    harness.cleanup?.();
  });

  it('skips agentHubWake and store wake refresh on offline osmat:power-resumed and revives immediately when online', () => {
    const win = new EventTarget();
    Object.defineProperty(win, 'location', {
      configurable: true,
      value: new URL('http://127.0.0.1:4390/'),
    });
    const doc = new EventTarget();
    Object.defineProperty(doc, 'visibilityState', { configurable: true, value: 'visible' });
    let onlineFlag = false;
    (globalThis as { window?: unknown }).window = win;
    (globalThis as { document?: unknown }).document = doc;
    Object.defineProperty(globalThis, 'navigator', {
      configurable: true,
      value: { get onLine() { return onlineFlag; } },
    });

    const origFetch = globalThis.fetch;
    const fetchSpy = vi.fn(async () => new Response(JSON.stringify({ sessions: [] }), { status: 200 }));
    globalThis.fetch = fetchSpy as unknown as typeof fetch;

    const wakes: WakeExecutionContext[] = [];
    const detachWake = createAgentHubWakeController({
      isHidden: () => false,
      onWake: (ctx) => wakes.push(ctx),
    }).attach(doc as unknown as Document, win as unknown as Window);

    const reattachSpy = vi.fn(async () => false);
    const detachStoreWake = registerWakeFreshnessListeners({
      connectionMode: 'server-hub',
      sessionsRef: { current: [] },
      activeSessionIdRef: { current: 's1' },
      streamingRunRef: { current: null },
      startingRunRef: { current: false },
      deletedSessionIdsRef: { current: new Set() },
      setSessions: vi.fn(),
      reattachActiveSessionRun: reattachSpy,
      loadHistory: vi.fn(async () => {}),
    });

    try {
      // Offline resume triggers zero wake or refresh callbacks
      win.dispatchEvent(new CustomEvent(OSMAT_POWER_RESUMED_EVENT));
      expect(wakes).toHaveLength(0);
      expect(reattachSpy).not.toHaveBeenCalled();
      expect(fetchSpy).not.toHaveBeenCalled();

      // Online resume triggers immediate force-revive and store wake refresh
      onlineFlag = true;
      win.dispatchEvent(new CustomEvent(OSMAT_POWER_RESUMED_EVENT));
      expect(wakes).toHaveLength(1);
      expect(wakes[0]).toMatchObject({
        reason: 'power-resumed',
        forceRevive: true,
        staleThresholdMs: 0,
      });
      expect(reattachSpy).toHaveBeenCalledTimes(1);
      expect(reattachSpy).toHaveBeenCalledWith('s1');
      expect(fetchSpy).toHaveBeenCalledTimes(1);
    } finally {
      detachWake();
      detachStoreWake();
      globalThis.fetch = origFetch;
    }
  });
});
