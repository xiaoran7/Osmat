/**
 * Osmat v2.5.4 — Composer Context & Permission Popovers (`ComposerToolsPopovers.tsx`).
 * Viewport-clamped, portaled popovers giving first-class 1-click access to:
 * - Context (attached files/quotes, quick workspace file quotes, skills & memory, terminal, Dovet inbox)
 * - Permissions for the local composer
 * Author: Tanner
 */
import { useCallback, useEffect, useLayoutEffect, useRef, useState, type CSSProperties, type RefObject } from 'react';
import { createPortal } from 'react-dom';
import type { ReasoningEffort, WorkspaceTreeFileItem } from '@osmat/protocol';
import { COMPOSER_PERMISSIONS } from '../lib/composerPermissions';
import { useI18n } from '../i18n/messages';
import type { DovetPluginStore } from '../state/useDovetPluginStore';
import type { OsmatProductStore, ProductEffortLevel } from '../types/product';
import { getActiveCssZoom } from '../utils/tauriHostBridge';
import { computeComposerPopoverBounds } from './ComposerModelPopover';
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
} from './Icons';

function useAnchoredPopoverStyle(
  anchorRef: RefObject<HTMLElement | null>,
  composerCardRef: RefObject<HTMLElement | null>,
  panelRef: RefObject<HTMLDivElement | null>,
  isMobile: boolean,
  desiredDesktopWidth: number,
  depsKey: string,
  alignRight = false,
): CSSProperties | null {
  const [boxStyle, setBoxStyle] = useState<CSSProperties | null>(null);

  const measure = useCallback(() => {
    if (typeof window === 'undefined') return;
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
  }, [alignRight, anchorRef, composerCardRef, desiredDesktopWidth, isMobile]);

  useLayoutEffect(() => {
    measure();
  }, [measure, depsKey]);

  useEffect(() => {
    let rafId: number | null = null;
    const onReflow = (evt?: Event) => {
      if (evt?.type === 'scroll' && evt.target instanceof Node && panelRef.current?.contains(evt.target)) {
        return;
      }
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
  }, [measure, panelRef]);

  return boxStyle;
}

export function ComposerAddMenuPopover({
  store,
  dovetPlugin,
  currentWsLabel,
  onOpenDovetStage,
  onTriggerFileUpload,
  onTriggerPhotoUpload,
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
  onOpenWorkspacePicker: () => void;
  isMobile: boolean;
  anchorRef: RefObject<HTMLElement | null>;
  composerCardRef: RefObject<HTMLElement | null>;
  onClose: () => void;
}) {
  const { locale, t } = useI18n();
  const isEn = locale === 'en';
  const [subView, setSubView] = useState<'overview' | 'files' | 'dovet'>('overview');
  const [files, setFiles] = useState<WorkspaceTreeFileItem[]>([]);
  const [filesLoading, setFilesLoading] = useState(false);
  const panelRef = useRef<HTMLDivElement | null>(null);
  const boxStyle = useAnchoredPopoverStyle(
    anchorRef,
    composerCardRef,
    panelRef,
    isMobile,
    subView === 'overview' ? 276 : 348,
    `${subView}:${store.quotes.length}:${files.length}`,
  );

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
      ref={panelRef}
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
  const { locale } = useI18n();
  const isEn = locale === 'en';
  const panelRef = useRef<HTMLDivElement | null>(null);
  const boxStyle = useAnchoredPopoverStyle(
    anchorRef,
    composerCardRef,
    panelRef,
    isMobile,
    264,
    `${store.harnessMode}`,
    true,
  );

  if (typeof document === 'undefined') return null;

  return createPortal(
    <div
      ref={panelRef}
      data-composer-popover="permission"
      className="composer-model-popover is-portaled"
      role="dialog"
      aria-label={isEn ? 'Permissions' : '权限'}
      style={boxStyle ?? { position: 'fixed', left: 12, right: 12, bottom: 92, visibility: 'hidden' }}
    >
      <div className="composer-tier-section-label">
        {isEn ? 'Permissions' : '权限'}
      </div>
      <div className="composer-tier-list">
        {COMPOSER_PERMISSIONS.map((mode) => {
          const bypass = mode.id === 'bypassPermissions';
          const selected = (store.harnessMode === 'pi-sovereign') === bypass;
          return (
            <button
              key={mode.id}
              type="button"
              aria-pressed={selected}
              className={`composer-tier-option${selected ? ' selected' : ''}`}
              onClick={() => {
                store.setHarnessMode(bypass ? 'pi-sovereign' : 'auto');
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

export function ComposerEffortPopover({
  value,
  supported,
  onSelect,
  isMobile,
  anchorRef,
  composerCardRef,
  onClose,
}: {
  value: ProductEffortLevel;
  supported?: ReasoningEffort[];
  onSelect: (effort: ProductEffortLevel) => void;
  isMobile: boolean;
  anchorRef: RefObject<HTMLElement | null>;
  composerCardRef: RefObject<HTMLElement | null>;
  onClose: () => void;
}) {
  const { locale } = useI18n();
  const isEn = locale === 'en';
  const panelRef = useRef<HTMLDivElement | null>(null);
  const boxStyle = useAnchoredPopoverStyle(
    anchorRef,
    composerCardRef,
    panelRef,
    isMobile,
    316,
    value,
    false,
  );

  if (typeof document === 'undefined') return null;

  return createPortal(
    <div
      ref={panelRef}
      data-composer-popover="effort"
      className="composer-model-popover ah-effort-bar is-portaled"
      style={boxStyle ?? { position: 'fixed', left: 12, right: 12, bottom: 92, visibility: 'hidden' }}
    >
      <ComposerEffortOptions value={value} supported={supported} isEn={isEn} onSelect={(next) => { onSelect(next); onClose(); }} />
    </div>,
    document.body,
  );
}
