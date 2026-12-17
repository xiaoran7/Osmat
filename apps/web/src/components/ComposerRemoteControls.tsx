/**
 * Osmat — Remote AgentHub Launch Controls (Agent, Model, Effort, Permission) (`ComposerRemoteControls.tsx`).
 * Keeps model, thinking effort, and permission controls accessible in the main composer
 * whenever an AgentHub workstation/agent target is selected — matching AgentHub Web parity.
 * Author: Tanner
 */
import { useEffect, useMemo, useRef, useState, type CSSProperties, type RefObject } from 'react';
import { createPortal } from 'react-dom';
import {
  formatRemoteModelTriggerLabel,
  type RemoteAgentModelChoice,
} from '../lib/agenthubWorkspaceFormat';
import { useComposerPopoverStyle } from './ComposerModelPopover';
import { ComposerEffortButton } from './ComposerEffortOptions';
import { ComposerEffortPopover } from './ComposerToolsPopovers';
import { IconCheck, IconChevronDown, IconClose, IconImage, IconPaperclip, IconSearch, IconSlash, IconSpark, IconStop } from './Icons';
import { ComposerPermissionButton } from './ComposerToolbar';
import { ModelVendorIcon } from './ModelVendorIcon';
import { COMPOSER_PERMISSIONS, type ComposerPermission } from '../lib/composerPermissions';

export function RemoteModelPickerPopover({
  open,
  options,
  selectedModelId,
  agentLabel,
  isEn,
  isMobile,
  anchorRef,
  composerCardRef,
  onSelectModel,
  onClose,
}: {
  open: boolean;
  options: ReadonlyArray<RemoteAgentModelChoice>;
  selectedModelId: string;
  agentLabel: string;
  isEn: boolean;
  isMobile: boolean;
  anchorRef: RefObject<HTMLElement | null>;
  composerCardRef: RefObject<HTMLElement | null>;
  onSelectModel: (modelId: string) => void;
  onClose: () => void;
}) {
  const [query, setQuery] = useState('');
  const inputRef = useRef<HTMLInputElement | null>(null);
  const boxStyle = useComposerPopoverStyle({ open, anchorRef, composerCardRef, isMobile, desiredDesktopWidth: 286 });

  useEffect(() => {
    if (!open) {
      setQuery('');
      return;
    }
    if (!isMobile) {
      window.requestAnimationFrame(() => inputRef.current?.focus({ preventScroll: true }));
    }
  }, [isMobile, open]);

  const trimmed = query.trim();
  const filtered = useMemo(() => {
    if (!trimmed) return options;
    const q = trimmed.toLowerCase();
    return options.filter(
      (opt) => opt.id.toLowerCase().includes(q) || opt.displayName.toLowerCase().includes(q),
    );
  }, [options, trimmed]);

  const canOfferCustom = useMemo(() => {
    if (!trimmed) return false;
    const q = trimmed.toLowerCase();
    return !options.some((opt) => opt.id.toLowerCase() === q);
  }, [options, trimmed]);

  if (!open || typeof document === 'undefined') return null;

  return createPortal(
    <div
      data-composer-popover="remote-model"
      className="remote-attach-popover composer-ws-popover is-portaled"
      role="menu"
      aria-label={isEn ? 'Select model' : '选择模型'}
      style={boxStyle ?? { position: 'fixed', left: 12, right: 12, bottom: 92, visibility: 'hidden' }}
    >
      <div className="composer-remote-section-label" style={{ padding: '4px 6px 6px' }}>
        <span>{isEn ? `${agentLabel} Models` : `${agentLabel} 可选模型`}</span>
        <span className="tabular muted-text">{Math.max(0, options.length - 1)}</span>
      </div>
      <div className="composer-ws-search" style={{ margin: '0 2px 6px' }}>
        <IconSearch size={13} className="composer-ws-search-icon" />
        <input
          ref={inputRef}
          type="search"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          onKeyDown={(e) => {
            if (e.nativeEvent.isComposing) return;
            if (e.key === 'Enter' && trimmed) {
              e.preventDefault();
              const pick = filtered[0]?.id ?? trimmed;
              onSelectModel(pick);
              onClose();
            }
          }}
          placeholder={isEn ? 'Filter or type model ID…' : '筛选或输入自定义模型 ID…'}
          aria-label={isEn ? 'Filter or enter custom model ID' : '筛选或输入模型 ID'}
        />
        {query ? (
          <button type="button" className="remote-search-clear" onClick={() => setQuery('')} aria-label={isEn ? 'Clear' : '清空'}>
            <IconClose size={11} />
          </button>
        ) : null}
      </div>
      <div className="composer-ws-list" style={{ maxHeight: 260 }}>
        {filtered.map((opt) => {
          const active = selectedModelId === opt.id;
          return (
            <button
              key={opt.id || '__default__'}
              type="button"
              role="menuitemradio"
              aria-checked={active}
              className="composer-ws-item"
              onClick={() => {
                onSelectModel(opt.id);
                onClose();
              }}
            >
              {opt.id ? (
                <ModelVendorIcon modelId={opt.id} displayName={opt.displayName} size={14} />
              ) : (
                <IconSpark size={13} className="composer-ws-item-icon" />
              )}
              <span className="composer-ws-item-main">
                <span className="composer-ws-item-title-row">
                  <strong>{opt.displayName}</strong>
                </span>
                {opt.id && opt.displayName !== opt.id ? <small className="mono">{opt.id}</small> : null}
              </span>
              {active ? <IconCheck size={14} className="composer-ws-item-check" /> : null}
            </button>
          );
        })}
        {canOfferCustom ? (
          <button
            type="button"
            className="composer-ws-item"
            onClick={() => {
              onSelectModel(trimmed);
              onClose();
            }}
          >
            <IconSpark size={13} className="composer-ws-item-icon" />
            <span className="composer-ws-item-main">
              <span className="composer-ws-item-title-row">
                <strong>{isEn ? `Use "${trimmed}"` : `使用自定义模型：${trimmed}`}</strong>
              </span>
            </span>
          </button>
        ) : null}
        {options.length <= 1 && !trimmed ? (
          <div className="composer-ctx-empty" style={{ padding: '8px 10px' }}>
            <span>
              {isEn
                ? 'Runner has not published an explicit model list for this agent yet. You can keep Default or type a model ID above.'
                : '当前工作站暂未上报该引擎的细分子模型，可保持“默认模型”或在上方直接输入模型 ID。'}
            </span>
          </div>
        ) : null}
      </div>
    </div>,
    document.body,
  );
}

export function ComposerRemoteLaunchToolbarLeft({
  agentLabel,
  selectedModelId,
  effort,
  supportedEfforts,
  modelOptions,
  openMenu,
  isEn,
  isMobile,
  composerCardRef,
  onToggleMenu,
  onSelectModel,
  onSelectEffort,
  onCloseMenu,
}: {
  agentLabel: string;
  selectedModelId: string;
  effort: string;
  supportedEfforts: readonly string[] | undefined;
  modelOptions: ReadonlyArray<RemoteAgentModelChoice>;
  openMenu: string | null;
  isEn: boolean;
  isMobile: boolean;
  composerCardRef: RefObject<HTMLElement | null>;
  onToggleMenu: (menu: 'remote-model' | 'remote-effort') => void;
  onSelectModel: (modelId: string) => void;
  onSelectEffort: (nextEffort: string) => void;
  onCloseMenu: () => void;
}) {
  const modelWrapRef = useRef<HTMLDivElement | null>(null);
  const effortWrapRef = useRef<HTMLDivElement | null>(null);

  const modelLabel = formatRemoteModelTriggerLabel(selectedModelId, modelOptions, undefined, isEn);

  return (
    <>
      <div ref={modelWrapRef} className="composer-tier-wrap is-model-wrap" data-composer-popover="remote-model-trigger">
        <button
          type="button"
          className="composer-tool-btn is-model"
          aria-expanded={openMenu === 'remote-model'}
          aria-label={isEn ? 'Select AgentHub model' : '选择 AgentHub 模型'}
          aria-description={modelLabel}
          title={selectedModelId || modelLabel}
          onClick={() => onToggleMenu('remote-model')}
        >
          <ModelVendorIcon modelId={selectedModelId} displayName={modelLabel} size={16} />
          <span className="composer-model-label">{modelLabel}</span>
          <IconChevronDown size={12} className="composer-tool-caret" />
        </button>
        <RemoteModelPickerPopover
          open={openMenu === 'remote-model'}
          options={modelOptions}
          selectedModelId={selectedModelId}
          agentLabel={agentLabel}
          isEn={isEn}
          isMobile={isMobile}
          anchorRef={modelWrapRef}
          composerCardRef={composerCardRef}
          onSelectModel={onSelectModel}
          onClose={onCloseMenu}
        />
      </div>

      <div ref={effortWrapRef} className="composer-tier-wrap" data-composer-popover="remote-effort-trigger">
        <ComposerEffortButton value={effort} isEn={isEn} open={openMenu === 'remote-effort'}
          onClick={() => onToggleMenu('remote-effort')} />
        {openMenu === 'remote-effort' ? (
          <ComposerEffortPopover value={effort} supported={supportedEfforts} isEn={isEn} onSelect={onSelectEffort}
            isMobile={isMobile} anchorRef={effortWrapRef} composerCardRef={composerCardRef}
            modelLabel={modelLabel} onOpenModel={() => onToggleMenu('remote-model')} />
        ) : null}
      </div>
    </>
  );
}

export function ComposerRemoteLaunchPermissionControl({
  permissionMode,
  openMenu,
  isEn,
  isMobile,
  composerCardRef,
  onToggleMenu,
  onSelectPermission,
  onCloseMenu,
}: {
  permissionMode: ComposerPermission;
  openMenu: string | null;
  isEn: boolean;
  isMobile: boolean;
  composerCardRef: RefObject<HTMLElement | null>;
  onToggleMenu: (menu: 'remote-permission') => void;
  onSelectPermission: (mode: ComposerPermission) => void;
  onCloseMenu: () => void;
}) {
  const wrapRef = useRef<HTMLDivElement | null>(null);
  const boxStyle = useComposerPopoverStyle({
    open: openMenu === 'remote-permission', anchorRef: wrapRef, composerCardRef,
    isMobile, desiredDesktopWidth: 252, align: 'end',
  });

  return (
    <div ref={wrapRef} className="composer-tier-wrap" data-composer-popover="remote-perm-trigger">
      <ComposerPermissionButton mode={permissionMode} isEn={isEn} open={openMenu === 'remote-permission'}
        onClick={() => onToggleMenu('remote-permission')} />
      {openMenu === 'remote-permission' && typeof document !== 'undefined'
        ? createPortal(
            <div
              data-composer-popover="remote-permission"
              className="remote-attach-popover composer-ws-popover is-portaled"
              role="menu"
              aria-label={isEn ? 'Permission mode' : '权限模式'}
              style={boxStyle ?? { position: 'fixed', left: 12, right: 12, bottom: 92, visibility: 'hidden' }}
            >
              <div className="composer-ws-list">
                {COMPOSER_PERMISSIONS.map((opt) => {
                  const active = permissionMode === opt.id;
                  return (
                    <button
                      key={opt.id}
                      type="button"
                      role="menuitemradio"
                      aria-checked={active}
                      className="composer-ws-item"
                      onClick={() => {
                        onSelectPermission(opt.id);
                        onCloseMenu();
                      }}
                    >
                      <span className="composer-ws-item-main">
                        <span className="composer-ws-item-title-row">
                          <strong>{isEn ? opt.en : opt.zh}</strong>
                        </span>
                        <small>{isEn ? opt.descEn : opt.descZh}</small>
                      </span>
                      {active ? <IconCheck size={14} className="composer-ws-item-check" /> : null}
                    </button>
                  );
                })}
              </div>
            </div>,
            document.body,
          )
        : null}
    </div>
  );
}

export function AgentHubComposerPopover({
  openPopover,
  popoverRef,
  popoverStyle,
  isEn,
  permissionMode,
  onUploadImages,
  onUploadFiles,
  onStop,
  onOpenSlash,
  onSelectPermission,
  onClose,
}: {
  openPopover: 'attach' | 'perm' | null;
  popoverRef: RefObject<HTMLDivElement | null>;
  popoverStyle: CSSProperties | null;
  isEn: boolean;
  permissionMode: ComposerPermission;
  onUploadImages: () => void;
  onUploadFiles: () => void;
  onStop?: () => void;
  onOpenSlash: () => void;
  onSelectPermission: (next: ComposerPermission) => void;
  onClose: () => void;
}) {
  if (!openPopover || typeof document === 'undefined') return null;
  const fallbackPos: CSSProperties = { position: 'fixed', left: 12, right: 12, bottom: 92, visibility: 'hidden' };

  return createPortal(
    openPopover === 'attach' ? (
      <div
        ref={popoverRef}
        data-ah-composer-popover="attach"
        className="ah-composer-popover is-portaled"
        role="menu"
        aria-label={isEn ? 'Attachments and commands' : '附件与快捷入口'}
        style={popoverStyle ?? fallbackPos}
      >
        <button type="button" className="ah-composer-popover-item" role="menuitem" onClick={onUploadImages}>
          <IconImage size={14} />
          <span>{isEn ? 'Photos' : '照片'}</span>
        </button>
        <button type="button" className="ah-composer-popover-item" role="menuitem" onClick={onUploadFiles}>
          <IconPaperclip size={14} />
          <span>{isEn ? 'Upload files' : '上传文件'}</span>
        </button>
        <button type="button" className="ah-composer-popover-item" role="menuitem" onClick={onOpenSlash}>
          <IconSlash size={14} />
          <span>{isEn ? 'Native slash commands (/)' : '原生斜杠命令 (/)'}</span>
        </button>
        {onStop && <button type="button" className="ah-composer-popover-item" role="menuitem" onClick={() => { onClose(); onStop(); }}>
          <IconStop size={14} />
          <span>{isEn ? 'Stop current task' : '停止当前任务'}</span>
        </button>}
      </div>
    ) : (
      <div
        ref={popoverRef}
        data-ah-composer-popover="perm"
        className="ah-composer-popover is-portaled"
        role="menu"
        aria-label={isEn ? 'Permission mode' : '权限模式'}
        style={popoverStyle ?? fallbackPos}
      >
        {COMPOSER_PERMISSIONS.map((opt) => {
          const active = permissionMode === opt.id;
          return (
            <button
              key={opt.id}
              type="button"
              role="menuitemradio"
              aria-checked={active}
              className="ah-composer-popover-item"
              onClick={() => {
                onSelectPermission(opt.id);
                onClose();
              }}
            >
              <span className="composer-tier-option-main">
                <strong>{isEn ? opt.en : opt.zh}</strong>
                <small>{isEn ? opt.descEn : opt.descZh}</small>
              </span>
              {active ? <IconCheck size={13} /> : null}
            </button>
          );
        })}
      </div>
    ),
    document.body,
  );
}
