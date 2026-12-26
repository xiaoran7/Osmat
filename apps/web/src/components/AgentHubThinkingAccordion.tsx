/**
 * Osmat v2.7.5 — Unified Bare Inline Thinking Disclosure (`AgentHubThinkingAccordion.tsx`).
 * Uses the single bare Text Shimmer inline style (ui-design Rule 15 & Rule 18):
 * zero boxed card, zero 3-dot pill chrome, zero fake timers, copy action only when expanded.
 * Author: Tanner
 */
import { memo, useEffect, useRef, useState } from 'react';
import { IconCheck, IconChevronRight, IconCopy } from './Icons';
import { copyTextUniversal } from './MarkdownCodeAndBlocks';
import { MarkdownView } from './MarkdownView';

export interface AgentHubThinkingAccordionProps {
  text: string;
  title?: string;
  segmentCount?: number;
  isLive?: boolean;
  defaultOpen?: boolean;
  onOpenChange?: (open: boolean) => void;
  isEn?: boolean;
  anchorId?: string;
  findQuery?: string;
  revealToken?: number;
}

export const AgentHubThinkingAccordion = memo(function AgentHubThinkingAccordion({
  text,
  title,
  segmentCount = 1,
  isLive = false,
  defaultOpen = false,
  onOpenChange,
  isEn = false,
  anchorId,
  findQuery = '',
  revealToken,
}: AgentHubThinkingAccordionProps) {
  const [open, setOpen] = useState(() => defaultOpen || Boolean(revealToken));
  const [copied, setCopied] = useState(false);
  const copyTimerRef = useRef<number | null>(null);
  const onOpenChangeRef = useRef(onOpenChange);
  onOpenChangeRef.current = onOpenChange;
  useEffect(() => () => { if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current); }, []);
  useEffect(() => {
    if (!revealToken) return;
    setOpen(true);
    onOpenChangeRef.current?.(true);
  }, [revealToken]);

  const clean = text.trim();
  if (!clean && !isLive) return null;

  const titleLabel = isLive
    ? (isEn ? 'Thinking' : '正在思考')
    : segmentCount > 1
      ? (isEn ? `Thought process (${segmentCount} merged)` : `思考过程（合并 ${segmentCount} 段）`)
      : (isEn ? 'Thought process' : '思考过程');

  const handleCopy = async () => {
    if (await copyTextUniversal(clean, isEn ? 'Thinking' : '思考过程')) {
      setCopied(true);
      if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current);
      copyTimerRef.current = window.setTimeout(() => setCopied(false), 1500);
    }
  };

  return (
    <div className="cds-thinking ah-thinking-accordion" data-message-id={anchorId}>
      <div className="cds-thinking-header">
        <button
          type="button"
          className="cds-thinking-toggle"
          aria-expanded={open}
          onClick={() => {
            setOpen(!open);
            onOpenChange?.(!open);
          }}
        >
          <span className={isLive ? 'remote-text-shimmer' : 'cds-thinking-title'}>
            {title ?? titleLabel}
          </span>
          <span
            className={`cds-thinking-chevron${open ? ' open' : ''}`}
            aria-hidden="true"
          >
            <IconChevronRight size={13} />
          </span>
        </button>

        {open && clean ? (
          <button
            type="button"
            className={`cds-thinking-copy${copied ? ' is-copied' : ''}`}
            onClick={() => void handleCopy()}
            aria-label={isEn ? 'Copy thinking' : '复制思考过程'}
          >
            {copied ? (
              <span className="cds-thinking-copied">
                <IconCheck size={12} />
                <span>{isEn ? 'Copied' : '已复制'}</span>
              </span>
            ) : (
              <>
                <IconCopy size={12} />
                <span>{isEn ? 'Copy' : '复制'}</span>
              </>
            )}
          </button>
        ) : null}
      </div>

      <div className={`cds-thinking-body${open ? ' open' : ''}`} aria-hidden={!open} inert={!open}>
        <div className="cds-thinking-body-inner">
          <div className="cds-thinking-text">
            {open && <MarkdownView content={clean} findQuery={findQuery} keyPrefix="thinking" isStreaming={isLive} />}
          </div>
        </div>
      </div>
    </div>
  );
});
