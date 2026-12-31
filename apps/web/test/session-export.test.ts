/**
 * Unit & behavioral tests for Unified Client Session Export & Dual-Track Menu (`session-export.test.ts`).
 * Covers local/remote Markdown & JSON formatting, slug sanitization, clipboard copy,
 * offline fail-fast error handling, on-demand history resolution, and Header/Sidebar/CommandPalette UI parity.
 * Author: Tanner
 */
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import type { PersistentChatSession } from '@osmat/protocol';
import { CommandPaletteModal } from '../src/components/CommandPaletteAndCheckpoints';
import { OsmatRemoteHeader } from '../src/components/OsmatRemoteHeader';
import { RemoteSessionRowMenu, SessionExportMenu } from '../src/components/SessionExportMenu';
import { SidebarSessionRow } from '../src/components/SidebarSessionRow';
import { I18nProvider } from '../src/i18n/messages';
import type { RemoteRunnerInfo, RemoteSessionInfo, RemoteTranscriptItem } from '../src/lib/agenthubRemoteClient';
import type { AgentHubSidebarItem } from '../src/lib/agenthubSessionTree';
import {
  buildExportFilename,
  deliverSessionExport,
  formatLocalSessionExport,
  formatRemoteSessionExport,
  isLocalSessionHistoryComplete,
  resolveFullLocalSession,
  runRemoteSessionExport,
  sanitizeExportSlug,
  SESSION_EXPORT_SCHEMA_VERSION,
} from '../src/lib/sessionExport';
import { renderSessionExportHtml } from '../src/lib/sessionVisualExport';
import { mergeBootstrapSessionsPreservingEntries } from '../src/state/sessionPatchMerge';
import type { AgentHubGlobalStore } from '../src/state/useAgentHubStore';
import type { OsmatProductStore } from '../src/types/product';

function makeLocalSession(overrides: Partial<PersistentChatSession> = {}): PersistentChatSession {
  return {
    sessionId: 'sess-local-abcdef',
    title: 'Fix Auth & Export Pipeline',
    pinned: false,
    archived: false,
    workspaceLabel: 'Osmat',
    workspacePath: '/workspace/osmat',
    agentId: 'osmat',
    modelId: 'anthropic/claude-opus-4-6',
    harnessMode: 'auto',
    executionPlane: 'local',
    createdAt: '2026-12-25T10:00:00.000Z',
    updatedAt: '2026-12-25T10:05:00.000Z',
    todos: [
      { id: 't1', title: 'Add JSON serializer', status: 'completed' },
      { id: 't2', title: 'Wire header menu', status: 'in_progress' },
    ],
    activeLeafId: 'e5',
    entries: [
      {
        id: 'e1',
        parentId: null,
        timestamp: '2026-12-25T10:00:01.000Z',
        kind: 'user',
        harnessMode: 'pi-minimal',
        content: 'Please export sessions cleanly.',
      },
      {
        id: 'e-alt',
        parentId: 'e1',
        timestamp: '2026-12-25T10:00:02.000Z',
        kind: 'assistant',
        harnessMode: 'pi-minimal',
        content: 'Abandoned branch reply that must not be exported.',
      },
      {
        id: 'e2',
        parentId: 'e1',
        timestamp: '2026-12-25T10:00:03.000Z',
        kind: 'assistant',
        harnessMode: 'pi-minimal',
        modelId: 'anthropic/claude-opus-4-6',
        thinking: 'Check active branch projection.',
        content: 'I will implement the unified export module.',
      },
      {
        id: 'e3',
        parentId: 'e2',
        timestamp: '2026-12-25T10:00:04.000Z',
        kind: 'tool_call',
        harnessMode: 'pi-minimal',
        toolName: 'edit_file',
        toolInput: { path: 'apps/web/src/lib/sessionExport.ts' },
      },
      {
        id: 'e4',
        parentId: 'e3',
        timestamp: '2026-12-25T10:00:05.000Z',
        kind: 'tool_result',
        harnessMode: 'pi-minimal',
        toolName: 'edit_file',
        toolStatus: 'completed',
        diffStat: { additions: 2, deletions: 0, patch: '@@ -1,1 +1,3 @@\n+export const ok = true;' },
      },
      {
        id: 'e5',
        parentId: 'e4',
        timestamp: '2026-12-25T10:00:06.000Z',
        kind: 'compaction',
        harnessMode: 'pi-minimal',
        content: 'Compacted earlier context.',
      },
    ],
    ...overrides,
  };
}

function makeRemoteSession(overrides: Partial<RemoteSessionInfo> = {}): RemoteSessionInfo {
  return {
    hubSessionId: 'hub-remote-987654',
    runnerId: 'runner-win-1',
    title: 'Remote Codex Refactor',
    agent: 'codex',
    model: 'gpt-5.4',
    workspacePath: 'C:/repo/osmat',
    executionState: 'idle',
    controlConnected: true,
    hostGeneration: 'gen-1',
    online: true,
    providerSessionId: 'prov-1',
    lastActivityAtMs: Date.parse('2026-12-25T12:00:00.000Z'),
    ...overrides,
  };
}

function makeProductStore(overrides: Partial<OsmatProductStore> = {}): OsmatProductStore {
  return {
    activeSession: null,
    activeSessionId: '',
    sessions: [],
    checkpoints: [],
    streamingRun: null,
    findInChatOpen: false,
    findInChatQuery: '',
    commandPaletteOpen: false,
    checkpointsModalOpen: false,
    settingsOpen: false,
    drawerOpen: false,
    sidebarCollapsed: false,
    rightSidebarOpen: false,
    rightSidebarTab: 'overview',
    skills: [],
    models: [{ id: 'gpt-5', label: 'GPT-5', provider: 'openai' }],
    hostCapabilities: { platform: 'win32', workspaceRoot: '/workspace/osmat', adbDevicesCount: 0 },
    connectionMode: 'server-hub',
    pendingApproval: null,
    pendingApprovals: [],
    setFindInChatOpen: vi.fn(),
    setFindInChatQuery: vi.fn(),
    setCommandPaletteOpen: vi.fn(),
    setCheckpointsModalOpen: vi.fn(),
    setSettingsOpen: vi.fn(),
    setDrawerOpen: vi.fn(),
    toggleSidebarCollapsed: vi.fn(),
    setRightSidebarOpen: vi.fn(),
    setRightSidebarTab: vi.fn(),
    openContextSidebar: vi.fn(),
    openWelcome: vi.fn(),
    selectSession: vi.fn(),
    setActivePage: vi.fn(),
    exportSessionMarkdown: vi.fn(async () => {}),
    exportSession: vi.fn(async () => {}),
    refreshBootstrap: vi.fn(async () => {}),
    setStrengthProfile: vi.fn(),
    toggleSkill: vi.fn(async () => {}),
    pushToast: vi.fn(),
    ...overrides,
  } as unknown as OsmatProductStore;
}

function makeAgentHubStore(session: RemoteSessionInfo | null, items: RemoteTranscriptItem[] = []): AgentHubGlobalStore {
  return {
    configured: true,
    loading: false,
    fromCache: false,
    lastSyncedAt: Date.now(),
    browserOnline: true,
    streamState: 'connected',
    runners: session
      ? [{ id: session.runnerId, deviceName: 'Office-PC', online: session.online, localDirect: false } as RemoteRunnerInfo]
      : [],
    sessions: session ? [session] : [],
    activeSession: session,
    activeTarget: session ? { runnerId: session.runnerId, hubSessionId: session.hubSessionId } : null,
    activeRunner: session
      ? ({ id: session.runnerId, deviceName: 'Office-PC', online: session.online, localDirect: false } as RemoteRunnerInfo)
      : null,
    activeItems: items as AgentHubGlobalStore['activeItems'],
    activePlanSteps: [],
    activePendingApprovals: [],
    activePendingQuestions: [],
    allPendingApprovals: [],
    allPendingQuestions: [],
    pendingCountForSession: () => 0,
    refreshSnapshot: vi.fn(async () => {}),
    selectRemoteSession: vi.fn(),
    clearRemoteTarget: vi.fn(),
  } as unknown as AgentHubGlobalStore;
}

describe('sessionExport formatting & sanitization', () => {
  it('sanitizes slugs with symbols, diacritics, CJK-only titles, and long strings', () => {
    expect(sanitizeExportSlug('Fix Auth & Export!!')).toBe('fix-auth-export');
    expect(sanitizeExportSlug('Café Résumé')).toBe('cafe-resume');
    expect(sanitizeExportSlug('纯中文标题')).toBe('session');
    expect(sanitizeExportSlug('   ')).toBe('session');
    expect(sanitizeExportSlug('a'.repeat(50)).length).toBeLessThanOrEqual(32);
    expect(buildExportFilename('osmat', 'My Chat', 'sess_123456', 'json')).toBe('osmat-my-chat-123456.json');
    expect(buildExportFilename('agenthub', 'Remote Run', 'hub-abcdef', 'md')).toBe('agenthub-remote-run-abcdef.md');
  });

  it('formats local PersistentChatSession to Markdown and versioned JSON on the active branch', () => {
    const session = makeLocalSession();
    const out = formatLocalSessionExport(session, '2026-12-25T11:00:00.000Z');

    expect(out.mdFilename).toBe('osmat-fix-auth-export-pipeline-abcdef.md');
    expect(out.jsonFilename).toBe('osmat-fix-auth-export-pipeline-abcdef.json');

    expect(out.markdown).toContain('# Fix Auth & Export Pipeline');
    expect(out.markdown).toContain('- **Workspace**: `/workspace/osmat`');
    expect(out.markdown).toContain('- **Model**: `anthropic/claude-opus-4-6`');
    expect(out.markdown).toContain('- [x] Add JSON serializer');
    expect(out.markdown).toContain('- [-] Wire header menu');
    expect(out.markdown).toContain('<details><summary>Thinking</summary>');
    expect(out.markdown).toContain('#### Tool Call: `edit_file`');
    expect(out.markdown).toContain('```diff');
    expect(out.markdown).toContain('+export const ok = true;');
    expect(out.markdown).toContain('> **Context Checkpoint');
    expect(out.markdown).not.toContain('Abandoned branch reply');

    const parsed = JSON.parse(out.json);
    expect(parsed.schemaVersion).toBe(SESSION_EXPORT_SCHEMA_VERSION);
    expect(parsed.source).toBe('local');
    expect(parsed.exportedAt).toBe('2026-12-25T11:00:00.000Z');
    expect(parsed.session.id).toBe(session.sessionId);
    expect(parsed.session.workspacePath).toBe('/workspace/osmat');
    expect(parsed.checklist).toHaveLength(2);
    expect(parsed.transcript.map((item: { id: string }) => item.id)).toEqual(['e1', 'e2', 'e3', 'e4', 'e5']);
    expect(parsed.transcript[3].diff).toContain('+export const ok = true;');
  });

  it('formats remote RemoteSessionInfo transcript to Markdown and versioned JSON', () => {
    const session = makeRemoteSession();
    const items: RemoteTranscriptItem[] = [
      { id: 'r1', kind: 'user', text: 'Run tests and inspect diff', timestamp: '2026-12-25T11:59:00.000Z' },
      {
        id: 'r2',
        kind: 'tool',
        title: 'shell',
        command: 'npm test',
        status: 'completed',
        output: 'All 42 tests passed',
        diff: '@@ -1 +1 @@\n-old\n+new',
        text: '',
      },
      { id: 'r3', kind: 'assistant', text: 'Tests pass and diff looks clean.', timestamp: '2026-12-25T12:00:00.000Z' },
    ];
    const out = formatRemoteSessionExport({
      session,
      items,
      planSteps: [{ step: 'Run vitest', status: 'completed' }],
      runnerLabel: 'Office-PC',
      exportedAt: '2026-12-25T12:01:00.000Z',
    });

    expect(out.mdFilename).toBe('agenthub-remote-codex-refactor-987654.md');
    expect(out.jsonFilename).toBe('agenthub-remote-codex-refactor-987654.json');
    expect(out.markdown).toContain('# Remote Codex Refactor');
    expect(out.markdown).toContain('- **Workstation**: Office-PC (`runner-win-1`)');
    expect(out.markdown).toContain('- **Workspace**: `C:/repo/osmat`');
    expect(out.markdown).toContain('## Plan');
    expect(out.markdown).toContain('- [x] Run vitest');
    expect(out.markdown).toContain('#### Tool: `shell` [completed]');
    expect(out.markdown).toContain('npm test');
    expect(out.markdown).toContain('+new');
    expect(out.markdown).toContain('Tests pass and diff looks clean.');

    const parsed = JSON.parse(out.json);
    expect(parsed.schemaVersion).toBe(SESSION_EXPORT_SCHEMA_VERSION);
    expect(parsed.source).toBe('remote');
    expect(parsed.session.runnerLabel).toBe('Office-PC');
    expect(parsed.session.model).toBe('gpt-5.4');
    expect(parsed.checklist).toEqual([{ title: 'Run vitest', status: 'completed' }]);
    expect(parsed.transcript).toHaveLength(3);
  });

  it('separates remote assistant thinking from the exported answer in JSON, Markdown and HTML', () => {
    const out = formatRemoteSessionExport({
      session: makeRemoteSession(),
      items: [{ id: 'a', kind: 'assistant', text: '<thinking>First</thinking>\n<thought>Second</thought>\n\nAnswer' }],
    });
    expect(JSON.parse(out.json).transcript).toEqual([
      { id: 'a', kind: 'assistant', thinking: 'First\n\nSecond', content: 'Answer' },
    ]);
    expect(out.markdown).toContain('<details><summary>Thinking</summary>\n\nFirst\n\nSecond\n\n</details>\n\nAnswer');
    const html = renderSessionExportHtml(out.document);
    expect(html).toContain('<pre class="thinking-pre">First\n\nSecond</pre>');
    expect(html).toContain('<div class="turn-body">Answer</div>');
  });

  it.each([
    '`<thinking>example</thinking>`', '`<thinking>`', '`` `<thought>` ``',
    '`alpha\n<thinking>example</thinking>\nomega`', '`alpha\n<thinking>\nomega`', '``alpha\r\n<thought> `\r\nomega``',
  ])('keeps inline code %s in remote replies', (code) => {
    const text = `Use ${code} as an example. Keep &lt;, &amp; and &code1;.`;
    const out = formatRemoteSessionExport({
      session: makeRemoteSession(),
      items: [
        { id: 'plain', kind: 'assistant', text },
        { id: 'mixed', kind: 'assistant', text: `<thought>Check</thought>\n${text}` },
      ],
    });
    expect(out.document.transcript).toEqual([
      { id: 'plain', kind: 'assistant', content: text },
      { id: 'mixed', kind: 'assistant', thinking: 'Check', content: text },
    ]);
    expect(out.markdown).toContain(text);
  });

  const exportReply = (text: string) => formatRemoteSessionExport({
    session: makeRemoteSession(), items: [{ id: 'reply', kind: 'assistant', text }],
  });

  it.each(['\n\n', '\n  \n', '\n```xml\n<thinking>Literal</thinking>\n```\n', '\n~~~\nvalue\n~~~\n'])(
    'does not pair stray backticks across Markdown blocks %s', separator => {
      const text = 'Unmatched ` before <thought>Check</thought>ok' + separator + 'after `';
      const out = exportReply(text);
      expect(out.document.transcript[0]).toMatchObject({
        thinking: 'Check', content: 'Unmatched ` before ok' + separator + 'after `',
      });
    },
  );

  it.each(['```xml\r\n<thinking>Literal</thinking>\r\n```\r\n', '  ~~~xml\n<thinking>Literal</thinking>\n  ~~~~\n'])(
    'separates thought after a Windows or indented fence %s', example => {
      const out = exportReply(`Before\n${example}<thought>Check</thought>Answer`);
      expect(out.document.transcript[0]).toMatchObject({ thinking: 'Check', content: `Before\n${example}Answer` });
    },
  );

  it.each([
    '> ~~~xml\n> <thinking>Literal</thinking>\n> ~~~',
    '> > ```xml\r\n> > <thought>Literal\r\n> > ````',
    '> ~~~xml\n> <thinking>Literal',
    '    <thinking>Literal</thinking>\n    <thought>Open',
    '\t<thought>Literal',
    '>     <thinking>Literal</thinking>',
    '- ~~~xml\n  <thinking>Literal</thinking>\n  ~~~',
  ])('keeps literal tags in Markdown containers and separates subsequent prose: %s', example => {
    const out = exportReply(`${example}\n<thought>Check</thought>Answer`);
    expect(out.document.transcript[0]).toMatchObject({ content: `${example}\nAnswer`, thinking: 'Check' });
    expect(out.markdown).toContain(example);
    expect(renderSessionExportHtml(out.document)).toContain('Literal');
  });

  it.each(['\u00a0', '\u3000', '\u2003', '\u202f'])('rejects non-ASCII fence suffixes in lists: %j', space => {
    for (const prefix of ['- ', '10. ']) {
      const indent = ' '.repeat(prefix.length);
      for (const marker of ['```', '````', '~~~', '~~~~']) {
        const example = [
          prefix + marker + 'xml',
          indent + marker + space,
          indent + '<thinking>Literal</thinking>',
          indent + marker + ' \t',
        ].join('\r\n');
        const out = exportReply(`${example}\r\n<thought>Check</thought>Answer`);
        expect(out.document.transcript[0]).toMatchObject({ content: `${example}\r\nAnswer`, thinking: 'Check' });
      }
    }
  });

  it.each(['\r', '\n', '\r\n'])('protects lazy quote continuations without crossing blocks with %j', newline => {
    for (const prefix of ['> ', '>> ', '> > ', '  >\t']) {
      const start = prefix + 'Intro ```foo';
      const end = 'bar <thinking>Literal</thinking>``` prose';
      for (const lines of [[start, end], [start, 'middle', prefix + end], [start, prefix + end]]) {
        const text = lines.join(newline);
        expect(exportReply(text).document.transcript[0]).toEqual({ id: 'reply', kind: 'assistant', content: text });
      }
      for (const boundary of ['', '# Heading', '- Item', '1. Item', '---', prefix + '> Nested']) {
        const out = exportReply([start, boundary, end].join(newline));
        expect(out.document.transcript[0]?.thinking).toBe('Literal');
      }
    }
  });

  it.each(['\r', '\n', '\r\n'])('preserves %j in fenced examples and separates following reasoning', newline => {
    for (const marker of ['```', '~~~~']) {
      for (const prefix of ['', '> ', '- ', '> - ']) {
        const continuation = prefix.replace('- ', '  ');
        const code = [`${prefix}${marker}xml`, `${continuation}<thinking>Literal</thinking>`, continuation + marker].join(newline);
        const text = `${code}${newline}<thought>Check</thought>Answer`;
        const out = exportReply(text);
        expect(out.document.transcript[0]).toMatchObject({ content: `${code}${newline}Answer`, thinking: 'Check' });
      }
    }
  });

  it.each(['\u2028', '\u2029'])('keeps %j inside a list fence info string', separator => {
    for (const prefix of ['', '> ']) {
      for (const marker of ['```', '~~~~']) {
        const code = [`- ${marker}xml${separator}`, '  <thinking>Literal</thinking>', `  ${marker}`]
          .map(line => prefix + line).join('\n');
        const out = exportReply(`${code}\n<thought>Check</thought>Answer`);
        expect(out.document.transcript[0]).toMatchObject({ content: `${code}\nAnswer`, thinking: 'Check' });
      }
    }
  });

  it('keeps an indented paragraph continuation distinct from an indented code block', () => {
    const out = exportReply('Intro\n    <thought>Check</thought>Answer\n\n    <thinking>Literal');
    expect(out.document.transcript[0]).toMatchObject({ thinking: 'Check', content: 'Intro\n    Answer\n\n    <thinking>Literal' });
  });

  it('preserves literal tags in user messages and fenced examples, including surrounding whitespace', () => {
    const literal = '<thinking>example</thinking>';
    const code = '\n~~~xml\n' + literal + '\n~~~\n';
    const out = formatRemoteSessionExport({
      session: makeRemoteSession(),
      items: [
        { id: 'u', kind: 'user', text: literal },
        { id: 'a', kind: 'assistant', text: code },
        { id: 'b', kind: 'assistant', text: '<thinking>In progress' },
      ],
    });
    expect(out.document.transcript).toEqual([
      { id: 'u', kind: 'user', content: literal },
      { id: 'a', kind: 'assistant', content: code },
      { id: 'b', kind: 'assistant', content: '', thinking: 'In progress' },
    ]);
  });
});

describe('sessionExport delivery, local hydration & remote offline fail-fast', () => {
  it('delivers copy-markdown via copyTextUniversal and downloads .md/.json blobs', async () => {
    const copyText = vi.fn(async () => true);
    const downloadFile = vi.fn(() => true);
    const payload = {
      markdown: '# Hello\n',
      json: '{"schemaVersion":1}\n',
      mdFilename: 'osmat-hello-123456.md',
      jsonFilename: 'osmat-hello-123456.json',
    };

    const copyRes = await deliverSessionExport('copy-markdown', payload, { copyText, downloadFile });
    expect(copyRes.ok).toBe(true);
    expect(copyText).toHaveBeenCalledWith('# Hello\n', 'Osmat Session Markdown');
    expect(downloadFile).not.toHaveBeenCalled();

    const jsonRes = await deliverSessionExport('json', payload, { copyText, downloadFile });
    expect(jsonRes).toEqual({ ok: true, filename: 'osmat-hello-123456.json' });
    expect(downloadFile).toHaveBeenCalledWith('{"schemaVersion":1}\n', 'osmat-hello-123456.json', 'application/json;charset=utf-8');

    const mdRes = await deliverSessionExport('markdown', payload, { copyText, downloadFile });
    expect(mdRes).toEqual({ ok: true, filename: 'osmat-hello-123456.md' });
  });

  it('hydrates summary-only local session via fetchProductSession', async () => {
    const summary = makeLocalSession({ entries: [] });
    const full = makeLocalSession();
    const fetcher = vi.fn(async () => full);
    const resolved = await resolveFullLocalSession(summary.sessionId, [summary], null, fetcher);
    expect(fetcher).toHaveBeenCalledWith(summary.sessionId);
    expect(resolved?.entries).toHaveLength(full.entries.length);
  });

  it('refreshes incomplete non-empty local cache when entryCount exceeds cached entries', async () => {
    const base = makeLocalSession();
    const twoEntries = base.entries.slice(0, 2);
    const partialCached = {
      ...base,
      activeLeafId: twoEntries[0]!.id,
      entries: [twoEntries[0]!],
      entryCount: 2,
    } as PersistentChatSession & { entryCount: number };
    const fullFromServer = {
      ...base,
      activeLeafId: twoEntries[1]!.id,
      entries: twoEntries,
      entryCount: 2,
    } as PersistentChatSession & { entryCount: number };
    const fetcher = vi.fn(async () => fullFromServer);

    expect(isLocalSessionHistoryComplete(partialCached)).toBe(false);
    const resolved = await resolveFullLocalSession(partialCached.sessionId, [partialCached], partialCached, fetcher);
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(fetcher).toHaveBeenCalledWith(partialCached.sessionId);
    expect(resolved?.entries).toHaveLength(2);
  });

  it('fails closed instead of returning empty summary when entryCount > 0 and fetcher fails', async () => {
    const summary = {
      ...makeLocalSession({ entries: [], activeLeafId: null }),
      entryCount: 2,
    } as PersistentChatSession & { entryCount: number };
    const fetcher = vi.fn(async () => {
      throw new Error('network error');
    });

    expect(isLocalSessionHistoryComplete(summary)).toBe(false);
    const resolved = await resolveFullLocalSession(summary.sessionId, [summary], null, fetcher);
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(resolved).toBeNull();
  });

  it('refreshes wake-preserved stale active entries and fails closed when refresh fails', async () => {
    const prev = makeLocalSession({ updatedAt: '2026-12-25T10:05:00.000Z' });
    const incomingSummary = makeLocalSession({
      entries: [],
      updatedAt: '2026-12-25T10:06:00.000Z',
    });
    const merged = mergeBootstrapSessionsPreservingEntries([prev], [incomingSummary], {
      preserveEntriesSessionId: prev.sessionId,
    });
    const staleActive = merged[0]!;
    expect(staleActive.entries.length).toBeGreaterThan(0);
    expect(isLocalSessionHistoryComplete(staleActive)).toBe(false);

    const fresh = makeLocalSession({ updatedAt: '2026-12-25T10:06:00.000Z' });
    const okFetcher = vi.fn(async () => fresh);
    const refreshed = await resolveFullLocalSession(staleActive.sessionId, merged, staleActive, okFetcher);
    expect(okFetcher).toHaveBeenCalledTimes(1);
    expect(refreshed).toBe(fresh);

    const failFetcher = vi.fn(async () => null);
    const failed = await resolveFullLocalSession(staleActive.sessionId, merged, staleActive, failFetcher);
    expect(failFetcher).toHaveBeenCalledTimes(1);
    expect(failed).toBeNull();
  });

  it('distinguishes a truly empty local session from a summaryOnly load failure', async () => {
    const trulyEmpty = {
      ...makeLocalSession({ entries: [], activeLeafId: null }),
      entryCount: 0,
    } as PersistentChatSession & { entryCount: number };
    const nullFetcher = vi.fn(async () => null);
    expect(isLocalSessionHistoryComplete(trulyEmpty)).toBe(true);
    const resolvedEmpty = await resolveFullLocalSession(trulyEmpty.sessionId, [trulyEmpty], trulyEmpty, nullFetcher);
    expect(nullFetcher).toHaveBeenCalledTimes(1);
    expect(resolvedEmpty).toBe(trulyEmpty);

    const summaryOnlyZero = {
      ...trulyEmpty,
      summaryOnly: true,
    } as PersistentChatSession & { entryCount: number; summaryOnly: boolean };
    expect(isLocalSessionHistoryComplete(summaryOnlyZero)).toBe(false);
    const resolvedSummaryFail = await resolveFullLocalSession(
      summaryOnlyZero.sessionId,
      [summaryOnlyZero],
      null,
      nullFetcher,
    );
    expect(resolvedSummaryFail).toBeNull();
  });

  it('fails fast with a clear error toast when remote session has no cached history and runner is offline', async () => {
    const pushToast = vi.fn();
    const copyText = vi.fn(async () => true);
    const downloadFile = vi.fn(() => true);
    const readHistory = vi.fn();
    const offlineSession = makeRemoteSession({ online: false });

    const ok = await runRemoteSessionExport('json', {
      session: offlineSession,
      runnerId: offlineSession.runnerId,
      runnerOnline: false,
      runners: [{ id: offlineSession.runnerId, deviceName: 'Office-PC', online: false, localDirect: false } as RemoteRunnerInfo],
      sessions: [offlineSession],
      activeTarget: null,
      activeItems: [],
      pushToast,
      copyText,
      downloadFile,
      peekCache: () => undefined,
      readHistory: readHistory as unknown as typeof import('../src/state/agentHubHistory').readRemoteHistory,
    });

    expect(ok).toBe(false);
    expect(readHistory).not.toHaveBeenCalled();
    expect(downloadFile).not.toHaveBeenCalled();
    expect(copyText).not.toHaveBeenCalled();
    expect(pushToast).toHaveBeenCalledTimes(1);
    expect(pushToast.mock.calls[0]?.[0]).toMatch(/离线|offline/i);
  });

  it('exports active remote session via copy-markdown and shows confirmation toast', async () => {
    const pushToast = vi.fn();
    const copyText = vi.fn(async () => true);
    const session = makeRemoteSession();
    const ok = await runRemoteSessionExport('copy-markdown', {
      session,
      runnerId: session.runnerId,
      runnerOnline: true,
      runners: [{ id: session.runnerId, deviceName: 'Office-PC', online: true, localDirect: false } as RemoteRunnerInfo],
      sessions: [session],
      activeTarget: { runnerId: session.runnerId, hubSessionId: session.hubSessionId },
      activeItems: [{ id: 'm1', kind: 'user', text: 'Hello remote' }],
      activePlanSteps: [{ step: 'Check build', status: 'in_progress' }],
      pushToast,
      isEn: true,
      copyText,
    });

    expect(ok).toBe(true);
    expect(copyText).toHaveBeenCalledTimes(1);
    expect(copyText.mock.calls[0]?.[0]).toContain('Hello remote');
    expect(copyText.mock.calls[0]?.[0]).toContain('- [-] Check build');
    expect(pushToast).toHaveBeenCalledTimes(1);
  });
});

describe('Dual-track export UI parity (Header, Sidebar, CommandPalette)', () => {
  it('keeps export on desktop and groups it under mobile actions for both session types', () => {
    const remoteSession = makeRemoteSession();
    const localSession = makeLocalSession();
    const baseHeaderProps = {
      primaryStage: 'local' as const,
      onSwitchStage: () => {},
      onOpenRemoteSession: () => {},
      inTauriHost: false,
      themeMode: 'light' as const,
      onToggleQuickTheme: () => {},
    };

    const desktopRemoteHtml = renderToStaticMarkup(
      createElement(
        I18nProvider,
        { locale: 'en', setLocale: () => {} },
        createElement(OsmatRemoteHeader, {
          ...baseHeaderProps,
          store: makeProductStore(),
          agentHub: makeAgentHubStore(remoteSession),
          isMobile: false,
        }),
      ),
    );
    expect(desktopRemoteHtml).toContain('aria-label="Export session"');
    expect(desktopRemoteHtml).toContain('aria-haspopup="menu"');

    const mobileRemoteHtml = renderToStaticMarkup(
      createElement(
        I18nProvider,
        { locale: 'en', setLocale: () => {} },
        createElement(OsmatRemoteHeader, {
          ...baseHeaderProps,
          store: makeProductStore(),
          agentHub: makeAgentHubStore(remoteSession),
          isMobile: true,
        }),
      ),
    );
    expect(mobileRemoteHtml).toContain('aria-label="Chat actions"');
    expect(mobileRemoteHtml).not.toContain('aria-label="Export session"');

    const mobileLocalHtml = renderToStaticMarkup(
      createElement(
        I18nProvider,
        { locale: 'zh', setLocale: () => {} },
        createElement(OsmatRemoteHeader, {
          ...baseHeaderProps,
          store: makeProductStore({ activeSession: localSession, activeSessionId: localSession.sessionId }),
          isMobile: true,
        }),
      ),
    );
    expect(mobileLocalHtml).toContain('aria-label="会话操作"');
    expect(mobileLocalHtml).not.toContain('aria-label="导出会话"');
  });

  it('registers Export Markdown, Export JSON, and Copy as Markdown commands for both local and remote sessions', () => {
    const remoteSession = makeRemoteSession();
    const remoteHtml = renderToStaticMarkup(
      createElement(
        I18nProvider,
        { locale: 'en', setLocale: () => {} },
        createElement(CommandPaletteModal, {
          store: makeProductStore({ commandPaletteOpen: true }),
          localChatId: undefined,
          hasActiveChat: true,
          agentHub: makeAgentHubStore(remoteSession),
          themeMode: 'light',
          onToggleQuickTheme: () => {},
        }),
      ),
    );
    expect(remoteHtml).toContain('Export current session as Markdown (.md)');
    expect(remoteHtml).toContain('Export current session as JSON (.json)');
    expect(remoteHtml).toContain('Copy current session as Markdown');
    expect(remoteHtml).not.toMatch(/[\u4e00-\u9fff]/);

    const localZhHtml = renderToStaticMarkup(
      createElement(
        I18nProvider,
        { locale: 'zh', setLocale: () => {} },
        createElement(CommandPaletteModal, {
          store: makeProductStore({ commandPaletteOpen: true }),
          localChatId: 'sess-local-1',
          hasActiveChat: true,
          themeMode: 'light',
          onToggleQuickTheme: () => {},
        }),
      ),
    );
    expect(localZhHtml).toContain('导出当前会话为 Markdown (.md)');
    expect(localZhHtml).toContain('导出当前会话为 JSON (.json)');
    expect(localZhHtml).toContain('复制当前会话为 Markdown');
  });

  it('renders overflow menu trigger on remote SidebarSessionRow and SessionExportMenu without CJK leak in EN', () => {
    const remoteSession = makeRemoteSession();
    const item: AgentHubSidebarItem = {
      key: `remote:${remoteSession.runnerId}:${remoteSession.hubSessionId}`,
      kind: 'bound',
      runnerId: remoteSession.runnerId,
      runnerLabel: 'Office-PC',
      runnerOnline: true,
      hubSessionId: remoteSession.hubSessionId,
      title: remoteSession.title,
      agent: remoteSession.agent,
      normalizedAgent: 'codex',
      workspacePath: remoteSession.workspacePath,
      workspaceLeaf: 'osmat',
      executionState: 'idle',
      controlConnected: true,
      desktopActive: false,
      canOpen: true,
      pendingCount: 0,
      status: { dotClass: 'idle', badgeKind: 'none', badgeLabel: '' },
      subagents: [],
      boundSession: remoteSession,
    };

    const rowHtml = renderToStaticMarkup(
      createElement(
        I18nProvider,
        { locale: 'en', setLocale: () => {} },
        createElement(SidebarSessionRow, {
          item,
          isSelected: false,
          isChecked: false,
          reconnecting: false,
          isRenaming: false,
          batchMode: false,
          showArchived: false,
          showDeviceTagOnRow: false,
          isEn: true,
          filterPinnedLabel: 'Pinned',
          localActions: {
            renameSession: async () => {},
            togglePinSession: async () => {},
            exportSessionMarkdown: async () => {},
            exportSession: async () => {},
            archiveSession: async () => true,
            deleteSession: async () => {},
          },
          onOpen: () => {},
          onWarm: () => {},
          onCancelWarm: () => {},
          onToggleArchive: () => {},
          onExportRemote: () => {},
          onStartRename: () => {},
          onCloseRename: () => {},
        }),
      ),
    );
    expect(rowHtml).toContain('aria-haspopup="menu"');
    expect(rowHtml).toContain('More actions for Remote Codex Refactor');
    expect(rowHtml).not.toMatch(/[\u4e00-\u9fff]/);

    const menuHtml = renderToStaticMarkup(
      createElement(
        I18nProvider,
        { locale: 'en', setLocale: () => {} },
        createElement(SessionExportMenu, { variant: 'pill', onSelectAction: () => {} }),
      ),
    );
    expect(menuHtml).toContain('Export');
    expect(menuHtml).not.toMatch(/[\u4e00-\u9fff]/);

    const rowMenuHtml = renderToStaticMarkup(
      createElement(
        I18nProvider,
        { locale: 'en', setLocale: () => {} },
        createElement(RemoteSessionRowMenu, {
          title: 'Remote Codex Refactor',
          showArchived: false,
          onExport: () => {},
          onToggleArchive: () => {},
        }),
      ),
    );
    expect(rowMenuHtml).toContain('aria-haspopup="menu"');
    expect(rowMenuHtml).not.toMatch(/[\u4e00-\u9fff]/);
  });
});
