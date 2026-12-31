/**
 * Unified client-side session export module (`sessionExport.ts`).
 * Converts both local Osmat (`PersistentChatSession`) and remote AgentHub (`RemoteSessionInfo`)
 * transcripts into Markdown and versioned JSON, and delivers via file download or universal clipboard copy.
 * Author: Tanner
 */
import type {
  PersistentChatSession,
  SessionTreeEntry,
  TodoChecklistItem,
} from '@osmat/protocol';
import { copyTextUniversal } from '../utils/clipboardCopy';
import { getActiveStoreMessages } from '../i18n/storeToastMessages';
import { getSessionActiveBranchEntries, knownSessionEntryCount } from '../state/productSessionTree';
import { isHydratedEntriesStale } from '../state/sessionPatchMerge';
import {
  foldRemoteEvents,
  type PlanStepEntry,
  type RemoteRunnerInfo,
  type RemoteSessionInfo,
  type RemoteTranscriptItem,
} from './agenthubRemoteClient';
import { splitThinkingContent } from './agenthubRemoteFold';
import { buildRunnerDeviceLabelMap } from './agenthubRunnerLabels';
import { getAgentBrandMeta } from './agenthubSessionTree';
import { hasLoadedHistory, readRemoteHistory, type HistorySource } from '../state/agentHubHistory';
import { peekRemoteSession } from '../state/agentHubPreload';
import { fetchProductSession } from '../state/productApiClient';
import {
  printSessionExportHtml,
  renderExportCardPngBlob,
  renderSessionExportHtml,
  type PngCardRenderResult,
} from './sessionVisualExport';

export const SESSION_EXPORT_SCHEMA_VERSION = 1 as const;

export type SessionExportAction = 'markdown' | 'json' | 'copy-markdown' | 'html' | 'print' | 'png';
export type SessionExportSource = 'local' | 'remote';

export interface SessionExportChecklistItem {
  title: string;
  status: string;
}

export interface SessionExportTranscriptItem {
  id: string;
  kind: 'user' | 'assistant' | 'tool_call' | 'tool_result' | 'tool' | 'compaction' | 'system';
  timestamp?: string;
  modelId?: string;
  title?: string;
  content?: string;
  thinking?: string;
  toolName?: string;
  toolInput?: Record<string, unknown>;
  command?: string;
  description?: string;
  output?: string;
  diff?: string;
  status?: string;
  isError?: boolean;
  phase?: 'commentary' | 'final_answer';
  durationMs?: number;
}

export interface SessionExportDocument {
  schemaVersion: typeof SESSION_EXPORT_SCHEMA_VERSION;
  source: SessionExportSource;
  exportedAt: string;
  session: {
    id: string;
    title: string;
    agent?: string;
    model?: string;
    workspacePath?: string;
    harnessMode?: string;
    executionPlane?: string;
    runnerId?: string;
    runnerLabel?: string;
    providerSessionId?: string;
    createdAt?: string;
    updatedAt?: string;
    branchedFrom?: { sessionId: string; entryId?: string };
  };
  checklist: SessionExportChecklistItem[];
  transcript: SessionExportTranscriptItem[];
}

export interface FormattedSessionExport {
  markdown: string;
  json: string;
  document: SessionExportDocument;
  mdFilename: string;
  jsonFilename: string;
  htmlFilename: string;
  pngFilename: string;
}

export function sanitizeExportSlug(title: string, fallback = 'session'): string {
  const cleaned = (title || '')
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 32)
    .replace(/-+$/g, '');
  return cleaned || fallback;
}

export function buildExportFilename(
  prefix: 'osmat' | 'agenthub',
  title: string,
  sessionId: string,
  ext: 'md' | 'json' | 'html' | 'png',
): string {
  const slug = sanitizeExportSlug(title);
  const shortId = (sessionId || 'export').replace(/[^a-zA-Z0-9_-]/g, '').slice(-6) || 'export';
  return `${prefix}-${slug}-${shortId}.${ext}`;
}

function formatTimestampIso(value: string | number | undefined): string | undefined {
  if (typeof value === 'number' && Number.isFinite(value)) {
    return new Date(value).toISOString();
  }
  if (typeof value === 'string' && value.trim()) {
    return value.trim();
  }
  return undefined;
}

function checklistMarker(status: string): string {
  if (status === 'completed') return 'x';
  if (status === 'in_progress') return '-';
  if (status === 'failed') return '!';
  return ' ';
}

function formatFence(lang: string, body: string): string[] {
  const text = body ?? '';
  const maxRun = (text.match(/`{3,}/g) ?? []).reduce((max, run) => Math.max(max, run.length), 2);
  const fence = '`'.repeat(maxRun + 1);
  return [`${fence}${lang}`, text, fence];
}

function resolveActiveLocalTodos(session: PersistentChatSession): TodoChecklistItem[] {
  if (session.activeLeafId === null) return [];
  return Array.isArray(session.todos) ? session.todos : [];
}

function localEntryToExportItem(entry: SessionTreeEntry): SessionExportTranscriptItem | null {
  if (entry.kind === 'user') {
    return {
      id: entry.id,
      kind: 'user',
      timestamp: entry.timestamp,
      content: entry.content ?? '',
    };
  }
  if (entry.kind === 'assistant') {
    return {
      id: entry.id,
      kind: 'assistant',
      timestamp: entry.timestamp,
      modelId: entry.modelId,
      ...(entry.thinking ? { thinking: entry.thinking } : {}),
      content: entry.content ?? '',
      ...(entry.isError ? { isError: true } : {}),
    };
  }
  if (entry.kind === 'tool_call') {
    return {
      id: entry.id,
      kind: 'tool_call',
      timestamp: entry.timestamp,
      toolName: entry.toolName ?? 'tool',
      toolInput: entry.toolInput ?? {},
    };
  }
  if (entry.kind === 'tool_result') {
    return {
      id: entry.id,
      kind: 'tool_result',
      timestamp: entry.timestamp,
      toolName: entry.toolName ?? 'tool',
      status: entry.toolStatus ?? 'completed',
      ...(entry.isError ? { isError: true } : {}),
      ...(entry.diffStat?.patch ? { diff: entry.diffStat.patch } : {}),
      ...(entry.content ? { output: entry.content } : {}),
    };
  }
  if (entry.kind === 'compaction') {
    return {
      id: entry.id,
      kind: 'compaction',
      timestamp: entry.timestamp,
      content: entry.content ?? '',
    };
  }
  return null;
}

function appendAssistantMarkdown(lines: string[], item: SessionExportTranscriptItem): void {
  if (item.thinking) {
    lines.push('<details><summary>Thinking</summary>', '', item.thinking, '', '</details>', '');
  }
  if (item.content) lines.push(item.content, '');
}

export function formatLocalSessionExport(
  session: PersistentChatSession,
  exportedAt = new Date().toISOString(),
): FormattedSessionExport {
  const activeEntries = getSessionActiveBranchEntries(session.entries ?? [], session.activeLeafId);
  const activeTodos = resolveActiveLocalTodos(session);
  const transcript = activeEntries
    .map(localEntryToExportItem)
    .filter((item): item is SessionExportTranscriptItem => item !== null);
  const checklist: SessionExportChecklistItem[] = activeTodos.map((item) => ({
    title: item.title,
    status: item.status,
  }));

  const document: SessionExportDocument = {
    schemaVersion: SESSION_EXPORT_SCHEMA_VERSION,
    source: 'local',
    exportedAt,
    session: {
      id: session.sessionId,
      title: session.title,
      ...(session.agentId ? { agent: session.agentId } : {}),
      model: session.modelId,
      ...(session.workspacePath ? { workspacePath: session.workspacePath } : {}),
      harnessMode: session.harnessMode,
      executionPlane: session.executionPlane,
      createdAt: session.createdAt,
      updatedAt: session.updatedAt,
      ...(session.parentSessionId
        ? {
            branchedFrom: {
              sessionId: session.parentSessionId,
              ...(session.branchedFromEntryId ? { entryId: session.branchedFromEntryId } : {}),
            },
          }
        : {}),
    },
    checklist,
    transcript,
  };

  const lines: string[] = [
    `# ${session.title}`,
    '',
    `- **Session ID**: \`${session.sessionId}\``,
    ...(session.agentId ? [`- **Agent**: \`${session.agentId}\``] : []),
    `- **Model**: \`${session.modelId}\``,
    ...(session.workspacePath ? [`- **Workspace**: \`${session.workspacePath}\``] : []),
    `- **Harness Mode**: \`${session.harnessMode}\``,
    `- **Execution Plane**: \`${session.executionPlane}\``,
    `- **Updated At**: ${session.updatedAt}`,
    ...(session.parentSessionId
      ? [`- **Branched From**: \`${session.parentSessionId}\` (${session.branchedFromEntryId ?? 'latest'})`]
      : []),
    '',
  ];

  if (checklist.length > 0) {
    lines.push('## Checklist', '');
    for (const item of checklist) {
      lines.push(`- [${checklistMarker(item.status)}] ${item.title}`);
    }
    lines.push('');
  }

  lines.push('## Transcript', '');
  for (const item of transcript) {
    if (item.kind === 'user') {
      lines.push(`### User (${item.timestamp ?? ''})`, '', item.content ?? '', '');
    } else if (item.kind === 'assistant') {
      lines.push(`### Assistant — ${item.modelId ?? session.modelId} (${item.timestamp ?? ''})`, '');
      appendAssistantMarkdown(lines, item);
    } else if (item.kind === 'tool_call') {
      lines.push(
        `#### Tool Call: \`${item.toolName ?? 'tool'}\`${item.timestamp ? ` (${item.timestamp})` : ''}`,
        '',
        ...formatFence('json', JSON.stringify(item.toolInput ?? {}, null, 2)),
        '',
      );
    } else if (item.kind === 'tool_result') {
      lines.push(`#### Tool Result: \`${item.toolName ?? 'tool'}\` [${item.status ?? 'completed'}]`, '');
      if (item.diff) lines.push(...formatFence('diff', item.diff), '');
      if (item.output && !item.diff) lines.push(...formatFence('text', item.output), '');
    } else if (item.kind === 'compaction') {
      lines.push(`> **Context Checkpoint (${item.timestamp ?? ''})**: ${item.content ?? ''}`, '');
    }
  }

  return {
    markdown: `${lines.join('\n').trimEnd()}\n`,
    json: `${JSON.stringify(document, null, 2)}\n`,
    document,
    mdFilename: buildExportFilename('osmat', session.title, session.sessionId, 'md'),
    jsonFilename: buildExportFilename('osmat', session.title, session.sessionId, 'json'),
    htmlFilename: buildExportFilename('osmat', session.title, session.sessionId, 'html'),
    pngFilename: buildExportFilename('osmat', session.title, session.sessionId, 'png'),
  };
}

function splitExportThinking(text: string) {
  const tag = /<(?:thinking|thought)>/i;
  if (!tag.test(text)) return { cleanText: text, thinking: null };
  const snippets: string[] = [];
  const protect = (code: string) => `&code${snippets.push(code)};`;
  const blocks: string[] = [];
  let paragraph = '';
  let depth = 0;
  let fence: { marker: string; depth: number; indent: number } | undefined;
  const flush = () => {
    if (paragraph) blocks.push(paragraph.replace(/(?<!`)(`+)(?!`)[\s\S]*?(?<!`)\1(?!`)/g, protect));
    paragraph = '';
  };
  for (const line of text.replaceAll('&', '&amp;').split(/(?<=\n)|(?<=\r)(?!\n)/)) {
    const prefix = /^(?: {0,3}>[ \t]?)*/.exec(line)![0];
    const quoteDepth = prefix.split('>').length - 1;
    const body = line.slice(prefix.length).replace(/(?:\r\n?|\n)$/, '');
    const blank = /^[ \t]*$/.test(body);
    if (fence && (quoteDepth < fence.depth || (!blank && !body.startsWith(' '.repeat(fence.indent))))) fence = undefined;
    if (fence) {
      const closing = body.slice(fence.indent);
      if (quoteDepth === fence.depth && /^ {0,3}(?:`{3,}|~{3,})[ \t]*$/.test(closing) && closing.trimStart().startsWith(fence.marker)) {
        fence = undefined;
      }
      blocks.push(protect(line));
      continue;
    }
    const standalone = /^ {0,3}(?:#{1,6}(?:[ \t]|$)|(?:(?:-[ \t]*){3,}|(?:\*[ \t]*){3,}|(?:_[ \t]*){3,}|=+[ \t]*)$)/.test(body);
    if (quoteDepth > depth || standalone || /^ {0,3}(?:[-+*]|0{0,8}1[.)])[ \t]+[^ \t]/.test(body)) flush();
    if (!paragraph) depth = quoteDepth;
    const opening = /^( {0,3}(?:[-+*]|\d{1,9}[.)])[ \t]{1,4})? {0,3}(`{3,}|~{3,})(.*)$/s.exec(body);
    if (opening && (opening[2]![0] === '~' || !opening[3]!.includes('`'))) {
      flush();
      fence = { marker: opening[2]!, depth: quoteDepth, indent: opening[1]?.length ?? 0 };
      blocks.push(protect(line));
    } else if (blank) {
      flush();
      blocks.push(line);
    } else if (!paragraph && /^(?: {4}| {0,3}\t)/.test(body)) {
      blocks.push(protect(line));
    } else {
      paragraph += line;
      if (standalone) flush();
    }
  }
  flush();
  const protectedText = blocks.join('');
  if (!tag.test(protectedText)) return { cleanText: text, thinking: null };
  const { cleanText, thinking } = splitThinkingContent(protectedText);
  const restore = (value: string) => value.replace(/&code(\d+);/g, (_, id) => snippets[Number(id) - 1]!).replaceAll('&amp;', '&');
  return { cleanText: restore(cleanText), thinking: thinking && restore(thinking) };
}

function remoteItemToExportItem(item: RemoteTranscriptItem): SessionExportTranscriptItem {
  const ts = formatTimestampIso(item.timestamp);
  if (item.kind === 'tool') {
    return {
      id: item.id,
      kind: 'tool',
      ...(ts ? { timestamp: ts } : {}),
      title: item.title || 'tool',
      ...(item.status ? { status: item.status } : {}),
      ...(item.command ? { command: item.command } : {}),
      ...(item.description ? { description: item.description } : {}),
      ...(item.output ? { output: item.output } : {}),
      ...(item.diff ? { diff: item.diff } : {}),
      ...(item.text ? { content: item.text } : {}),
      ...(typeof item.durationMs === 'number' ? { durationMs: item.durationMs } : {}),
    };
  }
  const text = item.text ?? '';
  const parsed = item.kind === 'assistant' ? splitExportThinking(text) : null;
  return {
    id: item.id,
    kind: item.kind,
    ...(ts ? { timestamp: ts } : {}),
    ...(item.title ? { title: item.title } : {}),
    // The shared splitter trims plain replies too. Preserve the original when no tags were removed.
    content: parsed && parsed.cleanText !== text.trim() ? parsed.cleanText : text,
    ...(parsed?.thinking ? { thinking: parsed.thinking } : {}),
    ...(item.phase ? { phase: item.phase } : {}),
  };
}

export function formatRemoteSessionExport(input: {
  session: RemoteSessionInfo;
  items: readonly RemoteTranscriptItem[];
  planSteps?: readonly PlanStepEntry[];
  runnerLabel?: string;
  exportedAt?: string;
}): FormattedSessionExport {
  const { session, items, planSteps = [], runnerLabel, exportedAt = new Date().toISOString() } = input;
  const agentLabel = getAgentBrandMeta(session.agent).label;
  const updatedAt = formatTimestampIso(session.lastActivityAtMs);
  const checklist: SessionExportChecklistItem[] = planSteps.map((step) => ({
    title: step.step,
    status: step.status,
  }));
  const transcript = items.map(remoteItemToExportItem);

  const document: SessionExportDocument = {
    schemaVersion: SESSION_EXPORT_SCHEMA_VERSION,
    source: 'remote',
    exportedAt,
    session: {
      id: session.hubSessionId,
      title: session.title,
      agent: session.agent,
      ...(session.model ? { model: session.model } : {}),
      ...(session.workspacePath ? { workspacePath: session.workspacePath } : {}),
      runnerId: session.runnerId,
      ...(runnerLabel ? { runnerLabel } : {}),
      ...(session.providerSessionId ? { providerSessionId: session.providerSessionId } : {}),
      ...(updatedAt ? { updatedAt } : {}),
    },
    checklist,
    transcript,
  };

  const lines: string[] = [
    `# ${session.title}`,
    '',
    `- **Session ID**: \`${session.hubSessionId}\``,
    `- **Agent**: ${agentLabel} (\`${session.agent}\`)`,
    ...(session.model ? [`- **Model**: \`${session.model}\``] : []),
    ...(runnerLabel ? [`- **Workstation**: ${runnerLabel} (\`${session.runnerId}\`)`] : [`- **Workstation**: \`${session.runnerId}\``]),
    ...(session.workspacePath ? [`- **Workspace**: \`${session.workspacePath}\``] : []),
    ...(updatedAt ? [`- **Updated At**: ${updatedAt}`] : []),
    '',
  ];

  if (checklist.length > 0) {
    lines.push('## Plan', '');
    for (const step of checklist) {
      lines.push(`- [${checklistMarker(step.status)}] ${step.title}`);
    }
    lines.push('');
  }

  lines.push('## Transcript', '');
  for (const item of transcript) {
    const tsSuffix = item.timestamp ? ` (${item.timestamp})` : '';
    if (item.kind === 'user') {
      lines.push(`### User${tsSuffix}`, '', item.content ?? '', '');
    } else if (item.kind === 'assistant') {
      const modelTag = session.model ? ` — ${session.model}` : ` — ${agentLabel}`;
      lines.push(`### Assistant${modelTag}${tsSuffix}`, '');
      appendAssistantMarkdown(lines, item);
    } else if (item.kind === 'tool') {
      const statusTag = item.status ? ` [${item.status}]` : '';
      lines.push(`#### Tool: \`${item.title ?? 'tool'}\`${statusTag}${tsSuffix}`, '');
      if (item.description) lines.push(item.description, '');
      if (item.command) lines.push(...formatFence('sh', item.command), '');
      if (item.diff) lines.push(...formatFence('diff', item.diff), '');
      const body = item.output || (!item.command && !item.diff ? item.content : '');
      if (body) lines.push(...formatFence('text', body), '');
    } else if (item.kind === 'system') {
      if (item.content) lines.push(`> **System${tsSuffix}**: ${item.content}`, '');
    }
  }

  return {
    markdown: `${lines.join('\n').trimEnd()}\n`,
    json: `${JSON.stringify(document, null, 2)}\n`,
    document,
    mdFilename: buildExportFilename('agenthub', session.title, session.hubSessionId, 'md'),
    jsonFilename: buildExportFilename('agenthub', session.title, session.hubSessionId, 'json'),
    htmlFilename: buildExportFilename('agenthub', session.title, session.hubSessionId, 'html'),
    pngFilename: buildExportFilename('agenthub', session.title, session.hubSessionId, 'png'),
  };
}

export function triggerBlobDownload(blob: Blob, filename: string): boolean {
  if (typeof document === 'undefined' || typeof URL === 'undefined' || typeof URL.createObjectURL !== 'function') {
    return false;
  }
  const url = URL.createObjectURL(blob);
  const a = Object.assign(document.createElement('a'), { href: url, download: filename });
  document.body.appendChild(a);
  a.click();
  a.remove();
  URL.revokeObjectURL(url);
  return true;
}

export function triggerFileDownload(content: string, filename: string, mimeType: string): boolean {
  return triggerBlobDownload(new Blob([content], { type: mimeType }), filename);
}

export function getSessionExportFailureToast(action: SessionExportAction): string {
  const m = getActiveStoreMessages();
  if (action === 'copy-markdown') return m.toastSessionCopyFailed;
  if (action === 'print') return m.toastSessionPrintUnavailable;
  if (action === 'png') return m.toastSessionPngUnavailable;
  return m.toastSessionExportFailed;
}

export async function deliverSessionExport(
  action: SessionExportAction,
  payload: Pick<FormattedSessionExport, 'markdown' | 'json' | 'mdFilename' | 'jsonFilename'> &
    Partial<Pick<FormattedSessionExport, 'document' | 'htmlFilename' | 'pngFilename'>>,
  opts?: {
    copyText?: (text: string, label?: string) => Promise<boolean>;
    downloadFile?: (content: string, filename: string, mimeType: string) => boolean;
    downloadBlob?: (blob: Blob, filename: string) => boolean;
    printHtml?: (html: string) => Promise<{ ok: boolean }>;
    renderPngBlob?: (doc: SessionExportDocument) => Promise<PngCardRenderResult>;
  },
): Promise<{ ok: boolean; filename?: string }> {
  const copy = opts?.copyText ?? copyTextUniversal;
  const download = opts?.downloadFile ?? triggerFileDownload;
  const downloadBlob = opts?.downloadBlob ?? triggerBlobDownload;
  const printHtml = opts?.printHtml ?? printSessionExportHtml;
  const renderPng = opts?.renderPngBlob ?? renderExportCardPngBlob;
  if (action === 'copy-markdown') {
    const ok = await copy(payload.markdown, 'Osmat Session Markdown');
    return { ok };
  }
  if (action === 'json') {
    const ok = download(payload.json, payload.jsonFilename, 'application/json;charset=utf-8');
    return { ok, filename: payload.jsonFilename };
  }
  if (action === 'html') {
    if (!payload.document) return { ok: false };
    const filename = payload.htmlFilename ?? payload.mdFilename.replace(/\.md$/i, '.html');
    const html = renderSessionExportHtml(payload.document);
    const ok = download(html, filename, 'text/html;charset=utf-8');
    return { ok, filename };
  }
  if (action === 'print') {
    if (!payload.document) return { ok: false };
    const html = renderSessionExportHtml(payload.document);
    const printed = await printHtml(html);
    return { ok: printed.ok };
  }
  if (action === 'png') {
    if (!payload.document) return { ok: false };
    const filename = payload.pngFilename ?? payload.mdFilename.replace(/\.md$/i, '.png');
    const rendered = await renderPng(payload.document);
    if (!rendered.ok) return { ok: false };
    const ok = downloadBlob(rendered.blob, filename);
    return { ok, filename };
  }
  const ok = download(payload.markdown, payload.mdFilename, 'text/markdown;charset=utf-8');
  return { ok, filename: payload.mdFilename };
}

export function isLocalSessionHistoryComplete(session: PersistentChatSession): boolean {
  if (!Array.isArray(session.entries)) return false;
  const meta = session as PersistentChatSession & { summaryOnly?: unknown };
  if (meta.summaryOnly === true) return false;
  if (isHydratedEntriesStale(session.entries)) return false;
  if (knownSessionEntryCount(session) > session.entries.length) return false;
  if (session.activeLeafId && !session.entries.some((entry) => entry.id === session.activeLeafId)) {
    return false;
  }
  return true;
}

function isFetchedLocalSessionUsable(session: PersistentChatSession): boolean {
  if (!Array.isArray(session.entries)) return false;
  const meta = session as PersistentChatSession & { summaryOnly?: unknown };
  if (meta.summaryOnly === true) return false;
  return knownSessionEntryCount(session) <= session.entries.length;
}

export async function resolveFullLocalSession(
  sessionId: string,
  sessions: readonly PersistentChatSession[],
  activeSession?: PersistentChatSession | null,
  fetcher: (id: string) => Promise<PersistentChatSession | null> = fetchProductSession,
): Promise<PersistentChatSession | null> {
  const inMemory =
    (activeSession?.sessionId === sessionId ? activeSession : null) ??
    sessions.find((s) => s.sessionId === sessionId) ??
    null;
  if (inMemory && isLocalSessionHistoryComplete(inMemory) && inMemory.entries.length > 0) {
    return inMemory;
  }
  const fetched = await fetcher(sessionId).catch(() => null);
  if (fetched && isFetchedLocalSessionUsable(fetched)) {
    return fetched;
  }
  if (inMemory && isLocalSessionHistoryComplete(inMemory)) {
    return inMemory;
  }
  return null;
}

export type RemoteTranscriptResolveResult =
  | { ok: true; items: RemoteTranscriptItem[]; planSteps: PlanStepEntry[] }
  | { ok: false; reason: 'offline' | 'empty' | 'not-loaded' };

export interface ResolveRemoteExportParams {
  session: RemoteSessionInfo;
  runnerOnline: boolean;
  activeTarget?: { runnerId: string; hubSessionId: string } | null;
  activeItems?: readonly RemoteTranscriptItem[];
  activePlanSteps?: readonly PlanStepEntry[];
  runners: readonly RemoteRunnerInfo[];
  sessions: readonly RemoteSessionInfo[];
  streamConnected?: boolean;
  peekCache?: typeof peekRemoteSession;
  readHistory?: typeof readRemoteHistory;
}

export async function resolveRemoteExportTranscript(
  params: ResolveRemoteExportParams,
): Promise<RemoteTranscriptResolveResult> {
  const {
    session,
    runnerOnline,
    activeTarget,
    activeItems = [],
    activePlanSteps = [],
    runners,
    sessions,
    streamConnected = false,
    peekCache = peekRemoteSession,
    readHistory = readRemoteHistory,
  } = params;

  const isActive =
    activeTarget?.runnerId === session.runnerId && activeTarget?.hubSessionId === session.hubSessionId;
  if (isActive && activeItems.length > 0) {
    return { ok: true, items: [...activeItems], planSteps: [...activePlanSteps] };
  }

  const target = { runnerId: session.runnerId, hubSessionId: session.hubSessionId };
  const cached = peekCache(target) ?? null;
  if (cached && hasLoadedHistory(cached.events)) {
    const folded =
      cached.prepared?.transcript ??
      foldRemoteEvents(cached.events, session.hubSessionId, cached.commands, session.currentTurnId ?? null, cached.retries);
    if (folded.items.length > 0) {
      return { ok: true, items: folded.items, planSteps: folded.planSteps };
    }
  }

  if (!runnerOnline && !session.online) {
    return { ok: false, reason: 'offline' };
  }

  const ctrl = new AbortController();
  const source: HistorySource = () => ({
    runners,
    streamConnected,
    sessions,
    alreadyPreviewed: new Set<string>(),
  });
  const loaded = await readHistory(target, cached, ctrl.signal, source, undefined, false, true).catch(() => null);
  if (!loaded || !hasLoadedHistory(loaded.events)) {
    return { ok: false, reason: !runnerOnline && !session.online ? 'offline' : 'empty' };
  }
  const folded = foldRemoteEvents(
    loaded.events,
    session.hubSessionId,
    loaded.commands,
    session.currentTurnId ?? null,
    cached?.retries,
  );
  if (folded.items.length === 0) {
    return { ok: false, reason: 'empty' };
  }
  return { ok: true, items: folded.items, planSteps: folded.planSteps };
}

export async function runRemoteSessionExport(
  action: SessionExportAction,
  params: {
    session?: RemoteSessionInfo | null;
    runnerId: string;
    runnerOnline: boolean;
    runners: readonly RemoteRunnerInfo[];
    sessions: readonly RemoteSessionInfo[];
    verifiedLocalRunnerId?: string | null;
    activeTarget?: { runnerId: string; hubSessionId: string } | null;
    activeItems?: readonly RemoteTranscriptItem[];
    activePlanSteps?: readonly PlanStepEntry[];
    streamConnected?: boolean;
    pushToast: (message: string) => void;
    isEn?: boolean;
    copyText?: (text: string, label?: string) => Promise<boolean>;
    downloadFile?: (content: string, filename: string, mimeType: string) => boolean;
    downloadBlob?: (blob: Blob, filename: string) => boolean;
    printHtml?: (html: string) => Promise<{ ok: boolean }>;
    renderPngBlob?: (doc: SessionExportDocument) => Promise<PngCardRenderResult>;
    peekCache?: typeof peekRemoteSession;
    readHistory?: typeof readRemoteHistory;
  },
): Promise<boolean> {
  const m = getActiveStoreMessages();
  if (!params.session) {
    params.pushToast(params.runnerOnline ? m.toastExportRemoteOpenFirst : m.toastExportRemoteOffline);
    return false;
  }

  const resolved = await resolveRemoteExportTranscript({
    session: params.session,
    runnerOnline: params.runnerOnline,
    activeTarget: params.activeTarget,
    activeItems: params.activeItems,
    activePlanSteps: params.activePlanSteps,
    runners: params.runners,
    sessions: params.sessions,
    streamConnected: params.streamConnected,
    peekCache: params.peekCache,
    readHistory: params.readHistory,
  });

  if (!resolved.ok) {
    if (resolved.reason === 'offline') params.pushToast(m.toastExportRemoteOffline);
    else if (resolved.reason === 'not-loaded') params.pushToast(m.toastExportRemoteOpenFirst);
    else params.pushToast(m.toastExportRemoteEmpty);
    return false;
  }

  const runnerLabels = buildRunnerDeviceLabelMap(
    params.runners,
    Boolean(params.isEn),
    params.verifiedLocalRunnerId,
  );
  const runnerLabel = runnerLabels.get(params.session.runnerId) || params.session.runnerId;
  const formatted = formatRemoteSessionExport({
    session: params.session,
    items: resolved.items,
    planSteps: resolved.planSteps,
    runnerLabel,
  });

  const delivered = await deliverSessionExport(action, formatted, {
    copyText: params.copyText,
    downloadFile: params.downloadFile,
    downloadBlob: params.downloadBlob,
    printHtml: params.printHtml,
    renderPngBlob: params.renderPngBlob,
  });
  if (action === 'copy-markdown') {
    params.pushToast(delivered.ok ? m.toastSessionCopiedMarkdown : m.toastSessionCopyFailed);
    return delivered.ok;
  }
  if (!delivered.ok) {
    params.pushToast(getSessionExportFailureToast(action));
    return false;
  }
  if (delivered.filename) {
    params.pushToast(m.toastSessionExported(delivered.filename));
  }
  return true;
}
