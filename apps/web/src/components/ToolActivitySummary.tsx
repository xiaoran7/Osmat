import {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
  type ReactNode,
  type SyntheticEvent,
  type UIEvent,
  type WheelEvent,
} from 'react';
import { aggregateToolDiffsCached, createDiffAggregationCache, type DiffAggregationMemoState } from '../lib/diffAggregationCache';
import type { DiffableToolItem, ParsedDiffStats } from '../lib/universalDiffParser';
import { prefersReducedMotion } from '../utils/interactionPhysics';
import { countChatFindMatches } from '../utils/chatFindMatch';
import {
  clearProgrammaticInnerScroll,
  collectBoundedFindRanges,
  DEFAULT_TOOL_OUTPUT_TAIL_LINES,
  INNER_TAIL_BOTTOM_EPSILON_PX,
  isProgrammaticInnerScroll,
  LIVE_FIND_HIGHLIGHT_THROTTLE_MS,
  markProgrammaticInnerScroll,
  MAX_TOOL_OUTPUT_FIND_MARKS,
  resolveAnchorForFindMatch,
  resolveVisibleLinesForFindMatch,
  sliceToolOutputTail,
  sliceToolOutputWindow,
  stepAnchorEarlier,
  TOOL_OUTPUT_REVEAL_BATCH_LINES,
} from '../utils/toolOutputWindow';
import { AgentHubThinkingAccordion } from './AgentHubThinkingAccordion';
import { ScrollableCodeRegion } from './ScrollableCodeRegion';
import { UnifiedDiffViewer } from './UnifiedDiffViewer';
import { IconChevronRight } from './Icons';
import { inferToolCategory } from '../lib/turnActivity';
import { actions, ToolGlyph, type ToolCategory } from './TurnProgressIndicator';
export { inferToolCategory, ToolGlyph, type ToolCategory };
import '../styles/tool-output-controls.css';

function toolFilePath(name: string, detail: string) {
  if (!/^(read_file|view_file|open_file|read|cat|edit_file|write_file|create_file|write|edit)$/i.test(name)) return '';
  const path = detail.split(' · ', 1)[0]!.trim();
  return /^(?:[a-z]:)?[^\s"<>|{}\[\]:]+\.[\w-]+$/i.test(path) ? path : '';
}

export function toolPreview(name: string, detail: string) {
  return toolFilePath(name, detail).split(/[\\/]/).pop() || detail;
}

function ToolActivitySummary({ steps, expanded, isEn, onToggle }: {
  steps: ReadonlyArray<{ id: string; name: string; status?: string; detail?: string }>;
  expanded: boolean;
  isEn: boolean;
  onToggle: () => void;
}) {
  const labels = new Map<string, number>();
  let category: ToolCategory = 'other';
  for (const step of steps) {
    const kind = inferToolCategory(step.name);
    if (labels.size === 0) category = kind;
    const service = /^mcp__([^_].*?)__/i.exec(step.name)?.[1]?.replace(/[_-]+/g, ' ');
    const label = service ? `${isEn ? 'Use' : '使用'} ${service}` : actions[kind][isEn ? 1 : 0];
    labels.set(label, (labels.get(label) ?? 0) + 1);
  }
  const failed = steps.filter(step => step.status === 'failed' || step.status === 'blocked').length;
  const files = category === 'read' && labels.size === 1 && steps.length > 1 && !failed
    ? new Set(steps.map(step => toolFilePath(step.name, step.detail ?? '')).filter(Boolean)) : null;
  const summary = files?.size === steps.length
    ? (isEn ? `Read ${files.size} files` : `读取 ${files.size} 个文件`)
    : Array.from(labels, ([label, count]) => count > 1 ? `${label} × ${count}` : label).join(' · ');
  return (
    <button type="button" className="ah-activity-unified-main" data-message-id={`activity:${steps[0]?.id}`} aria-expanded={expanded} onClick={onToggle}>
      <ToolGlyph category={category} size={16} />
      <span className="ah-activity-summary">
        {summary}
      </span>
      {failed > 0 && <span className="tool-failure-count">{isEn ? `${failed} unsuccessful` : `${failed} 项未成功`}</span>}
      <span className={`ah-activity-chev${expanded ? ' is-open' : ''}`}><IconChevronRight size={13} /></span>
    </button>
  );
}

const useIsoLayoutEffect = typeof window !== 'undefined' ? useLayoutEffect : useEffect;

export function renderBoundedFindHighlight(
  text: string,
  query: string,
  keyBase: string,
  options?: {
    maxMarks?: number;
    targetMatchIndex?: number;
    occurrenceBase?: number;
    forceOccurrenceAttr?: boolean;
  },
): ReactNode {
  const maxMarks = options?.maxMarks ?? MAX_TOOL_OUTPUT_FIND_MARKS;
  const occurrenceBase = options?.occurrenceBase ?? 0;
  const { ranges, windowStart, truncated } = collectBoundedFindRanges(
    text,
    query,
    maxMarks,
    options?.targetMatchIndex,
  );
  if (ranges.length === 0) return text;
  const emitOccurrenceAttr = Boolean(
    options?.forceOccurrenceAttr || windowStart > 0 || truncated || occurrenceBase >= maxMarks,
  );
  const nodes: ReactNode[] = [];
  let lastEnd = 0;
  for (let i = 0; i < ranges.length; i += 1) {
    const [start, end] = ranges[i]!;
    if (start > lastEnd) nodes.push(text.slice(lastEnd, start));
    const occurrenceIndex = occurrenceBase + windowStart + i;
    nodes.push(
      <mark
        key={`${keyBase}-m-${windowStart + i}`}
        className="chat-find-mark"
        data-find-occurrence={emitOccurrenceAttr ? String(occurrenceIndex) : undefined}
      >
        {text.slice(start, end)}
      </mark>,
    );
    lastEnd = end;
  }
  if (lastEnd < text.length) nodes.push(text.slice(lastEnd));
  return nodes;
}

export function ToolCodeSection({
  label,
  text,
  output = false,
  isLive = false,
  isEn = false,
  findQuery = '',
  revealToken,
  revealMatchIndex,
  occurrenceOffset = 0,
}: {
  label: string;
  text: string;
  output?: boolean;
  isLive?: boolean;
  isEn?: boolean;
  findQuery?: string;
  revealToken?: number;
  revealMatchIndex?: number;
  occurrenceOffset?: number;
}) {
  const preRef = useRef<HTMLPreElement | null>(null);
  const [visibleLines, setVisibleLines] = useState(DEFAULT_TOOL_OUTPUT_TAIL_LINES);
  const [tailPaused, setTailPaused] = useState(false);
  const [pausedStartOffset, setPausedStartOffset] = useState<number | null>(null);
  const pendingPrependRef = useRef<{ scrollHeight: number; scrollTop: number } | null>(null);
  const pendingJumpToLatestRef = useRef(false);

  const tailWindow = useMemo(
    () => (output ? sliceToolOutputWindow(text, visibleLines, tailPaused ? pausedStartOffset : null) : null),
    [output, text, visibleLines, tailPaused, pausedStartOffset],
  );
  const currentStartOffsetRef = useRef(0);
  currentStartOffsetRef.current = tailWindow?.startOffset ?? 0;

  const pauseAtCurrentWindow = useCallback(() => {
    setTailPaused(true);
    setPausedStartOffset((prev) => (prev === null ? currentStartOffsetRef.current : prev));
  }, []);

  const visibleText = tailWindow ? tailWindow.visibleText : text;
  const hiddenLineCount = tailWindow?.hiddenLineCount ?? 0;
  const trailingHiddenLineCount = tailWindow?.trailingHiddenLineCount ?? 0;
  const trimmedQuery = findQuery.trim();

  const hiddenMatchCount = useMemo(() => {
    if (!output || !trimmedQuery || !tailWindow || tailWindow.startOffset <= 0) return 0;
    return countChatFindMatches(text.slice(0, tailWindow.startOffset), trimmedQuery);
  }, [output, trimmedQuery, tailWindow, text]);

  const targetInSection =
    typeof revealMatchIndex === 'number' ? revealMatchIndex - occurrenceOffset : undefined;
  const targetInVisible =
    targetInSection !== undefined && targetInSection >= hiddenMatchCount
      ? targetInSection - hiddenMatchCount
      : undefined;

  const lastRevealKeyRef = useRef('');

  useEffect(() => {
    if (!output || !revealToken || !trimmedQuery || !tailWindow) {
      lastRevealKeyRef.current = '';
      return;
    }
    const revealKey = `${revealToken}:${targetInSection ?? ''}:${trimmedQuery}`;
    if (revealKey === lastRevealKeyRef.current) return;
    lastRevealKeyRef.current = revealKey;
    if (tailPaused && pausedStartOffset !== null) {
      const resolved = resolveAnchorForFindMatch(
        text,
        trimmedQuery,
        tailWindow,
        visibleLines,
        targetInSection,
        TOOL_OUTPUT_REVEAL_BATCH_LINES,
      );
      if (resolved.changed) {
        setPausedStartOffset(resolved.nextStartOffset);
        if (resolved.nextVisibleLines !== visibleLines) {
          setVisibleLines(resolved.nextVisibleLines);
        }
      }
      return;
    }
    const needed = resolveVisibleLinesForFindMatch(
      text,
      trimmedQuery,
      visibleLines,
      targetInSection,
      TOOL_OUTPUT_REVEAL_BATCH_LINES,
    );
    if (needed > visibleLines) {
      setVisibleLines(needed);
      if (isLive) {
        const nextWindow = sliceToolOutputTail(text, needed);
        setTailPaused(true);
        setPausedStartOffset(nextWindow.startOffset);
      }
    } else if (isLive && (targetInSection === undefined || targetInSection >= 0)) {
      setTailPaused(true);
      setPausedStartOffset(tailWindow.startOffset);
    }
  }, [output, revealToken, targetInSection, trimmedQuery, text, visibleLines, isLive, tailPaused, pausedStartOffset, tailWindow]);

  const [liveHighlightText, setLiveHighlightText] = useState(visibleText);
  const lastHighlightAtRef = useRef(0);
  const highlightTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    if (highlightTimerRef.current !== null) {
      clearTimeout(highlightTimerRef.current);
      highlightTimerRef.current = null;
    }
    if (!trimmedQuery || !isLive) {
      setLiveHighlightText(visibleText);
      lastHighlightAtRef.current = Date.now();
      return;
    }
    const now = Date.now();
    const elapsed = now - lastHighlightAtRef.current;
    if (elapsed >= LIVE_FIND_HIGHLIGHT_THROTTLE_MS) {
      lastHighlightAtRef.current = now;
      setLiveHighlightText(visibleText);
      return;
    }
    highlightTimerRef.current = setTimeout(() => {
      highlightTimerRef.current = null;
      lastHighlightAtRef.current = Date.now();
      setLiveHighlightText(visibleText);
    }, LIVE_FIND_HIGHLIGHT_THROTTLE_MS - elapsed);
    return () => {
      if (highlightTimerRef.current !== null) {
        clearTimeout(highlightTimerRef.current);
        highlightTimerRef.current = null;
      }
    };
  }, [visibleText, trimmedQuery, isLive]);

  const renderedContent = useMemo<ReactNode>(() => {
    if (!trimmedQuery) return visibleText;
    if (isLive && !tailPaused && liveHighlightText !== visibleText) return visibleText;
    return renderBoundedFindHighlight(visibleText, trimmedQuery, label, {
      maxMarks: MAX_TOOL_OUTPUT_FIND_MARKS,
      targetMatchIndex: targetInVisible,
      occurrenceBase: occurrenceOffset + hiddenMatchCount,
      forceOccurrenceAttr: hiddenMatchCount > 0,
    });
  }, [
    visibleText,
    trimmedQuery,
    isLive,
    tailPaused,
    liveHighlightText,
    label,
    targetInVisible,
    occurrenceOffset,
    hiddenMatchCount,
  ]);

  useIsoLayoutEffect(() => {
    if (!output) return;
    const el = preRef.current;
    if (!el) return;
    if (pendingPrependRef.current) {
      const prev = pendingPrependRef.current;
      pendingPrependRef.current = null;
      const delta = el.scrollHeight - prev.scrollHeight;
      if (delta > 0) {
        const nextTop = prev.scrollTop + delta;
        markProgrammaticInnerScroll(el, nextTop);
        el.scrollTop = nextTop;
      }
      return;
    }
    if (pendingJumpToLatestRef.current) {
      pendingJumpToLatestRef.current = false;
      const maxTop = Math.max(0, el.scrollHeight - el.clientHeight);
      markProgrammaticInnerScroll(el, maxTop);
      el.scrollTop = maxTop;
      return;
    }
    if (!isLive || tailPaused) return;
    const maxTop = Math.max(0, el.scrollHeight - el.clientHeight);
    if (maxTop > 0 && Math.abs(el.scrollTop - maxTop) > 1) {
      markProgrammaticInnerScroll(el, maxTop);
      el.scrollTop = maxTop;
    }
  }, [output, visibleText, isLive, tailPaused]);

  const handleScroll = useCallback((event: UIEvent<HTMLPreElement>) => {
    const el = event.currentTarget;
    if (isProgrammaticInnerScroll(el)) return;
    const distFromBottom = Math.max(0, el.scrollHeight - el.clientHeight - el.scrollTop);
    if (distFromBottom <= INNER_TAIL_BOTTOM_EPSILON_PX) {
      setTailPaused(false);
      setPausedStartOffset(null);
    } else if (isLive) {
      pauseAtCurrentWindow();
    }
  }, [isLive, pauseAtCurrentWindow]);

  const handleWheel = useCallback((event: WheelEvent<HTMLPreElement>) => {
    clearProgrammaticInnerScroll(event.currentTarget);
    if (event.deltaY < 0 && isLive) pauseAtCurrentWindow();
  }, [isLive, pauseAtCurrentWindow]);

  const handleUserInteract = useCallback((event: SyntheticEvent<HTMLPreElement>) => {
    clearProgrammaticInnerScroll(event.currentTarget);
  }, []);

  const handleKeyDown = useCallback((event: KeyboardEvent<HTMLPreElement>) => {
    if (event.key === 'ArrowUp' || event.key === 'PageUp' || event.key === 'Home') {
      clearProgrammaticInnerScroll(event.currentTarget);
      if (isLive) pauseAtCurrentWindow();
    } else if (event.key === 'ArrowDown' || event.key === 'PageDown' || event.key === 'End') {
      clearProgrammaticInnerScroll(event.currentTarget);
    }
  }, [isLive, pauseAtCurrentWindow]);

  const handleRevealEarlier = useCallback(() => {
    const el = preRef.current;
    if (el) {
      pendingPrependRef.current = { scrollHeight: el.scrollHeight, scrollTop: el.scrollTop };
    }
    if (tailPaused || isLive) {
      const anchor = pausedStartOffset ?? currentStartOffsetRef.current;
      const stepped = stepAnchorEarlier(text, anchor, TOOL_OUTPUT_REVEAL_BATCH_LINES);
      if (isLive) setTailPaused(true);
      setPausedStartOffset(stepped.startOffset);
      if (stepped.addedLines > 0) {
        setVisibleLines((prev) => prev + stepped.addedLines);
      }
      return;
    }
    setVisibleLines((prev) => prev + TOOL_OUTPUT_REVEAL_BATCH_LINES);
  }, [isLive, tailPaused, pausedStartOffset, text]);

  const handleJumpToLatest = useCallback(() => {
    pendingJumpToLatestRef.current = true;
    setTailPaused(false);
    setPausedStartOffset(null);
    const el = preRef.current;
    if (!el) return;
    const maxTop = Math.max(0, el.scrollHeight - el.clientHeight);
    markProgrammaticInnerScroll(el, maxTop);
    el.scrollTop = maxTop;
  }, []);

  const showJumpToLatest = tailPaused && (isLive || trailingHiddenLineCount > 0);
  const showOutputControls = output && (hiddenLineCount > 0 || showJumpToLatest);
  const revealStep = Math.min(TOOL_OUTPUT_REVEAL_BATCH_LINES, hiddenLineCount);

  return (
    <div className="ah-tool-section">
      {showOutputControls ? (
        <div className="ah-tool-section-head">
          <div className="ah-tool-section-label">{label}</div>
          <div className="ah-tool-output-controls">
            {hiddenLineCount > 0 && (
              <>
                <span className="ah-tool-output-meta tabular">
                  {isEn
                    ? `${hiddenLineCount} earlier ${hiddenLineCount === 1 ? 'line' : 'lines'} hidden`
                    : `已折叠更早 ${hiddenLineCount} 行`}
                </span>
                <button
                  type="button"
                  className="ah-tool-output-reveal-btn"
                  onClick={handleRevealEarlier}
                >
                  {isEn ? `Show ${revealStep} earlier` : `展开更早 ${revealStep} 行`}
                </button>
              </>
            )}
            {showJumpToLatest && (
              <button
                type="button"
                className="ah-tool-output-jump-btn"
                onClick={handleJumpToLatest}
              >
                {isEn ? 'Jump to latest' : '回到底部'}
              </button>
            )}
          </div>
        </div>
      ) : (
        <div className="ah-tool-section-label">{label}</div>
      )}
      <ScrollableCodeRegion
        ref={output ? preRef : undefined}
        className={output ? 'ah-output-pre mono' : 'ah-code-pre mono'}
        aria-label={label}
        onScroll={output ? handleScroll : undefined}
        onWheel={output ? handleWheel : undefined}
        onTouchStart={output ? handleUserInteract : undefined}
        onPointerDown={output ? handleUserInteract : undefined}
        onKeyDown={output ? handleKeyDown : undefined}
      >
        {renderedContent}
      </ScrollableCodeRegion>
    </div>
  );
}

const INITIAL_TOOLS = 8;
const BATCH_SIZE = 15;
const LONG_LIST = 10;

type ActivityItem = DiffableToolItem & { id: string; status?: string };

interface ActivityProps<T extends ActivityItem> {
  tools: readonly T[];
  isEn: boolean;
  renderTool: (item: T) => ReactNode;
  includeBlocked?: boolean;
  onQuote?: (label: string, text: string) => void;
}

export function ToolActivityGroup<T extends ActivityItem>({
  thoughts, isThinkingLive, defaultExpanded, unwrapSingle = false, describe, anchorId, blockId, findQuery = '', revealToken, revealThinking = false, revealToolItemId, ...props
}: ActivityProps<T> & {
  thoughts: readonly string[];
  isThinkingLive?: boolean;
  defaultExpanded: boolean;
  unwrapSingle?: boolean;
  describe: (item: T) => { name: string; detail?: string };
  anchorId?: string;
  blockId?: string;
  findQuery?: string;
  revealToken?: number;
  revealThinking?: boolean;
  revealToolItemId?: string;
}) {
  const { tools, isEn } = props;
  const [expanded, setExpanded] = useState(() => defaultExpanded || Boolean(revealToken));
  const [closing, setClosing] = useState(false);
  const [readingThought, setReadingThought] = useState(() => Boolean(revealToken && revealThinking));
  useEffect(() => {
    if (!revealToken) return;
    setClosing(false);
    setExpanded(true);
    if (revealThinking) setReadingThought(true);
  }, [revealToken, revealThinking]);

  const thinking = thoughts.length ? (
    <AgentHubThinkingAccordion text={thoughts.join('\n\n---\n\n')} segmentCount={thoughts.length}
      anchorId={!tools.length && anchorId ? `thinking:${anchorId}` : undefined}
      isLive={isThinkingLive} isEn={isEn} defaultOpen={readingThought}
      findQuery={findQuery} revealToken={revealThinking ? revealToken : undefined}
      onOpenChange={open => {
        setReadingThought(open);
        // Keep a standalone thought open when the first tool joins it.
        if (!tools.length) setExpanded(open);
      }} />
  ) : null;
  if (!tools.length) {
    return blockId && thinking ? <div data-find-block-id={blockId}>{thinking}</div> : thinking;
  }
  if (unwrapSingle && tools.length === 1 && thoughts.length === 0) {
    return props.renderTool(tools[0]!);
  }

  return (
    <div className={`ah-activity-unified${expanded ? ' is-open' : ''}`} data-find-block-id={blockId}>
      <ToolActivitySummary
        steps={tools.map(item => ({ id: item.id, status: item.status, ...describe(item) }))}
        expanded={expanded} isEn={isEn}
        onToggle={() => {
          setClosing(expanded && !prefersReducedMotion());
          setExpanded(!expanded);
        }}
      />
      {(expanded || closing) && (
        <div className={`osmat-disclosure-body${expanded ? ' is-open' : ''}`} aria-hidden={!expanded} inert={!expanded}
          onTransitionEnd={event => {
            if (event.target === event.currentTarget && event.propertyName === 'grid-template-rows') setClosing(false);
          }}>
          <div className="osmat-disclosure-inner">
            <ToolActivityPanel {...props} thinking={thinking} revealToken={revealToken} revealToolItemId={revealToolItemId} />
          </div>
        </div>
      )}
    </div>
  );
}

function DiffFileItem({
  diff,
  defaultOpen,
  isEn,
  onQuote,
}: {
  diff: ParsedDiffStats;
  defaultOpen: boolean;
  isEn: boolean;
  onQuote?: (label: string, text: string) => void;
}) {
  const [open, setOpen] = useState(defaultOpen);
  return (
    <details
      className="ah-diff-file-item"
      open={open}
      onToggle={event => setOpen(event.currentTarget.open)}
    >
      <summary className="ah-diff-file-summary">
        <span className="ah-diff-file-lead">
          <span className={`ctx-diff-status-badge is-${diff.status}`}>
            {diff.status === 'added' ? (isEn ? 'Added' : '新增') : diff.status === 'deleted' ? (isEn ? 'Deleted' : '删除') : (isEn ? 'Edited' : '修改')}
          </span>
          <span className="mono ah-diff-file-name" title={diff.filePath}>{diff.filePath}</span>
        </span>
        <span className="ah-diff-stat-pair tabular">
          {diff.added > 0 && <span className="ah-diff-add">+{diff.added}</span>}
          {diff.removed > 0 && <span className="ah-diff-del">-{diff.removed}</span>}
        </span>
      </summary>
      {open && (
        <UnifiedDiffViewer
          lines={diff.lines}
          patch={diff.patch}
          resetKey={diff.filePath}
          filePath={diff.filePath}
          maxInitialLines={160}
          isEn={isEn}
          showCopy
          compact
          onCommentLine={onQuote ? (c) => onQuote(c.label, c.quoteText) : undefined}
        />
      )}
    </details>
  );
}

function ToolActivityPanel<T extends ActivityItem>({
  tools, thinking, isEn, renderTool, includeBlocked, onQuote, revealToken, revealToolItemId,
}: ActivityProps<T> & { thinking: ReactNode; revealToken?: number; revealToolItemId?: string }) {
  const diffCacheRef = useRef<DiffAggregationMemoState | null>(null);
  const diffs = useMemo(() => {
    diffCacheRef.current ??= createDiffAggregationCache();
    return aggregateToolDiffsCached(tools, diffCacheRef.current);
  }, [tools]);
  const uid = useId();
  const [showDiff, setShowDiff] = useState(false);
  const [failedOnly, setFailedOnly] = useState(false);
  // Keep the first row of the open list mounted as new calls arrive.
  const [first, setFirst] = useState(() => {
    const base = tools.length > LONG_LIST ? tools.length - INITIAL_TOOLS : 0;
    if (!revealToolItemId) return base;
    const idx = tools.findIndex(item => item.id === revealToolItemId);
    return idx >= 0 ? Math.min(base, idx) : base;
  });
  const lastRevealToken = useRef<number | undefined>(undefined);
  useEffect(() => {
    if (lastRevealToken.current === revealToken) return;
    lastRevealToken.current = revealToken;
    if (!revealToken) return;
    setShowDiff(false);
    if (!revealToolItemId) return;
    const idx = tools.findIndex(item => item.id === revealToolItemId);
    if (idx < 0) return;
    setFirst(prev => Math.min(prev, idx));
    const item = tools[idx];
    if (item && item.status !== 'failed' && item.status !== 'blocked') {
      setFailedOnly(false);
    }
  }, [revealToken, revealToolItemId, tools]);
  const failures = tools.filter(item => item.status === 'failed' || item.status === 'blocked');
  const filtering = failedOnly && failures.length > 0;
  const start = tools.length > LONG_LIST ? Math.min(first, tools.length - INITIAL_TOOLS) : 0;
  const visible = filtering ? failures : tools.slice(start);
  const hasTabs = diffs.length > 0;
  const files = hasTabs && showDiff;
  const added = diffs.reduce((count, diff) => count + diff.added, 0);
  const removed = diffs.reduce((count, diff) => count + diff.removed, 0);
  const count = tools.length + (thinking ? 1 : 0);

  const tab = (diff: boolean, label: ReactNode) => {
    const selected = files === diff;
    const id = uid + (diff ? '-files' : '-steps');
    return (
      <button type="button" role="tab" id={id} aria-controls={id + '-panel'}
        aria-selected={selected} tabIndex={selected ? 0 : -1}
        className={`ah-activity-subtab${selected ? ' active' : ''}`}
        onClick={() => setShowDiff(diff)}
        onKeyDown={event => {
          if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
          event.preventDefault();
          const next = event.key === 'Home' ? true : event.key === 'End' ? false : !diff;
          setShowDiff(next);
          document.getElementById(uid + (next ? '-files' : '-steps'))?.focus({ preventScroll: true });
        }}>
        {label}
      </button>
    );
  };

  return (
    <div className="ah-activity-unified-body" data-message-id={hasTabs ? `panels:${tools[0]?.id}` : undefined}>
      {hasTabs && (
        <div className="ah-activity-subtabs" role="tablist" aria-label={isEn ? 'Activity details' : '过程详情'}>
          {tab(true, <>
            <span>{isEn ? `Changed files (${diffs.length})` : `文件变更 (${diffs.length})`}</span>
            <span className="ah-diff-stat-pair tabular">
              {added > 0 && <span className="ah-diff-add">+{added}</span>}
              {removed > 0 && <span className="ah-diff-del">-{removed}</span>}
            </span>
          </>)}
          {tab(false, <span>{isEn ? `Steps (${count})` : `执行步骤 (${count})`}</span>)}
        </div>
      )}
      <div className={hasTabs ? 'ah-activity-panels' : undefined}>
        {files && (
          <div className="ah-diff-file-list" role="tabpanel" id={uid + '-files-panel'} aria-labelledby={uid + '-files'}>
            {diffs.map((d, index) => (
              <DiffFileItem key={d.filePath} diff={d} defaultOpen={diffs.length <= 2 && index === 0} isEn={isEn} onQuote={onQuote} />
            ))}
          </div>
        )}
        <div className="ah-activity-body" role={hasTabs ? 'tabpanel' : undefined} id={uid + '-steps-panel'}
          aria-labelledby={hasTabs ? uid + '-steps' : undefined} inert={files} aria-hidden={files}>
          {thinking}
          {tools.length > LONG_LIST && (
            <div className="ah-activity-progressive-bar">
              {!filtering && (start > 0 ? (
                <>
                  <button type="button" className="ah-activity-progressive-btn is-primary"
                    onClick={() => setFirst(Math.max(0, start - BATCH_SIZE))}>
                    {start <= BATCH_SIZE
                      ? (isEn ? `Show ${start} earlier` : `展开更早 ${start} 项`)
                      : (isEn ? `Show ${BATCH_SIZE} earlier (${start} hidden)` : `展开更早 ${BATCH_SIZE} 项（还有 ${start} 项）`)}
                  </button>
                  {start > BATCH_SIZE && (
                    <button type="button" className="ah-activity-progressive-btn" onClick={() => setFirst(0)}>
                      {isEn ? 'Show all' : '全部展开'}
                    </button>
                  )}
                </>
              ) : (
                <button type="button" className="ah-activity-progressive-btn" onClick={() => setFirst(tools.length - INITIAL_TOOLS)}>
                  {isEn ? `Keep latest ${INITIAL_TOOLS}` : `仅保留最近 ${INITIAL_TOOLS} 项`}
                </button>
              ))}
              {failures.length > 0 && (
                <button type="button" className={`ah-activity-progressive-btn${filtering ? ' is-danger-active' : ''}`}
                  aria-pressed={filtering} onClick={() => setFailedOnly(!filtering)}>
                  {filtering ? (isEn ? 'Show all steps' : '显示全部步骤') : isEn ? `Failed only (${failures.length})`
                    : `${includeBlocked ? '仅看异常' : '仅看失败'} (${failures.length})`}
                </button>
              )}
            </div>
          )}
          <div className="ah-activity-tool-list">{visible.map(renderTool)}</div>
        </div>
      </div>
    </div>
  );
}
