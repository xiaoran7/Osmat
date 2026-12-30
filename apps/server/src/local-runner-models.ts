import { readReasoningEfforts } from '@osmat/protocol';
import { normalizeUpstreamBaseUrl } from './magpie-model-discovery.js';
import { asObj, unwrapDaemonResult } from './local-runner-merge.js';

export function normalizeModelsPayload(raw: unknown): Record<string, unknown> | null {
  const unwrapped = unwrapDaemonResult(raw);
  if (!unwrapped) return null;
  const agents = asObj(unwrapped.agents);
  const data = Array.isArray(unwrapped.data) ? unwrapped.data : null;
  if (!agents && !data) return null;
  return {
    ...(agents ? { agents: { ...agents } } : {}),
    ...(data ? { data } : {}),
  };
}

export function withLocalClaudeEfforts(
  body: Record<string, unknown>,
  settings: Record<string, unknown> | null,
  upstreamBase: string,
  upstreamModels: readonly Record<string, unknown>[],
) {
  const hello = asObj(body.hello);
  const models = asObj(hello?.models);
  const agents = asObj(models?.agents);
  const entries = agents?.claude_code;
  const env = asObj(settings?.env);
  const capabilities = env?.CLAUDE_CODE_MODEL_CAPABILITIES;
  const base = env?.ANTHROPIC_BASE_URL;
  const normalizedBase = typeof base === 'string' ? normalizeUpstreamBaseUrl(base) : '';
  const normalizedUpstream = normalizeUpstreamBaseUrl(upstreamBase);
  if (!Array.isArray(entries) || typeof capabilities !== 'string'
    || !normalizedBase || !normalizedUpstream || normalizedBase !== normalizedUpstream) return body;

  const flagsById = new Map<string, Set<string>>();
  for (const entry of capabilities.split(';')) {
    const [id, flags] = entry.split('=');
    if (id && flags) flagsById.set(id.trim(), new Set(flags.split(',').map(flag => flag.trim())));
  }
  const upstream = new Map(upstreamModels.map(model => [model.id, readReasoningEfforts(model)]));
  const hasDefault = entries.some(model => (model?.isDefault ?? model?.is_default) === true);
  const claude = entries.map(entry => {
    const model = asObj(entry);
    if (!model || typeof model.id !== 'string') return entry;
    const flags = flagsById.get(model.id);
    const levels = upstream.get(model.id);
    const marked = !hasDefault && settings?.model === model.id && model.isDefault == null && model.is_default == null
      ? { ...model, is_default: true } : model;
    if (readReasoningEfforts(model) || !flags?.has('effort') || !levels?.length) return marked;
    const efforts = levels.filter(level => level !== 'none' && (level !== 'xhigh' || flags.has('xhigh_effort')));
    if (efforts.length && flags.has('max_effort') && !efforts.includes('max')) efforts.push('max');
    return { ...marked, supported_reasoning_levels: efforts };
  });
  return { ...body, hello: { ...hello, models: { ...models, agents: { ...agents, claude_code: claude } } } };
}

export function mergeModelCatalogs(
  base: Record<string, unknown> | null,
  overlay: Record<string, unknown> | null,
  osmatModels: Array<Record<string, unknown>>,
): Record<string, unknown> | null {
  const baseAgents = asObj(base?.agents) ?? {};
  const overlayAgents = asObj(overlay?.agents) ?? {};
  const mergedAgents: Record<string, unknown> = { ...baseAgents };
  for (const [key, val] of Object.entries(overlayAgents)) {
    if (Array.isArray(val) && val.length > 0) mergedAgents[key] = val;
  }
  if (osmatModels.length > 0) {
    mergedAgents.osmat = osmatModels;
  }
  const mergedData = Array.isArray(overlay?.data) && overlay.data.length > 0
    ? overlay.data
    : Array.isArray(base?.data)
      ? base.data
      : undefined;
  const hasAgents = Object.keys(mergedAgents).length > 0;
  if (!hasAgents && !mergedData) return null;
  return {
    ...(hasAgents ? { agents: mergedAgents } : {}),
    ...(mergedData ? { data: mergedData } : {}),
  };
}
