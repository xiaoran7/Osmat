/**
 * Osmat Client-Synced Prompt Snippets Library Panel (`PromptSnippetsPanel.tsx`).
 * - Works across all four runtime modes (`server-hub`, `android-standalone`, `browser-local`, `platform-gateway`)
 * - Persists via `store.updateSettings({ promptSnippets })`
 * - Supports search, reordering, create/edit/delete, and per-agent scoping
 * Author: Tanner
 */
import { useEffect, useId, useMemo, useState, type FormEvent } from 'react';
import { extractPromptVariables } from '@osmat/harness/prompt-variables';
import '../styles/prompt-library.css';
import { MAX_PROMPT_SNIPPETS, normalizePromptSnippets, type PromptSnippet } from '@osmat/protocol';
import {
  createPromptSnippetItem,
  deletePromptSnippetItem,
  filterPromptSnippets,
  movePromptSnippetItem,
  updatePromptSnippetItem,
} from '../state/promptSnippetsStore';
import type { OsmatProductStore } from '../types/product';
import {
  IconAlertFence,
  IconArrowDown,
  IconArrowUp,
  IconChevronRight,
  IconEdit,
  IconFileText,
  IconPlus,
  IconSearch,
} from './Icons';
import { InlineConfirmDelete } from './InlineConfirmDelete';
import { registerOverlayBackHandler } from './Primitives';
import { DetailTitle } from './DetailTitle';
import { ScrollableCodeRegion } from './ScrollableCodeRegion';

export interface PromptSnippetsPanelProps {
  store: OsmatProductStore;
  isEn: boolean;
}

const KNOWN_AGENT_OPTIONS: ReadonlyArray<{ id: string; label: string }> = [
  { id: 'osmat', label: 'Osmat' },
  { id: 'codex', label: 'Codex' },
  { id: 'claude', label: 'Claude' },
  { id: 'opencode', label: 'OpenCode' },
  { id: 'gemini', label: 'Gemini' },
];

export function PromptSnippetsPanel({ store, isEn }: PromptSnippetsPanelProps) {
  const baseId = useId().replace(/:/g, '');
  const snippets = store.settings?.promptSnippets ?? [];
  const normalizedCount = useMemo(() => normalizePromptSnippets(snippets).length, [snippets]);
  const atSnippetLimit = normalizedCount >= MAX_PROMPT_SNIPPETS;
  const limitReachedMessage = isEn
    ? `Prompt library limit reached (${MAX_PROMPT_SNIPPETS}). Delete an existing prompt before adding a new one.`
    : `提示词库已达上限（${MAX_PROMPT_SNIPPETS} 条），请先删除旧条目再新建。`;

  const [query, setQuery] = useState('');
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);
  const [editing, setEditing] = useState(false);
  const [saving, setSaving] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [formError, setFormError] = useState('');

  const [title, setTitle] = useState('');
  const [description, setDescription] = useState('');
  const [body, setBody] = useState('');
  const [agentIds, setAgentIds] = useState<string[]>([]);

  const agentOptions = useMemo(() => {
    const map = new Map<string, string>();
    for (const a of store.agents ?? []) map.set(a.id, a.label || a.id);
    for (const a of KNOWN_AGENT_OPTIONS) {
      if (!map.has(a.id)) map.set(a.id, a.label);
    }
    return Array.from(map.entries()).map(([id, label]) => ({ id, label }));
  }, [store.agents]);

  const selectedSnippet = useMemo(
    () => (selectedId ? snippets.find((s) => s.id === selectedId) ?? null : null),
    [snippets, selectedId],
  );

  const filteredSnippets = useMemo(
    () => filterPromptSnippets(snippets, { query, includeOtherAgents: true }),
    [snippets, query],
  );

  useEffect(() => {
    if (!creating && !selectedSnippet) return;
    return registerOverlayBackHandler(() => {
      if (confirmDelete) { setConfirmDelete(false); return; }
      if (editing) { setEditing(false); setFormError(''); return; }
      if (creating) { setCreating(false); setFormError(''); return; }
      setSelectedId(null);
    });
  }, [confirmDelete, creating, editing, selectedSnippet]);

  const toggleAgentScope = (agentId: string) => {
    setAgentIds((prev) => (prev.includes(agentId) ? prev.filter((id) => id !== agentId) : [...prev, agentId]));
  };

  const persistSnippets = async (next: PromptSnippet[]): Promise<boolean> => {
    setSaving(true);
    setFormError('');
    try {
      const ok = await store.updateSettings({ promptSnippets: next });
      if (!ok) setFormError(isEn ? 'Could not save prompt library. Try again.' : '保存提示词库失败，请重试');
      return ok;
    } finally {
      setSaving(false);
    }
  };

  const handleCreate = async (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    if (saving) return;
    if (atSnippetLimit) {
      setFormError(limitReachedMessage);
      return;
    }
    if (!title.trim()) {
      setFormError(isEn ? 'Prompt title cannot be empty.' : '提示词标题不能为空。');
      return;
    }
    if (!body.trim()) {
      setFormError(isEn ? 'Prompt body cannot be empty.' : '提示词正文不能为空。');
      return;
    }
    const next = createPromptSnippetItem(snippets, { title, description, body, agentIds });
    if (next.length <= normalizedCount) {
      setFormError(limitReachedMessage);
      return;
    }
    if (await persistSnippets(next)) {
      setTitle('');
      setDescription('');
      setBody('');
      setAgentIds([]);
      setCreating(false);
    }
  };

  const handleStartEdit = (snippet: PromptSnippet) => {
    setConfirmDelete(false);
    setTitle(snippet.title);
    setDescription(snippet.description);
    setBody(snippet.body);
    setAgentIds([...snippet.agentIds]);
    setFormError('');
    setEditing(true);
  };

  const handleSaveEdit = async (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    if (!selectedSnippet || saving) return;
    if (!title.trim() || !body.trim()) {
      setFormError(isEn ? 'Title and prompt body are required.' : '标题和提示词正文均不能为空。');
      return;
    }
    const next = updatePromptSnippetItem(snippets, selectedSnippet.id, { title, description, body, agentIds });
    if (await persistSnippets(next)) {
      setEditing(false);
    }
  };

  const handleDelete = async (snippet: PromptSnippet) => {
    if (saving) return;
    setConfirmDelete(false);
    const next = deletePromptSnippetItem(snippets, snippet.id);
    if (await persistSnippets(next)) {
      setSelectedId(null);
      setEditing(false);
    }
  };

  const handleMove = async (id: string, direction: 'up' | 'down') => {
    if (saving) return;
    const next = movePromptSnippetItem(snippets, id, direction);
    await persistSnippets(next);
  };

  const renderAgentSelector = () => (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
      <span className="muted-text" style={{ fontSize: '0.75rem', fontWeight: 500 }}>
        {isEn ? 'Agent scope' : '适用 Agent'}
      </span>
      <div className="prompt-snippet-agents" role="group" aria-label={isEn ? 'Agent scope' : '适用 Agent'}>
        <button
          type="button"
          className={`prompt-agent-chip${agentIds.length === 0 ? ' is-selected' : ''}`}
          aria-pressed={agentIds.length === 0}
          onClick={() => setAgentIds([])}
        >
          {isEn ? 'All agents' : '全部 Agent'}
        </button>
        {agentOptions.map((agent) => {
          const active = agentIds.includes(agent.id);
          return (
            <button
              key={agent.id}
              type="button"
              className={`prompt-agent-chip${active ? ' is-selected' : ''}`}
              aria-pressed={active}
              onClick={() => toggleAgentScope(agent.id)}
            >
              {agent.label}
            </button>
          );
        })}
      </div>
    </div>
  );

  if (creating) {
    return (
      <div className="prompt-snippets-section">
        <DetailTitle title={isEn ? 'New Prompt Snippet' : '新建提示词'} onBack={() => { setCreating(false); setFormError(''); }} />

        <form onSubmit={(e) => void handleCreate(e)} style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
          <div className="grid-2" style={{ gap: 10 }}>
            <div className="field-shell">
              <label htmlFor={`${baseId}-ps-title`} className="visually-hidden">{isEn ? 'Title' : '标题'}</label>
              <input
                id={`${baseId}-ps-title`}
                type="text"
                className="field-input"
                placeholder={isEn ? 'Prompt title (e.g. PR Security Review)' : '提示词标题（例如：PR 安全审查）'}
                value={title}
                onChange={(e) => setTitle(e.target.value)}
              />
            </div>
            <div className="field-shell">
              <label htmlFor={`${baseId}-ps-desc`} className="visually-hidden">{isEn ? 'Description' : '简短说明'}</label>
              <input
                id={`${baseId}-ps-desc`}
                type="text"
                className="field-input"
                placeholder={isEn ? 'Optional short summary' : '可选简短说明'}
                value={description}
                onChange={(e) => setDescription(e.target.value)}
              />
            </div>
          </div>

          <div className="field-shell" style={{ alignItems: 'stretch' }}>
            <label htmlFor={`${baseId}-ps-body`} className="visually-hidden">{isEn ? 'Prompt body' : '提示词正文'}</label>
            <textarea
              id={`${baseId}-ps-body`}
              className="field-textarea mono"
              rows={5}
              placeholder={isEn ? 'Use {{branch=main}} or ${focus} for inline variables…' : '支持使用 {{branch=main}} 或 ${focus} 定义行内变量…'}
              value={body}
              onChange={(e) => setBody(e.target.value)}
            />
          </div>

          {renderAgentSelector()}

          {formError ? (
            <div role="alert" style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: '0.78125rem', color: 'var(--danger-ink)' }}>
              <IconAlertFence size={14} /><span>{formError}</span>
            </div>
          ) : null}

          <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8 }}>
            <button type="submit" className="btn btn-compact btn-primary" disabled={saving || !title.trim() || !body.trim()}>
              <span>{saving ? (isEn ? 'Saving…' : '保存中…') : (isEn ? 'Save Prompt' : '保存提示词')}</span>
            </button>
          </div>
        </form>
      </div>
    );
  }

  if (selectedSnippet) {
    const vars = extractPromptVariables(selectedSnippet.body);
    return (
      <div className="prompt-snippets-section">
        <DetailTitle title={selectedSnippet.title} onBack={() => { setSelectedId(null); setEditing(false); setConfirmDelete(false); setFormError(''); }} />

        {editing ? (
          <form onSubmit={(e) => void handleSaveEdit(e)} style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
            <div className="grid-2" style={{ gap: 10 }}>
              <div className="field-shell">
                <label htmlFor={`${baseId}-edit-title`} className="visually-hidden">{isEn ? 'Title' : '标题'}</label>
                <input id={`${baseId}-edit-title`} type="text" className="field-input" value={title} onChange={(e) => setTitle(e.target.value)} />
              </div>
              <div className="field-shell">
                <label htmlFor={`${baseId}-edit-desc`} className="visually-hidden">{isEn ? 'Description' : '简短说明'}</label>
                <input id={`${baseId}-edit-desc`} type="text" className="field-input" value={description} onChange={(e) => setDescription(e.target.value)} />
              </div>
            </div>
            <div className="field-shell" style={{ alignItems: 'stretch' }}>
              <label htmlFor={`${baseId}-edit-body`} className="visually-hidden">{isEn ? 'Prompt body' : '提示词正文'}</label>
              <textarea id={`${baseId}-edit-body`} className="field-textarea mono" rows={6} value={body} onChange={(e) => setBody(e.target.value)} />
            </div>
            {renderAgentSelector()}
            {formError ? (
              <div role="alert" style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: '0.78125rem', color: 'var(--danger-ink)' }}>
                <IconAlertFence size={14} /><span>{formError}</span>
              </div>
            ) : null}
            <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8 }}>
              <button type="button" className="btn btn-compact btn-subtle" onClick={() => { setEditing(false); setFormError(''); }}>
                <span>{isEn ? 'Cancel' : '取消'}</span>
              </button>
              <button type="submit" className="btn btn-compact btn-primary" disabled={saving || !title.trim() || !body.trim()}>
                <span>{saving ? (isEn ? 'Saving…' : '保存中…') : (isEn ? 'Save Changes' : '保存修改')}</span>
              </button>
            </div>
          </form>
        ) : (
          <>
            {selectedSnippet.description ? (
              <p className="muted-text" style={{ margin: 0, fontSize: '0.84375rem' }}>{selectedSnippet.description}</p>
            ) : null}
            <div className="prompt-snippet-agents">
              <span className="pill pill-muted">
                {selectedSnippet.agentIds.length === 0
                  ? (isEn ? 'All agents' : '全部 Agent')
                  : selectedSnippet.agentIds.join(', ')}
              </span>
              {vars.map((v) => (
                <span key={v.name} className="pill pill-ok mono">{`{{${v.name}}}`}</span>
              ))}
            </div>
            <ScrollableCodeRegion
              className="stat-tile mono"
              aria-label={isEn ? 'Prompt snippet preview' : '提示词正文预览'}
              style={{ margin: 0, whiteSpace: 'pre-wrap', wordBreak: 'break-word', fontSize: '0.78125rem', maxHeight: 220, overflowY: 'auto' }}
            >
              {selectedSnippet.body}
            </ScrollableCodeRegion>
            <div style={{ display: 'flex', justifyContent: 'flex-end', flexWrap: 'wrap', gap: 8 }}>
              <button type="button" className="btn btn-compact btn-subtle" disabled={saving} onClick={() => handleStartEdit(selectedSnippet)}>
                <IconEdit size={14} />
                <span>{isEn ? 'Edit' : '编辑'}</span>
              </button>
              <InlineConfirmDelete
                confirming={confirmDelete}
                busy={saving}
                isEn={isEn}
                onArm={() => setConfirmDelete(true)}
                onCancel={() => setConfirmDelete(false)}
                onConfirm={() => void handleDelete(selectedSnippet)}
              />
            </div>
          </>
        )}
      </div>
    );
  }

  const canReorder = !query.trim() && filteredSnippets.length > 1;

  return (
    <div className="prompt-snippets-section">
      <div className="prompt-snippets-toolbar">
        <div className="field-shell prompt-snippets-search">
          <IconSearch size={14} />
          <label htmlFor={`${baseId}-ps-search`} className="visually-hidden">{isEn ? 'Search prompt library' : '搜索提示词库'}</label>
          <input
            id={`${baseId}-ps-search`}
            type="text"
            className="field-input"
            placeholder={isEn ? 'Search synced prompts…' : '搜索同步提示词…'}
            value={query}
            onChange={(e) => setQuery(e.target.value)}
          />
        </div>
        <button
          type="button"
          className="btn btn-compact btn-primary"
          disabled={atSnippetLimit}
          title={atSnippetLimit ? limitReachedMessage : undefined}
          onClick={() => {
            if (atSnippetLimit) return;
            setTitle('');
            setDescription('');
            setBody('');
            setAgentIds([]);
            setFormError('');
            setCreating(true);
          }}
        >
          <IconPlus size={14} />
          <span>{isEn ? 'New Prompt' : '新建提示词'}</span>
        </button>
      </div>

      {atSnippetLimit ? (
        <div role="status" style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: '0.78125rem', color: 'var(--danger-ink)' }}>
          <IconAlertFence size={14} />
          <span>{limitReachedMessage}</span>
        </div>
      ) : null}

      {filteredSnippets.length === 0 ? (
        <div className="stat-tile" style={{ gap: 4 }}>
          <strong style={{ fontSize: '0.84375rem', fontWeight: 600 }}>
            {snippets.length === 0
              ? (isEn ? 'No synced prompts yet' : '暂无同步提示词')
              : (isEn ? 'No matching prompts' : '未找到匹配的提示词')}
          </strong>
          <span className="muted-text" style={{ fontSize: '0.78125rem' }}>
            {isEn
              ? 'Save reusable prompts with {{var}} or ${var} placeholders for quick insertion from any composer.'
              : '保存带 {{var}} 或 ${var} 变量的常用提示词，在任意输入框工具栏一键插入并填参。'}
          </span>
        </div>
      ) : (
        <div className="ht-section-card">
          {filteredSnippets.map((snippet, idx) => {
            const varCount = extractPromptVariables(snippet.body).length;
            return (
              <div key={snippet.id}>
                {idx > 0 ? <div className="ht-divider" /> : null}
                <div className="prompt-snippet-row">
                  <button
                    type="button"
                    className="ht-row ht-row-interactive"
                    style={{ flex: 1, minWidth: 0 }}
                    onClick={() => { setSelectedId(snippet.id); setEditing(false); setConfirmDelete(false); setFormError(''); }}
                  >
                    <span className="ht-icon-tile">
                      <IconFileText size={15} />
                    </span>
                    <span className="ht-row-main">
                      <span className="ht-row-title" style={{ display: 'inline-flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                        <span>{snippet.title}</span>
                        {varCount > 0 ? (
                          <span className="pill pill-ok tabular">{isEn ? `${varCount} vars` : `${varCount} 变量`}</span>
                        ) : null}
                        {snippet.agentIds.length > 0 ? (
                          <span className="pill pill-muted">{snippet.agentIds.join(', ')}</span>
                        ) : null}
                      </span>
                      <span className="ht-row-detail">{snippet.description || snippet.body}</span>
                    </span>
                    <span className="ht-row-end">
                      <IconChevronRight size={15} />
                    </span>
                  </button>
                  {canReorder ? (
                    <div className="prompt-snippet-reorder">
                      <button
                        type="button"
                        className="composer-prompt-icon-btn"
                        disabled={saving || idx === 0}
                        aria-label={isEn ? `Move ${snippet.title} up` : `上移 ${snippet.title}`}
                        onClick={() => void handleMove(snippet.id, 'up')}
                      >
                        <IconArrowUp size={14} />
                      </button>
                      <button
                        type="button"
                        className="composer-prompt-icon-btn"
                        disabled={saving || idx === filteredSnippets.length - 1}
                        aria-label={isEn ? `Move ${snippet.title} down` : `下移 ${snippet.title}`}
                        onClick={() => void handleMove(snippet.id, 'down')}
                      >
                        <IconArrowDown size={14} />
                      </button>
                    </div>
                  ) : null}
                </div>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
