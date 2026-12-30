/**
 * Osmat v2.7.6 — Shared Unified & Split Diff Viewer (`UnifiedDiffViewer.tsx`).
 * Consistent high-craft diff rendering with old/new line numbers, hunk headers,
 * color-coded +/- lines, responsive Unified/Split toggle, inline quote comments,
 * copy-patch action, and bounded expand-more disclosure.
 * Used across AgentHub tool cards, merged activity rollups, Osmat native tool cards, and Right Sidebar Review.
 * Author: Tanner
 */
import { memo, useEffect, useRef, useState } from 'react';
import {
  buildSplitDiffRows,
  canUseSplitDiffLayout,
  formatDiffLineCommentQuote,
  inferDiffFilePath,
  type DiffLineCommentPayload,
  type DiffLineCommentTarget,
  type DiffViewMode,
} from '../lib/diffSplitLayout';
import type { ParsedDiffLine } from '../lib/universalDiffParser';
import { createCopyFeedbackController } from './AgentHubMessageCard';
import { DiffLineCommentPopover } from './DiffLineCommentPopover';
import { IconCheck, IconCopy, IconPlus } from './Icons';
import { ScrollableCodeRegion } from './ScrollableCodeRegion';
import { formatDiffCommentButtonLabel, SplitDiffTable } from './SplitDiffTable';
import '../styles/diff-viewer-split.css';

export type { DiffLineCommentPayload, DiffViewMode };

export interface UnifiedDiffViewerProps {
  lines: ReadonlyArray<ParsedDiffLine>;
  patch?: string;
  filePath?: string;
  maxInitialLines?: number;
  isEn?: boolean;
  showCopy?: boolean;
  compact?: boolean;
  ariaLabel?: string;
  resetKey?: string;
  defaultMode?: DiffViewMode;
  onCommentLine?: (payload: DiffLineCommentPayload) => void;
}

const DIFF_EXPAND_STEP = 200;

export function deriveDiffTargetSignature(lines: ReadonlyArray<ParsedDiffLine>): string {
  if (lines.length === 0) return '';
  const parts: string[] = [];
  const headerScan = Math.min(lines.length, 6);
  for (let i = 0; i < headerScan; i += 1) {
    const ln = lines[i]!;
    if (
      ln.kind === 'meta' &&
      (ln.text.startsWith('--- ') || ln.text.startsWith('+++ ') || ln.text.startsWith('diff --git '))
    ) {
      parts.push(ln.text.slice(0, 160));
    }
  }
  const anchorCount = Math.min(lines.length, 4);
  for (let i = 0; i < anchorCount; i += 1) {
    const ln = lines[i]!;
    parts.push(`${ln.kind}:${ln.oldLine ?? ''}:${ln.newLine ?? ''}:${ln.text.slice(0, 120)}`);
  }
  return parts.join('\n');
}

function readViewportWidth(): number {
  return typeof window !== 'undefined' ? window.innerWidth : 1024;
}

function resolveUnifiedLineNumber(line: ParsedDiffLine): number | undefined {
  if (line.kind === 'del') return line.oldLine;
  return line.newLine ?? line.oldLine;
}

export const UnifiedDiffViewer = memo(function UnifiedDiffViewer({
  lines,
  patch,
  filePath,
  maxInitialLines = 140,
  isEn = false,
  showCopy = false,
  compact = false,
  ariaLabel,
  resetKey,
  defaultMode = 'unified',
  onCommentLine,
}: UnifiedDiffViewerProps) {
  const initialVisible = Math.max(1, maxInitialLines);
  const [visibleCount, setVisibleCount] = useState(initialVisible);
  const [copied, setCopied] = useState(false);
  const [preferredMode, setPreferredMode] = useState<DiffViewMode>(defaultMode);
  const [viewportWidth, setViewportWidth] = useState<number>(readViewportWidth);
  const [containerWidth, setContainerWidth] = useState<number | null>(null);
  const [activeComment, setActiveComment] = useState<DiffLineCommentTarget | null>(null);
  const wrapRef = useRef<HTMLDivElement | null>(null);
  const copyCtrlRef = useRef<ReturnType<typeof createCopyFeedbackController> | null>(null);

  useEffect(() => {
    const ctrl = createCopyFeedbackController(setCopied);
    copyCtrlRef.current = ctrl;
    return () => {
      ctrl.dispose();
      if (copyCtrlRef.current === ctrl) copyCtrlRef.current = null;
    };
  }, []);
  const targetSignature = resetKey ?? deriveDiffTargetSignature(lines);
  const resetIdentity = `${targetSignature}\0${initialVisible}`;
  const prevResetIdentityRef = useRef(resetIdentity);

  useEffect(() => {
    if (prevResetIdentityRef.current === resetIdentity) return;
    prevResetIdentityRef.current = resetIdentity;
    setVisibleCount(initialVisible);
    setActiveComment(null);
  }, [resetIdentity, initialVisible]);

  useEffect(() => {
    if (typeof window === 'undefined') return;
    const onResize = () => setViewportWidth(window.innerWidth);
    window.addEventListener('resize', onResize, { passive: true });
    return () => window.removeEventListener('resize', onResize);
  }, []);

  useEffect(() => {
    const el = wrapRef.current;
    if (!el) return;
    const measure = () => {
      const w = el.getBoundingClientRect?.().width ?? el.clientWidth ?? 0;
      if (w > 0) setContainerWidth(w);
    };
    measure();
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver((entries) => {
      const entry = entries[0];
      if (!entry) return;
      const width = entry.contentRect.width;
      if (width > 0) setContainerWidth(width);
    });
    observer.observe(el);
    return () => observer.disconnect();
  }, []);

  const canSplit = canUseSplitDiffLayout(viewportWidth, containerWidth);
  const effectiveMode: DiffViewMode = canSplit ? preferredMode : 'unified';
  const resolvedFilePath = inferDiffFilePath(lines, filePath);

  const effectiveVisible = Math.min(lines.length, Math.max(initialVisible, visibleCount));
  const visibleLines = effectiveVisible >= lines.length ? lines : lines.slice(0, effectiveVisible);
  const hiddenCount = Math.max(0, lines.length - visibleLines.length);
  const canCollapse = lines.length > initialVisible && visibleLines.length > initialVisible;
  const nextStep = Math.min(DIFF_EXPAND_STEP, hiddenCount);
  const hasMultipleBatches = hiddenCount > DIFF_EXPAND_STEP;
  const hasLineNums = visibleLines.some((l) => l.oldLine !== undefined || l.newLine !== undefined);
  const splitRows = effectiveMode === 'split' ? buildSplitDiffRows(visibleLines) : [];

  const handleCopy = () => {
    const raw = patch ?? lines.map((l) => l.text).join('\n');
    if (!raw) return;
    void copyCtrlRef.current?.copy(raw, 'diff');
  };

  const handleOpenComment = (target: DiffLineCommentTarget) => {
    setActiveComment((prev) =>
      prev && prev.sourceIndex === target.sourceIndex && prev.side === target.side ? null : target,
    );
  };

  const handleCloseComment = () => {
    wrapRef.current?.querySelector<HTMLButtonElement>('.ah-diff-comment-trigger[aria-expanded="true"]')
      ?.focus({ preventScroll: true });
    setActiveComment(null);
  };

  const handleSubmitComment = (note: string) => {
    if (!activeComment || !onCommentLine) return;
    const payload = formatDiffLineCommentQuote({
      filePath: resolvedFilePath,
      lineNumber: activeComment.lineNumber,
      side: activeComment.side,
      lineKind: activeComment.lineKind,
      lineText: activeComment.lineText,
      note,
      isEn,
    });
    onCommentLine(payload);
    setActiveComment(null);
  };

  const showBar = showCopy || canSplit;
  const canComment = Boolean(onCommentLine);
  const regionLabel =
    ariaLabel ??
    (effectiveMode === 'split'
      ? (isEn ? 'Split diff' : '双栏代码差异')
      : (isEn ? 'Unified diff' : '代码差异'));

  return (
    <div ref={wrapRef} className={`ah-diff-viewer-wrap${compact ? ' is-compact' : ''}`}>
      {showBar ? (
        <div className="ah-diff-viewer-bar">
          <span className="ah-diff-viewer-meta tabular">
            {isEn ? `${lines.length} lines` : `共 ${lines.length} 行`}
          </span>
          <div className="ah-diff-viewer-bar-actions">
            {canSplit ? (
              <div
                className="ah-diff-mode-toggle"
                role="group"
                aria-label={isEn ? 'Diff layout' : '差异视图'}
              >
                <button
                  type="button"
                  className={`ah-diff-mode-btn${effectiveMode === 'unified' ? ' is-active' : ''}`}
                  aria-pressed={effectiveMode === 'unified'}
                  onClick={() => setPreferredMode('unified')}
                >
                  {isEn ? 'Unified' : '单栏'}
                </button>
                <button
                  type="button"
                  className={`ah-diff-mode-btn${effectiveMode === 'split' ? ' is-active' : ''}`}
                  aria-pressed={effectiveMode === 'split'}
                  onClick={() => setPreferredMode('split')}
                >
                  {isEn ? 'Split' : '双栏'}
                </button>
              </div>
            ) : null}
            {showCopy ? (
              <button type="button" className="ah-mini-copy-btn" onClick={handleCopy}>
                {copied ? <IconCheck size={11} /> : <IconCopy size={11} />}
                <span>{copied ? (isEn ? 'Copied' : '已复制') : (isEn ? 'Copy diff' : '复制补丁')}</span>
              </button>
            ) : null}
          </div>
        </div>
      ) : null}
      <ScrollableCodeRegion
        as="div"
        className={`ah-diff-viewer mono${effectiveMode === 'split' ? ' is-split' : ''}`}
        aria-label={regionLabel}
      >
        {effectiveMode === 'split' ? (
          <SplitDiffTable
            rows={splitRows}
            filePath={resolvedFilePath}
            isEn={isEn}
            canComment={canComment}
            activeComment={activeComment}
            onOpenComment={handleOpenComment}
            onSubmitComment={handleSubmitComment}
            onCloseComment={handleCloseComment}
          />
        ) : (
          visibleLines.map((line, idx) => {
            const isCommentable = canComment && (line.kind === 'add' || line.kind === 'del' || line.kind === 'ctx');
            const isSelected = activeComment !== null && activeComment.sourceIndex === idx;
            const lineNumber = isSelected ? activeComment.lineNumber : resolveUnifiedLineNumber(line);
            const side = isSelected ? activeComment.side : line.kind === 'del' ? 'old' : 'new';
            const targetBase = resolvedFilePath || (isEn ? 'diff' : '代码差异');
            const targetLabel = lineNumber !== undefined ? `${targetBase}:L${lineNumber}` : targetBase;

            const commentTrigger = isCommentable ? (
              <button
                type="button"
                className={`ah-diff-comment-trigger${isSelected ? ' is-active' : ''}`}
                aria-label={formatDiffCommentButtonLabel(side, lineNumber, isEn)}
                aria-expanded={isSelected}
                onClick={() => {
                  handleOpenComment({
                    sourceIndex: idx,
                    side,
                    lineKind: line.kind as 'add' | 'del' | 'ctx',
                    lineNumber,
                    lineText: line.text,
                  });
                }}
              >
                <IconPlus size={10} />
              </button>
            ) : null;

            return (
              <div key={idx} className="ah-diff-row-anchor">
                <div
                  className={`ah-diff-line is-${line.kind}${hasLineNums ? ' has-gutter' : ''}${isCommentable ? ' is-commentable' : ''}${isSelected ? ' is-comment-active' : ''}`}
                >
                  {hasLineNums ? (
                    <span className="ah-diff-gutter tabular" aria-hidden={isCommentable ? undefined : true}>
                      {commentTrigger}
                      <span className="ah-diff-ln">
                        {line.kind === 'del' || line.kind === 'ctx' ? (line.oldLine ?? '') : ''}
                      </span>
                      <span className="ah-diff-ln">
                        {line.kind === 'add' || line.kind === 'ctx' ? (line.newLine ?? '') : ''}
                      </span>
                    </span>
                  ) : commentTrigger}
                  <span className="ah-diff-code">{line.text || ' '}</span>
                </div>
                {isSelected && activeComment ? (
                  <div className="ah-diff-unified-popover-slot">
                    <DiffLineCommentPopover
                      targetLabel={targetLabel}
                      lineText={activeComment.lineText}
                      isEn={isEn}
                      onSubmit={handleSubmitComment}
                      onClose={handleCloseComment}
                    />
                  </div>
                ) : null}
              </div>
            );
          })
        )}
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
