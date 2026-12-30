/**
 * Sidebar session group CRUD, assignment, and dialog orchestration hook (`useSidebarSessionGroups.ts`).
 * Extracted from `SidebarAgentHubPanel.tsx` to keep the sidebar panel well under 800 lines.
 * Author: Tanner
 */
import { useCallback, useMemo, useState } from 'react';
import {
  createSessionGroup,
  deleteSessionGroup,
  renameSessionGroup,
  reorderSessionGroup,
  type PersistentChatSession,
  type SessionGroup,
  type SessionGroupValidationErrorCode,
} from '@osmat/protocol';
import type { Conversation } from '../lib/conversationList';
import { UNGROUPED_SECTION_KEY } from '../lib/sidebarSessionGroups';
import {
  useCollapsedSessionGroups,
  useRemoteSessionGroups,
} from '../state/sessionGroupsStore';
import type { ProductSettingsPatch } from '../types/product';

export type GroupDialogState =
  | { mode: 'create'; pendingMoveItem?: Conversation; pendingMoveItems?: readonly Conversation[] }
  | { mode: 'rename'; group: SessionGroup }
  | { mode: 'delete'; group: SessionGroup; memberCount: number }
  | null;

export function formatGroupValidationError(
  code: SessionGroupValidationErrorCode | 'not_found',
  isEn: boolean,
): string {
  switch (code) {
    case 'empty':
      return isEn ? 'Enter a folder name.' : '请输入分组名称。';
    case 'too_long':
      return isEn ? 'Folder name must be 64 characters or fewer.' : '分组名称不能超过 64 个字符。';
    case 'duplicate':
      return isEn ? 'A folder with this name already exists.' : '已存在同名分组。';
    case 'limit_reached':
      return isEn ? 'Maximum number of folders reached.' : '分组数量已达上限。';
    default:
      return isEn ? 'Folder no longer exists.' : '该分组已不存在。';
  }
}

export interface UseSidebarSessionGroupsDeps {
  groups: readonly SessionGroup[];
  sessions: readonly PersistentChatSession[];
  isEn: boolean;
  updateSettings: (patch: ProductSettingsPatch, opts?: { silent?: boolean }) => Promise<boolean>;
  assignSessionGroup: (id: string, groupId: string | null, opts?: { silent?: boolean }) => Promise<boolean>;
  pushToast: (message: string) => void;
}

export function useSidebarSessionGroups({
  groups = [],
  sessions = [],
  isEn,
  updateSettings,
  assignSessionGroup,
  pushToast,
}: UseSidebarSessionGroupsDeps) {
  const remoteGroups = useRemoteSessionGroups();
  const { assignOne } = remoteGroups;
  const collapsed = useCollapsedSessionGroups();
  const [dialog, setDialog] = useState<GroupDialogState>(null);

  const validGroupIds = useMemo(() => new Set(groups.map((g) => g.id)), [groups]);

  const moveConversationToGroup = useCallback(async (item: Conversation, groupId: string | null) => {
    const targetId = groupId && validGroupIds.has(groupId) ? groupId : null;
    if (item.kind === 'local') {
      const ok = await assignSessionGroup(item.session.sessionId, targetId);
      if (!ok) return false;
      if (item.mirror) assignOne(item.mirror, targetId);
    } else {
      assignOne(item, targetId);
    }
    const targetName = targetId
      ? groups.find((g) => g.id === targetId)?.name ?? ''
      : (isEn ? 'Ungrouped' : '未分组');
    pushToast(isEn ? `Moved to ${targetName}` : `已移至「${targetName}」`);
    return true;
  }, [assignOne, assignSessionGroup, groups, isEn, pushToast, validGroupIds]);

  const moveConversationsBatch = useCallback(async (items: readonly Conversation[], groupId: string | null) => {
    if (items.length === 0) return { succeeded: 0, failed: 0 };
    const targetId = groupId && validGroupIds.has(groupId) ? groupId : null;
    const localItems = items.filter((item): item is Extract<Conversation, { kind: 'local' }> => item.kind === 'local');
    const remoteItems = items.filter((item): item is Exclude<Conversation, { kind: 'local' }> => item.kind !== 'local');
    if (remoteItems.length > 0) {
      remoteGroups.assignMany(remoteItems, targetId);
    }
    let localSuccessCount = 0;
    let failedCount = 0;
    if (localItems.length > 0) {
      const results = await Promise.all(
        localItems.map((item) => assignSessionGroup(item.session.sessionId, targetId, { silent: true })),
      );
      const syncedMirrors: NonNullable<Extract<Conversation, { kind: 'local' }>['mirror']>[] = [];
      results.forEach((ok, idx) => {
        if (ok) {
          localSuccessCount += 1;
          const mirror = localItems[idx]?.mirror;
          if (mirror) syncedMirrors.push(mirror);
        }
      });
      if (syncedMirrors.length > 0) remoteGroups.assignMany(syncedMirrors, targetId);
      failedCount = results.length - localSuccessCount;
    }
    const succeededCount = remoteItems.length + localSuccessCount;
    const targetName = targetId
      ? groups.find((g) => g.id === targetId)?.name ?? ''
      : (isEn ? 'Ungrouped' : '未分组');
    if (succeededCount === 0) {
      pushToast(
        isEn
          ? `Failed to move ${failedCount} ${failedCount === 1 ? 'session' : 'sessions'} to ${targetName}`
          : `移动 ${failedCount} 个会话至「${targetName}」失败`,
      );
    } else if (failedCount > 0) {
      pushToast(
        isEn
          ? `Moved ${succeededCount} ${succeededCount === 1 ? 'session' : 'sessions'} to ${targetName}; ${failedCount} failed`
          : `已将 ${succeededCount} 个会话移至「${targetName}」，${failedCount} 个失败`,
      );
    } else {
      pushToast(
        isEn
          ? `Moved ${succeededCount} ${succeededCount === 1 ? 'session' : 'sessions'} to ${targetName}`
          : `已将 ${succeededCount} 个会话移至「${targetName}」`,
      );
    }
    return { succeeded: succeededCount, failed: failedCount };
  }, [assignSessionGroup, groups, isEn, pushToast, remoteGroups, validGroupIds]);

  const submitCreateGroup = useCallback(async (rawName: string): Promise<string | null> => {
    const result = createSessionGroup(groups, rawName);
    if (!result.ok) return formatGroupValidationError(result.code, isEn);
    const saved = await updateSettings({ sessionGroups: result.groups }, { silent: true });
    if (!saved) return isEn ? 'Failed to save folder.' : '保存分组失败，请重试。';
    const pendingItem = dialog?.mode === 'create' ? dialog.pendingMoveItem : undefined;
    const pendingItems = dialog?.mode === 'create' ? dialog.pendingMoveItems : undefined;
    setDialog(null);
    if (pendingItems && pendingItems.length > 0) {
      const localItems = pendingItems.filter((item): item is Extract<Conversation, { kind: 'local' }> => item.kind === 'local');
      const remoteItems = pendingItems.filter((item): item is Exclude<Conversation, { kind: 'local' }> => item.kind !== 'local');
      if (remoteItems.length > 0) remoteGroups.assignMany(remoteItems, result.group.id);
      const localResults = await Promise.all(localItems.map((item) => assignSessionGroup(item.session.sessionId, result.group.id, { silent: true })));
      const mirrors = localItems.flatMap((item, idx) => (localResults[idx] && item.mirror ? [item.mirror] : []));
      if (mirrors.length > 0) remoteGroups.assignMany(mirrors, result.group.id);
      const okCount = remoteItems.length + localResults.filter(Boolean).length;
      pushToast(isEn ? `Created "${result.group.name}" and moved ${okCount} session(s)` : `已创建「${result.group.name}」并移入 ${okCount} 个会话`);
    } else if (pendingItem) {
      let moved = true;
      if (pendingItem.kind === 'local') {
        moved = await assignSessionGroup(pendingItem.session.sessionId, result.group.id, { silent: true });
        if (moved && pendingItem.mirror) remoteGroups.assignOne(pendingItem.mirror, result.group.id);
      } else {
        remoteGroups.assignOne(pendingItem, result.group.id);
      }
      if (moved) {
        pushToast(isEn ? `Created "${result.group.name}" and moved session` : `已创建「${result.group.name}」并移入会话`);
      } else {
        pushToast(
          isEn
            ? `Folder "${result.group.name}" created, but failed to move session`
            : `已创建分组「${result.group.name}」，但移入会话失败`,
        );
      }
    } else {
      pushToast(isEn ? `Folder "${result.group.name}" created` : `已创建分组「${result.group.name}」`);
    }
    return null;
  }, [assignSessionGroup, dialog, groups, isEn, pushToast, remoteGroups, updateSettings]);

  const submitRenameGroup = useCallback(async (groupId: string, rawName: string): Promise<string | null> => {
    const result = renameSessionGroup(groups, groupId, rawName);
    if (!result.ok) return formatGroupValidationError(result.code, isEn);
    const saved = await updateSettings({ sessionGroups: result.groups }, { silent: true });
    if (!saved) return isEn ? 'Failed to rename folder.' : '重命名分组失败，请重试。';
    setDialog(null);
    pushToast(isEn ? 'Folder renamed' : '分组已重命名');
    return null;
  }, [groups, isEn, pushToast, updateSettings]);

  const reorderGroup = useCallback(async (groupId: string, direction: 'up' | 'down') => {
    const next = reorderSessionGroup(groups, groupId, direction);
    await updateSettings({ sessionGroups: next }, { silent: true });
  }, [groups, updateSettings]);

  const confirmDeleteGroup = useCallback(async (group: SessionGroup) => {
    const nextGroups = deleteSessionGroup(groups, group.id);
    const saved = await updateSettings({ sessionGroups: nextGroups }, { silent: true });
    if (!saved) {
      pushToast(isEn ? 'Failed to delete folder.' : '删除分组失败，请重试。');
      return;
    }
    remoteGroups.clearGroup(group.id);
    collapsed.removeGroup(group.id);
    const affectedLocal = sessions.filter((s) => s.groupId === group.id);
    let failedLocal = 0;
    if (affectedLocal.length > 0) {
      const results = await Promise.all(
        affectedLocal.map((s) => assignSessionGroup(s.sessionId, null, { silent: true })),
      );
      failedLocal = results.filter((ok) => !ok).length;
    }
    setDialog(null);
    if (failedLocal > 0) {
      pushToast(
        isEn
          ? `Folder "${group.name}" deleted, but ${failedLocal} ${failedLocal === 1 ? 'session' : 'sessions'} failed to update`
          : `已删除分组「${group.name}」，但 ${failedLocal} 个会话更新失败`,
      );
    } else {
      pushToast(
        isEn
          ? `Folder "${group.name}" deleted; sessions moved to Ungrouped`
          : `已删除分组「${group.name}」，会话已移回未分组`,
      );
    }
  }, [assignSessionGroup, collapsed, groups, isEn, pushToast, remoteGroups, sessions, updateSettings]);

  const toggleGroupCollapsed = useCallback((groupId: string | null) => {
    collapsed.toggleGroup(groupId ?? UNGROUPED_SECTION_KEY);
  }, [collapsed]);

  const openCreateDialog = useCallback((pendingMoveItem?: Conversation) => {
    setDialog({ mode: 'create', pendingMoveItem });
  }, []);

  const openCreateDialogForBatch = useCallback((pendingMoveItems: readonly Conversation[]) => {
    setDialog({ mode: 'create', pendingMoveItems });
  }, []);

  const openRenameDialog = useCallback((group: SessionGroup) => {
    setDialog({ mode: 'rename', group });
  }, []);

  const openDeleteDialog = useCallback((group: SessionGroup, memberCount: number) => {
    setDialog({ mode: 'delete', group, memberCount });
  }, []);

  const closeDialog = useCallback(() => setDialog(null), []);

  return {
    remoteGroups,
    collapsedIds: collapsed.collapsedIds,
    validGroupIds,
    dialog,
    openCreateDialog,
    openCreateDialogForBatch,
    openRenameDialog,
    openDeleteDialog,
    closeDialog,
    submitCreateGroup,
    submitRenameGroup,
    reorderGroup,
    confirmDeleteGroup,
    moveConversationToGroup,
    moveConversationsBatch,
    toggleGroupCollapsed,
  };
}
