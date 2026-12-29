import type { TurnActivity } from '../lib/turnActivity';
import { IconChat, IconCodeLab, IconEdit, IconFileText, IconGlobe, IconMoreHorizontal, IconPlugins, IconSearch, IconSpark, IconTerminal } from './Icons';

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

const phases = {
  ...actions,
  thinking: ['处理中', 'Working', IconSpark],
  reply: ['正在回复', 'Writing a reply', IconChat],
  waiting: ['等待中', 'Waiting', IconMoreHorizontal],
  python: ['运行 Python', 'Running Python', () => <svg viewBox="0 0 20 20" width="13" height="13" fill="currentColor" aria-hidden="true">
    <path fillRule="evenodd" d="M5 7V4Q5 1 10 1T15 4V7Q15 9 13 9H7Q4 9 4 12V15Q1 15 1 10T4 5H10V4H5ZM7 3a1 1 0 1 0 2 0 1 1 0 1 0-2 0" />
    <path fillRule="evenodd" transform="rotate(180 10 10)" d="M5 7V4Q5 1 10 1T15 4V7Q15 9 13 9H7Q4 9 4 12V15Q1 15 1 10T4 5H10V4H5ZM7 3a1 1 0 1 0 2 0 1 1 0 1 0-2 0" />
  </svg>],
} as const;

export function TurnProgressIndicator({ activity = 'thinking', isEn, inline, fallback }: {
  activity?: TurnActivity; isEn: boolean; inline?: boolean; fallback?: string;
}) {
  const [zh, en, Glyph] = phases[activity];
  const label = activity === 'thinking' && fallback ? fallback : isEn ? en : zh;
  return <span className="turn-progress-indicator" role={inline ? undefined : 'img'}
    aria-hidden={inline || undefined} aria-label={inline ? undefined : label} title={label} data-activity={activity}>
    <span key={activity}><Glyph size={13} /></span>
  </span>;
}
