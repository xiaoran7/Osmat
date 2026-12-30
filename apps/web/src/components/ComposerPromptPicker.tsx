/**
 * Osmat Composer Prompt Library Picker (`ComposerPromptPicker.tsx`).
 * - Locally mounted inside composer card (no teleport/portal)
 * - Filters synced `PromptSnippet` items by keyword and active agent
 * - Keyboard navigation (ArrowUp/ArrowDown/Enter/Escape), IME-safe, Android back aware
 * Author: Tanner
 */
import { useEffect, useId, useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from 'react';
import { extractPromptVariables } from '@osmat/harness/prompt-variables';
import type { PromptSnippet } from '@osmat/protocol';
import { filterPromptSnippets } from '../state/promptSnippetsStore';
import { useComboboxAria } from '../utils/useAccessibleOverlay';
import { canAutoFocusInput, useImeCompositionGuard, type ImeCompositionGuard } from '../utils/useImeCompositionGuard';
import { IconClose, IconSearch } from './Icons';
import { registerOverlayBackHandler } from './Primitives';

export interface ComposerPromptPickerProps {
  snippets: readonly PromptSnippet[];
  activeAgentId?: string;
  isEn: boolean;
  imeGuard?: ImeCompositionGuard;
  onSelectSnippet: (snippet: PromptSnippet) => void;
  onOpenLibrary?: () => void;
  onClose: () => void;
}

export function ComposerPromptPicker({
  snippets,
  activeAgentId,
  isEn,
  imeGuard: externalImeGuard,
  onSelectSnippet,
  onOpenLibrary,
  onClose,
}: ComposerPromptPickerProps) {
  const searchId = useId();
  const localImeGuard = useImeCompositionGuard({ scopeKey: 'prompt-picker' });
  const searchInputRef = useRef<HTMLInputElement | null>(null);
  const activeOptionRef = useRef<HTMLButtonElement | null>(null);
  const [query, setQuery] = useState('');
  const [showAllAgents, setShowAllAgents] = useState(false);
  const [activeIndex, setActiveIndex] = useState(0);

  const scopedCount = useMemo(
    () => filterPromptSnippets(snippets, { activeAgentId, includeOtherAgents: false }).length,
    [snippets, activeAgentId],
  );
  const hasHiddenOtherAgentSnippets = snippets.length > scopedCount;

  const filtered = useMemo(
    () => filterPromptSnippets(snippets, { query, activeAgentId, includeOtherAgents: showAllAgents }),
    [snippets, query, activeAgentId, showAllAgents],
  );

  const safeActiveIndex =
    filtered.length === 0 ? -1 : activeIndex >= 0 && activeIndex < filtered.length ? activeIndex : 0;

  const combobox = useComboboxAria({
    open: filtered.length > 0,
    activeIndex: safeActiveIndex,
    itemCount: filtered.length,
  });

  useEffect(() => {
    setActiveIndex(0);
  }, [query, showAllAgents]);

  useEffect(() => {
    if (activeIndex !== 0 && activeIndex !== safeActiveIndex) setActiveIndex(0);
    if (safeActiveIndex >= 0) activeOptionRef.current?.scrollIntoView({ block: 'nearest' });
  }, [activeIndex, safeActiveIndex, filtered]);

  useEffect(() => {
    if (canAutoFocusInput()) window.requestAnimationFrame(() => searchInputRef.current?.focus());
  }, []);

  useEffect(() => registerOverlayBackHandler(onClose), [onClose]);

  const isComposing = (e: ReactKeyboardEvent<HTMLElement>) =>
    localImeGuard.isComposingKeyEvent(e) || Boolean(externalImeGuard?.isComposingKeyEvent(e));

  const handleDialogKeyDown = (e: ReactKeyboardEvent<HTMLDivElement>) => {
    if (isComposing(e)) return;
    if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      onClose();
    }
  };

  const handleSearchKeyDown = (e: ReactKeyboardEvent<HTMLInputElement>) => {
    if (isComposing(e)) {
      if (e.key === 'Enter') {
        e.preventDefault();
        e.stopPropagation();
      }
      return;
    }
    if (filtered.length === 0) {
      if (e.key === 'Enter') {
        e.preventDefault();
        e.stopPropagation();
      }
      return;
    }
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      const delta = e.key === 'ArrowDown' ? 1 : -1;
      setActiveIndex((safeActiveIndex + delta + filtered.length) % filtered.length);
      return;
    }
    if (e.key === 'Enter') {
      e.preventDefault();
      e.stopPropagation();
      if (!e.shiftKey && safeActiveIndex >= 0) {
        const target = filtered[safeActiveIndex];
        if (target) onSelectSnippet(target);
      }
    }
  };

  return (
    <div
      className="composer-prompt-popover"
      data-composer-popover="prompt-picker"
      role="dialog"
      aria-label={isEn ? 'Prompt library' : '提示词库'}
      onKeyDown={handleDialogKeyDown}
    >
      <div className="composer-prompt-head">
        <strong className="composer-prompt-title">{isEn ? 'Prompt Library' : '提示词库'}</strong>
        <div className="composer-prompt-head-actions">
          {hasHiddenOtherAgentSnippets ? (
            <button
              type="button"
              className={`composer-prompt-scope-btn${showAllAgents ? ' is-active' : ''}`}
              aria-pressed={showAllAgents}
              onClick={() => setShowAllAgents((prev) => !prev)}
            >
              {showAllAgents ? (isEn ? 'All agents' : '全部 Agent') : (isEn ? 'This agent' : '当前 Agent')}
            </button>
          ) : null}
          {onOpenLibrary ? (
            <button
              type="button"
              className="composer-prompt-scope-btn"
              onClick={() => {
                onClose();
                onOpenLibrary();
              }}
            >
              {isEn ? 'Manage' : '管理'}
            </button>
          ) : null}
          <button
            type="button"
            className="composer-prompt-icon-btn"
            aria-label={isEn ? 'Close prompt library' : '关闭提示词库'}
            onClick={onClose}
          >
            <IconClose size={14} />
          </button>
        </div>
      </div>

      <div className="composer-prompt-search">
        <IconSearch size={14} />
        <label htmlFor={searchId} className="visually-hidden">
          {isEn ? 'Search prompts' : '搜索提示词'}
        </label>
        <input
          ref={searchInputRef}
          id={searchId}
          type="text"
          className="composer-prompt-search-input"
          {...combobox.comboboxProps}
          value={query}
          placeholder={isEn ? 'Search prompts…' : '搜索提示词…'}
          onChange={(e) => setQuery(e.target.value)}
          onKeyDown={handleSearchKeyDown}
          onCompositionStart={localImeGuard.onCompositionStart}
          onCompositionEnd={localImeGuard.onCompositionEnd}
          onBlur={localImeGuard.onBlur}
        />
      </div>

      {filtered.length === 0 ? (
        <div className="composer-prompt-empty">
          {snippets.length === 0
            ? onOpenLibrary
              ? (isEn ? 'Select Manage to add your first prompt.' : '点"管理"新建第一条提示词。')
              : (isEn ? 'No saved prompts yet. Add one in Commands.' : '暂无已保存提示词，可在「命令」页创建。')
            : (isEn ? 'No matching prompts.' : '未找到匹配的提示词。')}
        </div>
      ) : (
        <div
          id={combobox.listboxId}
          className="composer-prompt-list"
          role="listbox"
          aria-label={isEn ? 'Saved prompts' : '已保存提示词'}
        >
          {filtered.map((snippet, idx) => {
            const varCount = extractPromptVariables(snippet.body).length;
            const isSelected = idx === safeActiveIndex;
            return (
              <button
                key={snippet.id}
                ref={isSelected ? activeOptionRef : null}
                {...combobox.getOptionProps(idx, { selected: isSelected })}
                className={`composer-prompt-item${isSelected ? ' is-active' : ''}`}
                onMouseEnter={() => setActiveIndex(idx)}
                onClick={() => onSelectSnippet(snippet)}
              >
                <span className="composer-prompt-item-head">
                  <span className="composer-prompt-item-title">{snippet.title}</span>
                  {varCount > 0 ? (
                    <span className="composer-prompt-var-badge tabular">
                      {isEn ? `${varCount} var${varCount > 1 ? 's' : ''}` : `${varCount} 变量`}
                    </span>
                  ) : null}
                </span>
                <span className="composer-prompt-item-desc">
                  {snippet.description || snippet.body}
                </span>
              </button>
            );
          })}
        </div>
      )}
    </div>
  );
}
