/**
 * Osmat — Server-Side Prompt `@` Mention Context Resolver (`prompt-mention-resolver.ts`).
 * Parses structured `@git`, `@url:<url>`, `@terminal[:<taskId>]`, `@file:<path>`, `@dir:<path>`,
 * and workspace path mentions from user prompts, resolves them through existing safe server
 * primitives with strict character budgets, and emits deterministic unresolved notices.
 * Author: Tanner
 */
import { readdir, stat } from 'node:fs/promises';
import { relative, resolve } from 'node:path';
import { sharedBgProcessManager, type BackgroundProcessManager } from './bg-process-manager.js';
import { executeSafeWebFetch, type DnsLookupAllFn } from './ssrf-fetch.js';
import { decodeUtf8Prefix, readFilePrefix, safeRealpathAsync } from './workspace-fs-helpers.js';
import { collectWorkspaceGitDiff } from './workspace-git-diff.js';
import {
  IGNORED_TREE_DIRS,
  hasForbiddenPathSegment,
  hasInvalidPathChars,
  isPathInsideRoot,
  isProtectedSystemPath,
  isRelativeEscape,
  isSensitivePreviewFile,
} from './workspace-path-guard.js';

export const MAX_MENTION_CHARS = 12_000;
export const MAX_TOTAL_MENTION_CHARS = 32_000;
const MAX_MENTIONS_PER_PROMPT = 12;
const MAX_DIR_ENTRIES = 120;

export type PromptMentionKind = 'git' | 'url' | 'terminal' | 'file' | 'dir';

export interface ParsedPromptMention {
  raw: string;
  kind: PromptMentionKind;
  target: string;
}

export interface ResolvedMentionItem {
  raw: string;
  kind: PromptMentionKind;
  target: string;
  ok: boolean;
  truncated?: boolean;
  error?: string;
  content?: string;
}

export interface PromptMentionResolution {
  mentions: ResolvedMentionItem[];
  contextBlock: string;
  unresolvedNotices: string[];
}

export interface ResolvePromptMentionsParams {
  prompt: string;
  workspaceRoot?: string;
  hasWorkspace: boolean;
  sessionId?: string;
  scopeKey?: string;
  signal?: AbortSignal;
  fetchImpl?: typeof fetch;
  dnsLookup?: DnsLookupAllFn;
  gitDiffCollector?: typeof collectWorkspaceGitDiff;
  bgProcessManager?: Pick<BackgroundProcessManager, 'listTasks' | 'getLogs'>;
  maxCharsPerMention?: number;
  maxTotalChars?: number;
}

function stripCodeSpans(text: string): string {
  if (!text.includes('`')) return text;
  const parts = text.split(/(`+)/);
  const last = new Map<number, number>();
  for (let index = 1; index < parts.length; index += 2) last.set(parts[index]!.length, index);
  let width = 0;
  return parts.map((part, index) => {
    if (index % 2 === 1) {
      if (width === part.length) {
        width = 0;
        return ' '.repeat(part.length);
      }
      if (!width && last.get(part.length)! > index) width = part.length;
    }
    return width ? ' '.repeat(part.length) : part;
  }).join('');
}

function stripCodeBlocksAndSpans(input: string): string {
  let fence: { marker: string; depth: number } | undefined;
  let depth = 0;
  const prose = input.split(/\r\n?|\n/).map(line => {
    const prefix = /^(?: {0,3}>[ \t]?)*/.exec(line)![0];
    const nextDepth = prefix.split('>').length - 1;
    const boundary = nextDepth !== depth;
    depth = nextDepth;
    const body = line.slice(prefix.length);
    const marker = /^ {0,3}(`{3,}|~{3,})(.*)$/s.exec(body);
    if (fence && depth < fence.depth) fence = undefined;
    if (fence) {
      if (depth === fence.depth && marker?.[1]?.startsWith(fence.marker) && /^[ \t]*$/.test(marker[2]!)) fence = undefined;
      return '';
    }
    if (marker && (marker[1]![0] === '~' || !marker[2]!.includes('`'))) {
      fence = { marker: marker[1]!, depth };
      return '';
    }
    return boundary ? '\n' + body : body;
  }).join('\n');
  return prose.split(/\n(?=[ \t]*\n| {0,3}(?:#{1,6}(?:[ \t]|\n|$)|(?:[-+*]|0{0,8}1[.)])[ \t]+[^ \t\n]))/)
    .map(stripCodeSpans).join('\n');
}

function trimTrailingPunctuation(token: string): string {
  let out = token;
  while (out.length > 0 && /[.,;:!?]/.test(out[out.length - 1]!)) {
    out = out.slice(0, -1);
  }
  while (out.endsWith(')') && (out.match(/\(/g)?.length ?? 0) < (out.match(/\)/g)?.length ?? 0)) {
    out = out.slice(0, -1);
  }
  while (out.endsWith(']') && (out.match(/\[/g)?.length ?? 0) < (out.match(/\]/g)?.length ?? 0)) {
    out = out.slice(0, -1);
  }
  return out;
}

function looksLikeWorkspacePath(token: string): boolean {
  if (!token) return false;
  if (token.startsWith('.') || token.includes('/') || token.includes('\\')) return true;
  return /\.[a-zA-Z0-9]{1,12}$/.test(token);
}

export function parsePromptMentions(prompt: string): ParsedPromptMention[] {
  if (!prompt || !prompt.includes('@')) return [];
  const cleaned = stripCodeBlocksAndSpans(prompt);
  const results: ParsedPromptMention[] = [];
  const seen = new Set<string>();
  const addMention = (mention: ParsedPromptMention) => {
    const key = `${mention.kind}:${mention.target}`;
    if (seen.has(key) || results.length >= MAX_MENTIONS_PER_PROMPT) return;
    seen.add(key);
    results.push(mention);
  };

  let i = 0;
  while (i < cleaned.length) {
    const ch = cleaned[i];
    if (ch !== '@' || (i > 0 && !/\s/.test(cleaned[i - 1]!))) {
      i += 1;
      continue;
    }

    // Quoted workspace path: @"path with spaces"
    if (cleaned[i + 1] === '"') {
      const close = cleaned.indexOf('"', i + 2);
      if (close > i + 2) {
        const target = cleaned.slice(i + 2, close).trim();
        if (target) {
          const isDir = target.endsWith('/');
          addMention({
            raw: cleaned.slice(i, close + 1),
            kind: isDir ? 'dir' : 'file',
            target: target.replace(/\/+$/, '') || '.',
          });
        }
        i = close + 1;
        continue;
      }
    }

    // Typed quoted path: @file:"path with spaces" or @dir:"path with spaces"
    const typedQuoted = /^@(file|dir):"([^"\r\n]+)"/i.exec(cleaned.slice(i));
    if (typedQuoted) {
      const kind = typedQuoted[1]!.toLowerCase() as 'file' | 'dir';
      const target = typedQuoted[2]!.trim().replace(/\/+$/, '');
      if (target) {
        addMention({ raw: typedQuoted[0], kind, target });
      }
      i += typedQuoted[0].length;
      continue;
    }

    let end = i + 1;
    while (end < cleaned.length && !/\s/.test(cleaned[end]!)) end += 1;
    const rawSlice = cleaned.slice(i, end);
    const body = trimTrailingPunctuation(rawSlice.slice(1));
    i = end;
    if (!body) continue;

    const lower = body.toLowerCase();
    if (lower === 'git') {
      addMention({ raw: '@git', kind: 'git', target: 'working-tree' });
      continue;
    }
    if (lower === 'terminal') {
      addMention({ raw: '@terminal', kind: 'terminal', target: 'latest' });
      continue;
    }
    if (lower.startsWith('terminal:')) {
      const taskId = body.slice('terminal:'.length).trim();
      addMention({ raw: `@terminal:${taskId}`, kind: 'terminal', target: taskId || 'latest' });
      continue;
    }
    if (lower.startsWith('url:')) {
      const urlTarget = body.slice('url:'.length).trim();
      if (urlTarget) addMention({ raw: `@url:${urlTarget}`, kind: 'url', target: urlTarget });
      continue;
    }
    if (lower.startsWith('file:')) {
      const fileTarget = body.slice('file:'.length).trim();
      if (fileTarget) addMention({ raw: `@file:${fileTarget}`, kind: 'file', target: fileTarget });
      continue;
    }
    if (lower.startsWith('dir:')) {
      const dirTarget = body.slice('dir:'.length).trim().replace(/\/+$/, '');
      if (dirTarget) addMention({ raw: `@dir:${dirTarget}`, kind: 'dir', target: dirTarget });
      continue;
    }
    if (looksLikeWorkspacePath(body)) {
      const isDir = body.endsWith('/');
      addMention({
        raw: `@${body}`,
        kind: isDir ? 'dir' : 'file',
        target: body.replace(/\/+$/, '') || '.',
      });
    }
  }

  return results;
}

function truncateText(text: string, limit: number, marker: string): { text: string; truncated: boolean } {
  if (text.length <= limit) return { text, truncated: false };
  const keep = Math.max(0, limit - marker.length);
  return { text: `${text.slice(0, keep)}${marker}`, truncated: true };
}

function normalizeRelWorkspacePath(rawTarget: string): string {
  return rawTarget.replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+$/, '');
}

async function resolveSafeWorkspaceTarget(
  workspaceRoot: string,
  rawTarget: string,
): Promise<{ ok: true; realPath: string; relPath: string } | { ok: false; error: string }> {
  const normalized = normalizeRelWorkspacePath(rawTarget);
  if (!normalized || normalized === '.' || normalized === '..') {
    if (normalized === '.') {
      const realRoot = await safeRealpathAsync(workspaceRoot);
      if (!realRoot) return { ok: false, error: 'Workspace root does not exist.' };
      return { ok: true, realPath: realRoot, relPath: '.' };
    }
    return { ok: false, error: `Invalid workspace path "${rawTarget}".` };
  }
  if (hasInvalidPathChars(normalized) || isRelativeEscape(normalized)) {
    return { ok: false, error: `Blocked path outside workspace: "${rawTarget}".` };
  }
  if (hasForbiddenPathSegment(normalized) || isSensitivePreviewFile(normalized)) {
    return { ok: false, error: `Blocked sensitive or protected path: "${rawTarget}".` };
  }
  const realRoot = await safeRealpathAsync(workspaceRoot);
  if (!realRoot) {
    return { ok: false, error: 'Workspace root is unavailable.' };
  }
  const candidate = resolve(realRoot, normalized);
  const realTarget = await safeRealpathAsync(candidate);
  if (!realTarget) {
    return { ok: false, error: `Path not found in workspace: "${normalized}".` };
  }
  if (!isPathInsideRoot(realRoot, realTarget) || isProtectedSystemPath(realTarget)) {
    return { ok: false, error: `Blocked symlink or path outside workspace: "${normalized}".` };
  }
  const relPath = relative(realRoot, realTarget).replace(/\\/g, '/') || '.';
  if (relPath !== '.' && (hasForbiddenPathSegment(relPath) || isSensitivePreviewFile(relPath))) {
    return { ok: false, error: `Blocked sensitive or protected path: "${relPath}".` };
  }
  return { ok: true, realPath: realTarget, relPath };
}

async function resolveDirectoryListing(
  realDir: string,
  relPath: string,
): Promise<{ ok: true; content: string } | { ok: false; error: string }> {
  try {
    const entries = await readdir(realDir, { withFileTypes: true });
    const visible = entries
      .filter((entry) => {
        const name = entry.name;
        if (entry.isDirectory() && IGNORED_TREE_DIRS.has(name)) return false;
        if (hasForbiddenPathSegment(name) || isSensitivePreviewFile(name)) return false;
        return true;
      })
      .sort((a, b) => {
        if (a.isDirectory() !== b.isDirectory()) return a.isDirectory() ? -1 : 1;
        return a.name.localeCompare(b.name);
      });
    const shown = visible.slice(0, MAX_DIR_ENTRIES);
    const lines = shown.map((entry) => `${entry.isDirectory() ? '[dir] ' : '[file] '}${entry.name}${entry.isDirectory() ? '/' : ''}`);
    if (visible.length > MAX_DIR_ENTRIES) {
      lines.push(`... (${visible.length - MAX_DIR_ENTRIES} more entries omitted)`);
    }
    const header = `Directory: ${relPath} (${visible.length} entries)`;
    return { ok: true, content: lines.length > 0 ? `${header}\n${lines.join('\n')}` : `${header}\n(empty)` };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

async function resolveFileOrDirMention(
  mention: ParsedPromptMention,
  workspaceRoot: string,
  perMentionLimit: number,
): Promise<ResolvedMentionItem> {
  const checked = await resolveSafeWorkspaceTarget(workspaceRoot, mention.target);
  if (!checked.ok) {
    return { ...mention, ok: false, error: checked.error };
  }
  try {
    const info = await stat(checked.realPath);
    if (mention.kind === 'dir' || info.isDirectory()) {
      const listed = await resolveDirectoryListing(checked.realPath, checked.relPath);
      return listed.ok
        ? { ...mention, kind: 'dir', target: checked.relPath, ok: true, content: listed.content }
        : { ...mention, kind: 'dir', target: checked.relPath, ok: false, error: listed.error };
    }
    if (!info.isFile()) {
      return { ...mention, ok: false, error: `Unsupported non-file target: "${checked.relPath}".` };
    }
    const maxBytes = Math.min(256 * 1024, perMentionLimit * 4);
    const prefix = await readFilePrefix(checked.realPath, maxBytes);
    if (!prefix) {
      return { ...mention, ok: false, error: `Unable to read file "${checked.relPath}".` };
    }
    const text = decodeUtf8Prefix(prefix.slice, prefix.truncated);
    if (text === null) {
      return { ...mention, ok: false, error: `Binary file skipped: "${checked.relPath}".` };
    }
    return {
      ...mention,
      target: checked.relPath,
      ok: true,
      truncated: prefix.truncated,
      content: prefix.truncated ? `${text}\n...[truncated: file byte limit reached]` : text,
    };
  } catch (err) {
    return { ...mention, ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

async function resolveGitMention(
  mention: ParsedPromptMention,
  workspaceRoot: string,
  gitDiffCollector: typeof collectWorkspaceGitDiff,
): Promise<ResolvedMentionItem> {
  try {
    const diff = await gitDiffCollector(workspaceRoot);
    if (!diff.isGitRepo) {
      return { ...mention, ok: false, error: 'Workspace is not a Git repository.' };
    }
    const branchLabel = diff.branch ? `branch ${diff.branch}` : 'detached HEAD';
    if (diff.files.length === 0) {
      return { ...mention, ok: true, content: `Git working tree is clean (${branchLabel}).` };
    }
    const parts: string[] = [
      `Git working tree (${branchLabel}): ${diff.files.length} changed files (+${diff.totalAdded} / -${diff.totalRemoved})`,
    ];
    for (const file of diff.files) {
      parts.push(`--- ${file.filePath} [${file.status} +${file.added}/-${file.removed}] ---\n${file.patch}`);
    }
    if (diff.truncatedFiles && diff.truncatedFiles > 0) {
      parts.push(`... (${diff.truncatedFiles} additional files omitted)`);
    }
    return { ...mention, ok: true, content: parts.join('\n\n') };
  } catch (err) {
    return { ...mention, ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

function resolveTerminalMention(
  mention: ParsedPromptMention,
  workspaceRoot: string,
  manager: Pick<BackgroundProcessManager, 'listTasks' | 'getLogs'>,
  perMentionLimit: number,
  sessionId?: string,
  scopeKey?: string,
): ResolvedMentionItem {
  if (mention.target !== 'latest') {
    const res = manager.getLogs(mention.target, perMentionLimit, workspaceRoot, sessionId, scopeKey);
    if (!res.ok) return { ...mention, ok: false, error: res.error };
    const header = `Terminal task ${res.task.taskId} (${res.task.status}): ${res.task.command}`;
    return { ...mention, ok: true, content: `${header}\n${res.logs || '(no output yet)'}` };
  }
  const tasks = manager.listTasks(workspaceRoot, sessionId, scopeKey);
  if (tasks.length === 0) {
    return { ...mention, ok: false, error: 'No background terminal tasks found in this workspace.' };
  }
  const sorted = [...tasks].sort((a, b) => {
    if ((a.status === 'running') !== (b.status === 'running')) return a.status === 'running' ? -1 : 1;
    return b.startedAt.localeCompare(a.startedAt);
  });
  const latest = sorted[0]!;
  const res = manager.getLogs(latest.taskId, perMentionLimit, workspaceRoot, sessionId, scopeKey);
  if (!res.ok) return { ...mention, ok: false, error: res.error };
  const header = `Terminal task ${res.task.taskId} (${res.task.status}): ${res.task.command}`;
  return { ...mention, target: res.task.taskId, ok: true, content: `${header}\n${res.logs || '(no output yet)'}` };
}

async function resolveUrlMention(
  mention: ParsedPromptMention,
  perMentionLimit: number,
  params: ResolvePromptMentionsParams,
): Promise<ResolvedMentionItem> {
  const res = await executeSafeWebFetch({
    url: mention.target,
    maxChars: perMentionLimit,
    signal: params.signal,
    fetchImpl: params.fetchImpl,
    dnsLookup: params.dnsLookup,
  });
  if (!res.ok) {
    return { ...mention, ok: false, error: res.error || 'Failed to fetch URL.' };
  }
  const header = res.title ? `URL: ${res.finalUrl || res.url}\nTitle: ${res.title}` : `URL: ${res.finalUrl || res.url}`;
  return {
    ...mention,
    ok: true,
    truncated: res.truncated,
    content: `${header}\n\n${res.content}`,
  };
}

export async function resolvePromptMentions(
  params: ResolvePromptMentionsParams,
): Promise<PromptMentionResolution> {
  const parsed = parsePromptMentions(params.prompt);
  if (parsed.length === 0) {
    return { mentions: [], contextBlock: '', unresolvedNotices: [] };
  }

  const perMentionLimit = Math.max(200, Math.floor(params.maxCharsPerMention ?? MAX_MENTION_CHARS));
  const totalLimit = Math.max(perMentionLimit, Math.floor(params.maxTotalChars ?? MAX_TOTAL_MENTION_CHARS));
  const gitDiffCollector = params.gitDiffCollector ?? collectWorkspaceGitDiff;
  const bgProcessManager = params.bgProcessManager ?? sharedBgProcessManager;

  const rawResolved = await Promise.all(
    parsed.map(async (mention): Promise<ResolvedMentionItem> => {
      if (mention.kind === 'url') {
        return resolveUrlMention(mention, perMentionLimit, params);
      }
      if (!params.hasWorkspace || !params.workspaceRoot) {
        return {
          ...mention,
          ok: false,
          error: `Workspace is not bound for ${mention.raw}.`,
        };
      }
      if (mention.kind === 'git') {
        return resolveGitMention(mention, params.workspaceRoot, gitDiffCollector);
      }
      if (mention.kind === 'terminal') {
        return resolveTerminalMention(
          mention,
          params.workspaceRoot,
          bgProcessManager,
          perMentionLimit,
          params.sessionId,
          params.scopeKey,
        );
      }
      return resolveFileOrDirMention(mention, params.workspaceRoot, perMentionLimit);
    }),
  );

  let remainingTotal = totalLimit;
  const finalMentions: ResolvedMentionItem[] = [];
  const blocks: string[] = [];
  const unresolvedNotices: string[] = [];

  for (const item of rawResolved) {
    if (!item.ok) {
      const reason = item.error || 'Unable to resolve mention.';
      finalMentions.push(item);
      unresolvedNotices.push(`${item.raw}: ${reason}`);
      blocks.push(`<mention type="${item.kind}" target="${item.target}" status="unresolved">\nUnresolved: ${reason}\n</mention>`);
      continue;
    }

    const perMarker = `\n...[truncated at ${perMentionLimit} chars]`;
    const perCapped = truncateText(item.content ?? '', perMentionLimit, perMarker);
    let body = perCapped.text;
    let truncated = Boolean(item.truncated || perCapped.truncated);

    if (remainingTotal <= 0) {
      const reason = `Total mention context budget (${totalLimit} chars) reached.`;
      finalMentions.push({ ...item, ok: false, truncated: true, error: reason, content: undefined });
      unresolvedNotices.push(`${item.raw}: ${reason}`);
      blocks.push(`<mention type="${item.kind}" target="${item.target}" status="unresolved">\nUnresolved: ${reason}\n</mention>`);
      continue;
    }

    if (body.length > remainingTotal) {
      const totalMarker = `\n...[truncated: total mention budget ${totalLimit} chars reached]`;
      const totalCapped = truncateText(body, remainingTotal, totalMarker);
      body = totalCapped.text;
      truncated = true;
    }
    remainingTotal = Math.max(0, remainingTotal - body.length);
    finalMentions.push({ ...item, truncated, content: body });
    blocks.push(
      `<mention type="${item.kind}" target="${item.target}"${truncated ? ' truncated="true"' : ''}>\n${body}\n</mention>`,
    );
  }

  return {
    mentions: finalMentions,
    contextBlock: `<attached_context_mentions>\n${blocks.join('\n\n')}\n</attached_context_mentions>`,
    unresolvedNotices,
  };
}
