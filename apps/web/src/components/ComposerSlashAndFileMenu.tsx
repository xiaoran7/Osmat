/**
 * Osmat v2.6.5 — Keyboard-Driven `/` Slash Command & `@file` Workspace Autocomplete (`ComposerSlashAndFileMenu.tsx`).
 * Pure matcher exported for deterministic unit testing; zero native colorful Emoji; weights 400/500/600.
 * Author: Tanner
 */
import { memo, useCallback, useEffect, useId, useMemo, useRef, useState, type MutableRefObject } from 'react';
import { formatRemoteAgentDisplayName } from '../lib/agenthubWorkspaceFormat';
import type { NativeSlashCommand } from '../lib/agentSlashCommands';
import {
  applyAutocompleteSelectionToText,
  applyAutocompleteSelectionWithCursor,
  computeAcceptedSlashDismissKey,
  computeOpenSlashDraft,
  createWorkspaceFilesCacheController,
  extractActiveAtToken,
  hasAvailableSlashCommands,
  resolveComposerAutocomplete,
  type ComposerAutocompleteItem,
  type ComposerAutocompleteMatch,
  type ComposerAutocompleteMode,
  type WorkspaceFilesCacheController,
  type WorkspaceFilesState,
} from '../lib/composerAutocompleteEngine';
import type { OsmatProductStore } from '../types/product';

export {
  applyAutocompleteSelectionToText,
  applyAutocompleteSelectionWithCursor,
  computeAcceptedSlashDismissKey,
  computeOpenSlashDraft,
  createWorkspaceFilesCacheController,
  extractActiveAtToken,
  hasAvailableSlashCommands,
  resolveComposerAutocomplete,
  type ComposerAutocompleteItem,
  type ComposerAutocompleteMatch,
  type ComposerAutocompleteMode,
  type WorkspaceFilesCacheController,
  type WorkspaceFilesState,
};

export function useComposerAutocompleteController(params: {
  composerText: string;
  composerTextRef: MutableRefObject<string>;
  textareaRef: MutableRefObject<HTMLTextAreaElement | null>;
  draftScopeKey: string;
  currentWsPath: string;
  disabled: boolean;
  agentId?: string;
  codexGoal?: boolean;
  nativeCommands?: ReadonlyArray<NativeSlashCommand>;
  disableFileMention?: boolean;
  isCurrentSessionRunning: boolean;
  store: Pick<OsmatProductStore, 'skills' | 'checkpoints' | 'listWorkspaceTree' | 'setComposerText' | 'openWelcome' | 'openContextSidebar' | 'pushToast' | 'sendPrompt'> & Partial<Pick<OsmatProductStore, 'connectionMode' | 'commands' | 'refreshCommands'>>;
  isEn: boolean;
  writeDraft: (scope: string, text: string) => void;
}) {
  const {
    composerText, composerTextRef, textareaRef, draftScopeKey, currentWsPath,
    disabled, agentId, codexGoal, nativeCommands, disableFileMention = false, isCurrentSessionRunning, store, isEn, writeDraft,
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
      nativeCommands,
      customCommands: store.commands ?? [],
      disableFileMention,
    })),
    [disabled, composerText, effectiveCursor, store.skills, store.commands, wsFilesCache, isEn, agentId, codexGoal, nativeCommands, disableFileMention],
  );
  const slashActive = !disabled && /^\/[^\s]*$/.test(composerText.slice(0, effectiveCursor));
  const wasSlashActiveRef = useRef(false);
  useEffect(() => {
    if (slashActive && !wasSlashActiveRef.current) {
      void store.refreshCommands?.();
    }
    wasSlashActiveRef.current = slashActive;
  }, [slashActive, store.refreshCommands]);
  const activeAtQuery = useMemo(() => {
    if (disabled || disableFileMention) return null;
    return extractActiveAtToken(composerText.slice(0, effectiveCursor))?.query ?? null;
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
    setCursorIndex,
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
              {(match.mode === 'file' || item.id.startsWith('cmd-custom:')) && item.badge ? (
                <span
                  className={
                    item.id.startsWith('cmd-custom:')
                      ? (item.badge === 'Project' || item.badge === '项目' ? 'pill pill-ok' : 'pill pill-muted')
                      : 'pill'
                  }
                  style={{ fontSize: 10.5, flexShrink: 0 }}
                >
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
