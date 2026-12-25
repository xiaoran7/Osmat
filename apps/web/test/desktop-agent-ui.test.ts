import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';

type ActivityEffectHarness = {
  cleanups: Array<() => void>;
};

let activeEffectHarness: ActivityEffectHarness | null = null;

vi.mock('react', async (importOriginal) => {
  const actual = await importOriginal<typeof import('react')>();
  return {
    ...actual,
    useEffect(create: () => void | (() => void), deps?: unknown[]) {
      const harness = activeEffectHarness;
      if (!harness) return actual.useEffect(create, deps);
      const cleanup = create();
      if (typeof cleanup === 'function') harness.cleanups.push(cleanup);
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
import { useDesktopActivityReporter } from '../src/state/useDesktopActivityReporter';
import { runPreReleaseFlush } from '../src/utils/experienceContinuity';

const origWindow = (globalThis as { window?: unknown }).window;
const origDocument = (globalThis as { document?: unknown }).document;
const origFetch = globalThis.fetch;

afterEach(() => {
  activeEffectHarness = null;
  resetAndroidLoopbackTokenCacheForTest();
  (globalThis as { window?: unknown }).window = origWindow;
  (globalThis as { document?: unknown }).document = origDocument;
  globalThis.fetch = origFetch;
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
    expect((await readImageFilesAsAttachments(photos, remote - 192, true)).images).toHaveLength(24);
    expect((await readImageFilesAsAttachments(photos, remote - 191, true)).rejected).toHaveLength(1);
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

  it('awaits keepalive inactive presence during runPreReleaseFlush, deduplicates teardown events, and unregisters on unmount', async () => {
    const winListeners = new Map<string, Set<() => void>>();
    const docListeners = new Map<string, Set<() => void>>();
    let hidden = false;
    let focused = true;

    const dispatchWin = (type: string) => {
      for (const fn of Array.from(winListeners.get(type) ?? [])) fn();
    };

    (globalThis as { window?: unknown }).window = {
      location: { hostname: '127.0.0.1', protocol: 'http:', port: '4390', origin: 'http://127.0.0.1:4390', pathname: '/', search: '' },
      __TAURI_INTERNALS__: { invoke: vi.fn() },
      addEventListener: (type: string, fn: () => void) => {
        if (!winListeners.has(type)) winListeners.set(type, new Set());
        winListeners.get(type)!.add(fn);
      },
      removeEventListener: (type: string, fn: () => void) => {
        winListeners.get(type)?.delete(fn);
      },
    };
    (globalThis as { document?: unknown }).document = {
      get hidden() {
        return hidden;
      },
      hasFocus: () => focused,
      addEventListener: (type: string, fn: () => void) => {
        if (!docListeners.has(type)) docListeners.set(type, new Set());
        docListeners.get(type)!.add(fn);
      },
      removeEventListener: (type: string, fn: () => void) => {
        docListeners.get(type)?.delete(fn);
      },
    };

    const requests: Array<{ url: string; init?: RequestInit; body: Record<string, unknown> }> = [];
    const pendingInactiveResolvers: Array<(status?: number) => void> = [];
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
      requests.push({ url: String(input), init, body });
      if (body.active === false) {
        const status = await new Promise<number>((resolve) => {
          pendingInactiveResolvers.push((code = 200) => resolve(code));
        });
        return new Response(JSON.stringify({ ok: status >= 200 && status < 300, accepted: status < 300 }), { status });
      }
      return new Response(JSON.stringify({ ok: true, accepted: true }), { status: 200 });
    }) as unknown as typeof fetch;

    const mountReporter = (mode: OsmatProductStore['connectionMode']) => {
      const harness: ActivityEffectHarness = { cleanups: [] };
      activeEffectHarness = harness;
      useDesktopActivityReporter(mode);
      activeEffectHarness = null;
      return () => {
        for (const cleanup of harness.cleanups.splice(0)) cleanup();
      };
    };

    // 1. Non-server-hub mode sends nothing and registers no pre-release flush handler
    const unmountBrowserLocal = mountReporter('browser-local');
    await runPreReleaseFlush(180);
    unmountBrowserLocal();
    expect(requests).toHaveLength(0);

    // 2. Active server-hub desktop session awaits inactive keepalive POST during runPreReleaseFlush
    const unmountFirst = mountReporter('server-hub');
    expect(requests).toHaveLength(1);
    expect(requests[0]!.url).toContain('/v1/desktop/presence');
    expect(requests[0]!.body).toMatchObject({ active: true, focused: true, visible: true, platform: 'tauri-desktop' });
    const firstClientId = requests[0]!.body.clientId;

    let flushResolved = false;
    const flushPromise = runPreReleaseFlush(180).then(() => {
      flushResolved = true;
    });
    await Promise.resolve();
    expect(requests).toHaveLength(2);
    expect(requests[1]!.init?.keepalive).toBe(true);
    expect(requests[1]!.body).toMatchObject({ active: false, clientId: firstClientId, focused: false, visible: true });
    expect(flushResolved).toBe(false);

    // Duplicate blur, pagehide, and unmount while/after flushing do not send duplicate inactive requests
    dispatchWin('blur');
    dispatchWin('pagehide');
    unmountFirst();
    expect(requests).toHaveLength(2);

    pendingInactiveResolvers.shift()!(200);
    await flushPromise;
    expect(flushResolved).toBe(true);

    // 3. Prior blur still in-flight: runPreReleaseFlush awaits the same in-flight inactive POST without resolving early or duplicating
    const unmountSecond = mountReporter('server-hub');
    expect(requests).toHaveLength(3);
    expect(requests[2]!.body.active).toBe(true);
    dispatchWin('blur');
    expect(requests).toHaveLength(4);
    expect(requests[3]!.body.active).toBe(false);
    expect(requests[3]!.init?.keepalive).toBeUndefined();

    let secondFlushResolved = false;
    const secondFlushPromise = runPreReleaseFlush(180).then(() => {
      secondFlushResolved = true;
    });
    await Promise.resolve();
    await Promise.resolve();
    expect(secondFlushResolved).toBe(false);
    expect(requests).toHaveLength(4);

    pendingInactiveResolvers.shift()!(200);
    await secondFlushPromise;
    expect(secondFlushResolved).toBe(true);
    expect(requests).toHaveLength(4);

    // Already-succeeded blur does not send a duplicate request on subsequent flush
    await runPreReleaseFlush(180);
    expect(requests).toHaveLength(4);

    // Unmount unregisters flush handler: subsequent focus/flush does not invoke stale handler
    unmountSecond();
    hidden = false;
    focused = true;
    await runPreReleaseFlush(180);
    expect(requests).toHaveLength(4);
    expect(winListeners.get('blur')?.size ?? 0).toBe(0);
    expect(winListeners.get('pagehide')?.size ?? 0).toBe(0);
    expect(docListeners.get('visibilitychange')?.size ?? 0).toBe(0);

    // 4. Prior blur in-flight fails: runPreReleaseFlush retries once with keepalive: true and awaits retry completion
    const unmountThird = mountReporter('server-hub');
    expect(requests).toHaveLength(5);
    expect(requests[4]!.body.active).toBe(true);
    dispatchWin('blur');
    expect(requests).toHaveLength(6);
    expect(requests[5]!.body.active).toBe(false);
    expect(requests[5]!.init?.keepalive).toBeUndefined();

    let thirdFlushResolved = false;
    const thirdFlushPromise = runPreReleaseFlush(180).then(() => {
      thirdFlushResolved = true;
    });
    await Promise.resolve();
    expect(thirdFlushResolved).toBe(false);

    pendingInactiveResolvers.shift()!(500);
    for (let i = 0; i < 4; i += 1) await Promise.resolve();
    expect(thirdFlushResolved).toBe(false);
    expect(requests).toHaveLength(7);
    expect(requests[6]!.body.active).toBe(false);
    expect(requests[6]!.init?.keepalive).toBe(true);

    pendingInactiveResolvers.shift()!(200);
    await thirdFlushPromise;
    expect(thirdFlushResolved).toBe(true);
    unmountThird();
    expect(requests).toHaveLength(7);
  });
});
