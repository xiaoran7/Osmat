/**
 * Osmat — Timeline Tool Grouping, `ToolGroupCard`, `ThinkingBlock`, `MessageActionRow` & `LiveStreamingTurn` (`TimelineToolGroupCard.tsx`).
 * Extracted from `OsmatRemoteTimeline.tsx` for strict single-file hygiene and isolated leaf memoization.
 * Author: Tanner
 */
import { memo, useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import type { SessionTreeEntry, TodoChecklistItem } from '@osmat/protocol';
import { useI18n } from '../i18n/messages';
import { normalizePlanStepStatus, type PlanStepEntry } from '../lib/liveTurnProgress';
import { extractAllToolDiffs, type ParsedDiffStats } from '../lib/universalDiffParser';
import { countChatFindMatches } from '../utils/chatFindMatch';
import { prefersReducedMotion } from '../utils/interactionPhysics';
import { IconCheck, IconChevronRight, IconCopy } from './Icons';
import { inferToolCategory, ToolActivityGroup, ToolCodeSection, ToolGlyph, toolPreview, type ToolCategory } from './ToolActivitySummary';
import { createCopyFeedbackController } from './AgentHubMessageCard';
import { formatFriendlyToolLabel, renderToolDiffs } from './AgentHubToolCard';
import { AgentHubThinkingAccordion } from './AgentHubThinkingAccordion';
import { highlightFind } from './highlightText';

export { highlightMatch } from './highlightText';

export { LiveStreamingTurn, MessageActionRow } from './TimelineMessageActions';

export interface MergedToolItem {
  id: string;
  toolName: string;
  category: ToolCategory;
  argSummary: string;
  rawInput?: Record<string, unknown>;
  outputText: string;
  status: 'running' | 'completed' | 'blocked' | 'failed';
  diffStat?: { additions: number; deletions: number; patch?: string };
}

export type TimelineBlock =
  | { kind: 'entry'; entry: SessionTreeEntry; omitThinking?: boolean }
  | { kind: 'tool_group'; id: string; items: MergedToolItem[]; thinkingSegments?: string[] };

function summarizeInput(input?: Record<string, unknown>): string {
  if (!input) return '';
  for (const key of ['path', 'filePath', 'file_path', 'command', 'cmd', 'pattern', 'query', 'packageName', 'url', 'action']) {
    const value = input[key];
    if (typeof value === 'string' && value.trim()) return value.trim().slice(0, 512);
  }
  return '';
}

const CACHED_TIME_FMT =
  typeof Intl !== 'undefined' ? new Intl.DateTimeFormat(undefined, { hour: '2-digit', minute: '2-digit' }) : null;
const MAX_FORMATTED_TIME_CACHE = 512;
const formattedTimeCache = new Map<string | number, string>();

export function formatEntryTime(ts?: string | number): string {
  if (!ts) return '';
  const cached = formattedTimeCache.get(ts);
  if (cached !== undefined) return cached;
  const d = new Date(ts);
  const formatted = Number.isNaN(d.getTime())
    ? ''
    : (CACHED_TIME_FMT ? CACHED_TIME_FMT.format(d) : d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }));
  if (formattedTimeCache.size >= MAX_FORMATTED_TIME_CACHE) {
    const oldest = formattedTimeCache.keys().next().value;
    if (oldest !== undefined) formattedTimeCache.delete(oldest);
  }
  formattedTimeCache.set(ts, formatted);
  return formatted;
}

function mergeToolRun(run: SessionTreeEntry[]): MergedToolItem[] {
  const resultByParent = new Map<string, SessionTreeEntry>();
  const resultById = new Map<string, SessionTreeEntry>();
  for (let i = 0; i < run.length; i += 1) {
    const r = run[i]!;
    if (r.kind === 'tool_result') {
      if (r.parentId && !resultByParent.has(r.parentId)) resultByParent.set(r.parentId, r);
      if (!resultById.has(r.id)) resultById.set(r.id, r);
    }
  }
  const consumed = new Set<string>();
  const items: MergedToolItem[] = [];
  for (let i = 0; i < run.length; i += 1) {
    const entry = run[i]!;
    if (entry.kind === 'tool_call') {
      const paired = resultByParent.get(entry.id) ?? resultById.get(`${entry.id}_res`);
      if (paired) consumed.add(paired.id);
      const name = entry.toolName ?? paired?.toolName ?? entry.title ?? 'tool';
      items.push({
        id: entry.id,
        toolName: name,
        category: inferToolCategory(name),
        argSummary: summarizeInput(entry.toolInput),
        rawInput: entry.toolInput,
        outputText: paired?.content ?? entry.content ?? '',
        status: paired?.toolStatus ?? entry.toolStatus ?? 'completed',
        diffStat: paired?.diffStat ?? entry.diffStat,
      });
    } else if (entry.kind === 'tool_result' && !consumed.has(entry.id)) {
      const name = entry.toolName ?? entry.title ?? 'tool';
      items.push({
        id: entry.id,
        toolName: name,
        category: inferToolCategory(name),
        argSummary: '',
        outputText: entry.content ?? '',
        status: entry.toolStatus ?? 'completed',
        diffStat: entry.diffStat,
      });
    }
  }
  return items;
}

export function isAssistantEntryVisible(
  entry: SessionTreeEntry,
  options?: { showInlineThinking?: boolean; isFailedEntry?: boolean },
): boolean {
  if (entry.kind !== 'assistant') return true;
  const hasBody = Boolean((entry.content ?? '').trim());
  const hasThinking = options?.showInlineThinking ?? Boolean((entry.thinking ?? '').trim());
  const isFailed = options?.isFailedEntry ?? Boolean(entry.isError || entry.toolStatus === 'failed');
  const hasDagSnapshot = Boolean(entry.dagSnapshot && entry.dagSnapshot.length > 0);
  return hasBody || hasThinking || isFailed || hasDagSnapshot;
}

function isTransparentSeparator(entry: SessionTreeEntry): boolean {
  if (entry.kind === 'system_delta' || entry.kind === 'mode_handoff' || entry.kind === 'context_edit') return true;
  if (entry.kind === 'assistant') return !isAssistantEntryVisible(entry);
  return false;
}

function isThinkingOnlyAssistant(entry: SessionTreeEntry): boolean {
  return (
    entry.kind === 'assistant' &&
    !(entry.content ?? '').trim() &&
    Boolean((entry.thinking ?? '').trim()) &&
    !entry.isError &&
    entry.toolStatus !== 'failed' &&
    !(entry.dagSnapshot && entry.dagSnapshot.length > 0)
  );
}

const EMPTY_TOOL_ITEMS: MergedToolItem[] = [];
const EMPTY_THINKING_SEGMENTS: string[] = [];

function sameDiffStat(
  a?: MergedToolItem['diffStat'],
  b?: MergedToolItem['diffStat'],
): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return a.additions === b.additions && a.deletions === b.deletions && a.patch === b.patch;
}

function sameMergedToolItem(a: MergedToolItem, b: MergedToolItem): boolean {
  return (
    a === b ||
    (a.id === b.id &&
      a.toolName === b.toolName &&
      a.category === b.category &&
      a.argSummary === b.argSummary &&
      a.rawInput === b.rawInput &&
      a.outputText === b.outputText &&
      a.status === b.status &&
      sameDiffStat(a.diffStat, b.diffStat))
  );
}

function sameStringArray(a?: readonly string[], b?: readonly string[]): boolean {
  if (a === b) return true;
  if (!a || !b || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

function sameToolGroupBlock(
  prev: Extract<TimelineBlock, { kind: 'tool_group' }>,
  next: Extract<TimelineBlock, { kind: 'tool_group' }>,
): boolean {
  if (prev.id !== next.id || prev.items.length !== next.items.length) return false;
  if (!sameStringArray(prev.thinkingSegments, next.thinkingSegments)) return false;
  for (let i = 0; i < next.items.length; i += 1) {
    if (!sameMergedToolItem(prev.items[i]!, next.items[i]!)) return false;
  }
  return true;
}

export function buildTimelineBlocks(
  entries: SessionTreeEntry[],
  isStreamingSession: boolean,
  mergeAdjacentTools = true,
  previousBlocks?: ReadonlyArray<TimelineBlock>,
): TimelineBlock[] {
  let lastUserIdx = -1;
  let lastAssistantAfterUserIdx = -1;
  for (let i = 0; i < entries.length; i += 1) {
    const e = entries[i];
    if (e?.kind === 'user') {
      lastUserIdx = i;
      lastAssistantAfterUserIdx = -1;
    } else if (e?.kind === 'assistant' && lastUserIdx >= 0 && ((e.content ?? '').trim() || (e.thinking ?? '').trim())) {
      lastAssistantAfterUserIdx = i;
    }
  }
  const activeTailBoundary = Math.max(lastUserIdx, lastAssistantAfterUserIdx);

  const appendToProcessGroup = (id: string, items: MergedToolItem[], thinkingSegments: string[]) => {
    const cleanThinking = thinkingSegments.map((s) => s.trim()).filter(Boolean);
    if (items.length === 0 && cleanThinking.length === 0) return;
    const prevBlock = blocks.at(-1);
    if (mergeAdjacentTools && prevBlock && prevBlock.kind === 'tool_group') {
      if (items.length > 0) prevBlock.items = [...prevBlock.items, ...items];
      if (cleanThinking.length > 0) {
        prevBlock.thinkingSegments = [...(prevBlock.thinkingSegments ?? []), ...cleanThinking];
      }
      return;
    }
    blocks.push({
      kind: 'tool_group',
      id,
      items,
      ...(cleanThinking.length > 0 ? { thinkingSegments: cleanThinking } : {}),
    });
  };

  const blocks: TimelineBlock[] = [];
  let idx = 0;
  while (idx < entries.length) {
    const cur = entries[idx];
    if (!cur) {
      idx += 1;
      continue;
    }
    if (cur.kind === 'tool_call' || cur.kind === 'tool_result' || (mergeAdjacentTools && isThinkingOnlyAssistant(cur))) {
      const startIdx = idx;
      const run: SessionTreeEntry[] = [];
      const thinkingSegments: string[] = [];
      while (idx < entries.length) {
        const next = entries[idx];
        if (!next) break;
        if (next.kind === 'tool_call' || next.kind === 'tool_result') {
          run.push(next);
          idx += 1;
          continue;
        }
        if (mergeAdjacentTools && isThinkingOnlyAssistant(next)) {
          if (next.thinking?.trim()) thinkingSegments.push(next.thinking.trim());
          idx += 1;
          continue;
        }
        if (isTransparentSeparator(next)) {
          idx += 1;
          continue;
        }
        break;
      }
      if (!(isStreamingSession && startIdx > activeTailBoundary)) {
        const merged = mergeToolRun(run);
        if (!mergeAdjacentTools) {
          for (const item of merged) {
            blocks.push({ kind: 'tool_group', id: `tg_${item.id}`, items: [item] });
          }
        } else {
          const groupId = `tg_${cur.id}`;
          appendToProcessGroup(groupId, merged, thinkingSegments);
        }
      }
      continue;
    }
    if (mergeAdjacentTools && cur.kind === 'assistant' && cur.thinking?.trim()) {
      const prevBlock = blocks.at(-1);
      if (prevBlock && prevBlock.kind === 'tool_group') {
        prevBlock.thinkingSegments = [...(prevBlock.thinkingSegments ?? []), cur.thinking.trim()];
        blocks.push({ kind: 'entry', entry: cur, omitThinking: true });
        idx += 1;
        continue;
      }
    }
    blocks.push({ kind: 'entry', entry: cur });
    idx += 1;
  }
  if (!previousBlocks || previousBlocks.length === 0) return blocks;
  const prevToolGroups = new Map<string, Extract<TimelineBlock, { kind: 'tool_group' }>>();
  const prevEntryBlocks = new Map<string, Extract<TimelineBlock, { kind: 'entry' }>>();
  for (let i = 0; i < previousBlocks.length; i += 1) {
    const prev = previousBlocks[i];
    if (prev?.kind === 'tool_group') {
      prevToolGroups.set(prev.id, prev);
    } else if (prev?.kind === 'entry') {
      prevEntryBlocks.set(prev.entry.id, prev);
    }
  }
  for (let i = 0; i < blocks.length; i += 1) {
    const block = blocks[i];
    if (!block) continue;
    if (block.kind === 'entry') {
      const prev = prevEntryBlocks.get(block.entry.id);
      if (prev && prev.entry === block.entry && prev.omitThinking === block.omitThinking) {
        blocks[i] = prev;
      }
      continue;
    }
    const prev = prevToolGroups.get(block.id);
    if (!prev) continue;
    if (sameToolGroupBlock(prev, block)) {
      blocks[i] = prev;
      continue;
    }
    const prevItemsById = new Map<string, MergedToolItem>();
    for (let j = 0; j < prev.items.length; j += 1) {
      const prevItem = prev.items[j]!;
      prevItemsById.set(prevItem.id, prevItem);
    }
    let allSameItems = block.items.length === prev.items.length;
    for (let j = 0; j < block.items.length; j += 1) {
      const nextItem = block.items[j]!;
      const prevItem = prevItemsById.get(nextItem.id);
      if (prevItem && sameMergedToolItem(prevItem, nextItem)) {
        block.items[j] = prevItem;
      }
      if (allSameItems && block.items[j] !== prev.items[j]) {
        allSameItems = false;
      }
    }
    if (allSameItems) {
      block.items = prev.items;
    }
    if (prev.thinkingSegments && sameStringArray(prev.thinkingSegments, block.thinkingSegments)) {
      block.thinkingSegments = prev.thinkingSegments;
    }
  }
  return blocks;
}

export function mapTodosToPlanSteps(todos: ReadonlyArray<TodoChecklistItem>): PlanStepEntry[] {
  return todos.map((it) => ({ step: it.title, status: normalizePlanStepStatus(it.status) }));
}

export function buildContextualFollowups(
  bodyText: string,
  locale: 'zh' | 'en',
  fallback: readonly string[],
): readonly string[] {
  const text = bodyText.trim();
  if (!text) return fallback;
  const hasCode = /```/.test(text);
  const hasError = /error|exception|failed|stack|报错|失败|异常/i.test(text);
  const hasSteps = /(?:^|\n)\s*(?:1\.|步骤|Step\s*1)/i.test(text);
  if (locale === 'en') {
    if (hasError) return ['Pinpoint the root cause and apply the minimal fix', 'Add a regression test covering this failure', 'Explain how to verify the fix'];
    if (hasCode) return ['Review edge cases and add unit tests', 'Simplify this implementation further', 'Summarize the key changes made'];
    if (hasSteps) return ['Start executing Step 1 now', 'Identify risks before making changes', 'Give me a shorter checklist'];
    return fallback;
  }
  if (hasError) return ['定位根因并给出最小修复方案', '补充一条防回归单元测试', '列出如何验证已修复'];
  if (hasCode) return ['检查边界条件并补充单元测试', '把上面改动精简到最核心实现', '总结关键变更与影响范围'];
  if (hasSteps) return ['直接按第 1 步开始执行', '先列出执行前的潜在风险点', '压缩成一份 3 条以内的速查清单'];
  return fallback;
}

export const ThinkingBlock = memo(function ThinkingBlock({
  title,
  text,
  isLive = false,
  findQuery = '',
  revealToken,
}: {
  title: string;
  text: string;
  isLive?: boolean;
  findQuery?: string;
  revealToken?: number;
}) {
  const { locale } = useI18n();
  return (
    <AgentHubThinkingAccordion
      title={title}
      text={text}
      isLive={isLive}
      isEn={locale === 'en'}
      findQuery={findQuery}
      revealToken={revealToken}
    />
  );
});

const STATUS_LABELS_EN = { blocked: 'Blocked', failed: 'Failed', running: 'Running', completed: 'Done' } as const;
const STATUS_LABELS_ZH = { blocked: '已拦截', failed: '失败', running: '执行中', completed: '已完成' } as const;

const describeMergedToolItem = (item: MergedToolItem) => ({ name: item.toolName, detail: item.argSummary });

function NativeToolRowBody({
  item,
  diffs,
  isEn,
  copyBtn,
  copiedBtn,
  quoteBtn,
  findQuery = '',
  revealToken,
  revealMatchIndex,
  onQuote,
}: {
  item: MergedToolItem;
  diffs: ParsedDiffStats[] | undefined;
  isEn: boolean;
  copyBtn: string;
  copiedBtn: string;
  quoteBtn: string;
  findQuery?: string;
  revealToken?: number;
  revealMatchIndex?: number;
  onQuote?: (label: string, text: string) => void;
}) {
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

  const { shell, inputJson, payload } = useMemo(() => {
    const commandKey = typeof item.rawInput?.command === 'string' ? 'command' : 'cmd';
    const nextShell = item.category === 'command' && typeof item.rawInput?.[commandKey] === 'string'
      ? item.rawInput[commandKey]
      : undefined;
    const input = { ...item.rawInput };
    if (typeof nextShell === 'string') delete input[commandKey];
    const nextInputJson = Object.keys(input).length ? JSON.stringify(input, null, 2) : '';
    const patch = diffs?.map((diff) => diff.patch).join('\n');
    const nextPayload = patch || item.outputText || (typeof nextShell === 'string' && !nextInputJson ? nextShell :
      item.rawInput && JSON.stringify(item.rawInput, null, 2));
    return { shell: nextShell, inputJson: nextInputJson, payload: nextPayload };
  }, [item, diffs]);

  const findOffsets = useMemo(() => {
    const q = findQuery.trim();
    if (!q) return { shell: 0, inputJson: 0, output: 0 };
    const argCount = item.argSummary ? countChatFindMatches(toolPreview(item.toolName, item.argSummary), q) : 0;
    const shellCount = typeof shell === 'string' ? countChatFindMatches(shell, q) : 0;
    const inputCount = inputJson && !diffs ? countChatFindMatches(inputJson, q) : 0;
    return {
      shell: argCount,
      inputJson: argCount + shellCount,
      output: argCount + shellCount + inputCount,
    };
  }, [findQuery, item.argSummary, item.toolName, shell, inputJson, diffs]);

  return (
    <div className="ah-tool-body">
      {typeof shell === 'string' && (
        <ToolCodeSection
          label={isEn ? 'Command' : '命令'}
          text={shell}
          findQuery={findQuery}
          revealMatchIndex={revealMatchIndex}
          occurrenceOffset={findOffsets.shell}
        />
      )}
      {inputJson && !diffs && (
        <ToolCodeSection
          label={isEn ? 'Parameters' : '参数'}
          text={inputJson}
          findQuery={findQuery}
          revealMatchIndex={revealMatchIndex}
          occurrenceOffset={findOffsets.inputJson}
        />
      )}
      {diffs ? renderToolDiffs({ toolId: item.id, diffs, isEn, singleFileLines: 240, onQuote }) : item.outputText ? (
        <ToolCodeSection
          label={isEn ? 'Output' : '输出'}
          text={item.outputText}
          output
          isLive={item.status === 'running'}
          isEn={isEn}
          findQuery={findQuery}
          revealToken={revealToken}
          revealMatchIndex={revealMatchIndex}
          occurrenceOffset={findOffsets.output}
        />
      ) : null}
      {payload && (
        <div className="ah-tool-foot-actions">
          <button type="button" className="remote-card-mini-copy" onClick={() => { void copyCtrlRef.current?.copy(payload, item.toolName); }}>
            <IconCopy size={14} /><span>{copied ? copiedBtn : copyBtn}</span>
          </button>
          <button type="button" className="remote-card-mini-copy" onClick={() => onQuote?.(item.toolName, payload.slice(0, 800))}>
            <span>{quoteBtn}</span>
          </button>
        </div>
      )}
    </div>
  );
}

const NativeToolRow = memo(function NativeToolRow({
  item,
  isEn,
  compact = true,
  blockId,
  copyBtn,
  copiedBtn,
  quoteBtn,
  findQuery = '',
  revealToken,
  revealMatchIndex,
  onQuote,
}: {
  item: MergedToolItem;
  isEn: boolean;
  compact?: boolean;
  blockId?: string;
  copyBtn: string;
  copiedBtn: string;
  quoteBtn: string;
  findQuery?: string;
  revealToken?: number;
  revealMatchIndex?: number;
  onQuote?: (label: string, text: string) => void;
}) {
  const [open, setOpen] = useState(() => Boolean(revealToken));
  const [hasOpened, setHasOpened] = useState(() => Boolean(revealToken));
  useEffect(() => {
    if (!revealToken) return;
    setHasOpened(true);
    setOpen(true);
  }, [revealToken]);
  useEffect(() => {
    if (!open && hasOpened && prefersReducedMotion()) setHasOpened(false);
  }, [open, hasOpened]);

  const diffs = extractAllToolDiffs(item)?.diffs;
  const added = diffs?.reduce((sum, diff) => sum + diff.added, 0) ?? item.diffStat?.additions;
  const removed = diffs?.reduce((sum, diff) => sum + diff.removed, 0) ?? item.diffStat?.deletions;
  const hasBody = Boolean(diffs || item.outputText || (item.rawInput && Object.keys(item.rawInput).length > 0));
  const isFailed = item.status === 'failed' || item.status === 'blocked';
  const statusLabels = isEn ? STATUS_LABELS_EN : STATUS_LABELS_ZH;

  return (
    <div
      data-message-id={`tool:${item.id}`}
      data-find-block-id={blockId}
      className={`remote-tool ah-tool-card${compact ? ' is-compact' : ''} status-${isFailed ? 'failed' : item.status}`}
    >
      <button
        type="button"
        className="ah-tool-head"
        disabled={!hasBody}
        aria-expanded={hasBody ? open : undefined}
        onClick={() => { if (!open) setHasOpened(true); setOpen(!open); }}
      >
        <span className="ah-tool-icon" aria-hidden="true"><ToolGlyph category={item.category} size={16} /></span>
        <span className="ah-tool-label">
          <span className="ah-tool-kind-chip" title={item.toolName}>{formatFriendlyToolLabel(item.toolName, isEn)}</span>
          {item.argSummary && (
            <span className="ah-tool-cmd-preview mono" title={item.argSummary}>
              {findQuery ? highlightFind(toolPreview(item.toolName, item.argSummary), findQuery, `arg-${item.id}`) : toolPreview(item.toolName, item.argSummary)}
            </span>
          )}
        </span>
        {(diffs || item.diffStat) && (
          <span className="ah-diff-stat-pair tabular">
            <span className="ah-diff-add">+{added}</span>
            <span className="ah-diff-del">-{removed}</span>
          </span>
        )}
        {item.status === 'completed' ? (
          <span className="ah-tool-state-icon is-done" aria-label={statusLabels.completed} title={statusLabels.completed}>
            <IconCheck size={13} />
          </span>
        ) : (
          <span className={`ah-tool-status ${isFailed ? 'pill-danger' : 'pill-ok'}`}>{statusLabels[item.status]}</span>
        )}
        {hasBody ? (
          <span className={`ah-tool-chev${open ? ' is-open' : ''}`} aria-hidden="true"><IconChevronRight size={13} /></span>
        ) : null}
      </button>

      {(open || hasOpened) && hasBody ? (
        <div
          className={`osmat-disclosure-body${open ? ' is-open' : ''}`}
          aria-hidden={!open}
          inert={!open}
          onTransitionEnd={(e) => {
            if (!open && e.target === e.currentTarget && e.propertyName === 'grid-template-rows') setHasOpened(false);
          }}
        >
          <div className="osmat-disclosure-inner">
            <NativeToolRowBody
              item={item}
              diffs={diffs}
              isEn={isEn}
              copyBtn={copyBtn}
              copiedBtn={copiedBtn}
              quoteBtn={quoteBtn}
              findQuery={findQuery}
              revealToken={revealToken}
              revealMatchIndex={revealMatchIndex}
              onQuote={onQuote}
            />
          </div>
        </div>
      ) : null}
    </div>
  );
});

export interface ToolGroupRevealTarget {
  token: number;
  toolItemId?: string;
  inThinking: boolean;
  localOccurrenceIndex?: number;
}

export const ToolGroupCard = memo(function ToolGroupCard({
  blockId,
  items,
  thinkingSegments = EMPTY_THINKING_SEGMENTS,
  showReasoning = true,
  showToolActivity = true,
  defaultExpanded = false,
  unwrapSingle = false,
  anchorId,
  findQuery = '',
  revealTarget,
  onQuote,
}: {
  blockId?: string;
  items: MergedToolItem[];
  thinkingSegments?: string[];
  showReasoning?: boolean;
  showToolActivity?: boolean;
  defaultExpanded?: boolean;
  unwrapSingle?: boolean;
  anchorId?: string;
  findQuery?: string;
  revealTarget?: ToolGroupRevealTarget;
  onQuote: (label: string, text: string) => void;
}) {
  const { locale, t } = useI18n();
  const isEn = locale === 'en';
  const visibleThinking = useMemo(
    () => (showReasoning ? thinkingSegments.map((s) => s.trim()).filter(Boolean) : EMPTY_THINKING_SEGMENTS),
    [showReasoning, thinkingSegments],
  );
  const visibleTools = showToolActivity ? items : EMPTY_TOOL_ITEMS;
  const isStandalone = unwrapSingle && visibleTools.length === 1 && visibleThinking.length === 0;
  const renderTool = useCallback(
    (item: MergedToolItem) => (
      <NativeToolRow
        key={item.id}
        item={item}
        isEn={isEn}
        compact={!isStandalone}
        blockId={isStandalone ? blockId : undefined}
        copyBtn={t.copyBtn}
        copiedBtn={t.copiedBtn}
        quoteBtn={t.quoteBtn}
        findQuery={findQuery}
        revealToken={revealTarget?.toolItemId === item.id ? revealTarget.token : undefined}
        revealMatchIndex={revealTarget?.toolItemId === item.id ? revealTarget.localOccurrenceIndex : undefined}
        onQuote={onQuote}
      />
    ),
    [isEn, isStandalone, blockId, t.copyBtn, t.copiedBtn, t.quoteBtn, findQuery, revealTarget, onQuote],
  );
  return (
    <ToolActivityGroup
      blockId={blockId}
      tools={visibleTools}
      thoughts={visibleThinking}
      isEn={isEn}
      includeBlocked
      anchorId={anchorId}
      defaultExpanded={defaultExpanded}
      unwrapSingle={unwrapSingle}
      findQuery={findQuery}
      revealToken={revealTarget?.token}
      revealThinking={Boolean(revealTarget?.inThinking)}
      revealToolItemId={revealTarget?.toolItemId}
      describe={describeMergedToolItem}
      renderTool={renderTool}
      onQuote={onQuote}
    />
  );
});
