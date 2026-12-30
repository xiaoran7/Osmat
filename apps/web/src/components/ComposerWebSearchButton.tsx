/**
 * Osmat — Native Composer Web Search Mode Toggle (`ComposerWebSearchButton.tsx`).
 * Switches per-turn web search between `auto`, `on`, and `off` using project SVG icons,
 * and offers a direct jump to Web Search Settings when an unconfigured API provider is selected.
 * Author: Tanner
 */
import { useEffect, useRef, type RefObject } from 'react';
import { createPortal } from 'react-dom';
import type { WebSearchMode } from '@osmat/protocol';
import {
  formatWebSearchProviderLabel,
  isSelectedWebSearchProviderUnconfigured,
  normalizePublicWebSearchSettings,
} from '../state/webSearchSettings';
import type { OsmatProductStore } from '../types/product';
import { useComposerPopoverFocus, useComposerPopoverStyle } from './ComposerModelPopover';
import { IconCheck, IconGlobe, IconSliders } from './Icons';
import { registerOverlayBackHandler } from './Primitives';

const MODE_OPTIONS: ReadonlyArray<{
  id: WebSearchMode;
  labelZh: string;
  labelEn: string;
  descZh: string;
  descEn: string;
}> = [
  {
    id: 'auto',
    labelZh: '自动',
    labelEn: 'Auto',
    descZh: '按需延迟发现并调用联网搜索',
    descEn: 'Discover and use web search when needed',
  },
  {
    id: 'on',
    labelZh: '开启',
    labelEn: 'On',
    descZh: '首轮立即启用联网搜索并核验时效信息',
    descEn: 'Promote web search on turn 1 for fresh facts',
  },
  {
    id: 'off',
    labelZh: '关闭',
    labelEn: 'Off',
    descZh: '本轮彻底禁用联网搜索工具',
    descEn: 'Exclude web search from this run',
  },
];

export interface ComposerWebSearchButtonProps {
  store: OsmatProductStore;
  open: boolean;
  isEn: boolean;
  isMobile: boolean;
  composerCardRef: RefObject<HTMLElement | null>;
  onToggle: () => void;
  onClose: () => void;
}

export function ComposerWebSearchButton({
  store,
  open,
  isEn,
  isMobile,
  composerCardRef,
  onToggle,
  onClose,
}: ComposerWebSearchButtonProps) {
  const mode: WebSearchMode = store.webSearchMode ?? 'auto';
  const webSearchSettings = store.settings.webSearch;
  const onSelectMode = store.setWebSearchMode;
  const onOpenSettings = store.openWebSearchSettings;
  const wrapRef = useRef<HTMLDivElement | null>(null);
  const popoverRef = useRef<HTMLDivElement | null>(null);
  const ws = normalizePublicWebSearchSettings(webSearchSettings);
  const unconfigured = isSelectedWebSearchProviderUnconfigured(ws);
  const providerLabel = formatWebSearchProviderLabel(ws.defaultProvider, isEn);

  const modeShortLabel =
    mode === 'on'
      ? (isEn ? 'Search On' : '联网开')
      : mode === 'off'
        ? (isEn ? 'Search Off' : '联网关')
        : (isEn ? 'Search' : '联网');

  const ariaLabel = isEn
    ? `Web search: ${mode} (${providerLabel})`
    : `联网搜索：${mode === 'on' ? '开启' : mode === 'off' ? '关闭' : '自动'}（${providerLabel}）`;

  const triggerBtnRef = useRef<HTMLButtonElement | null>(null);
  const style = useComposerPopoverStyle({
    open,
    anchorRef: wrapRef,
    composerCardRef,
    isMobile,
    desiredDesktopWidth: 256,
  });
  useComposerPopoverFocus({
    open,
    ready: Boolean(style),
    containerRef: popoverRef,
    triggerRef: triggerBtnRef,
    onEscape: onClose,
  });

  useEffect(() => {
    if (!open) return undefined;
    return registerOverlayBackHandler(onClose);
  }, [open, onClose]);

  if (store.connectionMode === 'platform-gateway' || !onSelectMode) return null;

  const btnClass = [
    'composer-tool-btn',
    'is-web-search',
    mode === 'on' ? 'active is-web-search-on' : mode === 'off' ? 'is-web-search-off' : '',
    open ? 'active' : '',
  ]
    .filter(Boolean)
    .join(' ');

  return (
    <div ref={wrapRef} className="composer-tier-wrap" data-composer-popover="web-search">
      <button
        ref={triggerBtnRef}
        type="button"
        className={btnClass}
        aria-expanded={open}
        aria-haspopup="menu"
        aria-label={ariaLabel}
        title={ariaLabel}
        data-web-search-mode={mode}
        onClick={onToggle}
      >
        <IconGlobe size={15} />
        <span className="composer-tool-label">{modeShortLabel}</span>
      </button>

      {open && style && typeof document !== 'undefined'
        ? createPortal(
            <div
              ref={popoverRef}
              className={`ah-composer-popover is-portaled composer-web-search-popover${isMobile ? ' is-mobile-sheet' : ''}`}
              role="menu"
              aria-label={isEn ? 'Web search mode' : '联网搜索模式'}
              data-composer-popover="web-search-menu"
              style={style}
            >
              <div className="muted-text" style={{ padding: '4px 9px 6px', fontSize: '0.75rem', fontWeight: 500 }}>
                {isEn ? `Web Search · ${providerLabel}` : `联网搜索 · ${providerLabel}`}
              </div>

              {MODE_OPTIONS.map((opt) => {
                const selected = mode === opt.id;
                return (
                  <button
                    key={opt.id}
                    type="button"
                    role="menuitemradio"
                    aria-checked={selected}
                    className={`ah-composer-popover-item${selected ? ' active' : ''}`}
                    style={selected ? { background: 'var(--remote-hover)' } : undefined}
                    onClick={() => {
                      onSelectMode(opt.id);
                      onClose();
                    }}
                  >
                    <span className="ah-composer-popover-text" style={{ flex: 1, display: 'flex', flexDirection: 'column', gap: 2 }}>
                      <span style={{ fontWeight: 500, fontSize: '0.84375rem' }}>{isEn ? opt.labelEn : opt.labelZh}</span>
                      <span className="muted-text" style={{ fontSize: '0.75rem', lineHeight: 1.35 }}>{isEn ? opt.descEn : opt.descZh}</span>
                    </span>
                    {selected ? <IconCheck size={14} /> : null}
                  </button>
                );
              })}

              {unconfigured && onOpenSettings ? (
                <div className="composer-web-search-notice" role="status">
                  <span>
                    {isEn
                      ? `${providerLabel} needs credentials before searching.`
                      : `${providerLabel} 尚未配置凭据，请先前往设置填写。`}
                  </span>
                  <button
                    type="button"
                    className="btn btn-compact btn-primary"
                    onClick={() => {
                      onClose();
                      onOpenSettings();
                    }}
                  >
                    {isEn ? 'Configure' : '前往配置'}
                  </button>
                </div>
              ) : null}

              {onOpenSettings ? (
                <>
                  <div style={{ height: 1, background: 'var(--remote-line)', margin: '4px 6px' }} />
                  <button
                    type="button"
                    role="menuitem"
                    className="ah-composer-popover-item"
                    onClick={() => {
                      onClose();
                      onOpenSettings();
                    }}
                  >
                    <IconSliders size={14} />
                    <span style={{ fontSize: '0.84375rem', fontWeight: 500 }}>
                      {isEn ? 'Web Search Settings…' : '搜索源与密钥设置…'}
                    </span>
                  </button>
                </>
              ) : null}
            </div>,
            document.body,
          )
        : null}
    </div>
  );
}
