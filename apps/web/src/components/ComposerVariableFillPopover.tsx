/**
 * Osmat Inline Variable Fill Popover (`ComposerVariableFillPopover.tsx`).
 * - Locally mounted inside composer card (no teleport/portal)
 * - Renders one labeled input per unique `{{var}}` / `${var}` placeholder
 * - Supports Tab navigation, IME-safe Enter submit, and Escape / Android back via `registerOverlayBackHandler`
 * Author: Tanner
 */
import { useEffect, useId, useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from 'react';
import { substitutePromptVariables, substituteSlashCommandTemplate } from '@osmat/harness/prompt-variables';
import type { PromptVariableDescriptor } from '@osmat/protocol';
import { canAutoFocusInput, useImeCompositionGuard, type ImeCompositionGuard } from '../utils/useImeCompositionGuard';
import { IconCheck, IconClose } from './Icons';
import { registerOverlayBackHandler } from './Primitives';

export interface PendingVariableFillRequest {
  title: string;
  template: string;
  variables: PromptVariableDescriptor[];
  mode: 'insert' | 'send';
  slashArguments?: string;
  alternateSend?: boolean;
}

export interface ComposerVariableFillPopoverProps {
  request: PendingVariableFillRequest;
  isEn: boolean;
  imeGuard?: ImeCompositionGuard;
  onConfirm: (expandedText: string) => void;
  onClose: () => void;
}

export function ComposerVariableFillPopover({
  request,
  isEn,
  imeGuard: externalImeGuard,
  onConfirm,
  onClose,
}: ComposerVariableFillPopoverProps) {
  const baseId = useId().replace(/:/g, '');
  const localImeGuard = useImeCompositionGuard({ scopeKey: `var-fill:${request.title}` });
  const firstInputRef = useRef<HTMLInputElement | null>(null);
  const [values, setValues] = useState<Record<string, string>>(() => {
    const initial: Record<string, string> = {};
    for (const v of request.variables) {
      initial[v.name] = v.defaultValue ?? '';
    }
    return initial;
  });

  useEffect(() => {
    const initial: Record<string, string> = {};
    for (const v of request.variables) {
      initial[v.name] = v.defaultValue ?? '';
    }
    setValues(initial);
    if (canAutoFocusInput()) window.requestAnimationFrame(() => firstInputRef.current?.focus());
  }, [request]);

  useEffect(() => registerOverlayBackHandler(onClose), [onClose]);

  const previewText = useMemo(
    () =>
      request.slashArguments !== undefined
        ? substituteSlashCommandTemplate(request.template, values, request.slashArguments)
        : substitutePromptVariables(request.template, values),
    [request.template, request.slashArguments, values],
  );

  const isComposing = (e: ReactKeyboardEvent<HTMLElement>) =>
    localImeGuard.isComposingKeyEvent(e) || Boolean(externalImeGuard?.isComposingKeyEvent(e));

  const handleConfirm = () => {
    if (localImeGuard.isComposing() || externalImeGuard?.isComposing()) return;
    onConfirm(previewText);
  };

  const handleKeyDown = (e: ReactKeyboardEvent<HTMLDivElement>) => {
    if (isComposing(e)) {
      if (e.key === 'Enter') {
        e.preventDefault();
        e.stopPropagation();
      }
      return;
    }
    if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      onClose();
      return;
    }
    const targetTag = (e.target as { tagName?: string } | null)?.tagName?.toUpperCase();
    if (e.key === 'Enter' && targetTag === 'INPUT') {
      e.preventDefault();
      e.stopPropagation();
      if (!e.shiftKey) {
        handleConfirm();
      }
    }
  };

  return (
    <div
      className="composer-prompt-popover composer-var-popover"
      data-composer-popover="prompt-variables"
      role="dialog"
      aria-label={isEn ? `Fill prompt variables: ${request.title}` : `填写提示词变量：${request.title}`}
      onKeyDown={handleKeyDown}
    >
      <div className="composer-prompt-head">
        <strong className="composer-prompt-title">{request.title}</strong>
        <button
          type="button"
          className="composer-prompt-icon-btn"
          aria-label={isEn ? 'Close variable form' : '关闭变量填写'}
          onClick={onClose}
        >
          <IconClose size={14} />
        </button>
      </div>

      <div className="composer-var-form">
        <div className="composer-var-fields">
          {request.variables.map((descriptor, idx) => {
            const inputId = `${baseId}-var-${idx}`;
            return (
              <div key={descriptor.name} className="composer-var-field">
                <label htmlFor={inputId} className="composer-var-label mono">
                  {descriptor.name}
                </label>
                <input
                  ref={idx === 0 ? firstInputRef : undefined}
                  id={inputId}
                  type="text"
                  className="composer-var-input"
                  value={values[descriptor.name] ?? ''}
                  placeholder={descriptor.defaultValue || (isEn ? `Enter ${descriptor.name}…` : `输入 ${descriptor.name}…`)}
                  onChange={(e) => setValues((prev) => ({ ...prev, [descriptor.name]: e.target.value }))}
                  onCompositionStart={localImeGuard.onCompositionStart}
                  onCompositionEnd={localImeGuard.onCompositionEnd}
                  onBlur={localImeGuard.onBlur}
                />
              </div>
            );
          })}
        </div>

        <div className="composer-var-preview" aria-label={isEn ? 'Expanded prompt preview' : '展开预览'}>
          {previewText}
        </div>

        <div className="composer-var-actions">
          <button type="button" className="btn btn-compact btn-subtle" onClick={onClose}>
            <span>{isEn ? 'Cancel' : '取消'}</span>
          </button>
          <button type="button" className="btn btn-compact btn-primary" onClick={handleConfirm}>
            <IconCheck size={14} />
            <span>{request.mode === 'send' ? (isEn ? 'Send' : '发送') : (isEn ? 'Insert' : '插入')}</span>
          </button>
        </div>
      </div>
    </div>
  );
}
