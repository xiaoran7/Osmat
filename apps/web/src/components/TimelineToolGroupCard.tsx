/**
 * Osmat — Timeline Tool Grouping, `ToolGroupCard`, `ThinkingBlock`, `MessageActionRow` & `LiveStreamingTurn` (`TimelineToolGroupCard.tsx`).
 * Extracted from `OsmatRemoteTimeline.tsx` for strict single-file hygiene and isolated leaf memoization.
 * Author: Tanner
 */
import { memo, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import type { SessionTreeEntry, TodoChecklistItem } from '@osmat/protocol';
import { useI18n } from '../i18n/messages';
import { normalizePlanStepStatus, type PlanStepEntry } from '../lib/liveTurnProgress';
import { extractAllToolDiffs } from '../lib/universalDiffParser';
import { IconCheck, IconChevronRight, IconCopy } from './Icons';
import { inferToolCategory, ToolActivityGroup, ToolCodeSection, ToolGlyph, toolPreview, type ToolCategory } from './ToolActivitySummary';
import { formatFriendlyToolLabel } from './AgentHubToolCard';
import { copyTextUniversal } from './MarkdownView';
import { AgentHubThinkingAccordion } from './AgentHubThinkingAccordion';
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
  for (const key of ['path', 'filePath', 'file_path', 'command', 'cmd', 'pattern', 'query', 'packageName', 'url', 'action']) {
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
  for (let i = 0; i < previousBlocks.length; i += 1) {
    const prev = previousBlocks[i];
    if (prev?.kind === 'tool_group') prevToolGroups.set(prev.id, prev);
  }
  if (prevToolGroups.size === 0) return blocks;
  for (let i = 0; i < blocks.length; i += 1) {
    const block = blocks[i];
    if (block?.kind !== 'tool_group') continue;
    const prev = prevToolGroups.get(block.id);
    if (prev && sameToolGroupBlock(prev, block)) {
      blocks[i] = prev;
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

export const ThinkingBlock = memo(function ThinkingBlock({ title, text, isLive = false }: { title: string; text: string; isLive?: boolean }) {
  const { locale } = useI18n();
  return <AgentHubThinkingAccordion title={title} text={text} isLive={isLive} isEn={locale === 'en'} />;
});

export const ToolGroupCard = memo(function ToolGroupCard({
  items,
  thinkingSegments = EMPTY_THINKING_SEGMENTS,
  showReasoning = true,
  showToolActivity = true,
  defaultExpanded = false,
  onQuote,
}: {
  items: MergedToolItem[];
  thinkingSegments?: string[];
  showReasoning?: boolean;
  showToolActivity?: boolean;
  defaultExpanded?: boolean;
  onQuote: (label: string, text: string) => void;
}) {
  const { locale, t } = useI18n();
  const isEn = locale === 'en';
  const visibleThinking = useMemo(
    () => (showReasoning ? thinkingSegments.map((s) => s.trim()).filter(Boolean) : EMPTY_THINKING_SEGMENTS),
    [showReasoning, thinkingSegments],
  );
  const [copiedId, setCopiedId] = useState<string | null>(null);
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
  const statusLabels = isEn
    ? { blocked: 'Blocked', failed: 'Failed', running: 'Running', completed: 'Done' }
    : { blocked: '已拦截', failed: '失败', running: '执行中', completed: '已完成' };
  return (
    <ToolActivityGroup tools={showToolActivity ? items : EMPTY_TOOL_ITEMS} thoughts={visibleThinking} isEn={isEn}
      includeBlocked defaultExpanded={defaultExpanded}
      describe={item => ({ name: item.toolName, detail: item.argSummary })}
      renderTool={item => {
        const commandKey = typeof item.rawInput?.command === 'string' ? 'command' : 'cmd';
        const shell = item.category === 'command' ? item.rawInput?.[commandKey] : undefined;
        const input = { ...item.rawInput };
        if (typeof shell === 'string') delete input[commandKey];
        const inputJson = Object.keys(input).length ? JSON.stringify(input, null, 2) : '';
        const firstDiff = extractAllToolDiffs(item)?.diffs[0];
        const patch = firstDiff?.patch ?? '';
        const payload = patch || item.outputText || (typeof shell === 'string' && !inputJson ? shell :
          item.rawInput && JSON.stringify(item.rawInput, null, 2));
        const isFailed = item.status === 'failed' || item.status === 'blocked';
        return (
          <details key={item.id} data-message-id={`tool:${item.id}`}
            className={`remote-tool ah-tool-card is-compact status-${isFailed ? 'failed' : item.status}`}>
            <summary className="ah-tool-head">
              <span className="ah-tool-icon" aria-hidden="true"><ToolGlyph category={item.category} size={16} /></span>
              <span className="ah-tool-label">
                <span className="ah-tool-kind-chip" title={item.toolName}>{formatFriendlyToolLabel(item.toolName, isEn)}</span>
                {item.argSummary && <span className="ah-tool-cmd-preview mono" title={item.argSummary}>{toolPreview(item.toolName, item.argSummary)}</span>}
              </span>
              {(firstDiff || item.diffStat) && (
                <span className="ah-diff-stat-pair tabular">
                  <span className="ah-diff-add">+{firstDiff?.added ?? item.diffStat?.additions}</span>
                  <span className="ah-diff-del">-{firstDiff?.removed ?? item.diffStat?.deletions}</span>
                </span>
              )}
              {item.status === 'completed' ? (
                <span className="ah-tool-state-icon is-done" aria-label={statusLabels.completed} title={statusLabels.completed}>
                  <IconCheck size={13} />
                </span>
              ) : (
                <span className={`ah-tool-status ${isFailed ? 'pill-danger' : 'pill-ok'}`}>{statusLabels[item.status]}</span>
              )}
              <span className="ah-tool-chev"><IconChevronRight size={13} /></span>
            </summary>
            <div className="ah-tool-body">
              {typeof shell === 'string' && <ToolCodeSection label={isEn ? 'Command' : '命令'} text={shell} />}
              {inputJson && !firstDiff && <ToolCodeSection label={isEn ? 'Parameters' : '参数'} text={inputJson} />}
              {firstDiff ? (
                <UnifiedDiffViewer lines={firstDiff.lines} patch={firstDiff.patch} maxInitialLines={240} isEn={isEn} compact />
              ) : item.outputText ? (
                <ToolCodeSection label={isEn ? 'Output' : '输出'} text={item.outputText} output />
              ) : null}
              {payload && (
                <div className="ah-tool-foot-actions">
                  <button type="button" className="remote-card-mini-copy" onClick={async () => {
                    if ((await copyTextUniversal(payload)) && mountedRef.current) {
                      setCopiedId(item.id);
                      if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current);
                      copyTimerRef.current = window.setTimeout(() => {
                        copyTimerRef.current = null;
                        setCopiedId(null);
                      }, 1500);
                    }
                  }}>
                    <IconCopy size={14} /><span>{copiedId === item.id ? t.copiedBtn : t.copyBtn}</span>
                  </button>
                  <button type="button" className="remote-card-mini-copy" onClick={() => onQuote(item.toolName, payload.slice(0, 800))}>
                    <span>{t.quoteBtn}</span>
                  </button>
                </div>
              )}
            </div>
          </details>
        );
      }}
    />
  );
});
