/**
 * Regression tests for MagpieTelemetrySheet narrow-viewport layout clamping,
 * MCP row wrapping / shared .mp-mcp-actions class, >=44px touch targets,
 * inset :focus-visible rings, and roving-tab scrollIntoView behavior.
 * Author: Tanner
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { createElement, type Context, type ReactElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { MagpieDashboardSnapshot, PublicMagpiePluginConfig } from '@osmat/protocol';

interface HookHarness {
  states: unknown[];
  refs: Array<{ current: unknown }>;
  stateIdx: number;
  refIdx: number;
  effects: Array<() => void | (() => void)>;
}

const harnessBox = vi.hoisted(() => ({ current: null as HookHarness | null }));

vi.mock('react', async (importOriginal) => {
  const actual = await importOriginal<typeof import('react')>();
  return {
    ...actual,
    useState(init: unknown) {
      const h = harnessBox.current;
      if (!h) return actual.useState(init);
      const idx = h.stateIdx++;
      if (!(idx in h.states)) {
        h.states[idx] = typeof init === 'function' ? (init as () => unknown)() : init;
      }
      const setter = (next: unknown) => {
        h.states[idx] = typeof next === 'function' ? (next as (prev: unknown) => unknown)(h.states[idx]) : next;
      };
      return [h.states[idx], setter];
    },
    useRef(init: unknown) {
      const h = harnessBox.current;
      if (!h) return actual.useRef(init);
      const idx = h.refIdx++;
      if (!(idx in h.refs)) h.refs[idx] = { current: init };
      return h.refs[idx];
    },
    useCallback(fn: unknown, deps: unknown[]) {
      const h = harnessBox.current;
      if (!h) return actual.useCallback(fn as never, deps);
      return fn;
    },
    useMemo(fn: () => unknown, deps: unknown[]) {
      const h = harnessBox.current;
      if (!h) return actual.useMemo(fn, deps);
      return fn();
    },
    useEffect(fn: () => void | (() => void), deps?: unknown[]) {
      const h = harnessBox.current;
      if (!h) return actual.useEffect(fn, deps);
      h.effects.push(fn);
    },
    useId() {
      const h = harnessBox.current;
      if (!h) return actual.useId();
      return ':r-mp-sheet:';
    },
    useContext<T>(ctx: Context<T>) {
      const h = harnessBox.current;
      if (!h) return actual.useContext(ctx);
      if (ctx === (I18nContext as unknown as Context<T>)) {
        const catalog = getMessages('zh');
        return { locale: 'zh', t: catalog, m: catalog, setLocale: () => {} } as unknown as T;
      }
      return (ctx as unknown as { _currentValue: T })._currentValue;
    },
  };
});

import { DEFAULT_MAGPIE_PUBLIC_CONFIG } from '../src/lib/magpiePluginClient';
import { MagpieMcpServerList } from '../src/components/MagpieMcpServerList';
import { MagpieTelemetrySheet } from '../src/components/MagpieTelemetrySheet';
import { I18nContext, I18nProvider, getMessages } from '../src/i18n/messages';
import type { MagpiePluginStore } from '../src/state/useMagpiePluginStore';

function collectElements(
  node: ReactNode,
  out: Array<ReactElement<Record<string, unknown>>> = [],
): Array<ReactElement<Record<string, unknown>>> {
  if (!node || typeof node !== 'object') return out;
  if (Array.isArray(node)) {
    for (const child of node) collectElements(child, out);
    return out;
  }
  const el = node as ReactElement<Record<string, unknown>>;
  if (el.props) {
    out.push(el);
    collectElements(el.props.children as ReactNode, out);
  }
  return out;
}

function makeConfig(overrides: Partial<PublicMagpiePluginConfig> = {}): PublicMagpiePluginConfig {
  return {
    ...DEFAULT_MAGPIE_PUBLIC_CONFIG,
    enabled: true,
    reusePrimaryEndpoint: false,
    baseUrl: 'http://127.0.0.1:3425',
    effectiveBaseUrl: 'http://127.0.0.1:3425',
    hasApiKey: true,
    apiKeyMasked: 'mp-***1',
    enabledMcpServers: ['web-search'],
    ...overrides,
  };
}

function makeDashboard(): MagpieDashboardSnapshot {
  return {
    ok: true,
    configured: true,
    enabled: true,
    probedAt: '2026-12-30T08:00:00.000Z',
    effectiveBaseUrl: 'http://127.0.0.1:3425',
    heldKeyMode: false,
    degradedEndpoints: [],
    hello: { ok: true, service: 'magpie', version: '2.10.7' },
    statusline: { ok: true, text: '65% · $0.42', compact: '65% · $0.42' },
    limit: null,
    quotas: { ok: true, cards: [] },
    accounts: [],
    usage: null,
    recentRequests: [],
    concurrency: null,
    trace: [],
    mcpServers: [
      {
        name: 'super-long-cloud-mcp-server-identifier-for-narrow-viewport',
        endpoint: 'https://magpie.example.invalid/v1/magpie/mcp/super-long-endpoint',
        enabled: true,
      },
    ],
  };
}

function makeStoreStub(): MagpiePluginStore {
  return {
    config: makeConfig(),
    configLoaded: true,
    statusline: { ok: true, text: '65%', compact: '65%' },
    dashboard: makeDashboard(),
    statuslineError: null,
    dashboardError: null,
    window: '24h',
    setWindow: () => {},
    sheetOpen: true,
    setSheetOpen: () => {},
    loadingDashboard: false,
    refreshingQuotas: false,
    savingConfig: false,
    reloadConfig: async () => {},
    saveConfig: async () => true,
    probeConnection: async () => ({ ok: true }),
    refreshDashboard: async () => {},
    refreshQuotas: async () => {},
    toggleMcpServer: async () => {},
    listMcpTools: async () => ({ ok: true, server: '', tools: [] }),
    invokeMcpTool: async () => ({ ok: true, server: '', tool: '', contentText: '' }),
    fetchSessionRoute: async () => null,
  };
}

const origDocument = globalThis.document;

afterEach(() => {
  harnessBox.current = null;
  if (origDocument === undefined) {
    delete (globalThis as { document?: unknown }).document;
  } else {
    globalThis.document = origDocument;
  }
  vi.restoreAllMocks();
});

describe('MagpieTelemetrySheet narrow-viewport layout and a11y', () => {
  it('calls focus() and scrollIntoView({ block: "nearest", inline: "nearest" }) on roving tab navigation and stays safe when scrollIntoView is absent', () => {
    const harness: HookHarness = { states: [], refs: [], stateIdx: 0, refIdx: 0, effects: [] };
    harnessBox.current = harness;

    const focusSpy = vi.fn();
    const scrollSpy = vi.fn();
    const noScrollFocusSpy = vi.fn();

    const byId: Record<string, { focus: () => void; scrollIntoView?: (opts: ScrollIntoViewOptions) => void }> = {
      'r-mp-sheet-tab-usage': { focus: focusSpy, scrollIntoView: scrollSpy },
      'r-mp-sheet-tab-mcp': { focus: noScrollFocusSpy },
    };

    (globalThis as unknown as { document: { getElementById: (id: string) => unknown } }).document = {
      getElementById: (id: string) => byId[id] ?? null,
    };

    const renderSheet = () => {
      harness.stateIdx = 0;
      harness.refIdx = 0;
      harness.effects = [];
      return MagpieTelemetrySheet({
        inline: true,
        magpiePlugin: makeStoreStub(),
        onOpenSettings: () => {},
      });
    };

    const tree = renderSheet();
    const tabButtons = collectElements(tree).filter(
      (el) => el.type === 'button' && el.props.role === 'tab',
    );
    expect(tabButtons).toHaveLength(4);

    // ArrowRight from quotas (idx 0) -> usage (idx 1)
    const preventDefault1 = vi.fn();
    (tabButtons[0]!.props.onKeyDown as (e: unknown) => void)({
      key: 'ArrowRight',
      preventDefault: preventDefault1,
    });
    expect(preventDefault1).toHaveBeenCalledTimes(1);
    expect(focusSpy).toHaveBeenCalledTimes(1);
    expect(scrollSpy).toHaveBeenCalledWith({ block: 'nearest', inline: 'nearest' });

    // End key -> mcp (idx 3) where element omits scrollIntoView (jsdom/SSR safety)
    const preventDefault2 = vi.fn();
    expect(() => {
      (tabButtons[0]!.props.onKeyDown as (e: unknown) => void)({
        key: 'End',
        preventDefault: preventDefault2,
      });
    }).not.toThrow();
    expect(preventDefault2).toHaveBeenCalledTimes(1);
    expect(noScrollFocusSpy).toHaveBeenCalledTimes(1);
  });

  it('renders shared .mp-mcp-actions without inline action wrapper styles for both sheet and stage variants', () => {
    const servers = makeDashboard().mcpServers!;
    for (const variant of ['sheet', 'stage'] as const) {
      const html = renderToStaticMarkup(
        createElement(
          I18nProvider,
          { locale: 'zh', setLocale: () => {} },
          createElement(MagpieMcpServerList, {
            variant,
            availability: 'ready',
            enabled: true,
            mcpServers: servers,
            enabledMcpServers: [servers[0]!.name],
            testingServer: null,
            mcpTestOutput: null,
            savingConfig: false,
            onTestServer: () => {},
            onToggleServer: () => {},
          }),
        ),
      );
      expect(html).toContain('<div class="mp-mcp-actions">');
      expect(html).not.toContain('flex-shrink:0');
    }
  });

  it('clamps .mp-tabpanel-locked, wraps .mp-mcp-row/.mp-mcp-actions, raises touch targets to 44px, and defines inset :focus-visible outlines in magpie-plugin.css', () => {
    const css = readFileSync(resolve(process.cwd(), 'apps/web/src/styles/magpie-plugin.css'), 'utf8');

    // 1. Clamped drawer height without changing .is-inline
    const lockedBlock = css.match(/\.mp-tabpanel-locked\s*\{([^}]*)\}/);
    expect(lockedBlock?.[1]).toContain('height: min(430px, 58vh);');
    expect(lockedBlock?.[1]).toContain('min-height: min(430px, 58vh);');
    expect(lockedBlock?.[1]).toContain('max-height: 58vh;');

    const inlineBlock = css.match(/\.mp-tabpanel-locked\.is-inline\s*\{([^}]*)\}/);
    expect(inlineBlock?.[1]).toContain('height: auto;');
    expect(inlineBlock?.[1]).toContain('min-height: 260px;');
    expect(inlineBlock?.[1]).toContain('max-height: none;');

    // 2. Wrapping MCP rows, min-width: 0 metadata block, and .mp-mcp-actions
    expect(css).toMatch(/\.mp-mcp-row\s*\{[^}]*flex-wrap:\s*wrap;/);
    expect(css).toMatch(/\.mp-mcp-row\s*>\s*:first-child\s*\{[^}]*min-width:\s*0;/);
    expect(css).toMatch(/\.mp-mcp-actions\s*\{[^}]*flex-wrap:\s*wrap;[^}]*max-width:\s*100%;/);
    expect(css).toMatch(/@media\s*\(max-width:\s*700px\)\s*\{[\s\S]*\.mp-mcp-actions\s*\{\s*width:\s*100%;/);

    // 3. 44px touch targets under @media (pointer: coarse), (max-width: 700px)
    const coarseBlock = css.match(/@media\s*\(pointer:\s*coarse\),\s*\(max-width:\s*700px\)\s*\{([\s\S]*?)\n\}/);
    expect(coarseBlock).toBeTruthy();
    for (const sel of [
      '.mp-header-pill',
      '.mp-tab-btn',
      '.mp-unread-summary',
      '.mp-telemetry-top-actions .btn',
      '.mp-tabpanel-locked .mp-row-between .btn',
      '.mp-mcp-row .btn',
    ]) {
      expect(coarseBlock![1]).toContain(sel);
    }

    // 4. Inset :focus-visible rings on .mp-tab-btn and .mp-unread-summary
    expect(css).toMatch(
      /\.mp-tab-btn:focus-visible\s*\{[^}]*outline:\s*2px solid var\(--cds-clay-ink\);[^}]*outline-offset:\s*-2px;/,
    );
    expect(css).toMatch(
      /\.mp-unread-summary:focus-visible\s*\{[^}]*outline:\s*2px solid var\(--cds-clay-ink\);[^}]*outline-offset:\s*-2px;/,
    );

    // 5. Zero !important added in magpie-plugin.css
    expect(css).not.toContain('!important');
  });
});
