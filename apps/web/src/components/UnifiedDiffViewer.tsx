/**
 * Osmat v2.7.6 — Shared Unified Diff Viewer (`UnifiedDiffViewer.tsx`).
 * Consistent high-craft diff rendering with old/new line numbers, hunk headers,
 * color-coded +/- lines, copy-patch action, and bounded expand-more disclosure.
 * Used across AgentHub tool cards, merged activity rollups, Osmat native tool cards, and Right Sidebar Review.
 * Author: Tanner
 */
import { memo, useEffect, useRef, useState } from 'react';
import type { ParsedDiffLine } from '../lib/universalDiffParser';
import { IconCheck, IconCopy } from './Icons';
import { copyTextUniversal } from './MarkdownView';

export interface UnifiedDiffViewerProps {
  lines: ReadonlyArray<ParsedDiffLine>;
  patch?: string;
  maxInitialLines?: number;
  isEn?: boolean;
  showCopy?: boolean;
  compact?: boolean;
}

export const UnifiedDiffViewer = memo(function UnifiedDiffViewer({
  lines,
  patch,
  maxInitialLines = 140,
  isEn = false,
  showCopy = false,
  compact = false,
}: UnifiedDiffViewerProps) {
  const [expandedAll, setExpandedAll] = useState(false);
  const [copied, setCopied] = useState(false);
  const copyTimerRef = useRef<number | null>(null);
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current);
        copyTimerRef.current = null;
      }
    };
  }, []);

  const visibleLines = expandedAll || lines.length <= maxInitialLines
    ? lines
    : lines.slice(0, maxInitialLines);
  const hiddenCount = Math.max(0, lines.length - visibleLines.length);
  const hasLineNums = visibleLines.some((l) => l.oldLine !== undefined || l.newLine !== undefined);

  const handleCopy = () => {
    const raw = patch ?? lines.map((l) => l.text).join('\n');
    if (!raw) return;
    void copyTextUniversal(raw).then((ok) => {
      if (!ok || !mountedRef.current) return;
      setCopied(true);
      if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current);
      copyTimerRef.current = window.setTimeout(() => {
        copyTimerRef.current = null;
        setCopied(false);
      }, 1500);
    });
  };

  return (
    <div className={`ah-diff-viewer-wrap${compact ? ' is-compact' : ''}`}>
      {showCopy ? (
        <div className="ah-diff-viewer-bar">
          <span className="ah-diff-viewer-meta tabular">
            {isEn ? `${lines.length} lines` : `共 ${lines.length} 行`}
          </span>
          <button type="button" className="ah-mini-copy-btn" onClick={handleCopy}>
            {copied ? <IconCheck size={11} /> : <IconCopy size={11} />}
            <span>{copied ? (isEn ? 'Copied' : '已复制') : (isEn ? 'Copy diff' : '复制补丁')}</span>
          </button>
        </div>
      ) : null}
      <div className="ah-diff-viewer mono">
        {visibleLines.map((line, idx) => (
          <div key={idx} className={`ah-diff-line is-${line.kind}${hasLineNums ? ' has-gutter' : ''}`}>
            {hasLineNums ? (
              <span className="ah-diff-gutter tabular" aria-hidden="true">
                <span className="ah-diff-ln">{line.kind === 'del' || line.kind === 'ctx' ? (line.oldLine ?? '') : ''}</span>
                <span className="ah-diff-ln">{line.kind === 'add' || line.kind === 'ctx' ? (line.newLine ?? '') : ''}</span>
              </span>
            ) : null}
            <span className="ah-diff-code">{line.text || ' '}</span>
          </div>
        ))}
        {hiddenCount > 0 ? (
          <div className="ah-diff-more-row">
            <button
              type="button"
              className="ah-mini-copy-btn"
              onClick={() => setExpandedAll(true)}
            >
              <span>
                {isEn
                  ? `Show remaining ${hiddenCount} lines`
                  : `展开剩余 ${hiddenCount} 行`}
              </span>
            </button>
          </div>
        ) : null}
      </div>
    </div>
  );
});
