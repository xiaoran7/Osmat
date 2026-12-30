/**
 * Unit tests for @osmat/protocol assistant personas helpers (`assistant-personas.ts`).
 * Author: Tanner
 */
import { describe, expect, it } from 'vitest';
import {
  ASSISTANT_PERSONA_INSTRUCTION_MAX_LENGTH,
  MAX_ASSISTANT_PERSONAS,
  composeEffectiveSystemInstruction,
  createAssistantPersonaItem,
  deleteAssistantPersonaItem,
  filterAssistantPersonas,
  moveAssistantPersonaItem,
  normalizeAssistantPersonas,
  resolveSessionAssistantInstruction,
  updateAssistantPersonaItem,
  validateAssistantPersonasPatch,
} from '../src/assistant-personas.js';

describe('@osmat/protocol assistant-personas helpers', () => {
  it('normalizes personas, deduplicates IDs, clamps instruction length, and caps at 64', () => {
    const oversizedInstruction = 'x'.repeat(ASSISTANT_PERSONA_INSTRUCTION_MAX_LENGTH + 500);
    const raw = [
      { id: 'p_1', name: 'Reviewer', description: 'Strict PR reviewer', systemInstruction: oversizedInstruction, modelId: 'gpt-4o', effort: 'high', generationParams: { temperature: 0.2, topP: 0.9, maxOutputTokens: 2048 }, order: 2 },
      { id: 'p_1', name: 'Duplicate ID ignored', systemInstruction: 'dup' },
      { id: 'p_empty', name: '   ', systemInstruction: 'no name' },
      { id: 'p_noinst', name: 'No Inst', systemInstruction: '   ' },
      { id: 'p_2', name: 'Writer', systemInstruction: 'Be concise.', effort: 'invalid-effort', generationParams: { temperature: 99 }, order: 0 },
    ];
    const normalized = normalizeAssistantPersonas(raw);
    expect(normalized).toHaveLength(2);
    expect(normalized[0]!.id).toBe('p_2');
    expect(normalized[0]!.order).toBe(0);
    expect(normalized[0]!.effort).toBeUndefined();
    expect(normalized[0]!.generationParams).toBeUndefined();
    expect(normalized[1]!.id).toBe('p_1');
    expect(normalized[1]!.order).toBe(1);
    expect(normalized[1]!.systemInstruction.length).toBe(ASSISTANT_PERSONA_INSTRUCTION_MAX_LENGTH);
    expect(normalized[1]!.modelId).toBe('gpt-4o');
    expect(normalized[1]!.effort).toBe('high');
    expect(normalized[1]!.generationParams).toEqual({ temperature: 0.2, topP: 0.9, maxOutputTokens: 2048 });

    const many = Array.from({ length: MAX_ASSISTANT_PERSONAS + 12 }, (_, i) => ({
      id: `p_${i}`,
      name: `Persona ${i}`,
      systemInstruction: `Instruction ${i}`,
    }));
    expect(normalizeAssistantPersonas(many)).toHaveLength(MAX_ASSISTANT_PERSONAS);
  });

  it('validates assistantPersonas patches and rejects invalid generationParams', () => {
    expect(validateAssistantPersonasPatch('not-an-array').ok).toBe(false);
    const badGen = validateAssistantPersonasPatch([
      { id: 'p1', name: 'Bad', systemInstruction: 'Hello', generationParams: { temperature: 5 } },
    ]);
    expect(badGen.ok).toBe(false);
    const ok = validateAssistantPersonasPatch([
      { id: 'p1', name: 'Good', systemInstruction: 'Hello', generationParams: { temperature: 0.5 } },
    ]);
    expect(ok.ok).toBe(true);
  });

  it('supports create, update, move, delete, and search helpers', () => {
    let list = createAssistantPersonaItem([], { name: 'Alpha', description: 'First role', systemInstruction: 'Act as Alpha.' });
    list = createAssistantPersonaItem(list, { name: 'Beta', description: 'Second role', systemInstruction: 'Act as Beta.', modelId: 'claude-3-7' });
    expect(list.map((p) => p.name)).toEqual(['Alpha', 'Beta']);

    list = moveAssistantPersonaItem(list, list[1]!.id, 'up');
    expect(list.map((p) => p.name)).toEqual(['Beta', 'Alpha']);
    expect(list.map((p) => p.order)).toEqual([0, 1]);

    list = updateAssistantPersonaItem(list, list[0]!.id, { name: 'Beta Pro', description: 'Updated', systemInstruction: 'Act as Beta Pro.' });
    expect(list[0]!.name).toBe('Beta Pro');

    expect(filterAssistantPersonas(list, 'pro').map((p) => p.name)).toEqual(['Beta Pro']);
    expect(filterAssistantPersonas(list, 'first').map((p) => p.name)).toEqual(['Alpha']);

    list = deleteAssistantPersonaItem(list, list[0]!.id);
    expect(list.map((p) => p.name)).toEqual(['Alpha']);
    expect(list[0]!.order).toBe(0);
  });

  it('composes effective system instruction with persona prepended before global startInstruction and handles deleted personas', () => {
    expect(composeEffectiveSystemInstruction({ assistantInstruction: 'Persona rules.', startInstruction: 'Global rules.' })).toBe('Persona rules.\n\nGlobal rules.');
    expect(composeEffectiveSystemInstruction({ assistantInstruction: '  ', startInstruction: 'Global rules.' })).toBe('Global rules.');
    expect(composeEffectiveSystemInstruction({ assistantInstruction: 'Persona rules.', startInstruction: '  ' })).toBe('Persona rules.');
    expect(composeEffectiveSystemInstruction({ assistantInstruction: '', startInstruction: '' })).toBe('');

    const personas = normalizeAssistantPersonas([
      { id: 'p_live', name: 'Live', systemInstruction: 'Live persona instruction.' },
    ]);
    // Snapshotted session instruction takes precedence (even if persona was later deleted or overridden)
    expect(resolveSessionAssistantInstruction({ assistantId: 'p_deleted', assistantInstruction: 'Snapshotted instruction.' }, personas)).toBe('Snapshotted instruction.');
    expect(resolveSessionAssistantInstruction({ assistantId: 'p_live', assistantInstruction: 'Per-session override.' }, personas)).toBe('Per-session override.');
    // Live persona lookup when session only stores assistantId
    expect(resolveSessionAssistantInstruction({ assistantId: 'p_live' }, personas)).toBe('Live persona instruction.');
    // Graceful undefined fallback when persona was deleted and no snapshot exists
    expect(resolveSessionAssistantInstruction({ assistantId: 'p_deleted' }, personas)).toBeUndefined();
  });
});
