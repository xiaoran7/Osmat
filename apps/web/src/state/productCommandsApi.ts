/**
 * Osmat File-Backed Slash Commands HTTP Client & React State Hooks (`productCommandsApi.ts`).
 * - Communicates with `/v1/commands` (`GET`, `POST`, `PATCH`, `DELETE`) on `server-hub`
 * - Exposes `useProductCommandsState` for `useProductStoreAux` and `useSlashCommands` for remote composer docks
 * Author: Tanner
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import type { SlashCommandDocument } from '@osmat/protocol';
import type { ConnectionRuntimeMode } from '../types/product';
import {
  fetchProductJson,
  getActiveConnectionInfo,
  resolveHubApiUrl,
} from './productApiClient';
import { subscribeActiveConnectionInfo } from './productBootstrapConn';

type CommandsMutationListener = (version: number) => void;

let commandsMutationVersion = 0;
const commandsMutationListeners = new Set<CommandsMutationListener>();

function notifyCommandsMutated(): void {
  commandsMutationVersion += 1;
  for (const listener of commandsMutationListeners) {
    listener(commandsMutationVersion);
  }
}

function subscribeCommandsMutation(listener: CommandsMutationListener): () => void {
  commandsMutationListeners.add(listener);
  return () => {
    commandsMutationListeners.delete(listener);
  };
}

export interface CommandMutationResult {
  ok: boolean;
  command?: SlashCommandDocument;
  commands?: SlashCommandDocument[];
  error?: string;
  status?: number;
}

function extractErrorMessage(res: { status: number; data: Record<string, unknown> | null; error?: string }, fallback: string): string {
  const msg = typeof res.data?.message === 'string' && res.data.message.trim() ? res.data.message.trim() : '';
  if (msg) return msg;
  const err = typeof res.data?.error === 'string' && res.data.error.trim() ? res.data.error.trim() : '';
  if (err) return err;
  return res.error || fallback;
}

export async function fetchProductCommands(
  workspacePath?: string,
  signal?: AbortSignal,
): Promise<SlashCommandDocument[] | null> {
  if (getActiveConnectionInfo().mode !== 'server-hub') return [];
  const query = workspacePath?.trim()
    ? `?workspacePath=${encodeURIComponent(workspacePath.trim())}`
    : '';
  const res = await fetchProductJson(resolveHubApiUrl(`/v1/commands${query}`), { signal }, 4_000);
  if (!res.ok || !Array.isArray(res.data?.commands)) return null;
  return res.data.commands as SlashCommandDocument[];
}

export async function createProductCommand(
  input: { id: string; description?: string; body: string },
  workspacePath?: string,
): Promise<CommandMutationResult> {
  if (getActiveConnectionInfo().mode !== 'server-hub') {
    return { ok: false, error: 'Slash commands require a connected Osmat server.' };
  }
  const res = await fetchProductJson(
    resolveHubApiUrl('/v1/commands'),
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        id: input.id,
        description: input.description ?? '',
        body: input.body,
        ...(workspacePath?.trim() ? { workspacePath: workspacePath.trim() } : {}),
      }),
    },
    6_000,
  );
  const commands = Array.isArray(res.data?.commands) ? (res.data.commands as SlashCommandDocument[]) : undefined;
  if (!res.ok || !res.data?.ok) {
    return { ok: false, status: res.status, commands, error: extractErrorMessage(res, 'Failed to create command.') };
  }
  notifyCommandsMutated();
  return { ok: true, status: res.status, command: res.data.command as SlashCommandDocument | undefined, commands };
}

export async function patchProductCommand(
  id: string,
  patch: { description?: string; body?: string },
  workspacePath?: string,
): Promise<CommandMutationResult> {
  if (getActiveConnectionInfo().mode !== 'server-hub') {
    return { ok: false, error: 'Slash commands require a connected Osmat server.' };
  }
  const res = await fetchProductJson(
    resolveHubApiUrl(`/v1/commands/${encodeURIComponent(id)}`),
    {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        ...patch,
        ...(workspacePath?.trim() ? { workspacePath: workspacePath.trim() } : {}),
      }),
    },
    6_000,
  );
  const commands = Array.isArray(res.data?.commands) ? (res.data.commands as SlashCommandDocument[]) : undefined;
  if (!res.ok || !res.data?.ok) {
    return { ok: false, status: res.status, commands, error: extractErrorMessage(res, 'Failed to update command.') };
  }
  notifyCommandsMutated();
  return { ok: true, status: res.status, command: res.data.command as SlashCommandDocument | undefined, commands };
}

export async function deleteProductCommand(
  id: string,
  workspacePath?: string,
): Promise<CommandMutationResult> {
  if (getActiveConnectionInfo().mode !== 'server-hub') {
    return { ok: false, error: 'Slash commands require a connected Osmat server.' };
  }
  const query = workspacePath?.trim()
    ? `?workspacePath=${encodeURIComponent(workspacePath.trim())}`
    : '';
  const res = await fetchProductJson(
    resolveHubApiUrl(`/v1/commands/${encodeURIComponent(id)}${query}`),
    { method: 'DELETE' },
    6_000,
  );
  const commands = Array.isArray(res.data?.commands) ? (res.data.commands as SlashCommandDocument[]) : undefined;
  if (!res.ok || !res.data?.ok) {
    return { ok: false, status: res.status, commands, error: extractErrorMessage(res, 'Failed to delete command.') };
  }
  notifyCommandsMutated();
  return { ok: true, status: res.status, commands };
}

export function useProductCommandsState(params: {
  connectionMode: ConnectionRuntimeMode;
  selectedWorkspacePath: string;
  bootstrapSeq: number;
  pushToast: (message: string) => void;
}) {
  const { connectionMode, selectedWorkspacePath, bootstrapSeq, pushToast } = params;
  const [commands, setCommands] = useState<SlashCommandDocument[]>([]);
  const syncSeqRef = useRef(0);
  const wsPathRef = useRef(selectedWorkspacePath);
  wsPathRef.current = selectedWorkspacePath;
  const scopeKey = `${connectionMode}\0${selectedWorkspacePath.trim()}\0${bootstrapSeq}`;
  const scopeRef = useRef({ key: scopeKey, version: 0 });
  if (scopeRef.current.key !== scopeKey) {
    scopeRef.current = { key: scopeKey, version: scopeRef.current.version + 1 };
  }

  const refreshCommands = useCallback(async (signal?: AbortSignal) => {
    if (getActiveConnectionInfo().mode !== 'server-hub') {
      setCommands([]);
      return;
    }
    const seq = ++syncSeqRef.current;
    const list = await fetchProductCommands(wsPathRef.current || undefined, signal);
    if (seq !== syncSeqRef.current || signal?.aborted) return;
    if (!list) return { ok: false };
    setCommands(list);
  }, []);

  useEffect(() => {
    if (connectionMode !== 'server-hub') {
      setCommands([]);
      return;
    }
    const ctrl = new AbortController();
    void refreshCommands(ctrl.signal);
    return () => {
      syncSeqRef.current += 1;
      scopeRef.current.version += 1;
      ctrl.abort();
    };
  }, [connectionMode, selectedWorkspacePath, bootstrapSeq, refreshCommands]);

  const applyMutationResult = useCallback(
    (capturedScope: number, res: CommandMutationResult): { ok: boolean; error?: string } => {
      if (capturedScope !== scopeRef.current.version) {
        return { ok: res.ok, error: res.error };
      }
      if (res.commands) {
        syncSeqRef.current += 1;
        setCommands(res.commands);
      }
      if (!res.ok && res.error) pushToast(res.error);
      return { ok: res.ok, error: res.error };
    },
    [pushToast],
  );

  const createCommand = useCallback(
    async (input: { id: string; description?: string; body: string }): Promise<{ ok: boolean; error?: string }> => {
      const capturedScope = scopeRef.current.version;
      const res = await createProductCommand(input, wsPathRef.current || undefined);
      return applyMutationResult(capturedScope, res);
    },
    [applyMutationResult],
  );

  const patchCommand = useCallback(
    async (id: string, patch: { description?: string; body?: string }): Promise<{ ok: boolean; error?: string }> => {
      const capturedScope = scopeRef.current.version;
      const res = await patchProductCommand(id, patch, wsPathRef.current || undefined);
      return applyMutationResult(capturedScope, res);
    },
    [applyMutationResult],
  );

  const deleteCommand = useCallback(
    async (id: string): Promise<{ ok: boolean; error?: string }> => {
      const capturedScope = scopeRef.current.version;
      const res = await deleteProductCommand(id, wsPathRef.current || undefined);
      return applyMutationResult(capturedScope, res);
    },
    [applyMutationResult],
  );

  return { commands, refreshCommands, createCommand, patchCommand, deleteCommand };
}

/**
 * Lightweight standalone hook for AgentHub remote composer docks to fetch layered slash commands
 * without threading extra props through `App.tsx`.
 */
export function useSlashCommands(workspacePath?: string): SlashCommandDocument[] {
  const [commands, setCommands] = useState<SlashCommandDocument[]>([]);
  const [connKey, setConnKey] = useState<string>(() => {
    const conn = getActiveConnectionInfo();
    return `${conn.mode}\0${conn.hubOrigin}`;
  });
  const [mutationVersion, setMutationVersion] = useState<number>(() => commandsMutationVersion);

  useEffect(() => {
    const syncConn = (conn: { mode: ConnectionRuntimeMode; hubOrigin: string }) => {
      setConnKey(`${conn.mode}\0${conn.hubOrigin}`);
    };
    syncConn(getActiveConnectionInfo());
    setMutationVersion(commandsMutationVersion);
    const unsubConn = subscribeActiveConnectionInfo(syncConn);
    const unsubMutation = subscribeCommandsMutation(setMutationVersion);
    return () => {
      unsubConn();
      unsubMutation();
    };
  }, []);

  useEffect(() => {
    if (getActiveConnectionInfo().mode !== 'server-hub') {
      setCommands((prev) => (prev.length === 0 ? prev : []));
      return;
    }
    const ctrl = new AbortController();
    void fetchProductCommands(workspacePath || undefined, ctrl.signal).then((list) => {
      if (!ctrl.signal.aborted && list) setCommands(list);
    });
    return () => ctrl.abort();
  }, [workspacePath, connKey, mutationVersion]);

  return commands;
}
