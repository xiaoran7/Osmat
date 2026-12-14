/**
 * Osmat v2.7.6 — AgentHub Turn Diff Rollup (`AgentHubTurnDiffRollup.tsx`).
 * Universal multi-agent diff summary bar (supports Claude, Codex, Antigravity, Gemini, OpenCode,
 * Cursor, Qwen, Kimi, Grok, ACP, and Osmat diffs via `universalDiffParser`).
 * Author: Tanner
 */
import { memo, useMemo, useState } from 'react';
import type { ConversationActivityEntry } from '../lib/agenthubRemoteFold';
import {
  aggregateFileDiffs,
  extractAllToolDiffs,
  type ParsedDiffStats,
} from '../lib/universalDiffParser';
import { IconChevronRight, IconFileText } from './Icons';
import { UnifiedDiffViewer } from './UnifiedDiffViewer';

export const AgentHubTurnDiffRollup = memo(function AgentHubTurnDiffRollup({
  entries,
  isEn = false,
}: {
  entries: ReadonlyArray<ConversationActivityEntry>;
  isEn?: boolean;
}) {
  const [expanded, setExpanded] = useState(false);

  const diffs = useMemo<ParsedDiffStats[]>(() => {
    const raw: ParsedDiffStats[] = [];
    for (const entry of entries) {
      if (entry.type !== 'tool') continue;
      const extracted = extractAllToolDiffs(entry.item);
      if (extracted && extracted.diffs.length > 0) {
        raw.push(...extracted.diffs);
      }
    }
    return aggregateFileDiffs(raw);
  }, [entries]);

  if (diffs.length === 0) return null;

  const totalAdded = diffs.reduce((acc, d) => acc + d.added, 0);
  const totalRemoved = diffs.reduce((acc, d) => acc + d.removed, 0);

  return (
    <div className="ah-diff-rollup">
      <button
        type="button"
        className="ah-diff-rollup-head"
        aria-expanded={expanded}
        onClick={() => setExpanded((p) => !p)}
      >
        <span className="ah-diff-rollup-left">
          <IconFileText size={13} />
          <span>
            {isEn
              ? `Edited ${diffs.length} file${diffs.length > 1 ? 's' : ''}`
              : `修改了 ${diffs.length} 个文件`}
          </span>
        </span>
        <span className="ah-diff-rollup-right">
          <span className="ah-diff-stat-pair tabular">
            {totalAdded > 0 ? <span className="ah-diff-add">+{totalAdded}</span> : null}
            {totalRemoved > 0 ? <span className="ah-diff-del">-{totalRemoved}</span> : null}
          </span>
          <span style={{ display: 'inline-flex', transform: expanded ? 'rotate(90deg)' : 'none', transition: 'transform 0.16s ease' }}>
            <IconChevronRight size={13} />
          </span>
        </span>
      </button>

      {expanded ? (
        <div className="ah-diff-rollup-list">
          {diffs.map((d) => (
            <details key={d.filePath} className="ah-diff-file-item">
              <summary className="ah-diff-file-summary">
                <span className="mono ah-diff-file-name" title={d.filePath}>{d.filePath}</span>
                <span className="ah-diff-stat-pair tabular">
                  {d.added > 0 ? <span className="ah-diff-add">+{d.added}</span> : null}
                  {d.removed > 0 ? <span className="ah-diff-del">-{d.removed}</span> : null}
                </span>
              </summary>
              <UnifiedDiffViewer
                lines={d.lines}
                patch={d.patch}
                maxInitialLines={120}
                isEn={isEn}
                showCopy
                compact
              />
            </details>
          ))}
        </div>
      ) : null}
    </div>
  );
});
