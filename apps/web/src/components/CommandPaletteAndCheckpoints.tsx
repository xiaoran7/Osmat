/**
 * Osmat v2.0.0 — CommandPaletteModal (Ctrl+K), CheckpointsModal & ProductToastViewport.
 * Built with native <dialog> (showModal + closedby="any" + returnValue reset + light-dismiss fallback).
 * Author: Tanner
 */
import {
  useEffect, useLayoutEffect, useMemo, useRef, useState,
  type KeyboardEvent as ReactKeyboardEvent,
} from 'react';
import '../i18n/registerModalMessages';
import { useI18n } from '../i18n/messages';
import {
  DEFAULT_HITS_PER_SESSION,
  DEFAULT_SESSION_SEARCH_LIMIT,
  formatSearchRoleLabel,
  resolveUpdatedAfterIso,
  resolveUpdatedAfterMs,
  searchProductSessions,
  supportsCrossSessionSearch,
  type SessionSearchHit,
  type SessionSearchRoleFilter,
  type SessionSearchTimeFilter,
} from '../state/sessionSearchClient';
import { SearchFilterBar } from './SearchFilterBar';
import type { AgentHubGlobalStore } from '../state/useAgentHubStore';
import { discoverySearchEntries, searchSyncedMessages, searchWorkstationBatch, unreadHistoryTargets } from '../lib/searchSyncedMessages';
import type { OsmatProductStore } from '../types/product';
import type { PrimaryStageId } from '../utils/experienceContinuity';
import type { ShortcutKeybindingsMap } from '../utils/shortcutKeybindings';
import { isMobilePlatformContext } from '../utils/tauriHostBridge';
import { isImeComposingEvent, useComboboxAria } from '../utils/useAccessibleOverlay';
import { useNativeModalDialog } from '../utils/useNativeModalDialog';
import { AgentHubBrandIcon } from './AgentHubBrandIcon';
import { SessionUnreadDot } from '../state/sessionReadState';
import {
  IconBranch, IconCpu, IconFolder, IconKeyboard,
  IconChat, IconClose, IconCompress, IconDownload, IconLayers, IconMonitor, IconMoon, IconPhone,
  IconPlus, IconRefresh, IconSliders, IconSpark, IconSun,
} from './Icons';
import { resolveOsmatTheme, type OsmatThemeMode } from './Primitives';
import { highlightMatch } from './TimelineToolGroupCard';
import {
  buildCommandPaletteItems,
  clampPaletteActiveIndex,
  filterPaletteEntries,
  MAX_LOCAL_SESSION_RESULTS,
  MAX_REMOTE_SESSION_RESULTS,
  PALETTE_GROUP_ORDER,
  type PaletteCapBucket,
  type PaletteEntry,
  type PaletteGroupKey,
} from './commandPaletteItems';

export {
  clampPaletteActiveIndex,
  filterPaletteEntries,
  MAX_LOCAL_SESSION_RESULTS,
  MAX_REMOTE_SESSION_RESULTS,
  PALETTE_GROUP_ORDER,
  type PaletteCapBucket,
  type PaletteEntry,
  type PaletteGroupKey,
};

type PaletteMessageSearchState = 'idle' | 'loading' | 'success' | 'error';

const CMDK_SEARCH_DEBOUNCE_MS = 200;
const PAGE_SIZE = 48;

export function CommandPaletteModal({
  store,
  localChatId,
  hasActiveChat,
  agentHub,
  isMobile = false,
  themeMode,
  keybindings,
  pinnedModelIds,
  onSwitchStage,
  onOpenAgentHubSidebar,
  onOpenSettingsUsage,
  onOpenSettingsRunner,
  onOpenRemoteSession,
  onFindRemote,
  onToggleQuickTheme,
  onOpenShortcuts,
  onOpenForkDialog,
}: {
  store: OsmatProductStore;
  localChatId?: string;
  hasActiveChat?: boolean;
  agentHub?: AgentHubGlobalStore;
  isMobile?: boolean;
  themeMode: OsmatThemeMode;
  keybindings?: ShortcutKeybindingsMap;
  pinnedModelIds?: readonly string[];
  onSwitchStage?: (next: PrimaryStageId, opts?: { clearRemote?: boolean }) => void;
  onOpenAgentHubSidebar?: () => void;
  onOpenSettingsUsage?: () => void;
  onOpenSettingsRunner?: () => void;
  onOpenRemoteSession?: (runnerId: string, hubSessionId: string) => void;
  onFindRemote?: (runnerId: string, hubSessionId: string, query: string, itemId?: string) => void;
  onToggleQuickTheme: () => void;
  onOpenShortcuts?: () => void;
  onOpenForkDialog?: (sessionId: string) => void;
}) {
  const { locale, t } = useI18n();
  const isEn = locale === 'en';
  const dialogRef = useRef<HTMLDialogElement | null>(null);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const closeRef = useRef<HTMLButtonElement | null>(null);
  const listRef = useRef<HTMLDivElement | null>(null);
  const lastCompEndRef = useRef<number | null>(null);

  const [query, setQuery] = useState(store.sessionSearchQuery ?? '');
  const [visibleCount, setVisibleCount] = useState(PAGE_SIZE);
  const [remoteHits, setRemoteHits] = useState<Awaited<ReturnType<typeof searchSyncedMessages>>>([]);
  const [workTargets, setWorkTargets] = useState<ReturnType<typeof unreadHistoryTargets>>([]);
  const [workSearch, setWorkSearch] = useState<'idle' | 'loading' | 'error'>('idle');
  const workRequest = useRef<AbortController | null>(null);
  const hubRef = useRef(agentHub);
  hubRef.current = agentHub;
  const [actionsOnly, setActionsOnly] = useState(false);
  const effectiveActionsOnly = isMobile && actionsOnly;
  const [roleFilter, setRoleFilter] = useState<SessionSearchRoleFilter>('all');
  const [timeFilter, setTimeFilter] = useState<SessionSearchTimeFilter>('all');
  const [expandedHitKeys, setExpandedHitKeys] = useState<ReadonlySet<string>>(() => new Set());
  const [activeIdx, setActiveIdx] = useState<number>(0);
  const [messageHits, setMessageHits] = useState<SessionSearchHit[]>([]);
  const [messageSearchState, setMessageSearchState] = useState<PaletteMessageSearchState>('idle');
  const [searchRetryNonce, setSearchRetryNonce] = useState<number>(0);
  const cleanQuery = query.trim();

  const toggleExpandHitKey = (key: string) => {
    setExpandedHitKeys((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  };

  useLayoutEffect(() => {
    if (closeRef.current) closeRef.current.autofocus = isMobile;
  }, [isMobile]);

  useNativeModalDialog(dialogRef, store.commandPaletteOpen, () => store.setCommandPaletteOpen(false), {
    resetReturnValue: true,
  });

  useEffect(() => {
    if (!store.commandPaletteOpen) return;
    setQuery(store.sessionSearchQuery ?? '');
    setRoleFilter('all');
    setTimeFilter('all');
    setExpandedHitKeys(new Set());
    setActionsOnly(false);
    setActiveIdx(0);
  }, [store.commandPaletteOpen]);

  useEffect(() => {
    if (!isMobile) setActionsOnly(false);
  }, [isMobile]);

  useEffect(() => {
    setRemoteHits([]);
    setWorkTargets([]);
    setWorkSearch('idle');
    setMessageHits([]);
    setExpandedHitKeys(new Set());
    const local = supportsCrossSessionSearch(store.connectionMode);
    if (effectiveActionsOnly || !store.commandPaletteOpen || cleanQuery.length < 2 || (!local && !hubRef.current)) {
      setMessageSearchState('idle');
      return;
    }
    setMessageSearchState('loading');
    const ctrl = new AbortController();
    const { signal } = ctrl;
    const updatedAfter = resolveUpdatedAfterIso(timeFilter);
    const updatedAfterMs = resolveUpdatedAfterMs(timeFilter);
    const timer = window.setTimeout(async () => {
      const hub = hubRef.current;
      const [localResult, remoteResult] = await Promise.allSettled([
        local ? searchProductSessions({
          query: cleanQuery,
          limit: DEFAULT_SESSION_SEARCH_LIMIT,
          offset: 0,
          role: roleFilter,
          updatedAfter,
          hitsPerSession: DEFAULT_HITS_PER_SESSION,
          connectionMode: store.connectionMode,
          signal,
        }).then(result => {
          if (!signal.aborted && result.ok) setMessageHits(result.hits);
          return result.ok;
        }) : true,
        hub && searchSyncedMessages(hub, cleanQuery, signal, {
          role: roleFilter,
          updatedAfterMs,
          hitsPerSession: DEFAULT_HITS_PER_SESSION,
        }).then(hits => {
          if (signal.aborted) return;
          setRemoteHits(hits);
          const found = new Set(hits.map(hit => hit.session));
          setWorkTargets(unreadHistoryTargets(hub, updatedAfterMs).filter(session => !found.has(session)));
        }),
      ]);
      if (signal.aborted) return;
      const failed = localResult.status === 'rejected' || !localResult.value || remoteResult.status === 'rejected';
      setMessageSearchState(failed ? 'error' : 'success');
    }, CMDK_SEARCH_DEBOUNCE_MS);
    return () => {
      window.clearTimeout(timer);
      ctrl.abort();
      workRequest.current?.abort();
      workRequest.current = null;
    };
  }, [cleanQuery, store.commandPaletteOpen, store.connectionMode, agentHub?.endpointKey, agentHub?.draftScope?.account, searchRetryNonce, effectiveActionsOnly, roleFilter, timeFilter]);

  const searchWorkstation = async () => {
    if (workRequest.current) {
      workRequest.current.abort();
      workRequest.current = null;
      setWorkSearch('idle');
      return;
    }
    const hub = hubRef.current;
    if (!hub) return;
    const request = new AbortController();
    workRequest.current = request;
    setWorkSearch('loading');
    try {
      const signal = AbortSignal.any([request.signal, AbortSignal.timeout(30_000)]);
      const result = await searchWorkstationBatch(hub, workTargets, cleanQuery, signal, () => hubRef.current, {
        role: roleFilter, updatedAfterMs: resolveUpdatedAfterMs(timeFilter), hitsPerSession: DEFAULT_HITS_PER_SESSION,
      });
      if (request.signal.aborted) return;
      setRemoteHits(previous => [...previous, ...result.hits]);
      setWorkTargets(workTargets.slice(result.checked));
      setWorkSearch(result.checked < Math.min(workTargets.length, 5) ? 'error' : 'idle');
    } catch {
      if (!request.signal.aborted) setWorkSearch('error');
    } finally {
      if (workRequest.current === request) workRequest.current = null;
    }
  };

  const handleQueryChange = (nextQuery: string) => {
    const nextClean = nextQuery.trim();
    setQuery(nextQuery);
    if (nextClean === cleanQuery) return;
    setRemoteHits([]);
    setMessageHits([]);
    if (!effectiveActionsOnly && store.commandPaletteOpen && nextClean.length >= 2 && supportsCrossSessionSearch(store.connectionMode)) {
      setMessageSearchState('loading');
    } else {
      setMessageSearchState('idle');
    }
  };

  const handleRetryMessageSearch = () => {
    setMessageSearchState('loading');
    setSearchRetryNonce((n) => n + 1);
  };

  const resolvedTheme = resolveOsmatTheme(themeMode);
  const isPlatformGateway = store.connectionMode === 'platform-gateway';
  const showMobileOnly = !isPlatformGateway && isMobilePlatformContext(store.hostCapabilities.platform, store.connectionMode, isMobile);

  const groupLabels = useMemo<Record<PaletteGroupKey, string>>(
    () => ({
      remote: isPlatformGateway ? t.cmdkGroupWorkstation : t.cmdkGroupAgentHub,
      pages: t.cmdkGroupPages,
      actions: t.cmdkGroupActions,
      models: t.cmdkGroupModels,
      workspaces: t.cmdkGroupWorkspaces,
      sessions: t.cmdkGroupSessions,
      messages: t.cmdkGroupMessages,
      skills: t.cmdkGroupSkills,
    }),
    [isPlatformGateway, t],
  );

  const allItems = useMemo<PaletteEntry[]>(
    () =>
      buildCommandPaletteItems({
        store,
        localChatId,
        hasActiveChat,
        agentHub,
        resolvedTheme,
        isPlatformGateway,
        showMobileOnly,
        isEn,
        t,
        keybindings,
        pinnedModelIds,
        onClose: () => dialogRef.current?.close(),
        onSwitchStage,
        onOpenAgentHubSidebar,
        onOpenSettingsUsage,
        onOpenSettingsRunner,
        onOpenRemoteSession,
        onToggleQuickTheme,
        onOpenShortcuts,
        onOpenForkDialog,
      }),
    [
      store,
      localChatId,
      hasActiveChat,
      agentHub,
      resolvedTheme,
      isPlatformGateway,
      showMobileOnly,
      isEn,
      t,
      keybindings,
      pinnedModelIds,
      onOpenAgentHubSidebar,
      onOpenSettingsUsage,
      onOpenSettingsRunner,
      onOpenRemoteSession,
      onToggleQuickTheme,
      onOpenShortcuts,
      onOpenForkDialog,
      onSwitchStage,
    ],
  );

  const messageEntries = useMemo<PaletteEntry[]>(() => {
    const clean = query.trim();
    if (clean.length < 2 || messageHits.length === 0) return [];
    const close = () => dialogRef.current?.close();
    const openLocalHit = (sessionId: string, entryId?: string) => {
      close();
      onSwitchStage?.('local', { clearRemote: true });
      store.setActivePage('chat');
      if (store.jumpToSessionEntry) void store.jumpToSessionEntry(sessionId, entryId, clean);
      else store.selectSession(sessionId);
    };
    const entries: PaletteEntry[] = [];
    for (const hit of messageHits) {
      const expandKey = `local:${hit.sessionId}`;
      const extraMatches = hit.matches && hit.matches.length > 1 ? hit.matches.slice(1) : [];
      const totalMatches = Math.max(hit.matchCount ?? 1, hit.matches?.length ?? 1);
      const isExpanded = expandedHitKeys.has(expandKey);
      const titleText = hit.title.trim() || t.newChatTitle;
      entries.push({
        id: `msg-${hit.sessionId}-${hit.entryId ?? 'title'}`,
        group: 'messages',
        agent: 'osmat',
        sessionKey: hit.sessionId,
        label: titleText,
        snippet: hit.snippet,
        roleTag: formatSearchRoleLabel(hit.role, isEn) || undefined,
        ...(extraMatches.length > 0 ? { matchCount: totalMatches, expandKey, expanded: isExpanded } : {}),
        keywords: `${hit.title} ${hit.snippet}`,
        run: () => openLocalHit(hit.sessionId, hit.entryId),
      });
      if (isExpanded && extraMatches.length > 0) {
        extraMatches.forEach((match, idx) => {
          entries.push({
            id: `msg-${hit.sessionId}-sub-${match.entryId ?? idx}`,
            group: 'messages',
            agent: 'osmat',
            sessionKey: hit.sessionId,
            label: titleText,
            snippet: match.snippet,
            roleTag: formatSearchRoleLabel(match.role, isEn) || undefined,
            isSubHit: true,
            keywords: `${hit.title} ${match.snippet}`,
            run: () => openLocalHit(hit.sessionId, match.entryId),
          });
        });
      }
    }
    return entries;
  }, [expandedHitKeys, isEn, messageHits, onSwitchStage, query, store, t.newChatTitle]);

  const discovered = useMemo(() => agentHub && onOpenRemoteSession
    ? discoverySearchEntries(agentHub, (runner, candidate) => {
      dialogRef.current?.close();
      void agentHub.resumeCandidate(runner, candidate, { onOptimisticOpen: onOpenRemoteSession });
    }) : [], [agentHub?.runners, agentHub?.sessions, agentHub?.resumeCandidate, onOpenRemoteSession]);
  const filtered = useMemo(() => {
    const matches = filterPaletteEntries([...allItems, ...discovered], query, !isMobile && !cleanQuery);
    if (!isMobile && !cleanQuery) return matches;
    const commands = matches.filter(item => !item.capBucket);
    if (effectiveActionsOnly) return commands;
    const titles = matches.filter(item => item.capBucket).map(item => ({ ...item, group: 'sessions' as const }));
    const snippets: PaletteEntry[] = [];
    for (const remoteHit of remoteHits) {
      const { session, snippet } = remoteHit;
      const expandKey = `remote:${session.runnerId}::${session.hubSessionId}`;
      const extraMatches = remoteHit.matches && remoteHit.matches.length > 1 ? remoteHit.matches.slice(1) : [];
      const totalMatches = Math.max(remoteHit.matchCount ?? 1, remoteHit.matches?.length ?? 1);
      const isExpanded = expandedHitKeys.has(expandKey);
      const openRemote = (itemId?: string) => {
        dialogRef.current?.close();
        onFindRemote?.(session.runnerId, session.hubSessionId, cleanQuery, itemId);
      };
      snippets.push({
        id: `hit-${session.runnerId}-${session.hubSessionId}`,
        group: 'messages',
        label: session.title,
        snippet,
        roleTag: formatSearchRoleLabel(remoteHit.role, isEn) || undefined,
        ...(extraMatches.length > 0 ? { matchCount: totalMatches, expandKey, expanded: isExpanded } : {}),
        agent: session.agent,
        sessionKey: `ah:${session.runnerId}::${session.hubSessionId}`,
        keywords: '',
        run: () => openRemote(remoteHit.matches?.[0]?.itemId),
      });
      if (isExpanded && extraMatches.length > 0) {
        extraMatches.forEach((match, idx) => {
          snippets.push({
            id: `hit-${session.runnerId}-${session.hubSessionId}-sub-${match.itemId || idx}`,
            group: 'messages',
            label: session.title,
            snippet: match.snippet,
            roleTag: formatSearchRoleLabel(match.role, isEn) || undefined,
            isSubHit: true,
            agent: session.agent,
            sessionKey: `ah:${session.runnerId}::${session.hubSessionId}`,
            keywords: '',
            run: () => openRemote(match.itemId),
          });
        });
      }
    }
    const results = [...titles, ...messageEntries, ...snippets];
    if (isMobile) return cleanQuery ? results : titles.sort((left, right) => (right.updated ?? 0) - (left.updated ?? 0));
    return [...results, ...commands];
  }, [allItems, discovered, query, cleanQuery, messageEntries, remoteHits, expandedHitKeys, isEn, effectiveActionsOnly, isMobile, onFindRemote]);

  const safeActiveIdx = clampPaletteActiveIndex(activeIdx, filtered.length);

  const combobox = useComboboxAria({
    open: store.commandPaletteOpen && filtered.length > 0,
    activeIndex: safeActiveIdx,
    itemCount: filtered.length,
  });

  const renderCount = Math.min(filtered.length, Math.max(visibleCount, safeActiveIdx + 1));
  const groupedFiltered = useMemo(() => {
    const groups: Array<{ key: PaletteGroupKey; labelId: string; items: Array<{ item: PaletteEntry; idx: number }> }> = [];
    for (let idx = 0; idx < renderCount; idx += 1) {
      const item = filtered[idx]!;
      const last = groups[groups.length - 1];
      if (last && last.key === item.group) {
        last.items.push({ item, idx });
      } else {
        groups.push({ key: item.group, labelId: `${combobox.listboxId}-grp-${item.group}-${groups.length}`, items: [{ item, idx }] });
      }
    }
    return groups;
  }, [filtered, combobox.listboxId, renderCount]);

  useLayoutEffect(() => {
    setActiveIdx(0);
    setVisibleCount(PAGE_SIZE);
    if (listRef.current) listRef.current.scrollTop = 0;
  }, [query, effectiveActionsOnly]);

  useEffect(() => {
    if (activeIdx !== 0 && (filtered.length === 0 || activeIdx >= filtered.length || activeIdx < 0)) {
      setActiveIdx(0);
    }
  }, [filtered.length, activeIdx]);

  useLayoutEffect(() => {
    if (safeActiveIdx < 0) return;
    listRef.current?.querySelector<HTMLElement>(`[data-cmdk-idx="${safeActiveIdx}"]`)?.scrollIntoView({ block: 'nearest' });
  }, [safeActiveIdx]);

  const handleInputKeyDown = (e: ReactKeyboardEvent<HTMLInputElement>) => {
    if (isImeComposingEvent(e)) return;
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      if (filtered.length > 0) setActiveIdx((p) => (clampPaletteActiveIndex(p, filtered.length) + 1) % filtered.length);
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      if (filtered.length > 0) setActiveIdx((p) => (clampPaletteActiveIndex(p, filtered.length) - 1 + filtered.length) % filtered.length);
    } else if (e.key === 'Enter') {
      e.preventDefault();
      if (lastCompEndRef.current !== null && Math.abs(e.timeStamp - lastCompEndRef.current) < 50) return;
      if (safeActiveIdx >= 0) filtered[safeActiveIdx]?.run();
    }
  };

  return (
    <dialog ref={dialogRef} className="v2-dialog cmdk-dialog" aria-labelledby="osmat-cmdk-title" {...({ closedby: 'any' } as Record<string, string>)}>
      <h2 id="osmat-cmdk-title" className="visually-hidden">{t.cmdkTitle}</h2>
      <div className="cmdk-search-row">
        <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" style={{ color: 'var(--remote-muted)' }}>
          <circle cx="11" cy="11" r="7.5" /><line x1="20" y1="20" x2="16.35" y2="16.35" />
        </svg>
        <input
          ref={inputRef}
          type="search"
          autoFocus={!isMobile}
          placeholder={effectiveActionsOnly ? (isEn ? 'Actions, pages and models' : '操作、页面和模型') : t.cmdkPlaceholder}
          aria-label={t.cmdkSearchAria}
          {...combobox.comboboxProps}
          value={query}
          onChange={(e) => handleQueryChange(e.target.value)}
          onCompositionEnd={(e) => { lastCompEndRef.current = e.timeStamp; }}
          onKeyDown={handleInputKeyDown}
        />
        {query.length > 0 ? (
          <button
            type="button"
            className="remote-search-clear cmdk-search-clear"
            aria-label={t.cmdkClearSearchAria}
            onClick={() => {
              handleQueryChange('');
              inputRef.current?.focus({ preventScroll: true });
            }}
          >
            <IconClose size={12} />
          </button>
        ) : null}
        <button ref={closeRef} type="button" className="remote-modal-close" aria-label={t.cmdkCloseAria} onClick={() => dialogRef.current?.close()}>
          <IconClose size={15} />
        </button>
      </div>

      {isMobile && <div className="cmdk-modes">
        <button type="button" aria-pressed={!effectiveActionsOnly} onClick={() => setActionsOnly(false)}>{isEn ? 'Chats' : '会话'}</button>
        <button type="button" aria-pressed={effectiveActionsOnly} onClick={() => setActionsOnly(true)}>{isEn ? 'Actions' : '操作'}</button>
      </div>}
      {!effectiveActionsOnly && cleanQuery.length >= 2 && (supportsCrossSessionSearch(store.connectionMode) || Boolean(agentHub)) ? (
        <div className="cmdk-filter-bar-wrap">
          <SearchFilterBar
            role={roleFilter}
            time={timeFilter}
            onRoleChange={setRoleFilter}
            onTimeChange={setTimeFilter}
            isEn={isEn}
          />
        </div>
      ) : null}
      {filtered.length > 0 ? (
        <>
          <div ref={listRef} id={combobox.listboxId} className="cmdk-list" role="listbox" aria-label={t.cmdkResultsAria}
            onScroll={({ currentTarget: list }) => {
              if (renderCount < filtered.length && list.scrollHeight - list.scrollTop - list.clientHeight < 320) {
                setVisibleCount(renderCount + PAGE_SIZE);
              }
            }}>
            {groupedFiltered.map((group) => (
              <div key={group.labelId} role="group" aria-labelledby={group.labelId} style={{ display: 'flex', flexDirection: 'column', gap: 2 }}>
                <div id={group.labelId} className="cmdk-group-label" role="presentation">
                  {isMobile && !cleanQuery && group.key === 'sessions' ? (isEn ? 'Recent chats' : '最近会话') : groupLabels[group.key]}
                </div>
                {group.items.map(({ item, idx }) => {
                  const optionButton = (
                    <button
                      key={item.expandKey ? undefined : item.id}
                      {...combobox.getOptionProps(idx, { selected: idx === safeActiveIdx })}
                      aria-posinset={idx + 1}
                      aria-setsize={filtered.length}
                      data-cmdk-idx={idx}
                      className={`cmdk-item${item.snippet ? ' cmdk-item-with-snippet' : ''}${item.isSubHit ? ' cmdk-item-subhit' : ''}`}
                      data-active={idx === safeActiveIdx ? 'true' : 'false'}
                      onPointerEnter={event => { if (event.pointerType === 'mouse') setActiveIdx(idx); }}
                      onClick={item.run}
                    >
                      <span style={{ display: 'inline-flex', alignItems: item.snippet ? 'flex-start' : 'center', gap: 8, minWidth: 0, flex: 1 }}>
                        {item.isSubHit ? null
                        : item.agent ? <AgentHubBrandIcon agent={item.agent} size={18} />
                        : item.group === 'remote' || item.capBucket === 'remoteSessions' ? <IconMonitor size={16} />
                        : item.group === 'models' ? <IconCpu size={14} />
                        : item.group === 'workspaces' ? <IconFolder size={14} />
                        : item.group === 'messages' || item.group === 'sessions' ? <IconChat size={16} />
                        : item.group === 'pages' ? (
                          item.id === 'nav-prompts' ? <IconSpark size={14} /> : item.id === 'nav-devices' ? <IconPhone size={14} /> : <IconChat size={14} />
                        ) : item.group === 'skills' ? <IconSpark size={14} />
                        : item.id === 'act-theme' ? (resolvedTheme === 'dark' ? <IconSun size={14} /> : <IconMoon size={14} />)
                        : item.id === 'act-settings' ? <IconSliders size={14} />
                        : item.id === 'act-shortcuts' ? <IconKeyboard size={14} />
                        : item.id === 'act-refresh' ? <IconRefresh size={14} />
                        : item.id === 'act-export' ? <IconDownload size={14} />
                        : item.id === 'act-checkpoints' ? <IconLayers size={14} />
                        : item.id === 'act-fork' ? <IconBranch size={14} />
                        : item.id === 'act-compact-context' ? <IconCompress size={14} />
                        : <IconPlus size={14} />}
                        {item.snippet ? (
                          <span className="cmdk-item-text-col">
                            {!item.isSubHit ? <span className="cmdk-item-title">{item.label}</span> : null}
                            <span className="cmdk-item-snippet">
                              {item.roleTag ? <span className="ah-sb-hit-role">{item.roleTag}</span> : null}
                              {highlightMatch(item.snippet, query)}
                            </span>
                          </span>
                        ) : (
                          <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{item.label}</span>
                        )}
                      </span>
                      {item.sessionKey && !item.isSubHit && <SessionUnreadDot sessionKey={item.sessionKey} isEn={isEn} />}
                      {item.badge && (!isMobile || item.capBucket) ? <span className="pill tabular">{item.badge}</span> : null}
                    </button>
                  );
                  if (!item.expandKey || !item.matchCount || item.matchCount <= 1) return optionButton;
                  const expandKey = item.expandKey;
                  return (
                    <div key={item.id} className="cmdk-hit-row">
                      {optionButton}
                      <button
                        type="button"
                        className="cmdk-hit-expand tabular"
                        aria-expanded={Boolean(item.expanded)}
                        onClick={() => toggleExpandHitKey(expandKey)}
                      >
                        {item.expanded
                          ? (isEn ? 'Hide' : '收起')
                          : `+${item.matchCount - 1}`}
                      </button>
                    </div>
                  );
                })}
              </div>
            ))}
          </div>
          {messageSearchState === 'loading' ? (
            <div className="cmdk-search-footer" role="status">
              <span className="remote-session-shimmer-label">{t.cmdkSearchLoading}</span>
            </div>
          ) : messageSearchState === 'error' ? (
            <div className="cmdk-search-footer cmdk-search-footer-error" role="status">
              <span>{t.cmdkSearchError}</span>
              <button type="button" className="btn btn-compact btn-subtle cmdk-search-retry" onClick={handleRetryMessageSearch}>
                {t.cmdkSearchRetry}
              </button>
            </div>
          ) : null}
        </>
      ) : (
        <div className="cmdk-list">
          {messageSearchState === 'loading' ? (
            <div className="cmdk-search-status" role="status">
              <span className="remote-session-shimmer-label">{t.cmdkSearchLoading}</span>
            </div>
          ) : messageSearchState === 'error' ? (
            <div className="cmdk-search-status" role="status">
              <span className="cmdk-search-error-text">{t.cmdkSearchError}</span>
              <button type="button" className="btn btn-compact btn-subtle cmdk-search-retry" onClick={handleRetryMessageSearch}>
                {t.cmdkSearchRetry}
              </button>
            </div>
          ) : (
            <div className="muted-text cmdk-search-status" role="status">
              {cleanQuery ? t.cmdkEmptyResult(query) : isEn ? 'No recent chats' : '暂无最近会话'}
            </div>
          )}
        </div>
      )}
      {workTargets.length > 0 && !effectiveActionsOnly && cleanQuery.length >= 2 && onFindRemote && (
        <button type="button" className="cmdk-filter" onClick={() => void searchWorkstation()}>
          {workSearch === 'loading' ? (isEn ? 'Stop searching' : '停止搜索')
            : workSearch === 'error' ? (isEn ? 'Workstation unavailable · Retry' : '工作站读取失败，点击重试')
            : isEn ? `Search ${Math.min(5, workTargets.length)} more workstation chats` : `继续搜索 ${Math.min(5, workTargets.length)} 条工作站会话`}
        </button>
      )}
      {cleanQuery && !effectiveActionsOnly && <button type="button" className="cmdk-filter" onClick={() => {
        store.setSessionSearchQuery(cleanQuery);
        dialogRef.current?.close();
        onOpenAgentHubSidebar?.();
      }}>{isEn ? 'Filter sidebar by this search' : '用此关键词筛选侧栏'}</button>}
    </dialog>
  );
}

export { CheckpointsModal } from './CheckpointsModal';
export { ProductToastViewport } from './ProductToastViewport';
