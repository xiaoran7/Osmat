/**
 * Osmat — Dedicated Session Fork Dialog with Turn Picker (`SessionForkDialog.tsx`).
 * Native `<dialog>` with `useNativeModalDialog` and `useComboboxAria`.
 * Lists `Full session` first followed by prior user turns on the active branch in reverse chronological order.
 * Author: Tanner
 */
import {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
} from 'react';
import type { PersistentChatSession } from '@osmat/protocol';
import { useI18n } from '../i18n/messages';
import { resolveFullLocalSession } from '../lib/sessionExport';
import {
  buildSessionForkOptions,
  filterSessionForkOptions,
  normalizeForkTitle,
  type SessionForkOption,
} from '../state/sessionForkHelpers';
import type { OsmatProductStore } from '../types/product';
import { isImeComposingEvent, useComboboxAria } from '../utils/useAccessibleOverlay';
import { useNativeModalDialog } from '../utils/useNativeModalDialog';
import { IconBranch, IconClose } from './Icons';

export interface SessionForkDialogProps {
  open: boolean;
  sessionId: string;
  store: Pick<OsmatProductStore, 'sessions' | 'activeSession' | 'forkSession' | 'pushToast'>;
  onClose: () => void;
  onForked?: (branched: PersistentChatSession) => void;
}

export function clampForkOptionIndex(activeIndex: number, itemCount: number): number {
  if (itemCount <= 0) return -1;
  return activeIndex >= 0 && activeIndex < itemCount ? activeIndex : 0;
}

export function SessionForkDialog({
  open,
  sessionId,
  store,
  onClose,
  onForked,
}: SessionForkDialogProps) {
  const { locale } = useI18n();
  const isEn = locale === 'en';
  const baseId = useId();
  const titleId = `${baseId}-title`;
  const titleInputId = `${baseId}-new-title`;

  const dialogRef = useRef<HTMLDialogElement | null>(null);
  const searchInputRef = useRef<HTMLInputElement | null>(null);
  const listRef = useRef<HTMLDivElement | null>(null);
  const lastCompEndRef = useRef<number | null>(null);
  const titleDirtyRef = useRef(false);

  const [resolvedSession, setResolvedSession] = useState<PersistentChatSession | null>(null);
  const [loading, setLoading] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [errorMsg, setErrorMsg] = useState('');
  const [query, setQuery] = useState('');
  const [forkTitle, setForkTitle] = useState('');
  const [activeIdx, setActiveIdx] = useState(0);

  useNativeModalDialog(dialogRef, open, onClose, { resetReturnValue: true });

  const inMemorySession = useMemo(() => {
    if (!sessionId) return null;
    if (store.activeSession?.sessionId === sessionId) return store.activeSession;
    return store.sessions.find((s) => s.sessionId === sessionId) ?? null;
  }, [sessionId, store.activeSession, store.sessions]);

  const sessionsRef = useRef(store.sessions);
  sessionsRef.current = store.sessions;
  const activeSessionRef = useRef(store.activeSession);
  activeSessionRef.current = store.activeSession;

  useEffect(() => {
    if (!open || !sessionId) {
      setResolvedSession(null);
      setLoading(false);
      setSubmitting(false);
      setErrorMsg('');
      setQuery('');
      setActiveIdx(0);
      titleDirtyRef.current = false;
      return;
    }

    let cancelled = false;
    titleDirtyRef.current = false;
    setQuery('');
    setActiveIdx(0);
    setErrorMsg('');
    setSubmitting(false);

    const initial =
      (activeSessionRef.current?.sessionId === sessionId ? activeSessionRef.current : null) ??
      sessionsRef.current.find((s) => s.sessionId === sessionId) ??
      null;
    if (initial) {
      setForkTitle(normalizeForkTitle(initial.title, isEn));
    } else {
      setForkTitle('');
    }

    setLoading(true);
    void resolveFullLocalSession(sessionId, sessionsRef.current, activeSessionRef.current)
      .then((full) => {
        if (cancelled) return;
        setLoading(false);
        if (!full) {
          setResolvedSession(initial);
          if (!initial) {
            setErrorMsg(isEn ? 'Failed to load session history.' : '加载会话历史失败。');
          }
          return;
        }
        setResolvedSession(full);
        if (!titleDirtyRef.current) {
          setForkTitle(normalizeForkTitle(full.title, isEn));
        }
      })
      .catch(() => {
        if (cancelled) return;
        setLoading(false);
        setResolvedSession(initial);
        if (!initial) {
          setErrorMsg(isEn ? 'Failed to load session history.' : '加载会话历史失败。');
        }
      });

    if (typeof window !== 'undefined' && typeof window.requestAnimationFrame === 'function') {
      window.requestAnimationFrame(() => searchInputRef.current?.focus());
    }

    return () => {
      cancelled = true;
    };
  }, [open, sessionId, isEn]);

  const effectiveSession = resolvedSession ?? inMemorySession;
  const allOptions = useMemo(
    () => (effectiveSession ? buildSessionForkOptions(effectiveSession, isEn) : []),
    [effectiveSession, isEn],
  );
  const filteredOptions = useMemo(
    () => filterSessionForkOptions(allOptions, query),
    [allOptions, query],
  );
  const safeActiveIdx = clampForkOptionIndex(activeIdx, filteredOptions.length);
  const selectedOption = safeActiveIdx >= 0 ? filteredOptions[safeActiveIdx] ?? null : null;

  const combobox = useComboboxAria({
    open: open && filteredOptions.length > 0,
    activeIndex: safeActiveIdx,
    itemCount: filteredOptions.length,
  });

  useEffect(() => {
    setActiveIdx(0);
  }, [query]);

  useEffect(() => {
    if (activeIdx !== 0 && (filteredOptions.length === 0 || activeIdx >= filteredOptions.length || activeIdx < 0)) {
      setActiveIdx(0);
    }
  }, [filteredOptions.length, activeIdx]);

  useLayoutEffect(() => {
    if (safeActiveIdx < 0) return;
    listRef.current
      ?.querySelector<HTMLElement>(`[data-fork-idx="${safeActiveIdx}"]`)
      ?.scrollIntoView({ block: 'nearest' });
  }, [safeActiveIdx]);

  const handleSubmit = useCallback(
    async (optionOverride?: SessionForkOption | null) => {
      const targetOption = optionOverride ?? selectedOption;
      if (!targetOption || !effectiveSession || submitting || loading || !store.forkSession) return;
      setSubmitting(true);
      setErrorMsg('');
      const resolvedTitle = forkTitle.trim() || normalizeForkTitle(effectiveSession.title, isEn);
      try {
        const branched = await store.forkSession({
          sessionId: effectiveSession.sessionId,
          ...(targetOption.kind === 'before-turn'
            ? { beforeEntryId: targetOption.entryId, restorePrompt: targetOption.promptText }
            : {}),
          newTitle: resolvedTitle,
          sourceSession: effectiveSession,
        });
        if (!branched) {
          setErrorMsg(isEn ? 'Failed to fork session. Please try again.' : '创建会话分支失败，请重试。');
          return;
        }
        onForked?.(branched);
        onClose();
      } finally {
        setSubmitting(false);
      }
    },
    [selectedOption, effectiveSession, submitting, loading, store.forkSession, forkTitle, isEn, onForked, onClose],
  );

  const handleSearchKeyDown = (e: ReactKeyboardEvent<HTMLInputElement>) => {
    if (isImeComposingEvent(e)) return;
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      if (filteredOptions.length > 0) {
        setActiveIdx((p) => (clampForkOptionIndex(p, filteredOptions.length) + 1) % filteredOptions.length);
      }
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      if (filteredOptions.length > 0) {
        setActiveIdx((p) => (clampForkOptionIndex(p, filteredOptions.length) - 1 + filteredOptions.length) % filteredOptions.length);
      }
    } else if (e.key === 'Home') {
      if (filteredOptions.length > 0) {
        e.preventDefault();
        setActiveIdx(0);
      }
    } else if (e.key === 'End') {
      if (filteredOptions.length > 0) {
        e.preventDefault();
        setActiveIdx(filteredOptions.length - 1);
      }
    } else if (e.key === 'Enter') {
      e.preventDefault();
      if (lastCompEndRef.current !== null && Math.abs(e.timeStamp - lastCompEndRef.current) < 50) return;
      if (selectedOption) void handleSubmit(selectedOption);
    }
  };

  const handleTitleKeyDown = (e: ReactKeyboardEvent<HTMLInputElement>) => {
    if (isImeComposingEvent(e)) return;
    if (e.key === 'Enter') {
      e.preventDefault();
      if (lastCompEndRef.current !== null && Math.abs(e.timeStamp - lastCompEndRef.current) < 50) return;
      if (selectedOption) void handleSubmit(selectedOption);
    }
  };

  const submitDisabled = loading || submitting || !selectedOption || !effectiveSession;

  return (
    <dialog
      ref={dialogRef}
      className="v2-dialog cmdk-dialog session-fork-dialog"
      aria-labelledby={titleId}
      {...({ closedby: 'any' } as Record<string, string>)}
    >
      <div className="session-fork-header">
        <div className="session-fork-title-wrap">
          <IconBranch size={16} />
          <h2 id={titleId}>{isEn ? 'Fork session' : '创建会话分支'}</h2>
        </div>
        <button
          type="button"
          className="remote-modal-close"
          aria-label={isEn ? 'Close fork dialog' : '关闭分支弹窗'}
          onClick={onClose}
        >
          <IconClose size={15} />
        </button>
      </div>

      <div className="session-fork-title-row">
        <label htmlFor={titleInputId} className="session-fork-field-label">
          {isEn ? 'Title' : '标题'}
        </label>
        <input
          id={titleInputId}
          type="text"
          className="session-fork-title-input"
          value={forkTitle}
          placeholder={isEn ? 'Forked session title' : '新分支会话标题'}
          disabled={submitting}
          onChange={(e) => {
            titleDirtyRef.current = true;
            setForkTitle(e.target.value);
          }}
          onCompositionEnd={(e) => { lastCompEndRef.current = e.timeStamp; }}
          onKeyDown={handleTitleKeyDown}
        />
      </div>

      <div className="cmdk-search-row session-fork-search-row">
        <svg
          width="15"
          height="15"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="2"
          strokeLinecap="round"
          strokeLinejoin="round"
          aria-hidden="true"
          style={{ color: 'var(--remote-muted)', flexShrink: 0 }}
        >
          <circle cx="11" cy="11" r="7.5" />
          <line x1="20" y1="20" x2="16.35" y2="16.35" />
        </svg>
        <input
          ref={searchInputRef}
          type="search"
          autoFocus
          placeholder={isEn ? 'Filter prior turns or fork full session…' : '筛选历史轮次或直接分支完整会话…'}
          aria-label={isEn ? 'Filter turns to fork from' : '筛选要分支的历史轮次'}
          {...combobox.comboboxProps}
          value={query}
          disabled={submitting}
          onChange={(e) => setQuery(e.target.value)}
          onCompositionEnd={(e) => { lastCompEndRef.current = e.timeStamp; }}
          onKeyDown={handleSearchKeyDown}
        />
      </div>

      {loading && !effectiveSession ? (
        <div className="cmdk-list session-fork-list">
          <div className="cmdk-search-status" role="status">
            <span className="remote-session-shimmer-label">
              {isEn ? 'Loading session turns…' : '正在加载会话轮次…'}
            </span>
          </div>
        </div>
      ) : filteredOptions.length > 0 ? (
        <div
          ref={listRef}
          id={combobox.listboxId}
          className="cmdk-list session-fork-list"
          role="listbox"
          aria-label={isEn ? 'Fork points' : '可选分支起点'}
        >
          {filteredOptions.map((opt, idx) => {
            const isActive = idx === safeActiveIdx;
            return (
              <button
                key={opt.id}
                {...combobox.getOptionProps(idx, { selected: isActive })}
                data-fork-idx={idx}
                data-active={isActive ? 'true' : 'false'}
                className="cmdk-item cmdk-item-with-snippet session-fork-option"
                disabled={submitting}
                onMouseEnter={() => setActiveIdx(idx)}
                onClick={() => setActiveIdx(idx)}
                onDoubleClick={() => { void handleSubmit(opt); }}
              >
                <span className="session-fork-option-main">
                  {opt.kind === 'full' ? (
                    <IconBranch size={14} />
                  ) : (
                    <span className="pill tabular session-fork-turn-badge">#{opt.turnNumber}</span>
                  )}
                  <span className="cmdk-item-text-col">
                    <span className="cmdk-item-title">{opt.label}</span>
                    <span className="cmdk-item-snippet">
                      {opt.kind === 'full'
                        ? opt.description
                        : (isEn ? 'Fork before this turn and restore prompt' : '从此轮之前分支并恢复原提示词')}
                    </span>
                  </span>
                </span>
                {opt.kind === 'full' ? (
                  <span className="pill tabular">{opt.badge}</span>
                ) : opt.timestampLabel ? (
                  <span className="session-fork-time tabular">{opt.timestampLabel}</span>
                ) : null}
              </button>
            );
          })}
        </div>
      ) : (
        <div className="cmdk-list session-fork-list">
          <div className="muted-text cmdk-search-status" role="status">
            {query.trim()
              ? (isEn ? `No turns matching "${query.trim()}"` : `未找到与 "${query.trim()}" 匹配的轮次`)
              : (isEn ? 'No session available to fork.' : '当前没有可分支的会话。')}
          </div>
        </div>
      )}

      {errorMsg ? (
        <div className="session-fork-error" role="alert">
          {errorMsg}
        </div>
      ) : null}

      <div className="session-fork-footer">
        <span className="session-fork-hint">
          {loading && effectiveSession
            ? (isEn ? 'Syncing full history…' : '正在同步完整历史…')
            : (isEn ? 'Enter to fork · Esc to cancel' : 'Enter 确认分支 · Esc 取消')}
        </span>
        <div className="session-fork-footer-actions">
          <button type="button" className="btn btn-compact btn-subtle" disabled={submitting} onClick={onClose}>
            {isEn ? 'Cancel' : '取消'}
          </button>
          <button
            type="button"
            className="btn btn-compact btn-primary"
            disabled={submitDisabled}
            onClick={() => { void handleSubmit(selectedOption); }}
          >
            {submitting
              ? (isEn ? 'Forking…' : '正在创建…')
              : (isEn ? 'Fork session' : '创建分支')}
          </button>
        </div>
      </div>
    </dialog>
  );
}
