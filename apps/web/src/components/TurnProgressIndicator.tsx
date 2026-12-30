import type { TurnActivity } from '../lib/turnActivity';
import { IconBranch, IconChat, IconCheckSquare, IconCodeLab, IconCpu, IconEdit, IconFileText, IconGlobe, IconLayers, IconMoreHorizontal, IconPhone, IconPlugins, IconSearch, IconSpark, IconTerminal } from './Icons';

export const actions = {
  read: ['读取文件', 'Read files', IconFileText],
  edit: ['编辑文件', 'Edit files', IconEdit],
  search: ['检索文件', 'Search files', IconSearch],
  web: ['查询网页', 'Browse the web', IconGlobe],
  command: ['运行命令', 'Run commands', IconTerminal],
  integration: ['使用集成', 'Use integration', IconPlugins],
  other: ['调用工具', 'Use tools', IconCodeLab],
} as const;

export type ToolCategory = keyof typeof actions;

export function ToolGlyph({ category, size = 15 }: { category: ToolCategory; size?: number }) {
  const Glyph = actions[category][2];
  return <Glyph size={size} />;
}

const programs = {
  bash: ['运行 Bash', 'Running Bash', () => <svg viewBox="0 0 16 16" width="13" height="13" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" aria-hidden="true">
    <path d="M8 1v2m3 1H6a2 2 0 0 0 0 4h4a2 2 0 0 1 0 4H4m4 0v2m3 1h4" />
  </svg>],
  powershell: ['运行 PowerShell', 'Running PowerShell', IconTerminal],
  git: ['运行 Git', 'Running Git', IconBranch],
  node: ['运行 JavaScript', 'Running JavaScript', IconCodeLab],
  package: ['运行包管理器', 'Running package manager', IconLayers],
  build: ['构建项目', 'Building project', IconCpu],
  test: ['运行测试', 'Running tests', IconCheckSquare],
  android: ['操作 Android', 'Using Android', IconPhone],
  docker: ['运行容器命令', 'Running container command', IconPlugins],
  sql: ['操作数据库', 'Using database', () => <svg viewBox="0 0 16 16" width="13" height="13" fill="none" stroke="currentColor" strokeWidth="1.5" aria-hidden="true">
    <ellipse cx="8" cy="4" rx="6" ry="2.5" /><path d="M2 4v8c0 3.3 12 3.3 12 0V4M2 8c0 3.3 12 3.3 12 0" />
  </svg>],
  python: ['运行 Python', 'Running Python', () => <svg viewBox="0 0 20 20" width="13" height="13" fill="currentColor" aria-hidden="true">
    <path fillRule="evenodd" d="M5 7V4Q5 1 10 1T15 4V7Q15 9 13 9H7Q4 9 4 12V15Q1 15 1 10T4 5H10V4H5ZM7 3a1 1 0 1 0 2 0 1 1 0 1 0-2 0" />
    <path fillRule="evenodd" transform="rotate(180 10 10)" d="M5 7V4Q5 1 10 1T15 4V7Q15 9 13 9H7Q4 9 4 12V15Q1 15 1 10T4 5H10V4H5ZM7 3a1 1 0 1 0 2 0 1 1 0 1 0-2 0" />
  </svg>],
} as const;

const phases = {
  ...actions,
  ...programs,
  thinking: ['处理中', 'Working', IconSpark],
  reply: ['正在回复', 'Writing a reply', IconChat],
  waiting: ['等待中', 'Waiting', IconMoreHorizontal],
} as const;

export function programLabel(activity: TurnActivity, isEn: boolean) {
  if (Object.hasOwn(programs, activity)) return programs[activity as keyof typeof programs][isEn ? 1 : 0];
  if (activity === 'read' || activity === 'edit' || activity === 'search' || activity === 'web') {
    return actions[activity][isEn ? 1 : 0];
  }
}

export function turnActivityLabel(activity: TurnActivity = 'thinking', isEn: boolean, fallback?: string) {
  if (activity === 'thinking' && fallback) return fallback;
  return (phases[activity as keyof typeof phases] ?? actions.other)[isEn ? 1 : 0];
}

export function TurnProgressIndicator({ activity = 'thinking', isEn, inline, fallback }: {
  activity?: TurnActivity; isEn: boolean; inline?: boolean; fallback?: string;
}) {
  const initials = activity.startsWith('tool:') ? activity.slice(5) : '';
  const Glyph = (phases[activity as keyof typeof phases] ?? actions.other)[2];
  const label = turnActivityLabel(activity, isEn, fallback);
  return <span className="turn-progress-indicator" role={inline ? undefined : 'img'}
    aria-hidden={inline || undefined} aria-label={inline ? undefined : label} title={label} data-activity={activity}>
    <span key={activity}>{initials ? <svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true">
      <text x="8" y="12" fontSize="10" fontWeight="600" textAnchor="middle" fill="currentColor">{initials}</text>
    </svg> : <Glyph size={13} />}</span>
  </span>;
}
