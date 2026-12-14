/**
 * Osmat v2.7.5 — Unified Bare Inline Thinking Disclosure (`AgentHubThinkingAccordion.tsx`).
 * Uses the single bare Text Shimmer inline style (ui-design Rule 15 & Rule 18):
 * zero boxed card, zero 3-dot pill chrome, zero fake timers, copy action only when expanded.
 * Author: Tanner
 */
import { memo, useState } from 'react';
import { IconCheck, IconChevronRight, IconCopy } from './Icons';

export interface AgentHubThinkingAccordionProps {
  text: string;
  segmentCount?: number;
  isLive?: boolean;
  defaultOpen?: boolean;
  isEn?: boolean;
}

export const AgentHubThinkingAccordion = memo(function AgentHubThinkingAccordion({
  text,
  segmentCount = 1,
  isLive = false,
  defaultOpen = false,
  isEn = false,
}: AgentHubThinkingAccordionProps) {
  const [open, setOpen] = useState(defaultOpen);
  const [copied, setCopied] = useState(false);

  const clean = text.trim();
  if (!clean) return null;

  const titleLabel = isLive
    ? (isEn ? 'Thinking' : '正在思考')
    : segmentCount > 1
      ? (isEn ? `Thought process (${segmentCount} merged)` : `思考过程（合并 ${segmentCount} 段）`)
      : (isEn ? 'Thought process' : '思考过程');

  const handleCopy = async () => {
    try {
      await navigator.clipboard.writeText(clean);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1500);
    } catch { /* ignore */ }
  };

  return (
    <div className="cds-thinking ah-thinking-accordion">
      <div className="cds-thinking-header">
        <button
          type="button"
          className="cds-thinking-toggle"
          aria-expanded={open}
          onClick={() => setOpen((p) => !p)}
        >
          <span className={isLive ? 'remote-text-shimmer' : 'cds-thinking-title'}>
            {titleLabel}
          </span>
          <span
            className={`cds-thinking-chevron${open ? ' open' : ''}`}
            aria-hidden="true"
          >
            <IconChevronRight size={13} />
          </span>
        </button>

        {open ? (
          <button
            type="button"
            className="cds-thinking-copy"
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

      <div className={`cds-thinking-body${open ? ' open' : ''}`}>
        <div className="cds-thinking-body-inner">
          <div className="cds-thinking-text">{clean}</div>
        </div>
      </div>
    </div>
  );
});
