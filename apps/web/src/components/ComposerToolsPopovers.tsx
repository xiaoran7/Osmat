/**
 * Osmat v2.5.4 — Composer Context & Permission Popovers (`ComposerToolsPopovers.tsx`).
 * Viewport-clamped, portaled popovers giving first-class 1-click access to:
 * - Context (attached files/quotes, quick workspace file quotes, skills & memory, terminal, Dovet inbox)
 * - Permissions for the local composer
 * Author: Tanner
 */
import { useEffect, useRef, useState, type RefObject } from 'react';
import { registerOverlayBackHandler } from './Primitives';
import { createPortal } from 'react-dom';
import {
  normalizeAutoApproveSettings,
  type AutoApproveCategory,
  type AutoApproveSettings,
  type WorkspaceTreeFileItem,
} from '@osmat/protocol';
import {
  AUTO_APPROVE_CATEGORIES,
  COMPOSER_PERMISSIONS,
  localComposerPermission,
} from '../lib/composerPermissions';
import { useI18n } from '../i18n/messages';
import { captureGatewayScopeGuard, type GatewayScopeGuard } from '../state/productGatewaySwitch';
import type { DovetPluginStore } from '../state/useDovetPluginStore';
import type { OsmatProductStore } from '../types/product';
import { useComposerPopoverFocus, useComposerPopoverStyle } from './ComposerModelPopover';
import { ComposerRulesPopover } from './ComposerRulesPopover';
import { DetailHelpToggletip } from './DetailHelpTip';
import { DovetComposerPicker } from './DovetComposerPicker';
import {
  COMPOSER_MENTION_PROVIDERS,
  type MentionProviderId,
} from '../lib/composerMentionProviders';
import {
  IconBranch,
  IconCheck,
  IconChevronRight,
  IconDovet,
  IconEdit,
  IconFileText,
  IconFolder,
  IconGlobe,
  IconImage,
  IconLayers,
  IconPaperclip,
  IconPlug,
  IconShieldKey,
  IconSliders,
  IconSpark,
  IconStop,
  IconTerminal,
} from './Icons';

export function ComposerAddMenuPopover({
  store,
  dovetPlugin,
  currentWsLabel,
  hideWorkspaceFiles,
  onOpenDovetStage,
  onTriggerFileUpload,
  onTriggerPhotoUpload,
  onStop,
  onOpenWorkspacePicker,
  onOpenPermission,
  isMobile,
  anchorRef,
  composerCardRef,
  onClose,
}: {
  store: OsmatProductStore;
  dovetPlugin?: DovetPluginStore;
  currentWsLabel?: string;
  hideWorkspaceFiles?: boolean;
  onOpenDovetStage?: () => void;
  onTriggerFileUpload: () => void;
  onTriggerPhotoUpload: () => void;
  onStop?: () => void;
  onOpenWorkspacePicker: () => void;
  onOpenPermission?: () => void;
  isMobile: boolean;
  anchorRef: RefObject<HTMLElement | null>;
  composerCardRef: RefObject<HTMLElement | null>;
  onClose: () => void;
}) {
  const { locale, t } = useI18n();
  const isEn = locale === 'en';
  const [subView, setSubView] = useState<'overview' | 'files' | 'dovet' | 'rules'>('overview');
  const popoverRef = useRef<HTMLDivElement | null>(null);
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);
  const scopeKey = `${store.activeSession?.sessionId ?? store.activeSessionId ?? ''}\0${store.activeSession?.workspacePath ?? ''}\0${store.selectedWorkspacePath ?? ''}`;
  const scopeKeyRef = useRef(scopeKey);
  scopeKeyRef.current = scopeKey;
  const prevScopeKeyRef = useRef(scopeKey);
  const listReqSeqRef = useRef(0);
  const attachReqSeqRef = useRef(0);
  const attachingRef = useRef(false);
  const [attaching, setAttaching] = useState(false);
  const [files, setFiles] = useState<WorkspaceTreeFileItem[]>([]);
  const [filesScope, setFilesScope] = useState(scopeKey);
  const [filesLoading, setFilesLoading] = useState(false);
  const isCurrentFilesScope = filesScope === scopeKey;
  const effectiveSubView = subView === 'files' && !isCurrentFilesScope ? 'overview' : subView;
  const visibleFiles = isCurrentFilesScope ? files : [];
  const visibleFilesLoading = isCurrentFilesScope && filesLoading;
  useEffect(() => {
    if (prevScopeKeyRef.current === scopeKey) return;
    prevScopeKeyRef.current = scopeKey;
    listReqSeqRef.current += 1;
    attachReqSeqRef.current += 1;
    attachingRef.current = false;
    setAttaching(false);
    setFiles([]);
    setFilesScope(scopeKey);
    setFilesLoading(false);
    setSubView((prev) => (prev === 'files' ? 'overview' : prev));
  }, [scopeKey]);
  useEffect(() => {
    if (effectiveSubView !== 'overview') return registerOverlayBackHandler(() => setSubView('overview'));
  }, [effectiveSubView]);
  const boxStyle = useComposerPopoverStyle({
    anchorRef, composerCardRef, isMobile, desiredDesktopWidth: effectiveSubView === 'overview' ? 276 : 348,
  });
  useComposerPopoverFocus({
    open: true,
    ready: Boolean(boxStyle),
    containerRef: popoverRef,
    triggerRef: anchorRef,
    focusKey: effectiveSubView,
    onEscape: () => {
      if (effectiveSubView !== 'overview') setSubView('overview');
      else onClose();
    },
  });

  const openWorkspaceFiles = () => {
    const reqSeq = ++listReqSeqRef.current;
    const reqScope = scopeKeyRef.current;
    setFilesScope(reqScope);
    setFiles([]);
    setSubView('files');
    setFilesLoading(true);
    void store
      .listWorkspaceTree('')
      .then((items) => {
        if (!mountedRef.current || listReqSeqRef.current !== reqSeq || scopeKeyRef.current !== reqScope) return;
        setFiles(items.filter((f) => !f.isDir).slice(0, 24));
      })
      .catch(() => {
        if (!mountedRef.current || listReqSeqRef.current !== reqSeq || scopeKeyRef.current !== reqScope) return;
        setFiles([]);
      })
      .finally(() => {
        if (!mountedRef.current || listReqSeqRef.current !== reqSeq || scopeKeyRef.current !== reqScope) return;
        setFilesLoading(false);
      });
  };

  const attachWorkspaceFile = (filePath: string, rowScope: string) => {
    if (attachingRef.current || rowScope !== scopeKeyRef.current) return;
    const reqSeq = ++attachReqSeqRef.current;
    const reqScope = scopeKeyRef.current;
    attachingRef.current = true;
    setAttaching(true);
    void store
      .readWorkspaceFile(filePath)
      .then((res) => {
        if (!mountedRef.current || attachReqSeqRef.current !== reqSeq || scopeKeyRef.current !== reqScope) return;
        if (res.ok && typeof res.content === 'string') {
          const snippet = res.content.length > 16_000
            ? `${res.content.slice(0, 16_000)}\n...(已截断，仅附前 16KB)`
            : (res.content || `(${filePath}, 0 B)`);
          store.addQuote(res.path || filePath, snippet);
          store.pushToast(isEn ? `Added ${filePath} to context` : `已引用 ${filePath} 到上下文`);
          onClose();
        } else {
          store.pushToast(isEn ? 'Unable to read workspace file' : '无法读取该工作区文件');
        }
      })
      .catch(() => {
        if (!mountedRef.current || attachReqSeqRef.current !== reqSeq || scopeKeyRef.current !== reqScope) return;
        store.pushToast(isEn ? 'Unable to read workspace file' : '无法读取该工作区文件');
      })
      .finally(() => {
        if (attachReqSeqRef.current !== reqSeq) return;
        attachingRef.current = false;
        if (mountedRef.current) setAttaching(false);
      });
  };

  const insertMentionToken = (token: string) => {
    const current = store.composerText ?? '';
    const sep = current.length > 0 && !/\s$/.test(current) ? ' ' : '';
    store.setComposerText(`${current}${sep}${token}`);
    onClose();
  };

  const renderMentionProviderIcon = (id: MentionProviderId) => {
    switch (id) {
      case 'git':
        return <IconBranch size={14} />;
      case 'url':
        return <IconGlobe size={14} />;
      case 'terminal':
        return <IconTerminal size={14} />;
      case 'dir':
        return <IconFolder size={14} />;
      case 'file':
        return <IconFileText size={14} />;
    }
  };

  const enabledSkills = store.skills.filter((s) => s.enabled).length;
  const rulesSummary = store.rulesSummary;

  if (typeof document === 'undefined') return null;
  if (subView === 'rules') {
    return (
      <ComposerRulesPopover
        store={store}
        isMobile={isMobile}
        anchorRef={anchorRef}
        composerCardRef={composerCardRef}
        onBack={() => setSubView('overview')}
        onClose={onClose}
      />
    );
  }

  return createPortal(
    <div
      ref={popoverRef}
      tabIndex={-1}
      data-composer-popover="add"
      className="composer-model-popover is-portaled composer-add-menu"
      role="dialog"
      aria-label={isEn ? 'Add context' : '添加上下文'}
      style={boxStyle ?? { position: 'fixed', left: 12, right: 12, bottom: 92, visibility: 'hidden' }}
    >
      {effectiveSubView === 'dovet' && dovetPlugin ? (
        <DovetComposerPicker
          key={dovetPlugin.serviceRevision}
          store={store}
          dovetPlugin={dovetPlugin}
          onBack={() => setSubView('overview')}
          onClose={onClose}
          onOpenDovetStage={onOpenDovetStage}
        />
      ) : effectiveSubView === 'files' && !hideWorkspaceFiles ? (
        <div key={scopeKey} className="composer-ws-browser">
          <div className="composer-ws-head">
            <strong>{isEn ? 'Context Mentions' : '上下文引用 (@)'}</strong>
            <button type="button" className="remote-card-mini-copy" onClick={() => setSubView('overview')}>
              <span>{t.backToList}</span>
            </button>
          </div>
          <div style={{ display: 'flex', flexDirection: 'column', gap: 2, marginBottom: 8 }}>
            {COMPOSER_MENTION_PROVIDERS.filter((p) => p.id !== 'file' && p.id !== 'dir').map((provider) => (
              <button
                key={provider.id}
                type="button"
                className="remote-attach-menu-item"
                onClick={() => insertMentionToken(provider.insertText)}
              >
                {renderMentionProviderIcon(provider.id)}
                <span className="mono" style={{ fontWeight: 600 }}>{isEn ? provider.labelEn : provider.labelZh}</span>
                <span style={{ flex: 1, color: 'var(--remote-secondary)', fontSize: 12, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                  {isEn ? provider.descEn : provider.descZh}
                </span>
                <IconChevronRight size={13} />
              </button>
            ))}
          </div>
          {visibleFilesLoading ? (
            <div className="composer-ctx-empty">{isEn ? 'Loading files…' : '正在读取项目文件…'}</div>
          ) : visibleFiles.length === 0 ? (
            <div className="composer-ctx-empty">
              {isEn ? 'Select a workspace folder first or connect local hub.' : '暂无可列出的工作区文件，请先选择项目工作区。'}
            </div>
          ) : (
            <div className="composer-ws-dirs">
              {visibleFiles.map((file) => (
                <button
                  key={file.path}
                  type="button"
                  className="composer-ws-dir-row"
                  disabled={attaching}
                  onClick={() => attachWorkspaceFile(file.path, filesScope)}
                >
                  <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{file.path}</span>
                  <IconChevronRight size={13} />
                </button>
              ))}
            </div>
          )}
        </div>
      ) : (
        <>
          {onStop && <button type="button" className="remote-attach-menu-item" onClick={() => { onClose(); onStop(); }}>
            <IconStop size={15} />
            <span>{isEn ? 'Stop current task' : '停止当前任务'}</span>
          </button>}
          {isMobile ? (
            <button type="button" className="remote-attach-menu-item" onClick={() => {
              onClose();
              onTriggerPhotoUpload();
            }}>
              <IconImage size={15} />
              <span>{isEn ? 'Photos' : '照片'}</span>
            </button>
          ) : null}
          <button
            type="button"
            className="remote-attach-menu-item"
            onClick={() => {
              onClose();
              onTriggerFileUpload();
            }}
          >
            <IconPaperclip size={15} />
            <span style={{ flex: 1 }}>{isEn ? 'Files' : '上传文件'}</span>
          </button>

          <button
            type="button"
            className="remote-attach-menu-item"
            onClick={() => {
              onClose();
              onOpenWorkspacePicker();
            }}
          >
            <IconFolder size={15} />
            <span style={{ flex: 1 }}>{isEn ? 'Folder' : '工作区文件夹'}</span>
            {currentWsLabel ? <span className="composer-add-hint">{currentWsLabel}</span> : <IconChevronRight size={13} />}
          </button>

          {!hideWorkspaceFiles ? (
            <button
              type="button"
              className="remote-attach-menu-item"
              onClick={openWorkspaceFiles}
            >
              <IconFileText size={15} />
              <span style={{ flex: 1 }}>{isEn ? 'Context Mentions' : '上下文引用 (@)'}</span>
              <IconChevronRight size={13} />
            </button>
          ) : null}

          {dovetPlugin?.config.enabled ? (
            <button
              type="button"
              className="remote-attach-menu-item"
              onClick={() => setSubView('dovet')}
            >
              <IconDovet size={15} />
              <span style={{ flex: 1 }}>{isEn ? 'Dovet Transfer' : 'Dovet 收件箱'}</span>
              {dovetPlugin.totalUnread > 0 ? (
                <span className="pill pill-ok tabular">{dovetPlugin.totalUnread}</span>
              ) : (
                <IconChevronRight size={13} />
              )}
            </button>
          ) : null}

          {onOpenPermission ? (
            <button
              type="button"
              className="remote-attach-menu-item"
              onClick={() => onOpenPermission()}
            >
              <IconShieldKey size={15} />
              <span style={{ flex: 1 }}>{t.permissionsLabel}</span>
              <IconChevronRight size={13} />
            </button>
          ) : null}

          <div className="remote-attach-menu-divider" />

          <button
            type="button"
            className="remote-attach-menu-item"
            data-composer-open-rules="true"
            onClick={() => setSubView('rules')}
          >
            <IconSliders size={15} />
            <span style={{ flex: 1 }}>{isEn ? 'Project Rules' : '项目规则'}</span>
            {rulesSummary?.truncated ? (
              <span className="pill pill-warn tabular">{isEn ? 'Truncated' : '已截断'}</span>
            ) : (
              <span className="composer-add-hint tabular">{rulesSummary?.enabledCount ?? 0}</span>
            )}
          </button>

          <button
            type="button"
            className="remote-attach-menu-item"
            onClick={() => {
              onClose();
              store.openContextSidebar('prompts');
            }}
          >
            <IconSpark size={15} />
            <span style={{ flex: 1 }}>{isEn ? 'Skills & Tools' : '技能与工具'}</span>
            <span className="composer-add-hint tabular">{enabledSkills}</span>
          </button>

          <button
            type="button"
            className="remote-attach-menu-item"
            onClick={() => {
              onClose();
              store.openContextSidebar('review');
            }}
          >
            <IconLayers size={15} />
            <span style={{ flex: 1 }}>{t.tabReview}</span>
            {store.checkpoints.length > 0 ? <span className="pill tabular">{store.checkpoints.length}</span> : null}
          </button>
        </>
      )}
    </div>,
    document.body,
  );
}

function AutoApproveCategoryIcon({ category }: { category: AutoApproveCategory }) {
  switch (category) {
    case 'readOnlyFiles':
      return <IconFileText size={14} />;
    case 'workspaceEdits':
      return <IconEdit size={14} />;
    case 'safeShellCommands':
      return <IconTerminal size={14} />;
    case 'webAccess':
      return <IconGlobe size={14} />;
    case 'mcpTools':
      return <IconPlug size={14} />;
  }
}

interface QueuedAutoApproveSave {
  snapshot: AutoApproveSettings;
  scopeGuard: GatewayScopeGuard;
}

interface AutoApproveSaveCoordinator {
  persisted: AutoApproveSettings;
  draft: AutoApproveSettings;
  activeSave: { scopeGuard: GatewayScopeGuard; runId: number } | null;
  pendingSave: QueuedAutoApproveSave | null;
  runSeq: number;
  listeners: Set<(draft: AutoApproveSettings) => void>;
}

const autoApproveCoordinators = new WeakMap<
  OsmatProductStore['updateSettings'],
  AutoApproveSaveCoordinator
>();

function getAutoApproveCoordinator(
  updateSettings: OsmatProductStore['updateSettings'],
  initialPersisted: AutoApproveSettings,
): AutoApproveSaveCoordinator {
  const existing = typeof updateSettings === 'function' ? autoApproveCoordinators.get(updateSettings) : undefined;
  if (existing) return existing;
  const coordinator: AutoApproveSaveCoordinator = {
    persisted: initialPersisted,
    draft: initialPersisted,
    activeSave: null,
    pendingSave: null,
    runSeq: 0,
    listeners: new Set(),
  };
  if (typeof updateSettings === 'function') {
    autoApproveCoordinators.set(updateSettings, coordinator);
  }
  return coordinator;
}

function hasCurrentAutoApproveSave(coordinator: AutoApproveSaveCoordinator): boolean {
  return (
    Boolean(coordinator.activeSave?.scopeGuard.isCurrent()) ||
    Boolean(coordinator.pendingSave?.scopeGuard.isCurrent())
  );
}

function readAutoApproveDraft(
  coordinator: AutoApproveSaveCoordinator,
  persisted: AutoApproveSettings,
): AutoApproveSettings {
  return hasCurrentAutoApproveSave(coordinator) ? coordinator.draft : persisted;
}

function notifyAutoApproveListeners(coordinator: AutoApproveSaveCoordinator): void {
  const next = coordinator.draft;
  for (const listener of coordinator.listeners) listener(next);
}

function dropStaleAutoApproveSaves(coordinator: AutoApproveSaveCoordinator): void {
  if (coordinator.pendingSave && !coordinator.pendingSave.scopeGuard.isCurrent()) {
    coordinator.pendingSave = null;
  }
  if (coordinator.activeSave && !coordinator.activeSave.scopeGuard.isCurrent()) {
    coordinator.activeSave = null;
  }
}

function syncAutoApprovePersisted(
  coordinator: AutoApproveSaveCoordinator,
  nextPersisted: AutoApproveSettings,
): AutoApproveSettings | null {
  coordinator.persisted = nextPersisted;
  dropStaleAutoApproveSaves(coordinator);
  if (!coordinator.activeSave && !coordinator.pendingSave) {
    coordinator.draft = nextPersisted;
    return nextPersisted;
  }
  return null;
}

async function flushAutoApproveSaves(
  coordinator: AutoApproveSaveCoordinator,
  updateSettings: OsmatProductStore['updateSettings'],
): Promise<void> {
  if (coordinator.activeSave?.scopeGuard.isCurrent()) return;
  while (coordinator.pendingSave) {
    const nextSave = coordinator.pendingSave;
    coordinator.pendingSave = null;
    if (!nextSave.scopeGuard.isCurrent()) {
      if (!coordinator.pendingSave && !coordinator.activeSave?.scopeGuard.isCurrent()) {
        coordinator.draft = coordinator.persisted;
        notifyAutoApproveListeners(coordinator);
      }
      continue;
    }
    const runId = ++coordinator.runSeq;
    coordinator.activeSave = { scopeGuard: nextSave.scopeGuard, runId };
    let saved = false;
    try {
      saved = await updateSettings({ autoApprove: nextSave.snapshot });
    } catch {
      saved = false;
    }
    if (coordinator.activeSave?.runId !== runId) {
      return;
    }
    coordinator.activeSave = null;
    if (!nextSave.scopeGuard.isCurrent()) {
      dropStaleAutoApproveSaves(coordinator);
      if (!coordinator.pendingSave) {
        coordinator.draft = coordinator.persisted;
        notifyAutoApproveListeners(coordinator);
      }
      continue;
    }
    if (saved) {
      coordinator.persisted = nextSave.snapshot;
      continue;
    }
    if (!coordinator.pendingSave) {
      coordinator.draft = coordinator.persisted;
      notifyAutoApproveListeners(coordinator);
    }
  }
}

export function ComposerPermissionPopover({
  store,
  isMobile,
  anchorRef,
  composerCardRef,
  onClose,
}: {
  store: OsmatProductStore;
  isMobile: boolean;
  anchorRef: RefObject<HTMLElement | null>;
  composerCardRef: RefObject<HTMLElement | null>;
  onClose: () => void;
}) {
  const { locale, t } = useI18n();
  const isEn = locale === 'en';
  const popoverRef = useRef<HTMLDivElement | null>(null);
  const permission = localComposerPermission(store.harnessMode, store.permissionPolicy);
  const persistedAutoApprove = normalizeAutoApproveSettings(store.settings?.autoApprove);
  const coordinator = getAutoApproveCoordinator(store.updateSettings, persistedAutoApprove);
  const [autoApproveDraft, setAutoApproveDraft] = useState<AutoApproveSettings>(() =>
    readAutoApproveDraft(coordinator, persistedAutoApprove),
  );
  useEffect(() => {
    let active = true;
    const listener = (nextDraft: AutoApproveSettings) => {
      if (active) setAutoApproveDraft(nextDraft);
    };
    coordinator.listeners.add(listener);
    return () => {
      active = false;
      coordinator.listeners.delete(listener);
    };
  }, [coordinator]);
  useEffect(() => {
    const nextPersisted = normalizeAutoApproveSettings(store.settings?.autoApprove);
    const syncedDraft = syncAutoApprovePersisted(coordinator, nextPersisted);
    if (syncedDraft) {
      setAutoApproveDraft(syncedDraft);
    }
  }, [
    coordinator,
    store.gatewayBaseUrl,
    store.settings?.autoApprove?.readOnlyFiles,
    store.settings?.autoApprove?.workspaceEdits,
    store.settings?.autoApprove?.safeShellCommands,
    store.settings?.autoApprove?.webAccess,
    store.settings?.autoApprove?.mcpTools,
  ]);

  const boxStyle = useComposerPopoverStyle({
    anchorRef, composerCardRef, isMobile, desiredDesktopWidth: 296, align: 'end',
  });
  useComposerPopoverFocus({
    open: true,
    ready: Boolean(boxStyle),
    containerRef: popoverRef,
    triggerRef: anchorRef,
    onEscape: onClose,
  });

  if (typeof document === 'undefined') return null;

  const handleToggleCategory = (category: AutoApproveCategory) => {
    dropStaleAutoApproveSaves(coordinator);
    if (!coordinator.activeSave && !coordinator.pendingSave) {
      coordinator.draft = coordinator.persisted;
    }
    const next: AutoApproveSettings = {
      ...coordinator.draft,
      [category]: !coordinator.draft[category],
    };
    coordinator.draft = next;
    notifyAutoApproveListeners(coordinator);
    coordinator.pendingSave = {
      snapshot: next,
      scopeGuard: captureGatewayScopeGuard(),
    };
    void flushAutoApproveSaves(coordinator, store.updateSettings);
  };

  return createPortal(
    <div
      ref={popoverRef}
      tabIndex={-1}
      data-composer-popover="permission"
      className="composer-model-popover is-portaled"
      role="dialog"
      aria-label={t.permissionsLabel}
      style={boxStyle ?? { position: 'fixed', left: 12, right: 12, bottom: 92, visibility: 'hidden' }}
    >
      <div className="composer-tier-section-label">
        {t.permissionsLabel}
      </div>
      <div className="composer-tier-list">
        {COMPOSER_PERMISSIONS.map((mode) => {
          const selected = permission.id === mode.id;
          return (
            <button
              key={mode.id}
              data-permission={mode.id}
              type="button"
              aria-pressed={selected}
              className="composer-tier-option"
              onClick={() => {
                if (mode.id === 'plan') {
                  store.setPermissionPolicy?.('plan');
                  onClose();
                  return;
                }
                store.setPermissionPolicy?.(null);
                store.setHarnessMode(mode.harnessMode);
                if (mode.id !== 'auto') onClose();
              }}
            >
              <span className="composer-tier-option-main">
                <strong>{isEn ? mode.en : mode.zh}</strong>
                <small>{isEn ? mode.descEn : mode.descZh}</small>
              </span>
              {selected ? <IconCheck size={14} /> : null}
            </button>
          );
        })}
      </div>
      {permission.id === 'auto' ? (
        <div className="composer-auto-approve-section" data-auto-approve-matrix="true">
          <div className="composer-tier-section-label">
            {isEn ? 'Auto-approve categories' : '分类自动审批'}
          </div>
          <div className="composer-auto-approve-list">
            {AUTO_APPROVE_CATEGORIES.map((item) => {
              const checked = autoApproveDraft[item.key];
              const label = isEn ? item.en : item.zh;
              const detail = isEn ? item.helpEn : item.helpZh;
              return (
                <div key={item.key} className="composer-auto-approve-row">
                  <span className="composer-auto-approve-meta">
                    <span className="composer-auto-approve-icon">
                      <AutoApproveCategoryIcon category={item.key} />
                    </span>
                    <span className="composer-auto-approve-label">{label}</span>
                    <DetailHelpToggletip title={label} detail={detail} isEn={isEn} />
                  </span>
                  <button
                    type="button"
                    role="switch"
                    aria-checked={checked}
                    aria-label={label}
                    data-auto-approve-toggle={item.key}
                    className={`composer-auto-approve-switch${checked ? ' is-on' : ''}`}
                    onClick={() => handleToggleCategory(item.key)}
                  >
                    <span className="composer-auto-approve-thumb" />
                  </button>
                </div>
              );
            })}
          </div>
        </div>
      ) : null}
    </div>,
    document.body,
  );
}
