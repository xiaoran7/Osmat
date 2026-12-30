/**
 * Osmat Assistant Personas Management Panel (`AssistantPersonasPanel.tsx`).
 * - Works across all runtime modes via `store.updateSettings({ assistantPersonas })`
 * - Supports search, create, edit, reorder, and delete with bounded validation
 * Author: Tanner
 */
import { useEffect, useId, useMemo, useState, type FormEvent } from 'react';
import { UserRound } from 'lucide-react';
import {
  MAX_ASSISTANT_PERSONAS,
  createAssistantPersonaItem,
  deleteAssistantPersonaItem,
  filterAssistantPersonas,
  moveAssistantPersonaItem,
  normalizeAssistantPersonas,
  updateAssistantPersonaItem,
  validateGenerationParams,
  type AssistantPersona,
  type ModelGenerationParams,
} from '@osmat/protocol';
import type { OsmatProductStore, ProductEffortLevel } from '../types/product';
import {
  IconAlertFence,
  IconArrowDown,
  IconArrowUp,
  IconChevronRight,
  IconEdit,
  IconPlus,
  IconSearch,
} from './Icons';
import { InlineConfirmDelete } from './InlineConfirmDelete';
import { registerOverlayBackHandler } from './Primitives';
import { DetailTitle } from './DetailTitle';
import { ScrollableCodeRegion } from './ScrollableCodeRegion';

export interface AssistantPersonasPanelProps {
  store: OsmatProductStore;
  isEn: boolean;
}

const EFFORT_OPTIONS: ReadonlyArray<{ value: '' | ProductEffortLevel; en: string; zh: string }> = [
  { value: '', en: 'Session default', zh: '跟随会话默认' },
  { value: 'low', en: 'Low', zh: '低' },
  { value: 'medium', en: 'Medium', zh: '中' },
  { value: 'high', en: 'High', zh: '高' },
  { value: 'xhigh', en: 'Max (xhigh)', zh: '最高 (xhigh)' },
];

function parseOptionalGenParams(
  temperatureStr: string,
  topPStr: string,
  maxOutputTokensStr: string,
  isEn: boolean,
): { ok: true; value: ModelGenerationParams | undefined } | { ok: false; error: string } {
  const raw: Record<string, unknown> = {};
  const tTrim = temperatureStr.trim();
  const pTrim = topPStr.trim();
  const mTrim = maxOutputTokensStr.trim();
  if (tTrim) {
    const n = Number(tTrim);
    if (!Number.isFinite(n)) return { ok: false, error: isEn ? 'Temperature must be a valid number.' : 'Temperature 必须是有效数字。' };
    raw.temperature = n;
  }
  if (pTrim) {
    const n = Number(pTrim);
    if (!Number.isFinite(n)) return { ok: false, error: isEn ? 'Top P must be a valid number.' : 'Top P 必须是有效数字。' };
    raw.topP = n;
  }
  if (mTrim) {
    const n = Number(mTrim);
    if (!Number.isFinite(n)) return { ok: false, error: isEn ? 'Max output tokens must be a valid integer.' : '最大输出 Token 必须是有效整数。' };
    raw.maxOutputTokens = n;
  }
  if (Object.keys(raw).length === 0) return { ok: true, value: undefined };
  const checked = validateGenerationParams(raw);
  if (!checked.ok) return { ok: false, error: checked.message };
  return { ok: true, value: checked.value };
}

export function AssistantPersonasPanel({ store, isEn }: AssistantPersonasPanelProps) {
  const baseId = useId().replace(/:/g, '');
  const personas = store.settings?.assistantPersonas ?? [];
  const normalizedCount = useMemo(() => normalizeAssistantPersonas(personas).length, [personas]);
  const atLimit = normalizedCount >= MAX_ASSISTANT_PERSONAS;
  const limitMessage = isEn
    ? `Persona limit reached (${MAX_ASSISTANT_PERSONAS}). Delete an existing persona before adding a new one.`
    : `助手角色已达上限（${MAX_ASSISTANT_PERSONAS} 个），请先删除旧角色再新建。`;

  const [query, setQuery] = useState('');
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);
  const [editing, setEditing] = useState(false);
  const [saving, setSaving] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [formError, setFormError] = useState('');

  const [name, setName] = useState('');
  const [description, setDescription] = useState('');
  const [systemInstruction, setSystemInstruction] = useState('');
  const [modelId, setModelId] = useState('');
  const [effort, setEffort] = useState<'' | ProductEffortLevel>('');
  const [temperatureStr, setTemperatureStr] = useState('');
  const [topPStr, setTopPStr] = useState('');
  const [maxTokensStr, setMaxTokensStr] = useState('');

  const selectedPersona = useMemo(
    () => (selectedId ? personas.find((p) => p.id === selectedId) ?? null : null),
    [personas, selectedId],
  );

  const filteredPersonas = useMemo(
    () => filterAssistantPersonas(personas, query),
    [personas, query],
  );

  const modelOptions = useMemo(() => {
    const list: Array<{ id: string; label: string }> = [];
    const seen = new Set<string>();
    for (const m of store.models ?? []) {
      if (!m.id || seen.has(m.id)) continue;
      seen.add(m.id);
      list.push({ id: m.id, label: m.displayName || m.id });
    }
    if (modelId && !seen.has(modelId)) {
      list.push({ id: modelId, label: modelId });
    }
    return list;
  }, [store.models, modelId]);

  useEffect(() => {
    if (!creating && !selectedPersona) return;
    return registerOverlayBackHandler(() => {
      if (confirmDelete) { setConfirmDelete(false); return; }
      if (editing) { setEditing(false); setFormError(''); return; }
      if (creating) { setCreating(false); setFormError(''); return; }
      setSelectedId(null);
    });
  }, [confirmDelete, creating, editing, selectedPersona]);

  const resetForm = () => {
    setName('');
    setDescription('');
    setSystemInstruction('');
    setModelId('');
    setEffort('');
    setTemperatureStr('');
    setTopPStr('');
    setMaxTokensStr('');
    setFormError('');
  };

  const persistPersonas = async (next: AssistantPersona[]): Promise<boolean> => {
    setSaving(true);
    setFormError('');
    try {
      const ok = await store.updateSettings({ assistantPersonas: next });
      if (!ok) setFormError(isEn ? 'Could not save assistant personas. Try again.' : '保存助手角色失败，请重试');
      return ok;
    } finally {
      setSaving(false);
    }
  };

  const handleCreate = async (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    if (saving) return;
    if (atLimit) { setFormError(limitMessage); return; }
    if (!name.trim()) { setFormError(isEn ? 'Persona name cannot be empty.' : '角色名称不能为空。'); return; }
    if (!systemInstruction.trim()) { setFormError(isEn ? 'System instruction cannot be empty.' : '系统指令不能为空。'); return; }
    const genCheck = parseOptionalGenParams(temperatureStr, topPStr, maxTokensStr, isEn);
    if (!genCheck.ok) { setFormError(genCheck.error); return; }
    const next = createAssistantPersonaItem(personas, {
      name,
      description,
      systemInstruction,
      modelId: modelId.trim() || undefined,
      effort: effort || undefined,
      generationParams: genCheck.value,
    });
    if (next.length <= normalizedCount) { setFormError(limitMessage); return; }
    if (await persistPersonas(next)) {
      resetForm();
      setCreating(false);
    }
  };

  const handleStartEdit = (persona: AssistantPersona) => {
    setConfirmDelete(false);
    setName(persona.name);
    setDescription(persona.description);
    setSystemInstruction(persona.systemInstruction);
    setModelId(persona.modelId ?? '');
    setEffort(persona.effort ?? '');
    setTemperatureStr(persona.generationParams?.temperature !== undefined ? String(persona.generationParams.temperature) : '');
    setTopPStr(persona.generationParams?.topP !== undefined ? String(persona.generationParams.topP) : '');
    setMaxTokensStr(persona.generationParams?.maxOutputTokens !== undefined ? String(persona.generationParams.maxOutputTokens) : '');
    setFormError('');
    setEditing(true);
  };

  const handleSaveEdit = async (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    if (!selectedPersona || saving) return;
    if (!name.trim() || !systemInstruction.trim()) {
      setFormError(isEn ? 'Name and system instruction are required.' : '角色名称和系统指令均不能为空。');
      return;
    }
    const genCheck = parseOptionalGenParams(temperatureStr, topPStr, maxTokensStr, isEn);
    if (!genCheck.ok) { setFormError(genCheck.error); return; }
    const next = updateAssistantPersonaItem(personas, selectedPersona.id, {
      name,
      description,
      systemInstruction,
      modelId: modelId.trim() || undefined,
      effort: effort || undefined,
      generationParams: genCheck.value,
    });
    if (await persistPersonas(next)) {
      setEditing(false);
    }
  };

  const handleDelete = async (persona: AssistantPersona) => {
    if (saving) return;
    setConfirmDelete(false);
    const next = deleteAssistantPersonaItem(personas, persona.id);
    if (await persistPersonas(next)) {
      if (store.selectedAssistantId === persona.id) {
        store.setSelectedAssistantId?.('');
      }
      setSelectedId(null);
      setEditing(false);
    }
  };

  const handleMove = async (id: string, direction: 'up' | 'down') => {
    if (saving) return;
    const next = moveAssistantPersonaItem(personas, id, direction);
    await persistPersonas(next);
  };

  const renderFormFields = (prefix: string) => (
    <>
      <div className="grid-2" style={{ gap: 10 }}>
        <div className="field-shell">
          <label htmlFor={`${baseId}-${prefix}-name`} className="visually-hidden">{isEn ? 'Persona name' : '角色名称'}</label>
          <input
            id={`${baseId}-${prefix}-name`}
            type="text"
            className="field-input"
            placeholder={isEn ? 'Persona name (e.g. Code Reviewer)' : '角色名称（例如：代码审查员）'}
            value={name}
            onChange={(e) => setName(e.target.value)}
          />
        </div>
        <div className="field-shell">
          <label htmlFor={`${baseId}-${prefix}-desc`} className="visually-hidden">{isEn ? 'Short description' : '简短说明'}</label>
          <input
            id={`${baseId}-${prefix}-desc`}
            type="text"
            className="field-input"
            placeholder={isEn ? 'Optional short summary' : '可选简短说明'}
            value={description}
            onChange={(e) => setDescription(e.target.value)}
          />
        </div>
      </div>

      <div className="field-shell" style={{ alignItems: 'stretch' }}>
        <label htmlFor={`${baseId}-${prefix}-inst`} className="visually-hidden">{isEn ? 'System instruction' : '系统指令'}</label>
        <textarea
          id={`${baseId}-${prefix}-inst`}
          className="field-textarea mono"
          rows={5}
          placeholder={isEn ? 'Describe role, tone, constraints, and output format…' : '编写该角色的定位、语气、约束与输出格式…'}
          value={systemInstruction}
          onChange={(e) => setSystemInstruction(e.target.value)}
        />
      </div>

      <div className="grid-2" style={{ gap: 10 }}>
        <div className="field-shell">
          <label htmlFor={`${baseId}-${prefix}-model`} className="muted-text" style={{ fontSize: '0.75rem', whiteSpace: 'nowrap' }}>
            {isEn ? 'Default model' : '默认模型'}
          </label>
          <select id={`${baseId}-${prefix}-model`} className="field-select" value={modelId} onChange={(e) => setModelId(e.target.value)}>
            <option value="">{isEn ? 'Session default' : '跟随会话默认'}</option>
            {modelOptions.map((m) => (
              <option key={m.id} value={m.id}>{m.label}</option>
            ))}
          </select>
        </div>
        <div className="field-shell">
          <label htmlFor={`${baseId}-${prefix}-effort`} className="muted-text" style={{ fontSize: '0.75rem', whiteSpace: 'nowrap' }}>
            {isEn ? 'Effort' : '推理强度'}
          </label>
          <select
            id={`${baseId}-${prefix}-effort`}
            className="field-select"
            value={effort}
            onChange={(e) => setEffort(e.target.value as '' | ProductEffortLevel)}
          >
            {EFFORT_OPTIONS.map((opt) => (
              <option key={opt.value || 'default'} value={opt.value}>{isEn ? opt.en : opt.zh}</option>
            ))}
          </select>
        </div>
      </div>

      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(120px, 1fr))', gap: 10 }}>
        <div className="field-shell">
          <label htmlFor={`${baseId}-${prefix}-temp`} className="muted-text" style={{ fontSize: '0.75rem', whiteSpace: 'nowrap' }}>Temp</label>
          <input
            id={`${baseId}-${prefix}-temp`}
            type="number"
            step="0.1"
            min="0"
            max="2"
            className="field-input"
            placeholder="0–2"
            value={temperatureStr}
            onChange={(e) => setTemperatureStr(e.target.value)}
          />
        </div>
        <div className="field-shell">
          <label htmlFor={`${baseId}-${prefix}-topp`} className="muted-text" style={{ fontSize: '0.75rem', whiteSpace: 'nowrap' }}>Top P</label>
          <input
            id={`${baseId}-${prefix}-topp`}
            type="number"
            step="0.05"
            min="0"
            max="1"
            className="field-input"
            placeholder="0–1"
            value={topPStr}
            onChange={(e) => setTopPStr(e.target.value)}
          />
        </div>
        <div className="field-shell">
          <label htmlFor={`${baseId}-${prefix}-maxt`} className="muted-text" style={{ fontSize: '0.75rem', whiteSpace: 'nowrap' }}>
            {isEn ? 'Max tokens' : '最大 Token'}
          </label>
          <input
            id={`${baseId}-${prefix}-maxt`}
            type="number"
            step="1"
            min="1"
            max="1048576"
            className="field-input"
            placeholder={isEn ? 'Optional' : '可选'}
            value={maxTokensStr}
            onChange={(e) => setMaxTokensStr(e.target.value)}
          />
        </div>
      </div>

      {formError ? (
        <div role="alert" style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: '0.78125rem', color: 'var(--danger-ink)' }}>
          <IconAlertFence size={14} /><span>{formError}</span>
        </div>
      ) : null}
    </>
  );

  if (creating) {
    return (
      <div className="prompt-snippets-section">
        <DetailTitle title={isEn ? 'New Assistant Persona' : '新建助手角色'} onBack={() => { setCreating(false); setFormError(''); }} />
        <form onSubmit={(e) => void handleCreate(e)} style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
          {renderFormFields('new')}
          <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8 }}>
            <button type="submit" className="btn btn-compact btn-primary" disabled={saving || !name.trim() || !systemInstruction.trim()}>
              <span>{saving ? (isEn ? 'Saving…' : '保存中…') : (isEn ? 'Save Persona' : '保存角色')}</span>
            </button>
          </div>
        </form>
      </div>
    );
  }

  if (selectedPersona) {
    const genSummary = [
      selectedPersona.generationParams?.temperature !== undefined ? `temp ${selectedPersona.generationParams.temperature}` : null,
      selectedPersona.generationParams?.topP !== undefined ? `topP ${selectedPersona.generationParams.topP}` : null,
      selectedPersona.generationParams?.maxOutputTokens !== undefined ? `max ${selectedPersona.generationParams.maxOutputTokens}` : null,
    ].filter(Boolean).join(' · ');

    return (
      <div className="prompt-snippets-section">
        <DetailTitle title={selectedPersona.name} onBack={() => { setSelectedId(null); setEditing(false); setConfirmDelete(false); setFormError(''); }} />
        {editing ? (
          <form onSubmit={(e) => void handleSaveEdit(e)} style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
            {renderFormFields('edit')}
            <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8 }}>
              <button type="button" className="btn btn-compact btn-subtle" onClick={() => { setEditing(false); setFormError(''); }}>
                <span>{isEn ? 'Cancel' : '取消'}</span>
              </button>
              <button type="submit" className="btn btn-compact btn-primary" disabled={saving || !name.trim() || !systemInstruction.trim()}>
                <span>{saving ? (isEn ? 'Saving…' : '保存中…') : (isEn ? 'Save Changes' : '保存修改')}</span>
              </button>
            </div>
          </form>
        ) : (
          <>
            {selectedPersona.description ? (
              <p className="muted-text" style={{ margin: 0, fontSize: '0.84375rem' }}>{selectedPersona.description}</p>
            ) : null}
            <div className="prompt-snippet-agents">
              {selectedPersona.modelId ? <span className="pill pill-muted mono">{selectedPersona.modelId}</span> : null}
              {selectedPersona.effort ? <span className="pill pill-muted">{selectedPersona.effort}</span> : null}
              {genSummary ? <span className="pill pill-ok mono">{genSummary}</span> : null}
              {!selectedPersona.modelId && !selectedPersona.effort && !genSummary ? (
                <span className="pill pill-muted">{isEn ? 'Uses session defaults' : '使用会话默认参数'}</span>
              ) : null}
            </div>
            <ScrollableCodeRegion
              className="stat-tile mono"
              aria-label={isEn ? 'Persona system instruction' : '角色系统指令预览'}
              style={{ margin: 0, whiteSpace: 'pre-wrap', wordBreak: 'break-word', fontSize: '0.78125rem', maxHeight: 220, overflowY: 'auto' }}
            >
              {selectedPersona.systemInstruction}
            </ScrollableCodeRegion>
            <div style={{ display: 'flex', justifyContent: 'flex-end', flexWrap: 'wrap', gap: 8 }}>
              <button type="button" className="btn btn-compact btn-subtle" disabled={saving} onClick={() => handleStartEdit(selectedPersona)}>
                <IconEdit size={14} />
                <span>{isEn ? 'Edit' : '编辑'}</span>
              </button>
              <InlineConfirmDelete
                confirming={confirmDelete}
                busy={saving}
                isEn={isEn}
                onArm={() => setConfirmDelete(true)}
                onCancel={() => setConfirmDelete(false)}
                onConfirm={() => void handleDelete(selectedPersona)}
              />
            </div>
          </>
        )}
      </div>
    );
  }

  const canReorder = !query.trim() && filteredPersonas.length > 1;

  return (
    <div className="prompt-snippets-section">
      <div className="prompt-snippets-toolbar">
        <div className="field-shell prompt-snippets-search">
          <IconSearch size={14} />
          <label htmlFor={`${baseId}-persona-search`} className="visually-hidden">{isEn ? 'Search personas' : '搜索助手角色'}</label>
          <input
            id={`${baseId}-persona-search`}
            type="text"
            className="field-input"
            placeholder={isEn ? 'Search assistant personas…' : '搜索助手角色…'}
            value={query}
            onChange={(e) => setQuery(e.target.value)}
          />
        </div>
        <button
          type="button"
          className="btn btn-compact btn-primary"
          disabled={atLimit}
          title={atLimit ? limitMessage : undefined}
          onClick={() => {
            if (atLimit) return;
            resetForm();
            setCreating(true);
          }}
        >
          <IconPlus size={14} />
          <span>{isEn ? 'New Persona' : '新建角色'}</span>
        </button>
      </div>

      {atLimit ? (
        <div role="status" style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: '0.78125rem', color: 'var(--danger-ink)' }}>
          <IconAlertFence size={14} />
          <span>{limitMessage}</span>
        </div>
      ) : null}

      {filteredPersonas.length === 0 ? (
        <div className="stat-tile" style={{ gap: 4 }}>
          <strong style={{ fontSize: '0.84375rem', fontWeight: 600 }}>
            {personas.length === 0
              ? (isEn ? 'No assistant personas yet' : '暂无自定义助手角色')
              : (isEn ? 'No matching personas' : '未找到匹配的助手角色')}
          </strong>
          <span className="muted-text" style={{ fontSize: '0.78125rem' }}>
            {isEn
              ? 'Create reusable system-instruction presets with optional default model, effort, and sampling parameters.'
              : '创建可复用的系统指令角色预设，并可选配置默认模型、推理强度与采样参数。'}
          </span>
        </div>
      ) : (
        <div className="ht-section-card">
          {filteredPersonas.map((persona, idx) => (
            <div key={persona.id}>
              {idx > 0 ? <div className="ht-divider" /> : null}
              <div className="prompt-snippet-row">
                <button
                  type="button"
                  className="ht-row ht-row-interactive"
                  style={{ flex: 1, minWidth: 0 }}
                  onClick={() => { setSelectedId(persona.id); setEditing(false); setConfirmDelete(false); setFormError(''); }}
                >
                  <span className="ht-icon-tile">
                    <UserRound size={15} strokeWidth={1.85} aria-hidden="true" />
                  </span>
                  <span className="ht-row-main">
                    <span className="ht-row-title" style={{ display: 'inline-flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                      <span>{persona.name}</span>
                      {persona.modelId ? <span className="pill pill-muted mono">{persona.modelId}</span> : null}
                      {persona.effort ? <span className="pill pill-muted">{persona.effort}</span> : null}
                    </span>
                    <span className="ht-row-detail">{persona.description || persona.systemInstruction}</span>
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
                      aria-label={isEn ? `Move ${persona.name} up` : `上移 ${persona.name}`}
                      onClick={() => void handleMove(persona.id, 'up')}
                    >
                      <IconArrowUp size={14} />
                    </button>
                    <button
                      type="button"
                      className="composer-prompt-icon-btn"
                      disabled={saving || idx === filteredPersonas.length - 1}
                      aria-label={isEn ? `Move ${persona.name} down` : `下移 ${persona.name}`}
                      onClick={() => void handleMove(persona.id, 'down')}
                    >
                      <IconArrowDown size={14} />
                    </button>
                  </div>
                ) : null}
              </div>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
