/**
 * Osmat — Timeline Tool Grouping, `ToolGroupCard`, `ThinkingBlock`, `MessageActionRow` & `LiveStreamingTurn` (`TimelineToolGroupCard.tsx`).
 * Extracted from `OsmatRemoteTimeline.tsx` for strict single-file hygiene and isolated leaf memoization.
 * Author: Tanner
 */
import { memo, useMemo, useState, type ReactNode } from 'react';
import type { SessionTreeEntry, TodoChecklistItem } from '@osmat/protocol';
import { useI18n } from '../i18n/messages';
import { normalizePlanStepStatus, type PlanStepEntry } from '../lib/liveTurnProgress';
import {
  aggregateFileDiffs,
  extractAllToolDiffs,
  type ParsedDiffStats,
} from '../lib/universalDiffParser';
import {
  IconCheck,
  IconChevronRight,
  IconCopy,
  IconFileText,
} from './Icons';
import { inferToolCategory, ToolActivitySummary, ToolGlyph, toolPreview, type ToolCategory } from './ToolActivitySummary';
import { formatFriendlyToolLabel } from './AgentHubToolCard';
import { copyTextUniversal } from './MarkdownView';
import { UnifiedDiffViewer } from './UnifiedDiffViewer';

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
  for (const key of ['path', 'filePath', 'file_path', 'command', 'pattern', 'query', 'packageName', 'url', 'action']) {
    const value = input[key];
    if (typeof value === 'string' && value.trim()) return value.trim().slice(0, 512);
  }
  return '';
}

const CACHED_TIME_FMT =
  typeof Intl !== 'undefined' ? new Intl.DateTimeFormat(undefined, { hour: '2-digit', minute: '2-digit' }) : null;

export function formatEntryTime(ts?: string | number): string {
  if (!ts) return '';
  const d = new Date(ts);
  if (Number.isNaN(d.getTime())) return '';
  return CACHED_TIME_FMT ? CACHED_TIME_FMT.format(d) : d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
}

export function highlightMatch(text: string, query: string): ReactNode {
  const q = query.trim();
  if (!q || !text) return text;
  const escaped = q.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return text.split(new RegExp(`(${escaped})`, 'gi')).map((part, i) =>
    part.toLowerCase() === q.toLowerCase() ? (
      <mark key={i} className="chat-find-mark">
        {part}
      </mark>
    ) : (
      part
    ),
  );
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

function isTransparentSeparator(entry: SessionTreeEntry): boolean {
  if (entry.kind === 'system_delta' || entry.kind === 'mode_handoff' || entry.kind === 'context_edit') return true;
  if (entry.kind === 'assistant' && !(entry.content ?? '').trim() && !(entry.thinking ?? '').trim()) return true;
  return false;
}

function isThinkingOnlyAssistant(entry: SessionTreeEntry): boolean {
  return entry.kind === 'assistant' && !(entry.content ?? '').trim() && Boolean((entry.thinking ?? '').trim());
}

export function buildTimelineBlocks(
  entries: SessionTreeEntry[],
  isStreamingSession: boolean,
  mergeAdjacentTools = true,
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
        if (mergeAdjacentTools && isTransparentSeparator(next)) {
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
          const groupId = merged[0]?.id ? `tg_${merged[0].id}` : `tg_${cur.id}`;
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

export const ThinkingBlock = memo(function ThinkingBlock({ title, text, isLive = false }: { title: string; text: string; isLive?: boolean }) {
  const { locale, t } = useI18n();
  const [expanded, setExpanded] = useState(false);
  const [copied, setCopied] = useState(false);
  const clean = text.trim();
  const open = expanded;
  const hasNonWs = Boolean(clean);

  if (!hasNonWs && !isLive) return null;

  return (
    <div className="cds-thinking">
      <div className="cds-thinking-header">
        <button
          type="button"
          className="cds-thinking-toggle"
          aria-expanded={open}
          onClick={() => setExpanded((p) => !p)}
        >
          <span className={isLive ? 'remote-text-shimmer' : 'cds-thinking-title'}>{title}</span>
          <span className={`cds-thinking-chevron${open ? ' open' : ''}`} aria-hidden="true">
            <IconChevronRight size={13} />
          </span>
        </button>
        {open && hasNonWs ? (
          <button
            type="button"
            className="cds-thinking-copy"
            onClick={() => void copyTextUniversal(clean).then((ok) => { if (ok) { setCopied(true); window.setTimeout(() => setCopied(false), 1500); } })}
          >
            {copied ? (
              <span className="cds-thinking-copied">
                <IconCheck size={12} />
                <span>{t.copiedBtn}</span>
              </span>
            ) : (
              <>
                <IconCopy size={12} />
                <span>{t.copyBtn}</span>
              </>
            )}
          </button>
        ) : null}
      </div>
      <div className={`cds-thinking-body${open ? ' open' : ''}`}>
        <div className="cds-thinking-body-inner">
          {open ? <div className="cds-thinking-text">{clean || (locale === 'en' ? 'Analyzing context and next steps…' : '正在分析上下文与执行步骤…')}</div> : null}
        </div>
      </div>
    </div>
  );
});

const TOOL_GROUP_INITIAL_VISIBLE = 8;
const TOOL_GROUP_LOAD_STEP = 15;
const TOOL_GROUP_PROGRESSIVE_THRESHOLD = 10;

export const ToolGroupCard = memo(function ToolGroupCard({
  items,
  thinkingSegments = [],
  showReasoning = true,
  showToolActivity = true,
  settled = false,
  defaultExpanded = false,
  onQuote,
}: {
  items: MergedToolItem[];
  thinkingSegments?: string[];
  showReasoning?: boolean;
  showToolActivity?: boolean;
  settled?: boolean;
  defaultExpanded?: boolean;
  onQuote: (label: string, text: string) => void;
}) {
  const { locale, t } = useI18n();
  const isEn = locale === 'en';
  const visibleThinking = useMemo(
    () => (showReasoning ? thinkingSegments.map((s) => s.trim()).filter(Boolean) : []),
    [showReasoning, thinkingSegments],
  );
  const visibleItems = useMemo(() => (showToolActivity ? items : []), [items, showToolActivity]);
  const failedCount = useMemo(
    () => visibleItems.filter((i) => i.status === 'failed' || i.status === 'blocked').length,
    [visibleItems],
  );
  const [groupOpen, setGroupOpen] = useState(defaultExpanded);
  const groupDiffs = useMemo<ParsedDiffStats[]>(() => {
    if (!groupOpen) return [];
    const raw: ParsedDiffStats[] = [];
    for (const item of visibleItems) {
      const extracted = extractAllToolDiffs({
        title: item.toolName,
        toolName: item.toolName,
        rawInput: item.rawInput,
        outputText: item.outputText,
        diffStat: item.diffStat,
      });
      if (extracted && extracted.diffs.length > 0) {
        raw.push(...extracted.diffs);
      }
    }
    return aggregateFileDiffs(raw);
  }, [visibleItems, groupOpen]);
  const [activeTab, setActiveTab] = useState<'steps' | 'diffs'>('steps');
  const [visibleCount, setVisibleCount] = useState<number>(TOOL_GROUP_INITIAL_VISIBLE);
  const [expandClicks, setExpandClicks] = useState<number>(0);
  const [failedOnly, setFailedOnly] = useState<boolean>(false);
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const mergedThinkingText = useMemo(() => visibleThinking.join('\n\n---\n\n'), [visibleThinking]);

  if (visibleItems.length === 0 && visibleThinking.length === 0) return null;

  if (visibleItems.length === 0 && mergedThinkingText) {
    const title = visibleThinking.length > 1
      ? (isEn ? `Reasoning (${visibleThinking.length} steps)` : `思考过程（合并 ${visibleThinking.length} 段）`)
      : (isEn ? 'Reasoning' : '思考过程');
    return <ThinkingBlock title={title} text={mergedThinkingText} />;
  }

  const totalSteps = visibleItems.length + (visibleThinking.length > 0 ? 1 : 0);
  const statusLabels = isEn
    ? { blocked: 'Blocked', failed: 'Failed', running: 'Running', completed: 'Done' }
    : { blocked: '已拦截', failed: '失败', running: '执行中', completed: '已完成' };
  const totalAdded = groupDiffs.reduce((acc, d) => acc + d.added, 0);
  const totalRemoved = groupDiffs.reduce((acc, d) => acc + d.removed, 0);
  const effectiveTab = groupDiffs.length > 0 ? activeTab : 'steps';

  return (
    <div
      className={`ah-activity-unified${groupOpen ? ' is-open' : ''}${settled ? ' is-settled-turn' : ''}`}
    >
      <ToolActivitySummary
        steps={visibleItems.map(item => ({ name: item.toolName, status: item.status, detail: item.argSummary }))}
        expanded={groupOpen} isEn={isEn}
        onToggle={() => {
          if (groupOpen) {
            setVisibleCount(TOOL_GROUP_INITIAL_VISIBLE);
            setExpandClicks(0);
            setFailedOnly(false);
          }
          setGroupOpen(!groupOpen);
        }}
      />

      {groupOpen ? (
        <div className="ah-activity-unified-body">
          {groupDiffs.length > 0 ? (
            <div className="ah-activity-subtabs" role="tablist" aria-label={isEn ? 'Activity details' : '过程详情'}>
              <button
                type="button"
                role="tab"
                aria-selected={effectiveTab === 'diffs'}
                className={`ah-activity-subtab${effectiveTab === 'diffs' ? ' active' : ''}`}
                onClick={() => setActiveTab('diffs')}
              >
                <IconFileText size={12} />
                <span>{isEn ? `Changed files (${groupDiffs.length})` : `文件变更 (${groupDiffs.length})`}</span>
                <span className="ah-diff-stat-pair tabular">
                  {totalAdded > 0 ? <span className="ah-diff-add">+{totalAdded}</span> : null}
                  {totalRemoved > 0 ? <span className="ah-diff-del">-{totalRemoved}</span> : null}
                </span>
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={effectiveTab === 'steps'}
                className={`ah-activity-subtab${effectiveTab === 'steps' ? ' active' : ''}`}
                onClick={() => setActiveTab('steps')}
              >
                <span>{isEn ? `Steps (${totalSteps})` : `执行步骤 (${totalSteps})`}</span>
              </button>
            </div>
          ) : null}

          {effectiveTab === 'diffs' && groupDiffs.length > 0 ? (
            <div className="ah-diff-file-list">
              {groupDiffs.map((d, idx) => (
                <details key={d.filePath} className="ah-diff-file-item" open={groupDiffs.length <= 2 && idx === 0}>
                  <summary className="ah-diff-file-summary">
                    <span className="ah-diff-file-lead">
                      <span className={`ctx-diff-status-badge is-${d.status}`}>
                        {d.status === 'added' ? (isEn ? 'Added' : '新增') : d.status === 'deleted' ? (isEn ? 'Deleted' : '删除') : (isEn ? 'Edited' : '修改')}
                      </span>
                      <span className="mono ah-diff-file-name" title={d.filePath}>{d.filePath}</span>
                    </span>
                    <span className="ah-diff-stat-pair tabular">
                      {d.added > 0 ? <span className="ah-diff-add">+{d.added}</span> : null}
                      {d.removed > 0 ? <span className="ah-diff-del">-{d.removed}</span> : null}
                    </span>
                  </summary>
                  <UnifiedDiffViewer
                    lines={d.lines}
                    patch={d.patch}
                    maxInitialLines={160}
                    isEn={isEn}
                    showCopy
                    compact
                  />
                </details>
              ))}
            </div>
          ) : (
            <div className="ah-activity-tool-list">
              {mergedThinkingText ? (
                <ThinkingBlock
                  title={
                    visibleThinking.length > 1
                      ? (isEn ? `Reasoning (${visibleThinking.length} steps)` : `思考过程（合并 ${visibleThinking.length} 段）`)
                      : (isEn ? 'Reasoning' : '思考过程')
                  }
                  text={mergedThinkingText}
                />
              ) : null}
              {(() => {
                const sourceItems = failedOnly
                  ? visibleItems.filter((i) => i.status === 'failed' || i.status === 'blocked')
                  : visibleItems;
                const needsProgressive = !failedOnly && sourceItems.length > TOOL_GROUP_PROGRESSIVE_THRESHOLD;
                const clampedVisible = needsProgressive ? Math.min(visibleCount, sourceItems.length) : sourceItems.length;
                const hiddenEarlier = needsProgressive ? Math.max(0, sourceItems.length - clampedVisible) : 0;
                const renderedItems = hiddenEarlier > 0 ? sourceItems.slice(-clampedVisible) : sourceItems;
                return (
                  <>
                    {(hiddenEarlier > 0 || (failedCount > 0 && visibleItems.length > TOOL_GROUP_PROGRESSIVE_THRESHOLD) || (needsProgressive && clampedVisible > TOOL_GROUP_INITIAL_VISIBLE)) ? (
                      <div className="ah-activity-progressive-bar">
                        {hiddenEarlier > 0 ? (
                          expandClicks >= 2 ? (
                            <button
                              type="button"
                              className="ah-activity-progressive-btn is-primary"
                              onClick={() => setVisibleCount(sourceItems.length)}
                            >
                              {isEn ? `Expand all (${hiddenEarlier})` : `全部展开 (${hiddenEarlier})`}
                            </button>
                          ) : (
                            <>
                              <button
                                type="button"
                                className="ah-activity-progressive-btn is-primary"
                                onClick={() => {
                                  setVisibleCount((n) => n + TOOL_GROUP_LOAD_STEP);
                                  setExpandClicks((c) => c + 1);
                                }}
                              >
                                {isEn
                                  ? `Show ${Math.min(TOOL_GROUP_LOAD_STEP, hiddenEarlier)} earlier (${hiddenEarlier} hidden)`
                                  : `展开更早 ${Math.min(TOOL_GROUP_LOAD_STEP, hiddenEarlier)} 项（还有 ${hiddenEarlier} 项）`}
                              </button>
                              <button
                                type="button"
                                className="ah-activity-progressive-btn"
                                onClick={() => setVisibleCount(sourceItems.length)}
                              >
                                {isEn ? 'Show all' : '全部展开'}
                              </button>
                            </>
                          )
                        ) : needsProgressive && clampedVisible > TOOL_GROUP_INITIAL_VISIBLE ? (
                          <button
                            type="button"
                            className="ah-activity-progressive-btn"
                            onClick={() => setVisibleCount(TOOL_GROUP_INITIAL_VISIBLE)}
                          >
                            {isEn ? `Keep latest ${TOOL_GROUP_INITIAL_VISIBLE}` : `仅保留最近 ${TOOL_GROUP_INITIAL_VISIBLE} 项`}
                          </button>
                        ) : null}
                        {failedCount > 0 && visibleItems.length > TOOL_GROUP_PROGRESSIVE_THRESHOLD ? (
                          <button
                            type="button"
                            className={`ah-activity-progressive-btn${failedOnly ? ' is-danger-active' : ''}`}
                            onClick={() => setFailedOnly((v) => !v)}
                          >
                            {failedOnly
                              ? (isEn ? 'Show all steps' : '显示全部步骤')
                              : (isEn ? `Failed only (${failedCount})` : `仅看异常 (${failedCount})`)}
                          </button>
                        ) : null}
                      </div>
                    ) : null}
                    {renderedItems.map((item) => {
                      const inputJson = item.rawInput ? JSON.stringify(item.rawInput, null, 2) : '';
                      const extracted = extractAllToolDiffs({
                        title: item.toolName,
                        toolName: item.toolName,
                        rawInput: item.rawInput,
                        outputText: item.outputText,
                        diffStat: item.diffStat,
                      });
                      const firstDiff = extracted?.diffs[0] ?? null;
                      const patch = firstDiff?.patch ?? '';
                      const payload = patch || item.outputText || inputJson;
                      const isFailed = item.status === 'failed' || item.status === 'blocked';
                      return (
                        <details key={item.id} className={`remote-tool ah-tool-card is-compact status-${isFailed ? 'failed' : item.status}`}>
                          <summary className="ah-tool-head">
                            <span className="ah-tool-icon"><ToolGlyph category={item.category} size={13} /></span>
                            <span className="ah-tool-kind-chip" title={item.toolName}>{formatFriendlyToolLabel(item.toolName, isEn)}</span>
                            <span className="ah-tool-cmd-preview mono" title={item.argSummary}>{toolPreview(item.toolName, item.argSummary)}</span>
                            {firstDiff ? (
                              <span className="remote-diff-badge tabular">
                                {firstDiff.added > 0 ? <span className="diff-add">+{firstDiff.added}</span> : null}
                                {firstDiff.removed > 0 ? <span className="diff-del">-{firstDiff.removed}</span> : null}
                              </span>
                            ) : item.diffStat ? (
                              <span className="remote-diff-badge tabular">
                                <span className="diff-add">+{item.diffStat.additions}</span><span className="diff-del">-{item.diffStat.deletions}</span>
                              </span>
                            ) : null}
                            {item.status === 'completed' ? (
                              <span className="ah-tool-state-icon is-done" aria-label={statusLabels.completed} title={statusLabels.completed}>
                                <IconCheck size={13} />
                              </span>
                            ) : (
                              <span className={`remote-tool-status ${isFailed ? 'failed' : item.status}`}>{statusLabels[item.status]}</span>
                            )}
                            <span className="ah-tool-chev"><IconChevronRight size={13} /></span>
                          </summary>
                          <div className="remote-tool-content">
                            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
                              <span className="remote-tool-subhead">{firstDiff ? 'Diff' : (isEn ? 'Output & Parameters' : '执行输出与参数')}</span>
                              {payload ? (
                                <div style={{ display: 'inline-flex', gap: 6 }}>
                                  <button type="button" className="remote-card-mini-copy" onClick={() => void copyTextUniversal(payload).then((ok) => { if (ok) { setCopiedId(item.id); window.setTimeout(() => setCopiedId(null), 1500); } })}>
                                    <span>{copiedId === item.id ? t.copiedBtn : t.copyBtn}</span>
                                  </button>
                                  <button type="button" className="remote-card-mini-copy" onClick={() => onQuote(item.toolName, payload.slice(0, 800))}>
                                    <span>{t.quoteBtn}</span>
                                  </button>
                                </div>
                              ) : null}
                            </div>
                            {inputJson && item.outputText && !firstDiff ? <pre className="tool-bounded-scroll" style={{ maxHeight: 110 }}>{inputJson}</pre> : null}
                            {firstDiff ? (
                              <UnifiedDiffViewer
                                lines={firstDiff.lines}
                                patch={firstDiff.patch}
                                maxInitialLines={240}
                                isEn={isEn}
                                compact
                              />
                            ) : payload ? (
                              <pre className="tool-bounded-scroll">{payload}</pre>
                            ) : null}
                          </div>
                        </details>
                      );
                    })}
                  </>
                );
              })()}
            </div>
          )}
        </div>
      ) : null}
    </div>
  );
});
