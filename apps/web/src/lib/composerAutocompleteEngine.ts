/**
 * Osmat — Pure `/` Slash Command & `@file` Workspace Autocomplete Engine (`composerAutocompleteEngine.ts`).
 * Hosts deterministic matching, draft/cursor helpers, workspace file cache controller, and slash capability gating.
 * Author: Tanner
 */
import type { ModelDescriptor, SkillDocument, SlashCommandDocument, WorkspaceTreeFileItem } from '@osmat/protocol';
import { BUILTIN_SLASH_COMMAND_IDS } from '@osmat/harness/slash-commands';
import type { NativeSlashCommand } from './agentSlashCommands';
import {
  buildTypedArgumentMentionItem,
  formatWorkspaceMentionItem,
  getEnabledMentionProviders,
  hasAnyMentionCapability,
  parseTypedMentionPrefix,
  providerToAutocompleteItem,
  resolveMentionCapabilities,
  type ComposerMentionCapabilities,
  type MentionProviderId,
} from './composerMentionProviders';
import type { OsmatProductStore } from '../types/product';

export type ComposerAutocompleteMode = 'slash' | 'file' | 'mention';

export interface ComposerAutocompleteItem {
  id: string;
  mode: ComposerAutocompleteMode;
  label: string;
  description: string;
  badge?: string;
  icon?: MentionProviderId;
  action?: 'compact' | 'new_session' | 'open_review' | 'focus_tree' | 'open_fork' | 'insert_text';
  insertText?: string;
}

export interface ComposerAutocompleteMatch {
  mode: ComposerAutocompleteMode;
  tokenStart: number;
  tokenEnd: number;
  query: string;
  items: ComposerAutocompleteItem[];
}

export function hasAvailableSlashCommands(params: {
  agentId?: string;
  codexGoal?: boolean;
  nativeCommands?: ReadonlyArray<NativeSlashCommand>;
  customCommands?: ReadonlyArray<SlashCommandDocument>;
  disableFileMention?: boolean;
  mentionCapabilities?: ComposerMentionCapabilities;
}): boolean {
  const { agentId, codexGoal, nativeCommands, customCommands, disableFileMention = false, mentionCapabilities } = params;
  const caps = resolveMentionCapabilities({ mentionCapabilities, disableFileMention });
  const localOsmat = caps.workspaceFiles && (!agentId || agentId === 'osmat');
  if (localOsmat) return true;
  if (codexGoal) return true;
  if (customCommands && customCommands.length > 0) return true;
  return Boolean(nativeCommands?.some((cmd) => cmd.name.trim().length > 0));
}

function fuzzyScore(candidate: string, query: string): number {
  if (!query) return 100;
  const lower = candidate.toLowerCase();
  const q = query.toLowerCase();
  if (lower === q) return 1000;
  const slashIdx = lower.lastIndexOf('/');
  const base = slashIdx >= 0 ? lower.slice(slashIdx + 1) : lower;
  if (base.startsWith(q)) return 800 - base.length;
  if (lower.startsWith(q)) return 650 - lower.length;
  const idx = lower.indexOf(q);
  if (idx >= 0) return 500 - idx - lower.length * 0.1;
  let qi = 0;
  for (let i = 0; i < lower.length && qi < q.length; i += 1) {
    if (lower[i] === q[qi]) qi += 1;
  }
  return qi === q.length ? 200 - lower.length * 0.2 : -1;
}

export interface ActiveAtToken {
  tokenStart: number;
  query: string;
  quoted: boolean;
  typedQuoted?: boolean;
}

function isWhitespaceChar(text: string, index: number): boolean {
  const ch = text.charCodeAt(index);
  return ch === 32 || (ch >= 9 && ch <= 13) || (ch >= 0x80 && /\s/.test(text[index]!));
}

export function extractActiveAtToken(beforeCursor: string): ActiveAtToken | null {
  const lineStart = Math.max(beforeCursor.lastIndexOf('\n'), beforeCursor.lastIndexOf('\r')) + 1;
  let i = lineStart;
  while (i < beforeCursor.length) {
    if (beforeCursor.charCodeAt(i) === 64 && (i === lineStart || isWhitespaceChar(beforeCursor, i - 1))) {
      if (beforeCursor.charCodeAt(i + 1) === 34) {
        const closeQuote = beforeCursor.indexOf('"', i + 2);
        if (closeQuote === -1) {
          return {
            tokenStart: i,
            query: beforeCursor.slice(i + 2),
            quoted: true,
          };
        }
        i = closeQuote + 1;
        continue;
      }
      const typedQuoteMatch = /^(file|dir):"/i.exec(beforeCursor.slice(i + 1));
      if (typedQuoteMatch) {
        const quoteIdx = i + typedQuoteMatch[0].length;
        const closeQuote = beforeCursor.indexOf('"', quoteIdx + 1);
        if (closeQuote === -1) {
          return {
            tokenStart: i,
            query: beforeCursor.slice(i + 1),
            quoted: true,
            typedQuoted: true,
          };
        }
        i = closeQuote + 1;
        continue;
      }
      let end = i + 1;
      let hasInvalidAt = false;
      while (end < beforeCursor.length && !isWhitespaceChar(beforeCursor, end)) {
        if (beforeCursor.charCodeAt(end) === 64) hasInvalidAt = true;
        end += 1;
      }
      if (end === beforeCursor.length) {
        return hasInvalidAt
          ? null
          : {
              tokenStart: i,
              query: beforeCursor.slice(i + 1),
              quoted: false,
            };
      }
      i = end;
      continue;
    }
    i += 1;
  }
  return null;
}

function findTokenEnd(text: string, cursor: number, quoted = false): number {
  let end = cursor;
  if (quoted) {
    while (end < text.length) {
      const ch = text.charCodeAt(end);
      if (ch === 10 || ch === 13) break;
      if (ch === 34) return end + 1;
      end += 1;
    }
    return end;
  }
  while (end < text.length) {
    if (isWhitespaceChar(text, end)) break;
    end += 1;
  }
  return end;
}

export function resolveComposerAutocomplete(params: {
  text: string;
  cursorIndex?: number;
  skills: ReadonlyArray<SkillDocument>;
  workspaceFiles: ReadonlyArray<WorkspaceTreeFileItem>;
  models?: ReadonlyArray<ModelDescriptor>;
  isEn: boolean;
  agentId?: string;
  codexGoal?: boolean;
  nativeCommands?: ReadonlyArray<NativeSlashCommand>;
  customCommands?: ReadonlyArray<SlashCommandDocument>;
  disableFileMention?: boolean;
  mentionCapabilities?: ComposerMentionCapabilities;
}): ComposerAutocompleteMatch | null {
  const {
    text, skills, workspaceFiles, models = [], isEn, agentId, codexGoal, nativeCommands, customCommands,
    disableFileMention = false, mentionCapabilities,
  } = params;
  const cursor = typeof params.cursorIndex === 'number' ? Math.max(0, Math.min(text.length, params.cursorIndex)) : text.length;
  const beforeCursor = text.slice(0, cursor);
  const caps = resolveMentionCapabilities({ mentionCapabilities, disableFileMention });
  const localOsmat = caps.workspaceFiles && (!agentId || agentId === 'osmat');

  // 1. Slash command mode: leading `/...` on the first line before any whitespace.
  const slashMatch = /^\/([^\s]*)$/.exec(beforeCursor);
  if (slashMatch) {
    const query = (slashMatch[1] ?? '').trim().toLowerCase();
    const rawRemoteCommands: NativeSlashCommand[] = [
      ...(codexGoal ? [{
        name: 'goal',
        description: isEn ? 'View or set a goal. Use pause, resume, edit or clear to manage it.'
          : '查看或设置任务目标，可暂停、恢复、编辑或清除',
      }] : []),
      ...(nativeCommands ?? []),
    ];
    const seenRemoteCommands = new Set<string>();
    const remoteCommands = rawRemoteCommands.filter((cmd) => {
      const key = cmd.name.trim().toLowerCase();
      if (!key || seenRemoteCommands.has(key)) return false;
      seenRemoteCommands.add(key);
      return true;
    });
    const builtins: ComposerAutocompleteItem[] =
      !localOsmat
        ? remoteCommands.map((cmd) => ({
            id: `native:${cmd.name}`,
            mode: 'slash' as const,
            label: `/${cmd.name}`,
            description: cmd.description,
            badge: isEn ? 'Native' : '原生',
            action: 'insert_text' as const,
            insertText: `/${cmd.name} `,
          }))
        : [
            {
              id: 'cmd:compact',
              mode: 'slash',
              label: '/compact',
              description: isEn ? 'Compact conversation context (optional focus prompt)' : '立即压缩上下文（可在后面追加保留重点）',
              badge: isEn ? 'Context' : '上下文',
              action: 'compact',
              insertText: '/compact ',
            },
            {
              id: 'cmd:fork',
              mode: 'slash',
              label: '/fork',
              description: isEn ? 'Fork the current session or branch before a prior turn' : '分支当前会话或从任意历史轮次之前派生新会话',
              badge: isEn ? 'Branch' : '分支',
              action: 'open_fork',
            },
            {
              id: 'cmd:new',
              mode: 'slash',
              label: '/new',
              description: isEn ? 'Start a fresh conversation' : '新建空白对话',
              badge: isEn ? 'Session' : '会话',
              action: 'new_session',
            },
            {
              id: 'cmd:review',
              mode: 'slash',
              label: '/review',
              description: isEn ? 'Open file change checkpoints & rollback panel' : '打开文件变更检查点与回滚面板',
              badge: isEn ? 'Diff' : '变更',
              action: 'open_review',
            },
            {
              id: 'cmd:tree',
              mode: 'slash',
              label: '/tree',
              description: isEn ? 'Inspect or switch conversation sibling branches' : '查看并切换当前对话的历史分支',
              badge: isEn ? 'Branch' : '分支',
              action: 'focus_tree',
            },
          ];

    const customCommandItems: ComposerAutocompleteItem[] = (customCommands ?? [])
      .filter((cmd) => {
        const key = cmd.id.trim().toLowerCase();
        return Boolean(key) && !BUILTIN_SLASH_COMMAND_IDS.has(key) && (localOsmat || !seenRemoteCommands.has(key));
      })
      .map((cmd) => ({
        id: `cmd-custom:${cmd.id}`,
        mode: 'slash' as const,
        label: `/${cmd.id}`,
        description: cmd.description || (isEn ? 'Custom Markdown slash command' : '自定义 Markdown 斜杠命令'),
        badge: cmd.scope === 'project' ? (isEn ? 'Project' : '项目') : (isEn ? 'Global' : '全局'),
        action: 'insert_text' as const,
        insertText: `/${cmd.id} `,
      }));

    const skillItems: ComposerAutocompleteItem[] = (localOsmat ? skills : [])
      .filter((s) => s.enabled)
      .map((s) => ({
        id: `skill:${s.id}`,
        mode: 'slash' as const,
        label: `/${s.id}`,
        description: s.summary || s.name,
        badge: isEn ? 'Skill' : '技能',
        action: 'insert_text' as const,
        insertText: `[Skill: ${s.name}] `,
      }));

    const all = [...builtins, ...customCommandItems, ...skillItems];
    const scored = all
      .map((item, orderIdx) => {
        const key = `${item.label.slice(1)} ${item.description}`;
        const score = query
          ? Math.max(fuzzyScore(item.label.slice(1), query), fuzzyScore(key, query) - 120)
          : 500 - orderIdx;
        return { item, score };
      })
      .filter((x) => x.score > 0)
      .sort((a, b) => b.score - a.score)
      .slice(0, 10)
      .map((x) => x.item);

    if (scored.length === 0) return null;
    return { mode: 'slash', tokenStart: 0, tokenEnd: findTokenEnd(text, cursor), query, items: scored };
  }

  // 2. Unified `@` mention providers & workspace file/dir fuzzy autocomplete.
  if (!hasAnyMentionCapability(caps)) return null;
  const atToken = extractActiveAtToken(beforeCursor);
  if (atToken) {
    const { query, tokenStart, quoted } = atToken;
    const tokenEnd = findTokenEnd(text, cursor, quoted);
    const enabledProviders = getEnabledMentionProviders(caps);

    const scoreWorkspaceEntries = (
      pathQuery: string,
      opts: { filter?: 'file' | 'dir'; prefix?: 'file' | 'dir'; limit: number },
    ): ComposerAutocompleteItem[] => {
      if (!caps.workspaceFiles) return [];
      const trailingSlash = pathQuery.endsWith('/');
      const queryLower = trailingSlash ? pathQuery.toLowerCase() : '';
      const matched: Array<{ item: WorkspaceTreeFileItem; score: number }> = [];
      for (let i = 0; i < workspaceFiles.length; i += 1) {
        const f = workspaceFiles[i]!;
        if (opts.filter === 'file' && f.isDir) continue;
        if (opts.filter === 'dir' && !f.isDir) continue;
        const candidate = f.isDir ? (f.path.endsWith('/') ? f.path : `${f.path}/`) : f.path;
        if (trailingSlash && f.isDir && candidate.toLowerCase() === queryLower) continue;
        const baseScore = fuzzyScore(candidate, pathQuery);
        if (baseScore > 0) matched.push({ item: f, score: baseScore + (f.isDir ? 0 : 10) });
      }
      return matched
        .sort((a, b) => b.score - a.score)
        .slice(0, opts.limit)
        .map(({ item }) => formatWorkspaceMentionItem(item, { isEn, quoted, prefix: opts.prefix }));
    };

    // 2a. Typed provider prefixes: `@url:<arg>`, `@terminal:<arg>`, `@file:<path>`, `@dir:<path>`
    const typed = !quoted || atToken.typedQuoted ? parseTypedMentionPrefix(query) : null;
    if (typed) {
      if (typed.provider === 'model') {
        if (!caps.models) return null;
        const arg = typed.argument.trim();
        const items: ComposerAutocompleteItem[] = models
          .map((m, idx) => {
            const score = arg
              ? Math.max(fuzzyScore(m.id, arg), fuzzyScore(m.displayName || m.id, arg))
              : 500 - idx;
            return { m, score };
          })
          .filter((x) => x.score > 0)
          .sort((a, b) => b.score - a.score)
          .slice(0, 8)
          .map(({ m }) => ({
            id: `mention:model:${m.id}`,
            mode: 'mention' as const,
            label: `@model:${m.id}`,
            description: m.displayName || m.id,
            badge: m.provider,
            icon: 'model' as const,
            action: 'insert_text' as const,
            insertText: `@model:${m.id} `,
          }));
        if (items.length === 0) return null;
        return { mode: 'mention', tokenStart, tokenEnd, query, items };
      }
      if (typed.provider === 'url') {
        if (!caps.url) return null;
        return {
          mode: 'mention',
          tokenStart,
          tokenEnd,
          query,
          items: [buildTypedArgumentMentionItem('url', typed.argument, isEn)],
        };
      }
      if (typed.provider === 'terminal') {
        if (!caps.terminal) return null;
        return {
          mode: 'mention',
          tokenStart,
          tokenEnd,
          query,
          items: [buildTypedArgumentMentionItem('terminal', typed.argument, isEn)],
        };
      }
      if (typed.provider === 'file' || typed.provider === 'dir') {
        if (!caps.workspaceFiles) return null;
        const items = scoreWorkspaceEntries(typed.argument, {
          filter: typed.provider,
          prefix: typed.provider,
          limit: 8,
        });
        if (items.length === 0) return null;
        return { mode: 'mention', tokenStart, tokenEnd, query, items };
      }
    }

    // 2b. Bare `@` shows enabled top-level providers first, then workspace files/dirs.
    if (!quoted && query === '') {
      const providerItems = enabledProviders.map((p) => providerToAutocompleteItem(p, isEn));
      const fileItems = scoreWorkspaceEntries('', { limit: Math.max(0, 8 - providerItems.length) });
      const combined = [...providerItems, ...fileItems];
      if (combined.length === 0) return null;
      return { mode: 'mention', tokenStart, tokenEnd, query, items: combined };
    }

    // 2c. Non-empty query: match providers (when unquoted & no `/`) and workspace files.
    const matchedProviders: ComposerAutocompleteItem[] = !quoted && !query.includes('/')
      ? enabledProviders
          .map((p, idx) => {
            const score = fuzzyScore(p.id, query);
            return { p, score: score > 0 ? score + (10 - idx) : -1 };
          })
          .filter((x) => x.score > 0)
          .sort((a, b) => b.score - a.score)
          .map(({ p }) => providerToAutocompleteItem(p, isEn))
      : [];

    const fileItems = scoreWorkspaceEntries(query, { limit: Math.max(1, 8 - matchedProviders.length) });
    const combined = [...matchedProviders, ...fileItems].slice(0, 8);
    if (combined.length === 0) return null;
    const mode: ComposerAutocompleteMode = matchedProviders.length > 0 ? 'mention' : 'file';
    return { mode, tokenStart, tokenEnd, query, items: combined };
  }

  return null;
}

export function applyAutocompleteSelectionWithCursor(
  text: string,
  match: ComposerAutocompleteMatch,
  item: ComposerAutocompleteItem,
): { nextText: string; nextCursor: number } {
  const replacement = item.insertText ?? `${item.label} `;
  const afterStart = replacement.endsWith(' ') && text[match.tokenEnd] === ' '
    ? match.tokenEnd + 1
    : match.tokenEnd;
  const nextText = `${text.slice(0, match.tokenStart)}${replacement}${text.slice(afterStart)}`;
  return { nextText, nextCursor: match.tokenStart + replacement.length };
}

export function computeAcceptedSlashDismissKey(nextText: string, nextCursor: number): string | null {
  const before = nextText.slice(0, Math.max(0, Math.min(nextText.length, nextCursor)));
  const m = /^\/([^\s]*)$/.exec(before);
  return m ? `slash:0:${(m[1] ?? '').trim().toLowerCase()}` : null;
}

export function computeOpenSlashDraft(draft: string): { nextText: string; nextCursor: number } {
  const trimmedStart = draft.trimStart();
  if (!trimmedStart) return { nextText: '/', nextCursor: 1 };
  if (trimmedStart.startsWith('/')) {
    const wsIdx = trimmedStart.search(/\s/);
    return {
      nextText: trimmedStart,
      nextCursor: wsIdx >= 0 ? wsIdx : trimmedStart.length,
    };
  }
  return { nextText: `/ ${trimmedStart}`, nextCursor: 1 };
}

export function applyAutocompleteSelectionToText(
  text: string,
  match: ComposerAutocompleteMatch,
  item: ComposerAutocompleteItem,
): string {
  return applyAutocompleteSelectionWithCursor(text, match, item).nextText;
}

export interface WorkspaceFilesState {
  path: string;
  files: WorkspaceTreeFileItem[];
}

export interface WorkspaceFilesCacheController {
  getFiles(workspacePath: string): WorkspaceTreeFileItem[];
  resetForWorkspace(workspacePath: string): void;
  ensureLoaded(params: {
    workspacePath: string;
    cacheKey: string;
    activeAtQuery: string;
    listWorkspaceTree: OsmatProductStore['listWorkspaceTree'];
  }): Promise<void>;
}

function mergeWorkspaceFilesByPath(
  primary: WorkspaceTreeFileItem[],
  secondary: WorkspaceTreeFileItem[],
): WorkspaceTreeFileItem[] {
  if (secondary.length === 0) return primary;
  if (primary.length === 0) return secondary;
  const seen = new Set(primary.map((item) => item.path));
  const extra = secondary.filter((item) => !seen.has(item.path));
  return extra.length > 0 ? [...primary, ...extra] : primary;
}

export function createWorkspaceFilesCacheController(
  initialPath: string,
  onChange: (next: WorkspaceFilesState) => void,
): WorkspaceFilesCacheController {
  let state: WorkspaceFilesState = { path: initialPath, files: [] };
  let activeWorkspacePath = initialPath;
  let activeCacheKey: string | null = null;
  let workspaceEpoch = 0;
  let rootReqSeq = 0;
  let subDirReqSeq = 0;
  let loadedCacheKey = '';
  let inFlightRootKey = '';
  const fetchedSubDirs = new Set<string>();
  const failedSubDirs = new Set<string>();
  const subDirSeqs = new Map<string, number>();
  const subDirEntries = new Map<string, WorkspaceTreeFileItem[]>();

  const setState = (next: WorkspaceFilesState) => {
    state = next;
    onChange(next);
  };

  const resetTracking = (nextWorkspacePath: string) => {
    workspaceEpoch += 1;
    activeWorkspacePath = nextWorkspacePath;
    activeCacheKey = null;
    loadedCacheKey = '';
    inFlightRootKey = '';
    fetchedSubDirs.clear();
    failedSubDirs.clear();
    subDirSeqs.clear();
    subDirEntries.clear();
  };

  return {
    getFiles(workspacePath: string) {
      return state.path === workspacePath ? state.files : [];
    },
    resetForWorkspace(workspacePath: string) {
      resetTracking(workspacePath);
      setState({ path: workspacePath, files: [] });
    },
    async ensureLoaded({ workspacePath, cacheKey, activeAtQuery, listWorkspaceTree }) {
      if (!workspacePath) {
        resetTracking('');
        if (state.files.length > 0 || state.path !== '') setState({ path: '', files: [] });
        return;
      }
      if (activeWorkspacePath !== workspacePath || activeCacheKey !== cacheKey) {
        resetTracking(workspacePath);
        activeCacheKey = cacheKey;
        if (state.path !== workspacePath || state.files.length > 0) setState({ path: workspacePath, files: [] });
      }
      const epoch = workspaceEpoch;
      const tasks: Promise<void>[] = [];

      if (loadedCacheKey !== cacheKey && inFlightRootKey !== cacheKey) {
        inFlightRootKey = cacheKey;
        fetchedSubDirs.clear();
        failedSubDirs.clear();
        subDirSeqs.clear();
        subDirEntries.clear();
        const rootSeq = ++rootReqSeq;
        tasks.push(
          (async () => {
            try {
              const files = await listWorkspaceTree('', { recursive: true, workspacePath, throwOnError: true });
              if (epoch !== workspaceEpoch || rootSeq !== rootReqSeq) return;
              if (inFlightRootKey === cacheKey) inFlightRootKey = '';
              if (!Array.isArray(files)) return;
              loadedCacheKey = cacheKey;
              const merged = mergeWorkspaceFilesByPath(files, [...subDirEntries.values()].flat());
              setState({ path: workspacePath, files: merged });
            } catch {
              if (epoch === workspaceEpoch && rootSeq === rootReqSeq && inFlightRootKey === cacheKey) {
                inFlightRootKey = '';
              }
            }
          })(),
        );
      }

      const slashIdx = activeAtQuery.lastIndexOf('/');
      if (slashIdx > 0) {
        const subDir = activeAtQuery.slice(0, slashIdx).replace(/^\/+/, '');
        const currentFiles = state.path === workspacePath ? state.files : [];
        if (
          subDir
          && !fetchedSubDirs.has(subDir)
          && !failedSubDirs.has(subDir)
          && !currentFiles.some((f) => f.path.startsWith(`${subDir}/`))
        ) {
          fetchedSubDirs.add(subDir);
          const subSeq = ++subDirReqSeq;
          subDirSeqs.set(subDir, subSeq);
          tasks.push(
            (async () => {
              try {
                const more = await listWorkspaceTree(subDir, { recursive: false, workspacePath, throwOnError: true });
                if (epoch !== workspaceEpoch || subDirSeqs.get(subDir) !== subSeq || !Array.isArray(more) || more.length === 0) return;
                subDirEntries.set(subDir, more);
                const base = state.path === workspacePath ? state.files : [];
                const merged = mergeWorkspaceFilesByPath(base, more);
                if (merged !== base || state.path !== workspacePath) {
                  setState({ path: workspacePath, files: merged });
                }
              } catch {
                if (epoch === workspaceEpoch && subDirSeqs.get(subDir) === subSeq) {
                  failedSubDirs.add(subDir);
                }
              }
            })(),
          );
        }
      }

      if (tasks.length > 0) {
        await Promise.all(tasks);
      }
    },
  };
}
