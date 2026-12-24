/**
 * Osmat — Workspace-scoped Skills API helper (`productSkillsApi.ts`).
 * Extracted from `productApiClient.ts` to keep `productApiClient.ts` under the 800-line cap.
 * Author: Tanner
 */
import type { SkillDocument } from '@osmat/protocol';
import { getActiveConnectionInfo, resolveHubApiUrl, withAndroidLoopbackAuth } from './productApiClient';

export async function fetchProductSkills(
  workspacePath?: string,
  signal?: AbortSignal,
): Promise<SkillDocument[] | null> {
  if (getActiveConnectionInfo().mode !== 'server-hub') return null;
  const trimmed = workspacePath?.trim();
  const path = trimmed ? `/v1/skills?workspacePath=${encodeURIComponent(trimmed)}` : '/v1/skills';
  const url = resolveHubApiUrl(path);
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 8_000);
  try {
    const authedInit = withAndroidLoopbackAuth(url, signal ? { signal } : {});
    const effectiveSignal = authedInit.signal ? AbortSignal.any([authedInit.signal, ctrl.signal]) : ctrl.signal;
    const res = await fetch(url, { ...authedInit, signal: effectiveSignal });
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
