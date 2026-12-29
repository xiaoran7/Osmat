/**
 * WCAG 2.2 SC 2.1.1 / 2.4.7 / 4.1.2 Accessibility Regression Tests for ScrollableCodeRegion
 * (`scrollable-code-region-a11y.test.ts`).
 * Verifies the shared polymorphic `ScrollableCodeRegion` primitive, its inset `:focus-visible`
 * CSS rule, and rendered accessibility semantics (`tabindex="0"`, `role="region"`, localized
 * `aria-label`) across all migrated viewers plus `ToolCodeSection`.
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

vi.mock('react-dom', async (importOriginal) => {
  const actual = await importOriginal<typeof import('react-dom')>();
  return {
    ...actual,
    createPortal: (node: unknown) => node,
  };
});

import { createElement, type ReactElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { I18nProvider, type OsmatLocale } from '../src/i18n/messages';
import { ScrollableCodeRegion } from '../src/components/ScrollableCodeRegion';
import { FencedCodeBlock, MarkdownBlockItem } from '../src/components/MarkdownCodeAndBlocks';
import { MarkdownCodePreview } from '../src/components/MarkdownCodePreview';
import { MarkdownFileLink } from '../src/components/MarkdownFileLink';
import { RemotePageDialog } from '../src/components/RemotePageDialog';
import { CommandsHubTab } from '../src/components/CommandsHubTab';
import { UnifiedDiffViewer } from '../src/components/UnifiedDiffViewer';
import { AgentHubApprovalCard } from '../src/components/AgentHubApprovalCard';
import { AgentHubSwarmPanel, type SwarmSnapshot } from '../src/components/AgentHubSwarmPanel';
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
import type { RemotePendingApproval, RemoteRunnerInfo, RemoteSessionInfo } from '../src/lib/agenthubRemoteClient';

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
    expect(enHtml).toContain('<div class="scrollable-code-region approval-details" role="region" tabindex="0" aria-label="Approval details">');
    expect(enHtml).toContain('<pre class="scrollable-code-region ah-code-pre mono" role="region" tabindex="0" aria-label="Command preview">');
    expect(enHtml).toContain('<pre class="scrollable-code-region ah-output-pre mono" role="region" tabindex="0" aria-label="Change diff preview">');

    const zhHtml = renderToStaticMarkup(
      createElement(AgentHubApprovalCard, { approval, session, agentHub, isEn: false }),
    );
    expect(zhHtml).toContain('<div class="scrollable-code-region approval-details" role="region" tabindex="0" aria-label="审批详情">');
    expect(zhHtml).toContain('aria-label="命令预览"');
    expect(zhHtml).toContain('aria-label="修改差异预览"');
  });

  it('renders ComposerApprovalBanner details and command preview through ScrollableCodeRegion', () => {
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
    expect(enHtml).toContain('<div class="scrollable-code-region approval-details" role="region" tabindex="0" aria-label="Approval details">');
    expect(enHtml).toContain('<pre class="scrollable-code-region ah-code-pre mono" role="region" tabindex="0" aria-label="Approval command preview">');

    const zhHtml = renderWithLocale(
      'zh',
      createElement(ComposerApprovalBanner, { approval, onResolve: () => {} }),
    );
    expect(zhHtml).toContain('<div class="scrollable-code-region approval-details" role="region" tabindex="0" aria-label="审批详情">');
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
    expect(enHtml).toContain('class="scrollable-code-region ah-diff-viewer mono"');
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

  it('renders CommandsHubTab command template preview through ScrollableCodeRegion in en and zh', () => {
    const store = {
      connectionMode: 'server-hub',
      commands: [
        {
          id: 'deploy',
          scope: 'global',
          description: 'Deploy service',
          body: 'Run npm run verify\nThen deploy to production',
          filePath: '~/.Osmat/commands/deploy.md',
        },
      ],
      refreshCommands: vi.fn(),
      createCommand: vi.fn(),
      patchCommand: vi.fn(),
      deleteCommand: vi.fn(),
    } as unknown as OsmatProductStore;

    // useState order in CommandsHubTab: 0: selectedId, 1: creating, 2: editing
    const enHtml = renderWithStateOverrides(
      { 0: 'deploy' },
      () => renderToStaticMarkup(createElement(CommandsHubTab, { store, isEn: true })),
    );
    expect(enHtml).toContain('class="scrollable-code-region stat-tile mono"');
    expect(enHtml).toContain('role="region"');
    expect(enHtml).toContain('tabindex="0"');
    expect(enHtml).toContain('aria-label="Command template preview"');

    const zhHtml = renderWithStateOverrides(
      { 0: 'deploy' },
      () => renderToStaticMarkup(createElement(CommandsHubTab, { store, isEn: false })),
    );
    expect(zhHtml).toContain('class="scrollable-code-region stat-tile mono"');
    expect(zhHtml).toContain('role="region"');
    expect(zhHtml).toContain('tabindex="0"');
    expect(zhHtml).toContain('aria-label="命令模板预览"');
  });

  it('renders MermaidPreview and SvgPreview through ScrollableCodeRegion in en and zh while leaving HtmlPreview unchanged', () => {
    const fallback = createElement('pre', null, 'fallback');

    // useState order in MermaidPreview: 0: state
    const mermaidState = { status: 'ready', svg: '<svg viewBox="0 0 100 40"><text>Flow</text></svg>' };
    const mermaidEn = renderWithStateOverrides(
      { 0: mermaidState },
      () => renderWithLocale('en', createElement(MarkdownCodePreview, { kind: 'mermaid', code: 'graph TD; A-->B;', fallbackCode: fallback })),
    );
    expect(mermaidEn).toContain('<div class="scrollable-code-region md-code-preview md-code-preview-mermaid" role="region" tabindex="0" aria-label="Mermaid diagram preview">');

    const mermaidZh = renderWithStateOverrides(
      { 0: mermaidState },
      () => renderWithLocale('zh', createElement(MarkdownCodePreview, { kind: 'mermaid', code: 'graph TD; A-->B;', fallbackCode: fallback })),
    );
    expect(mermaidZh).toContain('<div class="scrollable-code-region md-code-preview md-code-preview-mermaid" role="region" tabindex="0" aria-label="Mermaid 图表预览">');

    const prevDomParser = globalThis.DOMParser;
    const prevXmlSerializer = globalThis.XMLSerializer;
    try {
      const makeSvgRoot = () => ({
        nodeType: 1,
        localName: 'svg',
        tagName: 'svg',
        attributes: [{ name: 'viewBox', value: '0 0 100 40' }],
        childNodes: [{ nodeType: 1, localName: 'rect', tagName: 'rect', attributes: [], childNodes: [], removeAttribute() {}, removeChild() {} }],
        removeAttribute() {},
        removeChild() {},
        outerHTML: '<svg viewBox="0 0 100 40"><rect></rect></svg>',
      });
      globalThis.DOMParser = class FakeDOMParser {
        parseFromString() {
          return {
            documentElement: makeSvgRoot(),
            getElementsByTagName: () => [],
          } as unknown as Document;
        }
      } as unknown as typeof DOMParser;
      globalThis.XMLSerializer = undefined as unknown as typeof XMLSerializer;

      const svgCode = '<svg viewBox="0 0 100 40"><rect /></svg>';
      const svgEn = renderWithLocale(
        'en',
        createElement(MarkdownCodePreview, { kind: 'svg', code: svgCode, fallbackCode: fallback }),
      );
      expect(svgEn).toContain('<div class="scrollable-code-region md-code-preview md-code-preview-svg" role="region" tabindex="0" aria-label="SVG graphic preview">');

      const svgZh = renderWithLocale(
        'zh',
        createElement(MarkdownCodePreview, { kind: 'svg', code: svgCode, fallbackCode: fallback }),
      );
      expect(svgZh).toContain('<div class="scrollable-code-region md-code-preview md-code-preview-svg" role="region" tabindex="0" aria-label="SVG 图形预览">');
    } finally {
      globalThis.DOMParser = prevDomParser;
      globalThis.XMLSerializer = prevXmlSerializer;
    }

    const htmlPreview = renderWithLocale(
      'en',
      createElement(MarkdownCodePreview, { kind: 'html', code: '<p>Hello</p>', fallbackCode: fallback }),
    );
    expect(htmlPreview).toContain('<div class="md-code-preview md-code-preview-html">');
    expect(htmlPreview).not.toContain('scrollable-code-region');
  });

  it('renders display math blocks through ScrollableCodeRegion in en and zh', () => {
    const mathBlock = '$$\\sum_{i=1}^{n} x_i = \\frac{n(n+1)}{2}$$';
    const enHtml = renderWithLocale(
      'en',
      createElement(MarkdownBlockItem, { block: mathBlock, findQuery: '', blockKey: 'math-en', isStreaming: false }),
    );
    expect(enHtml).toContain('<div class="scrollable-code-region md-math-block-wrap" role="region" tabindex="0" aria-label="Math formula">');

    const zhHtml = renderWithLocale(
      'zh',
      createElement(MarkdownBlockItem, { block: mathBlock, findQuery: '', blockKey: 'math-zh', isStreaming: false }),
    );
    expect(zhHtml).toContain('<div class="scrollable-code-region md-math-block-wrap" role="region" tabindex="0" aria-label="数学公式">');
  });

  it('renders accessible swarm details and board without a duplicate subagent list in en and zh', () => {
    const swarm: SwarmSnapshot = {
      swarmId: 'swarm-1',
      coordinatorConversationId: 'antigravity_coord-1',
      title: 'Release Audit',
      backend: 'antigravity',
      createdAt: '2026-12-26T00:00:00Z',
      goalTitle: 'Audit accessibility',
      goalLine: 'Verify keyboard scrolling across bounded containers.',
      members: [
        {
          name: 'coord',
          conversationId: 'antigravity_coord-1',
          role: 'coordinator',
          desiredState: 'running',
          phase: 'RUNNING',
          wakeMode: 'auto',
          model: 'claude-sonnet',
          killed: false,
        },
      ],
      threads: [],
      board: [{ seq: 1, agent: 'coord', text: 'Started keyboard audit', time: '2026-12-26T00:01:00Z', kind: 'note' }],
      totalBoardCount: 1,
      activeCount: 1,
    };
    const swarmSession = {
      runnerId: 'r-1',
      hubSessionId: 'hub-coord',
      providerSessionId: 'antigravity_coord-1',
      workspacePath: '/workspace/demo',
      agent: 'antigravity',
      online: true,
    } as RemoteSessionInfo;
    const subagentRunner = {
      id: 'r-1',
      name: 'Workstation',
      online: true,
      localDirect: true,
      candidates: [
        {
          providerSessionId: 'codex_parent-1',
          workspacePath: '/workspace/demo',
          title: 'Parent Task',
          provider: 'codex',
          resumable: true,
          subagents: [
            {
              id: 'sub-1',
              providerSessionId: 'codex_sub-1',
              title: 'Worker Alpha',
              kind: 'research',
              executionState: 'running',
            },
          ],
        },
      ],
    } as unknown as RemoteRunnerInfo;
    const subagentSession = {
      runnerId: 'r-1',
      hubSessionId: 'hub-parent',
      providerSessionId: 'codex_parent-1',
      workspacePath: '/workspace/demo',
      agent: 'codex',
      online: true,
    } as RemoteSessionInfo;
    const swarmBaseProps = {
      sessions: [subagentSession],
      selectRemoteSession: vi.fn() as unknown as AgentHubGlobalStore['selectRemoteSession'],
      resumeCandidate: vi.fn() as unknown as AgentHubGlobalStore['resumeCandidate'],
      runner: subagentRunner,
      isRemoteRunning: true,
    };

    // useState order in AgentHubSwarmPanel: 0: swarm, 1: expanded, 2: openingId
    const swarmEn = renderWithStateOverrides(
      { 0: swarm, 1: true },
      () => renderToStaticMarkup(createElement(AgentHubSwarmPanel, {
        ...swarmBaseProps,
        session: swarmSession,
        isEn: true,
      })),
    );
    expect(swarmEn).toContain('<div class="scrollable-code-region ah-swarm-body" role="region" tabindex="0" aria-label="Swarm details">');
    expect(swarmEn).toContain('<div class="scrollable-code-region ah-swarm-board-list" role="region" tabindex="0" aria-label="Shared message board">');

    const swarmZh = renderWithStateOverrides(
      { 0: swarm, 1: true },
      () => renderToStaticMarkup(createElement(AgentHubSwarmPanel, {
        ...swarmBaseProps,
        session: swarmSession,
        isEn: false,
      })),
    );
    expect(swarmZh).toContain('<div class="scrollable-code-region ah-swarm-body" role="region" tabindex="0" aria-label="Swarm 协同详情">');
    expect(swarmZh).toContain('<div class="scrollable-code-region ah-swarm-board-list" role="region" tabindex="0" aria-label="共享任务板">');

    const subagentsEn = renderWithStateOverrides(
      { 1: true },
      () => renderToStaticMarkup(createElement(AgentHubSwarmPanel, {
        ...swarmBaseProps,
        session: subagentSession,
        isEn: true,
      })),
    );
    expect(subagentsEn).toBe('');

    const subagentsZh = renderWithStateOverrides(
      { 1: true },
      () => renderToStaticMarkup(createElement(AgentHubSwarmPanel, {
        ...swarmBaseProps,
        session: subagentSession,
        isEn: false,
      })),
    );
    expect(subagentsZh).toBe('');
  });

  it('renders MarkdownFileLink and RemotePageDialog path/URL boxes through ScrollableCodeRegion with dir="ltr" in en and zh', () => {
    vi.stubGlobal('document', { body: {} });
    try {
      const samplePath = 'C:\\Users\\example\\docs\\report.md';
      // useState order in MarkdownFileLink: 0: detail, 1: copied
      const fileEn = renderWithStateOverrides(
        { 0: 'File on the session computer' },
        () => renderWithLocale('en', createElement(MarkdownFileLink, {
          path: samplePath,
          runnerId: 'r-1',
          copy: async () => true,
          children: 'report.md',
        })),
      );
      expect(fileEn).toContain('<div dir="ltr" class="scrollable-code-region" role="region" tabindex="0" aria-label="File path">C:\\Users\\example\\docs\\report.md</div>');

      const fileZh = renderWithStateOverrides(
        { 0: '文件位于会话电脑上' },
        () => renderWithLocale('zh', createElement(MarkdownFileLink, {
          path: samplePath,
          runnerId: 'r-1',
          copy: async () => true,
          children: 'report.md',
        })),
      );
      expect(fileZh).toContain('<div dir="ltr" class="scrollable-code-region" role="region" tabindex="0" aria-label="文件路径">C:\\Users\\example\\docs\\report.md</div>');
    } finally {
      vi.unstubAllGlobals();
    }

    const sampleUrl = 'http://127.0.0.1:4173/preview';
    const remoteEn = renderWithLocale(
      'en',
      createElement(RemotePageDialog, {
        url: sampleUrl,
        runnerId: 'r-1',
        deviceName: 'Workstation',
        online: true,
        onClose: () => {},
      }),
    );
    expect(remoteEn).toContain('<div dir="ltr" class="scrollable-code-region" role="region" tabindex="0" aria-label="Local page URL">http://127.0.0.1:4173/preview</div>');

    const remoteZh = renderWithLocale(
      'zh',
      createElement(RemotePageDialog, {
        url: sampleUrl,
        runnerId: 'r-1',
        deviceName: 'Workstation',
        online: true,
        onClose: () => {},
      }),
    );
    expect(remoteZh).toContain('<div dir="ltr" class="scrollable-code-region" role="region" tabindex="0" aria-label="本地网页地址">http://127.0.0.1:4173/preview</div>');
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

  it('avoids nested horizontal scroll trapping on .md-math-block .katex-display', () => {
    const css = readFileSync(resolve(process.cwd(), 'apps/web/src/styles/markdown.css'), 'utf8');
    const ruleIdx = css.indexOf('.md-math-block .katex-display');
    expect(ruleIdx).toBeGreaterThan(-1);
    const blockEnd = css.indexOf('}', ruleIdx);
    const ruleBody = css.slice(ruleIdx, blockEnd + 1);
    expect(ruleBody).toContain('overflow-x: visible');
    expect(ruleBody).toContain('overflow-y: clip');
    expect(ruleBody).not.toContain('overflow-x: auto');
    expect(ruleBody).not.toContain('overflow-y: hidden');
    expect(ruleBody).not.toContain('!important');
  });
});
