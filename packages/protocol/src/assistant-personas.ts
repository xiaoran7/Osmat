/**
 * Reusable assistant personas contract & pure normalizers (`assistant-personas.ts`).
 * Zero-dependency `@osmat/protocol` module shared by server, web, and native bridges.
 * Author: Tanner
 */
import { normalizeGenerationParams, validateGenerationParams, type ModelGenerationParams } from './m1.js';
import { isReasoningEffort, type ReasoningEffort } from './model.js';

export const MAX_ASSISTANT_PERSONAS = 64;
export const ASSISTANT_PERSONA_ID_MAX_LENGTH = 80;
export const ASSISTANT_PERSONA_NAME_MAX_LENGTH = 80;
export const ASSISTANT_PERSONA_DESC_MAX_LENGTH = 240;
export const ASSISTANT_PERSONA_INSTRUCTION_MAX_LENGTH = 12_000;
export const ASSISTANT_PERSONA_MODEL_ID_MAX_LENGTH = 160;

export interface AssistantPersona {
  id: string;
  name: string;
  description: string;
  systemInstruction: string;
  modelId?: string;
  effort?: ReasoningEffort | '';
  generationParams?: ModelGenerationParams;
  order: number;
  createdAt: string;
  updatedAt: string;
}

export interface AssistantPersonaDraft {
  name: string;
  description?: string;
  systemInstruction: string;
  modelId?: string;
  effort?: ReasoningEffort | '';
  generationParams?: ModelGenerationParams;
}

const toPureLf = (text: string): string =>
  text.indexOf('\r') === -1 ? text : text.replace(/\r\n/g, '\n').replace(/\r/g, '\n');

export function normalizeAssistantPersonaName(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  return raw.replace(/[\r\n\t]+/g, ' ').trim().slice(0, ASSISTANT_PERSONA_NAME_MAX_LENGTH);
}

export function normalizeAssistantPersonaDescription(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  return raw.replace(/[\r\n\t]+/g, ' ').trim().slice(0, ASSISTANT_PERSONA_DESC_MAX_LENGTH);
}

export function normalizeAssistantInstruction(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const clean = toPureLf(raw).trim().slice(0, ASSISTANT_PERSONA_INSTRUCTION_MAX_LENGTH);
  return clean || undefined;
}

function normalizeModelId(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const clean = raw.replace(/[\r\n\t]+/g, '').trim().slice(0, ASSISTANT_PERSONA_MODEL_ID_MAX_LENGTH);
  return clean || undefined;
}

function normalizeEffort(raw: unknown): ReasoningEffort | '' | undefined {
  if (raw === '') return '';
  return isReasoningEffort(raw) ? raw : undefined;
}

export function validateAssistantPersonasPatch(
  raw: unknown,
): { ok: true } | { ok: false; field: string; message: string } {
  if (raw === undefined) return { ok: true };
  if (!Array.isArray(raw)) {
    return { ok: false, field: 'assistantPersonas', message: 'assistantPersonas must be an array' };
  }
  for (let i = 0; i < raw.length; i += 1) {
    const item = raw[i];
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const rec = item as Record<string, unknown>;
    if (!Object.prototype.hasOwnProperty.call(rec, 'generationParams')) continue;
    const res = validateGenerationParams(rec.generationParams);
    if (!res.ok) {
      const sub = res.field.replace(/^generationParams/, '');
      return { ok: false, field: `assistantPersonas[${i}].generationParams${sub}`, message: res.message };
    }
  }
  return { ok: true };
}

export function normalizeAssistantPersonas(raw: unknown): AssistantPersona[] {
  if (!Array.isArray(raw)) return [];
  const seenIds = new Set<string>();
  const valid: AssistantPersona[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const rec = item as Record<string, unknown>;
    const id = typeof rec.id === 'string' ? rec.id.trim().slice(0, ASSISTANT_PERSONA_ID_MAX_LENGTH) : '';
    const name = normalizeAssistantPersonaName(rec.name);
    const systemInstruction = normalizeAssistantInstruction(rec.systemInstruction);
    if (!id || !name || !systemInstruction) continue;
    if (seenIds.has(id)) continue;
    seenIds.add(id);

    const description = normalizeAssistantPersonaDescription(rec.description);
    const modelId = normalizeModelId(rec.modelId);
    const effort = normalizeEffort(rec.effort);
    const genCheck = validateGenerationParams(rec.generationParams);
    const generationParams = genCheck.ok ? genCheck.value : normalizeGenerationParams(rec.generationParams);
    const order = typeof rec.order === 'number' && Number.isFinite(rec.order) ? rec.order : valid.length;
    const createdAt = typeof rec.createdAt === 'string' && rec.createdAt.trim() ? rec.createdAt.trim() : '';
    const updatedAt = typeof rec.updatedAt === 'string' && rec.updatedAt.trim() ? rec.updatedAt.trim() : createdAt;

    valid.push({
      id,
      name,
      description,
      systemInstruction,
      ...(modelId ? { modelId } : {}),
      ...(effort !== undefined ? { effort } : {}),
      ...(generationParams ? { generationParams } : {}),
      order,
      createdAt,
      updatedAt,
    });
    if (valid.length >= MAX_ASSISTANT_PERSONAS) break;
  }
  valid.sort((a, b) => a.order - b.order || a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id));
  return valid.map((p, order) => ({ ...p, order }));
}

export function composeEffectiveSystemInstruction(opts: {
  assistantInstruction?: string | null;
  startInstruction?: string | null;
}): string {
  const persona = normalizeAssistantInstruction(opts.assistantInstruction);
  const global = typeof opts.startInstruction === 'string' ? toPureLf(opts.startInstruction).trim() : '';
  return [persona, global].filter(Boolean).join('\n\n');
}

export function resolveSessionAssistantInstruction(
  session: { assistantId?: string | null; assistantInstruction?: string | null } | null | undefined,
  personas: readonly AssistantPersona[] | undefined,
): string | undefined {
  if (!session) return undefined;
  const snapshotted = normalizeAssistantInstruction(session.assistantInstruction);
  if (snapshotted) return snapshotted;
  const aid = typeof session.assistantId === 'string' ? session.assistantId.trim() : '';
  if (aid && Array.isArray(personas)) {
    const live = personas.find((p) => p.id === aid);
    if (live) return normalizeAssistantInstruction(live.systemInstruction);
  }
  return undefined;
}

export function createAssistantPersonaItem(
  existing: readonly AssistantPersona[],
  draft: AssistantPersonaDraft,
  opts?: { id?: string; nowIso?: string },
): AssistantPersona[] {
  const normalized = normalizeAssistantPersonas(existing);
  if (normalized.length >= MAX_ASSISTANT_PERSONAS) return normalized;
  const name = normalizeAssistantPersonaName(draft.name);
  const systemInstruction = normalizeAssistantInstruction(draft.systemInstruction);
  if (!name || !systemInstruction) return normalized;
  const nowIso = opts?.nowIso ?? new Date().toISOString();
  const id =
    opts?.id?.trim().slice(0, ASSISTANT_PERSONA_ID_MAX_LENGTH) ||
    `persona_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
  const modelId = normalizeModelId(draft.modelId);
  const effort = normalizeEffort(draft.effort);
  const generationParams = normalizeGenerationParams(draft.generationParams);
  const item: AssistantPersona = {
    id,
    name,
    description: normalizeAssistantPersonaDescription(draft.description),
    systemInstruction,
    ...(modelId ? { modelId } : {}),
    ...(effort !== undefined ? { effort } : {}),
    ...(generationParams ? { generationParams } : {}),
    order: normalized.length,
    createdAt: nowIso,
    updatedAt: nowIso,
  };
  return normalizeAssistantPersonas([...normalized, item]);
}

export function updateAssistantPersonaItem(
  existing: readonly AssistantPersona[],
  id: string,
  draft: AssistantPersonaDraft,
  nowIso = new Date().toISOString(),
): AssistantPersona[] {
  const normalized = normalizeAssistantPersonas(existing);
  const name = normalizeAssistantPersonaName(draft.name);
  const systemInstruction = normalizeAssistantInstruction(draft.systemInstruction);
  if (!name || !systemInstruction) return normalized;
  const modelId = normalizeModelId(draft.modelId);
  const effort = normalizeEffort(draft.effort);
  const generationParams = normalizeGenerationParams(draft.generationParams);
  return normalizeAssistantPersonas(
    normalized.map((item) =>
      item.id !== id
        ? item
        : {
            id: item.id,
            name,
            description: normalizeAssistantPersonaDescription(draft.description),
            systemInstruction,
            ...(modelId ? { modelId } : {}),
            ...(effort !== undefined ? { effort } : {}),
            ...(generationParams ? { generationParams } : {}),
            order: item.order,
            createdAt: item.createdAt,
            updatedAt: nowIso,
          },
    ),
  );
}

export function moveAssistantPersonaItem(
  existing: readonly AssistantPersona[],
  id: string,
  direction: 'up' | 'down',
  nowIso = new Date().toISOString(),
): AssistantPersona[] {
  const list = normalizeAssistantPersonas(existing);
  const idx = list.findIndex((p) => p.id === id);
  if (idx === -1) return list;
  const targetIdx = direction === 'up' ? idx - 1 : idx + 1;
  if (targetIdx < 0 || targetIdx >= list.length) return list;
  const next = [...list];
  const [moved] = next.splice(idx, 1);
  next.splice(targetIdx, 0, { ...moved!, updatedAt: nowIso });
  return next.map((p, order) => ({ ...p, order }));
}

export function deleteAssistantPersonaItem(
  existing: readonly AssistantPersona[],
  id: string,
): AssistantPersona[] {
  return normalizeAssistantPersonas(existing)
    .filter((p) => p.id !== id)
    .map((p, order) => ({ ...p, order }));
}

export function filterAssistantPersonas(
  personas: readonly AssistantPersona[],
  query: string,
): AssistantPersona[] {
  const q = query.trim().toLowerCase();
  if (!q) return [...personas];
  return personas.filter((p) =>
    p.name.toLowerCase().includes(q) ||
    p.description.toLowerCase().includes(q) ||
    p.systemInstruction.toLowerCase().includes(q) ||
    (p.modelId?.toLowerCase().includes(q) ?? false),
  );
}
