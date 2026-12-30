/**
 * Live Android loopback tool-catalog hydration for `android-standalone` mode.
 * Fetches `GET /v1/tools` per request and degrades cleanly without permanent disablement.
 * Author: Tanner
 */
import type {
  CompiledPromptToolDescriptor,
  CompiledSystemPrompt,
  HarnessMode,
  ModelStrengthProfile,
} from '@osmat/protocol';

export interface AndroidLiveToolCatalog {
  registeredTools: CompiledPromptToolDescriptor[];
  activeToolNames: string[];
  deferredToolNames: string[];
}

export interface AndroidToolCatalogFetchDeps {
  resolveAndroidNativeUrl: (path: string) => string | null;
  resolveHubApiUrl: (path: string) => string;
  fetchJson: (
    url: string,
    init?: RequestInit,
    timeoutMs?: number,
  ) => Promise<{ ok: boolean; status: number; data: Record<string, unknown> | null }>;
}

export function resolveStandaloneHarnessMode(
  harnessMode: HarnessMode,
  strengthProfile?: ModelStrengthProfile,
): HarnessMode {
  if (strengthProfile === 'strong-pi') return 'pi-sovereign';
  if (strengthProfile === 'weak-omo') return harnessMode === 'omo-dag' ? 'omo-dag' : 'omo-guarded';
  return harnessMode;
}

function parseRegisteredTools(raw: unknown): CompiledPromptToolDescriptor[] {
  if (!Array.isArray(raw)) return [];
  const out: CompiledPromptToolDescriptor[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const record = item as Record<string, unknown>;
    const name = typeof record.name === 'string' ? record.name.trim() : '';
    if (!name) continue;
    const description = typeof record.description === 'string' ? record.description.trim() : '';
    out.push({ name, description });
  }
  return out;
}

function parseToolNames(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item !== 'string') continue;
    const name = item.trim();
    if (name) out.push(name);
  }
  return out;
}

export async function fetchAndroidLiveToolCatalog(
  params: { sessionId?: string; harnessMode: HarnessMode; strengthProfile?: ModelStrengthProfile },
  deps: AndroidToolCatalogFetchDeps,
): Promise<AndroidLiveToolCatalog | null> {
  const query = new URLSearchParams();
  const cleanSessionId = params.sessionId?.trim();
  if (cleanSessionId) query.set('sessionId', cleanSessionId);
  query.set('harnessMode', resolveStandaloneHarnessMode(params.harnessMode, params.strengthProfile));
  const path = `/v1/tools?${query.toString()}`;
  const url = deps.resolveAndroidNativeUrl(path) ?? deps.resolveHubApiUrl(path);
  const res = await deps.fetchJson(url, { method: 'GET' }, 2_500);
  if (!res.ok || !res.data) return null;
  const registeredTools = parseRegisteredTools(res.data.registeredTools);
  if (registeredTools.length === 0) return null;
  return {
    registeredTools,
    activeToolNames: parseToolNames(res.data.activeToolNames),
    deferredToolNames: parseToolNames(res.data.deferredToolNames),
  };
}

export async function mergeAndroidLiveToolCatalog(
  basePrompt: CompiledSystemPrompt,
  params: { sessionId?: string; harnessMode: HarnessMode; strengthProfile?: ModelStrengthProfile },
  deps: AndroidToolCatalogFetchDeps,
): Promise<CompiledSystemPrompt> {
  const liveCatalog = await fetchAndroidLiveToolCatalog(params, deps);
  if (!liveCatalog) return basePrompt;
  return {
    ...basePrompt,
    registeredTools: liveCatalog.registeredTools,
    activeToolNames: liveCatalog.activeToolNames,
    deferredToolNames: liveCatalog.deferredToolNames,
  };
}
