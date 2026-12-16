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

export function ToolActivitySummary({ steps, expanded, isEn, onToggle }: {
  steps: ReadonlyArray<{ name: string; status?: string; detail?: string }>;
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
    <button type="button" className="ah-activity-unified-main" aria-expanded={expanded} onClick={onToggle}>
      <ToolGlyph category={category} size={16} />
      <span className="ah-activity-summary">
        {summary}
      </span>
      {failed > 0 && <span className="tool-failure-count">{isEn ? `${failed} unsuccessful` : `${failed} 项未成功`}</span>}
      <span className={`ah-activity-chev${expanded ? ' is-open' : ''}`}><IconChevronRight size={13} /></span>
    </button>
  );
}
