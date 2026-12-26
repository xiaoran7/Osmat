/**
 * Osmat v2.7.6 — Shared Unified Diff Viewer (`UnifiedDiffViewer.tsx`).
 * Consistent high-craft diff rendering with old/new line numbers, hunk headers,
 * color-coded +/- lines, copy-patch action, and bounded expand-more disclosure.
 * Used across AgentHub tool cards, merged activity rollups, Osmat native tool cards, and Right Sidebar Review.
 * Author: Tanner
 */
import { memo, useEffect, useRef, useState } from 'react';
import type { ParsedDiffLine } from '../lib/universalDiffParser';
import { createCopyFeedbackController } from './AgentHubMessageCard';
import { IconCheck, IconCopy } from './Icons';
import { ScrollableCodeRegion } from './ScrollableCodeRegion';

export interface UnifiedDiffViewerProps {
  lines: ReadonlyArray<ParsedDiffLine>;
  patch?: string;
  maxInitialLines?: number;
  isEn?: boolean;
  showCopy?: boolean;
  compact?: boolean;
  ariaLabel?: string;
}

const DIFF_EXPAND_STEP = 200;

export const UnifiedDiffViewer = memo(function UnifiedDiffViewer({
  lines,
  patch,
  maxInitialLines = 140,
  isEn = false,
  showCopy = false,
  compact = false,
  ariaLabel,
}: UnifiedDiffViewerProps) {
  const initialVisible = Math.max(1, maxInitialLines);
  const [visibleCount, setVisibleCount] = useState(initialVisible);
  const [copied, setCopied] = useState(false);
  const copyCtrlRef = useRef<ReturnType<typeof createCopyFeedbackController> | null>(null);
  useEffect(() => {
    const ctrl = createCopyFeedbackController(setCopied);
    copyCtrlRef.current = ctrl;
    return () => {
      ctrl.dispose();
      if (copyCtrlRef.current === ctrl) copyCtrlRef.current = null;
    };
  }, []);
  useEffect(() => {
    setVisibleCount(initialVisible);
  }, [lines, initialVisible]);

  const effectiveVisible = Math.min(lines.length, Math.max(initialVisible, visibleCount));
  const visibleLines = effectiveVisible >= lines.length ? lines : lines.slice(0, effectiveVisible);
  const hiddenCount = Math.max(0, lines.length - visibleLines.length);
  const canCollapse = lines.length > initialVisible && visibleLines.length > initialVisible;
  const nextStep = Math.min(DIFF_EXPAND_STEP, hiddenCount);
  const hasMultipleBatches = hiddenCount > DIFF_EXPAND_STEP;
  const hasLineNums = visibleLines.some((l) => l.oldLine !== undefined || l.newLine !== undefined);

  const handleCopy = () => {
    const raw = patch ?? lines.map((l) => l.text).join('\n');
    if (!raw) return;
    void copyCtrlRef.current?.copy(raw, 'diff');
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
      <ScrollableCodeRegion
        as="div"
        className="ah-diff-viewer mono"
        aria-label={ariaLabel ?? (isEn ? 'Unified diff' : '代码差异')}
      >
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
        {hiddenCount > 0 || canCollapse ? (
          <div className="ah-diff-more-row">
            {hiddenCount > 0 ? (
              <button
                type="button"
                className="ah-mini-copy-btn"
                onClick={() =>
                  setVisibleCount((prev) =>
                    Math.min(lines.length, Math.max(initialVisible, prev) + DIFF_EXPAND_STEP),
                  )
                }
              >
                <span>
                  {hasMultipleBatches
                    ? (isEn
                        ? `Show next ${nextStep} lines (${hiddenCount} left)`
                        : `展开下 ${nextStep} 行（剩余 ${hiddenCount} 行）`)
                    : (isEn
                        ? `Show remaining ${hiddenCount} lines`
                        : `展开剩余 ${hiddenCount} 行`)}
                </span>
              </button>
            ) : null}
            {hasMultipleBatches ? (
              <button
                type="button"
                className="ah-mini-copy-btn"
                onClick={() => setVisibleCount(lines.length)}
              >
                <span>
                  {isEn ? `Show all ${lines.length} lines` : `展开全部 ${lines.length} 行`}
                </span>
              </button>
            ) : null}
            {canCollapse ? (
              <button
                type="button"
                className="ah-mini-copy-btn"
                onClick={() => setVisibleCount(initialVisible)}
              >
                <span>
                  {isEn ? `Collapse to ${initialVisible} lines` : `收起至前 ${initialVisible} 行`}
                </span>
              </button>
            ) : null}
          </div>
        ) : null}
      </ScrollableCodeRegion>
    </div>
  );
});
