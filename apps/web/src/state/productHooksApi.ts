/**
 * Osmat Lifecycle Hooks HTTP Client & React State Hook (`productHooksApi.ts`).
 * - Communicates with `/v1/hooks` (`GET`, `POST`, `PATCH`, `DELETE`) and `/v1/hooks/trust` (`POST`)
 *   on `server-hub`.
 * - Exposes `useProductHooksState` for `useProductStoreAux`.
 * Author: Tanner
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import type {
  HookCreateInput,
  HookDocument,
  HookPatchInput,
  HookTrustInput,
  HooksSummary,
} from '@osmat/protocol';
import { getActiveStoreMessages } from '../i18n/storeToastMessages';
import type { ConnectionRuntimeMode } from '../types/product';
import { getBootstrapSwrScopeEpoch, resolveBootstrapSwrScopeKey } from './bootstrapSwrCache';
import { fetchProductJson, getActiveConnectionInfo, getStoredGatewayBaseUrl, resolveHubApiUrl } from './productApiClient';

export const EMPTY_HOOKS_SUMMARY: HooksSummary = {
  hooks: [],
  enabledCount: 0,
  totalCount: 0,
  untrustedCount: 0,
};

export interface HookMutationResult {
  ok: boolean;
  hook?: HookDocument;
  summary?: HooksSummary;
  error?: string;
  status?: number;
}

function parseSummary(data: Record<string, unknown> | null): HooksSummary | null {
  if (!data || !Array.isArray(data.hooks)) return null;
  const hooks = data.hooks as HookDocument[];
  return {
    hooks,
    enabledCount: typeof data.enabledCount === 'number' ? data.enabledCount : hooks.filter((h) => h.enabled).length,
    totalCount: typeof data.totalCount === 'number' ? data.totalCount : hooks.length,
    untrustedCount: typeof data.untrustedCount === 'number' ? data.untrustedCount : hooks.filter((h) => h.trustStatus !== 'trusted').length,
  };
}

function extractError(res: { data: Record<string, unknown> | null; error?: string }, fallback: string): string {
  const msg = typeof res.data?.message === 'string' && res.data.message.trim() ? res.data.message.trim() : '';
  if (msg) return msg;
  const err = typeof res.data?.error === 'string' && res.data.error.trim() ? res.data.error.trim() : '';
  if (err) return err;
  return res.error || fallback;
}

interface HooksFetchResult {
  ok: boolean;
  summary?: HooksSummary;
  error?: string;
}

async function fetchProductHooksResult(
  workspacePath?: string,
  signal?: AbortSignal,
): Promise<HooksFetchResult> {
  if (getActiveConnectionInfo().mode !== 'server-hub') {
    return { ok: true, summary: EMPTY_HOOKS_SUMMARY };
  }
  const query = workspacePath?.trim()
    ? `?workspacePath=${encodeURIComponent(workspacePath.trim())}`
    : '';
  const res = await fetchProductJson(resolveHubApiUrl(`/v1/hooks${query}`), { signal }, 4_000);
  if (!res.ok) {
    return { ok: false, error: extractError(res, 'Failed to load lifecycle hooks.') };
  }
  const summary = parseSummary(res.data);
  if (!summary) {
    return { ok: false, error: 'Invalid lifecycle hooks response.' };
  }
  return { ok: true, summary };
}

export async function fetchProductHooks(
  workspacePath?: string,
  signal?: AbortSignal,
): Promise<HooksSummary | null> {
  const res = await fetchProductHooksResult(workspacePath, signal);
  return res.ok ? (res.summary ?? EMPTY_HOOKS_SUMMARY) : null;
}

export async function createProductHook(
  input: HookCreateInput,
  workspacePath?: string,
): Promise<HookMutationResult> {
  if (getActiveConnectionInfo().mode !== 'server-hub') {
    return { ok: false, error: 'Lifecycle hooks require a connected Osmat server.' };
  }
  const res = await fetchProductJson(
    resolveHubApiUrl('/v1/hooks'),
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
    return { ok: false, status: res.status, summary, error: extractError(res, 'Failed to create hook.') };
  }
  return { ok: true, status: res.status, hook: res.data.hook as HookDocument | undefined, summary };
}

export async function patchProductHook(
  input: HookPatchInput,
  workspacePath?: string,
): Promise<HookMutationResult> {
  if (getActiveConnectionInfo().mode !== 'server-hub') {
    return { ok: false, error: 'Lifecycle hooks require a connected Osmat server.' };
  }
  const res = await fetchProductJson(
    resolveHubApiUrl('/v1/hooks'),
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
    return { ok: false, status: res.status, summary, error: extractError(res, 'Failed to update hook.') };
  }
  return { ok: true, status: res.status, hook: res.data.hook as HookDocument | undefined, summary };
}

export async function deleteProductHook(
  id: string,
  workspacePath?: string,
): Promise<HookMutationResult> {
  if (getActiveConnectionInfo().mode !== 'server-hub') {
    return { ok: false, error: 'Lifecycle hooks require a connected Osmat server.' };
  }
  const res = await fetchProductJson(
    resolveHubApiUrl('/v1/hooks'),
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
    return { ok: false, status: res.status, summary, error: extractError(res, 'Failed to delete hook.') };
  }
  return { ok: true, status: res.status, summary };
}

export async function trustProductHook(
  input: HookTrustInput,
  workspacePath?: string,
): Promise<HookMutationResult> {
  if (getActiveConnectionInfo().mode !== 'server-hub') {
    return { ok: false, error: 'Lifecycle hooks require a connected Osmat server.' };
  }
  const res = await fetchProductJson(
    resolveHubApiUrl('/v1/hooks/trust'),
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
    return { ok: false, status: res.status, summary, error: extractError(res, 'Failed to update hook trust.') };
  }
  return { ok: true, status: res.status, hook: res.data.hook as HookDocument | undefined, summary };
}

export function useProductHooksState(params: {
  connectionMode: ConnectionRuntimeMode;
  selectedWorkspacePath: string;
  bootstrapSeq: number;
  pushToast: (message: string) => void;
  gatewayScopeSeqRef?: { current: number };
}) {
  const { connectionMode, selectedWorkspacePath, bootstrapSeq, pushToast, gatewayScopeSeqRef } = params;
  const [hooksSummary, setHooksSummary] = useState<HooksSummary>(EMPTY_HOOKS_SUMMARY);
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

  const refreshHooks = useCallback(async (signal?: AbortSignal): Promise<{ ok: boolean; error?: string }> => {
    const capturedScope = syncScopeVersion();
    if (getActiveConnectionInfo().mode !== 'server-hub' || connectionModeRef.current !== 'server-hub') {
      if (syncScopeVersion() === capturedScope) setHooksSummary(EMPTY_HOOKS_SUMMARY);
      return { ok: true };
    }
    const seq = ++syncSeqRef.current;
    const res = await fetchProductHooksResult(wsPathRef.current.trim() || undefined, signal);
    if (seq !== syncSeqRef.current || signal?.aborted || syncScopeVersion() !== capturedScope) {
      return { ok: true };
    }
    if (!res.ok || !res.summary) {
      return { ok: false, error: res.error || 'Failed to load lifecycle hooks.' };
    }
    setHooksSummary(res.summary);
    return { ok: true };
  }, [syncScopeVersion]);

  useEffect(() => {
    const scopeKey = readScopeKey();
    syncScopeVersion();
    if (scopeKey !== lastEffectScopeKeyRef.current) {
      lastEffectScopeKeyRef.current = scopeKey;
      syncSeqRef.current += 1;
      setHooksSummary(EMPTY_HOOKS_SUMMARY);
    }
    if (connectionMode !== 'server-hub') {
      setHooksSummary(EMPTY_HOOKS_SUMMARY);
      return;
    }
    const ctrl = new AbortController();
    void refreshHooks(ctrl.signal);
    return () => {
      syncSeqRef.current += 1;
      ctrl.abort();
    };
  }, [connectionMode, selectedWorkspacePath, bootstrapSeq, readScopeKey, refreshHooks, syncScopeVersion]);

  const applySummary = useCallback((summary: HooksSummary | undefined, capturedScope: number): boolean => {
    if (syncScopeVersion() !== capturedScope) return false;
    if (summary) {
      syncSeqRef.current += 1;
      setHooksSummary(summary);
    }
    return true;
  }, [syncScopeVersion]);

  const createHook = useCallback(async (input: HookCreateInput): Promise<{ ok: boolean; error?: string }> => {
    const capturedScope = syncScopeVersion();
    const res = await createProductHook(input, wsPathRef.current.trim() || undefined);
    if (syncScopeVersion() !== capturedScope) return { ok: res.ok, ...(res.error ? { error: res.error } : {}) };
    if (res.summary) applySummary(res.summary, capturedScope);
    if (!res.ok) return { ok: false, error: res.error };
    pushToast(getActiveStoreMessages().toastHookCreated(res.hook?.name ?? input.name ?? input.eventName));
    return { ok: true };
  }, [applySummary, pushToast, syncScopeVersion]);

  const patchHook = useCallback(async (input: HookPatchInput): Promise<{ ok: boolean; error?: string }> => {
    const capturedScope = syncScopeVersion();
    const res = await patchProductHook(input, wsPathRef.current.trim() || undefined);
    if (syncScopeVersion() !== capturedScope) return { ok: res.ok, ...(res.error ? { error: res.error } : {}) };
    if (res.summary) applySummary(res.summary, capturedScope);
    if (!res.ok) return { ok: false, error: res.error };
    return { ok: true };
  }, [applySummary, syncScopeVersion]);

  const deleteHook = useCallback(async (id: string): Promise<{ ok: boolean; error?: string }> => {
    const capturedScope = syncScopeVersion();
    const res = await deleteProductHook(id, wsPathRef.current.trim() || undefined);
    if (syncScopeVersion() !== capturedScope) return { ok: res.ok, ...(res.error ? { error: res.error } : {}) };
    if (res.summary) applySummary(res.summary, capturedScope);
    if (!res.ok) return { ok: false, error: res.error };
    pushToast(getActiveStoreMessages().toastHookDeleted);
    return { ok: true };
  }, [applySummary, pushToast, syncScopeVersion]);

  const trustHook = useCallback(async (input: HookTrustInput): Promise<{ ok: boolean; error?: string }> => {
    const capturedScope = syncScopeVersion();
    const res = await trustProductHook(input, wsPathRef.current.trim() || undefined);
    if (syncScopeVersion() !== capturedScope) return { ok: res.ok, ...(res.error ? { error: res.error } : {}) };
    if (res.summary) applySummary(res.summary, capturedScope);
    if (!res.ok) return { ok: false, error: res.error };
    const msgs = getActiveStoreMessages();
    pushToast(input.approved ? msgs.toastHookTrusted : msgs.toastHookUntrusted);
    return { ok: true };
  }, [applySummary, pushToast, syncScopeVersion]);

  return { hooksSummary, refreshHooks, createHook, patchHook, deleteHook, trustHook };
}
