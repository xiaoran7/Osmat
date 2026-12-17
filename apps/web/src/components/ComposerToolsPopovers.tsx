/**
 * Osmat v2.5.4 — Composer Context & Permission Popovers (`ComposerToolsPopovers.tsx`).
 * Viewport-clamped, portaled popovers giving first-class 1-click access to:
 * - Context (attached files/quotes, quick workspace file quotes, skills & memory, terminal, Dovet inbox)
 * - Permissions for the local composer
 * Author: Tanner
 */
import { useEffect, useState, type ComponentProps, type RefObject } from 'react';
import { registerOverlayBackHandler } from './Primitives';
import { createPortal } from 'react-dom';
import type { WorkspaceTreeFileItem } from '@osmat/protocol';
import { COMPOSER_PERMISSIONS, localComposerPermission } from '../lib/composerPermissions';
import { useI18n } from '../i18n/messages';
import type { DovetPluginStore } from '../state/useDovetPluginStore';
import type { OsmatProductStore } from '../types/product';
import { useComposerPopoverStyle } from './ComposerModelPopover';
import { ComposerEffortOptions } from './ComposerEffortOptions';
import { DovetComposerPicker } from './DovetComposerPicker';
import {
  IconCheck,
  IconChevronRight,
  IconDovet,
  IconFileText,
  IconFolder,
  IconImage,
  IconLayers,
  IconPaperclip,
  IconSpark,
  IconStop,
} from './Icons';

export function ComposerAddMenuPopover({
  store,
  dovetPlugin,
  currentWsLabel,
  onOpenDovetStage,
  onTriggerFileUpload,
  onTriggerPhotoUpload,
  onStop,
  onOpenWorkspacePicker,
  isMobile,
  anchorRef,
  composerCardRef,
  onClose,
}: {
  store: OsmatProductStore;
  dovetPlugin?: DovetPluginStore;
  currentWsLabel?: string;
  onOpenDovetStage?: () => void;
  onTriggerFileUpload: () => void;
  onTriggerPhotoUpload: () => void;
  onStop?: () => void;
  onOpenWorkspacePicker: () => void;
  isMobile: boolean;
  anchorRef: RefObject<HTMLElement | null>;
  composerCardRef: RefObject<HTMLElement | null>;
  onClose: () => void;
}) {
  const { locale, t } = useI18n();
  const isEn = locale === 'en';
  const [subView, setSubView] = useState<'overview' | 'files' | 'dovet'>('overview');
  useEffect(() => {
    if (subView !== 'overview') return registerOverlayBackHandler(() => setSubView('overview'));
  }, [subView]);
  const [files, setFiles] = useState<WorkspaceTreeFileItem[]>([]);
  const [filesLoading, setFilesLoading] = useState(false);
  const boxStyle = useComposerPopoverStyle({
    anchorRef, composerCardRef, isMobile, desiredDesktopWidth: subView === 'overview' ? 276 : 348,
  });

  const openWorkspaceFiles = () => {
    setSubView('files');
    setFilesLoading(true);
    void store
      .listWorkspaceTree('')
      .then((items) => setFiles(items.slice(0, 40)))
      .finally(() => setFilesLoading(false));
  };

  const attachWorkspaceFile = (filePath: string) => {
    void store.readWorkspaceFile(filePath).then((res) => {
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
    });
  };

  const enabledSkills = store.skills.filter((s) => s.enabled).length;

  if (typeof document === 'undefined') return null;

  return createPortal(
    <div
      data-composer-popover="add"
      className="composer-model-popover is-portaled composer-add-menu"
      role="dialog"
      aria-label={isEn ? 'Add context' : '添加上下文'}
      style={boxStyle ?? { position: 'fixed', left: 12, right: 12, bottom: 92, visibility: 'hidden' }}
    >
      {subView === 'dovet' && dovetPlugin ? (
        <DovetComposerPicker
          store={store}
          dovetPlugin={dovetPlugin}
          onBack={() => setSubView('overview')}
          onClose={onClose}
          onOpenDovetStage={onOpenDovetStage}
        />
      ) : subView === 'files' ? (
        <div className="composer-ws-browser">
          <div className="composer-ws-head">
            <strong>{isEn ? 'Quote Workspace File' : '引用工作区文件'}</strong>
            <button type="button" className="remote-card-mini-copy" onClick={() => setSubView('overview')}>
              <span>{t.backToList}</span>
            </button>
          </div>
          {filesLoading ? (
            <div className="composer-ctx-empty">{isEn ? 'Loading files…' : '正在读取项目文件…'}</div>
          ) : files.length === 0 ? (
            <div className="composer-ctx-empty">
              {isEn ? 'Select a workspace folder first or connect local hub.' : '暂无可列出的工作区文件，请先选择项目工作区。'}
            </div>
          ) : (
            <div className="composer-ws-dirs">
              {files.filter((f) => !f.isDir).slice(0, 24).map((file) => (
                <button
                  key={file.path}
                  type="button"
                  className="composer-ws-dir-row"
                  onClick={() => attachWorkspaceFile(file.path)}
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
          <div className="composer-ctx-head">
            <span className="composer-tier-section-label" style={{ padding: 0 }}>
              {isEn ? 'Add Context' : '添加上下文'}
            </span>
          </div>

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
            <span className="composer-add-hint">{isEn ? 'Attach' : '本地附件'}</span>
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

          <button
            type="button"
            className="remote-attach-menu-item"
            onClick={openWorkspaceFiles}
          >
            <IconFileText size={15} />
            <span style={{ flex: 1 }}>{isEn ? 'Mentions / Project Files' : '引用项目文件'}</span>
            <IconChevronRight size={13} />
          </button>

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

          <div className="remote-attach-menu-divider" />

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
  const permission = localComposerPermission(store.harnessMode);
  const boxStyle = useComposerPopoverStyle({
    anchorRef, composerCardRef, isMobile, desiredDesktopWidth: 264, align: 'end',
  });

  if (typeof document === 'undefined') return null;

  return createPortal(
    <div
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
                store.setHarnessMode(mode.harnessMode);
                onClose();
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
    </div>,
    document.body,
  );
}

export function ComposerEffortPopover<Level extends string>({
  isMobile, anchorRef, composerCardRef, ...options
}: ComponentProps<typeof ComposerEffortOptions<Level>> & {
  isMobile: boolean;
  anchorRef: RefObject<HTMLElement | null>;
  composerCardRef: RefObject<HTMLElement | null>;
}) {
  const boxStyle = useComposerPopoverStyle({
    anchorRef, composerCardRef, isMobile, desiredDesktopWidth: 312, align: 'center',
  });

  if (!boxStyle) return null;

  return createPortal(
    <div
      data-composer-popover="effort"
      className="composer-model-popover ah-effort-bar is-portaled"
      style={boxStyle}
    >
      <ComposerEffortOptions key={options.supported?.join()} {...options} />
    </div>,
    document.body,
  );
}
