/**
 * Osmat Compact Assistant Persona Selectors (`ComposerPersonaPicker.tsx`).
 * - `WelcomePersonaSelector`: compact pill bar for `OsmatWelcome` when personas exist
 * - `ComposerPersonaToolbarControl` & `useComposerPersonaControl`: compact toolbar picker for `ComposerToolbar`
 * Author: Tanner
 */
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { UserRound } from 'lucide-react';
import type { AssistantPersona } from '@osmat/protocol';
import { updateProductSession } from '../state/productApiClient';
import type { OsmatProductStore } from '../types/product';
import { IconCheck, IconChevronDown, IconClose } from './Icons';
import { registerOverlayBackHandler } from './Primitives';

export interface ComposerPersonaToolbarConfig {
  personas: readonly AssistantPersona[];
  activePersonaId: string | null;
  activePersonaName: string | null;
  hasCustomSnapshot: boolean;
  customSnapshotInstruction?: string;
  isEn: boolean;
  open: boolean;
  disabled?: boolean;
  onToggle: () => void;
  onClose: () => void;
  onSelect: (personaId: string | null) => void;
  onOpenManage?: () => void;
}

export function useComposerPersonaControl(params: {
  store: OsmatProductStore;
  isEn: boolean;
  disabled?: boolean;
  onWillOpen?: () => void;
}): ComposerPersonaToolbarConfig | undefined {
  const { store, isEn, disabled = false, onWillOpen } = params;
  const [open, setOpen] = useState(false);
  const personas = store.settings?.assistantPersonas ?? [];
  const activeSession = store.activeSession;
  const rawActivePersonaId = activeSession ? activeSession.assistantId : store.selectedAssistantId;
  const activePersonaId = typeof rawActivePersonaId === 'string' && rawActivePersonaId.trim()
    ? rawActivePersonaId.trim()
    : null;
  const matchedPersona = useMemo(
    () => (activePersonaId ? personas.find((p) => p.id === activePersonaId) ?? null : null),
    [personas, activePersonaId],
  );
  const customSnapshotInstruction = activeSession?.assistantInstruction?.trim() || undefined;
  const hasCustomSnapshot = Boolean(customSnapshotInstruction) && !matchedPersona;

  useEffect(() => {
    setOpen(false);
  }, [activeSession?.sessionId]);

  const handleSelect = useCallback((nextId: string | null) => {
    setOpen(false);
    const nextPersona = nextId ? personas.find((p) => p.id === nextId) ?? null : null;
    if (!activeSession) {
      store.setSelectedAssistantId?.(nextPersona ? nextPersona.id : '');
      return;
    }
    const sid = activeSession.sessionId;
    const patch = nextPersona
      ? { assistantId: nextPersona.id, assistantInstruction: nextPersona.systemInstruction }
      : { assistantId: '', assistantInstruction: '' };
    store.applySessionPatch?.(sid, activeSession, {
      assistantId: nextPersona?.id,
      assistantInstruction: nextPersona?.systemInstruction,
    });
    void updateProductSession(sid, patch).then((updated) => {
      if (updated) store.applySessionPatch?.(sid, updated);
    }).catch(() => {});
  }, [activeSession, personas, store]);

  const handleToggle = useCallback(() => {
    setOpen((prev) => {
      if (!prev) onWillOpen?.();
      return !prev;
    });
  }, [onWillOpen]);

  const handleClose = useCallback(() => setOpen(false), []);

  return useMemo<ComposerPersonaToolbarConfig | undefined>(() => {
    if (personas.length === 0 && !matchedPersona && !hasCustomSnapshot) return undefined;
    return {
      personas,
      activePersonaId,
      activePersonaName: matchedPersona?.name ?? (hasCustomSnapshot ? (isEn ? 'Custom' : '自定义角色') : null),
      hasCustomSnapshot,
      customSnapshotInstruction,
      isEn,
      open,
      disabled,
      onToggle: handleToggle,
      onClose: handleClose,
      onSelect: handleSelect,
      onOpenManage: () => {
        setOpen(false);
        store.setActivePage('prompts');
      },
    };
  }, [
    personas, activePersonaId, matchedPersona, hasCustomSnapshot, customSnapshotInstruction,
    isEn, open, disabled, handleToggle, handleClose, handleSelect, store,
  ]);
}

export function ComposerPersonaToolbarControl({ config }: { config: ComposerPersonaToolbarConfig }) {
  const wrapRef = useRef<HTMLDivElement | null>(null);
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const popoverRef = useRef<HTMLDivElement | null>(null);
  const pointerOutsideRef = useRef(false);
  const skipFocusRestoreRef = useRef(false);
  const {
    personas, activePersonaId, activePersonaName, hasCustomSnapshot, customSnapshotInstruction,
    isEn, open, disabled, onToggle, onClose, onSelect, onOpenManage,
  } = config;

  const restoreTriggerFocus = useCallback((popoverNode?: HTMLDivElement | null) => {
    const container = popoverNode ?? popoverRef.current;
    const active = typeof document !== 'undefined' ? document.activeElement : null;
    if (!container || !active || !container.contains(active)) return;
    const trigger = triggerRef.current;
    if (trigger && trigger.isConnected !== false && !trigger.disabled) {
      trigger.focus({ preventScroll: true });
    }
  }, []);

  const closeRestoringFocus = useCallback(() => {
    pointerOutsideRef.current = false;
    restoreTriggerFocus();
    onClose();
  }, [onClose, restoreTriggerFocus]);

  const selectRestoringFocus = useCallback((personaId: string | null) => {
    pointerOutsideRef.current = false;
    restoreTriggerFocus();
    onSelect(personaId);
  }, [onSelect, restoreTriggerFocus]);

  const handleOpenManage = useCallback(() => {
    skipFocusRestoreRef.current = true;
    onOpenManage?.();
  }, [onOpenManage]);

  useLayoutEffect(() => {
    if (!open) return;
    pointerOutsideRef.current = false;
    skipFocusRestoreRef.current = false;
    const popoverNode = popoverRef.current;
    return () => {
      const shouldSkip = pointerOutsideRef.current || skipFocusRestoreRef.current;
      pointerOutsideRef.current = false;
      skipFocusRestoreRef.current = false;
      if (shouldSkip) return;
      restoreTriggerFocus(popoverNode ?? popoverRef.current);
    };
  }, [open, restoreTriggerFocus]);

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (e: PointerEvent) => {
      const target = e.target as Node | null;
      const targetEl = target instanceof Element ? target : null;
      if (!target) return;
      if (wrapRef.current?.contains(target) || targetEl?.closest('[data-composer-popover="persona-picker"]')) return;
      pointerOutsideRef.current = true;
      onClose();
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.isComposing || e.keyCode === 229) return;
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        closeRestoringFocus();
      }
    };
    const unregBack = registerOverlayBackHandler(closeRestoringFocus);
    document.addEventListener('pointerdown', onPointerDown);
    document.addEventListener('keydown', onKeyDown, true);
    return () => {
      unregBack();
      document.removeEventListener('pointerdown', onPointerDown);
      document.removeEventListener('keydown', onKeyDown, true);
    };
  }, [open, onClose, closeRestoringFocus]);

  const triggerLabel = activePersonaName || (isEn ? 'Persona' : '角色');
  const hasMatchedPersona = Boolean(activePersonaId && personas.some((p) => p.id === activePersonaId));
  const isDefaultSelected = !hasMatchedPersona && !hasCustomSnapshot;

  return (
    <div ref={wrapRef} className="composer-prompt-wrap">
      <button
        ref={triggerRef}
        type="button"
        className={`composer-tool-btn${open || activePersonaName ? ' active' : ''}`}
        disabled={disabled}
        aria-expanded={open}
        aria-label={isEn ? `Assistant persona: ${triggerLabel}` : `助手角色：${triggerLabel}`}
        title={isEn ? `Assistant persona: ${triggerLabel}` : `助手角色：${triggerLabel}`}
        onClick={onToggle}
      >
        <UserRound size={15} strokeWidth={1.85} aria-hidden="true" />
        <span className="composer-tool-label" style={{ maxWidth: 96, overflow: 'hidden', textOverflow: 'ellipsis' }}>
          {triggerLabel}
        </span>
        <IconChevronDown size={12} className="composer-tool-caret" />
      </button>

      {open ? (
        <div
          ref={popoverRef}
          className="composer-prompt-popover"
          data-composer-popover="persona-picker"
          role="dialog"
          aria-label={isEn ? 'Assistant personas' : '助手角色'}
        >
          <div className="composer-prompt-head">
            <strong className="composer-prompt-title">{isEn ? 'Assistant Persona' : '助手角色'}</strong>
            <div className="composer-prompt-head-actions">
              {onOpenManage ? (
                <button type="button" className="composer-prompt-scope-btn" onClick={handleOpenManage}>
                  {isEn ? 'Manage' : '管理'}
                </button>
              ) : null}
              <button
                type="button"
                className="composer-prompt-icon-btn"
                aria-label={isEn ? 'Close persona picker' : '关闭角色选择'}
                onClick={closeRestoringFocus}
              >
                <IconClose size={14} />
              </button>
            </div>
          </div>
          <div className="composer-prompt-list" role="listbox" aria-label={isEn ? 'Saved personas' : '已保存角色'}>
            <button
              type="button"
              role="option"
              aria-selected={isDefaultSelected}
              className={`composer-prompt-item${isDefaultSelected ? ' is-active' : ''}`}
              data-persona-option="default"
              onClick={() => selectRestoringFocus(null)}
            >
              <span className="composer-prompt-item-head">
                <span className="composer-prompt-item-title">{isEn ? 'Default (no persona)' : '默认（不使用角色）'}</span>
                {isDefaultSelected ? <IconCheck size={14} /> : null}
              </span>
              <span className="composer-prompt-item-desc">
                {isEn ? 'Use global start instruction and session defaults.' : '使用全局起始指令与默认会话参数。'}
              </span>
            </button>
            {hasCustomSnapshot ? (
              <button
                type="button"
                role="option"
                aria-selected={true}
                className="composer-prompt-item is-active"
                data-persona-option="custom"
                onClick={closeRestoringFocus}
              >
                <span className="composer-prompt-item-head">
                  <span className="composer-prompt-item-title">{activePersonaName || (isEn ? 'Custom' : '自定义角色')}</span>
                  <IconCheck size={14} />
                </span>
                <span className="composer-prompt-item-desc">
                  {customSnapshotInstruction || (isEn ? 'Current session custom instruction snapshot.' : '当前会话保留的自定义指令快照。')}
                </span>
              </button>
            ) : null}
            {personas.map((persona) => {
              const selected = persona.id === activePersonaId;
              return (
                <button
                  key={persona.id}
                  type="button"
                  role="option"
                  aria-selected={selected}
                  className={`composer-prompt-item${selected ? ' is-active' : ''}`}
                  data-persona-option={persona.id}
                  onClick={() => selectRestoringFocus(persona.id)}
                >
                  <span className="composer-prompt-item-head">
                    <span className="composer-prompt-item-title">{persona.name}</span>
                    {selected ? <IconCheck size={14} /> : null}
                  </span>
                  <span className="composer-prompt-item-desc">
                    {persona.description || persona.systemInstruction}
                  </span>
                </button>
              );
            })}
          </div>
        </div>
      ) : null}
    </div>
  );
}

export function WelcomePersonaSelector({ store, isEn }: { store: OsmatProductStore; isEn: boolean }) {
  const personas = store.settings?.assistantPersonas ?? [];
  if (personas.length === 0) return null;
  const rawActiveId = store.selectedAssistantId?.trim() || null;
  const activeId = rawActiveId && personas.some((p) => p.id === rawActiveId) ? rawActiveId : null;

  return (
    <div
      className="prompt-snippet-agents"
      role="group"
      aria-label={isEn ? 'Select assistant persona' : '选择助手角色'}
      style={{ justifyContent: 'center', maxWidth: '100%', padding: '0 4px' }}
    >
      <button
        type="button"
        className={`prompt-agent-chip${!activeId ? ' is-selected' : ''}`}
        aria-pressed={!activeId}
        onClick={() => store.setSelectedAssistantId?.('')}
      >
        {isEn ? 'Default' : '默认'}
      </button>
      {personas.slice(0, 8).map((persona) => {
        const active = activeId === persona.id;
        return (
          <button
            key={persona.id}
            type="button"
            className={`prompt-agent-chip${active ? ' is-selected' : ''}`}
            aria-pressed={active}
            title={persona.description || persona.systemInstruction}
            onClick={() => store.setSelectedAssistantId?.(active ? '' : persona.id)}
          >
            {persona.name}
          </button>
        );
      })}
    </div>
  );
}
