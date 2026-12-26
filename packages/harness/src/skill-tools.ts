import type { ExtendedHostToolHandlers, SkillCategory, SkillDocument, SkillsRegistryPort, WireToolCall } from '@osmat/protocol';

/**
 * Skill viewing and management tool dispatch (`skill_view`, `skill_manage`).
 * Extracted from `production-tools.ts` to keep source modules cleanly under 800 lines.
 * Browser & Node isomorphic TypeScript (zero `node:*` imports).
 * Author: Tanner
 */

export interface SkillToolDispatchOutcome {
  toolStatus: 'completed' | 'failed';
  isError: boolean;
  content: string;
}

function sanitizeRequiresTools(raw: unknown): string[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  return raw
    .filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
    .map((item) => item.trim());
}

function toSkillMetadataSummary(skill: SkillDocument) {
  return {
    id: skill.id,
    name: skill.name,
    category: skill.category,
    summary: skill.summary,
    autoLoad: skill.autoLoad,
    enabled: skill.enabled,
    builtin: skill.builtin,
    ...(skill.source !== undefined ? { source: skill.source } : {}),
    requiresTools: [...skill.requiresTools],
    scanStatus: skill.scanStatus,
    updatedAt: skill.updatedAt,
  };
}

export function dispatchSkillTool(params: {
  call: WireToolCall;
  skillsRegistry: SkillsRegistryPort;
  hostHandlers?: ExtendedHostToolHandlers;
}): SkillToolDispatchOutcome | null {
  const { call, skillsRegistry, hostHandlers } = params;
  const input = call.input;

  if (call.name === 'skill_view') {
    const skillId = String(input.skillId ?? input.id ?? '').trim();
    const skill = skillsRegistry.view(skillId);
    const available = skillsRegistry
      .list()
      .filter((s) => s.enabled && s.scanStatus !== 'blocked')
      .map((s) => s.id);
    if (!skill) {
      return {
        toolStatus: 'failed',
        isError: true,
        content: JSON.stringify({ ok: false, error: `Skill "${skillId}" not found.`, available }),
      };
    }
    if (skill.scanStatus === 'blocked') {
      return {
        toolStatus: 'failed',
        isError: true,
        content: JSON.stringify({ ok: false, error: `Skill "${skillId}" is blocked by security policy.`, available }),
      };
    }
    if (!skill.enabled) {
      return {
        toolStatus: 'failed',
        isError: true,
        content: JSON.stringify({ ok: false, error: `Skill "${skillId}" is disabled.`, available }),
      };
    }
    return { toolStatus: 'completed', isError: false, content: JSON.stringify({ ok: true, skill }) };
  }

  if (call.name === 'skill_manage') {
    const action = String(input.action ?? 'list');
    if (action === 'list') {
      const skills = skillsRegistry.list().map(toSkillMetadataSummary);
      return { toolStatus: 'completed', isError: false, content: JSON.stringify({ ok: true, count: skills.length, skills }) };
    }
    if (action === 'create') {
      const requiresTools = sanitizeRequiresTools(input.requiresTools);
      const res = skillsRegistry.create({
        id: typeof input.id === 'string' ? input.id : undefined,
        name: String(input.name ?? input.id ?? 'Custom Skill'),
        category: typeof input.category === 'string' ? (input.category as SkillCategory) : 'custom',
        summary: String(input.summary ?? input.name ?? ''),
        content: String(input.content ?? ''),
        ...(typeof input.autoLoad === 'boolean' ? { autoLoad: input.autoLoad } : {}),
        ...(typeof input.enabled === 'boolean' ? { enabled: input.enabled } : {}),
        ...(requiresTools !== undefined ? { requiresTools } : {}),
      });
      if (res.ok) hostHandlers?.onSkillMutated?.(skillsRegistry.list());
      return { toolStatus: res.ok ? 'completed' : 'failed', isError: !res.ok, content: JSON.stringify(res) };
    }
    if (action === 'patch') {
      const requiresTools = sanitizeRequiresTools(input.requiresTools);
      const res = skillsRegistry.patch(String(input.id ?? ''), {
        ...(typeof input.name === 'string' ? { name: input.name } : {}),
        ...(typeof input.category === 'string' ? { category: input.category as SkillCategory } : {}),
        ...(typeof input.summary === 'string' ? { summary: input.summary } : {}),
        ...(typeof input.content === 'string' ? { content: input.content } : {}),
        ...(typeof input.enabled === 'boolean' ? { enabled: input.enabled } : {}),
        ...(typeof input.autoLoad === 'boolean' ? { autoLoad: input.autoLoad } : {}),
        ...(requiresTools !== undefined ? { requiresTools } : {}),
      });
      if (res.ok) hostHandlers?.onSkillMutated?.(skillsRegistry.list());
      return { toolStatus: res.ok ? 'completed' : 'failed', isError: !res.ok, content: JSON.stringify(res) };
    }
    if (action === 'toggle') {
      const skillId = String(input.id ?? '').trim();
      const existing = skillsRegistry.view(skillId);
      const nextEnabled = typeof input.enabled === 'boolean' ? input.enabled : !(existing?.enabled ?? true);
      const res = skillsRegistry.toggle(skillId, nextEnabled);
      if (res.ok) hostHandlers?.onSkillMutated?.(skillsRegistry.list());
      const payload = res.skill?.scanStatus === 'blocked'
        ? { ...res, skill: toSkillMetadataSummary(res.skill) }
        : res;
      return { toolStatus: res.ok ? 'completed' : 'failed', isError: !res.ok, content: JSON.stringify(payload) };
    }
    if (action === 'delete') {
      const res = skillsRegistry.delete(String(input.id ?? ''));
      if (res.ok) hostHandlers?.onSkillMutated?.(skillsRegistry.list());
      return { toolStatus: res.ok ? 'completed' : 'failed', isError: !res.ok, content: JSON.stringify(res) };
    }
    return { toolStatus: 'failed', isError: true, content: `Unsupported skill_manage action "${action}".` };
  }

  return null;
}
