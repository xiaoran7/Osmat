/**
 * Osmat — Pure Command Palette item builder, shortcut badge resolver & filtering helpers (`commandPaletteItems.ts`).
 * Extracted from CommandPaletteAndCheckpoints.tsx so shortcut resolution stays cohesive and testable.
 * Author: Tanner
 */
import { formatShortcutLabel } from '../constants/keyboardShortcuts';
import type { MessageCatalog } from '../i18n/messages';
import { getAgentBrandMeta } from '../lib/agenthubSessionTree';
import { buildExportPaletteEntries } from '../lib/commandPaletteExportEntries';
import { buildModelPaletteEntries } from '../lib/commandPaletteModelEntries';
import { buildWorkspacePaletteEntries } from '../lib/commandPaletteWorkspaceEntries';
import { runRemoteSessionExport, type SessionExportAction } from '../lib/sessionExport';
import { selectModelProfile } from '../state/modelProviderProfiles';
import type { AgentHubGlobalStore } from '../state/useAgentHubStore';
import type { OsmatProductStore } from '../types/product';
import type { PrimaryStageId } from '../utils/experienceContinuity';
import { resolveShortcutEntry, type ShortcutKeybindingsMap } from '../utils/shortcutKeybindings';

export type PaletteGroupKey = 'remote' | 'pages' | 'actions' | 'models' | 'workspaces' | 'sessions' | 'messages' | 'skills';
export type PaletteCapBucket = 'remoteSessions' | 'localSessions';

export const PALETTE_GROUP_ORDER: readonly PaletteGroupKey[] = [
  'remote',
  'pages',
  'actions',
  'models',
  'workspaces',
  'sessions',
  'messages',
  'skills',
];
export const MAX_REMOTE_SESSION_RESULTS = 8;
export const MAX_LOCAL_SESSION_RESULTS = 15;

export interface PaletteEntry {
  id: string;
  group: PaletteGroupKey;
  capBucket?: PaletteCapBucket;
  agent?: string;
  sessionKey?: string;
  updated?: number;
  label: string;
  snippet?: string;
  roleTag?: string;
  matchCount?: number;
  expandKey?: string;
  expanded?: boolean;
  isSubHit?: boolean;
  badge?: string;
  keywords: string;
  run: () => void;
}

export function clampPaletteActiveIndex(activeIndex: number, itemCount: number): number {
  if (itemCount <= 0) return -1;
  return activeIndex >= 0 && activeIndex < itemCount ? activeIndex : 0;
}

export function filterPaletteEntries(entries: readonly PaletteEntry[], query: string, limitSessions = true): PaletteEntry[] {
  const q = query.trim().toLowerCase();
  const matched = q
    ? entries.filter((item) => `${item.label} ${item.keywords}`.toLowerCase().includes(q))
    : entries;

  const buckets: Record<PaletteGroupKey, PaletteEntry[]> = {
    remote: [],
    pages: [],
    actions: [],
    models: [],
    workspaces: [],
    sessions: [],
    messages: [],
    skills: [],
  };
  let remoteCount = 0;
  let localCount = 0;
  for (const item of matched) {
    if (limitSessions && item.capBucket === 'remoteSessions') {
      if (remoteCount >= MAX_REMOTE_SESSION_RESULTS) continue;
      remoteCount += 1;
    } else if (limitSessions && item.capBucket === 'localSessions') {
      if (localCount >= MAX_LOCAL_SESSION_RESULTS) continue;
      localCount += 1;
    }
    buckets[item.group].push(item);
  }
  return PALETTE_GROUP_ORDER.flatMap((group) => buckets[group]);
}

export function resolveCommandPaletteShortcutBadge(
  shortcutId: string,
  keybindings?: ShortcutKeybindingsMap,
): string | undefined {
  const resolved = resolveShortcutEntry(shortcutId, keybindings);
  if (!resolved || !resolved.enabled) return undefined;
  const combo = resolved.bindings[0];
  return combo ? formatShortcutLabel(combo) : undefined;
}

export interface BuildCommandPaletteItemsParams {
  store: OsmatProductStore;
  localChatId?: string;
  hasActiveChat?: boolean;
  agentHub?: AgentHubGlobalStore;
  resolvedTheme: 'dark' | 'light';
  isPlatformGateway: boolean;
  showMobileOnly: boolean;
  isEn: boolean;
  t: MessageCatalog;
  keybindings?: ShortcutKeybindingsMap;
  pinnedModelIds?: readonly string[];
  onClose: () => void;
  onSwitchStage?: (next: PrimaryStageId, opts?: { clearRemote?: boolean }) => void;
  onOpenAgentHubSidebar?: () => void;
  onOpenSettingsUsage?: () => void;
  onOpenSettingsRunner?: () => void;
  onOpenRemoteSession?: (runnerId: string, hubSessionId: string) => void;
  onToggleQuickTheme: () => void;
  onOpenShortcuts?: () => void;
  onOpenForkDialog?: (sessionId: string) => void;
}

export function buildCommandPaletteItems({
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
  onClose,
  onSwitchStage,
  onOpenAgentHubSidebar,
  onOpenSettingsUsage,
  onOpenSettingsRunner,
  onOpenRemoteSession,
  onToggleQuickTheme,
  onOpenShortcuts,
  onOpenForkDialog,
}: BuildCommandPaletteItemsParams): PaletteEntry[] {
  const list: PaletteEntry[] = [
    ...(onOpenSettingsUsage
      ? ([
          {
            id: 'ah-insights',
            group: 'remote',
            label: t.cmdkOpenUsageInsights,
            keywords: 'agenthub osmat insights usage token cost heatmap mcp skills hooks 用量 统计 洞察',
            run: () => { onClose(); onOpenSettingsUsage(); },
          },
        ] as PaletteEntry[])
      : []),
    ...(onOpenSettingsRunner && !showMobileOnly && !isPlatformGateway
      ? ([
          {
            id: 'ah-runner',
            group: 'remote',
            label: t.cmdkOpenLocalRunner,
            keywords: 'agenthub osmat runner sidecar desktop local start stop 本机 托管 启动 执行器',
            run: () => { onClose(); onOpenSettingsRunner(); },
          },
        ] as PaletteEntry[])
      : []),
    ...(agentHub && onOpenRemoteSession
      ? agentHub.sessions.map((sess): PaletteEntry => {
          const runnerName = agentHub.runners.find((r) => r.id === sess.runnerId)?.deviceName || '';
          return {
            id: `ah-sess-${sess.runnerId}-${sess.hubSessionId}`,
            group: 'remote',
            capBucket: 'remoteSessions',
            agent: sess.agent,
            sessionKey: `ah:${sess.runnerId}::${sess.hubSessionId}`,
            label: sess.title,
            updated: sess.lastActivityAtMs,
            badge: getAgentBrandMeta(sess.agent).label,
            keywords: `agenthub osmat remote session 远端 会话 ${sess.title} ${runnerName} ${sess.runnerId} ${sess.agent} ${sess.workspacePath}`,
            run: () => { onClose(); onOpenRemoteSession(sess.runnerId, sess.hubSessionId); },
          };
        })
      : []),
    ...(onOpenAgentHubSidebar
      ? ([
          {
            id: 'ah-sidebar',
            group: 'pages',
            label: t.cmdkOpenAllChats,
            badge: resolveCommandPaletteShortcutBadge('nav-sidebar-search', keybindings),
            keywords: 'agenthub workstation runner remote pc conversations chats 工作站 电脑 远端 列表 全部对话',
            run: () => { onClose(); onOpenAgentHubSidebar(); },
          },
        ] as PaletteEntry[])
      : []),
    {
      id: 'nav-review',
      group: 'pages',
      label: t.tabReview,
      badge: resolveCommandPaletteShortcutBadge('panel-right-sidebar', keybindings),
      keywords: 'review changes diff 文件 变更 记录',
      run: () => { onClose(); store.openContextSidebar('review'); },
    },
    {
      id: 'nav-remote',
      group: 'pages',
      label: t.remoteControl,
      keywords: 'remote desktop workstation 远程桌面 远程控制 工作站 远控',
      run: () => { onClose(); store.openContextSidebar('host'); },
    },
    ...(!isPlatformGateway
      ? ([
          {
            id: 'nav-prompts',
            group: 'pages',
            label: t.cmdkOpenSkillsMemory,
            badge: t.cmdkSkillsCountBadge(store.skills.filter((s) => s.enabled).length),
            keywords: 'prompt skill memory 技能 记忆',
            run: () => { onClose(); store.openContextSidebar('prompts'); },
          },
        ] as PaletteEntry[])
      : []),
    ...(showMobileOnly
      ? ([
          {
            id: 'nav-devices',
            group: 'pages',
            label: t.cmdkOpenDevices,
            keywords: 'device phone screen desktop agenthub runner workstation 设备 手机 控屏 桌面 工作站',
            run: () => { onClose(); store.openContextSidebar('devices'); },
          },
        ] as PaletteEntry[])
      : []),
    {
      id: 'act-welcome',
      group: 'actions',
      label: t.cmdkNewBlankChat,
      keywords: 'new chat welcome 新建 对话',
      run: () => { onClose(); onSwitchStage?.('local', { clearRemote: true }); store.openWelcome(); },
    },
    ...(!isPlatformGateway
      ? ([
          {
            id: 'act-tier-pi',
            group: 'actions',
            label: t.cmdkSwitchTierPi,
            keywords: 'strong pi tier 强模型 极简',
            run: () => { onClose(); store.setStrengthProfile('strong-pi'); },
          },
          {
            id: 'act-tier-omo',
            group: 'actions',
            label: t.cmdkSwitchTierOmo,
            keywords: 'weak omo tier 弱模型 护栏',
            run: () => { onClose(); store.setStrengthProfile('weak-omo'); },
          },
          {
            id: 'act-checkpoints',
            group: 'actions',
            label: t.cmdkOpenCheckpoints,
            badge: `${store.checkpoints.length}`,
            keywords: 'checkpoint diff rollback 检查点 回滚 补丁',
            run: () => { onClose(); store.setCheckpointsModalOpen(true); },
          },
        ] as PaletteEntry[])
      : []),
    {
      id: 'act-theme',
      group: 'actions',
      label: t.cmdkToggleThemeLabel(resolvedTheme),
      keywords: 'theme dark light 主题 深色 浅色 外观',
      run: () => { onClose(); onToggleQuickTheme(); },
    },
    {
      id: 'act-refresh',
      group: 'actions',
      label: isPlatformGateway ? t.cmdkRefreshGateway : t.cmdkRefreshLocal,
      keywords: 'refresh sync bootstrap 刷新 同步 重连',
      run: () => {
        onClose();
        void (isPlatformGateway && agentHub ? agentHub.refreshSnapshot({ forceHello: true }) : store.refreshBootstrap());
      },
    },
    ...(onOpenShortcuts
      ? ([
          {
            id: 'act-shortcuts',
            group: 'actions',
            label: t.cmdkKeyboardShortcuts,
            badge: resolveCommandPaletteShortcutBadge('shortcuts-toggle', keybindings),
            keywords: 'keyboard shortcuts hotkeys keybinding cheatsheet help 快捷键 键盘 热键 帮助',
            run: () => { onClose(); onOpenShortcuts(); },
          },
        ] as PaletteEntry[])
      : []),
    {
      id: 'act-settings',
      group: 'actions',
      label: t.cmdkOpenSettings,
      keywords: 'settings api key magpie 设置 网关',
      run: () => { onClose(); store.setSettingsOpen(true); },
    },
  ];

  const canFindInChat = hasActiveChat ?? Boolean(localChatId);
  if (canFindInChat) {
    list.push({
      id: 'act-find',
      group: 'actions',
      label: t.cmdkFindInChat,
      badge: resolveCommandPaletteShortcutBadge('chat-find', keybindings),
      keywords: 'find search 查找 搜索',
      run: () => { onClose(); store.setFindInChatOpen(true); },
    });
  }

  const activeRemote = agentHub?.activeSession ?? null;
  if (localChatId && !activeRemote && !isPlatformGateway) {
    if (onOpenForkDialog) {
      list.push({
        id: 'act-fork',
        group: 'actions',
        label: t.cmdkForkCurrentSession,
        keywords: 'fork branch split duplicate session turn 分支 复制 派生 会话 轮次',
        run: () => { onClose(); onOpenForkDialog(localChatId); },
      });
    }
    if (!store.streamingRun) {
      list.push({
        id: 'act-compact-context',
        group: 'actions',
        label: t.cmdkCompactContext,
        badge: '/compact',
        keywords: 'compact context compress summarize checkpoint 压缩 上下文 精简 摘要 /compact',
        run: () => { onClose(); void store.sendPrompt('/compact'); },
      });
    }
  }
  if (localChatId || activeRemote) {
    const runExport = (action: SessionExportAction) => {
      onClose();
      if (localChatId) {
        if (store.exportSession) void store.exportSession(localChatId, action);
        else if (action === 'markdown') void store.exportSessionMarkdown(localChatId);
        return;
      }
      if (activeRemote && agentHub) {
        const runner = agentHub.runners.find((r) => r.id === activeRemote.runnerId);
        void runRemoteSessionExport(action, {
          session: activeRemote,
          runnerId: activeRemote.runnerId,
          runnerOnline: Boolean(runner?.online ?? activeRemote.online),
          runners: agentHub.runners,
          sessions: agentHub.sessions,
          verifiedLocalRunnerId: agentHub.verifiedLocalRunnerId,
          activeTarget: agentHub.activeTarget,
          activeItems: agentHub.activeItems,
          activePlanSteps: agentHub.activePlanSteps,
          streamConnected: agentHub.streamState === 'connected',
          pushToast: store.pushToast,
          isEn,
        });
      }
    };
    list.push(...buildExportPaletteEntries({
      canExport: true,
      labels: {
        exportMarkdown: t.cmdkExportMarkdown,
        exportJson: t.cmdkExportJson,
        copyMarkdown: t.cmdkCopyMarkdown,
        exportHtml: t.cmdkExportHtml,
        exportPrintPdf: t.cmdkExportPrintPdf,
        exportPng: t.cmdkExportPng,
      },
      onExport: runExport,
    }));
  }

  list.push(
    ...buildModelPaletteEntries({
      isPlatformGateway,
      hasActiveRemoteSession: Boolean(activeRemote),
      models: store.models ?? [],
      selectedModelId: store.selectedModelId ?? '',
      pinnedModelIds,
      profiles: store.settings?.modelProfiles,
      activeProfileId: store.settings?.activeModelProfileId,
      labels: {
        modelEntryLabel: t.cmdkSwitchModelLabel,
        profileEntryLabel: t.cmdkSwitchProfileLabel,
        currentBadge: t.cmdkBadgeCurrent,
        profileBadge: t.cmdkBadgeProvider,
        pinnedBadge: t.cmdkBadgePinned,
      },
      onSelectModel: (modelId) => {
        onClose();
        store.setSelectedModelId(modelId);
      },
      onSelectProfile: (profile) => {
        onClose();
        void selectModelProfile(store, profile);
      },
    }),
  );

  list.push(
    ...buildWorkspacePaletteEntries({
      isPlatformGateway,
      workspaces: store.workspaces ?? [],
      selectedWorkspacePath: store.selectedWorkspacePath ?? '',
      activeSessionWorkspacePath: store.activeSession?.workspacePath,
      platform: store.hostCapabilities?.platform,
      labels: {
        currentBadge: t.cmdkBadgeCurrent,
      },
      onSelectWorkspace: (workspacePath) => {
        onClose();
        onSwitchStage?.('local', { clearRemote: true });
        void store.selectWorkspacePath(workspacePath);
      },
    }),
  );

  for (const sess of store.sessions) {
    list.push({
      id: `sess-${sess.sessionId}`,
      group: 'sessions',
      capBucket: 'localSessions',
      agent: 'osmat',
      sessionKey: sess.sessionId,
      updated: Date.parse(sess.updatedAt) || 0,
      label: sess.title,
      badge: sess.archived ? t.cmdkBadgeArchived : sess.pinned ? t.cmdkBadgePinned : (sess.modelId.split('/').pop() ?? ''),
      keywords: `${sess.title} ${sess.modelId} session 会话`,
      run: () => {
        onClose();
        onSwitchStage?.('local', { clearRemote: true });
        store.selectSession(sess.sessionId);
        store.setActivePage('chat');
      },
    });
  }

  for (const sk of store.skills) {
    list.push({
      id: `skill-${sk.id}`,
      group: 'skills',
      label: t.cmdkToggleSkillLabel(sk.enabled, sk.name),
      badge: sk.enabled ? t.cmdkBadgeEnabled : t.cmdkBadgeDisabled,
      keywords: `${sk.name} ${sk.summary} ${sk.category} skill enable disable 技能 启用 停用`,
      run: () => { onClose(); void store.toggleSkill(sk.id, !sk.enabled); },
    });
  }

  return list;
}
