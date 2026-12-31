/**
 * Osmat — Remote AgentHub Launch Controls (Agent, Model, Effort, Permission) (`ComposerRemoteControls.tsx`).
 * Keeps model, thinking effort, and permission controls accessible in the main composer
 * whenever an AgentHub workstation/agent target is selected — matching AgentHub Web parity.
 * Author: Tanner
 */
import { useEffect, useMemo, useRef, useState, type CSSProperties, type Dispatch, type MutableRefObject, type RefObject, type SetStateAction } from 'react';
import { createPortal } from 'react-dom';
import type { PromptSnippet, SlashCommandDocument } from '@osmat/protocol';
import type { RemoteContextUsage } from '@xiaoran7/agenthub-remote-core/fold';
import type { RemoteSessionInfo } from '../lib/agenthubRemoteClient';
import type { NativeSlashCommand } from '../lib/agentSlashCommands';
import type { RunningSendMode } from '../state/uiPreferences';
import type { RemoteDraft } from '../state/useRemotePromptQueue';
import type { RemoteAttachmentPayload } from '../lib/agentHubAttachmentIntake';
import type { QuotedSnippet } from '../types/product';
import {
  formatRemoteModelTriggerLabel,
  type RemoteAgentModelChoice,
} from '../lib/agenthubWorkspaceFormat';
import { getActiveConnectionInfo, resolveHubApiUrl, fetchProductJson } from '../state/productApiClient';
import { useComposerPopoverFocus, useComposerPopoverStyle } from './ComposerModelPopover';
import { ComposerModelControl } from './ComposerEffortOptions';
import { useImeCompositionGuard } from '../utils/useImeCompositionGuard';
import { buildMenuContainerProps } from '../utils/useAccessibleOverlay';
import { IconCheck, IconClose, IconImage, IconPaperclip, IconSearch, IconShieldKey, IconSlash, IconSpark, IconStop } from './Icons';
import { ComposerPermissionButton } from './ComposerToolbar';
import { ModelVendorIcon } from './ModelVendorIcon';
import { ScrollableCodeRegion } from './ScrollableCodeRegion';
import { COMPOSER_PERMISSIONS, type ComposerPermission } from '../lib/composerPermissions';

function RemoteModelList({
  options,
  selectedModelId,
  agentLabel,
  isEn,
  onSelectModel,
}: {
  options: ReadonlyArray<RemoteAgentModelChoice>;
  selectedModelId: string;
  agentLabel: string;
  isEn: boolean;
  onSelectModel: (modelId: string) => void;
}) {
  const [query, setQuery] = useState('');
  const menu = useRef<HTMLDivElement>(null);
  const imeGuard = useImeCompositionGuard({ scopeKey: agentLabel });
  const optionsKey = useMemo(() => options.map((opt) => opt.id).join('\0'), [options]);

  useEffect(() => {
    setQuery('');
  }, [agentLabel, optionsKey]);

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

  return (
    <>
      <div className="composer-ws-search">
        <IconSearch size={13} className="composer-ws-search-icon" />
        <input
          type="search"
          value={query}
          {...imeGuard.inputProps}
          onChange={(e) => setQuery(e.target.value)}
          onKeyDown={(e) => {
            if (imeGuard.isComposingKeyEvent(e)) return;
            if (e.key === 'ArrowDown') {
              const first = menu.current?.querySelector<HTMLButtonElement>('button:enabled');
              if (first) {
                e.preventDefault();
                first.focus();
              }
            }
            if (e.key === 'Enter' && trimmed) {
              e.preventDefault();
              const pick = filtered[0]?.id ?? trimmed;
              onSelectModel(pick);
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
      <div
        ref={menu}
        className="composer-ws-list"
        {...buildMenuContainerProps({ ariaLabel: agentLabel.trim() || (isEn ? 'Models' : '模型') })}
      >
        {filtered.map((opt) => {
          const active = selectedModelId === opt.id;
          return (
            <button
              key={opt.id || '__default__'}
              type="button"
              role="menuitemradio"
              aria-checked={active}
              title={opt.id || opt.displayName}
              className="composer-ws-item"
              onClick={() => {
                onSelectModel(opt.id);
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
              </span>
              {active ? <IconCheck size={14} className="composer-ws-item-check" /> : null}
            </button>
          );
        })}
        {canOfferCustom ? (
          <button
            type="button"
            role="menuitemradio"
            aria-checked={false}
            className="composer-ws-item"
            onClick={() => {
              onSelectModel(trimmed);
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
      </div>
      {options.length <= 1 && !trimmed ? (
        <div className="composer-ctx-empty" role="note" style={{ padding: '8px 10px' }}>
          <span>
            {isEn
              ? 'Runner has not published an explicit model list for this agent yet. You can keep Default or type a model ID above.'
              : '当前工作站暂未上报该引擎的细分子模型，可保持“默认模型”或在上方直接输入模型 ID。'}
          </span>
        </div>
      ) : null}
    </>
  );
}

export function RemoteModelControl({
  agentLabel,
  selectedModelId,
  sessionModel,
  effort,
  supportedEfforts,
  modelOptions,
  open,
  isEn,
  isMobile,
  composerCardRef,
  onToggle,
  onSelectModel,
  onSelectEffort,
}: {
  agentLabel: string;
  selectedModelId: string;
  sessionModel?: string;
  effort: string;
  supportedEfforts: readonly string[] | undefined;
  modelOptions: ReadonlyArray<RemoteAgentModelChoice>;
  open: boolean;
  isEn: boolean;
  isMobile: boolean;
  composerCardRef: RefObject<HTMLElement | null>;
  onToggle: () => void;
  onSelectModel: (modelId: string) => void;
  onSelectEffort: (nextEffort: string) => void;
}) {
  const modelLabel = formatRemoteModelTriggerLabel(selectedModelId, modelOptions, sessionModel, isEn);
  return (
    <ComposerModelControl value={effort} supported={supportedEfforts} onSelect={onSelectEffort} modelLabel={modelLabel}
      isEn={isEn} isMobile={isMobile} composerCardRef={composerCardRef} open={open} onToggle={onToggle}>
      {onClose => <RemoteModelList options={modelOptions} selectedModelId={selectedModelId || sessionModel || ''}
        agentLabel={agentLabel} isEn={isEn} onSelectModel={modelId => {
          onSelectModel(modelId);
          onClose();
        }} />}
    </ComposerModelControl>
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
  const popoverRef = useRef<HTMLDivElement | null>(null);
  const isOpen = openMenu === 'remote-permission';
  const boxStyle = useComposerPopoverStyle({
    open: isOpen, anchorRef: wrapRef, composerCardRef,
    isMobile, desiredDesktopWidth: 252, align: 'end',
  });
  useComposerPopoverFocus({
    open: isOpen,
    ready: Boolean(boxStyle),
    containerRef: popoverRef,
    triggerRef: wrapRef,
    onEscape: onCloseMenu,
  });

  return (
    <div ref={wrapRef} className="composer-tier-wrap" data-composer-popover="remote-perm-trigger">
      <ComposerPermissionButton mode={permissionMode} isEn={isEn} open={isOpen}
        onClick={() => onToggleMenu('remote-permission')} />
      {isOpen && typeof document !== 'undefined'
        ? createPortal(
            <div
              ref={popoverRef}
              data-composer-popover="remote-permission"
              className="remote-attach-popover composer-ws-popover is-portaled"
              {...buildMenuContainerProps({ ariaLabel: isEn ? 'Permission mode' : '权限模式' })}
              style={boxStyle ?? { position: 'fixed', left: 12, right: 12, bottom: 92, visibility: 'hidden' }}
            >
              <div className="composer-ws-list" role="none">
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

function MemoryDraftItem({ root, isEn, insert }: { root?: string; isEn: boolean; insert: (text: string) => void }) {
  const [preview, setPreview] = useState('');
  const [status, setStatus] = useState('');
  const latestRequest = useRef(0);
  const mode = getActiveConnectionInfo().mode;
  const phone = mode === 'android-standalone';
  if (!phone && (mode !== 'server-hub' || !root)) return null;
  const label = phone ? (isEn ? 'Phone summary' : '手机记忆摘要') : (isEn ? 'Workspace summary' : '工作区记忆摘要');
  async function load() {
    const request = ++latestRequest.current;
    setPreview('');
    setStatus(isEn ? 'Loading…' : '加载中…');
    const url = resolveHubApiUrl('/v1/memory/dream?workspacePath=' + encodeURIComponent(phone ? '' : root!));
    const response = await fetchProductJson(url);
    if (request !== latestRequest.current) return;
    const memory = response.data?.memory as { text?: string } | undefined;
    if (!response.ok || !memory?.text) {
      setStatus(isEn ? 'No matching summary' : '本机没有匹配的摘要');
      return;
    }
    setStatus('');
    setPreview(memory.text);
  }
  return <>
    <button type="button" className="ah-composer-popover-item" onClick={() => void load()}>
      <IconSpark size={14} /><span>{status || label}</span>
    </button>
    {preview && <>
      <ScrollableCodeRegion
        as="div"
        aria-label={isEn ? `${label} preview` : `${label}预览`}
        style={{ maxHeight: 140, overflow: 'auto', overflowWrap: 'anywhere', padding: 8 }}
      >
        {preview}
      </ScrollableCodeRegion>
      <button type="button" className="ah-composer-popover-item" onClick={() => insert(label + '\n' + preview)}>
        <IconCheck size={14} /><span>{isEn ? 'Insert into draft' : '插入当前草稿'}</span>
      </button>
    </>}
  </>;
}

export function AgentHubComposerPopover({
  openPopover,
  popoverRef,
  triggerRef,
  popoverStyle,
  isEn,
  permissionMode,
  onUploadImages,
  onUploadFiles,
  memoryWorkspace,
  onInsertMemory,
  onStop,
  onOpenSlash,
  onOpenPermission,
  onSelectPermission,
  onClose,
}: {
  openPopover: 'attach' | 'perm' | null;
  popoverRef: RefObject<HTMLDivElement | null>;
  triggerRef?: RefObject<HTMLElement | null>;
  popoverStyle: CSSProperties | null;
  isEn: boolean;
  permissionMode: ComposerPermission;
  onUploadImages: () => void;
  onUploadFiles: () => void;
  memoryWorkspace?: string;
  onInsertMemory?: (text: string) => void;
  onStop?: () => void;
  onOpenSlash?: () => void;
  onOpenPermission?: () => void;
  onSelectPermission: (next: ComposerPermission) => void;
  onClose: () => void;
}) {
  useComposerPopoverFocus({
    open: Boolean(openPopover),
    ready: Boolean(popoverStyle),
    containerRef: popoverRef,
    triggerRef,
    focusKey: openPopover,
    onEscape: onClose,
  });
  if (!openPopover || typeof document === 'undefined') return null;
  const fallbackPos: CSSProperties = { position: 'fixed', left: 12, right: 12, bottom: 92, visibility: 'hidden' };

  return createPortal(
    openPopover === 'attach' ? (
      <div
        ref={popoverRef}
        tabIndex={-1}
        data-ah-composer-popover="attach"
        className="ah-composer-popover is-portaled"
        role="dialog"
        aria-label={isEn ? 'Attachments and commands' : '附件与快捷入口'}
        style={popoverStyle ?? fallbackPos}
      >
        <button type="button" className="ah-composer-popover-item" onClick={onUploadImages}>
          <IconImage size={14} />
          <span>{isEn ? 'Photos' : '照片'}</span>
        </button>
        <button type="button" className="ah-composer-popover-item" onClick={onUploadFiles}>
          <IconPaperclip size={14} />
          <span>{isEn ? 'Upload files' : '上传文件'}</span>
        </button>
        {onInsertMemory && <MemoryDraftItem key={memoryWorkspace} root={memoryWorkspace} isEn={isEn} insert={onInsertMemory} />}
        {onOpenSlash && <button type="button" className="ah-composer-popover-item" onClick={onOpenSlash}>
          <IconSlash size={14} />
          <span>{isEn ? 'Native slash commands (/)' : '原生斜杠命令 (/)'}</span>
        </button>}
        {onOpenPermission && <button type="button" className="ah-composer-popover-item" onClick={onOpenPermission}>
          <IconShieldKey size={14} />
          <span>{isEn ? 'Permission mode' : '权限模式'}</span>
        </button>}
        {onStop && <button type="button" className="ah-composer-popover-item" onClick={() => { onClose(); onStop(); }}>
          <IconStop size={14} />
          <span>{isEn ? 'Stop current task' : '停止当前任务'}</span>
        </button>}
      </div>
    ) : (
      <div
        ref={popoverRef}
        data-ah-composer-popover="perm"
        className="ah-composer-popover is-portaled"
        {...buildMenuContainerProps({ ariaLabel: isEn ? 'Permission mode' : '权限模式' })}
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

export type AgentHubComposerSubmitPayload = RemoteDraft;

export interface AgentHubComposerProps {
  session: RemoteSessionInfo;
  runnerLabel: string;
  contextUsage?: RemoteContextUsage | null;
  modelOptions?: ReadonlyArray<RemoteAgentModelChoice>;
  codexGoal?: boolean;
  nativeCommands?: ReadonlyArray<NativeSlashCommand>;
  customCommands?: ReadonlyArray<SlashCommandDocument>;
  promptSnippets?: ReadonlyArray<PromptSnippet>;
  onOpenLibrary?: () => void;
  isMobile: boolean;
  isEn: boolean;
  stageVisible?: boolean;
  isControlled?: boolean;
  isRemoteRunning: boolean;
  turnTransition?: 'starting' | 'stopping';
  cmdBusy: boolean;
  controlPending?: boolean;
  browserOnline: boolean;
  desktopOccupied?: boolean;
  canDeliverNow?: boolean;
  canEnqueuePrompt?: boolean;
  writeBlockedReason?: string;
  canSteer?: boolean;
  canFlushQueuedNow?: boolean;
  runningSend?: RunningSendMode;
  queueLength?: number;
  queueItemId?: string;
  sendingQueued?: boolean;
  queueMutating?: boolean;
  queuedState?: 'waiting' | 'sending' | 'failed';
  queuedError?: string;
  queueHeadPaused?: boolean;
  retryDisabledReason?: string;
  queueIndex?: number;
  onQueueIndexChange?: (index: number) => void;
  canSendGoalNow?: boolean;
  promptDraft: string;
  suggestedReplies?: boolean;
  draftScopeKey?: string;
  promptSuggestion?: string;
  onDismissPromptSuggestion?: () => void;
  queuedPrompt: string;
  queuedAttachmentCount?: number;
  attachments: RemoteAttachmentPayload[];
  quotes?: ReadonlyArray<QuotedSnippet>;
  hasQuotes?: boolean;
  setAttachments: Dispatch<SetStateAction<RemoteAttachmentPayload[]>>;
  onPromptDraftChange: (next: string) => void;
  onSubmitPrompt: (payload: AgentHubComposerSubmitPayload, queue?: boolean, wasSlashCommand?: boolean) => Promise<void>;
  onToggleControl?: (takeControl: boolean) => void;
  onInterrupt: () => void;
  onRetryQueued?: () => void;
  onFlushQueuedNow: () => void;
  onEditQueued: () => boolean | Promise<boolean | void> | void;
  onCancelQueued: () => void;
  onToast?: (message: string) => void;
  isInputActiveRef?: MutableRefObject<() => boolean>;
  folded?: boolean;
  hasSharedDraftConflict?: boolean;
  onExpandFolded?: () => void;
}
