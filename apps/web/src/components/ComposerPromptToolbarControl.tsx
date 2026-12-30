/**
 * Osmat Shared Composer Prompt Toolbar Control (`ComposerPromptToolbarControl.tsx`).
 * - Mounts the prompt library trigger button inside `ComposerToolbar`
 * - Handles cursor-position insertion and leading `/slash` named-variable handoff
 * Author: Tanner
 */
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode, type RefObject } from 'react';
import { createPortal } from 'react-dom';
import { extractPromptVariables, substitutePromptVariables } from '@osmat/harness/prompt-variables';
import { matchSlashCommandPrompt } from '@osmat/harness/slash-commands';
import type { PromptSnippet, SlashCommandDocument } from '@osmat/protocol';
import { insertTextAtCursor } from '../state/promptSnippetsStore';
import { canAutoFocusInput, type ImeCompositionGuard } from '../utils/useImeCompositionGuard';
import { IconFileText } from './Icons';
import { useComposerPopoverStyle } from './ComposerModelPopover';
import { ComposerPromptPicker } from './ComposerPromptPicker';
import { ComposerVariableFillPopover, type PendingVariableFillRequest } from './ComposerVariableFillPopover';

export interface ComposerPromptToolbarConfig {
  isMobile?: boolean;
  snippets: readonly PromptSnippet[];
  activeAgentId?: string;
  isEn: boolean;
  imeGuard?: ImeCompositionGuard;
  pickerOpen: boolean;
  onTogglePicker: () => void;
  onClosePicker: () => void;
  pendingVariableFill: PendingVariableFillRequest | null;
  onStartVariableFill: (req: PendingVariableFillRequest) => void;
  onCloseVariableFill: () => void;
  onInsertText: (expandedText: string) => void;
  onSendFilledText?: (expandedText: string, alternateSend: boolean) => void;
  onOpenLibrary?: () => void;
  disabled?: boolean;
}

export function useComposerPromptControl(params: {
  isMobile?: boolean;
  snippets: readonly PromptSnippet[];
  activeAgentId?: string;
  isEn: boolean;
  imeGuard?: ImeCompositionGuard;
  textareaRef: RefObject<HTMLTextAreaElement | null>;
  getCurrentText: () => string;
  onChangeText: (nextText: string, nextCursor: number) => void;
  onSendFilledText: (expandedText: string, alternateSend: boolean) => void;
  onOpenLibrary?: () => void;
  onWillOpenPicker?: () => void;
  scopeKey: string;
  disabled?: boolean;
}) {
  const {
    snippets, activeAgentId, isEn, isMobile, imeGuard, textareaRef, getCurrentText,
    onChangeText, onSendFilledText, onOpenLibrary, onWillOpenPicker, scopeKey, disabled = false,
  } = params;
  const [pickerOpen, setPickerOpen] = useState(false);
  const [pendingVariableFill, setPendingVariableFill] = useState<PendingVariableFillRequest | null>(null);

  useEffect(() => {
    setPickerOpen(false);
    setPendingVariableFill(null);
  }, [scopeKey]);

  const closeAll = useCallback(() => {
    setPickerOpen(false);
    setPendingVariableFill(null);
  }, []);

  const handleInsertText = useCallback((expandedText: string) => {
    applyCursorPromptInsertion({
      textareaRef,
      currentText: getCurrentText(),
      insertText: expandedText,
      onChange: onChangeText,
    });
  }, [textareaRef, getCurrentText, onChangeText]);

  const tryInterceptSlashVariables = useCallback((
    rawText: string,
    commands: ReadonlyArray<Pick<SlashCommandDocument, 'id' | 'body'>>,
    reservedIds?: ReadonlySet<string>,
    alternateSend = false,
  ): boolean => {
    const trimmed = rawText.trim();
    if (!trimmed.startsWith('/') || commands.length === 0) return false;
    const matched = matchSlashCommandPrompt(trimmed, commands, reservedIds);
    if (!matched.matched || matched.body === undefined) return false;
    const variables = extractPromptVariables(matched.body);
    if (variables.length === 0) return false;
    setPickerOpen(false);
    setPendingVariableFill({
      title: `/${matched.commandId ?? 'command'}`,
      template: matched.body,
      slashArguments: matched.rawArguments ?? '',
      variables,
      mode: 'send',
      alternateSend,
    });
    return true;
  }, []);

  const toolbarConfig = useMemo<ComposerPromptToolbarConfig>(() => ({
    isMobile,
    snippets,
    activeAgentId,
    isEn,
    imeGuard,
    pickerOpen,
    onTogglePicker: () => {
      if (pickerOpen || pendingVariableFill) return closeAll();
      onWillOpenPicker?.();
      setPickerOpen(true);
    },
    onClosePicker: () => {
      setPickerOpen(false);
      window.requestAnimationFrame(() => {
        const active = typeof document !== 'undefined' ? document.activeElement : null;
        if (canAutoFocusInput() && (!active || active === document.body)) {
          textareaRef.current?.focus();
        }
      });
    },
    pendingVariableFill,
    onStartVariableFill: (req) => setPendingVariableFill(req),
    onCloseVariableFill: () => {
      setPendingVariableFill(null);
      if (canAutoFocusInput()) window.requestAnimationFrame(() => textareaRef.current?.focus());
    },
    onInsertText: handleInsertText,
    onSendFilledText,
    onOpenLibrary,
    disabled,
  }), [
    snippets, activeAgentId, isEn, isMobile, imeGuard, pickerOpen, pendingVariableFill, closeAll,
    onWillOpenPicker, textareaRef, handleInsertText, onSendFilledText, onOpenLibrary, disabled,
  ]);

  return { toolbarConfig, tryInterceptSlashVariables, closeAll };
}

export function applyCursorPromptInsertion(params: {
  textareaRef: RefObject<HTMLTextAreaElement | null>;
  currentText: string;
  insertText: string;
  onChange: (nextText: string, nextCursor: number) => void;
}): void {
  const el = params.textareaRef.current;
  const start = typeof el?.selectionStart === 'number' ? el.selectionStart : params.currentText.length;
  const end = typeof el?.selectionEnd === 'number' ? el.selectionEnd : start;
  const { nextText, nextCursor } = insertTextAtCursor(params.currentText, params.insertText, start, end);
  params.onChange(nextText, nextCursor);
  window.requestAnimationFrame(() => {
    const field = params.textareaRef.current;
    if (!field) return;
    if (canAutoFocusInput()) field.focus();
    try {
      field.setSelectionRange(nextCursor, nextCursor);
      if (nextCursor === nextText.length) field.scrollTop = field.scrollHeight;
    } catch {
      /* ignore */
    }
  });
}

function PromptLayer({ anchorRef, isMobile, children }: {
  anchorRef: RefObject<HTMLButtonElement | null>;
  isMobile: boolean;
  children: ReactNode;
}) {
  const style = useComposerPopoverStyle({ anchorRef, isMobile, desiredDesktopWidth: isMobile ? 296 : 380, align: 'end' });
  return style && createPortal(<div className="composer-prompt-layer" style={style}>{children}</div>, document.body);
}

export function ComposerPromptToolbarControl({ config }: { config: ComposerPromptToolbarConfig }) {
  const wrapRef = useRef<HTMLDivElement | null>(null);
  const triggerBtnRef = useRef<HTMLButtonElement | null>(null);
  const {
    snippets,
    activeAgentId,
    isEn,
    imeGuard,
    pickerOpen,
    onTogglePicker,
    onClosePicker,
    pendingVariableFill,
    onStartVariableFill,
    onCloseVariableFill,
    onInsertText,
    onSendFilledText,
    onOpenLibrary,
    disabled = false,
  } = config;

  useEffect(() => {
    if (!pickerOpen && !pendingVariableFill) return;
    void import('../styles/prompt-library.css');
    const onPointerDown = (e: PointerEvent) => {
      const target = e.target as Node | null;
      const targetEl = target instanceof Element ? target : null;
      if (!target) return;
      if (wrapRef.current?.contains(target) || targetEl?.closest('.composer-prompt-layer')) return;
      if (pickerOpen) onClosePicker();
      if (pendingVariableFill) onCloseVariableFill();
    };
    document.addEventListener('pointerdown', onPointerDown);
    return () => document.removeEventListener('pointerdown', onPointerDown);
  }, [pickerOpen, pendingVariableFill, onClosePicker, onCloseVariableFill]);

  const handleSelectSnippet = (snippet: PromptSnippet) => {
    const variables = extractPromptVariables(snippet.body);
    onClosePicker();
    if (variables.length === 0) {
      onInsertText(substitutePromptVariables(snippet.body, {}));
      return;
    }
    onStartVariableFill({
      title: snippet.title,
      template: snippet.body,
      variables,
      mode: 'insert',
    });
  };

  const handleConfirmVariables = (expandedText: string) => {
    const mode = pendingVariableFill?.mode ?? 'insert';
    const alternateSend = Boolean(pendingVariableFill?.alternateSend);
    onCloseVariableFill();
    if (mode === 'send' && onSendFilledText) {
      onSendFilledText(expandedText, alternateSend);
    } else {
      onInsertText(expandedText);
    }
  };

  const handleDismissPicker = () => {
    window.requestAnimationFrame(() => {
      const active = typeof document !== 'undefined' ? document.activeElement : null;
      if (!active || active === document.body || wrapRef.current?.contains(active)) {
        if (triggerBtnRef.current && !triggerBtnRef.current.disabled) {
          triggerBtnRef.current.focus();
        }
      }
    });
    onClosePicker();
  };

  const label = isEn ? 'Prompt library' : '提示词库';

  return (
    <div ref={wrapRef} className="composer-prompt-wrap">
      <button
        ref={triggerBtnRef}
        type="button"
        className={`composer-tool-btn is-icon-only${pickerOpen || pendingVariableFill ? ' active' : ''}`}
        disabled={disabled}
        aria-expanded={pickerOpen || Boolean(pendingVariableFill)}
        aria-haspopup="dialog"
        aria-label={label}
        title={label}
        onClick={onTogglePicker}
      >
        <IconFileText size={17} />
      </button>

      {(pickerOpen || pendingVariableFill) && (
        <PromptLayer anchorRef={triggerBtnRef} isMobile={Boolean(config.isMobile)}>
          {pickerOpen && (
            <ComposerPromptPicker
              snippets={snippets}
              activeAgentId={activeAgentId}
              isEn={isEn}
              imeGuard={imeGuard}
              onSelectSnippet={handleSelectSnippet}
              onOpenLibrary={onOpenLibrary}
              onClose={handleDismissPicker}
            />
          )}
          {pendingVariableFill && (
            <ComposerVariableFillPopover
              request={pendingVariableFill}
              isEn={isEn}
              imeGuard={imeGuard}
              onConfirm={handleConfirmVariables}
              onClose={onCloseVariableFill}
            />
          )}
        </PromptLayer>
      )}
    </div>
  );
}
