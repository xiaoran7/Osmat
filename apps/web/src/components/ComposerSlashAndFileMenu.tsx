/**
 * Osmat v2.6.5 — Keyboard-Driven `/` Slash Command & `@file` Workspace Autocomplete (`ComposerSlashAndFileMenu.tsx`).
 * Pure matcher exported for deterministic unit testing; zero native colorful Emoji; weights 400/500/600.
 * Author: Tanner
 */
import { memo, useCallback, useEffect, useId, useMemo, useRef, useState, type MutableRefObject } from 'react';
import type { SkillDocument, WorkspaceTreeFileItem } from '@osmat/protocol';
import type { NativeSlashCommand } from '../lib/agentSlashCommands';
import { formatRemoteAgentDisplayName } from '../lib/agenthubWorkspaceFormat';
import type { OsmatProductStore } from '../types/product';

export type ComposerAutocompleteMode = 'slash' | 'file';

export interface ComposerAutocompleteItem {
  id: string;
  mode: ComposerAutocompleteMode;
  label: string;
  description: string;
  badge?: string;
  action?: 'compact' | 'new_session' | 'open_review' | 'focus_tree' | 'insert_text';
  insertText?: string;
}

export interface ComposerAutocompleteMatch {
  mode: ComposerAutocompleteMode;
  tokenStart: number;
  tokenEnd: number;
  query: string;
  items: ComposerAutocompleteItem[];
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

function findTokenEnd(text: string, cursor: number): number {
  let end = cursor;
  while (end < text.length) {
    const ch = text.charCodeAt(end);
    if (ch === 32 || (ch >= 9 && ch <= 13) || (ch >= 0x80 && /\s/.test(text[end]!))) break;
    end += 1;
  }
  return end;
}

export function resolveComposerAutocomplete(params: {
  text: string;
  cursorIndex?: number;
  skills: ReadonlyArray<SkillDocument>;
  workspaceFiles: ReadonlyArray<WorkspaceTreeFileItem>;
  isEn: boolean;
  agentId?: string;
  codexGoal?: boolean;
  nativeCommands?: ReadonlyArray<NativeSlashCommand>;
  disableFileMention?: boolean;
}): ComposerAutocompleteMatch | null {
  const { text, skills, workspaceFiles, isEn, agentId, codexGoal, nativeCommands, disableFileMention = false } = params;
  const cursor = typeof params.cursorIndex === 'number' ? Math.max(0, Math.min(text.length, params.cursorIndex)) : text.length;
  const beforeCursor = text.slice(0, cursor);
  const localOsmat = !disableFileMention && (!agentId || agentId === 'osmat');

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

    const all = [...builtins, ...skillItems];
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

  // 2. `@file` fuzzy workspace path & directory mention anywhere after start-of-string or whitespace.
  if (disableFileMention) return null;
  const atMatch = /(^|\s)@([^\s@]*)$/.exec(beforeCursor);
  if (atMatch) {
    const query = atMatch[2] ?? '';
    const leadingLen = atMatch[1]?.length ?? 0;
    const tokenStart = atMatch.index + leadingLen;
    const matched: Array<{ item: WorkspaceTreeFileItem; score: number }> = [];
    for (let i = 0; i < workspaceFiles.length; i += 1) {
      const f = workspaceFiles[i]!;
      const candidate = f.isDir ? `${f.path}/` : f.path;
      const baseScore = fuzzyScore(candidate, query);
      if (baseScore > 0) matched.push({ item: f, score: baseScore + (f.isDir ? 0 : 10) });
    }
    const scored = matched
      .sort((a, b) => b.score - a.score)
      .slice(0, 8)
      .map<ComposerAutocompleteItem>(({ item }) => ({
        id: `${item.isDir ? 'dir' : 'file'}:${item.path}`,
        mode: 'file',
        label: item.isDir ? `@${item.path}/` : `@${item.path}`,
        description: item.name,
        badge: item.isDir ? (isEn ? 'Dir' : '目录') : (isEn ? 'File' : '文件'),
        action: 'insert_text',
        insertText: item.isDir ? `@${item.path}/` : `@${item.path} `,
      }));

    if (scored.length === 0) return null;
    return { mode: 'file', tokenStart, tokenEnd: findTokenEnd(text, cursor), query, items: scored };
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
  if (trimmedStart.startsWith('/')) {
    const wsIdx = trimmedStart.search(/\s/);
    return {
      nextText: trimmedStart,
      nextCursor: wsIdx >= 0 ? wsIdx : trimmedStart.length,
    };
  }
  return { nextText: `/${draft}`, nextCursor: 1 };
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
  let workspaceEpoch = 0;
  let rootReqSeq = 0;
  let loadedCacheKey = '';
  let inFlightRootKey = '';
  const fetchedSubDirs = new Set<string>();
  const subDirSeqs = new Map<string, number>();

  const setState = (next: WorkspaceFilesState) => {
    state = next;
    onChange(next);
  };

  const resetTracking = (nextWorkspacePath: string) => {
    workspaceEpoch += 1;
    activeWorkspacePath = nextWorkspacePath;
    loadedCacheKey = '';
    inFlightRootKey = '';
    fetchedSubDirs.clear();
    subDirSeqs.clear();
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
      if (activeWorkspacePath !== workspacePath) {
        resetTracking(workspacePath);
      }
      const epoch = workspaceEpoch;
      const tasks: Promise<void>[] = [];

      if (loadedCacheKey !== cacheKey && inFlightRootKey !== cacheKey) {
        inFlightRootKey = cacheKey;
        fetchedSubDirs.clear();
        subDirSeqs.clear();
        const rootSeq = ++rootReqSeq;
        tasks.push(
          (async () => {
            try {
              const files = await listWorkspaceTree('', { recursive: true, workspacePath, throwOnError: true });
              if (epoch !== workspaceEpoch || rootSeq !== rootReqSeq) return;
              if (inFlightRootKey === cacheKey) inFlightRootKey = '';
              if (!Array.isArray(files)) return;
              loadedCacheKey = cacheKey;
              const existing = state.path === workspacePath ? state.files : [];
              setState({ path: workspacePath, files: mergeWorkspaceFilesByPath(files, existing) });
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
        if (subDir && !fetchedSubDirs.has(subDir) && !currentFiles.some((f) => f.path.startsWith(`${subDir}/`))) {
          fetchedSubDirs.add(subDir);
          const subSeq = (subDirSeqs.get(subDir) ?? 0) + 1;
          subDirSeqs.set(subDir, subSeq);
          tasks.push(
            (async () => {
              try {
                const more = await listWorkspaceTree(subDir, { recursive: false, workspacePath, throwOnError: true });
                if (epoch !== workspaceEpoch || subDirSeqs.get(subDir) !== subSeq || !Array.isArray(more) || more.length === 0) return;
                const base = state.path === workspacePath ? state.files : [];
                const merged = mergeWorkspaceFilesByPath(base, more);
                if (merged !== base || state.path !== workspacePath) {
                  setState({ path: workspacePath, files: merged });
                }
              } catch {
                if (epoch === workspaceEpoch && subDirSeqs.get(subDir) === subSeq) {
                  fetchedSubDirs.delete(subDir);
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

export function useComposerAutocompleteController(params: {
  composerText: string;
  composerTextRef: MutableRefObject<string>;
  textareaRef: MutableRefObject<HTMLTextAreaElement | null>;
  draftScopeKey: string;
  currentWsPath: string;
  disabled: boolean;
  agentId?: string;
  codexGoal?: boolean;
  disableFileMention?: boolean;
  isCurrentSessionRunning: boolean;
  store: Pick<OsmatProductStore, 'skills' | 'checkpoints' | 'listWorkspaceTree' | 'setComposerText' | 'openWelcome' | 'openContextSidebar' | 'pushToast' | 'sendPrompt'> & Partial<Pick<OsmatProductStore, 'connectionMode'>>;
  isEn: boolean;
  writeDraft: (scope: string, text: string) => void;
}) {
  const {
    composerText, composerTextRef, textareaRef, draftScopeKey, currentWsPath,
    disabled, agentId, codexGoal, disableFileMention = false, isCurrentSessionRunning, store, isEn, writeDraft,
  } = params;
  const [cursorIndex, setCursorIndex] = useState<number>(composerText.length);
  const [acIndex, setAcIndex] = useState<number>(0);
  const [dismissedTokenKey, setDismissedTokenKey] = useState<string | null>(null);
  const [wsFilesState, setWsFilesState] = useState<WorkspaceFilesState>(() => ({ path: currentWsPath, files: [] }));
  const wsFilesCache = wsFilesState.path === currentWsPath ? wsFilesState.files : [];
  const wsCacheRef = useRef<WorkspaceFilesCacheController | null>(null);
  if (!wsCacheRef.current) {
    wsCacheRef.current = createWorkspaceFilesCacheController(currentWsPath, setWsFilesState);
  }
  const prevWsPathRef = useRef<string>(currentWsPath);
  const prevScopeAgentRef = useRef<string>(`${draftScopeKey}\0${agentId ?? ''}`);

  useEffect(() => {
    if (prevWsPathRef.current === currentWsPath) return;
    prevWsPathRef.current = currentWsPath;
    wsCacheRef.current?.resetForWorkspace(currentWsPath);
    setAcIndex(0);
    setDismissedTokenKey(null);
  }, [currentWsPath]);

  useEffect(() => {
    const nextKey = `${draftScopeKey}\0${agentId ?? ''}`;
    if (prevScopeAgentRef.current === nextKey) return;
    prevScopeAgentRef.current = nextKey;
    setCursorIndex(composerTextRef.current.length);
    setAcIndex(0);
    setDismissedTokenKey(null);
  }, [draftScopeKey, agentId, composerTextRef]);

  const syncCursorFromTextarea = useCallback((el?: HTMLTextAreaElement | null) => {
    const target = el ?? textareaRef.current;
    if (!target) return;
    const pos = typeof target.selectionStart === 'number' ? target.selectionStart : target.value.length;
    setCursorIndex(pos);
  }, [textareaRef]);

  const effectiveCursor = Math.max(0, Math.min(composerText.length, cursorIndex));
  const rawMatch = useMemo(
    () => (disabled ? null : resolveComposerAutocomplete({
      text: composerText,
      cursorIndex: effectiveCursor,
      skills: store.skills ?? [],
      workspaceFiles: wsFilesCache,
      isEn,
      agentId,
      codexGoal,
      disableFileMention,
    })),
    [disabled, composerText, effectiveCursor, store.skills, wsFilesCache, isEn, agentId, codexGoal, disableFileMention],
  );
  const activeAtQuery = useMemo(() => {
    if (disabled || disableFileMention) return null;
    const m = /(^|\s)@([^\s@]*)$/.exec(composerText.slice(0, effectiveCursor));
    return m ? (m[2] ?? '') : null;
  }, [disabled, disableFileMention, composerText, effectiveCursor]);

  const cacheKey = `${currentWsPath}|${store.connectionMode ?? ''}|${store.checkpoints?.length ?? 0}`;
  useEffect(() => {
    if (disabled || activeAtQuery === null) return;
    void wsCacheRef.current?.ensureLoaded({
      workspacePath: currentWsPath,
      cacheKey,
      activeAtQuery,
      listWorkspaceTree: store.listWorkspaceTree,
    });
  }, [disabled, activeAtQuery, currentWsPath, cacheKey, store.listWorkspaceTree]);

  const currentTokenKey = rawMatch ? `${rawMatch.mode}:${rawMatch.tokenStart}:${rawMatch.query}` : null;
  useEffect(() => {
    if (dismissedTokenKey && currentTokenKey !== dismissedTokenKey) {
      setDismissedTokenKey(null);
    }
  }, [currentTokenKey, dismissedTokenKey]);

  const acMatch = currentTokenKey && currentTokenKey === dismissedTokenKey ? null : rawMatch;

  const dismissAutocomplete = useCallback(() => {
    if (currentTokenKey) setDismissedTokenKey(currentTokenKey);
  }, [currentTokenKey]);

  const applyAutocompleteItem = useCallback((item: ComposerAutocompleteItem, viaKey: 'Enter' | 'Tab' | 'Click' = 'Click') => {
    setAcIndex(0);
    setDismissedTokenKey(null);
    const clearAndReset = () => {
      composerTextRef.current = '';
      writeDraft(draftScopeKey, '');
      store.setComposerText('');
      setCursorIndex(0);
    };
    if (item.action === 'compact' && viaKey === 'Enter' && !isCurrentSessionRunning) {
      clearAndReset();
      void store.sendPrompt('/compact');
      return;
    }
    if (item.action === 'new_session') {
      clearAndReset();
      store.openWelcome();
      return;
    }
    if (item.action === 'open_review') {
      clearAndReset();
      store.openContextSidebar('review');
      return;
    }
    if (item.action === 'focus_tree') {
      clearAndReset();
      store.pushToast(isEn ? 'Use < 1/2 > on any edited turn to switch branches' : '点击已编辑消息下方的 < 1/2 > 即可无损切换历史分支');
      return;
    }
    if (!acMatch) return;
    const { nextText, nextCursor } = applyAutocompleteSelectionWithCursor(composerText, acMatch, item);
    composerTextRef.current = nextText;
    store.setComposerText(nextText);
    setCursorIndex(nextCursor);
    setDismissedTokenKey(computeAcceptedSlashDismissKey(nextText, nextCursor));
    window.requestAnimationFrame(() => {
      const el = textareaRef.current;
      if (!el) return;
      el.focus();
      try { el.setSelectionRange(nextCursor, nextCursor); } catch { /* ignore */ }
    });
  }, [acMatch, composerText, composerTextRef, draftScopeKey, isCurrentSessionRunning, isEn, store, textareaRef, writeDraft]);

  return {
    acMatch,
    acIndex,
    setAcIndex,
    dismissAutocomplete,
    syncCursorFromTextarea,
    applyAutocompleteItem,
  };
}

export const ComposerSlashAndFileMenu = memo(function ComposerSlashAndFileMenu({
  match,
  activeIndex,
  onHoverIndex,
  onSelect,
  isEn,
  agentId,
  agentLabel,
  listboxId,
  getOptionId,
}: {
  match: ComposerAutocompleteMatch | null;
  activeIndex: number;
  onHoverIndex: (idx: number) => void;
  onSelect: (item: ComposerAutocompleteItem) => void;
  isEn: boolean;
  agentId?: string;
  agentLabel?: string;
  listboxId?: string;
  getOptionId?: (idx: number) => string;
}) {
  const autoId = useId();
  const resolvedListboxId = listboxId ?? `composer-slash-lb-${autoId}`;
  const headerId = `${resolvedListboxId}-label`;
  const resolveOptionId = (idx: number) => (getOptionId ? getOptionId(idx) : `${resolvedListboxId}-opt-${idx}`);
  const activeOptionRef = useRef<HTMLButtonElement | null>(null);
  const mouseDownSelectedIdRef = useRef<string | null>(null);

  useEffect(() => {
    if (!match || match.items.length === 0) {
      mouseDownSelectedIdRef.current = null;
      return;
    }
    if (activeIndex >= match.items.length) {
      onHoverIndex(0);
      return;
    }
    activeOptionRef.current?.scrollIntoView?.({ block: 'nearest' });
  }, [activeIndex, match, onHoverIndex]);

  if (!match || match.items.length === 0) return null;

  const resolvedAgentTitle =
    agentLabel?.trim() || (agentId && agentId !== 'osmat' ? formatRemoteAgentDisplayName(agentId) : '');

  return (
    <div
      className="composer-slash-menu"
      style={{
        display: 'flex',
        flexDirection: 'column',
        gap: 2,
        padding: '6px',
        marginBottom: 6,
        borderRadius: 12,
        border: '1px solid var(--remote-line)',
        background: 'var(--remote-surface, #ffffff)',
        boxShadow: '0 8px 24px rgba(15, 23, 42, 0.08)',
        maxHeight: 268,
        overflowY: 'auto',
      }}
    >
      <div
        id={headerId}
        style={{
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          padding: '2px 8px 4px',
          fontSize: 11.5,
          fontWeight: 500,
          color: 'var(--remote-secondary)',
        }}
      >
        <span>
          {match.mode === 'slash'
            ? resolvedAgentTitle
              ? (isEn ? `${resolvedAgentTitle} Commands` : `${resolvedAgentTitle} 命令`)
              : (isEn ? 'Commands' : '快捷命令')
            : (isEn ? 'Workspace Files' : '引用工作区文件')}
        </span>
      </div>
      <div
        id={resolvedListboxId}
        role="listbox"
        aria-labelledby={headerId}
        style={{ display: 'flex', flexDirection: 'column', gap: 2 }}
      >
        {match.items.map((item, idx) => {
          const selected = idx === activeIndex;
          return (
            <button
              key={item.id}
              id={resolveOptionId(idx)}
              ref={selected ? activeOptionRef : undefined}
              type="button"
              role="option"
              aria-selected={selected}
              onMouseEnter={() => onHoverIndex(idx)}
              onMouseDown={(e) => {
                e.preventDefault();
                mouseDownSelectedIdRef.current = item.id;
                onSelect(item);
              }}
              onClick={() => {
                if (mouseDownSelectedIdRef.current === item.id) {
                  mouseDownSelectedIdRef.current = null;
                  return;
                }
                mouseDownSelectedIdRef.current = null;
                onSelect(item);
              }}
              style={{
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'space-between',
                gap: 10,
                width: '100%',
                textAlign: 'left',
                padding: '6px 9px',
                borderRadius: 8,
                border: 'none',
                cursor: 'pointer',
                background: selected ? 'var(--remote-surface-2, rgba(15, 23, 42, 0.06))' : 'transparent',
                color: 'var(--remote-ink)',
              }}
            >
              <span style={{ display: 'flex', alignItems: 'baseline', gap: 8, minWidth: 0, overflow: 'hidden' }}>
                <span className="mono" style={{ fontSize: 12.5, fontWeight: 600, flexShrink: 0 }}>
                  {item.label}
                </span>
                <span
                  style={{
                    fontSize: 12,
                    fontWeight: 400,
                    color: 'var(--remote-secondary)',
                    overflow: 'hidden',
                    textOverflow: 'ellipsis',
                    whiteSpace: 'nowrap',
                  }}
                >
                  {item.description}
                </span>
              </span>
              {match.mode === 'file' && item.badge ? (
                <span className="pill" style={{ fontSize: 10.5, flexShrink: 0 }}>
                  {item.badge}
                </span>
              ) : null}
            </button>
          );
        })}
      </div>
    </div>
  );
});
