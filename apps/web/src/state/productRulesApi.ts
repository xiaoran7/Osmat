/**
 * Osmat Project & Global Rules HTTP Client & React State Hook (`productRulesApi.ts`).
 * - Communicates with `/v1/rules` (`GET`, `POST`, `PATCH`, `DELETE`) on `server-hub`
 * - Exposes `useProductRulesState` for `useProductStoreAux` and `requestRulesHubTab`
 *   so `ComposerRulesPopover` can jump straight to the Rules tab in `PromptSkillsMemoryPage`.
 * Author: Tanner
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import type {
  ProjectRuleCreateInput,
  ProjectRuleItem,
  ProjectRulePatchInput,
  ProjectRulesSummary,
} from '@osmat/protocol';
import type { ConnectionRuntimeMode } from '../types/product';
import { getBootstrapSwrScopeEpoch, resolveBootstrapSwrScopeKey } from './bootstrapSwrCache';
import { fetchProductJson, getActiveConnectionInfo, getStoredGatewayBaseUrl, resolveHubApiUrl } from './productApiClient';

export const EMPTY_RULES_SUMMARY: ProjectRulesSummary = {
  rules: [],
  enabledCount: 0,
  totalCount: 0,
  totalChars: 0,
  maxChars: 24_000,
  truncated: false,
  omittedHeadings: [],
};

export interface RuleMutationResult {
  ok: boolean;
  rule?: ProjectRuleItem;
  summary?: ProjectRulesSummary;
  error?: string;
  status?: number;
}

export type PromptsHubTabId = 'skills' | 'personas' | 'rules' | 'hooks' | 'commands' | 'tools' | 'memory';

type PromptsHubTabListener = (tab: PromptsHubTabId) => void;
let pendingPromptsHubTab: PromptsHubTabId | null = null;
const promptsHubTabListeners = new Set<PromptsHubTabListener>();

export function requestPromptsHubTab(tab: PromptsHubTabId): void {
  pendingPromptsHubTab = tab;
  for (const listener of promptsHubTabListeners) listener(tab);
}

export function consumePendingPromptsHubTab(): PromptsHubTabId | null {
  const next = pendingPromptsHubTab;
  pendingPromptsHubTab = null;
  return next;
}

export function subscribePromptsHubTabRequest(listener: PromptsHubTabListener): () => void {
  promptsHubTabListeners.add(listener);
  return () => {
    promptsHubTabListeners.delete(listener);
  };
}

export function requestRulesHubTab(): void {
  requestPromptsHubTab('rules');
}

export function consumePendingRulesHubTab(): boolean {
  if (pendingPromptsHubTab !== 'rules') return false;
  pendingPromptsHubTab = null;
  return true;
}

export function subscribeRulesHubTabRequest(listener: () => void): () => void {
  return subscribePromptsHubTabRequest((tab) => {
    if (tab === 'rules') listener();
  });
}

function parseSummary(data: Record<string, unknown> | null): ProjectRulesSummary | null {
  if (!data || !Array.isArray(data.rules)) return null;
  return {
    rules: data.rules as ProjectRuleItem[],
    enabledCount: typeof data.enabledCount === 'number' ? data.enabledCount : 0,
    totalCount: typeof data.totalCount === 'number' ? data.totalCount : (data.rules as unknown[]).length,
    totalChars: typeof data.totalChars === 'number' ? data.totalChars : 0,
    maxChars: typeof data.maxChars === 'number' ? data.maxChars : 24_000,
    truncated: data.truncated === true,
    omittedHeadings: Array.isArray(data.omittedHeadings)
      ? data.omittedHeadings.filter((h): h is string => typeof h === 'string')
      : [],
  };
}

function extractError(res: { data: Record<string, unknown> | null; error?: string }, fallback: string): string {
  const msg = typeof res.data?.message === 'string' && res.data.message.trim() ? res.data.message.trim() : '';
  if (msg) return msg;
  const err = typeof res.data?.error === 'string' && res.data.error.trim() ? res.data.error.trim() : '';
  if (err) return err;
  return res.error || fallback;
}

export async function fetchProductRules(
  workspacePath?: string,
  signal?: AbortSignal,
): Promise<ProjectRulesSummary | null> {
  if (getActiveConnectionInfo().mode !== 'server-hub') return EMPTY_RULES_SUMMARY;
  const query = workspacePath?.trim()
    ? `?workspacePath=${encodeURIComponent(workspacePath.trim())}`
    : '';
  const res = await fetchProductJson(resolveHubApiUrl(`/v1/rules${query}`), { signal }, 4_000);
  if (!res.ok) return null;
  return parseSummary(res.data);
}

export async function createProductRule(
  input: ProjectRuleCreateInput,
  workspacePath?: string,
): Promise<RuleMutationResult> {
  if (getActiveConnectionInfo().mode !== 'server-hub') {
    return { ok: false, error: 'Project rules require a connected Osmat server.' };
  }
  const res = await fetchProductJson(
    resolveHubApiUrl('/v1/rules'),
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        ...input,
        ...(workspacePath?.trim() ? { workspacePath: workspacePath.trim() } : {}),
      }),
    },
    6_000,
  );
  const summary = parseSummary(res.data) ?? undefined;
  if (!res.ok || !res.data?.ok) {
    return { ok: false, status: res.status, summary, error: extractError(res, 'Failed to create rule.') };
  }
  return { ok: true, status: res.status, rule: res.data.rule as ProjectRuleItem | undefined, summary };
}

export async function patchProductRule(
  input: ProjectRulePatchInput,
  workspacePath?: string,
): Promise<RuleMutationResult> {
  if (getActiveConnectionInfo().mode !== 'server-hub') {
    return { ok: false, error: 'Project rules require a connected Osmat server.' };
  }
  const res = await fetchProductJson(
    resolveHubApiUrl('/v1/rules'),
    {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        ...input,
        ...(workspacePath?.trim() ? { workspacePath: workspacePath.trim() } : {}),
      }),
    },
    6_000,
  );
  const summary = parseSummary(res.data) ?? undefined;
  if (!res.ok || !res.data?.ok) {
    return { ok: false, status: res.status, summary, error: extractError(res, 'Failed to update rule.') };
  }
  return { ok: true, status: res.status, rule: res.data.rule as ProjectRuleItem | undefined, summary };
}

export async function deleteProductRule(
  id: string,
  workspacePath?: string,
): Promise<RuleMutationResult> {
  if (getActiveConnectionInfo().mode !== 'server-hub') {
    return { ok: false, error: 'Project rules require a connected Osmat server.' };
  }
  const res = await fetchProductJson(
    resolveHubApiUrl('/v1/rules'),
    {
      method: 'DELETE',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        id,
        ...(workspacePath?.trim() ? { workspacePath: workspacePath.trim() } : {}),
      }),
    },
    6_000,
  );
  const summary = parseSummary(res.data) ?? undefined;
  if (!res.ok || !res.data?.ok) {
    return { ok: false, status: res.status, summary, error: extractError(res, 'Failed to delete rule.') };
  }
  return { ok: true, status: res.status, summary };
}

export function useProductRulesState(params: {
  connectionMode: ConnectionRuntimeMode;
  selectedWorkspacePath: string;
  bootstrapSeq: number;
  pushToast: (message: string) => void;
  refreshCompiledPromptRef?: { current: ((invalidate?: boolean) => Promise<void>) | null };
  gatewayScopeSeqRef?: { current: number };
}) {
  const { connectionMode, selectedWorkspacePath, bootstrapSeq, pushToast, refreshCompiledPromptRef, gatewayScopeSeqRef } = params;
  const [rulesSummary, setRulesSummary] = useState<ProjectRulesSummary>(EMPTY_RULES_SUMMARY);
  const syncSeqRef = useRef(0);
  const connectionModeRef = useRef(connectionMode);
  connectionModeRef.current = connectionMode;
  const wsPathRef = useRef(selectedWorkspacePath);
  wsPathRef.current = selectedWorkspacePath;
  const gatewayScopeSeqRefRef = useRef(gatewayScopeSeqRef);
  gatewayScopeSeqRefRef.current = gatewayScopeSeqRef;

  const readScopeKey = useCallback(
    () =>
      `${connectionModeRef.current}\0${wsPathRef.current.trim()}\0${gatewayScopeSeqRefRef.current?.current ?? 0}\0${resolveBootstrapSwrScopeKey()}\0${getBootstrapSwrScopeEpoch()}\0${getStoredGatewayBaseUrl()}`,
    [],
  );
  const scopeKeyRef = useRef<string>(readScopeKey());
  const scopeVersionRef = useRef(0);
  const lastEffectScopeKeyRef = useRef<string>(scopeKeyRef.current);

  const syncScopeVersion = useCallback((): number => {
    const nextKey = readScopeKey();
    if (nextKey !== scopeKeyRef.current) {
      scopeKeyRef.current = nextKey;
      scopeVersionRef.current += 1;
    }
    return scopeVersionRef.current;
  }, [readScopeKey]);

  const refreshRules = useCallback(async (signal?: AbortSignal) => {
    const capturedScope = syncScopeVersion();
    if (getActiveConnectionInfo().mode !== 'server-hub' || connectionModeRef.current !== 'server-hub') {
      if (syncScopeVersion() === capturedScope) setRulesSummary(EMPTY_RULES_SUMMARY);
      return;
    }
    const seq = ++syncSeqRef.current;
    const next = await fetchProductRules(wsPathRef.current.trim() || undefined, signal);
    if (seq !== syncSeqRef.current || signal?.aborted || syncScopeVersion() !== capturedScope || !next) return;
    setRulesSummary(next);
  }, [syncScopeVersion]);

  useEffect(() => {
    const scopeKey = readScopeKey();
    syncScopeVersion();
    if (scopeKey !== lastEffectScopeKeyRef.current) {
      lastEffectScopeKeyRef.current = scopeKey;
      syncSeqRef.current += 1;
      setRulesSummary(EMPTY_RULES_SUMMARY);
    }
    if (connectionMode !== 'server-hub') {
      setRulesSummary(EMPTY_RULES_SUMMARY);
      return;
    }
    const ctrl = new AbortController();
    void refreshRules(ctrl.signal);
    return () => {
      syncSeqRef.current += 1;
      ctrl.abort();
    };
  }, [connectionMode, selectedWorkspacePath, bootstrapSeq, readScopeKey, refreshRules, syncScopeVersion]);

  const applySummary = useCallback((summary: ProjectRulesSummary | undefined, capturedScope: number): boolean => {
    if (syncScopeVersion() !== capturedScope) return false;
    if (summary) {
      syncSeqRef.current += 1;
      setRulesSummary(summary);
    }
    void refreshCompiledPromptRef?.current?.(true);
    return true;
  }, [refreshCompiledPromptRef, syncScopeVersion]);

  const createRule = useCallback(async (input: ProjectRuleCreateInput): Promise<{ ok: boolean; error?: string }> => {
    const capturedScope = syncScopeVersion();
    const res = await createProductRule(input, wsPathRef.current.trim() || undefined);
    if (syncScopeVersion() !== capturedScope) return { ok: res.ok, ...(res.error ? { error: res.error } : {}) };
    if (res.summary) applySummary(res.summary, capturedScope);
    if (!res.ok) return { ok: false, error: res.error };
    pushToast(`已创建规则 ${res.rule?.name ?? input.name}`);
    return { ok: true };
  }, [applySummary, pushToast, syncScopeVersion]);

  const patchRule = useCallback(async (input: ProjectRulePatchInput): Promise<{ ok: boolean; error?: string }> => {
    const capturedScope = syncScopeVersion();
    const res = await patchProductRule(input, wsPathRef.current.trim() || undefined);
    if (syncScopeVersion() !== capturedScope) return { ok: res.ok, ...(res.error ? { error: res.error } : {}) };
    if (res.summary) applySummary(res.summary, capturedScope);
    if (!res.ok) return { ok: false, error: res.error };
    return { ok: true };
  }, [applySummary, syncScopeVersion]);

  const deleteRule = useCallback(async (id: string): Promise<{ ok: boolean; error?: string }> => {
    const capturedScope = syncScopeVersion();
    const res = await deleteProductRule(id, wsPathRef.current.trim() || undefined);
    if (syncScopeVersion() !== capturedScope) return { ok: res.ok, ...(res.error ? { error: res.error } : {}) };
    if (res.summary) applySummary(res.summary, capturedScope);
    if (!res.ok) return { ok: false, error: res.error };
    pushToast('已删除规则');
    return { ok: true };
  }, [applySummary, pushToast, syncScopeVersion]);

  return { rulesSummary, refreshRules, createRule, patchRule, deleteRule };
}
