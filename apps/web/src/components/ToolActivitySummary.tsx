import { useEffect, useId, useMemo, useState, type ReactNode } from 'react';
import { aggregateFileDiffs, extractAllToolDiffs, type DiffableToolItem, type ParsedDiffStats } from '../lib/universalDiffParser';
import { prefersReducedMotion } from '../utils/interactionPhysics';
import { AgentHubThinkingAccordion } from './AgentHubThinkingAccordion';
import { highlightFind } from './MarkdownCodeAndBlocks';
import { ScrollableCodeRegion } from './ScrollableCodeRegion';
import { UnifiedDiffViewer } from './UnifiedDiffViewer';
import { IconChevronRight, IconCodeLab, IconEdit, IconFileText, IconGlobe, IconPlugins, IconSearch, IconTerminal } from './Icons';

const actions = {
  read: ['读取文件', 'Read files', IconFileText],
  edit: ['编辑文件', 'Edit files', IconEdit],
  search: ['检索文件', 'Search files', IconSearch],
  web: ['查询网页', 'Browse the web', IconGlobe],
  command: ['运行命令', 'Run commands', IconTerminal],
  integration: ['使用集成', 'Use integration', IconPlugins],
  other: ['调用工具', 'Use tools', IconCodeLab],
} as const;

export type ToolCategory = keyof typeof actions;

export function inferToolCategory(name: string): ToolCategory {
  const key = name.toLowerCase();
  if (key.startsWith('mcp__')) return 'integration';
  if (/edit|write_file|write_to_file|patch|replace|create_file|delete_file|rename|hashline|rollback|filechange|文件修改|^write$/.test(key)) return 'edit';
  if (/web|fetch|http|url/.test(key)) return 'web';
  if (/search|grep|find|glob|list|检索/.test(key)) return 'search';
  if (/bash|shell|command|exec|terminal|write_stdin|run|命令/.test(key)) return 'command';
  if (/read|view|open_file|^cat$|读取/.test(key)) return 'read';
  return 'other';
}

export function ToolGlyph({ category, size = 15 }: { category: ToolCategory; size?: number }) {
  const Glyph = actions[category][2];
  return <Glyph size={size} />;
}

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

export function ToolCodeSection({
  label,
  text,
  output = false,
  findQuery = '',
}: {
  label: string;
  text: string;
  output?: boolean;
  findQuery?: string;
}) {
  return (
    <div className="ah-tool-section">
      <div className="ah-tool-section-label">{label}</div>
      <ScrollableCodeRegion className={output ? 'ah-output-pre mono' : 'ah-code-pre mono'} aria-label={label}>
        {findQuery ? highlightFind(text, findQuery, label) : text}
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

function DiffFileItem({ diff, defaultOpen, isEn }: { diff: ParsedDiffStats; defaultOpen: boolean; isEn: boolean }) {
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
      {open && <UnifiedDiffViewer lines={diff.lines} patch={diff.patch} maxInitialLines={160} isEn={isEn} showCopy compact />}
    </details>
  );
}

function ToolActivityPanel<T extends ActivityItem>({
  tools, thinking, isEn, renderTool, includeBlocked, revealToken, revealToolItemId,
}: ActivityProps<T> & { thinking: ReactNode; revealToken?: number; revealToolItemId?: string }) {
  const diffs = useMemo(() => aggregateFileDiffs(
    tools.flatMap(tool => extractAllToolDiffs(tool)?.diffs ?? []),
  ), [tools]);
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
  useEffect(() => {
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
              <DiffFileItem key={d.filePath} diff={d} defaultOpen={diffs.length <= 2 && index === 0} isEn={isEn} />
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
