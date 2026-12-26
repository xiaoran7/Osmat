/**
 * Osmat — Sidebar Cross-Session Message Search Hits (`SidebarSearchHits.tsx`).
 * Extracted from `SidebarAgentHubPanel.tsx` to keep every file well below the 800-line limit.
 * Author: Tanner
 */
import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { ConnectionRuntimeMode } from '../types/product';
import {
  DEFAULT_SESSION_SEARCH_LIMIT,
  dedupeAndAppendSearchHits,
  searchProductSessions,
  supportsCrossSessionSearch,
  type SessionSearchHit,
} from '../state/sessionSearchClient';
import { highlightMatch } from './TimelineToolGroupCard';

const SEARCH_DEBOUNCE_MS = 200;
const SNIPPET_LEAD_CONTEXT = 36;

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
  scopeHint,
  isEn,
  onSelectHit,
}: SidebarSearchHitsProps) {
  const cleanQuery = query.trim();
  const enabled = Boolean(cleanQuery)
    && supportsCrossSessionSearch(connectionMode)
    && (allowedSessionIds === undefined || allowedSessionIds.size > 0);

  const [hits, setHits] = useState<SessionSearchHit[]>([]);
  const [loading, setLoading] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const [hasMore, setHasMore] = useState(false);
  const [offset, setOffset] = useState(0);
  const [settledQuery, setSettledQuery] = useState('');
  const isSettled = enabled && !loading && settledQuery === cleanQuery;

  const loadMoreAbortRef = useRef<AbortController | null>(null);

  useEffect(() => {
    loadMoreAbortRef.current?.abort();
    loadMoreAbortRef.current = null;
    if (!enabled) {
      setHits([]);
      setLoading(false);
      setLoadingMore(false);
      setHasMore(false);
      setOffset(0);
      setSettledQuery('');
      return;
    }

    const ctrl = new AbortController();
    setLoading(true);
    setLoadingMore(false);
    const timer = window.setTimeout(() => {
      void searchProductSessions({
        query: cleanQuery,
        limit: DEFAULT_SESSION_SEARCH_LIMIT,
        offset: 0,
        connectionMode,
        signal: ctrl.signal,
      }).then((res) => {
        if (ctrl.signal.aborted || res.aborted) return;
        setLoading(false);
        setSettledQuery(cleanQuery);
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
  }, [cleanQuery, connectionMode, enabled]);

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
  }, [cleanQuery, connectionMode, isSettled, hasMore, loadingMore, offset]);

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
            return (
              <button
                key={key}
                type="button"
                className={`ah-sb-hit-card${isSelected ? ' selected' : ''}`}
                onClick={() => onSelectHit(hit)}
              >
                <div className="ah-sb-hit-head">
                  <span className="ah-sb-hit-title">{titleText}</span>
                  {timeLabel ? <span className="ah-sb-hit-time tabular">{timeLabel}</span> : null}
                </div>
                {hit.snippet ? (
                  <p className="ah-sb-hit-snippet">{highlightMatch(trimSnippetAroundMatch(hit.snippet, cleanQuery), cleanQuery)}</p>
                ) : null}
              </button>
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
