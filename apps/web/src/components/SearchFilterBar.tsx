/**
 * Osmat — Compact Minimalist Search Filter Chip Bar (`SearchFilterBar.tsx`).
 * Shared by `SidebarSearchHits` and `CommandPaletteModal` for role, time, and optional workspace filters.
 * Author: Tanner
 */
import { memo } from 'react';
import type { SessionSearchRoleFilter, SessionSearchTimeFilter } from '../state/sessionSearchClient';

export interface SearchScopeOption {
  value: string;
  label: string;
}

export interface SearchFilterBarProps {
  role: SessionSearchRoleFilter;
  time: SessionSearchTimeFilter;
  onRoleChange: (next: SessionSearchRoleFilter) => void;
  onTimeChange: (next: SessionSearchTimeFilter) => void;
  workspacePath?: string;
  workspaces?: readonly SearchScopeOption[];
  onWorkspaceChange?: (next: string) => void;
  groupId?: string;
  groups?: readonly SearchScopeOption[];
  onGroupChange?: (next: string) => void;
  isEn: boolean;
  compact?: boolean;
}

const ROLE_OPTIONS: ReadonlyArray<{ value: SessionSearchRoleFilter; en: string; zh: string }> = [
  { value: 'all', en: 'All', zh: '全部' },
  { value: 'user', en: 'User', zh: '用户' },
  { value: 'assistant', en: 'Assistant', zh: '助手' },
  { value: 'tool', en: 'Tool', zh: '工具' },
];

const TIME_OPTIONS: ReadonlyArray<{ value: SessionSearchTimeFilter; en: string; zh: string }> = [
  { value: 'all', en: 'Any time', zh: '不限' },
  { value: 'today', en: 'Today', zh: '今天' },
  { value: '7d', en: '7d', zh: '7天' },
  { value: '30d', en: '30d', zh: '30天' },
];

export const SearchFilterBar = memo(function SearchFilterBar({
  role,
  time,
  onRoleChange,
  onTimeChange,
  workspacePath = '',
  workspaces,
  onWorkspaceChange,
  groupId = '',
  groups,
  onGroupChange,
  isEn,
  compact = false,
}: SearchFilterBarProps) {
  const showWorkspaces = Boolean(workspaces && workspaces.length > 0 && onWorkspaceChange);
  const showGroups = Boolean(groups && groups.length > 0 && onGroupChange);

  return (
    <div
      className={`search-filter-bar${compact ? ' is-compact' : ''}`}
      role="group"
      aria-label={isEn ? 'Search filters' : '搜索筛选'}
    >
      <div className="search-filter-group" role="group" aria-label={isEn ? 'Message role' : '消息角色'}>
        {ROLE_OPTIONS.map((opt) => (
          <button
            key={opt.value}
            type="button"
            className={`search-filter-chip${role === opt.value ? ' is-active' : ''}`}
            aria-pressed={role === opt.value}
            onClick={() => onRoleChange(opt.value)}
          >
            {isEn ? opt.en : opt.zh}
          </button>
        ))}
      </div>
      <div className="search-filter-group" role="group" aria-label={isEn ? 'Time range' : '时间范围'}>
        {TIME_OPTIONS.map((opt) => (
          <button
            key={opt.value}
            type="button"
            className={`search-filter-chip${time === opt.value ? ' is-active' : ''}`}
            aria-pressed={time === opt.value}
            onClick={() => onTimeChange(opt.value)}
          >
            {isEn ? opt.en : opt.zh}
          </button>
        ))}
      </div>
      {showWorkspaces ? (
        <select
          className="search-filter-select"
          aria-label={isEn ? 'Filter by workspace' : '按工作区筛选'}
          value={workspacePath}
          onChange={(e) => onWorkspaceChange?.(e.target.value)}
        >
          <option value="">{isEn ? 'All workspaces' : '全部工作区'}</option>
          {workspaces!.map((ws) => (
            <option key={ws.value} value={ws.value}>{ws.label}</option>
          ))}
        </select>
      ) : null}
      {showGroups ? (
        <select
          className="search-filter-select"
          aria-label={isEn ? 'Filter by group' : '按分组筛选'}
          value={groupId}
          onChange={(e) => onGroupChange?.(e.target.value)}
        >
          <option value="">{isEn ? 'All groups' : '全部分组'}</option>
          {groups!.map((g) => (
            <option key={g.value} value={g.value}>{g.label}</option>
          ))}
        </select>
      ) : null}
    </div>
  );
});
