/**
 * Server-side assistant persona resolution for session creation, updates, and prompt composition.
 * Keeps `routes-product.ts`, `routes-product-runtime.ts`, and `product-store-helpers.ts` concise.
 * Author: Tanner
 */
import {
  composeEffectiveSystemInstruction,
  isReasoningEffort,
  normalizeAssistantInstruction,
  normalizeGenerationParams,
  resolveSessionAssistantInstruction,
  type AssistantPersona,
  type ModelGenerationParams,
  type PersistentChatSession,
  type ReasoningEffort,
} from '@osmat/protocol';
import type { ProductSettings } from './product-settings-helpers.js';
import type { SessionSummaryRow } from './product-sqlite-schema.js';
import type { OsmatProductRouteOptions } from './routes-product.js';

export function findAssistantPersona(
  personas: readonly AssistantPersona[] | undefined,
  assistantId: string | undefined,
): AssistantPersona | undefined {
  const id = typeof assistantId === 'string' ? assistantId.trim() : '';
  if (!id || !Array.isArray(personas)) return undefined;
  return personas.find((p) => p.id === id);
}

/**
 * Resolves default session fields from a referenced persona without overriding explicit caller values.
 */
export function resolveSessionCreationPersonaDefaults(params: {
  body: Record<string, unknown>;
  settings: ProductSettings;
  parsedGenParams?: ModelGenerationParams;
  hasExplicitGenParams?: boolean;
}): {
  assistantId?: string;
  assistantInstruction?: string;
  modelId?: string;
  effort?: ReasoningEffort | '';
  generationParams?: ModelGenerationParams;
} {
  const { body, settings, parsedGenParams, hasExplicitGenParams } = params;
  const assistantId = typeof body.assistantId === 'string' && body.assistantId.trim() ? body.assistantId.trim() : undefined;
  const explicitInstruction = normalizeAssistantInstruction(body.assistantInstruction);
  const persona = findAssistantPersona(settings.assistantPersonas, assistantId);
  const assistantInstruction = explicitInstruction ?? (persona ? normalizeAssistantInstruction(persona.systemInstruction) : undefined);

  const explicitModelId = typeof body.modelId === 'string' && body.modelId.trim() ? body.modelId.trim() : undefined;
  const modelId = explicitModelId ?? persona?.modelId;

  const hasExplicitEffort = body.effort === '' || isReasoningEffort(body.effort);
  const effort: ReasoningEffort | '' | undefined = hasExplicitEffort
    ? (body.effort as ReasoningEffort | '')
    : persona?.effort;

  const generationParams = hasExplicitGenParams
    ? parsedGenParams
    : persona?.generationParams
      ? normalizeGenerationParams(persona.generationParams)
      : undefined;

  return {
    ...(assistantId ? { assistantId } : {}),
    ...(assistantInstruction ? { assistantInstruction } : {}),
    ...(modelId ? { modelId } : {}),
    ...(effort !== undefined ? { effort } : {}),
    ...(generationParams ? { generationParams } : {}),
  };
}

/**
 * Applies `assistantId` and `assistantInstruction` patch fields to a session meta row in-place.
 */
export function applySessionPersonaPatch(
  meta: SessionSummaryRow,
  patch: { assistantId?: string | null; assistantInstruction?: string | null },
): { changed: boolean; invalidateCache: boolean } {
  let changed = false;
  let invalidateCache = false;
  if (Object.prototype.hasOwnProperty.call(patch, 'assistantId')) {
    const nextId = typeof patch.assistantId === 'string' && patch.assistantId.trim() ? patch.assistantId.trim() : undefined;
    if (nextId !== meta.assistantId) {
      if (nextId) meta.assistantId = nextId;
      else delete meta.assistantId;
      changed = true;
      invalidateCache = true;
    }
  }
  if (Object.prototype.hasOwnProperty.call(patch, 'assistantInstruction')) {
    const nextInstr = normalizeAssistantInstruction(patch.assistantInstruction);
    if (nextInstr !== meta.assistantInstruction) {
      if (nextInstr) meta.assistantInstruction = nextInstr;
      else delete meta.assistantInstruction;
      changed = true;
      invalidateCache = true;
    }
  }
  return { changed, invalidateCache };
}

/**
 * Composes effective system instruction for a session run or prompt preview.
 * Standing `Bot` sessions remain authoritative and bypass lightweight persona prepending.
 */
export function resolveEffectiveSessionStartInstruction(params: {
  options: OsmatProductRouteOptions;
  sessionId: string;
  session?: Pick<PersistentChatSession, 'assistantId' | 'assistantInstruction'> | null;
  settings: ProductSettings;
  preview?: Record<string, unknown>;
}): string {
  const { options, sessionId, session, settings, preview } = params;
  const globalStart = typeof preview?.startInstruction === 'string' ? preview.startInstruction : settings.startInstruction;
  if (sessionId && options.bots?.forSession(sessionId)) {
    return globalStart;
  }
  const assistantId = typeof preview?.assistantId === 'string' ? preview.assistantId : session?.assistantId;
  const instruction = typeof preview?.assistantInstruction === 'string'
    ? preview.assistantInstruction
    : assistantId === session?.assistantId ? session?.assistantInstruction : undefined;
  const assistantInstruction = resolveSessionAssistantInstruction(
    { assistantId, assistantInstruction: instruction }, settings.assistantPersonas,
  );
  return composeEffectiveSystemInstruction({
    assistantInstruction,
    startInstruction: globalStart,
  });
}
