/**
 * Osmat Lifecycle Hooks Management Tab (`HooksHubTab.tsx`).
 * - Lists global (`~/.Osmat/hooks/`) and workspace (`<workspace>/.Osmat/hooks/`) lifecycle hooks
 *   for `PreToolUse`, `PostToolUse`, `TaskStart`, and `TaskComplete`.
 * - Provides scope pills, SHA-256 trust approval/revocation for workspace scripts, `ModernSwitch`
 *   toggles, script creation/editing, and deletion with inline confirmation.
 * Author: Tanner
 */
import { useCallback, useEffect, useId, useMemo, useRef, useState, type FormEvent } from 'react';
import {
  AGENT_HOOK_EVENT_NAMES,
  type AgentHookEventName,
  type HookDocument,
  type HookScope,
  type HookTrustStatus,
} from '@osmat/protocol';
import { EMPTY_HOOKS_SUMMARY } from '../state/productHooksApi';
import type { OsmatProductStore } from '../types/product';
import { DetailTitle } from './DetailTitle';
import {
  IconAlertFence,
  IconCheck,
  IconChevronRight,
  IconEdit,
  IconPlus,
  IconShieldKey,
  IconTerminal,
} from './Icons';
import { InlineConfirmDelete } from './InlineConfirmDelete';
import { HelpTip, InlineErrorBanner, ModernSwitch, registerOverlayBackHandler } from './Primitives';
import { ScrollableCodeRegion } from './ScrollableCodeRegion';

export interface HooksHubTabProps {
  store: OsmatProductStore;
  isEn: boolean;
}

function defaultHookTemplate(eventName: AgentHookEventName): string {
  if (eventName === 'PreToolUse') {
    return [
      '#!/usr/bin/env node',
      "import { readFileSync } from 'node:fs';",
      "const input = JSON.parse(readFileSync(0, 'utf8') || '{}');",
      '// Return { cancel: true, errorMessage: "..." } to block a tool call.',
      'process.stdout.write(JSON.stringify({ cancel: false }));',
      '',
    ].join('\n');
  }
  if (eventName === 'PostToolUse') {
    return [
      '#!/usr/bin/env node',
      "import { readFileSync } from 'node:fs';",
      "const input = JSON.parse(readFileSync(0, 'utf8') || '{}');",
      '// Return { contextModification: "..." } to inject feedback into the next turn.',
      'process.stdout.write(JSON.stringify({}));',
      '',
    ].join('\n');
  }
  return [
    '#!/usr/bin/env node',
    "import { readFileSync } from 'node:fs';",
    "const input = JSON.parse(readFileSync(0, 'utf8') || '{}');",
    'process.stdout.write(JSON.stringify({}));',
    '',
  ].join('\n');
}

function scopeBadge(scope: HookScope, isEn: boolean): { label: string; className: string } {
  if (scope === 'workspace') return { label: isEn ? 'Workspace' : '工作区', className: 'pill pill-ok' };
  return { label: isEn ? 'Global' : '全局', className: 'pill pill-muted' };
}

function trustBadge(status: HookTrustStatus, isEn: boolean): { label: string; className: string } {
  if (status === 'trusted') return { label: isEn ? 'Trusted' : '已信任', className: 'pill pill-ok' };
  if (status === 'modified') return { label: isEn ? 'Modified' : '已变更', className: 'pill pill-warn' };
  return { label: isEn ? 'Untrusted' : '未信任', className: 'pill pill-warn' };
}

export function HooksHubTab({ store, isEn }: HooksHubTabProps) {
  const baseId = useId().replace(/:/g, '');
  const summary = store.hooksSummary ?? EMPTY_HOOKS_SUMMARY;
  const hooks = summary.hooks;
  const hasWorkspace = Boolean(store.selectedWorkspacePath?.trim());
  const isServerHub = store.connectionMode === 'server-hub';
  const canMutate = isServerHub && Boolean(store.createHook);

  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);
  const [editing, setEditing] = useState(false);
  const [loadError, setLoadError] = useState('');
  const [loadingHooks, setLoadingHooks] = useState(false);

  const [newScope, setNewScope] = useState<HookScope>(hasWorkspace ? 'workspace' : 'global');
  const [newEvent, setNewEvent] = useState<AgentHookEventName>('PreToolUse');
  const [newName, setNewName] = useState('PreToolUse.mjs');
  const [newContent, setNewContent] = useState(() => defaultHookTemplate('PreToolUse'));
  const [createError, setCreateError] = useState('');
  const [submittingCreate, setSubmittingCreate] = useState(false);

  const [editContent, setEditContent] = useState('');
  const [editError, setEditError] = useState('');
  const [savingEdit, setSavingEdit] = useState(false);
  const [togglingId, setTogglingId] = useState<string | null>(null);
  const [trustingId, setTrustingId] = useState<string | null>(null);
  const [deleting, setDeleting] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);

  const scopeKey = `${store.connectionMode}\0${store.selectedWorkspacePath?.trim() ?? ''}\0${store.gatewayBaseUrl ?? ''}`;
  const scopeKeyRef = useRef(scopeKey);
  scopeKeyRef.current = scopeKey;
  const loadSeqRef = useRef(0);
  const isEnRef = useRef(isEn);
  isEnRef.current = isEn;

  const runRefreshHooks = useCallback(async () => {
    if (store.connectionMode !== 'server-hub' || !store.refreshHooks) {
      loadSeqRef.current += 1;
      setLoadingHooks(false);
      setLoadError('');
      return;
    }
    const startedScope = scopeKeyRef.current;
    const seq = ++loadSeqRef.current;
    setLoadingHooks(true);
    try {
      const res = await store.refreshHooks();
      if (scopeKeyRef.current !== startedScope || loadSeqRef.current !== seq) return;
      if (res && !res.ok) {
        setLoadError(res.error || (isEnRef.current ? 'Failed to load lifecycle hooks.' : '加载生命周期钩子失败。'));
      } else {
        setLoadError('');
      }
    } catch (err) {
      if (scopeKeyRef.current !== startedScope || loadSeqRef.current !== seq) return;
      setLoadError(
        err instanceof Error && err.message.trim()
          ? err.message
          : (isEnRef.current ? 'Failed to load lifecycle hooks.' : '加载生命周期钩子失败。'),
      );
    } finally {
      if (scopeKeyRef.current === startedScope && loadSeqRef.current === seq) {
        setLoadingHooks(false);
      }
    }
  }, [store.connectionMode, store.refreshHooks]);

  useEffect(() => {
    if (!hasWorkspace && newScope !== 'global') setNewScope('global');
  }, [hasWorkspace, newScope]);

  useEffect(() => {
    loadSeqRef.current += 1;
    setLoadError('');
    setLoadingHooks(false);
    setSelectedId(null);
    setCreating(false);
    setEditing(false);
    setEditContent('');
    setEditError('');
    setCreateError('');
    setConfirmDelete(false);
    setTogglingId(null);
    setTrustingId(null);
    setSavingEdit(false);
    setSubmittingCreate(false);
    setDeleting(false);
  }, [store.selectedWorkspacePath, store.connectionMode, store.gatewayBaseUrl]);

  useEffect(() => {
    void runRefreshHooks();
  }, [runRefreshHooks, store.selectedWorkspacePath, store.connectionMode, store.gatewayBaseUrl]);

  useEffect(() => {
    setConfirmDelete(false);
  }, [selectedId]);

  const selectedHook = useMemo(
    () => (selectedId ? hooks.find((h) => h.id === selectedId) ?? null : null),
    [hooks, selectedId],
  );

  useEffect(() => {
    if (!creating && !selectedHook) return;
    return registerOverlayBackHandler(() => {
      if (confirmDelete) { setConfirmDelete(false); return; }
      if (editing) { setEditing(false); setEditError(''); return; }
      if (creating) { setCreating(false); setCreateError(''); return; }
      setSelectedId(null);
    });
  }, [confirmDelete, creating, editing, selectedHook]);

  const handleToggle = async (hook: HookDocument, nextEnabled: boolean) => {
    if (!store.patchHook || togglingId) return;
    const startedScope = scopeKeyRef.current;
    setTogglingId(hook.id);
    try {
      const res = await store.patchHook({ id: hook.id, enabled: nextEnabled });
      if (scopeKeyRef.current !== startedScope) return;
      if (!res.ok) store.pushToast(res.error || (isEn ? 'Failed to toggle hook' : '切换钩子状态失败'));
    } finally {
      if (scopeKeyRef.current === startedScope) setTogglingId(null);
    }
  };

  const handleTrust = async (hook: HookDocument, approved: boolean) => {
    if (!store.trustHook || trustingId) return;
    const startedScope = scopeKeyRef.current;
    setTrustingId(hook.id);
    setEditError('');
    try {
      const res = await store.trustHook({ id: hook.id, approved });
      if (scopeKeyRef.current !== startedScope) return;
      if (!res.ok) store.pushToast(res.error || (isEn ? 'Failed to update trust' : '更新信任状态失败'));
    } finally {
      if (scopeKeyRef.current === startedScope) setTrustingId(null);
    }
  };

  const handleCreate = async (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    if (!store.createHook || submittingCreate) return;
    if (!newContent.trim()) {
      setCreateError(isEn ? 'Hook script content cannot be empty.' : '钩子脚本正文不能为空。');
      return;
    }
    const startedScope = scopeKeyRef.current;
    setSubmittingCreate(true);
    setCreateError('');
    try {
      const res = await store.createHook({
        scope: newScope,
        eventName: newEvent,
        name: newName.trim() || newEvent,
        content: newContent,
      });
      if (scopeKeyRef.current !== startedScope) return;
      if (res.ok) {
        setCreating(false);
        setCreateError('');
        setLoadError('');
      } else {
        setCreateError(res.error || (isEn ? 'Failed to create hook.' : '创建钩子失败。'));
      }
    } finally {
      if (scopeKeyRef.current === startedScope) setSubmittingCreate(false);
    }
  };

  const handleSaveEdit = async (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    if (!selectedHook || !store.patchHook || savingEdit) return;
    const startedScope = scopeKeyRef.current;
    setSavingEdit(true);
    setEditError('');
    try {
      const res = await store.patchHook({ id: selectedHook.id, content: editContent });
      if (scopeKeyRef.current !== startedScope) return;
      if (res.ok) {
        setEditing(false);
        store.pushToast(
          selectedHook.scope === 'workspace'
            ? (isEn ? `Saved ${selectedHook.name}; re-approve trust to run` : `已保存 ${selectedHook.name}，变更后需重新信任`)
            : (isEn ? `Saved ${selectedHook.name}` : `已保存钩子 ${selectedHook.name}`),
        );
      } else {
        setEditError(res.error || (isEn ? 'Failed to save hook.' : '保存钩子失败。'));
      }
    } finally {
      if (scopeKeyRef.current === startedScope) setSavingEdit(false);
    }
  };

  const handleDelete = async () => {
    if (!selectedHook || !store.deleteHook || deleting) return;
    const startedScope = scopeKeyRef.current;
    setDeleting(true);
    setEditError('');
    try {
      const res = await store.deleteHook(selectedHook.id);
      if (scopeKeyRef.current !== startedScope) return;
      if (res.ok) {
        setConfirmDelete(false);
        setEditing(false);
        setSelectedId(null);
      } else {
        setEditError(res.error || (isEn ? 'Failed to delete hook.' : '删除钩子失败。'));
      }
    } finally {
      if (scopeKeyRef.current === startedScope) setDeleting(false);
    }
  };

  const grouped = useMemo(() => {
    const groups: Array<{ key: HookScope; title: string; items: HookDocument[] }> = [
      { key: 'global', title: isEn ? 'Global Hooks (~/.Osmat/hooks)' : '全局钩子（~/.Osmat/hooks）', items: [] },
      { key: 'workspace', title: isEn ? 'Workspace Hooks (.Osmat/hooks)' : '工作区钩子（.Osmat/hooks）', items: [] },
    ];
    for (const hook of hooks) {
      groups.find((g) => g.key === hook.scope)?.items.push(hook);
    }
    return groups.filter((g) => g.items.length > 0);
  }, [hooks, isEn]);

  if (creating) {
    return (
      <div className="rules-hub-panel" data-hooks-hub-view="create">
        <DetailTitle title={isEn ? 'New Lifecycle Hook' : '新建生命周期钩子'} onBack={() => { setCreating(false); setCreateError(''); }} />

        <form onSubmit={(e) => void handleCreate(e)} className="rules-hub-form">
          <div className="grid-2" style={{ gap: 10 }}>
            <div className="field-shell">
              <label htmlFor={`${baseId}-scope`} className="muted-text" style={{ fontSize: '0.75rem', whiteSpace: 'nowrap' }}>
                {isEn ? 'Scope' : '作用域'}
              </label>
              <select
                id={`${baseId}-scope`}
                className="field-select"
                value={newScope}
                onChange={(e) => setNewScope(e.target.value as HookScope)}
              >
                {hasWorkspace ? <option value="workspace">{isEn ? 'Workspace (.Osmat/hooks/)' : '工作区 (.Osmat/hooks/)'}</option> : null}
                <option value="global">{isEn ? 'Global (~/.Osmat/hooks/)' : '全局 (~/.Osmat/hooks/)'}</option>
              </select>
            </div>
            <div className="field-shell">
              <label htmlFor={`${baseId}-event`} className="muted-text" style={{ fontSize: '0.75rem', whiteSpace: 'nowrap' }}>
                {isEn ? 'Event' : '事件'}
              </label>
              <select
                id={`${baseId}-event`}
                className="field-select mono"
                value={newEvent}
                onChange={(e) => {
                  const next = e.target.value as AgentHookEventName;
                  const prevEvent = newEvent;
                  setNewEvent(next);
                  if (newName === `${prevEvent}.mjs`) {
                    setNewName(`${next}.mjs`);
                  }
                  if (!newContent.trim() || newContent === defaultHookTemplate(prevEvent)) {
                    setNewContent(defaultHookTemplate(next));
                  }
                }}
              >
                {AGENT_HOOK_EVENT_NAMES.map((ev) => (
                  <option key={ev} value={ev}>{ev}</option>
                ))}
              </select>
            </div>
          </div>

          <div className="field-shell">
            <label htmlFor={`${baseId}-name`} className="muted-text" style={{ fontSize: '0.75rem', whiteSpace: 'nowrap' }}>
              {isEn ? 'Filename' : '文件名'}
            </label>
            <input
              id={`${baseId}-name`}
              type="text"
              className="field-input mono"
              placeholder={`${newEvent}.mjs`}
              value={newName}
              onChange={(e) => setNewName(e.target.value)}
            />
          </div>

          <div className="field-shell" style={{ alignItems: 'stretch' }}>
            <label htmlFor={`${baseId}-body`} className="visually-hidden">{isEn ? 'Hook script' : '钩子脚本'}</label>
            <textarea
              id={`${baseId}-body`}
              className="field-textarea mono"
              rows={9}
              value={newContent}
              onChange={(e) => setNewContent(e.target.value)}
            />
          </div>

          {createError ? (
            <div className="rules-hub-error" role="alert">
              <IconAlertFence size={14} />
              <span>{createError}</span>
            </div>
          ) : null}

          <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8 }}>
            <button type="submit" className="btn btn-primary btn-compact" disabled={submittingCreate || !newContent.trim()}>
              {submittingCreate ? (isEn ? 'Saving…' : '保存中…') : (isEn ? 'Create Hook' : '创建钩子')}
            </button>
          </div>
        </form>
      </div>
    );
  }

  if (selectedHook) {
    const sBadge = scopeBadge(selectedHook.scope, isEn);
    const tBadge = trustBadge(selectedHook.trustStatus, isEn);
    const needsTrust = selectedHook.scope === 'workspace' && selectedHook.trustStatus !== 'trusted';
    return (
      <div className="rules-hub-panel" data-hooks-hub-view="detail">
        <div className="settings-sub-back-bar">
          <DetailTitle title={selectedHook.name} onBack={() => { setSelectedId(null); setEditing(false); setEditError(''); setConfirmDelete(false); }} />
          <span className={sBadge.className}>{sBadge.label}</span>
          <span className="pill pill-muted mono">{selectedHook.eventName}</span>
          {selectedHook.scope === 'workspace' ? <span className={tBadge.className}>{tBadge.label}</span> : null}
        </div>

        <div className="stat-tile" style={{ gap: 8 }}>
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 10, flexWrap: 'wrap' }}>
            <div style={{ display: 'flex', flexDirection: 'column', gap: 2, minWidth: 0 }}>
              <code className="muted-text" style={{ fontSize: '0.78125rem' }}>{selectedHook.relativePath}</code>
              <span className="muted-text mono tabular" style={{ fontSize: '0.75rem' }}>
                SHA-256: {selectedHook.sha256.slice(0, 12)}
              </span>
            </div>
            <div style={{ display: 'inline-flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
              {canMutate && selectedHook.scope === 'workspace' ? (
                <button
                  type="button"
                  className={needsTrust ? 'btn btn-primary btn-compact' : 'btn btn-compact btn-subtle'}
                  disabled={trustingId === selectedHook.id}
                  onClick={() => { void handleTrust(selectedHook, needsTrust); }}
                >
                  {needsTrust ? <IconCheck size={13} /> : <IconShieldKey size={13} />}
                  <span>
                    {needsTrust
                      ? (isEn ? 'Approve Trust' : '信任此脚本')
                      : (isEn ? 'Revoke Trust' : '撤销信任')}
                  </span>
                </button>
              ) : null}
              <ModernSwitch
                checked={selectedHook.enabled}
                disabled={!canMutate || togglingId === selectedHook.id}
                onChange={(next) => { void handleToggle(selectedHook, next); }}
                ariaLabel={isEn ? `Toggle ${selectedHook.name}` : `切换钩子 ${selectedHook.name}`}
              />
            </div>
          </div>
        </div>

        {editing ? (
          <form onSubmit={(e) => void handleSaveEdit(e)} className="rules-hub-form">
            <div className="field-shell" style={{ alignItems: 'stretch' }}>
              <label htmlFor={`${baseId}-edit`} className="visually-hidden">{isEn ? 'Hook script' : '钩子脚本'}</label>
              <textarea
                id={`${baseId}-edit`}
                className="field-textarea mono"
                rows={10}
                value={editContent}
                onChange={(e) => setEditContent(e.target.value)}
              />
            </div>
            {editError ? (
              <div className="rules-hub-error" role="alert">
                <IconAlertFence size={14} />
                <span>{editError}</span>
              </div>
            ) : null}
            <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8 }}>
              <button type="button" className="btn btn-compact btn-subtle" onClick={() => { setEditing(false); setEditError(''); }}>
                {isEn ? 'Cancel' : '取消'}
              </button>
              <button type="submit" className="btn btn-primary btn-compact" disabled={savingEdit}>
                {savingEdit ? (isEn ? 'Saving…' : '保存中…') : (isEn ? 'Save Changes' : '保存更改')}
              </button>
            </div>
          </form>
        ) : (
          <>
            <ScrollableCodeRegion
              className="stat-tile mono rules-hub-preview"
              aria-label={isEn ? `Hook script for ${selectedHook.name}` : `钩子 ${selectedHook.name} 脚本预览`}
              style={{ margin: 0, whiteSpace: 'pre-wrap', wordBreak: 'break-word', fontSize: '0.8125rem' }}
            >
              {selectedHook.content || (isEn ? '(Empty script)' : '（空脚本）')}
            </ScrollableCodeRegion>
            {editError ? (
              <div className="rules-hub-error" role="alert">
                <IconAlertFence size={14} />
                <span>{editError}</span>
              </div>
            ) : null}
            {canMutate ? (
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: 8 }}>
                <button
                  type="button"
                  className="btn btn-compact btn-subtle"
                  onClick={() => { setEditContent(selectedHook.content); setEditing(true); setEditError(''); }}
                >
                  <IconEdit size={13} />
                  <span>{isEn ? 'Edit Script' : '编辑脚本'}</span>
                </button>
                <InlineConfirmDelete
                  confirming={confirmDelete}
                  busy={deleting}
                  isEn={isEn}
                  onArm={() => setConfirmDelete(true)}
                  onCancel={() => setConfirmDelete(false)}
                  onConfirm={() => { void handleDelete(); }}
                />
              </div>
            ) : null}
          </>
        )}
      </div>
    );
  }

  return (
    <div className="rules-hub-panel" data-hooks-hub-view="list">
      <div className="rules-hub-header">
        <div className="rules-hub-budget">
          <span className="pill pill-ok tabular" data-hooks-enabled-count={summary.enabledCount}>
            {isEn ? `${summary.enabledCount}/${summary.totalCount} active` : `已启用 ${summary.enabledCount}/${summary.totalCount}`}
          </span>
          {summary.untrustedCount > 0 ? (
            <span className="pill pill-warn tabular" data-hooks-untrusted-count={summary.untrustedCount}>
              {isEn ? `${summary.untrustedCount} pending trust` : `${summary.untrustedCount} 待信任`}
            </span>
          ) : null}
          <HelpTip
            label={isEn ? 'How lifecycle hooks work' : '生命周期钩子说明'}
            content={
              isEn
                ? 'Scripts in ~/.Osmat/hooks/ or .Osmat/hooks/ receive JSON on stdin and return JSON on stdout ({ cancel, contextModification, errorMessage }). Workspace scripts require SHA-256 trust approval before first run and after any edit.'
                : '位于 ~/.Osmat/hooks/ 或 .Osmat/hooks/ 的脚本通过 stdin 接收 JSON 并通过 stdout 返回 JSON（cancel、contextModification、errorMessage）。工作区脚本首次运行及每次修改后都需重新确认 SHA-256 信任。'
            }
          />
        </div>
        {canMutate ? (
          <button
            type="button"
            className="btn btn-primary btn-compact"
            onClick={() => {
              setNewEvent('PreToolUse');
              setNewName('PreToolUse.mjs');
              setNewContent(defaultHookTemplate('PreToolUse'));
              setCreating(true);
              setCreateError('');
            }}
          >
            <IconPlus size={14} />
            <span>{isEn ? 'New Hook' : '新建钩子'}</span>
          </button>
        ) : null}
      </div>

      {!isServerHub ? (
        <div className="stat-tile" data-hooks-hub-state="non-server" style={{ alignItems: 'center', textAlign: 'center', padding: '24px 16px', gap: 8 }}>
          <IconTerminal size={20} />
          <strong style={{ fontSize: '0.875rem', fontWeight: 600 }}>
            {isEn ? 'Connect to Osmat server to manage lifecycle hooks' : '连接本机 Osmat 服务以管理生命周期钩子'}
          </strong>
          <span className="muted-text" style={{ fontSize: '0.8125rem' }}>
            {isEn
              ? 'Lifecycle hooks run on the local Osmat server and are unavailable in browser-only or direct API mode.'
              : '生命周期钩子由本机 Osmat 服务加载并执行，纯浏览器或直连 API 模式下不可用。'}
          </span>
        </div>
      ) : (
        <>
          {loadError ? (
            <InlineErrorBanner
              message={loadError}
              isEn={isEn}
              retrying={loadingHooks}
              onRetry={() => { void runRefreshHooks(); }}
            />
          ) : null}
          {grouped.length === 0 ? (
            loadError ? null : loadingHooks ? (
              <div className="stat-tile" role="status" data-hooks-hub-state="loading" style={{ alignItems: 'center', textAlign: 'center', padding: '24px 16px', gap: 8 }}>
                <span className="muted-text" style={{ fontSize: '0.8125rem' }}>
                  {isEn ? 'Loading lifecycle hooks…' : '正在加载生命周期钩子…'}
                </span>
              </div>
            ) : (
              <div className="stat-tile" data-hooks-hub-state="empty" style={{ alignItems: 'center', textAlign: 'center', padding: '24px 16px', gap: 8 }}>
                <IconTerminal size={20} />
                <strong style={{ fontSize: '0.875rem', fontWeight: 600 }}>
                  {isEn ? 'No lifecycle hooks configured' : '尚未配置生命周期钩子'}
                </strong>
                <span className="muted-text" style={{ fontSize: '0.8125rem' }}>
                  {isEn
                    ? 'Add PreToolUse, PostToolUse, TaskStart, or TaskComplete scripts in ~/.Osmat/hooks/ or .Osmat/hooks/.'
                    : '可在 ~/.Osmat/hooks/ 或 .Osmat/hooks/ 中添加 PreToolUse、PostToolUse、TaskStart 或 TaskComplete 脚本。'}
                </span>
              </div>
            )
          ) : (
            <div className="rules-hub-scroll-list">
              {grouped.map((group) => (
                <section key={group.key} className="rules-hub-group">
                  <h3 className="rules-hub-group-title">{group.title}</h3>
                  <div className="rules-hub-rows">
                    {group.items.map((hook) => {
                      const sBadge = scopeBadge(hook.scope, isEn);
                      const tBadge = trustBadge(hook.trustStatus, isEn);
                      const needsTrust = hook.scope === 'workspace' && hook.trustStatus !== 'trusted';
                      return (
                        <div
                          key={hook.id}
                          className="stat-tile"
                          style={{ flexDirection: 'column', alignItems: 'stretch', gap: 8, padding: '10px 12px' }}
                          data-hook-id={hook.id}
                        >
                          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 10, minWidth: 0 }}>
                            <button
                              type="button"
                              className="rules-hub-row-main"
                              onClick={() => { setSelectedId(hook.id); setEditing(false); setEditError(''); }}
                            >
                              <div className="rules-hub-row-top">
                                <IconTerminal size={14} />
                                <strong className="mono" style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', maxWidth: '100%' }}>
                                  {hook.name}
                                </strong>
                                <span className={sBadge.className}>{sBadge.label}</span>
                                {hook.scope === 'workspace' ? <span className={tBadge.className}>{tBadge.label}</span> : null}
                              </div>
                              <div className="rules-hub-row-meta" style={{ flexWrap: 'nowrap', minWidth: 0 }}>
                                <span
                                  className="muted-text mono"
                                  title={hook.relativePath}
                                  style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', minWidth: 0, flex: '1 1 auto' }}
                                >
                                  {hook.relativePath}
                                </span>
                                <span className="muted-text mono" style={{ flexShrink: 0 }}>{hook.eventName}</span>
                              </div>
                            </button>
                            <div className="rules-hub-row-actions">
                              <ModernSwitch
                                checked={hook.enabled}
                                disabled={!canMutate || togglingId === hook.id}
                                onChange={(next) => { void handleToggle(hook, next); }}
                                ariaLabel={isEn ? `Toggle ${hook.name}` : `切换钩子 ${hook.name}`}
                              />
                              <button
                                type="button"
                                className="btn btn-compact btn-subtle"
                                aria-label={isEn ? `Inspect ${hook.name}` : `查看 ${hook.name}`}
                                onClick={() => { setSelectedId(hook.id); setEditing(false); setEditError(''); }}
                              >
                                <IconChevronRight size={14} />
                              </button>
                            </div>
                          </div>
                          {canMutate && needsTrust ? (
                            <div
                              style={{
                                display: 'flex',
                                alignItems: 'center',
                                justifyContent: 'space-between',
                                gap: 8,
                                paddingTop: 8,
                                borderTop: '1px solid var(--remote-line)',
                              }}
                            >
                              <span className="muted-text mono tabular" style={{ fontSize: '0.75rem', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                                SHA-256: {hook.sha256.slice(0, 12)}
                              </span>
                              <button
                                type="button"
                                className="btn btn-compact btn-primary"
                                style={{ flexShrink: 0 }}
                                disabled={trustingId === hook.id}
                                onClick={() => { void handleTrust(hook, true); }}
                              >
                                <IconShieldKey size={13} />
                                <span>{isEn ? 'Approve Trust' : '信任此脚本'}</span>
                              </button>
                            </div>
                          ) : null}
                        </div>
                      );
                    })}
                  </div>
                </section>
              ))}
            </div>
          )}
        </>
      )}
    </div>
  );
}
