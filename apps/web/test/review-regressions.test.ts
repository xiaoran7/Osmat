/**
 * Web frontend unit regression suite:
 * - Secret stripping & exact empty-string settings preservation (`productSseClient.ts`)
 * - Theme switch CSS variable synchronization & dark-mode Blue `#0b1410` contrast (`uiPreferences.ts`)
 * - Session-scoped queued prompts & honest approval resolution (`useProductStoreAux.ts`)
 * - Markdown URL hardening (`//host`, `/\host`, `file:///`) + nested `<a>` guard + exact streaming fence cache (`MarkdownView.tsx`)
 * - IndexedDB `tx.onabort` cleanup (`uiPreferences.ts`), Tauri `closeToTray` IPC, Android `:4391` `X-Osmat-Token`, and overlay LIFO stack
 * Author: Tanner
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  MarkdownView,
  isSafeHref,
  renderInlineMarkdown,
  splitMarkdownBlocks,
  stepStreamingMarkdownCache,
} from '../src/components/MarkdownView';
import {
  applyOsmatTheme,
  consumeTopOverlayBack,
  hasActiveOverlayBack,
  registerOverlayBackHandler,
} from '../src/components/Primitives';
import { MESSAGES } from '../src/i18n/messages';
import {
  foldRemoteEvents,
  formatCacheHitRate,
  formatCompactTokens,
  formatThroughputFloor,
  formatUsd,
  type RemoteRunnerInfo,
  type RemoteSessionInfo,
} from '../src/lib/agenthubRemoteClient';
import { mergeSlimRunnersWithoutFlash } from '../src/state/agentHubDiff';
import {
  applyGlobalStreamFrameToInterventions,
  extractInitialGlobalInterventions,
  interventionKey,
  mergeGlobalPendingApprovals,
  mergeGlobalPendingQuestions,
  questionKey,
  reconcileSnapshotInterventions,
  type GlobalRemoteApproval,
  type GlobalRemoteQuestion,
} from '../src/state/agentHubFsm';
import { fetchWorkspaceGitDiff } from '../src/lib/workspaceGitDiffClient';
import { parseAllUnifiedDiffs } from '../src/lib/universalDiffParser';
import {
  fetchProductBootstrap,
  fetchProductWorkspaceFiles,
  resetAndroidLoopbackTokenCacheForTest,
  withAndroidLoopbackAuth,
} from '../src/state/productApiClient';
import {
  LS_PRODUCT_KEYS,
  isAndroidLoopbackRequestUrl,
  normalizeProductSettings,
  sanitizeSettingsForStorage,
} from '../src/state/productSseClient';
import {
  DEFAULT_DESKTOP_WALLPAPER_URL,
  DEFAULT_MOBILE_WALLPAPER_URL,
  DEFAULT_UI_PREFS,
  applyUiPrefsToDom,
  clearCustomBackdropBlob,
  isValidExternalMediaUrl,
  loadCustomBackdropBlob,
  saveCustomBackdropBlob,
} from '../src/state/uiPreferences';
import { DynamicBackdrop } from '../src/components/DynamicBackdrop';
import { resolveInsightsOutputSpeed } from '../src/components/AgentHubInsightsPanel';
import {
  resolveActiveQueuedPrompt,
} from '../src/state/useProductStore';
import type { ProductSettingsState } from '../src/types/product';
import { formatLocalizedConnectionLabel } from '../src/utils/copyLabels';
import {
  isMobilePlatformContext,
  resolveActiveCaptionPayload,
  syncDesktopCloseToTray,
} from '../src/utils/tauriHostBridge';

describe('@osmat/web code-review regressions', () => {
  const originalWindow = (globalThis as { window?: unknown }).window;
  const originalDocument = (globalThis as { document?: unknown }).document;
  const originalIndexedDb = (globalThis as { indexedDB?: unknown }).indexedDB;

  afterEach(() => {
    vi.unstubAllGlobals();
    resetAndroidLoopbackTokenCacheForTest();
    if (originalWindow === undefined) {
      delete (globalThis as { window?: unknown }).window;
    } else {
      (globalThis as { window?: unknown }).window = originalWindow;
    }
    if (originalDocument === undefined) {
      delete (globalThis as { document?: unknown }).document;
    } else {
      (globalThis as { document?: unknown }).document = originalDocument;
    }
    if (originalIndexedDb === undefined) {
      delete (globalThis as { indexedDB?: unknown }).indexedDB;
    } else {
      (globalThis as { indexedDB?: unknown }).indexedDB = originalIndexedDb;
    }
  });

  it('strips plaintext upstreamApiKey before writing settings to localStorage', () => {
    const raw: ProductSettingsState = {
      upstreamBaseUrl: 'http://127.0.0.1:3425',
      upstreamApiKey: 'sk-plaintext-secret-must-not-persist',
      hasUpstreamApiKey: true,
      upstreamApiKeyMasked: 'sk-p****sist',
      defaultModelId: 'anthropic/claude-opus-4-6',
      defaultHarnessMode: 'auto',
      defaultExecutionPlane: 'hybrid-auto',
      startInstruction: '',
      sidebarPages: ['chat', 'terminal', 'prompts', 'devices'],
    };
    const safe = sanitizeSettingsForStorage(raw);
    expect(safe.upstreamApiKey).toBe('');
    expect(safe.hasUpstreamApiKey).toBe(true);
    expect(safe.upstreamApiKeyMasked).toBe('sk-p****sist');
    expect(safe.upstreamBaseUrl).toBe('http://127.0.0.1:3425');
  });

  it('respects explicit empty strings when normalizing settings instead of reverting to stale localStorage values', () => {
    const storage = new Map<string, string>();
    const stale: ProductSettingsState = {
      upstreamBaseUrl: 'http://127.0.0.1:3425',
      upstreamApiKey: '',
      hasUpstreamApiKey: true,
      upstreamApiKeyMasked: 'sk-1****9999',
      defaultModelId: 'anthropic/claude-sonnet-4-5',
      defaultHarnessMode: 'pi-sovereign',
      defaultExecutionPlane: 'workstation-remote',
      startInstruction: 'old instruction',
      sidebarPages: ['chat'],
    };
    storage.set(LS_PRODUCT_KEYS.settings, JSON.stringify(stale));
    (globalThis as { window?: unknown }).window = {
      localStorage: {
        getItem: (k: string) => storage.get(k) ?? null,
        setItem: (k: string, v: string) => { storage.set(k, v); },
      },
    };

    const cleared = normalizeProductSettings({
      upstreamBaseUrl: '',
      defaultModelId: '',
      startInstruction: '',
      hasUpstreamApiKey: false,
      upstreamApiKeyMasked: '',
    });
    expect(cleared.upstreamBaseUrl).toBe('');
    expect(cleared.defaultModelId).toBe('');
    expect(cleared.startInstruction).toBe('');
    expect(cleared.hasUpstreamApiKey).toBe(false);
    expect(cleared.upstreamApiKeyMasked).toBe('');
  });

  it('synchronizes inline theme CSS variables on light/dark switch and uses #0b1410 for dark-mode Blue accent', () => {
    const cssVars = new Map<string, string>();
    const dataset: Record<string, string> = { theme: 'light' };
    (globalThis as { document?: unknown }).document = {
      documentElement: {
        lang: 'zh-CN',
        dataset,
        style: {
          fontSize: '',
          setProperty: (k: string, v: string) => { cssVars.set(k, v); },
        },
      },
      querySelector: () => null,
    };
    (globalThis as { window?: unknown }).window = {
      localStorage: { getItem: () => null, setItem: () => {} },
      matchMedia: () => ({ matches: true }),
    };

    const bluePrefs = { ...DEFAULT_UI_PREFS, accent: 'blue' as const };
    applyOsmatTheme('light');
    applyUiPrefsToDom(bluePrefs);
    expect(cssVars.get('--remote-user-msg-bg')).toBe('#e8effe');
    expect(cssVars.get('--cds-on-clay')).toBe('#ffffff');

    applyOsmatTheme('dark');
    applyUiPrefsToDom(bluePrefs);
    expect(dataset.theme).toBe('dark');
    expect(cssVars.get('--remote-user-msg-bg')).toBe('#17233b');
    expect(cssVars.get('--cds-on-clay')).toBe('#0b1410');
  });

  it('scopes queued prompts strictly to their originating session', () => {
    const queued = { sessionId: 'sess_alpha', text: 'Run tests next' };
    expect(resolveActiveQueuedPrompt(queued, 'sess_alpha')).toBe('Run tests next');
    expect(resolveActiveQueuedPrompt(queued, 'sess_beta')).toBeNull();
    expect(resolveActiveQueuedPrompt(queued, '')).toBeNull();

  });

  it('blocks file:///, protocol-relative //host, and /\\host links while preventing nested <a> tags', () => {
    expect(isSafeHref('file:///C:/Users/tanner/.ssh/id_rsa')).toBe(false);
    expect(isSafeHref('FILE:///etc/passwd')).toBe(false);
    expect(isSafeHref('javascript:alert(1)')).toBe(false);
    expect(isSafeHref('data:text/html,<script>alert(1)</script>')).toBe(false);
    expect(isSafeHref('vbscript:msgbox(1)')).toBe(false);
    expect(isSafeHref('//evil.example.com/phish')).toBe(false);
    expect(isSafeHref('/\\evil.example.com/phish')).toBe(false);

    expect(isSafeHref('https://example.com/docs')).toBe(true);
    expect(isSafeHref('http://127.0.0.1:4391/v1/health')).toBe(true);
    expect(isSafeHref('mailto:tanner@example.com')).toBe(true);
    expect(isSafeHref('/relative/path')).toBe(true);
    expect(isSafeHref('/')).toBe(true);
    expect(isSafeHref('#section-2')).toBe(true);

    const html = renderToStaticMarkup(
      createElement(
        'div',
        null,
        renderInlineMarkdown('[https://example.com/path](https://example.com/path)', '', 'nest'),
      ),
    );
    const anchorMatches = html.match(/<a\b/g) ?? [];
    expect(anchorMatches).toHaveLength(1);

    expect(isValidExternalMediaUrl('https://cdn.example.com/wallpaper.mp4')).toBe(true);
    expect(isValidExternalMediaUrl('javascript:alert(1)')).toBe(false);
    expect(isValidExternalMediaUrl('file:///C:/bg.png')).toBe(false);
    expect(isValidExternalMediaUrl('//evil.example.com/bg.png')).toBe(false);
  });

  it('keeps the file action in bold Codex report links without exposing a browser file URL', () => {
    const render = (text: string) => renderToStaticMarkup(createElement('div', null, renderInlineMarkdown(text, '', 'report')));
    const html = render('**[打开 GitHub 仓库安全审计报告](<D:/报告 (草稿)/GitHub-20261222.html>)**');
    expect(html).toContain('<strong><span class="md-file">');
    expect(html).toContain('title="D:\\报告 (草稿)\\GitHub-20261222.html"');
    expect(html).toContain('打开 GitHub 仓库安全审计报告');
    expect(html).not.toContain('href=');
    expect(render('[源文件](/C:/My%20App/code.ts:12:3)')).toContain('title="C:\\My App\\code.ts"');
    expect(render('[笔记](C:\\work\\notes.md#L3)')).toContain('title="C:\\work\\notes.md"');
    expect(render('[web](<https://example.org>)')).toContain('href="https://example.org"');
    for (const target of ['file:///C:/x.html', 'C:/x%00.pdf', 'C:/../x.txt', 'D:/a:stream.txt', '//host/doc.html']) {
      expect(render('[x](' + target + ')')).toBe('<div><span>x</span></div>');
    }
  });

  it('renders incomplete spans containing repeated Windows paths as plain text', () => {
    const path = String.raw`C:\projects\work\notes\archive`.repeat(6);
    for (const marker of ['**', '__', '~~', '==', '$']) {
      const message = `${marker}unfinished ${path}`;
      expect(renderInlineMarkdown(message, '', 'paths')).toEqual([message]);
    }
    const html = renderToStaticMarkup(createElement('div', null, renderInlineMarkdown('**see `a*b` and \\* here**', '', 'paths')));
    expect(html).toContain('<strong>');
    expect(html).toContain('a*b</code>');
  });

  it('keeps incremental streaming Markdown cache identical to full split across nested 4-backtick fences with blank lines', () => {
    const md = [
      'Intro paragraph',
      '',
      '````markdown',
      '```ts',
      'const x = 1;',
      '',
      'const z = 3;',
      '```',
      '',
      'Still inside outer 4-backtick block!',
      '````',
      '',
      '~~~bash',
      '```',
      'echo "inside tilde fence"',
      '',
      '~~~',
      '',
      'Final summary paragraph.',
    ].join('\n');

    let cache = { settledPrefix: '', settledBlocks: [] as string[] };
    for (let cursor = 4; cursor <= md.length; cursor += 5) {
      const partial = md.slice(0, cursor);
      const stepped = stepStreamingMarkdownCache(cache, partial);
      cache = stepped.nextCache;
      expect(stepped.blocks).toEqual(splitMarkdownBlocks(partial));
    }
    const finalStepped = stepStreamingMarkdownCache(cache, md);
    expect(finalStepped.blocks).toEqual(splitMarkdownBlocks(md));
    expect(finalStepped.blocks).toHaveLength(4);
    expect(finalStepped.blocks[1]).toContain('Still inside outer 4-backtick block!');
  });

  it('closes IndexedDB connection and settles Promises when a transaction aborts', async () => {
    let closedCount = 0;
    (globalThis as { indexedDB?: unknown }).indexedDB = {
      open: () => {
        const openReq: {
          result: unknown;
          onsuccess: (() => void) | null;
          onerror: (() => void) | null;
          onupgradeneeded: (() => void) | null;
        } = {
          result: {
            objectStoreNames: { contains: () => true },
            close: () => { closedCount += 1; },
            transaction: () => {
              const tx: {
                error: Error;
                oncomplete: (() => void) | null;
                onerror: (() => void) | null;
                onabort: (() => void) | null;
                objectStore: () => Record<string, () => Record<string, unknown>>;
              } = {
                error: new Error('QuotaExceededError'),
                oncomplete: null,
                onerror: null,
                onabort: null,
                objectStore: () => ({
                  put: () => { queueMicrotask(() => tx.onabort?.()); return {}; },
                  get: () => { queueMicrotask(() => tx.onabort?.()); return {}; },
                  delete: () => { queueMicrotask(() => tx.onabort?.()); return {}; },
                }),
              };
              return tx;
            },
          },
          onsuccess: null,
          onerror: null,
          onupgradeneeded: null,
        };
        queueMicrotask(() => openReq.onsuccess?.());
        return openReq;
      },
    };

    await expect(saveCustomBackdropBlob(new Blob(['x']))).rejects.toThrow('QuotaExceededError');
    expect(await loadCustomBackdropBlob()).toBeNull();
    await expect(clearCustomBackdropBlob()).resolves.toBeUndefined();
    expect(closedCount).toBe(3);
  });

  it('attaches X-Osmat-Token strictly on Android :4391 loopback requests and syncs Tauri closeToTray + localized labels', async () => {
    const invoked: Array<{ cmd: string; args?: Record<string, unknown> }> = [];
    (globalThis as { window?: unknown }).window = {
      location: { port: '4391', search: '?osmat_token=tok_query_123' },
      __TAURI_INTERNALS__: {
        invoke: async (cmd: string, args?: Record<string, unknown>) => {
          invoked.push({ cmd, args });
        },
      },
    };

    const androidReq = withAndroidLoopbackAuth('/v1/android/termux/bootstrap', { method: 'POST' });
    expect(new Headers(androidReq.headers).get('X-Osmat-Token')).toBe('tok_query_123');

    const explicitLoopback = withAndroidLoopbackAuth('http://127.0.0.1:4391/v1/android/status');
    expect(new Headers(explicitLoopback.headers).get('X-Osmat-Token')).toBe('tok_query_123');

    const desktopHubReq = withAndroidLoopbackAuth('http://127.0.0.1:4390/v1/product/bootstrap');
    expect(new Headers(desktopHubReq.headers).get('X-Osmat-Token')).toBeNull();

    (globalThis as { window?: { OsmatAndroidBridge?: { loopbackToken: string }; location: { port: string; search: string } } }).window = {
      location: { port: '4391', search: '' },
      OsmatAndroidBridge: { loopbackToken: 'tok_bridge_456' },
    };
    const bridgeReq = withAndroidLoopbackAuth('/v1/android/status');
    expect(new Headers(bridgeReq.headers).get('X-Osmat-Token')).toBe('tok_bridge_456');

    // Ephemeral fallback port on Android (non-4391) must still attach X-Osmat-Token via OsmatAndroidBridge
    (globalThis as { window?: unknown }).window = {
      location: { hostname: '127.0.0.1', port: '54321', search: '?osmat_token=tok_eph_789' },
      OsmatAndroidBridge: { loopbackToken: 'tok_eph_789' },
    };
    const ephRelativeReq = withAndroidLoopbackAuth('/v3/remote/sessions');
    expect(new Headers(ephRelativeReq.headers).get('X-Osmat-Token')).toBe('tok_eph_789');
    const ephAbsReq = withAndroidLoopbackAuth('http://127.0.0.1:54321/v1/agenthub/login', { method: 'POST' });
    expect(new Headers(ephAbsReq.headers).get('X-Osmat-Token')).toBe('tok_eph_789');
    const otherPortReq = withAndroidLoopbackAuth('http://127.0.0.1:4390/v1/product/bootstrap');
    expect(new Headers(otherPortReq.headers).get('X-Osmat-Token')).toBeNull();

    (globalThis as { window?: unknown }).window = {
      __TAURI_INTERNALS__: {
        invoke: async (cmd: string, args?: Record<string, unknown>) => {
          invoked.push({ cmd, args });
        },
      },
    };
    await syncDesktopCloseToTray(false);
    expect(invoked).toEqual([{ cmd: 'osmat_set_close_to_tray', args: { enabled: false } }]);

    expect(
      formatLocalizedConnectionLabel(
        { connectionMode: 'server-hub', connectionLabel: '远程服务已连接', gatewayBaseUrl: 'https://hub.example.com' },
        'en',
        MESSAGES.en,
      ),
    ).toBe('Remote Hub Connected');
  });

  it('closes registered BottomSheet/overlay back handlers in strict LIFO order', () => {
    const closed: string[] = [];
    const unregFirst = registerOverlayBackHandler(() => {
      closed.push('first');
      unregFirst();
    });
    const unregSecond = registerOverlayBackHandler(() => {
      closed.push('second');
      unregSecond();
    });

    expect(hasActiveOverlayBack()).toBe(true);
    expect(consumeTopOverlayBack()).toBe(true);
    expect(closed).toEqual(['second']);
    expect(hasActiveOverlayBack()).toBe(true);
    expect(consumeTopOverlayBack()).toBe(true);
    expect(closed).toEqual(['second', 'first']);
    expect(hasActiveOverlayBack()).toBe(false);
    expect(consumeTopOverlayBack()).toBe(false);
  });

  it('folds AgentHub v2.8.42 remote events (deltas, approvals, questions) and formats usage metrics', () => {
    const folded = foldRemoteEvents(
      [
        {
          cursor: 1,
          runner_id: 'r1',
          payload: {
            type: 'event',
            event: {
              kind: 'item/completed',
              binding: { hub_session_id: 'hub-1' },
              raw: { params: { item: { id: 'u1', type: 'userMessage', text: 'Run build' } } },
            },
          },
        },
        {
          cursor: 2,
          runner_id: 'r1',
          payload: {
            type: 'event',
            event: {
              kind: 'item/agentMessage/delta',
              binding: { hub_session_id: 'hub-1' },
              raw: { params: { itemId: 'a1', delta: 'Running ' } },
            },
          },
        },
        {
          cursor: 3,
          runner_id: 'r1',
          payload: {
            type: 'event',
            event: {
              kind: 'item/agentMessage/delta',
              binding: { hub_session_id: 'hub-1' },
              raw: { params: { itemId: 'a1', delta: 'tests now.' } },
            },
          },
        },
        {
          cursor: 4,
          runner_id: 'r1',
          payload: {
            type: 'event',
            event: {
              kind: 'approval_requested',
              binding: { hub_session_id: 'hub-1' },
              approval: {
                approval_id: 'app-1',
                hub_session_id: 'hub-1',
                host_generation: 'gen-1',
                turn_id: 't1',
                can_approve: true,
                can_decline: true,
                tool_name: 'shell',
                command_preview: 'npm test',
                risk_level: 'medium',
              },
            },
          },
        },
        {
          cursor: 5,
          runner_id: 'r1',
          payload: {
            type: 'event',
            event: {
              kind: 'question_requested',
              binding: { hub_session_id: 'hub-1' },
              question: {
                question_id: 'q-1',
                hub_session_id: 'hub-1',
                host_generation: 'gen-1',
                turn_id: 't1',
                prompt: 'Deploy target?',
                options: [{ label: 'Staging' }, { label: 'Production' }],
                multi_select: false,
              },
            },
          },
        },
      ],
      'hub-1',
    );

    expect(folded.items).toHaveLength(2);
    expect(folded.items[0]).toMatchObject({ kind: 'user', text: 'Run build' });
    expect(folded.items[1]).toMatchObject({ kind: 'assistant', text: 'Running tests now.' });
    expect(folded.pendingApprovals).toHaveLength(1);
    expect(folded.pendingApprovals[0]?.approvalId).toBe('app-1');
    expect(folded.pendingQuestions).toHaveLength(1);
    expect(folded.pendingQuestions[0]?.options.map((o) => o.label)).toEqual(['Staging', 'Production']);

    expect(formatUsd(1.234)).toBe('$1.23');
    expect(formatCompactTokens(2_450_000)).toBe('2.45M');
    expect(formatCacheHitRate(100, 900, 0)).toBe('90.0%');
    expect(formatThroughputFloor(500, 10_000)).toBe('50.0 tok/s');

    const measured = resolveInsightsOutputSpeed({
      period: 'today',
      from: '2026-12-09',
      to: '2026-12-09',
      heat_from: '2025-12-09',
      heat_to: '2026-12-09',
      calls: 10,
      sessions: 2,
      input: 10_000,
      output: 2_000,
      cache_read: 50_000,
      cache_write: 0,
      tokens: 62_000,
      cost: 0.5,
      errors: 0,
      recovered: 0,
      retried: 0,
      decode_out: 1_800,
      decode_ms: 9_000,
      decode_n: 8,
      ttft_ms: 24_000,
      ttft_n: 8,
      floor_out: 1_000,
      floor_ms: 20_000,
      floor_n: 2,
      series: [],
      by: { model: [], agent: [], provider: [] },
      heat: [],
      session_rows: [],
    });
    expect(measured.measured).toBe(true);
    expect(measured.label).toBe('实测输出速度');
    expect(measured.value).toBe('200 tok/s');
    expect(measured.sub).toContain('平均首字 3.0s');

    const floorOnly = resolveInsightsOutputSpeed({
      period: 'today',
      from: '2026-12-09',
      to: '2026-12-09',
      heat_from: '2025-12-09',
      heat_to: '2026-12-09',
      calls: 2,
      sessions: 1,
      input: 1_000,
      output: 1_500,
      cache_read: 0,
      cache_write: 0,
      tokens: 2_500,
      cost: 0.1,
      errors: 0,
      recovered: 0,
      retried: 0,
      floor_out: 1_500,
      floor_ms: 30_000,
      floor_n: 1,
      series: [],
      by: { model: [], agent: [], provider: [] },
      heat: [],
      session_rows: [],
    });
    expect(floorOnly.measured).toBe(false);
    expect(floorOnly.label).toBe('输出吞吐下界');
    expect(floorOnly.value).toBe('≥50.0 tok/s');
  });

  it('only loads the responsive Osma wallpaper when selected', () => {
    expect(DEFAULT_UI_PREFS.surfaceStyle).toBe('solid');
    expect(DEFAULT_UI_PREFS.background.mode).toBe('none');
    for (const mode of ['none', 'media'] as const) {
      const prefs = { ...DEFAULT_UI_PREFS, background: { ...DEFAULT_UI_PREFS.background, mode } };
      expect(renderToStaticMarkup(createElement(DynamicBackdrop, { prefs, customMediaObjectUrl: '' }))).toBe('');
    }

    const backdropHtml = renderToStaticMarkup(
      createElement(DynamicBackdrop, {
        prefs: { ...DEFAULT_UI_PREFS, background: { ...DEFAULT_UI_PREFS.background, mode: 'default' } },
        customMediaObjectUrl: '',
      }),
    );
    expect(backdropHtml).toContain(DEFAULT_DESKTOP_WALLPAPER_URL);
    expect(backdropHtml).toContain(DEFAULT_MOBILE_WALLPAPER_URL);
    expect(backdropHtml).toContain('orientation: portrait');
  });

  it('restricts Android loopback token injection strictly to http:// loopback origins and prevents raw upstreamApiKey Bearer leaks', () => {
    (globalThis as { window?: unknown }).window = {
      OsmatAndroidBridge: { getLoopbackToken: () => 'secret-loopback-tok' },
      location: {
        origin: 'http://127.0.0.1:4391',
        protocol: 'http:',
        hostname: '127.0.0.1',
        port: '4391',
        search: '',
      },
    };

    expect(isAndroidLoopbackRequestUrl('http://evil.example:4391/v1/status')).toBe(false);
    expect(isAndroidLoopbackRequestUrl('https://127.0.0.1:4391/v1/status')).toBe(false);
    expect(isAndroidLoopbackRequestUrl('//evil.example/v1/status')).toBe(false);
    expect(isAndroidLoopbackRequestUrl('/\\evil.example/v1/status')).toBe(false);
    expect(isAndroidLoopbackRequestUrl('http://[invalid-url:4391')).toBe(false);

    expect(isAndroidLoopbackRequestUrl('http://127.0.0.1:4391/v1/status')).toBe(true);
    expect(isAndroidLoopbackRequestUrl('http://localhost:4391/v1/runs/stream')).toBe(true);
    expect(isAndroidLoopbackRequestUrl('http://[::1]:4391/v1/status')).toBe(true);
    expect(isAndroidLoopbackRequestUrl('/v1/android/status')).toBe(true);

    // Desktop browser without Android loopback host must reject relative paths
    (globalThis as { window?: unknown }).window = {
      location: {
        origin: 'http://127.0.0.1:4390',
        protocol: 'http:',
        hostname: '127.0.0.1',
        port: '4390',
        search: '',
      },
    };
    expect(isAndroidLoopbackRequestUrl('/v1/runs/stream')).toBe(false);
    expect(isAndroidLoopbackRequestUrl('http://evil.example:4391/v1/runs/stream')).toBe(false);

    // P0 secret boundary: browser SSE client must never interpolate raw upstreamApiKey in Authorization header
    const sseClientSrc = readFileSync(resolve(process.cwd(), 'apps/web/src/state/productSseClient.ts'), 'utf8');
    expect(sseClientSrc).not.toContain('Bearer ${params.settings.upstreamApiKey}');
  });

  it('zeroes Windows WM_NCHITTEST caption drag rects when dialog overlays are open & isolates desktop narrow windows', () => {
    let activeOverlaySelectorMatch: object | null = null;
    (globalThis as { window?: unknown }).window = {
      getComputedStyle: () => ({ display: 'block', visibility: 'visible' }),
    };
    (globalThis as { document?: unknown }).document = {
      querySelector: (sel: string) => (sel.includes('dialog[open]') ? activeOverlaySelectorMatch : null),
    };
    const fakeTopbar = {
      getBoundingClientRect: () => ({ top: 0, left: 0, bottom: 52, right: 1200, width: 1200, height: 52 }),
      querySelectorAll: () => [
        { getBoundingClientRect: () => ({ left: 12, top: 8, width: 36, height: 36 }) },
      ],
    } as unknown as HTMLElement;

    const normalPayload = resolveActiveCaptionPayload(fakeTopbar);
    expect(normalPayload?.barHeight).toBe(52);
    expect(normalPayload?.interactiveRects).toHaveLength(1);

    activeOverlaySelectorMatch = { nodeName: 'DIALOG' };
    expect(resolveActiveCaptionPayload(fakeTopbar)).toEqual({ barHeight: 0, interactiveRects: [] });

    vi.stubGlobal('navigator', {
      userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/134.0.0.0',
    });
    expect(isMobilePlatformContext('win32', true)).toBe(false);
    expect(isMobilePlatformContext('darwin', true)).toBe(false);
    expect(isMobilePlatformContext('linux', true)).toBe(false);
    expect(isMobilePlatformContext('android', false)).toBe(true);
  });

  it('renders multi-formula inline LaTeX with asterisks, balanced-paren links, and multi-line $$ blocks with trailing spaces', () => {
    const inlineHtml = renderToStaticMarkup(
      createElement(MarkdownView, {
        content: 'Dual conjugate $f^*(x) + g^*(y)$ and separate $f^*(x)$ plus $g^*(y)$ — see [Rust](https://en.wikipedia.org/wiki/Rust_(programming_language)).',
      }),
    );
    expect(inlineHtml).not.toContain('<em>');
    expect(inlineHtml).toContain('md-math-inline');
    expect(inlineHtml).toContain('f^*(x) + g^*(y)');
    expect(inlineHtml).toContain('href="https://en.wikipedia.org/wiki/Rust_(programming_language)"');

    const multilineMathDoc = [
      'Intro paragraph.',
      '$$\\begin{aligned}',
      'a &= 1 \\\\',
      '',
      'b &= 2',
      '\\end{aligned}$$ ',
      '',
      'After math paragraph stays intact.',
    ].join('\n');

    const blocks = splitMarkdownBlocks(multilineMathDoc);
    expect(blocks).toHaveLength(3);
    expect(blocks[0]).toBe('Intro paragraph.');
    expect(blocks[1]).toContain('\\begin{aligned}');
    expect(blocks[1]).toContain('b &= 2');
    expect(blocks[2]).toBe('After math paragraph stays intact.');

    let cache = { settledPrefix: '', settledBlocks: [] as string[] };
    for (let cut = 12; cut <= multilineMathDoc.length; cut += 11) {
      cache = stepStreamingMarkdownCache(cache, multilineMathDoc.slice(0, cut)).nextCache;
    }
    expect(stepStreamingMarkdownCache(cache, multilineMathDoc).blocks).toEqual(blocks);

    const fullHtml = renderToStaticMarkup(createElement(MarkdownView, { content: multilineMathDoc }));
    expect(fullHtml).toContain('md-math-block');
    expect(fullHtml).toContain('After math paragraph stays intact.');
  });

  it('isolates concurrent sessions sharing bare approval/question IDs, preserves slim runner queues, and filters stale questions', () => {
    let approvals: Record<string, GlobalRemoteApproval> = {};
    let questions: Record<string, GlobalRemoteQuestion> = {};
    const apply = (frame: { runner_id: string; payload: Record<string, unknown> }) =>
      applyGlobalStreamFrameToInterventions(frame, (u) => { approvals = u(approvals); }, (u) => { questions = u(questions); }, () => {});

    for (const [hub, turn] of [['hub-A', 'tA'], ['hub-B', 'tB']] as const) {
      apply({ runner_id: 'r1', payload: { type: 'event', event: { kind: 'approval_requested', binding: { hub_session_id: hub, runner_id: 'r1' }, approval: { approval_id: 'same-id', hub_session_id: hub, host_generation: 'g1', turn_id: turn } } } });
      apply({ runner_id: 'r1', payload: { type: 'event', event: { kind: 'question_requested', binding: { hub_session_id: hub, runner_id: 'r1' }, question: { question_id: 'same-q', hub_session_id: hub, host_generation: 'g1', turn_id: turn, prompt: `${hub}?` } } } });
    }
    expect(mergeGlobalPendingApprovals(approvals, { runnerId: 'r1', hubSessionId: 'hub-A' }, [], new Map())).toHaveLength(2);
    expect(mergeGlobalPendingQuestions(questions, { runnerId: 'r1', hubSessionId: 'hub-A' }, [], new Map())).toHaveLength(2);

    apply({ runner_id: 'r1', payload: { type: 'event', event: { kind: 'approval_resolved', approval_id: 'same-id', binding: { hub_session_id: 'hub-A', runner_id: 'r1' } } } });
    apply({ runner_id: 'r1', payload: { type: 'event', event: { kind: 'question_resolved', question_id: 'same-q', binding: { hub_session_id: 'hub-A', runner_id: 'r1' } } } });
    expect(Object.keys(approvals)).toEqual([interventionKey('r1', 'hub-B', 'same-id')]);
    expect(Object.keys(questions)).toEqual([questionKey('r1', { hubSessionId: 'hub-B', questionId: 'same-q' })]);

    const prevRunner: RemoteRunnerInfo = {
      id: 'r1', online: true, hostGeneration: 'g1', workspaces: ['/ws'], workspaceLabels: {}, remoteFsSupported: true, candidates: [], hasFullDiscovery: true,
      pendingApprovals: [{ approvalId: 'same-id', hubSessionId: 'hub-B', hostGeneration: 'g1', turnId: 'tB' }],
      pendingQuestions: [{ questionId: 'same-q', hubSessionId: 'hub-B', hostGeneration: 'g1', turnId: 'tB', prompt: 'B?', options: [], multiSelect: false }],
    };
    const slimSameGen: RemoteRunnerInfo = { id: 'r1', online: true, hostGeneration: 'g1', workspaces: [], workspaceLabels: {}, remoteFsSupported: true, candidates: [], hasFullDiscovery: false, pendingApprovals: [], pendingQuestions: [] };
    const mergedSlim = mergeSlimRunnersWithoutFlash([prevRunner], [slimSameGen]);
    expect(mergedSlim[0]?.pendingApprovals).toHaveLength(1);
    expect(mergedSlim[0]?.pendingQuestions).toHaveLength(1);
    expect(Object.keys(extractInitialGlobalInterventions(mergedSlim).approvals)).toEqual([interventionKey('r1', 'hub-B', 'same-id')]);

    const sseOnly = { [interventionKey('r1', 'hub-C', 'sse-1')]: { runnerId: 'r1', approvalId: 'sse-1', hubSessionId: 'hub-C', hostGeneration: 'g1', turnId: 'tC' } };
    const extract = (r: RemoteRunnerInfo): Array<[string, GlobalRemoteApproval]> =>
      (r.pendingApprovals ?? []).map((a) => [interventionKey(r.id, a.hubSessionId, a.approvalId), { ...a, runnerId: r.id }]);
    const afterSlim = reconcileSnapshotInterventions(sseOnly, [{ ...prevRunner, pendingApprovals: [] }], [slimSameGen], [{ ...slimSameGen, pendingApprovals: [] }], { snapshotStale: false, gatewayPartial: false }, extract);
    expect(Object.keys(afterSlim)).toEqual([interventionKey('r1', 'hub-C', 'sse-1')]);

    const slimNewGen: RemoteRunnerInfo = { ...slimSameGen, hostGeneration: 'g2' };
    const mergedNewGen = mergeSlimRunnersWithoutFlash([prevRunner], [slimNewGen]);
    expect(mergedNewGen[0]?.pendingApprovals).toBeUndefined();
    expect(Object.keys(reconcileSnapshotInterventions(sseOnly, [prevRunner], [slimNewGen], mergedNewGen, { snapshotStale: false, gatewayPartial: false }, extract))).toEqual([]);

    const qB = Object.values(questions)[0]!;
    const liveSess = { runnerId: 'r1', hubSessionId: 'hub-B', executionState: 'awaiting_input', currentTurnId: 'tB', hostGeneration: 'g1' } as RemoteSessionInfo;
    expect(mergeGlobalPendingQuestions(questions, { runnerId: 'r1', hubSessionId: 'hub-B' }, [qB], new Map(), [], [liveSess])).toHaveLength(1);
    expect(mergeGlobalPendingQuestions(questions, { runnerId: 'r1', hubSessionId: 'hub-B' }, [qB], new Map(), [], [{ ...liveSess, executionState: 'idle' }])).toHaveLength(0);
    expect(mergeGlobalPendingQuestions(questions, { runnerId: 'r1', hubSessionId: 'hub-B' }, [qB], new Map(), [], [{ ...liveSess, executionState: 'completed' }])).toHaveLength(0);
    expect(mergeGlobalPendingQuestions(questions, { runnerId: 'r1', hubSessionId: 'hub-B' }, [qB], new Map(), [], [{ ...liveSess, currentTurnId: 'tC', executionState: 'running' }])).toHaveLength(0);
    expect(mergeGlobalPendingQuestions(questions, { runnerId: 'r1', hubSessionId: 'hub-B' }, [qB], new Map(), [], [{ ...liveSess, hostGeneration: 'g2' }])).toHaveLength(0);
    expect([mergeGlobalPendingQuestions(questions, { runnerId: 'r1', hubSessionId: 'hub-B' }, [qB], new Map(), [], [liveSess], [slimNewGen]).length, mergeGlobalPendingApprovals(approvals, { runnerId: 'r1', hubSessionId: 'hub-B' }, [], new Map(), [], [liveSess], [slimNewGen]).length]).toEqual([0, 0]);
  });

  it('hardens Git diff client errors/aborts, parses tracked binary patches, and propagates workspace truncation', async () => {
    const parsedBin = parseAllUnifiedDiffs('--- a/assets/logo.png\n+++ b/assets/logo.png\n@@ -0,0 +0,0 @@\n(binary file)', 'assets/logo.png');
    expect(parsedBin[0]?.lines.some((l) => l.text.includes('(binary file)'))).toBe(true);

    const ctrl = new AbortController();
    vi.stubGlobal('fetch', vi.fn(async (_u: string, init?: RequestInit) => {
      if (init?.signal?.aborted) throw Object.assign(new Error('aborted'), { name: 'AbortError' });
      return { ok: false, status: 500, json: async () => ({ error: 'git_exec_failed' }) };
    }));
    expect(await fetchWorkspaceGitDiff('/tmp/ws-a', ctrl.signal, true)).toEqual({ ok: false, error: 'git_exec_failed' });
    ctrl.abort();
    expect(await fetchWorkspaceGitDiff('/tmp/ws-a', ctrl.signal, true)).toMatchObject({ ok: false, aborted: true });
    vi.stubGlobal('fetch', vi.fn(async () => { throw new Error('ECONNREFUSED'); }));
    expect(await fetchWorkspaceGitDiff('/tmp/ws-b', new AbortController().signal, true)).toEqual({ ok: false, error: 'ECONNREFUSED' });

    const headers = new Headers({ 'content-type': 'application/json' });
    vi.stubGlobal('fetch', vi.fn(async (url: string) => ({
      ok: true, status: 200, headers,
      json: async () => (url.includes('/v1/workspaces/files')
        ? { ok: true, truncated: true, files: [{ path: 'a.txt', name: 'a.txt', isDir: false, sizeBytes: 12, updatedAt: '2026-12-22T00:00:00Z' }] }
        : { ok: true, serverVersion: '2.10.7', sessions: [], checkpoints: [], workspaces: [] }),
    })));
    await fetchProductBootstrap();
    let truncated = false;
    expect(await fetchProductWorkspaceFiles('/tmp/large-ws', undefined, false, (t) => { truncated = t; })).toHaveLength(1);
    expect(truncated).toBe(true);
  });
});
