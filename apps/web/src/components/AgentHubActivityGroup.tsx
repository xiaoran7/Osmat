/**
 * Osmat v2.7.6 — Unified Quiet Activity & Diff Group (`AgentHubActivityGroup.tsx`).
 * Merges consecutive thinking segments, tool calls, and turn file diffs into ONE cohesive
 * collapsible bar — eliminating the stacked double-pill clutter while preserving 1-click access
 * to both per-file unified diffs and full tool execution traces across ALL agents.
 * Author: Tanner
 */
import { memo, useMemo, useState } from 'react';
import type { ConversationActivityEntry } from '../lib/agenthubRemoteFold';
import {
  aggregateFileDiffs,
  extractAllToolDiffs,
  type ParsedDiffStats,
} from '../lib/universalDiffParser';
import { AgentHubThinkingAccordion } from './AgentHubThinkingAccordion';
import { AgentHubToolCard, formatCleanToolHeader } from './AgentHubToolCard';
import { IconFileText } from './Icons';
import { ToolActivitySummary } from './ToolActivitySummary';
import { UnifiedDiffViewer } from './UnifiedDiffViewer';

function diffStatusLabel(status: ParsedDiffStats['status'], isEn: boolean): string {
  if (status === 'added') return isEn ? 'Added' : '新增';
  if (status === 'deleted') return isEn ? 'Deleted' : '删除';
  return isEn ? 'Edited' : '修改';
}

const PROGRESSIVE_INITIAL_TOOLS = 8;
const PROGRESSIVE_BATCH_STEP = 15;
const PROGRESSIVE_THRESHOLD = 10;

export const AgentHubActivityGroup = memo(function AgentHubActivityGroup({
  entries,
  isEn = false,
  showReasoning = true,
  showToolActivity = true,
  defaultExpanded = false,
}: {
  entries: ReadonlyArray<ConversationActivityEntry>;
  isEn?: boolean;
  showReasoning?: boolean;
  showToolActivity?: boolean;
  defaultExpanded?: boolean;
}) {
  const [expanded, setExpanded] = useState(defaultExpanded);
  const visibleEntries = useMemo(
    () =>
      entries.filter((entry) => {
        if (entry.type === 'thinking') return showReasoning;
        return showToolActivity;
      }),
    [entries, showReasoning, showToolActivity],
  );

  const { mergedThinkingText, thinkingCount, isThinkingLive, toolEntries, diffs } = useMemo(() => {
    const thoughts: string[] = [];
    let live = false;
    const tools: Array<Extract<ConversationActivityEntry, { type: 'tool' }>> = [];
    const rawDiffs: ParsedDiffStats[] = [];

    for (const entry of visibleEntries) {
      if (entry.type === 'thinking') {
        const clean = entry.text.trim();
        if (clean) thoughts.push(clean);
        if (entry.unclosed) live = true;
      } else {
        tools.push(entry);
        if (expanded) {
          const extracted = extractAllToolDiffs(entry.item);
          if (extracted) rawDiffs.push(...extracted.diffs);
        }
      }
    }
    return {
      mergedThinkingText: thoughts.join('\n\n---\n\n'),
      thinkingCount: thoughts.length,
      isThinkingLive: live,
      toolEntries: tools,
      diffs: aggregateFileDiffs(rawDiffs),
    };
  }, [visibleEntries, expanded]);

  const failedCount = toolEntries.filter(entry => entry.item.status === 'failed').length;

  const [activeTab, setActiveTab] = useState<'steps' | 'diffs'>('steps');
  const [visibleCount, setVisibleCount] = useState<number>(PROGRESSIVE_INITIAL_TOOLS);
  const [expandClicks, setExpandClicks] = useState<number>(0);
  const [failedOnly, setFailedOnly] = useState<boolean>(false);

  if (visibleEntries.length === 0) return null;

  // One or more pure thinking segments render directly as ONE merged ThinkingAccordion without double wrapper.
  if (toolEntries.length === 0) {
    if (!mergedThinkingText) return null;
    return (
      <AgentHubThinkingAccordion
        text={mergedThinkingText}
        segmentCount={thinkingCount}
        isLive={isThinkingLive}
        isEn={isEn}
      />
    );
  }

  const displayCount = toolEntries.length + (thinkingCount > 0 ? 1 : 0);
  const totalAdded = diffs.reduce((acc, d) => acc + d.added, 0);
  const totalRemoved = diffs.reduce((acc, d) => acc + d.removed, 0);
  const effectiveTab = diffs.length > 0 ? activeTab : 'steps';

  const handleToggleMain = () => {
    setExpanded((prev) => {
      if (prev) {
        setVisibleCount(PROGRESSIVE_INITIAL_TOOLS);
        setExpandClicks(0);
        setFailedOnly(false);
      }
      return !prev;
    });
  };

  return (
    <div className={`ah-activity-unified${expanded ? ' is-open' : ''}`}>
      <ToolActivitySummary
        steps={toolEntries.map(({ item }) => {
          const { label, detail } = formatCleanToolHeader(item);
          return { name: label, detail, status: item.status };
        })}
        expanded={expanded} isEn={isEn} onToggle={handleToggleMain}
      />

      {expanded ? (
        <div className="ah-activity-unified-body">
          {diffs.length > 0 ? (
            <div className="ah-activity-subtabs" role="tablist" aria-label={isEn ? 'Activity details' : '过程详情'}>
              <button
                type="button"
                role="tab"
                aria-selected={effectiveTab === 'diffs'}
                className={`ah-activity-subtab${effectiveTab === 'diffs' ? ' active' : ''}`}
                onClick={() => setActiveTab('diffs')}
              >
                <IconFileText size={12} />
                <span>{isEn ? `Changed files (${diffs.length})` : `文件变更 (${diffs.length})`}</span>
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
                <span>{isEn ? `Steps (${displayCount})` : `执行步骤 (${displayCount})`}</span>
              </button>
            </div>
          ) : null}

          {effectiveTab === 'diffs' && diffs.length > 0 ? (
            <div className="ah-diff-file-list">
              {diffs.map((d, idx) => (
                <details key={d.filePath} className="ah-diff-file-item" open={diffs.length <= 2 && idx === 0}>
                  <summary className="ah-diff-file-summary">
                    <span className="ah-diff-file-lead">
                      <span className={`ctx-diff-status-badge is-${d.status}`}>{diffStatusLabel(d.status, isEn)}</span>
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
                    maxInitialLines={140}
                    isEn={isEn}
                    showCopy
                    compact
                  />
                </details>
              ))}
            </div>
          ) : (
            <div className="ah-activity-body">
              {mergedThinkingText ? (
                <AgentHubThinkingAccordion
                  text={mergedThinkingText}
                  segmentCount={thinkingCount}
                  isLive={isThinkingLive}
                  isEn={isEn}
                />
              ) : null}
              {(() => {
                const sourceEntries = failedOnly
                  ? toolEntries.filter((e) => e.item.status === 'failed')
                  : toolEntries;
                const needsProgressive = !failedOnly && sourceEntries.length > PROGRESSIVE_THRESHOLD;
                const clampedVisible = needsProgressive ? Math.min(visibleCount, sourceEntries.length) : sourceEntries.length;
                const hiddenEarlier = needsProgressive ? Math.max(0, sourceEntries.length - clampedVisible) : 0;
                const slicedEntries = hiddenEarlier > 0 ? sourceEntries.slice(-clampedVisible) : sourceEntries;
                return (
                  <>
                    {(hiddenEarlier > 0 || (failedCount > 0 && toolEntries.length > PROGRESSIVE_THRESHOLD) || (needsProgressive && clampedVisible > PROGRESSIVE_INITIAL_TOOLS)) ? (
                      <div className="ah-activity-progressive-bar">
                        {hiddenEarlier > 0 ? (
                          expandClicks >= 2 ? (
                            <button
                              type="button"
                              className="ah-activity-progressive-btn is-primary"
                              onClick={() => setVisibleCount(sourceEntries.length)}
                            >
                              {isEn ? `Expand all (${hiddenEarlier})` : `全部展开 (${hiddenEarlier})`}
                            </button>
                          ) : (
                            <>
                              <button
                                type="button"
                                className="ah-activity-progressive-btn is-primary"
                                onClick={() => {
                                  setVisibleCount((n) => n + PROGRESSIVE_BATCH_STEP);
                                  setExpandClicks((c) => c + 1);
                                }}
                              >
                                {isEn
                                  ? `Show ${Math.min(PROGRESSIVE_BATCH_STEP, hiddenEarlier)} earlier (${hiddenEarlier} hidden)`
                                  : `展开更早 ${Math.min(PROGRESSIVE_BATCH_STEP, hiddenEarlier)} 项（还有 ${hiddenEarlier} 项）`}
                              </button>
                              <button
                                type="button"
                                className="ah-activity-progressive-btn"
                                onClick={() => setVisibleCount(sourceEntries.length)}
                              >
                                {isEn ? 'Show all' : '全部展开'}
                              </button>
                            </>
                          )
                        ) : needsProgressive && clampedVisible > PROGRESSIVE_INITIAL_TOOLS ? (
                          <button
                            type="button"
                            className="ah-activity-progressive-btn"
                            onClick={() => setVisibleCount(PROGRESSIVE_INITIAL_TOOLS)}
                          >
                            {isEn ? `Keep latest ${PROGRESSIVE_INITIAL_TOOLS}` : `仅保留最近 ${PROGRESSIVE_INITIAL_TOOLS} 项`}
                          </button>
                        ) : null}
                        {failedCount > 0 && toolEntries.length > PROGRESSIVE_THRESHOLD ? (
                          <button
                            type="button"
                            className={`ah-activity-progressive-btn${failedOnly ? ' is-danger-active' : ''}`}
                            onClick={() => setFailedOnly((v) => !v)}
                          >
                            {failedOnly
                              ? (isEn ? 'Show all steps' : '显示全部步骤')
                              : (isEn ? `Failed only (${failedCount})` : `仅看失败 (${failedCount})`)}
                          </button>
                        ) : null}
                      </div>
                    ) : null}
                    <div className="ah-activity-tool-list">
                      {slicedEntries.map((entry) => (
                        <AgentHubToolCard key={entry.item.id} item={entry.item} isEn={isEn} compact />
                      ))}
                    </div>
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
