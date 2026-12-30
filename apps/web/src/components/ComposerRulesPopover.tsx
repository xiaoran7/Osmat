/**
 * Osmat Composer Project Rules Quick-Toggle Popover (`ComposerRulesPopover.tsx`).
 * Viewport-clamped, portaled popover accessible from `ComposerToolsPopovers.tsx` so users can:
 * - Inspect active global, root (`AGENTS.md`/`AGENT.md`/`CLAUDE.md`), and `.Osmat/rules/*.md` rules
 * - See real character counts and truncation warnings over 24,000 chars
 * - Toggle rules on/off in one click before sending a prompt
 * - Jump straight to the Rules tab in the Skills & Tools hub
 * Author: Tanner
 */
import { useEffect, useRef, useState, type RefObject } from 'react';
import { createPortal } from 'react-dom';
import type { ProjectRuleItem, ProjectRuleScope } from '@osmat/protocol';
import { useI18n } from '../i18n/messages';
import { EMPTY_RULES_SUMMARY, requestRulesHubTab } from '../state/productRulesApi';
import type { OsmatProductStore } from '../types/product';
import { useComposerPopoverFocus, useComposerPopoverStyle } from './ComposerModelPopover';
import { IconAlertFence, IconArrowLeft, IconChevronRight, IconFileText, IconSliders } from './Icons';

export interface ComposerRulesPopoverProps {
  store: OsmatProductStore;
  isMobile: boolean;
  anchorRef: RefObject<HTMLElement | null>;
  composerCardRef: RefObject<HTMLElement | null>;
  onBack?: () => void;
  onClose: () => void;
}

function shortScopeLabel(scope: ProjectRuleScope, isEn: boolean): string {
  if (scope === 'global') return isEn ? 'Global' : '全局';
  if (scope === 'workspace-root') return isEn ? 'Root' : '根目录';
  return isEn ? '.Osmat/rules' : '工作区';
}

export function ComposerRulesPopoverContent({
  store,
  isEn,
  onBack,
  onClose,
}: {
  store: OsmatProductStore;
  isEn: boolean;
  onBack?: () => void;
  onClose: () => void;
}) {
  const summary = store.rulesSummary ?? EMPTY_RULES_SUMMARY;
  const [busyId, setBusyId] = useState<string | null>(null);
  const busyRef = useRef(false);
  const canToggle = store.connectionMode === 'server-hub' && Boolean(store.patchRule);

  useEffect(() => {
    void store.refreshRules?.();
  }, [store.refreshRules, store.selectedWorkspacePath, store.connectionMode]);

  const handleToggle = async (rule: ProjectRuleItem) => {
    if (!canToggle || !store.patchRule || busyRef.current || busyId) return;
    busyRef.current = true;
    setBusyId(rule.id);
    try {
      const res = await store.patchRule({ id: rule.id, enabled: !rule.enabled });
      if (!res.ok) {
        store.pushToast(res.error || (isEn ? 'Failed to update rule' : '切换规则失败'));
      }
    } finally {
      busyRef.current = false;
      setBusyId(null);
    }
  };

  const handleOpenHub = () => {
    requestRulesHubTab();
    onClose();
    store.openContextSidebar('prompts');
  };

  return (
    <div className="composer-rules-popover">
      <div className="composer-ws-head">
        <div className="composer-rules-head-left">
          {onBack ? (
            <button
              type="button"
              className="remote-card-mini-copy"
              aria-label={isEn ? 'Back' : '返回'}
              onClick={onBack}
            >
              <IconArrowLeft size={13} />
            </button>
          ) : null}
          <strong>{isEn ? 'Project Rules' : '项目规则'}</strong>
        </div>
        <span
          className={`pill tabular ${summary.truncated ? 'pill-warn' : 'pill-muted'}`}
          data-composer-rules-budget={`${summary.totalChars}/${summary.maxChars}`}
        >
          {summary.totalChars.toLocaleString('en-US')} / {summary.maxChars.toLocaleString('en-US')}
        </span>
      </div>

      {summary.truncated ? (
        <div className="rules-truncation-alert is-compact" role="status" data-composer-rules-truncated="true">
          <IconAlertFence size={14} />
          <span>
            {isEn
              ? `Truncated over ${summary.maxChars.toLocaleString('en-US')} chars (${summary.omittedHeadings.length} headings omitted)`
              : `超出 ${summary.maxChars.toLocaleString('en-US')} 字符已智能截断（省略 ${summary.omittedHeadings.length} 个章节）`}
          </span>
        </div>
      ) : null}

      {summary.rules.length === 0 ? (
        <div className="composer-ctx-empty">
          {isEn ? 'No global or workspace rule files found.' : '未发现全局或当前工作区规则文件。'}
        </div>
      ) : (
        <div className="composer-rules-list" role="list">
          {summary.rules.map((rule) => (
            <div key={rule.id} className="composer-rules-row" role="listitem" data-composer-rule-id={rule.id}>
              <div className="composer-rules-row-info">
                <span className="composer-rules-row-title">
                  <IconFileText size={13} />
                  <strong className="mono">{rule.name}</strong>
                  <span className="pill pill-muted">{shortScopeLabel(rule.scope, isEn)}</span>
                </span>
                <span className="composer-rules-row-sub">
                  <span className="mono">{rule.relativePath}</span>
                  <span className="tabular">{rule.charCount.toLocaleString('en-US')}</span>
                </span>
              </div>
              <button
                type="button"
                role="switch"
                aria-checked={rule.enabled}
                aria-busy={busyId === rule.id}
                aria-label={isEn ? `Toggle ${rule.name}` : `切换规则 ${rule.name}`}
                disabled={!canToggle}
                data-rule-toggle={rule.id}
                className={`composer-auto-approve-switch${rule.enabled ? ' is-on' : ''}`}
                onClick={() => { void handleToggle(rule); }}
              >
                <span className="composer-auto-approve-thumb" />
              </button>
            </div>
          ))}
        </div>
      )}

      <div className="composer-ws-footer-divider" />
      <button type="button" className="composer-ws-footer-btn" data-open-rules-hub="true" onClick={handleOpenHub}>
        <IconSliders size={14} />
        <span style={{ flex: 1, textAlign: 'left' }}>{isEn ? 'Manage Rules in Hub' : '在规则库中管理与编辑'}</span>
        <IconChevronRight size={13} />
      </button>
    </div>
  );
}

export function ComposerRulesPopover({
  store,
  isMobile,
  anchorRef,
  composerCardRef,
  onBack,
  onClose,
}: ComposerRulesPopoverProps) {
  const { locale } = useI18n();
  const isEn = locale === 'en';
  const popoverRef = useRef<HTMLDivElement | null>(null);
  const boxStyle = useComposerPopoverStyle({
    anchorRef,
    composerCardRef,
    isMobile,
    desiredDesktopWidth: 348,
  });

  useComposerPopoverFocus({
    open: true,
    ready: Boolean(boxStyle),
    containerRef: popoverRef,
    triggerRef: anchorRef,
    onEscape: () => {
      if (onBack) onBack();
      else onClose();
    },
  });

  if (typeof document === 'undefined') return null;

  return createPortal(
    <div
      ref={popoverRef}
      tabIndex={-1}
      data-composer-popover="rules"
      className="composer-model-popover is-portaled"
      role="dialog"
      aria-label={isEn ? 'Project rules' : '项目规则'}
      style={boxStyle ?? { position: 'fixed', left: 12, right: 12, bottom: 92, visibility: 'hidden' }}
    >
      <ComposerRulesPopoverContent store={store} isEn={isEn} onBack={onBack} onClose={onClose} />
    </div>,
    document.body,
  );
}
