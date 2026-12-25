/**
 * Osmat v2.6.3 — AgentHub Latest Tool Card, Diff Viewer & Sanitized Summaries (`AgentHubToolCard.tsx`).
 * Direct faithful port of AgentHub Web v2.8.67 `RemoteToolCard.tsx`:
 * - Suppresses `[local_path_redacted]` raw JSON noise in headers (`isRedactedPathOnly`, `readableRemoteText`).
 * - Parses unified diffs with colored `+` / `-` lines and `+N / -M` badges (`parseDiffStats`).
 * - Parses structured question payloads (`AskUserQuestion`) cleanly.
 * Author: Tanner
 */
import { memo, useEffect, useMemo, useRef, useState } from 'react';
import { prefersReducedMotion } from '../utils/interactionPhysics';
import { copyTextUniversal, highlightFind } from './MarkdownCodeAndBlocks';
import type { ConversationItem } from '../lib/agenthubRemoteFold';
import { toolItemMatchesFindQuery } from '../lib/remoteChatFind';
import { isCommandPreview } from '../lib/liveTurnProgress';
import {
  extractAllToolDiffs,
  parseAllUnifiedDiffs,
  type ParsedDiffStats,
} from '../lib/universalDiffParser';
import { IconCheck, IconChevronRight, IconCopy, IconQuote } from './Icons';
import { UnifiedDiffViewer } from './UnifiedDiffViewer';
import { inferToolCategory, ToolCodeSection, ToolGlyph, toolPreview } from './ToolActivitySummary';

export type { ParsedDiffStats };

export interface ExtractedToolDiff {
  stats: ParsedDiffStats;
  all: ParsedDiffStats[];
  source: 'diff' | 'rawInput' | 'command' | 'output' | 'text';
}

const REDACTED_TOKEN_RE = /\[local_path_redacted\]/gi;

export function isRedactedPathOnly(raw: string | undefined): boolean {
  const s = (raw ?? '').trim();
  if (!s) return true;
  const stripped = s
    .replace(REDACTED_TOKEN_RE, '')
    .replace(/[{}"',:[\]\s\\/-]+/g, '')
    .replace(/\b(?:path|file_path|file|filepath|target|cwd|directory|dir|startline|endline|limit|offset)\b/gi, '')
    .replace(/\d+/g, '');
  return stripped.length === 0;
}

export function readableRemoteText(raw: string | undefined): string {
  const s = (raw ?? '').trim();
  if (!s) return '';
  if (s.startsWith('{') && s.endsWith('}')) {
    try {
      const obj = JSON.parse(s) as Record<string, unknown>;
      const parts: string[] = [];
      for (const [k, v] of Object.entries(obj)) {
        if (v === null || v === undefined) continue;
        if (k === 'steps' && Array.isArray(v) && v.length > 0) {
          const steps = v as Array<{ title?: unknown; status?: unknown }>;
          const doneCount = steps.filter((st) => st?.status === 'done' || st?.status === 'completed').length;
          const active = steps.find((st) => st?.status === 'in_progress') ?? steps.at(-1);
          const activeTitle = typeof active?.title === 'string' ? active.title.trim() : '';
          parts.push(activeTitle ? `${activeTitle} (${doneCount}/${steps.length})` : `${doneCount}/${steps.length} steps`);
          continue;
        }
        const valStr = typeof v === 'string' ? v.trim() : JSON.stringify(v);
        if (!valStr || valStr === '[local_path_redacted]') continue;
        if (/^(?:path|file_path|filepath)$/i.test(k) && valStr.includes('[local_path_redacted]')) continue;
        parts.push(typeof v === 'string' ? valStr : `${k}: ${valStr}`);
      }
      if (parts.length > 0) return parts.join(' · ').slice(0, 140);
      return '';
    } catch {
      // Fall through to plain sanitization
    }
  }
  const cleaned = s.replace(REDACTED_TOKEN_RE, '').replace(/\s+/g, ' ').trim();
  return cleaned;
}

export function parseDiffStats(raw: string | undefined, fallbackTitle = ''): ParsedDiffStats | null {
  const all = parseAllUnifiedDiffs(raw, fallbackTitle);
  return all[0] ?? null;
}

export function extractToolDiffStats(item: ConversationItem & { diff?: string }): ExtractedToolDiff | null {
  const extracted = extractAllToolDiffs(item);
  if (!extracted || extracted.diffs.length === 0) return null;
  return {
    stats: extracted.diffs[0]!,
    all: extracted.diffs,
    source: extracted.source,
  };
}

export function formatFriendlyToolLabel(rawLabel: string, isEn: boolean): string {
  const clean = rawLabel.trim();
  const key = clean.toLowerCase().replace(/[\s-]+/g, '_');
  if (/^(run_command|bash|shell|exec|exec_command|exec_shell|termux_exec|terminal|cmd|powershell)$/.test(key)) {
    return isEn ? 'Run' : '命令';
  }
  if (/^(read_file|view_file|open_file|read|cat)$/.test(key)) {
    return isEn ? 'Read' : '读取';
  }
  if (/^(edit_file|replace_file_content|multi_replace_file_content|apply_patch|patch|edit)$/.test(key)) {
    return isEn ? 'Edit' : '编辑';
  }
  if (/^(write_file|write_to_file|create_file|write)$/.test(key)) {
    return isEn ? 'Write' : '写入';
  }
  if (/^(update_steps|todo_write|todowrite|update_plan|task_boundary)$/.test(key)) {
    return isEn ? 'Steps' : '步骤';
  }
  if (/^(update_focus|notify_user)$/.test(key)) {
    return isEn ? 'Status' : '状态';
  }
  if (/^(search_web|web_search|read_url_content|fetch_url|webfetch)$/.test(key)) {
    return isEn ? 'Web' : '联网';
  }
  if (/^(grep_search|find_by_name|glob|grep|search|codebase_search)$/.test(key)) {
    return isEn ? 'Search' : '检索';
  }
  if (/^(list_dir|list_files|find_files|ls)$/.test(key)) {
    return isEn ? 'List' : '目录';
  }
  if (/^(phone_observe|phone_screen_observe|observe_screen)$/.test(key)) {
    return isEn ? 'Screen' : '看屏';
  }
  if (/^(phone_execute|phone_act|tap_screen)$/.test(key)) {
    return isEn ? 'Touch' : '触控';
  }
  return clean;
}

export function formatCleanToolHeader(item: ConversationItem): { label: string; detail: string } {
  const rawTitle = (item.title || '工具调用').trim();
  const colonIdx = rawTitle.indexOf(':');
  const label = colonIdx > 0 ? rawTitle.slice(0, colonIdx).trim() : rawTitle;
  const titleDetail = colonIdx > 0 ? rawTitle.slice(colonIdx + 1).trim() : '';

  if (titleDetail && !isRedactedPathOnly(titleDetail)) {
    return { label, detail: titleDetail };
  }
  const cmd = (item.command ?? '').trim();
  if (cmd && !cmd.startsWith('--- ') && !cmd.startsWith('@@') && !isRedactedPathOnly(cmd)) {
    return { label, detail: readableRemoteText(cmd) };
  }
  const desc = (item.description ?? '').trim();
  if (desc && !isRedactedPathOnly(desc)) {
    return { label, detail: readableRemoteText(desc) };
  }
  return { label, detail: '' };
}

export const AgentHubToolCard = memo(function AgentHubToolCard({
  item,
  isEn = false,
  compact = false,
  defaultOpen = false,
  findQuery,
  onQuote,
}: {
  item: ConversationItem;
  isEn?: boolean;
  compact?: boolean;
  defaultOpen?: boolean;
  findQuery?: string;
  onQuote?: (label: string, text: string) => void;
}) {
  const hasFindMatch = toolItemMatchesFindQuery(item, findQuery);
  const [open, setOpen] = useState(defaultOpen || hasFindMatch);
  const [hasOpened, setHasOpened] = useState(defaultOpen || hasFindMatch);
  const [copied, setCopied] = useState(false);
  const copyTimerRef = useRef<number | null>(null);
  useEffect(() => () => { if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current); }, []);
  useEffect(() => {
    if (hasFindMatch) {
      setHasOpened(true);
      setOpen(true);
    }
  }, [hasFindMatch]);
  useEffect(() => {
    if (!open && hasOpened && prefersReducedMotion()) setHasOpened(false);
  }, [open, hasOpened]);

  const { label, detail } = formatCleanToolHeader(item);
  const displayLabel = compact ? formatFriendlyToolLabel(label, isEn) : label;
  const diffExtracted = useMemo(() => extractToolDiffStats(item), [item]);
  const allDiffs = diffExtracted?.all ?? [];
  const diffStats = diffExtracted?.stats ?? null;
  const diffSource = diffExtracted?.source ?? null;
  const totalAdded = allDiffs.reduce((acc, d) => acc + d.added, 0);
  const totalRemoved = allDiffs.reduce((acc, d) => acc + d.removed, 0);
  const cleanDetail = detail || (diffStats && diffStats.filePath !== 'file' ? diffStats.filePath : '');
  const preview = compact ? toolPreview(label, cleanDetail) : cleanDetail;
  const status = item.status ?? 'completed';
  const statusLabel =
    status === 'running'
      ? (isEn ? 'Running' : '执行中')
      : status === 'failed'
        ? (isEn ? 'Failed' : '失败')
        : (isEn ? 'Done' : '已完成');

  const command = !isRedactedPathOnly(item.command) ? item.command : undefined;
  const description = !diffStats && item.description && !isRedactedPathOnly(item.description) &&
    !(command && isCommandPreview(item.description, command)) ? item.description : undefined;
  const fullDetail = !diffStats && !command && cleanDetail !== description ? cleanDetail : '';
  const hasBody = Boolean(diffStats || fullDetail || command || item.output?.trim() || description);

  const toolPayload = [
    command,
    fullDetail,
    description,
    item.output,
    diffSource === 'text' ? item.text : '',
    diffSource === 'diff' || diffSource === 'rawInput' ? allDiffs.map(diff => diff.patch).join('\n') : '',
  ].filter(Boolean).join('\n\n');

  const handleCopyOutput = async () => {
    if (!toolPayload) return;
    if (await copyTextUniversal(toolPayload, displayLabel)) {
      setCopied(true);
      if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current);
      copyTimerRef.current = window.setTimeout(() => setCopied(false), 1500);
    }
  };

  return (
    <div data-message-id={`tool:${item.id}`} className={`ah-tool-card${compact ? ' is-compact' : ''} status-${status}`}>
      <button
        type="button"
        className="ah-tool-head"
        disabled={!hasBody}
        aria-expanded={hasBody ? open : undefined}
        onClick={() => { if (!open) setHasOpened(true); setOpen(!open); }}
      >
        <span className="ah-tool-icon" aria-hidden="true"><ToolGlyph category={inferToolCategory(label)} size={16} /></span>
        <span className="ah-tool-label">
          <span className={compact ? 'ah-tool-kind-chip' : 'ah-tool-title'} title={label}>{findQuery ? highlightFind(displayLabel, findQuery, `tl-${item.id}`) : displayLabel}</span>
          {cleanDetail && <span className="ah-tool-cmd-preview mono" title={cleanDetail}>{findQuery ? highlightFind(preview, findQuery, `tp-${item.id}`) : preview}</span>}
        </span>
        {allDiffs.length > 0 ? (
          <span className="ah-diff-stat-pair tabular">
            {totalAdded > 0 ? <span className="ah-diff-add">+{totalAdded}</span> : null}
            {totalRemoved > 0 ? <span className="ah-diff-del">-{totalRemoved}</span> : null}
          </span>
        ) : null}
        {compact && status === 'completed' ? (
          <span className="ah-tool-state-icon is-done" aria-label={statusLabel} title={statusLabel}>
            <IconCheck size={15} />
          </span>
        ) : (
          <span className={`ah-tool-status ${status === 'failed' ? 'pill-danger' : status === 'running' ? 'pill-ok' : 'pill-muted'}`}>
            {statusLabel}
          </span>
        )}
        {hasBody ? (
          <span className={`ah-tool-chev${open ? ' is-open' : ''}`} aria-hidden="true">
            <IconChevronRight size={12} />
          </span>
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
            <div className="ah-tool-body">
              {diffSource !== 'command' && command && (
                <ToolCodeSection label={inferToolCategory(label) === 'command'
                  ? (isEn ? 'Command' : '命令') : (isEn ? 'Input' : '输入')} text={command} findQuery={findQuery} />
              )}
              {allDiffs.length === 1 ? (
                <UnifiedDiffViewer
                  lines={allDiffs[0]!.lines}
                  patch={allDiffs[0]!.patch}
                  maxInitialLines={160}
                  isEn={isEn}
                  compact
                />
              ) : (
                allDiffs.length > 1 && <div className="ah-diff-multi-stack">
                  {allDiffs.map((d) => (
                    <details key={d.filePath} className="ah-diff-file-item" open>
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
                        compact
                      />
                    </details>
                  ))}
                </div>
              )}
              {fullDetail && <ToolCodeSection label={isEn ? 'Input' : '输入'} text={fullDetail} findQuery={findQuery} />}
              {description && <p className="ah-tool-desc-copy">{findQuery ? highlightFind(description, findQuery, `td-${item.id}`) : description}</p>}
              {item.output?.trim() && diffSource !== 'output' && (
                <ToolCodeSection label={isEn ? 'Output' : '输出'} text={item.output} output findQuery={findQuery} />
              )}
              <div className="ah-tool-foot-actions">
                <button type="button" className={`ah-mini-copy-btn${copied ? ' is-copied' : ''}`} onClick={() => void handleCopyOutput()}>
                  {copied ? <IconCheck size={11} /> : <IconCopy size={11} />}
                  <span>{copied ? (isEn ? 'Copied' : '已复制') : (isEn ? 'Copy details' : '复制详情')}</span>
                </button>
                {onQuote && toolPayload ? (
                  <button
                    type="button"
                    className="ah-mini-copy-btn"
                    onClick={() => onQuote(displayLabel, toolPayload.slice(0, 800))}
                  >
                    <IconQuote size={11} />
                    <span>{isEn ? 'Quote' : '引用'}</span>
                  </button>
                ) : null}
              </div>
            </div>
          </div>
        </div>
      ) : null}
    </div>
  );
});
