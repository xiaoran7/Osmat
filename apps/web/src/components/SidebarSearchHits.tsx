/**
 * Osmat — Sidebar Cross-Session Message Search Hits (`SidebarSearchHits.tsx`).
 * Extracted from `SidebarAgentHubPanel.tsx` to keep every file well below the 800-line limit.
 * Author: Tanner
 */
import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { ConnectionRuntimeMode } from '../types/product';
import {
  DEFAULT_HITS_PER_SESSION,
  DEFAULT_SESSION_SEARCH_LIMIT,
  dedupeAndAppendSearchHits,
  formatSearchRoleLabel,
  resolveUpdatedAfterIso,
  searchProductSessions,
  supportsCrossSessionSearch,
  type SessionSearchHit,
  type SessionSearchRoleFilter,
  type SessionSearchTimeFilter,
} from '../state/sessionSearchClient';
import { highlightMatch } from './highlightText';
import { SearchFilterBar, type SearchScopeOption } from './SearchFilterBar';

const SEARCH_DEBOUNCE_MS = 200;
const SNIPPET_LEAD_CONTEXT = 36;

export function collectWorkspaceSearchOptions(
  sessions: readonly { workspacePath?: string; workspaceLabel?: string }[],
): SearchScopeOption[] | undefined {
  const seen = new Map<string, string>();
  for (const s of sessions) {
    const path = s.workspacePath?.trim();
    if (path && !seen.has(path)) seen.set(path, s.workspaceLabel?.trim() || path);
  }
  return seen.size > 1 ? Array.from(seen, ([value, label]) => ({ value, label })) : undefined;
}

export function trimSnippetAroundMatch(snippet: string, query: string): string {
  const clean = snippet.trim();
  const q = query.trim().toLowerCase();
  if (!clean || !q) return clean;
  const idx = clean.toLowerCase().indexOf(q);
  if (idx <= SNIPPET_LEAD_CONTEXT) return clean;
  const start = Math.max(0, idx - SNIPPET_LEAD_CONTEXT);
  return `…${clean.slice(start).trimStart()}`;
}

function formatHitTime(raw: string, isEn: boolean): string {
  if (!raw) return '';
  const ts = Date.parse(raw);
  if (!Number.isFinite(ts)) return '';
  const d = new Date(ts);
  const now = new Date();
  const startOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  const startOfTarget = new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
  const diffDays = Math.round((startOfToday - startOfTarget) / 86_400_000);
  if (diffDays === 0) {
    return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
  }
  if (diffDays === 1) return isEn ? 'Yesterday' : '昨天';
  if (diffDays > 1 && diffDays < 7) return isEn ? `${diffDays}d ago` : `${diffDays}天前`;
  return `${d.getMonth() + 1}/${d.getDate()}`;
}

export interface SidebarSearchHitsProps {
  query: string;
  connectionMode: ConnectionRuntimeMode;
  activeSessionId: string;
  activeJumpEntryId?: string;
  hasMetadataMatches: boolean;
  allowedSessionIds?: ReadonlySet<string>;
  workspacePath?: string;
  groupId?: string;
  modelId?: string;
  includeArchived?: boolean;
  workspaces?: readonly SearchScopeOption[];
  groups?: readonly SearchScopeOption[];
  scopeHint?: string;
  isEn: boolean;
  onSelectHit: (hit: SessionSearchHit) => void;
}

export const SidebarSearchHits = memo(function SidebarSearchHits({
  query,
  connectionMode,
  activeSessionId,
  activeJumpEntryId,
  hasMetadataMatches,
  allowedSessionIds,
  workspacePath: propWorkspacePath,
  groupId: propGroupId,
  modelId,
  includeArchived,
  workspaces,
  groups,
  scopeHint,
  isEn,
  onSelectHit,
}: SidebarSearchHitsProps) {
  const cleanQuery = query.trim();
  const enabled = Boolean(cleanQuery)
    && supportsCrossSessionSearch(connectionMode)
    && (allowedSessionIds === undefined || allowedSessionIds.size > 0);

  const [roleFilter, setRoleFilter] = useState<SessionSearchRoleFilter>('all');
  const [timeFilter, setTimeFilter] = useState<SessionSearchTimeFilter>('all');
  const [pickedWorkspace, setPickedWorkspace] = useState('');
  const [pickedGroup, setPickedGroup] = useState('');
  const [expandedSessions, setExpandedSessions] = useState<ReadonlySet<string>>(() => new Set());
  const [hits, setHits] = useState<SessionSearchHit[]>([]);
  const [loading, setLoading] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const [hasMore, setHasMore] = useState(false);
  const [offset, setOffset] = useState(0);
  const [settledKey, setSettledKey] = useState('');

  const effectiveWorkspacePath = propWorkspacePath?.trim() || pickedWorkspace;
  const effectiveGroupId = propGroupId?.trim() || pickedGroup;
  const requestKey = `${cleanQuery}\0${roleFilter}\0${timeFilter}\0${effectiveWorkspacePath}\0${effectiveGroupId}\0${modelId ?? ''}\0${includeArchived ?? ''}`;
  const isSettled = enabled && !loading && settledKey === requestKey;

  const loadMoreAbortRef = useRef<AbortController | null>(null);

  const toggleExpandSession = useCallback((sessionId: string) => {
    setExpandedSessions((prev) => {
      const next = new Set(prev);
      if (next.has(sessionId)) next.delete(sessionId);
      else next.add(sessionId);
      return next;
    });
  }, []);

  useEffect(() => {
    loadMoreAbortRef.current?.abort();
    loadMoreAbortRef.current = null;
    setExpandedSessions(new Set());
    if (!enabled) {
      setHits([]);
      setLoading(false);
      setLoadingMore(false);
      setHasMore(false);
      setOffset(0);
      setSettledKey('');
      return;
    }

    const ctrl = new AbortController();
    setLoading(true);
    setLoadingMore(false);
    const updatedAfter = resolveUpdatedAfterIso(timeFilter);
    const timer = window.setTimeout(() => {
      void searchProductSessions({
        query: cleanQuery,
        limit: DEFAULT_SESSION_SEARCH_LIMIT,
        offset: 0,
        role: roleFilter,
        updatedAfter,
        workspacePath: effectiveWorkspacePath || undefined,
        groupId: effectiveGroupId || undefined,
        modelId,
        includeArchived,
        hitsPerSession: DEFAULT_HITS_PER_SESSION,
        connectionMode,
        signal: ctrl.signal,
      }).then((res) => {
        if (ctrl.signal.aborted || res.aborted) return;
        setLoading(false);
        setSettledKey(requestKey);
        if (!res.ok) {
          setHits([]);
          setHasMore(false);
          setOffset(0);
          return;
        }
        setHits(res.hits);
        setOffset(res.hits.length);
        setHasMore(res.hits.length === res.limit);
      });
    }, SEARCH_DEBOUNCE_MS);

    return () => {
      window.clearTimeout(timer);
      ctrl.abort();
      loadMoreAbortRef.current?.abort();
      loadMoreAbortRef.current = null;
    };
  }, [
    cleanQuery,
    connectionMode,
    effectiveGroupId,
    effectiveWorkspacePath,
    enabled,
    includeArchived,
    modelId,
    requestKey,
    roleFilter,
    timeFilter,
  ]);

  const handleLoadMore = useCallback(() => {
    if (!isSettled || loadingMore || !hasMore) return;
    loadMoreAbortRef.current?.abort();
    const ctrl = new AbortController();
    loadMoreAbortRef.current = ctrl;
    setLoadingMore(true);
    void searchProductSessions({
      query: cleanQuery,
      limit: DEFAULT_SESSION_SEARCH_LIMIT,
      offset,
      role: roleFilter,
      updatedAfter: resolveUpdatedAfterIso(timeFilter),
      workspacePath: effectiveWorkspacePath || undefined,
      groupId: effectiveGroupId || undefined,
      modelId,
      includeArchived,
      hitsPerSession: DEFAULT_HITS_PER_SESSION,
      connectionMode,
      signal: ctrl.signal,
    }).then((res) => {
      if (ctrl.signal.aborted || res.aborted) return;
      setLoadingMore(false);
      if (!res.ok) {
        setHasMore(false);
        return;
      }
      setHits((prev) => dedupeAndAppendSearchHits(prev, res.hits));
      setOffset((prev) => prev + res.hits.length);
      setHasMore(res.hits.length === res.limit);
    });
  }, [
    cleanQuery,
    connectionMode,
    effectiveGroupId,
    effectiveWorkspacePath,
    hasMore,
    includeArchived,
    isSettled,
    loadingMore,
    modelId,
    offset,
    roleFilter,
    timeFilter,
  ]);

  const visibleHits = useMemo(
    () => (allowedSessionIds ? hits.filter((hit) => allowedSessionIds.has(hit.sessionId)) : hits),
    [allowedSessionIds, hits],
  );

  if (!enabled) return null;

  const baseHeading = isSettled && visibleHits.length > 0
    ? (isEn ? `Message matches · ${visibleHits.length}` : `消息匹配 · ${visibleHits.length}`)
    : (isEn ? 'Message matches' : '消息匹配');
  const heading = scopeHint ? `${baseHeading} · ${scopeHint}` : baseHeading;

  return (
    <section className="ah-sb-search-section" aria-label={isEn ? 'Message matches' : '消息匹配'}>
      {hasMetadataMatches ? <div className="ah-sb-search-divider" aria-hidden="true" /> : null}
      <h3 className="ah-sb-search-heading">{heading}</h3>
      <SearchFilterBar
        compact
        role={roleFilter}
        time={timeFilter}
        onRoleChange={setRoleFilter}
        onTimeChange={setTimeFilter}
        workspacePath={effectiveWorkspacePath}
        workspaces={propWorkspacePath ? undefined : workspaces}
        onWorkspaceChange={propWorkspacePath ? undefined : setPickedWorkspace}
        groupId={effectiveGroupId}
        groups={propGroupId ? undefined : groups}
        onGroupChange={propGroupId ? undefined : setPickedGroup}
        isEn={isEn}
      />

      {!isSettled ? (
        <div className="ah-sb-search-status" role="status">
          <span className="remote-session-shimmer-label">
            {isEn ? 'Searching messages…' : '正在检索历史消息…'}
          </span>
        </div>
      ) : null}

      {isSettled && visibleHits.length === 0 && !hasMore && !hasMetadataMatches ? (
        <div className="remote-workspace-empty-hint ah-sb-search-empty" role="status">
          {isEn ? `No matching sessions or messages for "${cleanQuery}"` : `未找到与 "${cleanQuery}" 匹配的会话或消息`}
        </div>
      ) : null}

      {isSettled && (visibleHits.length > 0 || hasMore) ? (
        <div className="ah-sb-hit-list">
          {visibleHits.map((hit) => {
            const key = `${hit.sessionId}:${hit.entryId ?? ''}`;
            const isSelected = activeSessionId === hit.sessionId && (!hit.entryId || activeJumpEntryId === hit.entryId);
            const timeLabel = formatHitTime(hit.updatedAt, isEn);
            const titleText = hit.title.trim() || (isEn ? 'Untitled conversation' : '未命名对话');
            const extraMatches = hit.matches && hit.matches.length > 1 ? hit.matches.slice(1) : [];
            const totalMatches = Math.max(hit.matchCount ?? 1, hit.matches?.length ?? 1);
            const isExpanded = expandedSessions.has(hit.sessionId);
            const primaryRoleLabel = formatSearchRoleLabel(hit.role, isEn);
            return (
              <div key={key} className="ah-sb-hit-group">
                <button
                  type="button"
                  className={`ah-sb-hit-card${isSelected ? ' selected' : ''}`}
                  onClick={() => onSelectHit(hit)}
                >
                  <div className="ah-sb-hit-head">
                    <span className="ah-sb-hit-title">{titleText}</span>
                    {totalMatches > 1 ? (
                      <span className="ah-sb-hit-count tabular">{totalMatches}</span>
                    ) : null}
                    {timeLabel ? <span className="ah-sb-hit-time tabular">{timeLabel}</span> : null}
                  </div>
                  {hit.snippet ? (
                    <p className="ah-sb-hit-snippet">
                      {primaryRoleLabel ? <span className="ah-sb-hit-role">{primaryRoleLabel}</span> : null}
                      {highlightMatch(trimSnippetAroundMatch(hit.snippet, cleanQuery), cleanQuery)}
                    </p>
                  ) : null}
                </button>
                {extraMatches.length > 0 ? (
                  <button
                    type="button"
                    className="ah-sb-hit-expand"
                    aria-expanded={isExpanded}
                    onClick={() => toggleExpandSession(hit.sessionId)}
                  >
                    {isExpanded
                      ? (isEn ? 'Hide earlier matches' : '收起较早匹配')
                      : (isEn
                          ? `+${extraMatches.length} more${totalMatches > extraMatches.length + 1 ? ` (${totalMatches} total)` : ''}`
                          : `展开其余 ${extraMatches.length} 条${totalMatches > extraMatches.length + 1 ? `（共 ${totalMatches} 条）` : ''}`)}
                  </button>
                ) : null}
                {isExpanded && extraMatches.length > 0 ? (
                  <div className="ah-sb-hit-sublist">
                    {extraMatches.map((match, idx) => {
                      const subSelected = activeSessionId === hit.sessionId
                        && Boolean(match.entryId)
                        && activeJumpEntryId === match.entryId;
                      const roleLabel = formatSearchRoleLabel(match.role, isEn);
                      return (
                        <button
                          key={`${hit.sessionId}:${match.entryId ?? idx}`}
                          type="button"
                          className={`ah-sb-hit-subcard${subSelected ? ' selected' : ''}`}
                          onClick={() => onSelectHit({
                            ...hit,
                            entryId: match.entryId,
                            role: match.role,
                            snippet: match.snippet,
                          })}
                        >
                          {roleLabel ? <span className="ah-sb-hit-role">{roleLabel}</span> : null}
                          <span className="ah-sb-hit-snippet">
                            {highlightMatch(trimSnippetAroundMatch(match.snippet, cleanQuery), cleanQuery)}
                          </span>
                        </button>
                      );
                    })}
                  </div>
                ) : null}
              </div>
            );
          })}

          {hasMore ? (
            <button
              type="button"
              className="ah-sb-more-btn ah-sb-hit-load-more"
              disabled={loadingMore}
              onClick={handleLoadMore}
            >
              {loadingMore
                ? (isEn ? 'Loading…' : '加载中…')
                : (isEn ? 'Load more' : '加载更多')}
            </button>
          ) : null}
        </div>
      ) : null}
    </section>
  );
});
