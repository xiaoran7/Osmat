/**
 * Osmat v2.0.0 — CommandPaletteModal (Ctrl+K), CheckpointsModal & ProductToastViewport.
 * Built with native <dialog> (showModal + closedby="any" + returnValue reset + light-dismiss fallback).
 * Author: Tanner
 */
import {
  useEffect, useLayoutEffect, useMemo, useRef, useState,
  type KeyboardEvent as ReactKeyboardEvent, type RefObject,
} from 'react';
import { getAgentBrandMeta } from '../lib/agenthubSessionTree';
import type { AgentHubGlobalStore } from '../state/useAgentHubStore';
import type { OsmatProductStore } from '../types/product';
import type { PrimaryStageId } from '../utils/experienceContinuity';
import { isMobilePlatformContext } from '../utils/tauriHostBridge';
import {
  IconChat, IconClose, IconDownload, IconLayers, IconMonitor, IconMoon, IconPhone,
  IconPlus, IconRefresh, IconSliders, IconSpark, IconSun, IconTerminal,
} from './Icons';
import { resolveOsmatTheme, type OsmatThemeMode } from './Primitives';

function useSyncedModalDialog(
  dialogRef: RefObject<HTMLDialogElement | null>,
  open: boolean,
  onClose: () => void
) {
  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    if (open && !dialog.open) dialog.showModal();
    else if (!open && dialog.open) dialog.close();
  }, [dialogRef, open]);

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    const handleClose = () => { dialog.returnValue = ''; onClose(); };
    dialog.addEventListener('close', handleClose);

    let pressedOutside = false;
    const isOutside = (e: PointerEvent) => {
      const r = dialog.getBoundingClientRect();
      return e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom;
    };
    let onDown: ((e: PointerEvent) => void) | undefined;
    let onUp: ((e: PointerEvent) => void) | undefined;
    if (typeof HTMLDialogElement !== 'undefined' && !('closedBy' in HTMLDialogElement.prototype)) {
      onDown = (e: PointerEvent) => { pressedOutside = e.target === dialog && isOutside(e); };
      onUp = (e: PointerEvent) => { if (pressedOutside && isOutside(e)) dialog.close(); pressedOutside = false; };
      dialog.addEventListener('pointerdown', onDown);
      dialog.addEventListener('pointerup', onUp);
    }

    return () => {
      dialog.removeEventListener('close', handleClose);
      if (onDown) dialog.removeEventListener('pointerdown', onDown);
      if (onUp) dialog.removeEventListener('pointerup', onUp);
    };
  }, [dialogRef, onClose]);
}

interface PaletteEntry {
  id: string;
  group: 'AgentHub' | '工作站' | '页面' | '操作' | '会话' | '技能';
  label: string;
  badge?: string;
  keywords: string;
  run: () => void;
}

export function CommandPaletteModal({
  store,
  localChatId,
  agentHub,
  isMobile = false,
  themeMode,
  onSwitchStage,
  onOpenAgentHubSidebar,
  onOpenSettingsUsage,
  onOpenSettingsRunner,
  onOpenRemoteSession,
  onToggleQuickTheme,
}: {
  store: OsmatProductStore;
  localChatId?: string;
  agentHub?: AgentHubGlobalStore;
  isMobile?: boolean;
  themeMode: OsmatThemeMode;
  onSwitchStage?: (next: PrimaryStageId, opts?: { clearRemote?: boolean }) => void;
  onOpenAgentHubSidebar?: () => void;
  onOpenSettingsUsage?: () => void;
  onOpenSettingsRunner?: () => void;
  onOpenRemoteSession?: (runnerId: string, hubSessionId: string) => void;
  onToggleQuickTheme: () => void;
}) {
  const dialogRef = useRef<HTMLDialogElement | null>(null);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const listRef = useRef<HTMLDivElement | null>(null);
  const lastCompEndRef = useRef<number | null>(null);

  const [query, setQuery] = useState<string>('');
  const [activeIdx, setActiveIdx] = useState<number>(0);

  useSyncedModalDialog(dialogRef, store.commandPaletteOpen, () => store.setCommandPaletteOpen(false));

  useEffect(() => {
    if (!store.commandPaletteOpen) return;
    setQuery('');
    setActiveIdx(0);
    window.requestAnimationFrame(() => inputRef.current?.focus());
  }, [store.commandPaletteOpen]);

  const resolvedTheme = resolveOsmatTheme(themeMode);
  const isPlatformGateway = store.connectionMode === 'platform-gateway';
  const showMobileOnly = !isPlatformGateway && isMobilePlatformContext(store.hostCapabilities.platform, store.connectionMode, isMobile);
  const remoteGroup = isPlatformGateway ? '工作站' : 'AgentHub';

  const allItems = useMemo<PaletteEntry[]>(() => {
    const close = () => dialogRef.current?.close();
    const list: PaletteEntry[] = [
      ...(onOpenAgentHubSidebar
        ? ([
            {
              id: 'ah-sidebar',
              group: '会话',
              label: '打开全部对话',
              badge: 'Alt+1',
              keywords: 'agenthub workstation runner remote pc 工作站 电脑 远端 列表',
              run: () => { close(); onOpenAgentHubSidebar(); },
            },
          ] as PaletteEntry[])
        : []),
      ...(onOpenSettingsUsage
        ? ([
            {
              id: 'ah-insights',
              group: remoteGroup,
              label: '查看多机用量统计与能力洞察（设置）',
              keywords: 'agenthub osmat insights usage token cost heatmap mcp skills hooks 用量 统计 洞察',
              run: () => { close(); onOpenSettingsUsage(); },
            },
          ] as PaletteEntry[])
        : []),
      ...(onOpenSettingsRunner && !showMobileOnly && !isPlatformGateway
        ? ([
            {
              id: 'ah-runner',
              group: remoteGroup,
              label: '管理本机 osmat-runner 执行器状态（设置）',
              keywords: 'agenthub osmat runner sidecar desktop local start stop 本机 托管 启动 执行器',
              run: () => { close(); onOpenSettingsRunner(); },
            },
          ] as PaletteEntry[])
        : []),
      ...(agentHub && onOpenRemoteSession
        ? agentHub.sessions.slice(0, 8).map((sess): PaletteEntry => {
            const runnerName = agentHub.runners.find((r) => r.id === sess.runnerId)?.deviceName || '';
            return {
              id: `ah-sess-${sess.runnerId}-${sess.hubSessionId}`,
              group: remoteGroup,
              label: `远端会话：${sess.title}`,
              badge: getAgentBrandMeta(sess.agent).label,
              keywords: `agenthub osmat remote ${sess.title} ${runnerName} ${sess.runnerId} ${sess.agent} ${sess.workspacePath}`,
              run: () => { close(); onOpenRemoteSession(sess.runnerId, sess.hubSessionId); },
            };
          })
        : []),
      {
        id: 'nav-overview', group: '页面',
        label: isPlatformGateway ? '打开右侧概览栏 (文件 / 变更 / 工作站远控)' : showMobileOnly ? '打开右侧概览栏 (变更 / 文件 / 电脑与设备)' : '打开右侧概览栏 (文件 / 变更 / 技能与记忆)',
        badge: 'Ctrl+I', keywords: 'overview sidebar 概览 侧栏 右侧',
        run: () => { close(); store.openContextSidebar('overview'); },
      },
      ...(!isPlatformGateway
        ? ([
            {
              id: 'nav-prompts', group: '页面', label: '在侧栏打开：技能与长期记忆',
              badge: `${store.skills.filter((s) => s.enabled).length} 技能`, keywords: 'prompt skill memory 技能 记忆',
              run: () => { close(); store.openContextSidebar('prompts'); },
            },
          ] as PaletteEntry[])
        : []),
      ...(showMobileOnly
        ? ([
            {
              id: 'nav-devices', group: '页面', label: '在侧栏打开：电脑工作站与设备协同 (AgentHub)',
              keywords: 'device phone screen desktop agenthub runner workstation 设备 手机 控屏 桌面 工作站',
              run: () => { close(); store.openContextSidebar('devices'); },
            },
          ] as PaletteEntry[])
        : []),
      {
        id: 'act-welcome', group: '操作', label: '新建空白对话（直接聚焦输入框）', keywords: 'new chat welcome 新建 对话',
        run: () => { close(); onSwitchStage?.('local', { clearRemote: true }); store.openWelcome(); },
      },
      ...(!isPlatformGateway
        ? ([
            {
              id: 'act-tier-pi', group: '操作', label: '切换为：强模型 · Pi 极简分层', keywords: 'strong pi tier 强模型 极简',
              run: () => { close(); store.setStrengthProfile('strong-pi'); },
            },
            {
              id: 'act-tier-omo', group: '操作', label: '切换为：弱模型 · OMO 护栏分层', keywords: 'weak omo tier 弱模型 护栏',
              run: () => { close(); store.setStrengthProfile('weak-omo'); },
            },
            {
              id: 'act-checkpoints', group: '操作', label: '查看文件检查点与一键回滚',
              badge: `${store.checkpoints.length}`, keywords: 'checkpoint diff rollback 检查点 回滚 补丁',
              run: () => { close(); store.setCheckpointsModalOpen(true); },
            },
          ] as PaletteEntry[])
        : []),
      {
        id: 'act-theme', group: '操作', label: `切换明暗主题（当前：${resolvedTheme === 'dark' ? '深色' : '浅色'}）`,
        keywords: 'theme dark light 主题 深色 浅色 外观',
        run: () => { close(); onToggleQuickTheme(); },
      },
      {
        id: 'act-refresh', group: '操作', label: isPlatformGateway ? '刷新工作站与会话状态' : '重新同步控制面与端侧状态', keywords: 'refresh sync bootstrap 刷新 同步 重连',
        run: () => { close(); void (isPlatformGateway && agentHub ? agentHub.refreshSnapshot({ forceHello: true }) : store.refreshBootstrap()); },
      },
      {
        id: 'act-settings', group: '操作', label: '打开系统与网关设置', keywords: 'settings api key magpie 设置 网关',
        run: () => { close(); store.setSettingsOpen(true); },
      },
    ];

    if (localChatId) {
      list.push({
        id: 'act-find', group: '操作', label: '在当前对话中搜索关键词', badge: 'Ctrl+F', keywords: 'find search 查找 搜索',
        run: () => { close(); store.setFindInChatOpen(true); },
      });
      list.push({
        id: 'act-export', group: '操作', label: '导出当前会话为 Markdown (.md)', keywords: 'export markdown md 导出',
        run: () => { close(); void store.exportSessionMarkdown(localChatId); },
      });
    }

    for (const sess of store.sessions.slice(0, 15)) {
      list.push({
        id: `sess-${sess.sessionId}`, group: '会话', label: sess.title,
        badge: sess.archived ? '已归档' : sess.pinned ? '已置顶' : (sess.modelId.split('/').pop() ?? ''),
        keywords: `${sess.title} ${sess.modelId} 会话`,
        run: () => { close(); onSwitchStage?.('local', { clearRemote: true }); store.selectSession(sess.sessionId); store.setActivePage('chat'); },
      });
    }

    for (const sk of store.skills) {
      list.push({
        id: `skill-${sk.id}`, group: '技能', label: `${sk.enabled ? '停用技能' : '启用技能'}：${sk.name}`,
        badge: sk.enabled ? '已启用' : '已停用', keywords: `${sk.name} ${sk.summary} ${sk.category} skill 技能`,
        run: () => { close(); void store.toggleSkill(sk.id, !sk.enabled); },
      });
    }
    return list;
  }, [store, localChatId, agentHub, resolvedTheme, showMobileOnly, onOpenAgentHubSidebar, onOpenSettingsUsage, onOpenSettingsRunner, onOpenRemoteSession, onToggleQuickTheme, onSwitchStage]);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    return q ? allItems.filter((item) => `${item.label} ${item.keywords}`.toLowerCase().includes(q)) : allItems;
  }, [allItems, query]);

  useEffect(() => { setActiveIdx(0); }, [query]);

  useLayoutEffect(() => {
    listRef.current?.querySelector<HTMLElement>(`[data-cmdk-idx="${activeIdx}"]`)?.scrollIntoView({ block: 'nearest' });
  }, [activeIdx]);

  const handleInputKeyDown = (e: ReactKeyboardEvent<HTMLInputElement>) => {
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      if (filtered.length > 0) setActiveIdx((p) => (p + 1) % filtered.length);
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      if (filtered.length > 0) setActiveIdx((p) => (p - 1 + filtered.length) % filtered.length);
    } else if (e.key === 'Enter') {
      e.preventDefault();
      const native = e.nativeEvent as KeyboardEvent & { keyCode?: number };
      if (native.isComposing || native.keyCode === 229 || (lastCompEndRef.current !== null && Math.abs(e.timeStamp - lastCompEndRef.current) < 50)) return;
      filtered[activeIdx]?.run();
    }
  };

  return (
    <dialog ref={dialogRef} className="v2-dialog cmdk-dialog" aria-labelledby="osmat-cmdk-title" {...({ closedby: 'any' } as Record<string, string>)}>
      <h1 id="osmat-cmdk-title" className="visually-hidden">全局命令面板</h1>
      <div className="cmdk-search-row">
        <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" style={{ color: 'var(--remote-muted)' }}>
          <circle cx="11" cy="11" r="7.5" /><line x1="20" y1="20" x2="16.35" y2="16.35" />
        </svg>
        <input
          ref={inputRef}
          type="search"
          autoFocus
          placeholder="跳转页面、检索会话、启停技能或执行操作…"
          aria-label="搜索命令、页面、会话或技能"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          onCompositionEnd={(e) => { lastCompEndRef.current = e.timeStamp; }}
          onKeyDown={handleInputKeyDown}
        />
        <button type="button" className="remote-modal-close" aria-label="关闭命令面板" onClick={() => dialogRef.current?.close()}>
          <IconClose size={15} />
        </button>
      </div>

      <div ref={listRef} className="cmdk-list" role="listbox" aria-label="命令结果列表">
        {filtered.length === 0 ? (
          <div className="muted-text" style={{ padding: '24px 14px', textAlign: 'center' }}>未找到与 "{query}" 匹配的命令或会话</div>
        ) : (
          filtered.map((item, idx) => {
            const prev = idx > 0 ? filtered[idx - 1] : undefined;
            const showGroup = !prev || prev.group !== item.group;
            return (
              <div key={item.id}>
                {showGroup ? <div className="cmdk-group-label">{item.group}</div> : null}
                <button
                  type="button"
                  role="option"
                  aria-selected={idx === activeIdx}
                  data-cmdk-idx={idx}
                  className="cmdk-item"
                  data-active={idx === activeIdx ? 'true' : 'false'}
                  onMouseEnter={() => setActiveIdx(idx)}
                  onClick={item.run}
                >
                  <span style={{ display: 'inline-flex', alignItems: 'center', gap: 8, minWidth: 0 }}>
                    {item.group === 'AgentHub' || item.group === '工作站' ? <IconMonitor size={14} />
                    : item.group === '页面' ? (
                      item.id === 'nav-terminal' ? <IconTerminal size={14} /> : item.id === 'nav-prompts' ? <IconSpark size={14} /> : item.id === 'nav-devices' ? <IconPhone size={14} /> : <IconChat size={14} />
                    ) : item.group === '技能' ? <IconSpark size={14} />
                    : item.id === 'act-theme' ? (resolvedTheme === 'dark' ? <IconSun size={14} /> : <IconMoon size={14} />)
                    : item.id === 'act-settings' ? <IconSliders size={14} />
                    : item.id === 'act-refresh' ? <IconRefresh size={14} />
                    : item.id === 'act-export' ? <IconDownload size={14} />
                    : item.id === 'act-checkpoints' ? <IconLayers size={14} />
                    : <IconPlus size={14} />}
                    <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{item.label}</span>
                  </span>
                  {item.badge ? <span className="pill tabular">{item.badge}</span> : null}
                </button>
              </div>
            );
          })
        )}
      </div>
    </dialog>
  );
}

export function CheckpointsModal({ store }: { store: OsmatProductStore }) {
  const dialogRef = useRef<HTMLDialogElement | null>(null);
  const [scope, setScope] = useState<'session' | 'all'>('session');
  const [busyId, setBusyId] = useState<string | null>(null);
  const [loadingDiffs, setLoadingDiffs] = useState<boolean>(false);
  const fetchedOnOpenRef = useRef<boolean>(false);

  useSyncedModalDialog(dialogRef, store.checkpointsModalOpen, () => store.setCheckpointsModalOpen(false));

  useEffect(() => {
    if (!store.checkpointsModalOpen) {
      fetchedOnOpenRef.current = false;
      return;
    }
    if (fetchedOnOpenRef.current || !store.refreshCheckpoints) return;
    if (!store.checkpoints.some((c) => !c.diffPatch)) return;
    fetchedOnOpenRef.current = true;
    setLoadingDiffs(true);
    void store.refreshCheckpoints().finally(() => setLoadingDiffs(false));
  }, [store.checkpointsModalOpen, store.checkpoints, store.refreshCheckpoints]);

  const sessionId = store.activeSession?.sessionId ?? '';
  const sessionList = useMemo(
    () => (sessionId ? store.checkpoints.filter((c) => c.sessionId === sessionId) : []),
    [store.checkpoints, sessionId]
  );
  const effectiveList = scope === 'session' && sessionId ? sessionList : store.checkpoints;

  const handleRollback = async (checkpointId: string) => {
    setBusyId(checkpointId);
    try { await store.rollbackCheckpoint(checkpointId); } finally { setBusyId(null); }
  };

  return (
    <dialog ref={dialogRef} className="v2-dialog checkpoints-dialog" aria-labelledby="osmat-checkpoints-title" {...({ closedby: 'any' } as Record<string, string>)}>
      <div className="remote-modal-header">
        <div>
          <h1 id="osmat-checkpoints-title" style={{ margin: 0, fontSize: 17, fontWeight: 600 }}>文件检查点与回滚</h1>
          <div className="muted-text" style={{ fontSize: 12 }}>每次修改工作区文件前自动生成的快照备份，支持对比补丁并一键无损还原</div>
        </div>
        <button type="button" className="remote-modal-close" aria-label="关闭文件检查点窗口" onClick={() => dialogRef.current?.close()}>
          <IconClose size={16} />
        </button>
      </div>

      <div className="remote-modal-body" style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
        {sessionId ? (
          <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            <button type="button" className={`btn btn-compact ${scope === 'session' ? 'btn-primary' : 'btn-subtle'}`} onClick={() => setScope('session')}>
              当前会话 ({sessionList.length})
            </button>
            <button type="button" className={`btn btn-compact ${scope === 'all' ? 'btn-primary' : 'btn-subtle'}`} onClick={() => setScope('all')}>
              全部检查点 ({store.checkpoints.length})
            </button>
          </div>
        ) : null}

        {effectiveList.length === 0 ? (
          <div className="stat-tile" style={{ padding: '22px 18px', textAlign: 'center' }}>
            <strong style={{ fontSize: 14 }}>暂无可回滚的文件检查点</strong>
            <span className="muted-text">当智能体执行文件写入或编辑工具时，修改前快照与差异补丁会自动记录在此处。</span>
          </div>
        ) : (
          effectiveList.map((cp) => (
            <section key={cp.checkpointId} className="stat-tile" style={{ gap: 10 }}>
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: 8 }}>
                <div style={{ display: 'flex', alignItems: 'center', gap: 8, minWidth: 0 }}>
                  <code style={{ fontSize: 12.5, fontWeight: 600, color: 'var(--remote-ink)', wordBreak: 'break-all' }}>{cp.filePath}</code>
                  <span className="remote-diff-badge tabular">
                    <span className="diff-add">+{cp.additions}</span><span className="diff-del">-{cp.deletions}</span>
                  </span>
                  {cp.rolledBack ? <span className="pill pill-muted">已回滚</span> : null}
                </div>
                <button type="button" className="btn btn-compact btn-primary" disabled={cp.rolledBack || busyId === cp.checkpointId} onClick={() => void handleRollback(cp.checkpointId)}>
                  <span>{cp.rolledBack ? '已还原' : busyId === cp.checkpointId ? '回滚中…' : '一键回滚文件'}</span>
                </button>
              </div>
              {cp.diffPatch ? (
                <div className="tool-bounded-scroll" style={{ maxHeight: 200, display: 'flex', flexDirection: 'column', gap: 2 }}>
                  {cp.diffPatch.split('\n').map((ln, idx) => {
                    const add = ln.startsWith('+') && !ln.startsWith('+++');
                    const del = ln.startsWith('-') && !ln.startsWith('---');
                    return <div key={idx} className={add ? 'remote-diff-chunk add' : del ? 'remote-diff-chunk del' : ''} style={{ padding: '1px 6px', borderRadius: 4 }}>{ln || ' '}</div>;
                  })}
                </div>
              ) : loadingDiffs ? (
                <div className="muted-text" style={{ fontSize: 12 }}>正在加载差异补丁…</div>
              ) : null}
            </section>
          ))
        )}
      </div>
    </dialog>
  );
}

export { ProductToastViewport } from './ProductToastViewport';
