/**
 * Osmat — Remote AgentHub Launch Controls (Agent, Model, Effort, Permission) (`ComposerRemoteControls.tsx`).
 * Keeps model, thinking effort, and permission controls accessible in the main composer
 * whenever an AgentHub workstation/agent target is selected — matching AgentHub Web parity.
 * Author: Tanner
 */
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type RefObject } from 'react';
import { createPortal } from 'react-dom';
import type { ReasoningEffort } from '@osmat/protocol';
import type { RemoteRunnerInfo } from '../lib/agenthubRemoteClient';
import {
  formatRemoteModelTriggerLabel,
  type RemoteAgentChoice,
  type RemoteAgentModelChoice,
} from '../lib/agenthubWorkspaceFormat';
import { getActiveCssZoom } from '../utils/tauriHostBridge';
import type { ProductEffortLevel } from '../types/product';
import { AgentHubBrandIcon } from './AgentHubBrandIcon';
import { computeComposerPopoverBounds } from './ComposerModelPopover';
import { composerEffortLabel, ComposerEffortOptions } from './ComposerEffortOptions';
import { ComposerRemoteAgentPopover } from './ComposerRemoteTargetPicker';
import { IconCheck, IconClose, IconImage, IconPaperclip, IconSearch, IconShieldKey, IconSlash, IconSpark } from './Icons';
import { ModelVendorIcon } from './ModelVendorIcon';
import { COMPOSER_PERMISSIONS, composerPermission, type ComposerPermission } from '../lib/composerPermissions';

export type RemoteLaunchOpenMenu =
  | 'remote-agent'
  | 'remote-model'
  | 'remote-effort'
  | 'remote-permission'
  | null;

function useRemotePopoverStyle(
  open: boolean,
  anchorRef: RefObject<HTMLElement | null>,
  composerCardRef: RefObject<HTMLElement | null>,
  panelRef: RefObject<HTMLDivElement | null>,
  isMobile: boolean,
  desiredDesktopWidth: number,
  alignRight = false,
): CSSProperties | null {
  const [boxStyle, setBoxStyle] = useState<CSSProperties | null>(null);

  const measure = useCallback(() => {
    if (!open || typeof window === 'undefined') return;
    const bounds = computeComposerPopoverBounds({
      vpW: Math.round(window.visualViewport?.width ?? window.innerWidth),
      vpH: Math.round(window.visualViewport?.height ?? window.innerHeight),
      windowInnerH: window.innerHeight,
      isMobile,
      triggerRect: anchorRef.current?.getBoundingClientRect() ?? null,
      cardRect: composerCardRef.current?.getBoundingClientRect() ?? null,
      desiredDesktopWidth,
      alignRight,
      cssZoom: getActiveCssZoom(),
    });
    if (!bounds) return;
    const next: CSSProperties = {
      position: 'fixed',
      left: `${bounds.left}px`,
      right: bounds.right === 'auto' ? 'auto' : `${bounds.right}px`,
      bottom: `${bounds.bottom}px`,
      top: 'auto',
      width: bounds.width === 'auto' ? 'auto' : `${bounds.width}px`,
      ...(bounds.width === 'auto' ? { maxWidth: 'none' } : {}),
      maxHeight: `${bounds.maxHeight}px`,
    };
    setBoxStyle((prev) =>
      prev &&
      prev.left === next.left &&
      prev.right === next.right &&
      prev.bottom === next.bottom &&
      prev.width === next.width &&
      prev.maxHeight === next.maxHeight
        ? prev
        : next,
    );
  }, [alignRight, anchorRef, composerCardRef, desiredDesktopWidth, isMobile, open]);

  useLayoutEffect(() => {
    if (!open) {
      setBoxStyle(null);
      return;
    }
    measure();
  }, [measure, open]);

  useEffect(() => {
    if (!open) return;
    let rafId: number | null = null;
    const onReflow = (evt?: Event) => {
      if (evt?.type === 'scroll' && evt.target instanceof Node && panelRef.current?.contains(evt.target)) return;
      if (rafId !== null) return;
      rafId = window.requestAnimationFrame(() => {
        rafId = null;
        measure();
      });
    };
    window.addEventListener('resize', onReflow, { passive: true });
    window.addEventListener('scroll', onReflow, { capture: true, passive: true });
    window.visualViewport?.addEventListener('resize', onReflow);
    return () => {
      if (rafId !== null) window.cancelAnimationFrame(rafId);
      window.removeEventListener('resize', onReflow);
      window.removeEventListener('scroll', onReflow, true);
      window.visualViewport?.removeEventListener('resize', onReflow);
    };
  }, [measure, open, panelRef]);

  return boxStyle;
}

function CaretIcon({ size = 10 }: { size?: number }) {
  return (
    <svg
      className="composer-tool-caret"
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      style={{ flexShrink: 0, opacity: 0.65 }}
    >
      <polyline points="6 9 12 15 18 9" />
    </svg>
  );
}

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
  const panelRef = useRef<HTMLDivElement | null>(null);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const boxStyle = useRemotePopoverStyle(open, anchorRef, composerCardRef, panelRef, isMobile, 286, false);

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
      ref={panelRef}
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
            if (e.key === 'Enter' && trimmed) {
              e.preventDefault();
              const pick = filtered[0]?.id ?? trimmed;
              onSelectModel(pick);
              onClose();
            } else if (e.key === 'Escape') {
              e.preventDefault();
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
              className={`composer-ws-item${active ? ' active' : ''}`}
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
  runner,
  agentId,
  agentLabel,
  excludeOsmat = false,
  selectedModelId,
  effort,
  supportedEfforts,
  modelOptions,
  openMenu,
  isEn,
  isMobile,
  composerCardRef,
  onToggleMenu,
  onSelectAgent,
  onSelectModel,
  onSelectEffort,
  onCloseMenu,
}: {
  runner: RemoteRunnerInfo | null;
  agentId: string;
  agentLabel: string;
  excludeOsmat?: boolean;
  selectedModelId: string;
  effort: ProductEffortLevel;
  supportedEfforts: ReasoningEffort[];
  modelOptions: ReadonlyArray<RemoteAgentModelChoice>;
  openMenu: string | null;
  isEn: boolean;
  isMobile: boolean;
  composerCardRef: RefObject<HTMLElement | null>;
  onToggleMenu: (menu: Exclude<RemoteLaunchOpenMenu, null>) => void;
  onSelectAgent: (choice: RemoteAgentChoice) => void;
  onSelectModel: (modelId: string) => void;
  onSelectEffort: (nextEffort: ProductEffortLevel) => void;
  onCloseMenu: () => void;
}) {
  const agentWrapRef = useRef<HTMLDivElement | null>(null);
  const modelWrapRef = useRef<HTMLDivElement | null>(null);
  const effortWrapRef = useRef<HTMLDivElement | null>(null);
  const effortPanelRef = useRef<HTMLDivElement | null>(null);

  const modelLabel = formatRemoteModelTriggerLabel(selectedModelId, modelOptions, undefined, isEn);
  const effortLabel = composerEffortLabel(effort, isEn);
  const effortBoxStyle = useRemotePopoverStyle(
    openMenu === 'remote-effort',
    effortWrapRef,
    composerCardRef,
    effortPanelRef,
    isMobile,
    312,
    false,
  );

  return (
    <>
      <div ref={agentWrapRef} className="composer-tier-wrap" style={{ minWidth: 0 }} data-composer-popover="remote-agent-trigger">
        <button
          type="button"
          className={`composer-tool-btn is-model is-remote-agent-trigger${openMenu === 'remote-agent' ? ' active' : ''}`}
          aria-expanded={openMenu === 'remote-agent'}
          aria-label={isEn ? 'Select AgentHub launch agent' : '选择 AgentHub 启动引擎'}
          onClick={() => onToggleMenu('remote-agent')}
        >
          <AgentHubBrandIcon agent={agentId} size={15} />
          <span className="composer-model-label">{agentLabel}</span>
          <CaretIcon size={11} />
        </button>
        {openMenu === 'remote-agent' ? (
          <ComposerRemoteAgentPopover
            runner={runner}
            currentAgentId={agentId}
            excludeOsmat={excludeOsmat}
            isEn={isEn}
            isMobile={isMobile}
            anchorRef={agentWrapRef}
            composerCardRef={composerCardRef}
            onSelectAgent={onSelectAgent}
            onClose={onCloseMenu}
          />
        ) : null}
      </div>

      <div ref={modelWrapRef} className="composer-tier-wrap" style={{ minWidth: 0 }} data-composer-popover="remote-model-trigger">
        <button
          type="button"
          className={`composer-tool-btn is-model${openMenu === 'remote-model' ? ' active' : ''}`}
          aria-expanded={openMenu === 'remote-model'}
          aria-label={isEn ? 'Select AgentHub model' : '选择 AgentHub 模型'}
          title={selectedModelId || modelLabel}
          onClick={() => onToggleMenu('remote-model')}
        >
          {selectedModelId ? (
            <ModelVendorIcon modelId={selectedModelId} displayName={modelLabel} size={14} />
          ) : (
            <IconSpark size={13} className="optical-icon" />
          )}
          <span className="composer-model-label">{modelLabel}</span>
          <CaretIcon size={11} />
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
        <button
          type="button"
          className={`composer-tool-btn is-effort${openMenu === 'remote-effort' || Boolean(effort) ? ' active' : ''}`}
          aria-expanded={openMenu === 'remote-effort'}
          aria-label={isEn ? 'Thinking Effort' : '思考强度'}
          title={effortLabel}
          onClick={() => onToggleMenu('remote-effort')}
        >
          <IconSpark size={13} className="optical-icon" />
          <span className="composer-tool-label">{effortLabel}</span>
          <CaretIcon size={10} />
        </button>
        {openMenu === 'remote-effort' && typeof document !== 'undefined'
          ? createPortal(
              <div
                ref={effortPanelRef}
                data-composer-popover="remote-effort"
                className="remote-attach-popover ah-effort-bar is-portaled"
                style={effortBoxStyle ?? { position: 'fixed', left: 12, right: 12, bottom: 92, visibility: 'hidden' }}
              >
                <ComposerEffortOptions value={effort} supported={supportedEfforts} isEn={isEn} onSelect={(next) => { onSelectEffort(next); onCloseMenu(); }} />
              </div>,
              document.body,
            )
          : null}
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
  const panelRef = useRef<HTMLDivElement | null>(null);
  const currentPerm = composerPermission(permissionMode);
  const boxStyle = useRemotePopoverStyle(
    openMenu === 'remote-permission',
    wrapRef,
    composerCardRef,
    panelRef,
    isMobile,
    252,
    true,
  );

  return (
    <div ref={wrapRef} className="composer-tier-wrap" data-composer-popover="remote-perm-trigger">
      <button
        type="button"
        className={`composer-tool-btn is-permission${openMenu === 'remote-permission' || permissionMode === 'bypassPermissions' ? ' active' : ''}`}
        aria-expanded={openMenu === 'remote-permission'}
        aria-label={isEn ? 'Permissions' : '权限'}
        title={isEn ? currentPerm.en : currentPerm.zh}
        onClick={() => onToggleMenu('remote-permission')}
      >
        <IconShieldKey size={13} className="optical-icon" />
        <span className="composer-tool-label">{isEn ? currentPerm.shortEn : currentPerm.zh}</span>
        <CaretIcon size={10} />
      </button>
      {openMenu === 'remote-permission' && typeof document !== 'undefined'
        ? createPortal(
            <div
              ref={panelRef}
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
                      className={`composer-ws-item${active ? ' active' : ''}`}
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
  effort,
  supportedEfforts,
  onUploadImages,
  onUploadFiles,
  onOpenSlash,
  onSelectPermission,
  onSelectEffort,
  onClose,
}: {
  openPopover: 'attach' | 'perm' | 'effort' | null;
  popoverRef: RefObject<HTMLDivElement | null>;
  popoverStyle: CSSProperties | null;
  isEn: boolean;
  permissionMode: ComposerPermission;
  effort: ProductEffortLevel;
  supportedEfforts: ReasoningEffort[];
  onUploadImages: () => void;
  onUploadFiles: () => void;
  onOpenSlash: () => void;
  onSelectPermission: (next: ComposerPermission) => void;
  onSelectEffort: (next: ProductEffortLevel) => void;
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
      </div>
    ) : openPopover === 'effort' ? (
      <div
        ref={popoverRef}
        data-ah-composer-popover="effort"
        className="ah-composer-popover ah-effort-bar is-portaled"
        style={popoverStyle ?? fallbackPos}
      >
        <ComposerEffortOptions value={effort} supported={supportedEfforts} isEn={isEn} onSelect={(next) => { onSelectEffort(next); onClose(); }} />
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
              className={`ah-composer-popover-item${active ? ' active' : ''}`}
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
