/**
 * Osmat File-Backed Markdown Slash Commands Catalog Tab (`CommandsHubTab.tsx`).
 * Extracted from `PromptSkillsMemoryPage.tsx` to keep all components cleanly under 800 lines.
 * - Lists global (`~/.Osmat/commands/*.md`) and project (`<workspace>/.Osmat/commands/*.md`) commands
 * - Allows creating, editing, and deleting global commands
 * - Displays project commands read-only with file path and git guidance
 * Author: Tanner
 */
import { useEffect, useId, useMemo, useRef, useState, type FormEvent } from 'react';
import { validateSlashCommandSlug } from '@osmat/harness/slash-commands';
import type { SlashCommandDocument } from '@osmat/protocol';
import type { OsmatProductStore } from '../types/product';
import {
  IconAlertFence,
  IconChevronRight,
  IconEdit,
  IconPlus,
  IconSlash,
} from './Icons';
import { InlineConfirmDelete } from './InlineConfirmDelete';
import { registerOverlayBackHandler } from './Primitives';
import { DetailTitle } from './DetailTitle';
import { PromptSnippetsPanel } from './PromptSnippetsPanel';
import { ScrollableCodeRegion } from './ScrollableCodeRegion';

export interface CommandsHubTabProps {
  store: OsmatProductStore;
  isEn: boolean;
}

function formatScopeBadge(scope: SlashCommandDocument['scope'], isEn: boolean): { label: string; className: string } {
  if (scope === 'project') {
    return { label: isEn ? 'Project' : '项目', className: 'pill pill-ok' };
  }
  return { label: isEn ? 'Global' : '全局', className: 'pill pill-muted' };
}

export function CommandsHubTab({ store, isEn }: CommandsHubTabProps) {
  const baseId = useId().replace(/:/g, '');
  const commands = store.commands ?? [];
  const canMutate = store.connectionMode === 'server-hub' && Boolean(store.createCommand);

  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);
  const [editing, setEditing] = useState(false);

  const [newSlug, setNewSlug] = useState('');
  const [newDescription, setNewDescription] = useState('');
  const [newBody, setNewBody] = useState('');
  const [createError, setCreateError] = useState('');
  const [submittingCreate, setSubmittingCreate] = useState(false);

  const [editDescription, setEditDescription] = useState('');
  const [editBody, setEditBody] = useState('');
  const [editError, setEditError] = useState('');
  const [savingEdit, setSavingEdit] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);

  const detailScopeKey = `${selectedId ?? ''}\0${store.connectionMode}\0${store.gatewayBaseUrl ?? ''}\0${store.selectedWorkspacePath ?? ''}`;
  const detailSessionRef = useRef({ key: detailScopeKey, seq: 0 });
  if (detailSessionRef.current.key !== detailScopeKey) {
    detailSessionRef.current = { key: detailScopeKey, seq: detailSessionRef.current.seq + 1 };
  }

  useEffect(() => {
    void store.refreshCommands?.();
  }, [store.refreshCommands, store.selectedWorkspacePath, store.connectionMode]);

  useEffect(() => {
    setEditing(false);
    setEditError('');
    setSavingEdit(false);
    setDeleting(false);
    setConfirmDelete(false);
    return () => {
      detailSessionRef.current.seq += 1;
    };
  }, [selectedId, store.connectionMode, store.gatewayBaseUrl, store.selectedWorkspacePath]);

  const selectedCommand = useMemo(
    () => (selectedId ? commands.find((cmd) => cmd.id === selectedId) ?? null : null),
    [commands, selectedId],
  );

  useEffect(() => {
    if (!creating && !selectedCommand) return;
    return registerOverlayBackHandler(() => {
      if (confirmDelete) {
        setConfirmDelete(false);
        return;
      }
      if (editing) {
        setEditing(false);
        setEditError('');
        return;
      }
      if (creating) {
        setCreating(false);
        setCreateError('');
        return;
      }
      setSelectedId(null);
    });
  }, [confirmDelete, creating, editing, selectedCommand]);

  const handleCreate = async (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    if (!store.createCommand || submittingCreate) return;
    const cleanSlug = newSlug.trim().replace(/^\/+/, '');
    const slugCheck = validateSlashCommandSlug(cleanSlug);
    if (!slugCheck.ok) {
      setCreateError(
        slugCheck.code === 'reserved_builtin'
          ? (isEn ? `Command "/${cleanSlug}" is reserved by a built-in command.` : `命令 "/${cleanSlug}" 为内置命令保留，不可覆盖。`)
          : (isEn ? 'Use lowercase letters, numbers, "-" or "_" (e.g. standup, review-pr).' : '命令名仅支持小写字母、数字、连字符 "-" 或下划线 "_"（例如 standup、review-pr）。'),
      );
      return;
    }
    if (!newBody.trim()) {
      setCreateError(isEn ? 'Command prompt body cannot be empty.' : '命令模板正文不能为空。');
      return;
    }
    setSubmittingCreate(true);
    setCreateError('');
    try {
      const res = await store.createCommand({
        id: slugCheck.id,
        description: newDescription.trim(),
        body: newBody.trim(),
      });
      if (res.ok) {
        setNewSlug('');
        setNewDescription('');
        setNewBody('');
        setCreating(false);
      } else if (res.error) {
        setCreateError(res.error);
      }
    } finally {
      setSubmittingCreate(false);
    }
  };

  const handleStartEdit = (cmd: SlashCommandDocument) => {
    setConfirmDelete(false);
    setEditDescription(cmd.description);
    setEditBody(cmd.body);
    setEditError('');
    setEditing(true);
  };

  const handleSaveEdit = async (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    if (!selectedCommand || !store.patchCommand || savingEdit) return;
    if (!editBody.trim()) {
      setEditError(isEn ? 'Command prompt body cannot be empty.' : '命令模板正文不能为空。');
      return;
    }
    const sessionSeq = detailSessionRef.current.seq;
    setSavingEdit(true);
    setEditError('');
    try {
      const res = await store.patchCommand(selectedCommand.id, {
        description: editDescription.trim(),
        body: editBody.trim(),
      });
      if (detailSessionRef.current.seq !== sessionSeq) return;
      if (res.ok) {
        setEditing(false);
      } else if (res.error) {
        setEditError(res.error);
      }
    } finally {
      if (detailSessionRef.current.seq === sessionSeq) {
        setSavingEdit(false);
      }
    }
  };

  const handleDelete = async (cmd: SlashCommandDocument) => {
    if (!store.deleteCommand || deleting) return;
    const sessionSeq = detailSessionRef.current.seq;
    setDeleting(true);
    setConfirmDelete(false);
    setEditError('');
    try {
      const res = await store.deleteCommand(cmd.id);
      if (detailSessionRef.current.seq !== sessionSeq) return;
      if (res.ok) {
        setSelectedId(null);
        setEditing(false);
      } else {
        setEditError(res.error || (isEn ? 'Could not delete command. Try again.' : '删除命令失败，请重试'));
      }
    } finally {
      if (detailSessionRef.current.seq === sessionSeq) {
        setDeleting(false);
      }
    }
  };

  if (creating) {
    return (
      <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
        <DetailTitle title={isEn ? 'Add Global Command' : '新建全局命令'} onBack={() => { setCreating(false); setCreateError(''); }} />

        <form onSubmit={(e) => void handleCreate(e)} style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
          <div className="grid-2" style={{ gap: 10 }}>
            <div className="field-shell">
              <label htmlFor={`${baseId}-cmd-slug`} className="muted-text" style={{ fontSize: '0.8125rem', fontWeight: 600 }}>/</label>
              <input
                id={`${baseId}-cmd-slug`}
                type="text"
                className="field-input mono"
                placeholder={isEn ? 'standup or review-pr' : '例如 standup 或 review-pr'}
                value={newSlug}
                onChange={(e) => setNewSlug(e.target.value)}
              />
            </div>
            <div className="field-shell">
              <label htmlFor={`${baseId}-cmd-desc`} className="visually-hidden">{isEn ? 'Description' : '命令说明'}</label>
              <input
                id={`${baseId}-cmd-desc`}
                type="text"
                className="field-input"
                placeholder={isEn ? 'Short description shown in / menu' : '在 / 补全菜单中显示的简短说明'}
                value={newDescription}
                onChange={(e) => setNewDescription(e.target.value)}
              />
            </div>
          </div>

          <div className="field-shell" style={{ alignItems: 'stretch' }}>
            <label htmlFor={`${baseId}-cmd-body`} className="visually-hidden">{isEn ? 'Markdown prompt body' : 'Markdown 模板正文'}</label>
            <textarea
              id={`${baseId}-cmd-body`}
              className="field-textarea mono"
              rows={6}
              placeholder={isEn ? 'Write Markdown prompt instructions. Use $ARGUMENTS where trailing text should be inserted…' : '编写 Markdown 提示词模板，可使用 $ARGUMENTS 插入命令后的参数文本…'}
              value={newBody}
              onChange={(e) => setNewBody(e.target.value)}
            />
          </div>

          {createError ? (
            <div style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: '0.78125rem', color: 'var(--danger-ink)' }}>
              <IconAlertFence size={14} /><span>{createError}</span>
            </div>
          ) : null}

          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: 8 }}>
            <span className="muted-text" style={{ fontSize: '0.75rem' }}>
              {isEn ? 'Saved to ~/.Osmat/commands/<name>.md' : '保存至 ~/.Osmat/commands/<名称>.md'}
            </span>
            <button type="submit" className="btn btn-compact btn-primary" disabled={submittingCreate || !newSlug.trim() || !newBody.trim()}>
              <span>{submittingCreate ? (isEn ? 'Saving…' : '保存中…') : (isEn ? 'Create Command' : '创建命令')}</span>
            </button>
          </div>
        </form>
      </div>
    );
  }

  if (selectedCommand) {
    const scopeBadge = formatScopeBadge(selectedCommand.scope, isEn);
    const isProject = selectedCommand.scope === 'project';
    return (
      <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
        <div className="settings-sub-back-bar">
          <DetailTitle title={`/${selectedCommand.id}`} onBack={() => { setSelectedId(null); setEditing(false); setConfirmDelete(false); setEditError(''); }} />
          <span className={scopeBadge.className}>{scopeBadge.label}</span>
        </div>

        {selectedCommand.filePath ? (
          <div className="stat-tile" style={{ gap: 4 }}>
            <span className="muted-text" style={{ fontSize: '0.75rem' }}>{isEn ? 'Source file' : '源文件路径'}</span>
            <code className="mono" style={{ fontSize: '0.78125rem', wordBreak: 'break-all' }}>{selectedCommand.filePath}</code>
          </div>
        ) : null}

        {isProject ? (
          <div className="stat-tile" role="status" style={{ gap: 4 }}>
            <strong style={{ fontSize: '0.8125rem', fontWeight: 600 }}>
              {isEn ? 'Read-only project command' : '项目命令（只读）'}
            </strong>
            <span className="muted-text" style={{ fontSize: '0.78125rem' }}>
              {isEn
                ? 'Project commands in <workspace>/.Osmat/commands/ are tracked by git. Edit the workspace Markdown file directly to update or remove this command.'
                : '工作区 <workspace>/.Osmat/commands/ 下的项目命令由 Git 版本控制管理，界面禁止覆盖。请直接编辑工作区中的 Markdown 文件。'}
            </span>
          </div>
        ) : null}

        {editing && !isProject ? (
          <form onSubmit={(e) => void handleSaveEdit(e)} style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
            <div className="field-shell">
              <label htmlFor={`${baseId}-edit-desc`} className="visually-hidden">{isEn ? 'Description' : '命令说明'}</label>
              <input
                id={`${baseId}-edit-desc`}
                type="text"
                className="field-input"
                placeholder={isEn ? 'Short description' : '简短说明'}
                value={editDescription}
                onChange={(e) => setEditDescription(e.target.value)}
              />
            </div>
            <div className="field-shell" style={{ alignItems: 'stretch' }}>
              <label htmlFor={`${baseId}-edit-body`} className="visually-hidden">{isEn ? 'Markdown prompt body' : 'Markdown 模板正文'}</label>
              <textarea
                id={`${baseId}-edit-body`}
                className="field-textarea mono"
                rows={7}
                value={editBody}
                onChange={(e) => setEditBody(e.target.value)}
              />
            </div>
            {editError ? (
              <div style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: '0.78125rem', color: 'var(--danger-ink)' }}>
                <IconAlertFence size={14} /><span>{editError}</span>
              </div>
            ) : null}
            <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8 }}>
              <button type="button" className="btn btn-compact btn-subtle" onClick={() => { setEditing(false); setEditError(''); }}>
                <span>{isEn ? 'Cancel' : '取消'}</span>
              </button>
              <button type="submit" className="btn btn-compact btn-primary" disabled={savingEdit || !editBody.trim()}>
                <span>{savingEdit ? (isEn ? 'Saving…' : '保存中…') : (isEn ? 'Save Changes' : '保存修改')}</span>
              </button>
            </div>
          </form>
        ) : (
          <>
            {selectedCommand.description ? (
              <p className="muted-text" style={{ margin: 0, fontSize: '0.84375rem' }}>{selectedCommand.description}</p>
            ) : null}
            <ScrollableCodeRegion
              className="stat-tile mono"
              aria-label={isEn ? 'Command template preview' : '命令模板预览'}
              style={{
                margin: 0,
                whiteSpace: 'pre-wrap',
                wordBreak: 'break-word',
                fontSize: '0.78125rem',
                maxHeight: 240,
                overflowY: 'auto',
              }}
            >
              {selectedCommand.body}
            </ScrollableCodeRegion>
            {editError ? (
              <div role="alert" style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: '0.78125rem', color: 'var(--danger-ink)' }}>
                <IconAlertFence size={14} /><span>{editError}</span>
              </div>
            ) : null}
            {!isProject && canMutate ? (
              <div style={{ display: 'flex', justifyContent: 'flex-end', flexWrap: 'wrap', gap: 8 }}>
                <button
                  type="button"
                  className="btn btn-compact btn-subtle"
                  disabled={deleting}
                  onClick={() => handleStartEdit(selectedCommand)}
                >
                  <IconEdit size={14} />
                  <span>{isEn ? 'Edit' : '编辑'}</span>
                </button>
                <InlineConfirmDelete
                  confirming={confirmDelete}
                  busy={deleting}
                  isEn={isEn}
                  onArm={() => {
                    setEditError('');
                    setConfirmDelete(true);
                  }}
                  onCancel={() => setConfirmDelete(false)}
                  onConfirm={() => void handleDelete(selectedCommand)}
                />
              </div>
            ) : null}
          </>
        )}
      </div>
    );
  }

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
      <PromptSnippetsPanel store={store} isEn={isEn} />

      <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
          <strong style={{ fontSize: '0.84375rem', fontWeight: 600 }}>
            {isEn ? 'Slash Commands (.Osmat/commands)' : '斜杠命令（.Osmat/commands）'}
          </strong>
          {canMutate ? (
            <button
              type="button"
              className="btn btn-compact btn-subtle"
              onClick={() => { setCreating(true); setCreateError(''); }}
            >
              <IconPlus size={14} />
              <span>{isEn ? 'Add Global Command' : '新建全局命令'}</span>
            </button>
          ) : null}
        </div>
      {commands.length === 0 ? (
        <div className="stat-tile" style={{ gap: 6 }}>
          <strong style={{ fontSize: '0.875rem', fontWeight: 600 }}>
            {isEn ? 'No custom slash commands yet' : '暂无自定义斜杠命令'}
          </strong>
          <span className="muted-text" style={{ fontSize: '0.78125rem' }}>
            {isEn
              ? 'Add Markdown files to ~/.Osmat/commands/ (global) or <workspace>/.Osmat/commands/ (project), or create a global command above. Use $ARGUMENTS or {{var}} placeholders.'
              : '在 ~/.Osmat/commands/（全局）或 <workspace>/.Osmat/commands/（项目）中放置 Markdown 文件，或在上方新建全局命令。正文中可用 $ARGUMENTS 或 {{var}} 占位符。'}
          </span>
        </div>
      ) : (
        <div className="ht-section-card">
          {commands.map((cmd, idx) => {
            const scopeBadge = formatScopeBadge(cmd.scope, isEn);
            return (
              <div key={cmd.id}>
                {idx > 0 ? <div className="ht-divider" /> : null}
                <button
                  type="button"
                  className="ht-row ht-row-interactive"
                  style={{ width: '100%' }}
                  onClick={() => { setSelectedId(cmd.id); setEditing(false); setConfirmDelete(false); setEditError(''); }}
                >
                  <span className="ht-icon-tile">
                    <IconSlash size={15} />
                  </span>
                  <span className="ht-row-main">
                    <span className="ht-row-title" style={{ display: 'inline-flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                      <span className="mono">/{cmd.id}</span>
                      <span className={scopeBadge.className}>{scopeBadge.label}</span>
                    </span>
                    <span className="ht-row-detail">{cmd.description}</span>
                  </span>
                  <span className="ht-row-end">
                    <IconChevronRight size={15} />
                  </span>
                </button>
              </div>
            );
          })}
        </div>
      )}
      </div>
    </div>
  );
}
