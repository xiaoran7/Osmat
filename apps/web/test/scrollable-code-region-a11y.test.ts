/**
 * WCAG 2.2 SC 2.1.1 / 2.4.7 / 4.1.2 Accessibility Regression Tests for ScrollableCodeRegion
 * (`scrollable-code-region-a11y.test.ts`).
 * Verifies the shared polymorphic `ScrollableCodeRegion` primitive, its inset `:focus-visible`
 * CSS rule, and rendered accessibility semantics (`tabindex="0"`, `role="region"`, localized
 * `aria-label`) across all nine migrated viewers plus `ToolCodeSection`.
 * Author: Tanner
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

let stateOverrides: Map<number, unknown> | null = null;
let stateCursor = 0;

vi.mock('react', async (importOriginal) => {
  const actual = await importOriginal<typeof import('react')>();
  return {
    ...actual,
    useState<T>(initial: T | (() => T)) {
      if (!stateOverrides) return actual.useState(initial);
      const idx = stateCursor++;
      if (stateOverrides.has(idx)) {
        return [stateOverrides.get(idx) as T, () => {}] as const;
      }
      const value = typeof initial === 'function' ? (initial as () => T)() : initial;
      return [value, () => {}] as const;
    },
  };
});

import { createElement, type ReactElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { I18nProvider, type OsmatLocale } from '../src/i18n/messages';
import { ScrollableCodeRegion } from '../src/components/ScrollableCodeRegion';
import { FencedCodeBlock } from '../src/components/MarkdownCodeAndBlocks';
import { UnifiedDiffViewer } from '../src/components/UnifiedDiffViewer';
import { AgentHubApprovalCard } from '../src/components/AgentHubApprovalCard';
import { ComposerApprovalBanner } from '../src/components/ComposerAuxiliaryBars';
import { ToolCodeSection } from '../src/components/ToolActivitySummary';
import { CheckpointsModal } from '../src/components/CommandPaletteAndCheckpoints';
import { ContextWorkspaceFilesPanel } from '../src/components/ContextWorkspaceFilesPanel';
import { ContextCollabPanel } from '../src/components/ContextCollabPanel';
import { MagpieStage } from '../src/components/MagpieStage';
import { MagpieTelemetrySheet } from '../src/components/MagpieTelemetrySheet';
import type { AgentHubGlobalStore } from '../src/state/useAgentHubStore';
import type { MagpiePluginStore } from '../src/state/useMagpiePluginStore';
import type { OsmatProductStore, PendingRuntimeApproval } from '../src/types/product';
import type { RemotePendingApproval, RemoteSessionInfo } from '../src/lib/agenthubRemoteClient';

function renderWithLocale(locale: OsmatLocale, element: ReactElement): string {
  return renderToStaticMarkup(
    createElement(I18nProvider, { locale, setLocale: () => {}, children: element }),
  );
}

function renderWithStateOverrides(
  overrides: Record<number, unknown>,
  renderFn: () => string,
): string {
  stateOverrides = new Map(Object.entries(overrides).map(([k, v]) => [Number(k), v]));
  stateCursor = 0;
  try {
    return renderFn();
  } finally {
    stateOverrides = null;
    stateCursor = 0;
  }
}

afterEach(() => {
  stateOverrides = null;
  stateCursor = 0;
});

describe('ScrollableCodeRegion primitive', () => {
  it('renders a keyboard-focusable <pre> region by default and merges classes', () => {
    const html = renderToStaticMarkup(
      createElement(
        ScrollableCodeRegion,
        { className: 'ah-code-pre mono', 'aria-label': 'Command preview', 'data-testid': 'cmd' } as never,
        'npm run verify',
      ),
    );
    expect(html).toContain('<pre ');
    expect(html).toContain('class="scrollable-code-region ah-code-pre mono"');
    expect(html).toContain('role="region"');
    expect(html).toContain('tabindex="0"');
    expect(html).toContain('aria-label="Command preview"');
    expect(html).toContain('data-testid="cmd"');
  });

  it('renders a keyboard-focusable <div> region when as="div" is passed', () => {
    const html = renderToStaticMarkup(
      createElement(
        ScrollableCodeRegion,
        { as: 'div', 'aria-label': 'Unified diff', style: { maxHeight: 200 } },
        createElement('span', null, '+ added line'),
      ),
    );
    expect(html).toContain('<div ');
    expect(html).toContain('class="scrollable-code-region"');
    expect(html).toContain('role="region"');
    expect(html).toContain('tabindex="0"');
    expect(html).toContain('aria-label="Unified diff"');
    expect(html).toContain('max-height:200px');
  });
});

describe('ScrollableCodeRegion viewer migrations', () => {
  it('renders Markdown FencedCodeBlock code and diff regions with localized labels', () => {
    const enCode = renderWithLocale(
      'en',
      createElement(FencedCodeBlock, { lang: 'ts', code: 'const x = 1;', isStreaming: false, findQuery: '' }),
    );
    expect(enCode).toContain('<pre class="scrollable-code-region" role="region" tabindex="0" aria-label="TypeScript code block">');

    const zhCode = renderWithLocale(
      'zh',
      createElement(FencedCodeBlock, { lang: 'ts', code: 'const x = 1;', isStreaming: false, findQuery: '' }),
    );
    expect(zhCode).toContain('<pre class="scrollable-code-region" role="region" tabindex="0" aria-label="TypeScript 代码块">');

    const enDiff = renderWithLocale(
      'en',
      createElement(FencedCodeBlock, { lang: 'diff', code: '+line1\n-line2', isStreaming: false, findQuery: '' }),
    );
    expect(enDiff).toContain('aria-label="Diff block"');
    expect(enDiff).toContain('role="region"');
    expect(enDiff).toContain('tabindex="0"');

    const zhDiff = renderWithLocale(
      'zh',
      createElement(FencedCodeBlock, { lang: 'diff', code: '+line1\n-line2', isStreaming: false, findQuery: '' }),
    );
    expect(zhDiff).toContain('aria-label="差异代码块"');
  });

  it('renders UnifiedDiffViewer as a keyboard-focusable div region in en and zh', () => {
    const lines = [{ kind: 'add' as const, text: '+export const ok = true;', newLine: 1 }];
    const enHtml = renderToStaticMarkup(createElement(UnifiedDiffViewer, { lines, isEn: true }));
    expect(enHtml).toContain('<div class="scrollable-code-region ah-diff-viewer mono" role="region" tabindex="0" aria-label="Unified diff">');

    const zhHtml = renderToStaticMarkup(createElement(UnifiedDiffViewer, { lines, isEn: false }));
    expect(zhHtml).toContain('<div class="scrollable-code-region ah-diff-viewer mono" role="region" tabindex="0" aria-label="代码差异">');
  });

  it('renders AgentHubApprovalCard command and diff previews through ScrollableCodeRegion', () => {
    const approval = {
      approvalId: 'ap-1',
      hubSessionId: 'hub-1',
      toolName: 'Bash',
      commandPreview: 'git status && npm run verify',
      diff: '--- a/file.ts\n+++ b/file.ts\n+const ok = true;',
    } as RemotePendingApproval;
    const session = {
      runnerId: 'r-1',
      hubSessionId: 'hub-1',
      agent: 'codex',
      online: true,
      controlConnected: true,
    } as RemoteSessionInfo;
    const agentHub = {
      browserOnline: true,
      cmdBusy: false,
      resolvingIds: new Set<string>(),
      refreshSnapshot: vi.fn(),
      refreshActiveHistory: vi.fn(),
      resolveApproval: vi.fn(),
      sendSessionCommand: vi.fn(),
    } as unknown as AgentHubGlobalStore;

    const enHtml = renderToStaticMarkup(
      createElement(AgentHubApprovalCard, { approval, session, agentHub, isEn: true }),
    );
    expect(enHtml).toContain('<pre class="scrollable-code-region ah-code-pre mono" role="region" tabindex="0" aria-label="Command preview">');
    expect(enHtml).toContain('<pre class="scrollable-code-region ah-output-pre mono" role="region" tabindex="0" aria-label="Change diff preview">');

    const zhHtml = renderToStaticMarkup(
      createElement(AgentHubApprovalCard, { approval, session, agentHub, isEn: false }),
    );
    expect(zhHtml).toContain('aria-label="命令预览"');
    expect(zhHtml).toContain('aria-label="修改差异预览"');
  });

  it('renders ComposerApprovalBanner command preview through ScrollableCodeRegion', () => {
    const approval: PendingRuntimeApproval = {
      requestId: 'req-1',
      sessionId: 'sess-1',
      toolName: 'exec_shell',
      title: 'Run shell',
      detail: 'Execute verification command',
      input: { command: 'npm run verify' },
    };

    const enHtml = renderWithLocale(
      'en',
      createElement(ComposerApprovalBanner, { approval, onResolve: () => {} }),
    );
    expect(enHtml).toContain('<pre class="scrollable-code-region ah-code-pre mono" role="region" tabindex="0" aria-label="Approval command preview">');

    const zhHtml = renderWithLocale(
      'zh',
      createElement(ComposerApprovalBanner, { approval, onResolve: () => {} }),
    );
    expect(zhHtml).toContain('aria-label="待审批命令预览"');
  });

  it('aligns ToolCodeSection to render through ScrollableCodeRegion', () => {
    const inputHtml = renderToStaticMarkup(
      createElement(ToolCodeSection, { label: 'Command', text: 'ls -la' }),
    );
    expect(inputHtml).toContain('<pre class="scrollable-code-region ah-code-pre mono" role="region" tabindex="0" aria-label="Command">');

    const outputHtml = renderToStaticMarkup(
      createElement(ToolCodeSection, { label: 'Output', text: 'total 0', output: true }),
    );
    expect(outputHtml).toContain('<pre class="scrollable-code-region ah-output-pre mono" role="region" tabindex="0" aria-label="Output">');
  });

  it('renders CheckpointsModal diff box through ScrollableCodeRegion', () => {
    const store = {
      checkpointsModalOpen: true,
      setCheckpointsModalOpen: vi.fn(),
      activeSession: { sessionId: 's-1' },
      checkpoints: [
        {
          checkpointId: 'cp-1',
          sessionId: 's-1',
          filePath: 'src/index.ts',
          additions: 1,
          deletions: 0,
          diffPatch: '+export const ready = true;',
          rolledBack: false,
        },
      ],
      rollbackCheckpoint: vi.fn(),
    } as unknown as OsmatProductStore;

    const enHtml = renderWithLocale('en', createElement(CheckpointsModal, { store }));
    expect(enHtml).toContain('class="scrollable-code-region tool-bounded-scroll"');
    expect(enHtml).toContain('role="region"');
    expect(enHtml).toContain('tabindex="0"');
    expect(enHtml).toContain('aria-label="Checkpoint diff for src/index.ts"');

    const zhHtml = renderWithLocale('zh', createElement(CheckpointsModal, { store }));
    expect(zhHtml).toContain('aria-label="检查点差异：src/index.ts"');
  });

  it('renders ContextWorkspaceFilesPanel file preview through ScrollableCodeRegion', () => {
    const store = {
      selectedWorkspacePath: '/workspace/demo',
      listWorkspaceTree: vi.fn(),
      addQuote: vi.fn(),
      pushToast: vi.fn(),
    } as unknown as OsmatProductStore;

    // useState order in ContextWorkspaceFilesPanel:
    // 0: subPath, 1: files, 2: error, 3: truncated, 4: loading, 5: preview, 6: previewLoadingPath
    const html = renderWithStateOverrides(
      { 5: { path: 'src/app.ts', content: 'export const app = 1;', truncated: false } },
      () => renderToStaticMarkup(createElement(ContextWorkspaceFilesPanel, { store })),
    );
    expect(html).toContain('<pre class="scrollable-code-region ctx-file-preview" role="region" tabindex="0" aria-label="文件预览：src/app.ts">');
  });

  it('renders ContextCollabPanel slot diff preview through ScrollableCodeRegion', () => {
    const store = {
      connectionMode: 'server-hub',
      selectedWorkspacePath: '/workspace/demo',
      hostCapabilities: { workspaceRoot: '/workspace/demo' },
      pushToast: vi.fn(),
      selectSession: vi.fn(),
    } as unknown as OsmatProductStore;

    const overview = {
      isGitRepo: true,
      baseBranch: 'main',
      recommendation: { recommendedMode: 'isolated_worktree', reason: '' },
      slots: [
        {
          slotId: 'slot-1',
          branchName: 'agent/slot-1',
          taskTitle: 'Agent A',
          status: 'active',
          changedFiles: ['src/app.ts'],
          aheadCommits: 1,
        },
      ],
      overlaps: [],
      decisions: [],
      leases: [],
    };
    // useState order in ContextCollabPanel:
    // 0: overview, ..., 9: slotDiffs
    const html = renderWithStateOverrides(
      {
        0: overview,
        9: { 'slot-1': { slotId: 'slot-1', patch: '+const merged = true;' } },
      },
      () => renderToStaticMarkup(createElement(ContextCollabPanel, { store })),
    );
    expect(html).toContain('<pre class="scrollable-code-region ctx-diff-pre" role="region" tabindex="0" aria-label="协作槽位差异预览">');
  });

  it('renders MagpieStage and MagpieTelemetrySheet MCP output through ScrollableCodeRegion', () => {
    const store = { pushToast: vi.fn() } as unknown as OsmatProductStore;
    const magpiePlugin = {
      config: {
        enabled: true,
        effectiveBaseUrl: 'https://magpie.example.invalid',
        enabledMcpServers: ['web-search'],
      },
      dashboard: {
        ok: true,
        mcp: { servers: [{ name: 'web-search', endpoint: '/mcp/web-search', description: 'Search' }] },
      },
      loadingDashboard: false,
      refreshingQuotas: false,
      savingConfig: false,
      window: '24h',
      dashboardError: null,
      statuslineError: null,
      refreshDashboard: vi.fn(),
      refreshQuotas: vi.fn(),
      toggleMcpServer: vi.fn(),
    } as unknown as MagpiePluginStore;

    // useState order in MagpieStage:
    // 0: activeTab, 1: models, 2: loadingModels, 3: modelsError, 4: modelsRefreshSeq, 5: modelSearch, 6: mcpTestOutput
    const stageEnHtml = renderWithStateOverrides(
      { 0: 'models', 6: 'tools/list ok (3 tools)' },
      () => renderWithLocale('en', createElement(MagpieStage, { store, magpiePlugin, onBackToChat: () => {} })),
    );
    expect(stageEnHtml).toContain('<pre class="scrollable-code-region mp-mcp-output mono" role="region" tabindex="0" aria-label="MCP test output">');

    const stageZhHtml = renderWithStateOverrides(
      { 0: 'models', 6: 'tools/list ok (3 tools)' },
      () => renderWithLocale('zh', createElement(MagpieStage, { store, magpiePlugin, onBackToChat: () => {} })),
    );
    expect(stageZhHtml).toContain('<pre class="scrollable-code-region mp-mcp-output mono" role="region" tabindex="0" aria-label="MCP 测试输出">');

    // useState order in MagpieTelemetrySheet:
    // 0: activeTab, 1: mcpTestOutput
    const sheetHtml = renderWithStateOverrides(
      { 0: 'mcp', 1: 'tools/list ok (3 tools)' },
      () => renderToStaticMarkup(createElement(MagpieTelemetrySheet, { magpiePlugin, onOpenSettings: () => {}, inline: true })),
    );
    expect(sheetHtml).toContain('<pre class="scrollable-code-region ah-code-pre mono" role="region" tabindex="0" aria-label="MCP 测试输出">');
  });
});

describe('ScrollableCodeRegion focus-visible stylesheet rule', () => {
  it('defines an inset 2px --cds-clay focus-visible ring without !important', () => {
    const css = readFileSync(resolve(process.cwd(), 'apps/web/src/styles/cds-tokens.css'), 'utf8');
    const ruleIdx = css.indexOf('.scrollable-code-region:focus-visible');
    expect(ruleIdx).toBeGreaterThan(-1);
    const blockEnd = css.indexOf('}', ruleIdx);
    const ruleBody = css.slice(ruleIdx, blockEnd + 1);
    expect(ruleBody).toContain('outline: 2px solid var(--cds-clay)');
    expect(ruleBody).toContain('outline-offset: -2px');
    expect(ruleBody).not.toContain('!important');
  });
});
