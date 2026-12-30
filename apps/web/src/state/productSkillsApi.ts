/**
 * Osmat — Workspace-scoped Skills API helper (`productSkillsApi.ts`).
 * Extracted from `productApiClient.ts` to keep `productApiClient.ts` under the 800-line cap.
 * Author: Tanner
 */
import type { SkillCategory, SkillDocument } from '@osmat/protocol';
import {
  fetchProductJson,
  fetchWithAndroidLoopbackAuth,
  getActiveConnectionInfo,
  jsonPost,
  resolveHubApiUrl,
} from './productApiClient';
import { mutateStandaloneSkills } from './productSseClient';

function withWorkspacePath(basePath: string, workspacePath?: string): string {
  const trimmed = workspacePath?.trim();
  return trimmed ? `${basePath}?workspacePath=${encodeURIComponent(trimmed)}` : basePath;
}

export async function fetchProductSkills(
  workspacePath?: string,
  signal?: AbortSignal,
): Promise<SkillDocument[] | null> {
  if (getActiveConnectionInfo().mode !== 'server-hub') return null;
  const url = resolveHubApiUrl(withWorkspacePath('/v1/skills', workspacePath));
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 8_000);
  try {
    const effectiveSignal = signal ? AbortSignal.any([signal, ctrl.signal]) : ctrl.signal;
    const res = await fetchWithAndroidLoopbackAuth(url, { signal: effectiveSignal });
    if (!res.ok || signal?.aborted) return null;
    if (!(res.headers.get('content-type') ?? '').toLowerCase().includes('application/json')) return null;
    const data = (await res.json()) as Record<string, unknown>;
    if (!Array.isArray(data?.skills)) return null;
    return data.skills as SkillDocument[];
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

export async function loadSkillForEdit(
  skill: SkillDocument,
  signal: AbortSignal,
  workspacePath?: string,
): Promise<SkillDocument | null> {
  if (skill.builtin || skill.source === 'project') return null;
  if (skill.content?.trim()) return skill;
  if (getActiveConnectionInfo().mode !== 'server-hub') return null;
  const res = await fetchProductJson(resolveHubApiUrl(withWorkspacePath('/v1/skills', workspacePath)), { signal }, 8_000);
  if (!res.ok || signal.aborted || !Array.isArray(res.data?.skills)) return null;
  return (res.data.skills as SkillDocument[]).find(item =>
    item?.id === skill.id && !item.builtin && item.source !== 'project' && typeof item.content === 'string' && item.content.trim()) ?? null;
}

async function sendHubSkillMutation(path: string, init: RequestInit): Promise<{ ok: boolean; skills: SkillDocument[]; error?: string } | null> {
  const mode = getActiveConnectionInfo().mode;
  if (mode !== 'server-hub' && mode !== 'android-standalone') return null;
  const res = await fetchProductJson(resolveHubApiUrl(path), init);
  const serverError = typeof res.data?.message === 'string' && res.data.message.trim()
    ? res.data.message.trim()
    : typeof res.data?.error === 'string' && res.data.error.trim()
      ? res.data.error.trim()
      : undefined;
  const fallbackError = '技能更新失败，请检查服务连接';
  if (!res.data || !Array.isArray(res.data.skills)) {
    return { ok: false, error: serverError ?? fallbackError, skills: [] };
  }
  const ok = res.ok && res.data.ok === true;
  if (!ok && mode === 'android-standalone') {
    return { ok: false, error: serverError ?? fallbackError, skills: [] };
  }
  return {
    ok,
    skills: res.data.skills as SkillDocument[],
    ...(!ok ? { error: serverError ?? fallbackError } : serverError ? { error: serverError } : {}),
  };
}

export const toggleProductSkill = async (id: string, enabled: boolean, workspacePath?: string) =>
  (await sendHubSkillMutation(withWorkspacePath(`/v1/skills/${encodeURIComponent(id)}`, workspacePath), jsonPost('PATCH', { enabled }))) ?? (await mutateStandaloneSkills({ kind: 'toggle', id, enabled }));
export const createProductSkill = async (input: { name: string; category: SkillCategory; summary: string; content: string; autoLoad?: boolean }, workspacePath?: string) =>
  (await sendHubSkillMutation(withWorkspacePath('/v1/skills', workspacePath), jsonPost('POST', input))) ?? (await mutateStandaloneSkills({ kind: 'create', input }));
export const patchProductSkill = async (id: string, patch: Partial<SkillDocument>, workspacePath?: string) =>
  (await sendHubSkillMutation(withWorkspacePath(`/v1/skills/${encodeURIComponent(id)}`, workspacePath), jsonPost('PATCH', patch))) ?? (await mutateStandaloneSkills({ kind: 'patch', id, patch }));
export const deleteProductSkill = async (id: string, workspacePath?: string) =>
  (await sendHubSkillMutation(withWorkspacePath(`/v1/skills/${encodeURIComponent(id)}`, workspacePath), { method: 'DELETE' })) ?? (await mutateStandaloneSkills({ kind: 'delete', id }));
